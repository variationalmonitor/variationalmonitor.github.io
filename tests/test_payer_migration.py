"""Identity joins, aggregate-only output and the shared offline/on-hour replay."""
from datetime import date
import gzip
import hashlib
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch

from pipeline.reports import payer_migration as pm, size_cohorts as size


class Migration(unittest.TestCase):
    def setUp(self):
        self.end = date(2026, 3, 1)
        self.before = [{1, 2}, {3}, {4}, set(), set(), {5}]
        self.after = [{1, 3, 6}, {7}, {2, 8}, set(), set(), {5}]
        self.prior = dict(end="2026-02-22", spend=[
            dict(label=name, n=n, active=[back])
            for name, n, back in zip(size.PAY_SPLIT, [2, 1, 1, 0, 0, 1], [2, 1, 0, 0, 0, 1])])
        self.trends = dict(dates=["2026-03-01"], continued=[4], fresh=[1], recent=[1], reactivated=[1],
                           pay0=[3], pay1=[1], pay2=[2], pay3=[0], pay4=[0], pay5=[1])
        self.row = pm.transition(self.before, self.after,
                                 {6: self.end.toordinal(), 7: self.end.toordinal()-15}, {8}, self.end)
        self.row["baseline"] = pm.baseline_counts(self.prior)

    def test_wallets_move_with_independent_entry_categories(self):
        pm.check(self.row, self.prior, self.trends, 0)
        self.assertEqual(self.row["counts"][0], [1, 0, 1, 0, 0, 0, 0])
        self.assertEqual(self.row["counts"][1][0], 1)
        self.assertEqual(self.row["counts"][2][-1], 1)
        self.assertEqual(self.row["counts"][5][5], 1)
        self.assertEqual([self.row[k][j] for j, k in enumerate(pm.SPLITS)], [1, 1, 1])

    def test_first_week_absences_cannot_inflate(self):
        self.row["counts"][0][-1] += 12345
        with self.assertRaisesRegex(ValueError, "origin totals"):
            pm.check(self.row, self.prior, self.trends, 0)

    def test_duplicate_wallet_or_private_field_fails(self):
        self.after[4].add(1)
        with self.assertRaisesRegex(ValueError, "overlapping"):
            pm.transition(self.before, self.after, {}, set(), self.end)
        self.row["owners"] = []
        with self.assertRaisesRegex(ValueError, "fields"):
            pm.check(self.row, self.prior, self.trends, 0)

    def test_cutoffs_use_28_day_totals_with_inclusive_lower_edges(self):
        minimum = 10 * size.MICRO
        groups = size.bands({1, 2}, [{1: minimum-1, 2: minimum-1}, {}, {}, {2: 1}], size.PAY_EDGES)
        self.assertEqual(groups[:2], [{1}, {2}])


class Bundle(unittest.TestCase):
    """One wallet on each Sunday. A second wallet first trades on rollover day."""
    first = date(2026, 2, 1)
    seed_end = date(2026, 3, 1)
    rollover = date(2026, 3, 8)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.source = Path(tmp.name) / "aggregates"
        self.source.mkdir()
        self.seed = self.source.parent / "seed" / size.SEED
        self.seed.parent.mkdir()
        self.fin = {"periods": [{"start": "2026-02-20", "end": "2026-03-01", "treasury_share": 0.1}]}
        self.daily = dict(columns=["date", "fees_to_treasury_spread_usd", "unused", "partial"], rows=[])
        self.tail = []
        self.weeks = []
        day = size.trade.FIRST
        with gzip.open(self.seed, "wb") as f:
            f.write(b"VMTS1")
            while day <= self.rollover:
                owners = [80000001] if day >= self.first and day.weekday() == 6 else []
                if day == self.rollover:
                    owners.append(80000002)
                self.daily["rows"].append([day.isoformat(), len(owners), None, False])
                if day <= self.seed_end:
                    f.write(struct.pack("<II", len(owners), len(owners)))
                    for owner in owners:
                        f.write(struct.pack("<IqIB", owner, size.MICRO, owner, 1))
                else:
                    self.tail.append([day.isoformat(), [[w, size.MICRO] for w in owners],
                                      [[w, 100 * size.MICRO] for w in owners]])
                if owners and day > self.first:
                    self.weeks.append(dict(through=day.isoformat(), prior=1, current=len(owners), returned=1))
                day += size.DAY
        for name, value in [("END", self.seed_end), ("DIGEST", hashlib.sha256(self.seed.read_bytes()).hexdigest())]:
            mock = patch.object(size, name, value)
            mock.start()
            self.addCleanup(mock.stop)

    def replay(self, close, tail=None, snapshot=None):
        day = close.isoformat()
        daily = dict(self.daily, coverage={"last_complete_day": snapshot or day},
                     rows=[row for row in self.daily["rows"] if row[0] <= day])
        (self.source / "daily.json").write_text(json.dumps(daily))
        if tail is not None:
            (self.source / "size-tail.json").write_text(json.dumps(dict(days=tail)))
        weeks = [w for w in self.weeks if w["through"] <= day]
        end = weeks[-1]["through"]
        ref = dict(as_of=size.trade.stamp(date.fromisoformat(end)), through=end, rows=weeks)
        cohort = dict(through=day, cohorts=[dict(month="2026-02", returned=[1] * len(weeks))])
        with patch.object(size, "seed_days", wraps=size.seed_days) as load:
            out = size.build_bundle(self.source, self.fin, day, ref, cohort)
            load.assert_called_once()
        self.assertNotIn("8000000", json.dumps(out[pm.NAME]))
        return out

    def test_only_a_complete_sunday_advances_migration(self):
        initial = self.replay(self.seed_end)
        saturday = self.replay(self.rollover - size.DAY, self.tail[:-1])
        self.assertEqual(initial[pm.NAME], saturday[pm.NAME])
        sunday = self.replay(self.rollover, self.tail)
        migration = sunday[pm.NAME]
        self.assertEqual(migration["weeks"][:-1], initial[pm.NAME]["weeks"])
        self.assertEqual(migration["through"], "2026-03-08")
        self.assertEqual(migration["as_of"], "2026-03-09T00:00:00Z")
        self.assertEqual(migration["weeks"][-1]["fresh"], [0, 1, 0, 0, 0, 0])
        self.assertEqual(migration["weeks"][-1]["counts"][1][1], 1)
        with self.assertRaisesRegex(ValueError, "coverage differs"):
            pm.check_public(initial[pm.NAME], sunday[size.NAME], sunday[size.TRENDS])
        with self.assertRaisesRegex(ValueError, "missing migration weeks"):
            pm.check_public(dict(migration, weeks=migration["weeks"][:-1]), sunday[size.NAME], sunday[size.TRENDS])
        with self.assertRaisesRegex(ValueError, "coverage differs"):
            pm.check_public(dict(migration, owners=[]), sunday[size.NAME], sunday[size.TRENDS])

    def test_missing_stale_or_tampered_inputs_fail_closed(self):
        with self.assertRaises(FileNotFoundError):
            self.replay(self.rollover)
        with self.assertRaisesRegex(ValueError, "missing latest close"):
            self.replay(self.rollover, self.tail[:-1])
        with self.assertRaisesRegex(ValueError, "snapshot close differs"):
            self.replay(self.rollover, self.tail, "2026-03-07")
        self.seed.write_bytes(b"tampered")
        with self.assertRaisesRegex(ValueError, "seed digest"):
            self.replay(self.seed_end)

    def test_public_site_checks_the_join_and_rejects_wallet_fields(self):
        import sys
        ci = str(Path(__file__).resolve().parents[1] / "ci")
        with patch.object(sys, "path", [ci] + sys.path):
            import public_site
        bundle = self.replay(self.rollover, self.tail)
        root = self.source.parent / "public"
        (root / "data").mkdir(parents=True)
        (root / "index.html").write_text("")
        (root / "data/meta.json").write_text("{}")
        for key in (pm.NAME, size.NAME, size.TRENDS):
            (root / "data" / (key + ".json")).write_text(json.dumps(bundle[key]))
        public_site.verify(root)
        migration = bundle[pm.NAME]
        path = root / "data" / (pm.NAME + ".json")
        for invalid in [dict(migration, through="2026-02-22"), dict(migration, owners=[]),
                        dict(migration, weeks=[dict(migration["weeks"][0], wallet="forbidden")]+migration["weeks"][1:])]:
            path.write_text(json.dumps(invalid))
            with self.assertRaisesRegex(ValueError, "invalid public"):
                public_site.verify(root)
        path.write_text('{"weeks":[],'+json.dumps(migration)[1:])
        with self.assertRaisesRegex(ValueError, "invalid public"):
            public_site.verify(root)
