"""Private size cohort catch-up inputs from the same ledger as first-trade cohorts."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pipeline" / "onchain"))
import aggregate as A
import first_trade as F


def legacy_first_trade(owners, monday_pulls=None):
    first_trade = F.FirstTrade()
    first_trade.begin(owners)
    monday = F.SIZE_TAIL_START - F.DAY
    for offset in range((monday - F.FIRST).days + 1):
        day = F.FirstTrade.as_date(offset)
        first_trade.record(day.isoformat(), (monday_pulls or {}) if day == monday else {})
    return first_trade


class SizeTailTests(unittest.TestCase):
    def test_sunday_includes_a_wallet_that_only_traded_on_the_seed_monday(self):
        original = legacy_first_trade([100, 100, 200], {0: 7})
        checkpoint = json.loads(json.dumps(original.snapshot()))
        self.assertNotIn("size_tail", checkpoint)
        first_trade = F.FirstTrade.load(checkpoint)
        first_trade.begin([20, 20, 10])
        for offset in range(5):
            day = (F.SIZE_TAIL_START + offset * F.DAY).isoformat()
            first_trade.record(day, {}, [50, 150, 0])
        with self.assertRaisesRegex(ValueError, "missing Sunday settlement balances"):
            first_trade.record("2026-12-20", {2: 5})
        first_trade.record("2026-12-20", {2: 5}, [50, 150, 0])
        self.assertEqual(first_trade.size_tail_output()["days"][-1],
                         ["2026-12-20", [[2, 5]], [[0, 200], [2, 0]]])
        self.assertEqual(set(first_trade.outputs()), set(F.FILES))

    def test_rejects_missing_days_before_capture_and_in_a_checkpoint(self):
        first_trade = legacy_first_trade([100])
        first_trade.record("2026-12-15", {0: 4})
        with self.assertRaisesRegex(ValueError, "prior UTC day"):
            first_trade.record("2026-12-16", {}, [50])

        first_trade = legacy_first_trade([100])
        first_trade.record("2026-12-15", {}, [50])
        first_trade.record("2026-12-16", {}, [50])
        checkpoint = json.loads(json.dumps(first_trade.snapshot()))
        checkpoint["size_tail"].pop(0)
        with self.assertRaisesRegex(ValueError, "consecutive UTC days"):
            F.FirstTrade.load(checkpoint)

    def test_aggregate_resumes_at_complete_day_and_writes_tail_only_in_private_mode(self):
        with tempfile.TemporaryDirectory() as directory:
            scratch = Path(directory)
            database = scratch / "ledger.sqlite"
            start = A.C.START_BLOCK + 1000
            anchors = [(f"2026-12-{day}", start + (day - 14) * 100, 0) for day in range(14, 22)]
            tuesday, sunday, monday = [anchors[i][1] for i in (1, 6, 7)]
            db = A.C.open_db(str(database))
            db.executemany("INSERT INTO anchors VALUES (?, ?, ?)", anchors)
            db.executemany("INSERT INTO addr VALUES (?, ?)", [(i, bytes([i]) * 20) for i in range(34, 45)])
            db.executemany("INSERT INTO pools VALUES (?, ?, 1, ?, ?, 0, ?, x'')", [
                (41, 34, tuesday, 0, 34), (40, 34, tuesday, 1, 34), (42, 35, tuesday, 2, 35),
                (44, 34, tuesday, 3, 34), (43, 36, sunday, 0, 36),
            ])
            db.execute("INSERT INTO ev VALUES (?, 0, 0, 1, 41, 34, 0, 2000001, 0)", (tuesday + 1,))
            db.executemany("INSERT INTO xfer VALUES (?, ?, ?, ?, ?)", [
                (tuesday + 1, 1, A.VAULT, 40, 4_000_002),
                (tuesday + 1, 2, A.VAULT, 42, 6_000_000),
                (tuesday + 1, 3, A.VAULT, 44, 5_000),
                (tuesday + 2, 0, 41, A.TREASURY, A.TRANSFER_FEE),
                (tuesday + 2, 1, 41, A.TREASURY, 3_000),
                (tuesday + 2, 2, 44, A.TREASURY, 500),
                (sunday + 1, 0, A.VAULT, 43, 734),
                (sunday + 1, 1, 43, A.TREASURY, 734),
                (monday + 1, 0, 42, A.TREASURY, 85),
            ])
            db.commit()
            db.close()

            seed, checkpoint, resumed = [str(scratch / f"{name}.json.gz") for name in ("seed", "checkpoint", "resumed")]
            st = A.State()
            st.first_trade = legacy_first_trade([])
            st.depth = None
            st.day = 0
            st.rows = [["2026-12-14", start, tuesday - 1, False, *([0] * (len(A.COLUMNS) - 4))]]
            st.save(seed, {})

            def aggregate(last_block, state_in, state_out, out, private):
                args = ["aggregate.py", "--db", str(database), "--out", str(out), "--no-anchor-fetch",
                        "--state-in", state_in, "--state-out", state_out]
                with patch.object(sys, "argv", args), patch.object(A.C, "CACHE_DIR", directory), \
                     patch.object(A.I, "floor_block", return_value=start), \
                     patch.object(A.I, "synced_block", return_value=last_block), \
                     patch.object(A.C, "rpc_any", return_value={"timestamp": hex(1_798_000_000)}), \
                     patch.dict(os.environ, {"VM_ONCHAIN_SIZE_TAIL": "1" if private else "0"}):
                    self.assertEqual(A.main(), 0)

            public_out = scratch / "public"
            aggregate(anchors[2][1] + 5, seed, checkpoint, public_out, False)
            self.assertFalse((public_out / F.SIZE_TAIL).exists())
            completed, _ = A.State.load(checkpoint)
            self.assertEqual(completed.first_trade.size_tail_output(), {"days": [["2026-12-15", [[0, 3500]], []]]})

            run_out = scratch / "run" / "out"
            aggregate(monday + 5, checkpoint, resumed, run_out, True)
            expected = {"days": [
                ["2026-12-15", [[0, 3500]], []],
                *[[f"2026-12-{day}", [], []] for day in range(16, 20)],
                ["2026-12-20", [[4, 734]], [[0, 5_901_503], [4, 0]]],
            ]}
            self.assertEqual(json.loads((run_out / F.SIZE_TAIL).read_text()), expected)
            completed, _ = A.State.load(resumed)
            self.assertEqual(completed.first_trade.size_tail_output(), expected)
            daily = json.loads((run_out / "daily.json").read_text())
            self.assertEqual(daily["rows"][-1][:4], ["2026-12-21", monday, monday + 5, True])
