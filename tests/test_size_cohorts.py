"""Historical weekly sizing, privacy and authentication at the publishing boundary."""
from datetime import date
from hashlib import sha256
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from pipeline.reports import size_cohorts as sc

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ci"))
import archive


def history(small=False):
    ends = [date(2026, 2, 1) + k * sc.WEEK for k in range(5)]
    # All balances have enough returners. Payers cross each threshold only with all four weeks.
    pay = [4, 10, 100, 1000, 10000, 100000]
    amounts = {i: pay[i // 12] * sc.MICRO // 4 for i in range(72)}
    weeks = {d: dict(amounts) for d in ends}
    if small:
        weeks[ends[-1]] = {i: v for i, v in amounts.items() if 11 <= i < 53 or 60 <= i < 65}
    groups = {d: {i: i % 6 for i in amounts} for d in ends}
    return dict(as_of=sc.trade.stamp(ends[-1]), through=ends[-1].isoformat(),
                weeks=[sc.split_week(weeks, groups, ends, i) for i in range(4)])


class SizeReport(unittest.TestCase):
    def test_four_weeks_grouping_and_next_week_revenue(self):
        doc = history()
        sc.check_public(doc)
        self.assertEqual(doc["weeks"][2]["spend"], [])
        row = doc["weeks"][-1]["weeklyTop"][-1]
        self.assertEqual((row["n"], row["base"], row["revenue"]), (12, 300000, [300000]))
        row["base"] += 0.02
        with self.assertRaisesRegex(ValueError, "dollars"):
            sc.check_public(doc)

    def test_suppressed_companion_cannot_be_reconstructed_from_optional_split(self):
        doc = history(True)
        sc.check_public(doc)
        week = doc["weeks"][-1]
        self.assertEqual([r["active"][0] for r in week["weeklyTop"]], [5, 5])
        self.assertIsNone(week["spend"][0]["revenue"][0])
        self.assertIsNone(week["spend"][-1]["revenue"][0])
        self.assertTrue(all(r["revenue"][0] is None for r in week["weeklyTop"]))
        week["weeklyTop"][0]["revenue"][0] = 123
        with self.assertRaisesRegex(ValueError, "suppressed"):
            sc.check_public(doc)

    def test_block_private_fields_and_unpaired_revenue(self):
        doc = history()
        row = doc["weeks"][0]["balance"][0]
        row["owner"] = 3
        with self.assertRaisesRegex(ValueError, "unsafe group"):
            sc.check_public(doc)
        del row["owner"]
        row["revenue"][0] = None
        with self.assertRaisesRegex(ValueError, "companion"):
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
            def read(rows):
                return sc.weekly_inputs([(first - sc.WEEK + i * sc.DAY, {}, {}) for i in range(7)] + rows,
                                        daily, [{"end": close.isoformat()}], close)
            for i in range(7):
                daily["rows"].append([(first - sc.WEEK + i * sc.DAY).isoformat(), 0, None, False])
            sc.spreads.shares_in_force.return_value.update({row[0]: 0.2 for row in daily["rows"][7:]})
            weeks, groups = read(history_days)
            self.assertEqual(weeks[close][7], 40 * sc.MICRO)
            self.assertEqual(groups[close], {7: 2})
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
