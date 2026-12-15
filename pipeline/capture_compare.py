"""The comparison read at each reading: every market Omni shares with Hyperliquid or Lighter, for Execution's dot chart
(pipeline/compare.py reads what this writes). Python standard library only. Switched by the repository variable
VM_COMPARE, which tick.yml passes to ci/capture.py:

  off      unset or anything else: nothing here runs, the tick is what it was
  shadow   read and build the samples, write nothing; one line in the run log
  on       also add them to <store>/compare/YYYY-MM-DD.jsonl.gz, one gzip member per reading (samples only, no books);
           ci/datastore.py commit-push takes the file with the reading, as it takes everything in the store

When it runs: ci/capture.py starts it right after the reading is saved, pipeline/capture_hl.py has written the nine
samples and the venue panel has been started (pipeline/capture_panel.py), and ends it after the panel. It works on a
thread of its own: it plans its markets at once, then waits for the Omni copy to pair its books with (`release`), as
the nine pairs are paired. When ci/capture.py refresh finds a fresh copy (the tick's own reading was a stale cached
copy and few of the nine matched), the read gets that copy and reads the venues while the refresh's sampler reads the
nine again; otherwise it gets the tick's own reading, as soon as the refresh rule does not fire or gives up. It makes
no request to the Omni API. The tick waits for it at most until BUDGET_S after that hand-over; what is not done by then
is dropped and logged. Nothing here raises into the tick: the reading, the nine samples, the capture log's entry and
summary line and the exit code do not change in any mode.

What it reads
  Markets: crypto perpetuals by symbol (Hyperliquid's main dex, "k" a thousand units; Lighter by symbol; mark prices
  within 2% of Omni's), the reviewed pairs of pipeline/config/venues.json and pipeline/config/compare_pairs.json, and
  the TradFi perpetual pairs of pipeline/config/hl_pairs.json (of several Hyperliquid markets, the one with the most
  24-hour notional volume) and pipeline/config/lighter_pairs.json (reviewed active Lighter perpetuals within 2% of
  Omni's mark); at most CAP a group by Omni's 24-hour volume, counted per venue for TradFi perpetuals.
  Market lists, settings, marks and funding come from the panel's own answers (metaAndAssetCtxs of every perp dex,
  Lighter's /orderBookDetails): no request of their own.
  Hyperliquid: l2Book (weight 2) for each coin, once even when several markets are priced on it, finest first, then
  the coarsest view (nSigFigs 4) where the finest cannot fill the largest size Omni quotes, in the copy the read pairs
  with, for a market on that coin (none when Omni quotes it at no size; coarse_needs), never more than HL_WEIGHT_CAP
  weight in one reading (a quarter of the 1200 a minute an IP may spend; docs:
  hyperliquid.gitbook.io/.../rate-limits-and-user-limits). When more coins need the coarse view than the cap leaves
  room for, those needed at $1M come first, largest markets first, and the others take turns by the reading's
  half-hour (coarse_pick), so each is served in an equal share of readings rather than the smallest never. The
  tick's other reads (the nine books, the panel) are not counted here. The log line counts the coins that needed the
  coarse view and were cut by the cap (", rotated" when they took turns), and beside the matched samples those with
  both costs, the most that could match.
  Lighter, read beside Hyperliquid: first one websocket on the read-only path (lighter.STREAM; the plain path answers
  HTTP 400 on GitHub's runners), an order_book subscription per market and one market_stats subscription for all,
  for at most LT_WS_WAIT_S. For the markets it did not deliver (all of them when it is refused, the expected case on
  the runners), REST: GET orderBookOrders per market, the largest by Omni volume first within the existing pairs and
  then the TradFi perpetuals, at most LT_REST_CAP a reading,
  the others left out and counted; and when no market_stats came, one GET funding-rates for every market.
  Lighter's limits (docs.lighter.xyz/developers/reference/rate-limits; see pipeline/sources/lighter.py): a Standard
  account, the default, may send 60 requests per rolling minute per IP. When every websocket is refused the rest of
  the tick sends at most LT_TICK_REQUESTS in the same minute: the nine-pair capture's /orderBooks, /stream and nine
  orderBookOrders (11), the same again when the refresh samples a fresh copy (11), and the panel's
  /orderBookDetails (1), 23, counted as 25. This read adds at most 1 + LT_REST_CAP + 1 (the websocket, the books,
  funding-rates), 22, so at most 47 of the 60. The websocket has a limit of 200 client messages a minute per IP.

A sample is pipeline/capture_hl.py build_samples' row at $1K, $100K and $1M, keyed by the Omni ticker (`key`), with
`pair` naming the source of the pairing, its quotes taken from the copy the read was paired with; one funding line per
market ("kind": "funding"): Omni's rate (a perpetual's last applied annualised rate; a swap's long financing with the
weekend multiple divided out by the schedule rule of pipeline/market/financing.py, without the reference check the
latest table adds), Hyperliquid's assetCtxs funding (hourly) x 24 x 365, Lighter's market_stats funding_rate (percent
per hour, the last payment) / 100 x 24 x 365 as `lighter_funding`, and as `lighter_funding_next` Lighter's estimate of
the next payment, annualised the same way: market_stats current_funding_rate, or over REST funding-rates' rate (a
fraction per 8 hours) x 3 x 365. Over REST `lighter_funding` is null: no REST endpoint gives every market's last
payment in one request, and the estimate is another figure.
"""
import gzip
import json
import math
import os
import sys
import threading
import time
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from sources import hyperliquid, lighter  # noqa: E402

MODE_VAR = "VM_COMPARE"
FOLDER = "compare"
BUDGET_S = 10.0          # the tick waits for this read at most this long after its Omni copy was handed over
PANEL_WAIT_S = 4.0       # for the panel's answers (they come in about a second)
RELEASE_WAIT_S = 150.0   # the read waits for its Omni copy at most this long (the refresh gives up 100 s after the reading)
LT_WS_WAIT_S = 4.0       # Lighter's websocket, for its snapshots (lighter.ws_books waits as long)
LT_REST_CAP = 20         # Lighter REST books a reading, largest markets first (the budget is in the module text)
LT_REST_WORKERS = 8
LT_REST_TIMEOUT_S = 2.5
LT_LIMIT = 60            # Lighter: a Standard account's requests per rolling minute
LT_TICK_REQUESTS = 25    # the most the rest of the tick sends Lighter in the same minute (module text)
HL_WEIGHT_CAP = 300      # a quarter of Hyperliquid's 1200 weight a minute per IP, for this read in one reading
L2_WEIGHT = 2
CAP = 50                 # markets a group (per venue for TradFi perpetuals)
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


def marks_agree(omni, peer):
    try:
        omni, peer = float(omni), float(peer)
    except (TypeError, ValueError):
        return False
    return math.isfinite(omni) and math.isfinite(peer) and omni > 0 and peer > 0 and abs(peer / omni - 1) <= PRICE_TOL


def plan(listings, cls, venues, extra_pairs, hl_pairs, docs, details, lighter_pairs=None):
    """[market spec for build_samples] with `group` and `pair`, ranked by Omni's 24-hour volume.

    `docs` {dex: [meta, ctxs]} of every Hyperliquid perp dex the panel read ("" the main dex); `details` Lighter's
    /orderBookDetails answer. Cap TradFi perpetuals per venue to preserve the existing Hyperliquid book plan.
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
    lighter_pairs = lighter_pairs or {}
    hl_tradfi = {p["omni"]: p["hl"] for p in hl_pairs}
    for t in dict.fromkeys([*hl_tradfi, *lighter_pairs]):
        if t in reviewed or t not in listings or group_of(cls.get(t)) != "tradfi_perp":
            continue
        choices = [c for c in hl_tradfi.get(t, []) if c in live]
        coin = max(choices, key=lambda c: float(ctx[c].get("dayNtlVlm") or 0)) if choices else None
        spec = lighter_pairs.get(t)
        item = lt.get(spec["symbol"]) if spec else None
        lt_spec = None
        if (item and item.get("market_type") == "perp" and item.get("market_id") == spec["id"]
                and marks_agree(listings[t].get("mark_price"), item.get("mark_price"))):
            lt_spec = dict(spec, taker_fee_bps=lt_fee)
        if not coin and not lt_spec:
            continue
        out.append({"key": t, "omni": t, "hl": coin, "hl_dex": coin.split(":")[0] if coin else None,
                    "taker_fee_bps": None, "lighter": lt_spec,
                    "pair": "hl_pairs.json" if coin else "lighter_pairs.json", "group": "tradfi_perp"})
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
    tradfi_hl = tradfi_lt = 0
    for m in out:
        group = m["group"]
        if group == "tradfi_perp":
            hl_live = m["hl"] and tradfi_hl < CAP
            lt_live = m["lighter"] and tradfi_lt < CAP
            if hl_live or lt_live:
                tradfi_hl += bool(hl_live)
                tradfi_lt += bool(lt_live)
                kept.append(dict(m, hl=m["hl"] if hl_live else None, hl_dex=m["hl_dex"] if hl_live else None,
                                 lighter=m["lighter"] if lt_live else None,
                                 pair=m["pair"] if hl_live else "lighter_pairs.json"))
        elif per.get(group, 0) < CAP:
            per[group] = per.get(group, 0) + 1
            kept.append(m)
    return kept, ctx


def lighter_ids(markets):
    """Existing markets keep their volume order in REST fallback. A book shared across groups is read once."""
    ordered = sorted(markets, key=lambda m: m["group"] == "tradfi_perp")
    return list(dict.fromkeys(m["lighter"]["id"] for m in ordered if m.get("lighter")))


def largest_quoted(listing):
    """The largest size of SIZES, in dollars, at which Omni quotes `listing` by build_samples' own rule (omni_quote's
    status "ok"); 0 when it quotes none."""
    import capture_hl                         # noqa: E402  (omni_quote)
    best = 0
    for key, usd in SIZES.items():
        try:
            if capture_hl.omni_quote(listing, key)[3] == "ok":
                best = max(best, usd)
        except Exception:
            continue
    return best


def coarse_needs(markets, quotes, finest, round_trip):
    """[(coin, need in dollars)] for the coins that need the coarse view, each once, in `markets`' order (Omni volume,
    largest first; a coin takes the place of its largest market). A coin needs it when its finest book was read
    (`finest` {coin: book or None}) and cannot fill its need, the largest size Omni quotes in `quotes` for any market
    priced on that coin. A coin none of whose markets Omni quotes at any size needs none."""
    need = {}
    for m in markets:
        if m.get("hl"):
            need[m["hl"]] = max(need.get(m["hl"], 0), largest_quoted(quotes.get(m["omni"])))
    return [(c, usd) for c, usd in need.items() if usd and finest.get(c) and round_trip(finest[c], usd) is None]


def half_hour(stamp):
    """The reading's absolute half-hour index (UTC seconds since 1970 // 1800) from its stamp ("20261202T1430Z"; a
    stamp a minute late stays in its half hour, and the index runs on across days); 0 when the stamp cannot be read."""
    try:
        return int(datetime.strptime(stamp, "%Y%m%dT%H%MZ").replace(tzinfo=timezone.utc).timestamp()) // 1800
    except Exception:
        return 0


def coarse_pick(needed, room, stamp):
    """(coins to ask the coarse view for, in rank order; rotated) from coarse_needs' answer and the room the cap leaves.
    All of them when they fit. Otherwise the coins whose need is $1M first, in rank order, then the others in turns: a
    window as wide as the slots left, over the others in rank order, starting at half_hour(stamp) x slots, so the
    windows of consecutive readings run on end to end and, while the list holds, each coin is served in an equal share
    of readings (within one). No state is kept."""
    coins = [c for c, _ in needed]
    if len(coins) <= room:
        return coins, False
    top = max(SIZES.values())
    first = [c for c, usd in needed if usd >= top][:max(0, room)]
    rest = [c for c, usd in needed if usd < top]
    slots = room - len(first)
    if slots <= 0 or not rest:
        return first, False
    start = half_hour(stamp) * slots % len(rest)
    chosen = set(first) | {rest[(start + i) % len(rest)] for i in range(slots)}
    return [c for c in coins if c in chosen], True


def ws_read(ids, timeout, socket_cls=None):
    """({market_id: book}, {market_id: market_stats}, connected, error or None) from one websocket on the read-only
    path: an order_book subscription per market and one market_stats subscription for all of them. `connected` says
    whether the handshake passed; after it, a deadline is only a short delivery. Never raises."""
    books, stats, conn, error, connected = {}, {}, None, None, False
    wanted = {int(i) for i in ids}
    if not wanted:
        return books, stats, False, None
    try:
        conn = (socket_cls or lighter._Socket)(lighter.HOST, lighter.STREAM, time.time() + timeout)
        connected = True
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
    return books, stats, connected, error


def _parallel(jobs, deadline, workers):
    """{key: result or None} of `jobs` [(key, call(timeout))], run in order on at most `workers` daemon threads. A job
    starts only while more than 0.2 s are left before `deadline` and gets the time left, capped at LT_REST_TIMEOUT_S; a
    job not started is absent, so the keys are the requests sent. Returns by the deadline."""
    pending, results, lock = list(jobs), {}, threading.Lock()

    def work():
        while True:
            with lock:
                left = deadline - time.time()
                if left <= 0.2 or not pending:
                    return
                key, call = pending.pop(0)
                results[key] = None             # sent: it counts against the venue's limit from now
            try:
                value = call(min(LT_REST_TIMEOUT_S, left))
            except Exception:
                value = None
            with lock:
                results[key] = value
    threads = [threading.Thread(target=work, name="compare lighter rest", daemon=True) for _ in range(min(workers, len(jobs)))]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(max(0.0, deadline - time.time()))
    with lock:
        return dict(results)


def lighter_read(ids, timeout, socket_cls=None, rest_book=None, rest_funding=None, cap=None):
    """One reading of Lighter for the market ids given, largest by Omni volume first. Never raises. Returns
      books      {market_id: book} ("src" "ws" or "rest")
      stats      {market_id: market_stats} from the websocket
      next       {market_id: {"symbol", "rate"}} from REST funding-rates (a fraction per 8 hours), when no stats came
      next_at    that answer's Date header (epoch seconds)
      ws         "ok", "refused" (the handshake was answered without 101) or "failed"; ws_error its text
      rest       requests sent: books, funding (0 or 1); got: books answered; funding_ok
      left_out   markets the websocket did not deliver and the cap kept from REST
    The websocket gets at most LT_WS_WAIT_S; REST books then run on LT_REST_WORKERS threads until `timeout`."""
    out = {"books": {}, "stats": {}, "next": {}, "next_at": None, "ws": None, "ws_error": None,
           "rest": {"books": 0, "funding": 0}, "got": 0, "funding_ok": False, "left_out": 0}
    ids = [int(i) for i in ids]
    if not ids:
        return out
    deadline = time.time() + timeout
    books, stats, connected, error = ws_read(ids, max(0.5, min(LT_WS_WAIT_S, timeout / 2)), socket_cls)
    out["books"].update(books)
    out["stats"].update(stats)
    if error and not connected:
        out["ws"] = "refused" if "websocket refused" in error else "failed"
        out["ws_error"] = error
    else:
        out["ws"] = "ok"
    missing = [i for i in ids if i not in books]
    asked = missing[:LT_REST_CAP if cap is None else cap]
    out["left_out"] = len(missing) - len(asked)
    rest_book = rest_book or lighter.rest_book
    jobs = []
    if not stats:
        jobs.append(("funding", lambda t: (rest_funding or lighter.funding_rates)(t)))
    jobs += [(i, lambda t, i=i: rest_book(i, t)) for i in asked]
    done = _parallel(jobs, deadline, LT_REST_WORKERS) if jobs else {}
    for key, value in done.items():
        if key == "funding":
            out["rest"]["funding"] = 1
            rows, at = value if isinstance(value, tuple) and len(value) == 2 else (None, None)
            if isinstance(rows, dict):
                out["next"], out["next_at"], out["funding_ok"] = rows, at, True
        else:
            out["rest"]["books"] += 1
            if value:
                out["books"][key] = value
                out["got"] += 1
    out["left_out"] += sum(1 for i in asked if i not in done)     # not sent before the deadline
    return out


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
    """One comparison read: start() plans on a thread, release() hands it the Omni copy to pair its books with, finish()
    waits within the budget, logs, and writes in `on`."""

    def __init__(self, store, raw, stamp, panel, run_mode, clock=None, hl=None, lt_read=None, budget_s=None, fetched_at=None):
        self.store, self.raw, self.stamp, self.panel, self.mode = store, raw, stamp, panel, run_mode
        self.fetched_at = fetched_at      # when the tick's own reading was fetched (for its staleness in the log)
        self.clock = clock or time.time
        self.hl = hl or hyperliquid
        self.lt_read = lt_read or lighter_read
        self.budget_s = BUDGET_S if budget_s is None else budget_s
        self.result, self.error, self.thread, self.started = None, None, None, None
        self.go, self.copy, self.released = threading.Event(), None, None

    def start(self):
        self.started = self.clock()
        self.thread = threading.Thread(target=self._guarded, name="compare read", daemon=True)
        self.thread.start()
        return self

    def release(self, body=None, at=None):
        """Hand the read the Omni copy to pair its books with: the refresh's fresh copy (its bytes and the time it was
        fetched), or nothing for the tick's own reading. The first call counts, later ones do nothing. Never raises."""
        try:
            if self.go.is_set():
                return
            if body is not None:
                self.copy = (body, at)
            self.released = self.clock()
            self.go.set()
        except Exception:
            pass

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

    @staticmethod
    def _listings(raw):
        snap = json.loads(raw.decode("utf-8")) if isinstance(raw, (bytes, bytearray)) else raw
        return {l["ticker"]: l for l in snap.get("listings") or [] if l.get("ticker")}

    @staticmethod
    def _stale(listings, fetched_at, parse_time):
        """Seconds from the newest quotes.updated_at of a copy to its fetch; None when unknown."""
        newest = None
        for l in listings.values():
            try:
                at = parse_time(l["quotes"]["updated_at"])
            except Exception:
                continue
            newest = at if newest is None or at > newest else newest
        return None if newest is None or fetched_at is None else round(fetched_at - newest, 1)

    def _run(self):
        import capture_hl                     # noqa: E402  (build_samples, the costing of the nine)
        listings = self._listings(self.raw)
        venues = capture_hl.load_config()
        cls = _json(os.path.join(CONFIG, "classification.json"), {})
        extra = _json(os.path.join(CONFIG, "compare_pairs.json"), {}).get("markets", [])
        hl_pairs = _json(os.path.join(CONFIG, "hl_pairs.json"), {}).get("pairs", [])
        lt_pairs = _json(os.path.join(CONFIG, "lighter_pairs.json"), {}).get("pairs", {})
        docs = self._panel_docs()
        hl_docs = {k[3:]: v for k, v in docs.items() if k.startswith("hl:")}
        markets, ctx = plan(listings, cls.get("listings", {}), venues, extra, hl_pairs, hl_docs,
                            docs.get("lighter:orderBookDetails"), lighter_pairs=lt_pairs)
        # the Omni copy to pair with: the refresh's fresh copy, else the tick's own reading
        self.go.wait(RELEASE_WAIT_S)
        t0 = self.clock()
        base = self.released if self.released is not None else t0
        quotes, omni = listings, {"copy": "reading", "stale_s": self._stale(listings, self.fetched_at, capture_hl.parse_time)}
        if self.copy is not None:
            try:
                quotes = self._listings(self.copy[0])
                omni = {"copy": "refresh", "stale_s": self._stale(quotes, self.copy[1], capture_hl.parse_time)}
            except Exception as exc:          # an unreadable copy: the reading's quotes, and the log says so
                omni["copy"] = "reading (refresh copy unreadable: %s)" % type(exc).__name__
        # Lighter on a thread of its own, beside Hyperliquid
        lt_ids = lighter_ids(markets)
        lt_box = {}

        def lighter_part():
            try:
                lt_box["r"] = self.lt_read(lt_ids, max(1.0, base + self.budget_s - 1.0 - self.clock()))
            except Exception as exc:
                lt_box["error"] = "%s: %s" % (type(exc).__name__, str(exc)[:120])
        lt_thread = threading.Thread(target=lighter_part, name="compare lighter", daemon=True) if lt_ids else None
        if lt_thread is not None:
            lt_thread.start()
        # Hyperliquid books, finest first (each coin once, in its largest market's place), then the coarse view where the
        # finest cannot fill the largest size Omni quotes in `quotes` (coarse_needs), within the weight cap
        coins = list(dict.fromkeys(m["hl"] for m in markets if m["hl"]))
        weight, hl_failed = 0, 0
        finest = coins[: HL_WEIGHT_CAP // L2_WEIGHT]
        got = self.hl.fetch_books([(c, "finest") for c in finest], timeout=2.5) if finest else {}
        weight += L2_WEIGHT * len(finest)
        books = {c: {"finest": got.get((c, "finest"))} for c in finest}
        hl_failed += sum(1 for c in finest if not books[c]["finest"])
        needed = coarse_needs(markets, quotes, {c: b["finest"] for c, b in books.items()}, self.hl.round_trip)
        room = max(0, (HL_WEIGHT_CAP - weight) // L2_WEIGHT)
        coarse, rotated = coarse_pick(needed, room, self.stamp)      # $1M needs first, the rest in turns by the stamp
        cut, late = len(needed) - len(coarse), 0
        if coarse and self.clock() - t0 < self.budget_s / 2:
            for (c, agg), b in self.hl.fetch_books([(c, "nsf4") for c in coarse], timeout=2.5).items():
                books[c][agg] = b
                hl_failed += b is None
            weight += L2_WEIGHT * len(coarse)
        else:
            coarse, late = [], len(coarse)
        hl_done = self.clock()
        if lt_thread is not None:
            lt_thread.join(max(0.0, base + self.budget_s - 0.5 - self.clock()))
        lt = lt_box.get("r") if lt_thread is not None and not lt_thread.is_alive() else None
        lt_note = None if lt is not None or not lt_ids else lt_box.get("error") or "not done by the budget"
        lt = lt or {"books": {}, "stats": {}, "next": {}, "next_at": None, "ws": None, "ws_error": None,
                    "rest": {"books": 0, "funding": 0}, "got": 0, "funding_ok": False, "left_out": 0}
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
        samples = capture_hl.build_samples(config, quotes, books, universes, self.stamp, "compare", run_at=t0,
                                           extra={"lighter": {"books": lt["books"], "markets": lt_markets}})
        pair_of = {m["key"]: m["pair"] for m in markets}
        for row in samples:
            row["pair"] = pair_of.get(row["key"])
        snap_t = datetime.strptime(self.stamp, "%Y%m%dT%H%MZ")
        fin_cfg = cls.get("swap_financing", {})
        lines, funded, nexted = [], 0, 0
        for m in markets:
            c = ctx.get(m["hl"]) if m["hl"] else None
            spec = m.get("lighter")
            st = lt["stats"].get(spec["id"]) if spec else None
            if st and st.get("symbol") not in (None, spec["symbol"]):
                st = None
            lt_f = lt_next = lt_at = None
            if st:
                lt_f, lt_next = annual(st.get("funding_rate"), 100), annual(st.get("current_funding_rate"), 100)
                lt_at = iso(st["_ts"] / 1000) if isinstance(st.get("_ts"), int) else None
            elif spec:
                row = lt["next"].get(spec["id"])
                if row and row.get("symbol") in (None, spec["symbol"]):
                    lt_next = annual(row.get("rate"), 8)
                    lt_at = iso(lt["next_at"]) if lt["next_at"] else None
            funded += lt_f is not None
            nexted += lt_next is not None
            hl_f = None
            if c and c.get("funding") is not None:
                try:
                    hl_f = round(float(c["funding"]) * HOURS, 6)
                except (TypeError, ValueError):
                    hl_f = None
            quote_at = ((quotes.get(m["key"]) or {}).get("quotes") or {}).get("updated_at")
            lines.append({"snap": self.stamp, "src": "compare", "key": m["key"], "kind": "funding", "pair": m["pair"],
                          "hl": m["hl"], "lighter": (spec or {}).get("symbol"),
                          "omni_funding": omni_funding(quotes.get(m["key"]), snap_t, fin_cfg), "hl_funding": hl_f,
                          "lighter_funding": lt_f, "lighter_funding_next": lt_next, "omni_at": quote_at, "hl_at": iso(hl_done),
                          "lighter_at": lt_at})
        groups = {}
        for m in markets:
            groups[m["group"]] = groups.get(m["group"], 0) + 1
        return {"markets": len(markets), "groups": groups, "samples": samples, "lines": lines, "omni": omni,
                "hl": {"requests": len(finest) + len(coarse), "weight": weight, "failed": hl_failed, "coarse": len(coarse),
                       "cut": cut, "rotated": rotated, "late": late, "skipped": len(coins) - len(finest)},
                "lighter": dict(lt, markets=len(lt_ids), funded=funded, nexted=nexted, note=lt_note),
                "matched": {"hl": sum(1 for r in samples if r.get("matched")),
                            "lighter": sum(1 for r in samples if r.get("lighter_matched"))},
                "possible": {"hl": sum(1 for r in samples if r.get("omni_bps") is not None and r.get("hl_book_bps") is not None),
                             "lighter": sum(1 for r in samples if r.get("omni_bps") is not None
                                            and r.get("lighter_book_bps") is not None)},
                "seconds": round(self.clock() - t0, 2)}

    def finish(self):
        """Hand over the tick's own reading if nothing was handed over yet, wait at most until BUDGET_S after the hand-over,
        then the one log text; in `on`, add the reading's lines to the day file. Never raises."""
        try:
            called = self.clock()
            self.release()
            base = self.released if self.released is not None else self.started
            if self.thread is not None:
                self.thread.join(max(0.0, base + self.budget_s - self.clock()))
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
            h = r["hl"]
            omni = "the refresh's Omni copy" if r["omni"]["copy"] == "refresh" else "the tick's Omni %s" % r["omni"]["copy"]
            if r["omni"]["stale_s"] is not None:
                omni += " (%.1fs stale)" % r["omni"]["stale_s"]
            coarse = "%d coarse (%d more needed, cut by the cap%s%s)" % (
                h["coarse"], h["cut"], ", rotated" if h["rotated"] else "",
                "; %d needed, not asked: out of time" % h["late"] if h["late"] else "")
            return ("compare (%s): %d markets %s; hyperliquid %d requests, weight %d of %d, %d refused or failed, %s, %d over "
                    "the cap; %s; matched hl %d lighter %d of %d samples (both costs hl %d lighter %d), against %s; %.2fs, "
                    "held the tick %.2fs; %s %d bytes" % (
                        self.mode, r["markets"], json.dumps(r["groups"], sort_keys=True), h["requests"], h["weight"], HL_WEIGHT_CAP,
                        h["failed"], coarse, h["skipped"], lighter_text(r["lighter"]), r["matched"]["hl"],
                        r["matched"]["lighter"], len(r["samples"]), r["possible"]["hl"], r["possible"]["lighter"], omni,
                        r["seconds"], held, wrote, len(member)))
        except Exception as exc:
            return "compare (%s): finish failed, nothing kept: %s: %s" % (self.mode, type(exc).__name__, str(exc)[:160])


def annual(value, per):
    """A Lighter funding rate annualised: `per` 100 for percent per hour (market_stats), 8 for a fraction per 8 hours
    (REST funding-rates). None when it is not a finite rate."""
    if isinstance(value, bool):
        return None
    try:
        rate = float(value) * (HOURS / 100.0 if per == 100 else 3 * 365)
        return round(rate, 6) if math.isfinite(rate) else None
    except (TypeError, ValueError, OverflowError):
        return None


def lighter_text(lt):
    """The Lighter part of the log line: the websocket, REST (requests sent and failed, markets read and left out), funding,
    and the requests against Lighter's 60 a minute with the rest of the tick at its most."""
    if not lt["markets"]:
        return "lighter no market"
    if lt.get("note"):
        return "lighter %d markets: %s, nothing kept from it" % (lt["markets"], lt["note"])
    if lt["ws"] == "ok":
        ws = "lighter websocket %d books, %d funding of %d markets" % (
            sum(1 for b in lt["books"].values() if b.get("src") == "ws"), len(lt["stats"]), lt["markets"])
    elif lt["ws"]:
        ws = "lighter websocket %s (%s)" % (lt["ws"], lt["ws_error"])
    else:
        ws = "lighter websocket not tried"
    sent = lt["rest"]["books"] + lt["rest"]["funding"]
    failed = lt["rest"]["books"] - lt["got"] + (lt["rest"]["funding"] and not lt["funding_ok"])
    requests = sent + (1 if lt["ws"] else 0)
    text = "%s; REST %d requests (%d books, %d funding-rates), %d failed; %d books of %d markets read, %d left out (cap %d)" % (
        ws, sent, lt["rest"]["books"], lt["rest"]["funding"], failed, len(lt["books"]), lt["markets"], lt["left_out"], LT_REST_CAP)
    return text + "; funding last %d, next %d; %d requests, at most %d of Lighter's %d a minute with the tick's own" % (
        lt["funded"], lt["nexted"], requests, requests + LT_TICK_REQUESTS, LT_LIMIT)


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
    """A started Reader, or None when VM_COMPARE is off or there is no panel to take the market lists from. It waits
    for release() (or finish()) before it reads the venues."""
    run_mode = mode() if run_mode is None else run_mode
    if run_mode == "off" or panel is None:
        return None
    return Reader(store, raw, stamp, panel, run_mode, **kw).start()
