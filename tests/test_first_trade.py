"""First-trade wallet weeks, including the state restored on a later daily fold."""
import gzip
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ONCHAIN = Path(__file__).resolve().parents[1] / "pipeline/onchain"
sys.path.insert(0, str(ONCHAIN))
import aggregate as A
import first_trade as F

CI = ONCHAIN.parents[1] / "ci/onchain.py"
SPEC = importlib.util.spec_from_file_location("ci_first_trade_under_test", CI)
ci = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ci)


def fold(state, start, end, paid):
    for n in range(start, end + 1):
        state.record(str(F.FIRST + n * F.DAY), paid.get(n, {}))


def state():
    st = F.FirstTrade()
    st.begin([10, 10, 20, 30])
    return st


class FirstTradeTests(unittest.TestCase):
    def test_wallet_week_counts_and_pulls_are_released_together(self):
        paid = {0: {0: 99}, 2: {0: 8, 1: 12}, 3: {1: 11}, 7: {2: 77},
                8: {0: 25, 2: 42, 3: 300}, 11: {2: 31}, 14: {2: 4}, 15: {3: 2}}
        st = state()
        fold(st, 0, 6, paid)
        self.assertEqual(st.outputs()[F.PULLS]["pulls"], [])
        fold(st, 7, 7, paid)
        self.assertEqual(st.outputs()[F.RETENTION]["cohorts"], [
            {"month": "2026-01", "size": 2, "returned": [1], "eligible": [1]},
        ])
        self.assertEqual(st.outputs()[F.PULLS]["pulls"], [
            ["2026-01-26", "2026-01", 1, 20], ["2026-01-27", "2026-01", 1, 11],
        ])
        fold(st, 8, 14, paid)
        self.assertEqual(st.outputs()[F.RETENTION]["cohorts"], [
            {"month": "2026-01", "size": 2, "returned": [2, 1], "eligible": [2, 1]},
            {"month": "2026-02", "size": 1, "returned": [None, None], "eligible": [0, 0]},
        ])
        fold(st, 15, 15, paid)
        self.assertIn(["2026-02-08", "2026-02", 1, 2], st.outputs()[F.PULLS]["pulls"])
        self.assertNotIn(["2026-02-01", "2026-02", 1, 300], st.outputs()[F.PULLS]["pulls"])
        weekly = st.outputs()[F.WEEKLY]
        self.assertEqual(weekly["as_of"], "2026-02-08")
        self.assertEqual(weekly["rows"], [{"week": "2026-02-02", "through": "2026-02-08",
                                           "prior": 3, "returned": 2, "current": 2, "share": 2 / 3}])

    def test_empty_prior_week_still_emits_a_complete_calendar_row(self):
        st = state()
        fold(st, 0, 22, {0: {0: 1}, 17: {1: 3}})
        self.assertEqual(st.outputs()[F.WEEKLY]["rows"], [
            {"week": "2026-02-02", "through": "2026-02-08", "prior": 0,
             "returned": 0, "current": 0, "share": None},
            {"week": "2026-02-09", "through": "2026-02-15", "prior": 0,
             "returned": 0, "current": 1, "share": None},
        ])

    def test_resume_with_remapped_database_ids_and_an_older_pending_week(self):
        paid = {0: {0: 2}, 6: {1: 5}, 7: {2: 9}, 8: {1: 10}, 14: {0: 17, 2: 11}, 15: {3: 7}, 22: {4: 6}}
        continuous = state()
        continuous.begin([10, 10, 20, 30, 30])
        fold(continuous, 0, 22, paid)
        interrupted = state()
        fold(interrupted, 0, 7, paid)
        resumed = F.FirstTrade.load(json.loads(json.dumps(interrupted.snapshot())))
        resumed.begin([101, 101, 222, 333, 333])
        fold(resumed, 8, 22, paid)
        self.assertEqual(resumed.outputs(), continuous.outputs())
        self.assertEqual(resumed.snapshot(), continuous.snapshot())
        with self.assertRaisesRegex(ValueError, "prior UTC day"):
            fold(resumed, 22, 22, paid)
        self.assertEqual(resumed.outputs(), continuous.outputs())

    def test_age_domain_advances_past_the_historical_seed_end(self):
        st = state()
        fold(st, 0, 321, {0: {0: 1}, 316: {0: 12}})
        self.assertEqual(len(st.outputs()[F.RETENTION]["cohorts"][0]["returned"]), 45)
        self.assertEqual(st.outputs()[F.PULLS]["pulls"], [])
        fold(st, 322, 322, {})
        self.assertEqual(st.outputs()[F.RETENTION]["cohorts"][0]["returned"][-1], 1)
        self.assertEqual(st.outputs()[F.PULLS]["pulls"], [[str(F.FIRST + F.DAY * 316), "2026-01", 46, 12]])

    def test_seed_must_match_the_pinned_bytes_and_complete_boundary(self):
        checkpoint = A.State()
        checkpoint.first_trade = state()
        fold(checkpoint.first_trade, 0, 0, {0: {0: 2}})
        checkpoint.day = 0
        checkpoint.rows = [[str(F.FIRST), 100, 200, False, *([None] * (len(A.COLUMNS) - 4))]]
        with tempfile.TemporaryDirectory() as d:
            seed = Path(d) / ci.FIRST_TRADE_SEED
            checkpoint.save(str(seed), {"last_block": 200, "next_block": 201, "registry_sha256": "a" * 64})
            data = seed.read_bytes()
            with patch.object(F, "SEED_SHA256", hashlib.sha256(data).hexdigest()):
                self.assertEqual(ci.load_first_trade_seed(seed, str(F.FIRST), A), (data, str(F.FIRST)))
                self.assertIsNone(ci.load_first_trade_seed(seed, str(F.FIRST - F.DAY), A))
                seed.write_bytes(gzip.compress(b"{}"))
                self.assertIsNone(ci.load_first_trade_seed(seed, str(F.FIRST), A))

    def test_checkpoint_bundle_validation_rejects_a_mismatched_aggregate(self):
        checkpoint = A.State()
        checkpoint.first_trade = state()
        fold(checkpoint.first_trade, 0, 16, {0: {0: 1}, 7: {0: 2}, 13: {1: 3}})
        close = str(F.FIRST + 16 * F.DAY)
        checkpoint.day = 0
        checkpoint.rows = [[close, 100, 200, False, *([None] * (len(A.COLUMNS) - 4))]]
        with tempfile.TemporaryDirectory() as d:
            state_path = Path(d) / "agg_state.json.gz"
            checkpoint.save(str(state_path), {})
            for name, doc in checkpoint.first_trade.outputs().items():
                (Path(d) / name).write_text(json.dumps(doc))
            self.assertIsNone(ci.validate_first_trade_out(d, state_path, A, close))
            path = Path(d) / F.PULLS
            doc = json.loads(path.read_text())
            doc["pulls"][0][-1] += 1
            path.write_text(json.dumps(doc))
            self.assertIn("differ", ci.validate_first_trade_out(d, state_path, A, close))
