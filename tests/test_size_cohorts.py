"""Historical weekly sizing, privacy and authentication at the publishing boundary."""
from datetime import date
from hashlib import sha256
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from pipeline.reports import size_cohorts as sc

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ci"))
import archive


def history(small=False, owners=range(72), extra_weeks=0):
    ends = [date(2026, 2, 1) + k * sc.WEEK for k in range(5 + extra_weeks)]
    # Payers cross each threshold only with all four weeks.
    pay = [4, 10, 100, 1000, 10000, 100000]
    amounts = {i: pay[i // 12] * sc.MICRO // 4 for i in owners}
    weeks = {d: dict(amounts) for d in ends}
    if small:
        weeks[ends[-1]] = {i: v for i, v in amounts.items() if 11 <= i < 53 or 60 <= i < 65}
    groups = {d: {i: i % 6 for i in amounts} for d in ends}
    activity = {d: {i: (1, 4, 8, 12, 20)[i % 5] // 4 for i in amounts} for d in ends[:3]}
    for end in ends[3:]:
        activity[end] = {i: ((1, 4, 8, 12, 20)[i % 5] + 3) // 4 for i in amounts}
    rows = []
    for i, end in enumerate(ends[:-1]):
        paid = sc.bands(weeks[end], [weeks[d] for d in ends[i-3:i+1]], sc.PAY_EDGES) if i >= 3 else None
        rows.append(sc.split_week(weeks, groups, ends, i, paid, activity))
    return dict(as_of=sc.trade.stamp(ends[-1]), through=ends[-1].isoformat(),
                weeks=rows)


class SizeReport(unittest.TestCase):
    def test_four_weeks_grouping_and_next_week_revenue(self):
        doc = history()
        sc.check_public(doc)
        self.assertEqual(doc["weeks"][2]["spend"], [])
        self.assertEqual(doc["weeks"][2]["frequency"], [])
        week = doc["weeks"][-1]
        self.assertEqual([r["label"] for r in week["spend"]], list(sc.PAY_SPLIT))
        self.assertEqual([r["label"] for r in week["frequency"]], list(sc.FREQ_LABELS))
        self.assertEqual([r["n"] for r in week["frequency"]], [15, 15, 14, 14, 14])
        row = week["spend"][-1]
        self.assertEqual((row["n"], row["base"], row["revenue"]), (12, 300000, [300000]))
        row["base"] += 1
        with self.assertRaisesRegex(ValueError, "dollars"):
            sc.check_public(doc)
        row["base"] -= 1
        week["weeklyTop"] = []
        with self.assertRaisesRegex(ValueError, "invalid baseline"):
            sc.check_public(doc)

    def test_full_bands_publish_singletons_and_sparse_return_revenue(self):
        doc = history(True)
        sc.check_public(doc)
        week = doc["weeks"][-1]
        self.assertEqual([r["label"] for r in week["balance"]], list(sc.BAL_LABELS))
        self.assertEqual([r["label"] for r in week["spend"]], list(sc.PAY_SPLIT))
        spend = week["spend"]
        self.assertEqual([(r["active"][0], r["revenue"][0]) for r in (spend[0], *spend[-2:])],
                         [(1, 1), (5, 12500), (5, 125000)])
        spend[0]["revenue"][0] = None
        with self.assertRaisesRegex(ValueError, "invalid amount"):
            sc.check_public(doc)

    def test_empty_groups_remain_in_their_own_bands_and_require_zero_dollars(self):
        doc = history(owners=[i for i in range(60) if i % 6 != 5])
        sc.check_public(doc)
        week = doc["weeks"][-1]
        for kind in ("balance", "spend"):
            row = week[kind][-1]
            self.assertEqual((row["n"], row["base"], row["active"], row["revenue"]), (0, 0, [0], [0]))
            row["base"] = 0.01
            with self.assertRaisesRegex(ValueError, "empty group"):
                sc.check_public(doc)
            row["base"] = 0
            row["revenue"][0] = 0.01
            with self.assertRaisesRegex(ValueError, "empty group"):
                sc.check_public(doc)
            row["revenue"][0] = 0

    def test_keeps_a_singleton_in_each_highest_band(self):
        doc = history(owners=[*[i for i in range(60) if i % 6 != 5], 71])
        sc.check_public(doc)
        for kind in ("balance", "spend"):
            row = doc["weeks"][-1][kind][-1]
            self.assertEqual((row["n"], row["base"], row["active"], row["revenue"]), (1, 25_000, [1], [25_000]))

    def test_movement_uses_same_tier_and_combination_counts_and_dollars(self):
        doc = history(True)
        week = doc["weeks"][-1]
        highest = week["attribution"]["spend0"]
        self.assertEqual(highest, {"prior": 300000, "now": 125000, "count": 12, "back": 5,
                                   "continuing": 0, "inactive": -175000})
        combined = week["attribution"]["spend6"]
        self.assertEqual(combined, {"prior": 330000, "now": 137500, "count": 24, "back": 10,
                                    "continuing": 0, "inactive": -192500})
        for field, value in (("wallet", 71), ("upN", 1), ("back", 4), ("inactive", -1)):
            with self.subTest(field=field):
                week["attribution"]["spend0"] = dict(highest, **{field: value})
                with self.assertRaises(ValueError):
                    sc.check_public(doc)
        week["attribution"]["spend0"] = highest
        sc.check_public(doc)

    def test_reject_merged_or_reordered_groups(self):
        doc = history()
        spend = doc["weeks"][-1]["spend"]
        spend[-1]["label"] = "≥$10K"
        with self.assertRaisesRegex(ValueError, "invalid spend bands"):
            sc.check_public(doc)
        spend[-1]["label"] = sc.PAY_SPLIT[-1]
        balance = doc["weeks"][0]["balance"]
        balance[0], balance[1] = balance[1], balance[0]
        with self.assertRaisesRegex(ValueError, "invalid balance bands"):
            sc.check_public(doc)

    def test_block_private_fields_and_non_numeric_or_subcent_amounts(self):
        doc = history()
        row = doc["weeks"][0]["balance"][0]
        row["owner"] = 3
        with self.assertRaisesRegex(ValueError, "unsafe group"):
            sc.check_public(doc)
        del row["owner"]
        for amount in (None, True, "4.00", float("inf"), float("nan"), -1, 1.001):
            with self.subTest(amount=amount):
                row["revenue"][0] = amount
                with self.assertRaisesRegex(ValueError, "invalid amount"):
                    sc.check_public(doc)

    def test_checks_counts_and_revenue_past_the_first_follow_up_week(self):
        doc = history(extra_weeks=1)
        sc.check_public(doc)
        row = doc["weeks"][-2]["frequency"][0]
        row["active"][1] -= 1
        with self.assertRaisesRegex(ValueError, "returning counts differ"):
            sc.check_public(doc)
        row["active"][1] += 1
        row["revenue"][1] += 1
        with self.assertRaisesRegex(ValueError, "returning dollars differ"):
            sc.check_public(doc)

    def test_sunday_rollover_reprices_each_day_and_fails_closed(self):
        close = date(2026, 12, 20)
        history_days = []
        daily = {"rows": [], "columns": ["date", "fees_to_treasury_spread_usd"]}
        first = date(2026, 12, 14)
        for i in range(7):
            d = first + i * sc.DAY
            history_days.append((d, {7: sc.MICRO}, {7: 2} if d == close else {}))
            daily["rows"].append([d.isoformat(), 1, None, False])
        with patch.object(sc.trade, "FIRST", first - sc.WEEK), patch.object(sc.spreads, "shares_in_force",
                return_value={d.isoformat(): (0.1 if d == first else 0.2) for d, _, _ in history_days}):
            observer = Mock()
            def read(rows):
                return sc.weekly_inputs([(first - sc.WEEK + i * sc.DAY, {}, {}) for i in range(7)] + rows,
                                        daily, [{"end": close.isoformat()}], close, observer)
            for i in range(7):
                daily["rows"].append([(first - sc.WEEK + i * sc.DAY).isoformat(), 0, None, False])
            sc.spreads.shares_in_force.return_value.update({row[0]: 0.2 for row in daily["rows"][7:]})
            weeks, groups = read(history_days)
            self.assertEqual(weeks[close][7], 40 * sc.MICRO)
            self.assertEqual(groups[close], {7: 2})
            self.assertEqual([call.args for call in observer.observe.call_args_list[-7:]],
                             [(d, {7: sc.MICRO * (10 if d == first else 5)}) for d, _, _ in history_days])
            with self.assertRaisesRegex(ValueError, "missing latest"):
                read(history_days[:-1])
            with self.assertRaisesRegex(ValueError, "duplicate"):
                read(history_days[1:])
            daily["rows"][1][1] = 2
            with self.assertRaisesRegex(ValueError, "reconciliation"):
                read(history_days)

    def test_tail_rejects_duplicate_wallet_records(self):
        with self.assertRaisesRegex(ValueError, "wallet records"):
            list(sc.tail_days({"days": [["2026-12-15", [[0, 4], [0, 5]], []]]}))

    def test_size_archive_requires_verified_download_and_digest(self):
        body = b"test-only"
        def download(cmd, **kw):
            self.assertEqual(cmd[3], "size-bootstrap-2026-12-14")
            self.assertEqual(cmd[7], sc.SEED)
            (Path(cmd[-1]) / sc.SEED).write_bytes(body)
        with tempfile.TemporaryDirectory() as root, patch.object(archive, "prepare_first_trade_seed"), \
                patch.object(archive, "verify_remote"), patch.object(archive, "require_private") as private, \
                patch.object(archive.subprocess, "run", side_effect=download):
            dest = Path(root) / "onchain" / "seed" / sc.SEED
            with self.assertRaisesRegex(ValueError, "digest"):
                archive.prepare_cohort_seeds(root, {})
            self.assertFalse(dest.exists())
            private.assert_called_once()
            with patch.object(sc, "DIGEST", sha256(body).hexdigest()):
                archive.prepare_cohort_seeds(root, {})
            self.assertEqual(dest.stat().st_mode & 0o777, 0o600)
            self.assertEqual(dest.read_bytes(), body)
