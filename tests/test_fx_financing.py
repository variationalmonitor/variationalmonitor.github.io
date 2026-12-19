"""Replay the same payment as a stored and a newly collected FX reading."""
from datetime import datetime
import unittest

from pipeline.market import financing, classify


class FXFinancing(unittest.TestCase):
    def test_identical_for_new_and_archived_observations(self):
        classifier = classify.Classifier({})
        for ticker in ("EURUSD-SWAP", "GBPUSD-SWAP"):
            self.assertEqual(classifier.fin_cfg[ticker].get("family"), "fx")
            cfg = classifier.fin_cfg[ticker]
            for date, multiple in [(16, 3), (18, 1)]:
                t = datetime(2026, 12, date, 23)
                row = dict(fin_basis="unconfigured", fin_raw_long=.06, fin_raw_short=-.03,
                           fin_pay=t.strftime("%Y-%m-%dT22:05:00Z"))
                restored = financing.recover_fx(cfg, t, row)
                self.assertEqual(restored["fin_mult"], multiple)
                self.assertAlmostEqual(restored["fin_long_ann"], .06 / multiple)
                self.assertAlmostEqual(restored["fin_short_ann"], -.03 / multiple)
                self.assertEqual(row["fin_basis"], "unconfigured")
                self.assertIs(financing.recover_fx(cfg, t, restored), restored)

    def test_no_imputed_or_mismatched_payments(self):
        cfg = {"roll":"wed", "benchmark":False}
        row = dict(fin_basis="unconfigured", fin_raw_long=.03, fin_raw_short=.00, fin_pay="2026-12-18T22:05:00Z")
        t = datetime(2026, 12, 18, 23)
        self.assertEqual(financing.recover_fx(cfg, t, row)["fin_short_ann"], 0)
        for bad in (dict(row, fin_pay=None), dict(row, fin_raw_long=None), dict(row, fin_raw_short=None),
                    dict(row, fin_basis="no_payment"), dict(row, fin_long_ann=0)):
            self.assertIs(financing.recover_fx(cfg, t, bad), bad)
        holiday = dict(row, fin_pay="2026-12-23T22:05:00Z")
        self.assertIs(financing.recover_fx(cfg, datetime(2026, 12, 23, 23), holiday), holiday)

    def test_invalid_side_never_becomes_a_rate(self):
        cfg = {"roll": "wed", "benchmark": False}
        t = datetime(2026, 12, 18, 23)
        for bad in (True, False, float("nan"), 10**500, "bad", "Infinity", None):
            row = dict(fin_basis="unconfigured", fin_raw_long=bad, fin_raw_short=.03, fin_pay="2026-12-18T22:05:00Z")
            self.assertIs(financing.recover_fx(cfg, t, row), row)
            live = financing.normalise(cfg, t, dict(annualized_long_rate="0.03", annualized_short_rate=bad))
            self.assertEqual((live["long"], live["short"]), (None, None))
        self.assertEqual(financing.normalise(cfg, t, dict(annualized_long_rate="0.03", annualized_short_rate="0"))["long"], .03)
