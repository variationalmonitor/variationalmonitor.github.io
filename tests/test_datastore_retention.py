"""Raw snapshots are kept: the publish job's prune (ci/datastore.py, default retention) removes none of them.

A sealed day keeps only part of each reading and the readings cannot be fetched again, so the default must not
delete them. The function itself still prunes when it is asked for a short retention.
"""
import datetime as dt
import os
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "ci"))
import datastore  # noqa: E402


def make_store(root, first, days):
    """48 snapshots a day for `days` days from `first`, every day sealed. Returns the snapshot names."""
    os.makedirs(os.path.join(root, "snapshots"))
    os.makedirs(os.path.join(root, "days"))
    names = []
    for d in range(days):
        day = first + dt.timedelta(days=d)
        with open(os.path.join(root, "days", day.strftime("%Y-%m-%d") + ".json"), "w") as fh:
            fh.write("{}")
        for slot in range(48):
            t = day + dt.timedelta(minutes=30 * slot)
            name = t.strftime("%Y%m%dT%H%MZ") + ".json.gz"
            with open(os.path.join(root, "snapshots", name), "wb") as fh:
                fh.write(b"x")
            names.append(name)
    return names


class Retention(unittest.TestCase):
    FIRST = dt.datetime(2026, 11, 22)
    DAYS = 60

    def test_the_default_keeps_every_snapshot(self):
        with tempfile.TemporaryDirectory() as root:
            names = make_store(root, self.FIRST, self.DAYS)
            datastore.prune(root, now=self.FIRST + dt.timedelta(days=self.DAYS))
            self.assertEqual(sorted(os.listdir(os.path.join(root, "snapshots"))), sorted(names))

    def test_the_default_is_measured_in_years(self):
        self.assertGreaterEqual(datastore.RETENTION_DAYS, 3650)

    def test_a_short_retention_still_prunes_sealed_days_only(self):
        with tempfile.TemporaryDirectory() as root:
            names = make_store(root, self.FIRST, self.DAYS)
            datastore.prune(root, days=14, now=self.FIRST + dt.timedelta(days=self.DAYS))
            left = os.listdir(os.path.join(root, "snapshots"))
            self.assertLess(len(left), len(names))
            self.assertGreaterEqual(len(left), datastore.KEEP_NEWEST)
            self.assertIn(names[-1], left)


if __name__ == "__main__":
    unittest.main()
