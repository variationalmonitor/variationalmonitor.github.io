"""Heatmap funding and financing tie-outs from synthetic per-market files."""
from datetime import datetime, timedelta
import unittest

from tests.test_execution_compare import gate, outputs


END = datetime(2026, 12, 19, 5)
STAMP = "2026-12-19T05:00:00Z"


def sample(slots, rate=0):
    return {"ts": [(END - timedelta(minutes=30 * i)).strftime("%Y-%m-%dT%H:%MZ") for i in slots],
            "funding_ann": [rate for _ in slots]}


class FundingDetails(unittest.TestCase):
    def setUp(self):
        self.latest = {"as_of": STAMP, "rows": [{"ticker": t, "type": "swap"} for t in ("A", "B", "NEW")]}
        self.markets = {
            "P": {"type": "perp", "dates": ["2026-12-18"], "vol24h": [1], "funding_ann": [.11],
                  "intraday": sample(range(335, -1, -1))},
            "A": {"type": "swap", "dates": ["2026-11-18", "2026-12-16", "2026-12-18"],
                  "vol24h": [99, 1, 1], "fin_long_ann": [None, 0, .05], "fin_short_ann": [None, -.02, -.03]},
            "B": {"type": "swap", "dates": ["2026-12-17"], "vol24h": [3],
                  "fin_long_ann": [.02], "fin_short_ann": [0]},
            "NEW": {"type": "swap", "dates": []},
            "OLD": {"type": "swap", "dates": ["2026-12-18"], "vol24h": [100],
                    "fin_long_ann": [.1], "fin_short_ann": [.2]},
        }

    def build(self):
        result = outputs.funding_map_json(self.markets, "2026-12-19T00:00:00Z", self.latest)
        self.assertEqual(gate.funding_detail_errors(result, self.latest, self.markets), [])
        return result

    def test_active_swap_order_gaps_signed_rates_and_zero(self):
        result = self.build()
        self.assertEqual(result["swaps"], {
            "tickers": ["B", "A", "NEW"], "dates": ["2026-12-16", "2026-12-17", "2026-12-18"],
            "long": {"A": [0, None, .05], "B": [None, .02, None], "NEW": [None] * 3},
            "short": {"A": [-.02, None, -.03], "B": [None, 0, None], "NEW": [None] * 3},
        })
        self.assertEqual(result["avg7d"], {"P": 0})
        self.assertEqual(result["avg7d_count"], {"P": 336})
        self.assertEqual(result["rate"], {"P": [.11]})

    def test_sparse_week_and_missing_day(self):
        for slots, expected in ((range(335, 66, -1), None), (range(268, -1, -1), None),
                                (range(288), None), (range(0), None), ([335] + list(range(267, -1, -1)), -.04)):
            self.markets["P"]["intraday"] = sample(slots, -.04)
            result = self.build()
            self.assertEqual(result["avg7d_count"]["P"], len(slots))
            self.assertEqual(result["avg7d"]["P"], expected)

    def test_window_invalid_samples_and_duplicate_slot(self):
        data = sample(range(336, -2, -1))
        data["funding_ann"][0] = data["funding_ann"][-1] = 1
        data["funding_ann"][1:6] = [None, True, float("nan"), float("inf"), 10**500]
        data["ts"][6:8] = ["bad", None]
        data["ts"].insert(-2, "2026-12-19T04:59Z")
        data["funding_ann"].insert(-2, .5)
        data["funding_ann"][-2] = -.03
        self.markets["P"]["intraday"] = data
        result = self.build()
        self.assertEqual(result["avg7d_count"]["P"], 329)
        self.assertEqual(result["avg7d"]["P"], round(-.03 / 329, 9))

    def test_independent_gate_detects_corruption(self):
        for field, key, value in (("avg7d", "P", .1), ("avg7d_count", "P", 335),
                                  ("swaps", "tickers", ["A"]), ("swaps", "short", {})):
            result = self.build()
            result[field][key] = value
            self.assertTrue(gate.funding_detail_errors(result, self.latest, self.markets))
