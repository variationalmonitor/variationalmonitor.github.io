"""Shared fixtures of the venue capture tests (test_venue_store, test_venue_books, test_venue_panel): stub books
and an Omni reading built from pipeline/config/venues.json, and the import of the pipeline modules under test. Not a
test module itself."""
import calendar
from decimal import Decimal
import importlib.util
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]


def pipeline(*names):
    """Pipeline modules by name ("capture_hl", "sources.hyperliquid"), imported together as test_relay_backfill.py
    does: the pipeline's `sources` is a namespace package that tools/ on sys.path (put there by other tests) would
    shadow. Top-level modules stay in sys.modules, so ci/capture.py's own imports of them get these very modules;
    the `sources` modules are taken out again, so a module imported in one call and its sources in another may hold
    different copies of them (patch a module through the one that calls it)."""
    own = lambda k: k == "sources" or k.startswith("sources.")
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [str(ROOT / "pipeline")] + [p for p in sys.path if Path(p or ".").resolve() != ROOT / "tools"]
    try:
        return [importlib.import_module(name) for name in names]
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)


(capture_hl,) = pipeline("capture_hl")


def load_module(name, path):
    """A module from its file, leaving sys.path as it was (ci/capture.py puts ci/ first)."""
    saved = list(sys.path)
    try:
        spec = importlib.util.spec_from_file_location(name, path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    finally:
        sys.path[:] = saved


CONFIG = capture_hl.load_config()
NOW = calendar.timegm((2026, 11, 24, 10, 0, 1, 0, 0, 0))
STAMP = "20261124T1000Z"
DAY = "2026-11-24"


# ---------------------------------------------------------------- fixtures

def book(mid, step, size, levels, time_ms, decimals=1, size_decimals=5, counts=False):
    """A book of `levels` exact price levels a side around `mid`, sizes growing away from the best."""
    def fmt(value, places):
        return "%.*f" % (places, value)
    bids = [{"px": fmt(mid - step * (i + 1), decimals), "sz": fmt(size * (1 + i % 7), size_decimals)} for i in range(levels)]
    asks = [{"px": fmt(mid + step * (i + 1), decimals), "sz": fmt(size * (1 + i % 5), size_decimals)} for i in range(levels)]
    if counts:
        for i, level in enumerate(bids + asks):
            level["n"] = 1 + i % 9
    return {"time": time_ms, "levels": [bids, asks]}


MIDS = {"xyz:SP500": 6800.0, "xyz:XYZ100": 27000.0, "xyz:GOLD": 4100.0, "xyz:SILVER": 51.0, "xyz:CL": 59.0,
        "BTC": 60250.0, "ETH": 1680.0, "SOL": 72.0, "HYPE": 31.0}


def hl_books():
    """What fetch_live returns: every mapped coin's finest book, and coarser ones for two thin coins."""
    out = {}
    for market in CONFIG["markets"]:
        mid = MIDS[market["hl"]]
        out[market["hl"]] = {"finest": dict(book(mid, mid * 1e-5, 2e5 / mid, 20, NOW * 1000 - 200, 3, 4, True),
                                            coin=market["hl"])}
    out["SOL"]["nsf5"] = dict(book(72.0, 0.01, 5000, 20, NOW * 1000 - 200, 2, 2, True), coin="SOL")
    out["HYPE"]["nsf4"] = dict(book(31.0, 0.01, 9000, 20, NOW * 1000 - 200, 2, 2, True), coin="HYPE")
    return out


def hl_universes():
    return {"xyz": {m["hl"]: {"name": m["hl"], "deployerFeeScale": "1.0", "growthMode": "enabled"}
                    for m in CONFIG["markets"] if m.get("hl_dex") == "xyz"}}


def lighter_reading():
    """What fetch_lighter returns: a deep book for every mapped market, and the /orderBooks listing."""
    books, markets = {}, {}
    for market in CONFIG["markets"]:
        spec = market["lighter"]
        mid = MIDS[market["hl"]]
        books[spec["id"]] = dict(book(mid, mid * 2e-5, 3e4 / mid, 400, NOW * 1000 - 300, 4, 5), src="ws")
        markets[spec["id"]] = {"symbol": spec["symbol"], "status": "active", "market_type": "perp", "taker_fee": "0.0000"}
    return {"books": books, "markets": markets}


def omni_doc():
    listings = []
    for market in CONFIG["markets"]:
        mid = MIDS[market["hl"]]
        listings.append({"ticker": market["omni"], "contract_type": "perpetual", "volume_24h": "1",
                         "open_interest": {"long_open_interest": "1", "short_open_interest": "1"},
                         "quotes": {"updated_at": "2026-11-24T10:00:01.000000000Z",
                                    "size_100k": {"bid": "%.4f" % (mid * 0.9998), "ask": "%.4f" % (mid * 1.0002)},
                                    "size_1m": {"bid": "%.4f" % (mid * 0.999), "ask": "%.4f" % (mid * 1.001)}}})
    for ticker in ("ATOM-PERP", "1000PEPE-PERP", "TSLA-PERP", "LIGHTER-PERP"):
        listings.append({"ticker": ticker, "contract_type": "perpetual", "volume_24h": "1",
                         "open_interest": {"long_open_interest": "1", "short_open_interest": "1"}})
    return {"listings": listings, "cumulative_volume": "1", "total_volume_24h": "1", "open_interest": "1", "tvl": "1",
            "num_markets": len(listings)}


OMNI_RAW = json.dumps(omni_doc()).encode()


def Dec(text):
    return Decimal(text)
