"""Retention frequency, inactivity boundaries and public trend shape."""
from datetime import date
import unittest

from pipeline.reports import retention_activity as activity


class RetentionActivityTests(unittest.TestCase):
    def test_age_week_days_exclude_first_trade_and_incomplete_weeks_and_mask_sparse_cells(self):
        state = activity.Activity(date(2026, 2, 7))
        list(state.observe((date.fromisoformat(day), dict.fromkeys(wallets, 1), {}) for day, wallets in [
            ("2026-01-24", [0, 2, 3, 4, 5]), ("2026-01-25", [0, 2, 3, 4, 5]),
            ("2026-01-31", [0]), ("2026-02-01", [0]), ("2026-02-04", [1]), ("2026-02-05", [1]),
        ]))
        doc = {"through": "2026-02-07", "cohorts": [{"month": "2026-01", "returned": [5, 1]},
                                                    {"month": "2026-02", "returned": [None, None]}]}
        output = state.first_trade_days(doc, 5)
        self.assertEqual(output["cohorts"][0]["returned"], [5, 1])
        self.assertEqual(output["cohorts"][0]["days"], [6, None])
        self.assertEqual(output["cohorts"][1]["days"], [None, None])
        self.assertNotIn("days", doc["cohorts"][0])
        doc["cohorts"][0]["returned"][0] = 6
        with self.assertRaisesRegex(ValueError, "returning traders differ"):
            state.first_trade_days(doc, 5)

    def test_new_days_cannot_be_differenced_to_reveal_a_small_increment(self):
        # W1 returners become eligible seven days after each first trade.
        events = [("2026-12-07", range(5)), ("2026-12-08", range(7)),
                  ("2026-12-09", range(5, 10)), ("2026-12-10", range(7, 10))]
        for end, n, expected in [(14, 5, 5), (15, 7, None), (16, 10, 10), (17, 10, 10)]:
            state = activity.Activity(date(2026, 12, end))
            list(state.observe((date.fromisoformat(d), dict.fromkeys(ids, 1), {}) for d, ids in events))
            doc = {"through": f"2026-12-{end}", "cohorts": [{"month": "2026-12", "returned": [n]}]}
            row = state.first_trade_days(doc, 5)["cohorts"][0]
            self.assertEqual(row["days"], [expected])
            self.assertEqual(row["returned"], [n])

    def test_28_full_days_uses_first_activity_in_week_and_rolls_follow_up(self):
        first, next_week = date(2026, 3, 1), date(2026, 3, 8)
        state = activity.Activity(next_week)
        list(state.observe((date.fromisoformat(day), dict.fromkeys(wallets, 1), {}) for day, wallets in [
            ("2026-01-25", [4, 5]), ("2026-01-26", [3]), ("2026-02-22", [1]),
            ("2026-02-23", [1, 2, 3, 4, 5]), ("2026-02-24", [2, 3]), ("2026-03-02", [4]),
        ]))
        self.assertEqual(list(state.categories[first][k] for k in activity.GROUPS), [1, 1, 1, 2])
        self.assertEqual(state.weekly_days[first][2], 2)
        self.assertEqual(state.reactivated[first], {4, 5})
        weekly = dict(as_of="2026-03-09T00:00:00Z", through="2026-03-08", rows=[
            dict(through="2026-03-01", current=5, returned=1), dict(through="2026-03-08", current=1, returned=1),
        ])
        weeks = {first: dict.fromkeys(range(1, 6), 1), next_week: {4: 1}}
        counts = {first: (1, 0, 0, 0, 3, 1), next_week: (1, 0, 0, 0, 0, 0)}
        doc = state.trends(weeks, counts, weekly)
        self.assertEqual(doc["again"], [1, None])
        self.assertEqual(doc["follow"], [0.5, None])
        self.assertEqual((doc["pay4"], doc["pay5"]), ([3, 0], [1, 0]))
        doc["pay4"][0] = None
        with self.assertRaisesRegex(ValueError, "trends totals"):
            activity.check_public(doc)
