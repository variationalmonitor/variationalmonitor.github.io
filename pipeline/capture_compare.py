"""The comparison read at each reading: every market Omni shares with Hyperliquid or Lighter, for Execution's dot chart
(pipeline/compare.py reads what this writes). Python standard library only. Switched by the repository variable
VM_COMPARE, which tick.yml passes to ci/capture.py:

  off      unset or anything else: nothing here runs, the tick is what it was
  shadow   read and build the samples, write nothing; one line in the run log
  on       also add them to <store>/compare/YYYY-MM-DD.jsonl.gz, one gzip member per reading (samples only, no books);
           ci/datastore.py commit-push takes the file with the reading, as it takes everything in the store

When it runs: ci/capture.py starts it right after the reading is saved, pipeline/capture_hl.py has written the nine
samples and the venue panel has been started (pipeline/capture_panel.py), and ends it after the panel. It reads on a
thread of its own and the tick waits for it at most until BUDGET_S after it started (it runs beside the panel's six
seconds and the refresh); what is not done by then is dropped and logged. Nothing here raises into the tick: the
reading, the nine samples, the capture log's entry and summary line and the exit code do not change in any mode.

What it reads
  Markets: crypto perpetuals by symbol (Hyperliquid's main dex, "k" a thousand units; Lighter by symbol; mark prices
  within 2% of Omni's), the reviewed pairs of pipeline/config/venues.json and pipeline/config/compare_pairs.json, and
  the TradFi perpetual pairs of pipeline/config/hl_pairs.json (of several Hyperliquid markets, the one with the most
  24-hour notional volume); at most CAP a group (crypto perpetuals, TradFi perpetuals, swaps) by Omni's 24-hour volume.
  Market lists, settings, marks and funding come from the panel's own answers (metaAndAssetCtxs of every perp dex,
  Lighter's /orderBookDetails): no request of their own.
  Hyperliquid: l2Book (weight 2) for each market, finest first, then the coarsest view (nSigFigs 4) where the finest
  cannot fill $1M, largest markets first, never more than HL_WEIGHT_CAP weight in one reading (a quarter of the 1200
  a minute an IP may spend; docs: hyperliquid.gitbook.io/.../rate-limits-and-user-limits). The tick's other reads
  (the nine books, the panel) are not counted here.
  Lighter: one websocket (one request of a Standard IP's 60 a minute), one order_book subscription per market and one
  market_stats subscription for all (about 56 of the 200 client messages a minute; docs: docs.lighter.xyz/developers/
  reference/rate-limits); no REST fallback.

A sample is pipeline/capture_hl.py build_samples' row at $1K, $100K and $1M, keyed by the Omni ticker (`key`), with
`pair` naming the source of the pairing; one funding line per market ("kind": "funding"): Omni's rate (a perpetual's
last applied annualised rate; a swap's long financing with the weekend multiple divided out by the schedule rule of
pipeline/market/financing.py, without the reference check the latest table adds), Hyperliquid's assetCtxs funding
(hourly) x 24 x 365, Lighter's market_stats funding_rate (percent per hour, the last payment) / 100 x 24 x 365.
"""
import gzip
import json
import os
import sys
import threading
import time
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from sources import hyperliquid, lighter  # noqa: E402

MODE_VAR = "VM_COMPARE"
FOLDER = "compare"
BUDGET_S = 10.0          # the tick waits for this read at most this long after it started
PANEL_WAIT_S = 4.0       # for the panel's answers (they come in about a second)
HL_WEIGHT_CAP = 300      # a quarter of Hyperliquid's 1200 weight a minute per IP, for this read in one reading
L2_WEIGHT = 2
CAP = 50                 # markets a group
SIZES = {"1k": 1000, "100k": 100000, "1m": 1000000}
PRICE_TOL = 0.02
HOURS = 24 * 365
CONFIG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config")


def mode(env=None):
    value = (os.environ if env is None else env).get(MODE_VAR, "").strip()
    return value if value in ("shadow", "on") else "off"


def _json(path, default):
    try:
        with open(path) as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return default


def hl_symbol(name):
    base = name.split(":", 1)[-1]
    return "1000" + base[1:] if base[:1] == "k" and base[1:2].isupper() else base


def group_of(cls_entry):
    g = (cls_entry or {}).get("group")
    return "tradfi_perp" if g == "tradfi_perp" else "swap" if g == "tradfi_swap" else "crypto" if g else None


def plan(listings, cls, venues, extra_pairs, hl_pairs, docs, details):
    """[market spec for build_samples] with `group` and `pair`, at most CAP a group by Omni's 24-hour volume.

    `docs` {dex: [meta, ctxs]} of every Hyperliquid perp dex the panel read ("" the main dex); `details` Lighter's
    /orderBookDetails answer.
    """
    vol = lambda t: float((listings.get(t) or {}).get("volume_24h") or 0)
    mark = lambda t: float((listings.get(t) or {}).get("mark_price") or 0)
    ctx, live = {}, set()
    for dex, doc in docs.items():
        try:
            for entry, c in zip(doc[0]["universe"], doc[1]):
                if not entry.get("isDelisted"):
                    ctx[entry["name"]] = c
                    live.add(entry["name"])
        except Exception:
            continue
    main = {}
    for name in sorted(live):
        if ":" not in name:
            main.setdefault(hl_symbol(name), name)
    lt = {}
    for item in (details or {}).get("order_book_details") or []:
        if isinstance(item, dict) and item.get("market_type") in (None, "perp") and item.get("status") == "active":
            lt.setdefault(item.get("symbol"), item)
    base_fee, lt_fee = venues["hyperliquid"]["base_taker_bps"], venues["lighter"]["taker_fee_bps"]
    out, reviewed = [], {}
    for m in list(venues["markets"]) + list(extra_pairs):
        reviewed.setdefault(m["omni"], m)
    for t, m in reviewed.items():
        if t in listings:
            out.append({"key": t, "omni": t, "hl": m["hl"] if m["hl"] in live else None, "hl_dex": m.get("hl_dex"),
                        "taker_fee_bps": m.get("taker_fee_bps"), "lighter": m.get("lighter"),
                        "pair": "venues.json" if m in venues["markets"] else "compare_pairs.json", "group": group_of(cls.get(t)) or "swap"})
    for p in hl_pairs:
        t = p["omni"]
        if t in reviewed or t not in listings or group_of(cls.get(t)) != "tradfi_perp":
            continue
        choices = [c for c in p["hl"] if c in live]
        if not choices:
            continue
        coin = max(choices, key=lambda c: float(ctx[c].get("dayNtlVlm") or 0))
        out.append({"key": t, "omni": t, "hl": coin, "hl_dex": coin.split(":")[0], "taker_fee_bps": None, "lighter": None,
                    "pair": "hl_pairs.json", "group": "tradfi_perp"})
    for t in listings:
        if t in reviewed or not t.endswith("-PERP") or group_of(cls.get(t)) != "crypto":
            continue
        sym, px = t[:-len("-PERP")], mark(t)
        coin = main.get(sym)
        if coin and px and abs(float(ctx[coin].get("markPx") or 0) / px - 1) > PRICE_TOL:
            coin = None
        item = lt.get(sym)
        if item and px and abs(float(item.get("mark_price") or 0) / px - 1) > PRICE_TOL:
            item = None
        if not coin and not item:
            continue
        out.append({"key": t, "omni": t, "hl": coin, "hl_dex": None, "taker_fee_bps": base_fee,
                    "lighter": {"id": item["market_id"], "symbol": item["symbol"], "taker_fee_bps": lt_fee} if item else None,
                    "pair": "symbol", "group": "crypto"})
    out.sort(key=lambda m: (-vol(m["key"]), m["key"]))
    kept, per = [], {}
    for m in out:
        if per.get(m["group"], 0) < CAP:
            per[m["group"]] = per.get(m["group"], 0) + 1
            kept.append(m)
    return kept, ctx


def lighter_read(ids, timeout, socket_cls=None):
    """({market_id: book}, {market_id: market_stats}, error or None) from one websocket: an order_book subscription
    per market and one market_stats subscription for all of them. Never raises."""
    books, stats, conn, error = {}, {}, None, None
    wanted = {int(i) for i in ids}
    if not wanted:
        return books, stats, None
    try:
        conn = (socket_cls or lighter._Socket)(lighter.HOST, "/stream", time.time() + timeout)
        while len(books) < len(wanted) or len(stats) < len(wanted):
            raw = conn.message()
            if raw is None:
                break
            try:
                msg = json.loads(raw)
            except ValueError:
                continue
            kind = msg.get("type")
            if kind == "ping":
                conn.send('{"type":"pong"}')
            elif kind == "connected":
                for i in sorted(wanted):
                    conn.send(json.dumps({"type": "subscribe", "channel": "order_book/%d" % i}))
                conn.send(json.dumps({"type": "subscribe", "channel": "market_stats", "market_ids": sorted(wanted)}))
            elif kind == "subscribed/order_book":
                mid = str(msg.get("channel", "")).rpartition(":")[2]
                stamp, book = msg.get("timestamp"), msg.get("order_book") or {}
                if mid.isdigit() and int(mid) in wanted and int(mid) not in books and isinstance(stamp, int) and stamp > 10 ** 12:
                    books[int(mid)] = {"time": stamp, "src": "ws", "levels": [lighter._levels(book.get("bids") or [], True),
                                                                             lighter._levels(book.get("asks") or [], False)]}
            elif kind in ("subscribed/market_stats", "update/market_stats"):
                for k, v in (msg.get("market_stats") or {}).items():
                    if isinstance(v, dict) and str(k).isdigit() and int(k) in wanted:
                        stats.setdefault(int(k), dict(v, _ts=msg.get("timestamp")))
    except Exception as exc:
        error = "%s: %s" % (type(exc).__name__, str(exc)[:120])
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
    return books, stats, error


def iso(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def omni_funding(listing, snap_t, fin_cfg):
    """A perpetual's last applied annualised rate; a swap's long financing by the schedule rule (financing.py)."""
    f = (listing or {}).get("funding") or {}
    last = f.get("last")
    if not last:
        return None
    try:
        if listing.get("contract_type") == "perpetual" or "annualized_rate" in last:
            return round(float(last["annualized_rate"]), 6)
        from market import financing
        n = financing.normalise(fin_cfg.get(listing["ticker"]), snap_t, last, None)
        return None if n["long"] is None else round(n["long"], 6)
    except Exception:
        return None


class Reader:
    """One comparison read: start() reads on a thread, finish() waits within the budget, logs, and writes in `on`."""

    def __init__(self, store, raw, stamp, panel, run_mode, clock=None, hl=None, lt_read=None, budget_s=None):
        self.store, self.raw, self.stamp, self.panel, self.mode = store, raw, stamp, panel, run_mode
        self.clock = clock or time.time
        self.hl = hl or hyperliquid
        self.lt_read = lt_read or lighter_read
        self.budget_s = BUDGET_S if budget_s is None else budget_s
        self.result, self.error, self.thread, self.started = None, None, None, None

    def start(self):
        self.started = self.clock()
        self.thread = threading.Thread(target=self._guarded, name="compare read", daemon=True)
        self.thread.start()
        return self

    def _guarded(self):
        try:
            self.result = self._run()
        except Exception as exc:          # anything at all: logged by finish(), never raised into the tick
            self.error = "%s: %s" % (type(exc).__name__, str(exc)[:160])

    def _panel_docs(self):
        """The panel's answers ({key: doc}), waiting for them at most PANEL_WAIT_S."""
        deadline = self.started + PANEL_WAIT_S
        while True:
            with self.panel.lock:
                results = dict(self.panel.results)
                keys = [k for k, _ in self.panel.threads]
            pending = [k for k in keys if k not in results]
            if not pending or self.clock() >= deadline:
                return {k: v[1] for k, v in results.items() if v[1] is not None}
            time.sleep(0.05)

    def _run(self):
        import capture_hl                     # noqa: E402  (build_samples, the costing of the nine)
        t0 = self.clock()
        snap = json.loads(self.raw.decode("utf-8")) if isinstance(self.raw, (bytes, bytearray)) else self.raw
        listings = {l["ticker"]: l for l in snap.get("listings") or [] if l.get("ticker")}
        venues = capture_hl.load_config()
        cls = _json(os.path.join(CONFIG, "classification.json"), {})
        extra = _json(os.path.join(CONFIG, "compare_pairs.json"), {}).get("markets", [])
        hl_pairs = _json(os.path.join(CONFIG, "hl_pairs.json"), {}).get("pairs", [])
        docs = self._panel_docs()
        hl_docs = {k[3:]: v for k, v in docs.items() if k.startswith("hl:")}
        markets, ctx = plan(listings, cls.get("listings", {}), venues, extra, hl_pairs, hl_docs, docs.get("lighter:orderBookDetails"))
        # Hyperliquid books, finest first, then the coarse view where the finest cannot fill $1M, within the weight cap
        coins = [m["hl"] for m in markets if m["hl"]]
        weight, hl_failed = 0, 0
        finest = coins[: HL_WEIGHT_CAP // L2_WEIGHT]
        got = self.hl.fetch_books([(c, "finest") for c in finest], timeout=2.5) if finest else {}
        weight += L2_WEIGHT * len(finest)
        books = {c: {"finest": got.get((c, "finest"))} for c in finest}
        hl_failed += sum(1 for c in finest if not books[c]["finest"])
        thin = [c for c in finest if books[c]["finest"] and self.hl.round_trip(books[c]["finest"], max(SIZES.values())) is None]
        room = (HL_WEIGHT_CAP - weight) // L2_WEIGHT
        coarse = thin[:max(0, room)]
        if coarse and self.clock() - t0 < self.budget_s / 2:
            for (c, agg), b in self.hl.fetch_books([(c, "nsf4") for c in coarse], timeout=2.5).items():
                books[c][agg] = b
                hl_failed += b is None
            weight += L2_WEIGHT * len(coarse)
        else:
            coarse = []
        hl_done = self.clock()
        # Lighter: one websocket for the books and their funding, in what is left of the budget
        lt_ids = [m["lighter"]["id"] for m in markets if m.get("lighter")]
        left = max(1.0, self.budget_s - (self.clock() - self.started) - 1.0)
        lt_books, lt_stats, lt_error = self.lt_read(lt_ids, left) if lt_ids else ({}, {}, None)
        details = docs.get("lighter:orderBookDetails") or {}
        lt_markets = {int(i["market_id"]): {"symbol": i.get("symbol"), "status": i.get("status"), "market_type": i.get("market_type"),
                                            "taker_fee": i.get("taker_fee")}
                      for i in details.get("order_book_details") or [] if isinstance(i, dict) and "market_id" in i} if details else None
        universes = {}
        for dex, doc in hl_docs.items():
            if dex:
                try:
                    universes[dex] = {e["name"]: e for e in doc[0]["universe"]}
                except Exception:
                    pass
        config = dict(venues, markets=[{k: v for k, v in m.items() if k not in ("group",)} for m in markets], sizes=SIZES)
        samples = capture_hl.build_samples(config, listings, books, universes, self.stamp, "compare", run_at=self.started,
                                           extra={"lighter": {"books": lt_books, "markets": lt_markets}})
        pair_of = {m["key"]: m["pair"] for m in markets}
        for row in samples:
            row["pair"] = pair_of.get(row["key"])
        snap_t = datetime.strptime(self.stamp, "%Y%m%dT%H%MZ")
        fin_cfg = cls.get("swap_financing", {})
        lines = []
        for m in markets:
            c = ctx.get(m["hl"]) if m["hl"] else None
            st = lt_stats.get(m["lighter"]["id"]) if m.get("lighter") else None
            lt_f = None
            if st and st.get("symbol") in (None, m["lighter"]["symbol"]) and st.get("funding_rate") not in (None, ""):
                try:
                    lt_f = round(float(st["funding_rate"]) / 100 * HOURS, 6)
                except (TypeError, ValueError):
                    lt_f = None
            hl_f = None
            if c and c.get("funding") is not None:
                try:
                    hl_f = round(float(c["funding"]) * HOURS, 6)
                except (TypeError, ValueError):
                    hl_f = None
            quote_at = ((listings.get(m["key"]) or {}).get("quotes") or {}).get("updated_at")
            lines.append({"snap": self.stamp, "src": "compare", "key": m["key"], "kind": "funding", "pair": m["pair"],
                          "hl": m["hl"], "lighter": (m.get("lighter") or {}).get("symbol"),
                          "omni_funding": omni_funding(listings.get(m["key"]), snap_t, fin_cfg), "hl_funding": hl_f,
                          "lighter_funding": lt_f, "omni_at": quote_at, "hl_at": iso(hl_done),
                          "lighter_at": iso(st["_ts"] / 1000) if st and isinstance(st.get("_ts"), int) else None})
        groups = {}
        for m in markets:
            groups[m["group"]] = groups.get(m["group"], 0) + 1
        return {"markets": len(markets), "groups": groups, "samples": samples, "lines": lines,
                "hl": {"requests": len(finest) + len(coarse), "weight": weight, "failed": hl_failed, "coarse": len(coarse),
                       "skipped": len(coins) - len(finest)},
                "lighter": {"markets": len(lt_ids), "books": len(lt_books), "stats": len(lt_stats), "error": lt_error},
                "matched": {"hl": sum(1 for r in samples if r.get("matched")),
                            "lighter": sum(1 for r in samples if r.get("lighter_matched"))},
                "seconds": round(self.clock() - t0, 2)}

    def finish(self):
        """Wait at most until BUDGET_S after the start, then the one log text; in `on`, add the reading's lines to the
        day file. Never raises."""
        try:
            called = self.clock()
            if self.thread is not None:
                self.thread.join(max(0.0, self.started + self.budget_s - self.clock()))
            held = self.clock() - called
            if self.thread is not None and self.thread.is_alive():
                return "compare (%s): not done within %.0f s, dropped; held the tick %.2fs" % (self.mode, self.budget_s, held)
            if self.result is None:
                return "compare (%s): failed, nothing kept: %s; held the tick %.2fs" % (self.mode, self.error or "no result", held)
            r = self.result
            member = gzip.compress("".join(json.dumps(x, separators=(",", ":")) + "\n" for x in r["samples"] + r["lines"]).encode("utf-8"),
                                   compresslevel=9, mtime=0)
            wrote = "would write"
            if self.mode == "on":
                append(day_file(self.store, self.stamp), member)
                wrote = "wrote"
            h, lt = r["hl"], r["lighter"]
            return ("compare (%s): %d markets %s; hyperliquid %d requests, weight %d of %d, %d refused or failed, %d coarse, %d over "
                    "the cap; lighter 1 websocket, %d books and %d funding of %d markets%s; matched hl %d lighter %d of %d samples; "
                    "%.2fs, held the tick %.2fs; %s %d bytes" % (
                        self.mode, r["markets"], json.dumps(r["groups"], sort_keys=True), h["requests"], h["weight"], HL_WEIGHT_CAP,
                        h["failed"], h["coarse"], h["skipped"], lt["books"], lt["stats"], lt["markets"],
                        ", error %s" % lt["error"] if lt["error"] else "", r["matched"]["hl"], r["matched"]["lighter"],
                        len(r["samples"]), r["seconds"], held, wrote, len(member)))
        except Exception as exc:
            return "compare (%s): finish failed, nothing kept: %s: %s" % (self.mode, type(exc).__name__, str(exc)[:160])


def day_file(store, snap):
    return os.path.join(store, FOLDER, "%s-%s-%s.jsonl.gz" % (snap[:4], snap[4:6], snap[6:8]))


def append(path, member):
    """Add one gzip member to a day file; the file is replaced whole, never left half-written."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    old = b""
    if os.path.exists(path):
        with open(path, "rb") as handle:
            old = handle.read()
    tmp = path + ".tmp"
    with open(tmp, "wb") as handle:
        handle.write(old + member)
    os.replace(tmp, path)


def start(store, raw, stamp, panel, run_mode=None, **kw):
    """A started Reader, or None when VM_COMPARE is off or there is no panel to take the market lists from."""
    run_mode = mode() if run_mode is None else run_mode
    if run_mode == "off" or panel is None:
        return None
    return Reader(store, raw, stamp, panel, run_mode, **kw).start()
