"""Verified payout order and daily spread retention through the publish fallback."""
import gzip
import json
import os
from pathlib import Path
import sqlite3
import shutil
import subprocess
import sys
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

from ci import onchain as CI
from ci import store_copy as SC
from pipeline.onchain import retention as R

DAY = R.midnight("2026-12-07")
AT = DAY + R.SIX
A, B, C, D, TOKEN, DIST = ("0x%040x" % x for x in range(1, 7))
HISTORY = "11111111-2222-3333-4444-555555555555." + DIST[2:] + ".1"
KEY = bytes(range(32))


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value))


class Clock:
    def ts(self, block):
        return DAY + block - 1

    def fetch(self, blocks):
        list(blocks)


def feed(rows, chain="arbitrum", **values):
    facts = {"chain": chain, "token": TOKEN, "distributor": DIST, "from_block": 1, "lists": {"exclude": []}, "payout_history": HISTORY}
    return {"key": R.identity(facts), "proof": "verified-generation", "token": {"address": TOKEN, "chain": chain, "payout_history": HISTORY},
            "since": DAY - 1, "until": AT + 8 * R.DAY, "first_at": rows[0][0] if rows else None, "rows": rows,
            "gap": False} | values


def payout(block, index, owner):
    return [Clock().ts(block), block, index, owner]


class Retention(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.executescript("CREATE TABLE pools(id INTEGER, user INTEGER, block INTEGER); CREATE TABLE addr(id INTEGER, a BLOB);")
        self.db.executemany("INSERT INTO addr VALUES (?, ?)", ((i, bytes.fromhex(a[2:])) for i, a in enumerate((A, B, C, D))))
        self.db.executemany("INSERT INTO pools VALUES (?, ?, ?)", [(0, 0, 1), (1, 0, 1), (2, 1, 1), (3, 2, 1), (4, 3, 1)])
        self.idx = dict(zip(range(5), range(5)))

    def tearDown(self):
        self.db.close()

    def day(self, calc, offset, trades):
        calc.day(self.db, SimpleNamespace(last_paid=[-1, -1, -1, -1, 0]), self.idx,
                 DAY + offset * R.DAY, offset * R.DAY + 1, (offset + 1) * R.DAY, trades)

    def test_real_order_distinct_owners_cutoff_and_rolling_window(self):
        rows = [payout(100, 1, A), payout(100, 4, B), payout(100, 6, C), payout(110, 1, B),
                payout(R.SIX + 1, 1, D)]
        calc = R.Retention(feed(rows), None, Clock(), AT + 8 * R.DAY + 1)
        trades = [(100, 0, 0), (100, 2, 1), (100, 3, 1), (100, 5, 2),
                  (100, 7, 3), (R.SIX + 1, 2, 4)]
        self.day(calc, 0, trades)
        for offset in range(1, 8):
            self.day(calc, offset, [])
        series = calc.result()["public"]
        self.assertTrue(R.validate_public(series))
        self.assertEqual(series["as_of"], R.iso(AT + 7 * R.DAY))
        self.assertEqual(series["trading"]["daily"][0], {"at": R.iso(DAY + 99), "metric": {"traded": 0, "eligible": 1}})
        self.assertEqual(series["trading"]["daily"][1], {"at": R.iso(AT), "metric": {"traded": 2, "eligible": 2}})
        self.assertEqual(series["trading"]["daily"][7]["metric"], {"traded": 2, "eligible": 2})
        self.assertEqual(series["trading"]["daily"][8]["metric"], {"traded": 0, "eligible": 2})
        self.assertIsNone(calc.state["wallets"][B], "post-payout trading and repeat claims never add the owner")
        self.assertIsNone(calc.state["wallets"][C], "a spread after claim cannot prove prior trading")

    def test_partial_window_and_next_06_bucket(self):
        rows = [payout(R.SIX + 61, 0, A)]
        calc = R.Retention(feed(rows), None, Clock(), AT + 8 * R.DAY + 1)
        self.day(calc, 0, [(R.SIX + 1, 0, 0), (R.SIX + 62, 0, 0)])
        first = {"at": R.iso(AT + 60), "metric": {"traded": 0, "eligible": 1}}
        self.assertEqual(calc.result()["public"]["trading"]["daily"], [first])
        self.day(calc, 1, [])
        self.assertEqual(calc.result()["public"]["trading"]["daily"],
                         [first, {"at": R.iso(AT + R.DAY), "metric": {"traded": 1, "eligible": 1}}])

    def test_payout_at_06_has_one_reading_with_all_events_through_the_cutoff(self):
        rows = [payout(R.SIX + 1, 1, A)]
        calc = R.Retention(feed(rows), None, Clock(), AT + 1)
        self.day(calc, 0, [(R.SIX + 1, 0, 0), (R.SIX + 1, 2, 1)])
        self.assertEqual(calc.result()["public"]["trading"]["daily"],
                         [{"at": R.iso(AT), "metric": {"traded": 1, "eligible": 1}}])

    def test_cross_chain_equal_seconds_cannot_prove_order(self):
        rows = [[DAY + 99, 400_000, 0, A], [DAY + 99, 400_000, 1, D]]
        calc = R.Retention(feed(rows, "ethereum"), None, Clock(), AT + 1)
        self.day(calc, 0, [(100, 0, 0), (100, 2, 0), (100, 3, 4)])
        self.assertEqual(calc.result()["public"]["trading"]["daily"][0]["metric"], {"traded": 0, "eligible": 0})
        self.assertEqual(calc.result()["public"]["trading"]["daily"][1]["metric"], {"traded": 0, "eligible": 1})

    def test_missing_coverage_does_not_write_a_new_cutoff(self):
        calc = R.Retention(feed([payout(100, 1, A)]), None, Clock(), AT)
        self.day(calc, 0, [])
        self.assertEqual(calc.result()["public"]["as_of"], R.iso(DAY + 99),
                         "the index cannot prove all blocks at a second equal to its frontier")
        with self.assertRaisesRegex(ValueError, "retention has a gap"):
            resumed = R.Retention(feed([payout(100, 1, A)]), None, Clock(), AT + 2 * R.DAY)
            self.day(resumed, 1, [])


class PayoutPages(unittest.TestCase):
    def test_mid_page_generation_change_loses_coverage(self):
        row1, row2 = payout(100, 1, A), payout(100, 2, B)
        page1 = dict(feed([row1], until=AT), next=":".join(map(str, row1[:3])))
        page2 = dict(page1, rows=[row2], proof="replayed", next=None)
        pages = iter((page1, page2))
        with self.assertRaisesRegex(ValueError, "proof changed"):
            R.read_payouts(DAY - 1, AT, None, page_reader=lambda *_: next(pages))

    def test_finished_pages_and_old_checkpoint(self):
        row1, row2 = payout(100, 1, A), payout(100, 2, B)
        page1 = dict(feed([row1], until=AT), next=":".join(map(str, row1[:3])))
        page2 = dict(page1, rows=[row2], next=None)
        pages = iter((page1, page2))
        self.assertEqual(R.read_payouts(DAY - 1, AT, None, page_reader=lambda *_: next(pages))["rows"], [row1, row2])
        old = dict(page1, since=DAY + 100)
        self.assertTrue(R.read_payouts(old["since"], AT, None, page_reader=lambda *_: old)["gap"])


class Increment(unittest.TestCase):
    def write_private(self, folder, doc):
        raw = folder / R.PRIVATE_FILE
        R.write_checkpoint(str(raw), doc)
        sealed = folder / R.SEALED_FILE
        ciphertext = R.cache_bytes("encrypt", str(raw), KEY)
        self.assertIsNotNone(ciphertext)
        sealed.write_bytes(ciphertext)
        raw.unlink()

    def test_private_owner_state_is_encrypted_and_excluded_from_branch_and_mirror(self):
        sentinel = "0xaaaabbbbccccddddeeeeffff0000111122223333"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache, branch, site = (root / name for name in ("cache", "branch", "site"))
            cache.mkdir()
            site.mkdir()
            self.write_private(cache, {"wallets": {sentinel: AT}})
            ciphertext = cache / R.SEALED_FILE
            self.assertNotIn(sentinel.encode(), ciphertext.read_bytes())
            self.assertIsNone(R.cached_checkpoint(str(ciphertext), b"Z" * 32))
            self.assertEqual(R.cached_checkpoint(str(ciphertext), KEY), {"wallets": {sentinel: AT}})
            body = ciphertext.read_bytes()
            ciphertext.write_bytes(body[:-1] + bytes([body[-1] ^ 1]))
            self.assertIsNone(R.cached_checkpoint(str(ciphertext), KEY))
            ciphertext.write_bytes(body)
            with gzip.open(cache / "agg_state.json.gz", "wt") as fh:
                json.dump({"version": 2, "extra": {"next_block": 42}}, fh)
            (cache / "registry.bin.gz").write_bytes(gzip.compress(b"approved on-chain registry"))
            write_json(cache / "anchors.json", {})
            write_json(cache / CI.INFO, {"last_complete_day": "2026-12-06"})
            CI.copy_state(str(cache), str(branch / "onchain" / "state"))
            CI.copy_state(str(cache), str(branch / "onchain" / "retention-origin"))
            SC.pack(str(branch), str(site), 100, 1024 * 1024)
            for directory in (branch, site):
                for path in directory.rglob("*"):
                    if not path.is_file():
                        continue
                    self.assertNotIn("retention-private", path.name)
                    unwrapped = gzip.decompress(path.read_bytes()) if path.suffix == ".gz" else path.read_bytes()
                    self.assertNotIn(sentinel.encode(), unwrapped)

    def test_retries_with_a_retained_checkpoint_whose_payout_prefix_matches(self):
        payout_rows = [payout(100, 1, A)]
        known = feed(payout_rows)
        chronology = {"key": known["key"], "first_at": known["first_at"], "through": DAY - 1}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state = {"cache_state": "today", "branch_state": "weekly", "retention_base": "retained", "retention_origin": "origin", "aggregates": "output"}
            paths = {name: str(root / folder) for name, folder in state.items()}
            for name, day in [("cache_state", "2026-12-07"), ("branch_state", "2026-12-06"), ("retention_base", "2026-12-06")]:
                folder = Path(paths[name])
                folder.mkdir()
                with gzip.open(folder / "agg_state.json.gz", "wt") as fh:
                    json.dump({"version": 2, "extra": {}}, fh)
                shutil.copyfile(folder / "agg_state.json.gz", folder / "registry.bin.gz")
                write_json(folder / "anchors.json", {})
                if name == "retention_base":
                    self.write_private(folder, chronology)
                write_json(folder / CI.INFO, {"last_complete_day": day})
            args = SimpleNamespace(seed_dir=str(root / "seed"))
            visits = []
            def read(since, until, previous, **kwargs):
                visits.append((since, until, previous))
                return dict(known, gap=previous is None, rows=payout_rows)
            agg = SimpleNamespace(R=R, STATE_VERSION=2, state_version=lambda p: 2)
            with patch.object(R, "read_payouts", side_effect=read):
                source, seed, captured = CI.prepare_retention(paths, paths["cache_state"], args, False,
                                                               DAY + R.DAY + R.SIX + 3600, agg, cache_key=KEY)
            self.assertEqual(source, paths["retention_base"])
            self.assertIsNone(seed)
            self.assertEqual(captured["rows"], payout_rows)
            self.assertEqual(visits[-1][2], chronology)


class Publish(unittest.TestCase):
    def test_keeps_existing_cutoff_only_for_the_authorized_identity(self):
        reading = {"as_of": R.iso(AT), "token": {"address": TOKEN, "chain": "arbitrum", "payout_history": HISTORY},
                   "trading": {"daily": [{"at": R.iso(AT), "metric": {"traded": 0, "eligible": 1}}]}}
        key = feed([payout(100, 1, A)])["key"]
        with tempfile.TemporaryDirectory() as tmp:
            write_json(Path(tmp) / R.FILE, {"key": key, "public": reading})
            env = dict(os.environ, VM_ONCHAIN_DATA=tmp, VM_SITE_DATA=str(Path(tmp) / "site"))
            program = """
import json
import sys
from pipeline import build_reports as br
print(json.dumps([br.write_var_trading(key) for key in (sys.argv[1], "another distribution", None)]))
"""
            result = subprocess.check_output([sys.executable, "-c", program, key], text=True, env=env,
                                             cwd=Path(__file__).resolve().parents[1])
            authorized, corrected, disarmed = json.loads(result)
            self.assertEqual(authorized, reading)
            self.assertEqual(corrected["trading"]["daily"], [])
            self.assertIsNone(disarmed["token"])
