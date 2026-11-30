"""The other venues' per-market panel at every reading: open interest, the mark price it is valued at and, for
Hyperliquid, the 24-hour notional volume, in each venue's own field names and values. Python standard library only.

Why these fields: no venue answers for them later. Hyperliquid's dayNtlVlm is kept because its candles hold base
volume only, so the notional a volume comparison with Omni needs could only be estimated afterwards. Hyperliquid and Lighter have no open interest history, and
their mark price differs from the candle prices they do keep. The other fields of the same answers are left out
because the venues give them back later or they cost more than they add. Measured on 30 Nov 2026 in gzipped bytes a
day (48 readings), on top of the 287 KB these two take: Hyperliquid dayNtlVlm 120 KB (its candles hold base volume
only), Lighter daily_quote_token_volume 62 KB (its candles hold it, field "V"), both venues' funding 79 KB (their
funding history endpoints hold it), oraclePx and index_price 71 KB. A field is added by naming it in HL_FIELDS or
LIGHTER_FIELDS.

ci/capture.py starts a Panel right after the venue books are read (pipeline/capture_hl.py has written its samples)
and finishes it before it writes its log line: the panel is read on its own threads while the tick goes on (the
Omni refresh waits at least ten seconds), and `finish` waits at most until BUDGET_S after the start. A source that
fails, times out or answers in an unexpected shape is named in "failed" and leaves its part of the line out;
nothing here raises into the tick or writes anything but this file.

Sources
  Hyperliquid  POST /info {"type": "metaAndAssetCtxs"} for the main dex, trade[XYZ] ("xyz") and every other perp
               dex {"type": "perpDexs"} lists; a dex other than those two that keeps no market is left out
  Lighter      GET /api/v1/orderBookDetails?filter=perp

Markets kept: those the reading's Omni snapshot also lists, by symbol (an Omni ticker without "-PERP" or "-SWAP";
the dex prefix of a builder-deployed market dropped, Hyperliquid's "k" for a thousand units read as "1000"), plus
every market pipeline/config/venues.json maps. A Hyperliquid market must not be delisted, a Lighter one must be
active or still hold open interest.

Store: <store>/panel/YYYY-MM-DD.jsonl.gz (pipeline/venue_store.py), one line per reading:
  {"snap": "20261130T0430Z", "t": <when the panel was started>,
   "hl": {"<dex, "" for the main dex>": {"at": <answer received>, "fields": [...], "rows": {"BTC": [...], ...}}},
   "lighter": {"orderBookDetails": {"at", "fields", "rows": {"BTC": [...], ...}}},
   "failed": {"hl:xyz": "timeout", "lighter:orderBookDetails": "no answer", ...}}
Times are UTC ISO 8601 with milliseconds; a row lists the values of "fields" in order, null where a field is missing.
"""
import json
import os
import sys
import threading
import time
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from sources import hyperliquid, lighter  # noqa: E402
import venue_store  # noqa: E402

BUDGET_S = 6.0          # finish() waits at most this long after start(); a source still running then is a timeout
CALL_TIMEOUT_S = 2.5    # each HTTP request; Hyperliquid's client tries twice
HL_FIELDS = ["openInterest", "markPx", "dayNtlVlm"]
LIGHTER_FIELDS = ["open_interest", "mark_price"]
HL_DEXES = ("", "xyz")  # always asked and always written; the others come from perpDexs


def iso(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def omni_symbols(raw):
    """Symbols of the listings in a raw Omni stats snapshot (bytes or a parsed document)."""
    doc = json.loads(raw.decode("utf-8")) if isinstance(raw, (bytes, bytearray)) else raw
    out = set()
    for item in doc.get("listings") or []:
        ticker = str(item.get("ticker") or "")
        out.add(ticker.rsplit("-", 1)[0] if ticker.endswith(("-PERP", "-SWAP")) else ticker)
    out.discard("")
    return out


def hl_symbol(name):
    base = name.split(":", 1)[-1]
    return "1000" + base[1:] if base[:1] == "k" and base[1:2].isupper() else base


def mapped(config):
    """(Hyperliquid names, Lighter symbols) venues.json maps to an Omni market: always kept."""
    markets = config.get("markets") or []
    return ({m["hl"] for m in markets if m.get("hl")},
            {m["lighter"]["symbol"] for m in markets if m.get("lighter")})


def hl_rows(doc, symbols, keep):
    """{name: [HL_FIELDS values]} of one dex's [meta, asset contexts]; raises ValueError on an unexpected shape."""
    if not (isinstance(doc, list) and len(doc) == 2 and isinstance(doc[0], dict)):
        raise ValueError("not [meta, contexts]")
    universe, ctxs = doc[0].get("universe"), doc[1]
    if not isinstance(universe, list) or not isinstance(ctxs, list) or len(universe) != len(ctxs):
        raise ValueError("universe and contexts do not pair up")
    rows = {}
    for entry, ctx in zip(universe, ctxs):
        if not isinstance(entry, dict) or not isinstance(ctx, dict) or not isinstance(entry.get("name"), str):
            raise ValueError("an asset is not an object with a name")
        name = entry["name"]
        if entry.get("isDelisted") or not (name in keep or hl_symbol(name) in symbols):
            continue
        rows[name] = [ctx.get(field) for field in HL_FIELDS]
    return rows


def lighter_rows(doc, symbols, keep):
    """{symbol: [LIGHTER_FIELDS values]} of /orderBookDetails; raises ValueError on an unexpected shape."""
    details = doc.get("order_book_details") if isinstance(doc, dict) else None
    if not isinstance(details, list):
        raise ValueError("no order_book_details list")
    rows = {}
    for item in details:
        if not isinstance(item, dict) or not isinstance(item.get("symbol"), str):
            raise ValueError("a market is not an object with a symbol")
        symbol = item["symbol"]
        if item.get("market_type") not in (None, "perp") or not (symbol in keep or symbol in symbols):
            continue
        if item.get("status") != "active" and not _nonzero(item.get("open_interest")):
            continue
        rows[symbol] = [item.get(field) for field in LIGHTER_FIELDS]
    return rows


def _nonzero(value):
    try:
        return float(value) != 0
    except (TypeError, ValueError):
        return False


class Panel:
    """One reading of the panel: start() sends the requests, finish() takes what has come back by the budget."""

    def __init__(self, store, snap, symbols, config, clock=None, hl=None, lt=None, budget_s=None):
        self.store, self.snap, self.symbols, self.config = store, snap, symbols, config
        self.clock = clock or time.time
        self.hl, self.lt = hl or hyperliquid, lt or lighter
        self.budget_s = BUDGET_S if budget_s is None else budget_s
        self.results = {}           # source -> (answer received at, document or None, error text or None)
        self.lock = threading.Lock()
        self.threads = []           # (source, thread), in the order they were sent
        self.started = None

    def _send(self, key, call):
        def run():
            try:
                doc, error = call(), None
            except Exception as exc:  # the clients never raise; a stub or a bug might
                doc, error = None, "%s: %s" % (type(exc).__name__, str(exc)[:120])
            with self.lock:
                self.results[key] = (self.clock(), doc, error)
        thread = threading.Thread(target=run, name="panel " + key, daemon=True)
        with self.lock:
            self.threads.append((key, thread))
        thread.start()

    def _dexes(self):
        names = self.hl.perp_dexs(timeout=CALL_TIMEOUT_S)
        for dex in names or []:
            if isinstance(dex, str) and dex and dex not in HL_DEXES:
                self._send("hl:" + dex, lambda dex=dex: self.hl.meta_and_asset_ctxs(dex, timeout=CALL_TIMEOUT_S))
        return names

    def start(self):
        self.started = self.clock()
        for dex in HL_DEXES:
            self._send("hl:" + dex, lambda dex=dex: self.hl.meta_and_asset_ctxs(dex, timeout=CALL_TIMEOUT_S))
        self._send("hl/perpDexs", self._dexes)
        self._send("lighter:orderBookDetails", lambda: self.lt.order_book_details(timeout=CALL_TIMEOUT_S))
        return self

    def _wait(self, deadline):
        while True:
            with self.lock:
                alive = [thread for _, thread in self.threads if thread.is_alive()]
            left = deadline - self.clock()
            if not alive or left <= 0:
                return
            alive[0].join(min(left, 0.25))

    def collect(self):
        """The panel line from the answers in so far; a source still out is a timeout."""
        with self.lock:
            results = dict(self.results)
            keys = [key for key, _ in self.threads]
        keep_hl, keep_lighter = mapped(self.config)
        line = {"snap": self.snap, "t": iso(self.started), "hl": {}, "lighter": {}, "failed": {}}
        answers = {}
        for key in keys:
            if key not in results:
                line["failed"][key] = "timeout"
            elif results[key][1] is None:
                line["failed"][key] = results[key][2] or "no answer"
            else:
                answers[key] = results[key]

        def part(key, fields, rows):
            at, doc, _ = answers[key]
            try:
                out = rows(doc)
            except Exception as exc:
                line["failed"][key] = "unexpected answer: %s: %s" % (type(exc).__name__, str(exc)[:120])
                return None
            return {"at": iso(at), "fields": fields, "rows": out}

        for key in keys:
            if key.startswith("hl:") and key in answers:
                got = part(key, HL_FIELDS, lambda doc: hl_rows(doc, self.symbols, keep_hl))
                if got is not None and (got["rows"] or key[3:] in HL_DEXES):
                    line["hl"][key[3:]] = got
        if "lighter:orderBookDetails" in answers:
            got = part("lighter:orderBookDetails", LIGHTER_FIELDS,
                       lambda doc: lighter_rows(doc, self.symbols, keep_lighter))
            if got is not None:
                line["lighter"]["orderBookDetails"] = got
        return line

    def finish(self):
        """Wait for the sources until the budget is spent, add the line to the day file, and return one short log
        text: rows kept, bytes added, when the last answer came (seconds after the start) and how long this call
        held the tick (its wait and its write)."""
        called = self.clock()
        self._wait(self.started + self.budget_s)
        line = self.collect()
        added = venue_store.append_line(venue_store.day_file(self.store, venue_store.PANEL, self.snap), line)
        with self.lock:
            last = max([at for at, _, _ in self.results.values()] or [self.started])
        rows = sum(len(part["rows"]) for venue in ("hl", "lighter") for part in line[venue].values())
        failed = ", ".join("%s %s" % item for item in sorted(line["failed"].items()))
        return "panel: %d hl dexes, %d rows, %d bytes, answers in %.2fs, held the tick %.2fs%s" % (
            len(line["hl"]), rows, added, last - self.started, self.clock() - called,
            "; failed: " + failed if failed else "")


def start(store, raw, snap, config, **kw):
    """A started Panel for the snapshot `raw` (its bytes, for the Omni symbols) saved under stamp `snap`."""
    return Panel(store, snap, omni_symbols(raw), config, **kw).start()
