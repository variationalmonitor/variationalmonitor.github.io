"""Revenue movements use the private complete-day ledger and publish aggregate groups only."""
from datetime import date, timedelta
from decimal import Decimal
import unittest

from pipeline.reports import payer_attribution as pa


def period(start, end):
    return {"start": (date.fromisoformat(start) - pa.DAY).isoformat(), "end": end}


def report_data():
    return [period("2027-01-01", "2027-01-14"), period("2027-01-15", "2027-01-31"),
            period("2027-02-01", "2027-02-14"), period("2027-02-15", "2027-02-28")]


def ledger(close):
    # One long-absent trader, two continuing traders, a new trader and a lost trader.
    jan = date(2027, 1, 1)
    feb = date(2027, 2, 1)
    first_seen = {1: jan.toordinal(), 2: jan.toordinal(), 3: jan.toordinal(),
                  4: feb.toordinal(), 5: (jan - timedelta(days=10)).toordinal()}
    inputs = {jan: {1: 100, 2: 80, 3: 30}, jan.replace(day=15): {1: 20},
              feb: {1: 150, 2: 50, 4: 11, 5: 41}, feb.replace(day=15): {1: 20}}
    result = pa.Ledger(report_data(), close, first_seen)
    day = jan
    while day <= close:
        result.observe(day, {owner: gross * pa.MICRO for owner, gross in inputs.get(day, {}).items()})
        day += pa.DAY
    return result


class PayerAttribution(unittest.TestCase):
    def test_monthly_and_two_report_bundle_use_the_actual_wallet_days(self):
        out = ledger(date(2027, 2, 28)).build()
        pa.check_public(out, report_data())
        self.assertEqual(len(out), 4)  # The two-monthly report bundle is the same comparison as the calendar pair.
        row = out["2027-01-01_2027-02-01_2027-02-28"]
        self.assertEqual(row, {"before": "2027-01-01", "prevEnd": "2027-01-31", "from": "2027-02-01",
                               "end": "2027-02-28", "prior": 230, "now": 272, "count": 3, "back": 2,
                               "up": 50, "upN": 1, "down": -30, "downN": 1, "continuing": 20,
                               "inactive": -30, "new": 11, "newN": 1, "rejoined": 41, "rejoinedN": 1})

    def test_report_rollover_excludes_unclosed_report_and_month(self):
        before = ledger(date(2027, 2, 27)).build()
        self.assertEqual(set(before), {"2027-01-01_2027-01-15_2027-01-31", "2027-01-15_2027-02-01_2027-02-14"})
        after = ledger(date(2027, 3, 5)).build()
        self.assertEqual(before, {key: after[key] for key in before})
        self.assertIn("2027-01-01_2027-02-01_2027-02-28", after)
        pa.check_public(after, report_data())

    def test_calendar_pairs_are_aligned_and_exclude_partial_periods(self):
        first, last = date(2026, 2, 21), date(2028, 3, 12)
        self.assertEqual(list(pa.calendar_windows(first, last, 12)), [(date(2027, 1, 1), date(2027, 12, 31))])
        self.assertEqual(list(pa.calendar_windows(first, last, 6))[0], (date(2026, 7, 1), date(2026, 12, 31)))
        self.assertEqual(list(pa.calendar_windows(first, last, 3))[0], (date(2026, 4, 1), date(2026, 6, 30)))
        self.assertEqual(list(pa.calendar_windows(first, last, 1))[-1], (date(2028, 2, 1), date(2028, 2, 29)))

    def test_retention_only_publishes_net_continuing_and_inactive_dollars(self):
        old = {1: Decimal('500000.005'), 2: 900000, 3: 100000}
        new = {1: 600000, 2: 600000, 4: 800000}
        row = pa.movement(old, new, {1, 2, 3})
        self.assertEqual(row, {"prior": 1.5, "now": 1.2, "count": 3, "back": 2,
                               "continuing": -0.2, "inactive": -0.1})
        pa.check_movement(row)
        self.assertEqual(set(row), pa.TIER_FIELDS)
        for invalid in (dict(row, wallet=2), dict(row, inactive=0.1), dict(row, back=4), dict(row, now=1.25)):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                pa.check_movement(invalid)

    def test_public_fields_signs_and_dates(self):
        out = ledger(date(2027, 2, 28)).build()
        key = "2027-01-01_2027-02-01_2027-02-28"
        for invalid in ({"owner": 1}, {"upN": 5}, {"newN": 0}, {"rejoined": -41}, {"prevEnd": "2027-01-30"},
                        {"end": "2027-03-04"}, {"now": float('nan')}, {"continuing": 30}, {"now": 273}):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                pa.check_public({key: dict(out[key], **invalid)}, report_data())


if __name__ == "__main__":
    unittest.main()
