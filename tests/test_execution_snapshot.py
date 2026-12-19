"""Synthetic, single-boundary Execution quotes. No API or stored order books."""
import json
import os
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "pipeline"))
import compare as C  # noqa: E402

with open(os.path.join(ROOT, "pipeline", "config", "venues.json")) as fh:
    CONFIG = json.load(fh)

SNAP = "20261202T0700Z"
AT = "2026-12-02T07:00:00Z"


def sample(ticker="BTC-PERP", **changes):
    return dict({"omni": ticker, "key": ticker, "size": "100k", "snap": SNAP, "src_store": "compare",
                 "omni_status": "ok", "omni_at": AT, "omni_bps": 1.2345,
                 "hl": "BTC", "hl_status": "ok", "hl_at": "2026-12-02T07:00:10.010Z",
                 "hl_book_bps": 3.1111, "hl_round_bps": 0.1234, "hl_fee_side_bps": 4.5, "matched": True,
                 "lighter": "BTC", "lighter_at": "2026-12-02T07:00:12.123Z", "lighter_matched": True,
                 "lighter_status": "ok", "lighter_book_bps": 4, "lighter_fee_side_bps": 0,
                 "omni_mid": 16789, "private": "never export"}, **changes)


def latest(*rows):
    return {"as_of": AT, "rows": list(rows) or [{"ticker": "BTC-PERP", "group": "crypto_majors"}]}


def make(*lines, markets=None):
    held = {}
    for r in lines:
        held.setdefault((r["key"], r["size"]), {}).setdefault(r["snap"], []).append(r)
    return C.snapshot(CONFIG, markets or latest(), held)


class Snapshot(unittest.TestCase):
    def test_capture_fees_precision_and_projection(self):
        doc = make(sample(), sample(size="1m", omni_status="not_quoted", omni_bps=None))
        self.assertEqual(doc["venues"], ["Omni", "Hyperliquid", "Lighter"])
        self.assertEqual((doc["boundary"], doc["asof"]), (AT, "2026-12-02T07:00:12.123Z"))
        row = doc["rows"][0]
        self.assertEqual(set(row), {"id", "kind", "group", "100k", "1m"})
        om, hl, lt = row["100k"]
        self.assertEqual([om["bps"], hl["bps"], lt["bps"]], [1.2345, 12.1111, 4])
        self.assertEqual((hl["coarse"], hl["roundingBps"], hl["gap_s"]), (True, .1234, 10.01))
        self.assertEqual(set(hl), {"bps", "fee", "symbol", "at", "coarse", "roundingBps", "matched",
                                   "gap_s", "unit"})
        self.assertIsNone(row["1m"][0])
        self.assertFalse(row["1m"][1]["matched"])
        self.assertIsNone(row["1m"][1]["gap_s"])
        self.assertNotIn("never export", json.dumps(doc))

    def test_no_medians_backfill_or_stale_dots(self):
        self.assertEqual(make()["rows"], [])
        self.assertEqual(make(sample(snap="20261202T0630Z"))["rows"], [])
        old = "2026-12-02T06:58:29Z"
        self.assertIsNone(make(sample(omni_at=old, hl_at=old, lighter_at=old))["asof"])
        self.assertEqual(make(sample(), markets={"as_of": None})["rows"], [])
        self.assertIsNone(make(sample(hl_at="2026-12-02T07:02:01Z"))["rows"][0]["100k"][1])
        for changed in [dict(matched=False), dict(hl_at="2026-12-02T07:00:45.001Z")]:
            point = make(sample(**changed))["rows"][0]["100k"][1]
            self.assertFalse(point["matched"])
        self.assertTrue(make(sample(hl_at="2026-12-02T07:00:45.000Z"))["rows"][0]["100k"][1]["matched"])

    def test_bad_depth_fees_symbols_and_placeholders(self):
        for changed in [dict(hl_status="insufficient_depth"), dict(hl_fee_side_bps=None), dict(hl="ETH"),
                        dict(hl_fee_side_bps=.9), dict(hl_round_bps=None), dict(hl_book_bps=float("nan")),
                        dict(hl_book_bps=10**500), dict(hl_round_bps=10**500)]:
            om, hl, lt = make(sample(**changed))["rows"][0]["100k"]
            self.assertTrue(om and lt)
            self.assertIsNone(hl)
        self.assertIsNone(make(sample(omni_bps=9000))["rows"][0]["100k"][0])
        self.assertIsNone(make(sample(lighter_fee_side_bps=1))["rows"][0]["100k"][2])
        proxy = sample("US100-SWAP", hl="xyz:XYZ100", hl_fee_side_bps=.9, lighter="US100")
        market = latest({"ticker": "US100-SWAP", "group": "tradfi_swap", "cls": "index"})
        self.assertEqual(make(proxy, markets=market)["rows"][0]["100k"][1:], [None, None])

    def test_supplement_only_same_boundary_swaps_and_million_size(self):
        markets = latest({"ticker": "GBPUSD-SWAP", "group": "tradfi_swap", "cls": "index",
                          "quote_at": AT, "ba100k_bps": 2},
                         {"ticker": "EURUSD-SWAP", "group": "tradfi_swap", "cls": "index"},
                         {"ticker": "ALT-PERP", "group": "other_crypto", "ba1m_bps": 4, "quote_at": AT},
                         {"ticker": "MORE-PERP", "group": "other_crypto", "ba100k_bps": 6, "quote_at": AT},
                         {"ticker": "OLD-PERP", "group": "other_crypto", "ba1m_bps": 3,
                          "quote_at": "2026-12-02T06:58:29Z"})
        rows = make(markets=markets)["rows"]
        self.assertEqual([r["id"] for r in rows], ["GBPUSD-SWAP", "EURUSD-SWAP", "ALT-PERP"])
        self.assertEqual(rows[0]["kind"], "fx")
        self.assertEqual(rows[1]["100k"], [None, None, None])
        self.assertEqual(rows[2]["1m"][0]["bps"], 4)

    def test_build_check_and_historical_results_independent(self):
        with tempfile.TemporaryDirectory() as store, patch.dict(os.environ, {"VM_COMPARE_PUBLISH": "on"}):
            os.mkdir(os.path.join(store, "compare"))
            with open(os.path.join(store, "compare", "2026-12-02.jsonl"), "w") as f:
                f.write(json.dumps(sample()) + "\n")
            doc = C.build(CONFIG, store, latest())
            self.assertEqual(C.check(CONFIG, store, doc, latest()), [])
            self.assertIsNone(doc["range"]["30D"]["BTC-PERP"]["100k"]["hl"])
            doc["snapshot"]["rows"][0]["100k"][1]["bps"] += 1
            self.assertTrue(C.check(CONFIG, store, doc, latest()))
