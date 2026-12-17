"""Accounts that paid a spread: the aggregator's treasury-pull state, the site files built from it, the CI increment's
start from the seed when its own state is older, and the gate's ties. A synthetic store; no network."""
import contextlib
import gzip
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline" / "onchain"))
import aggregate as A  # noqa: E402
import common as C  # noqa: E402

SPEC = importlib.util.spec_from_file_location("gate", ROOT / "qa" / "gate.py")
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)
SPEC_CI = importlib.util.spec_from_file_location("ci_onchain_under_test", ROOT / "ci" / "onchain.py")

SID = C.system_ids()
TRE, LEG, REF = SID[C.TREASURY], SID[C.LEGACY_FEE_WALLET], SID[C.REFERRAL_POOL]
USER, P1, P2 = 30, 31, 32
DAYS = [("2026-01-30", 1000), ("2026-01-31", 2000), ("2026-02-01", 3000), ("2026-02-02", 4000)]


def store(path):
    db = C.open_db(path)
    for i in range(len(C.SYSTEM) + 1, 40):
        db.execute("INSERT INTO addr(id, a) VALUES (?, ?)", (i, bytes([i]) * 20))
    db.executemany("INSERT INTO anchors(day, block, ts) VALUES (?, ?, 0)", DAYS)
    for pid, block in ((P1, 1001), (P2, 1001)):
        db.execute("INSERT INTO pools VALUES (?, ?, 1, ?, ?, 0, ?, x'')", (pid, USER, block, pid, USER))
    ev = [(1002, 0, 1, P1, USER, 5_000_000)]                          # a user deposit: a $0.10 fee is now due
    ev += [(2001, 0, 2, P1, USER, 1_000_000)]                         # a withdrawal: another one
    xf = [(1003, 1, P1, TRE, 12_345),                                  # the treasury's share of a spread
          (1500, 1, P1, TRE, 100_000),                                 # the deposit fee, swept
          (1600, 1, P2, TRE, 100_000),                                 # a spread that happens to be $0.10: nothing is due
          (1700, 1, P1, REF, 3_086),                                   # the referral pool's share is not a treasury pull
          (2002, 1, P1, LEG, 100_000),                                 # the withdrawal fee, swept by the legacy wallet
          (2003, 1, P1, TRE, 50_000),
          (3001, 1, P2, TRE, 7_000)]
    db.executemany("INSERT INTO ev(block, lidx, sub, kind, pool, p1, p2, a1, a2) VALUES (?, ?, 0, ?, ?, ?, 0, ?, 0)", ev)
    db.executemany("INSERT INTO xfer(block, lidx, f, t, amt) VALUES (?, ?, ?, ?, ?)", xf)
    db.commit()
    return db


def fold_all(db):
    st, idx_of = A.State(), {}
    st.day_names = [d for d, _ in DAYS]
    rows = []
    for i, (day, lo) in enumerate(DAYS[:-1]):
        rows.append(dict(zip(A.COLUMNS, A.fold_day(db, st, i, day, lo, DAYS[i + 1][1] - 1, idx_of, False))))
        st.day = i
    return st, rows, idx_of


class Aggregator(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = store(os.path.join(self.tmp.name, "s.sqlite"))
        self.st, self.rows, self.idx = fold_all(self.db)

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def test_pool_status_boundaries(self):
        self.db.execute("DELETE FROM ev")
        self.db.execute("DELETE FROM xfer")
        self.db.executemany("INSERT INTO xfer(block, lidx, f, t, amt) VALUES (?, 1, ?, ?, ?)", [
            (1003, A.VAULT, P1, 500_000), (2003, A.VAULT, P1, 500_000), (3003, P1, TRE, 1_000_000)])
        _, rows, _ = fold_all(self.db)
        self.assertEqual([r["pools_balance_ge_1usd"] for r in rows], [0, 1, 0])
        self.assertEqual([r["pools_unactivated"] for r in rows], [1, 1, 1])
        self.assertEqual([r["accounts_first_funded"] for r in rows], [0, 0, 0])

    def test_fee_sweeps_are_not_spreads_and_every_pull_is_accounted_for(self):
        d0, d1, d2 = self.rows
        self.assertEqual((d0["accounts_paid"], d0["fees_to_treasury_spread_usd"], d0["fees_to_treasury_transfer_fee_usd"]), (2, 0.11, 0.1))
        self.assertEqual(d0["fees_to_treasury_usd"], 0.21)
        # the withdrawal fee went to the legacy wallet: no treasury fee that day, and P1 paid a spread
        self.assertEqual((d1["accounts_paid"], d1["fees_to_treasury_spread_usd"], d1["fees_to_treasury_transfer_fee_usd"]), (1, 0.05, 0.0))
        self.assertEqual((d1["accounts_paid_7d"], d1["accounts_paid_30d"]), (2, 2))
        self.assertEqual((d2["accounts_paid"], d2["accounts_paid_7d"]), (1, 2))
        self.assertEqual(list(self.st.fee_due), [0, 0])

    def test_retention_observer_gets_exact_spread_positions_and_pristine_prior_activity(self):
        st, idx_of = A.State(), {}
        st.day_names = [d for d, _ in DAYS]
        observed = []
        A.fold_day(self.db, st, 0, DAYS[0][0], 1000, 1999, idx_of, False,
                   lambda spreads: observed.append((spreads, list(st.last_paid))))
        self.assertEqual(observed, [([(1003, 1, idx_of[P1]), (1600, 1, idx_of[P2])], [-1, -1])])
        self.assertEqual(list(st.last_paid), [0, 0])

    def test_a_month_closes_on_its_last_spread_pull(self):
        jan = A.month_index("2026-01-01")
        payers, total, t10, t100, t1000, half, median = self.st.months[jan]
        self.assertEqual((payers, total, t10, half, median), (2, 162_345, 162_345, 1, (100_000 + 62_345) // 2))
        self.assertNotIn(A.month_index("2026-02-01"), self.st.months)          # February is still open
        self.assertEqual(self.st.mo_pull[self.idx[P2]], 7_000)
        # P1 first deposited in January and paid then; P2 never deposited: its revenue has no first-funded month
        self.assertEqual(self.st.pcohort, {jan: {jan: 1}})
        self.assertEqual(self.st.rev_cohort[jan], {jan: 62_345, -1: 100_000})

    def test_state_round_trip_and_an_older_state_is_refused(self):
        path = os.path.join(self.tmp.name, "agg_state.json.gz")
        self.st.save(path, {"next_block": 4000})
        self.assertEqual(A.state_version(path), A.STATE_VERSION)
        back, extra = A.State.load(path)
        for name, _ in A.State.PER_POOL:
            self.assertEqual(getattr(back, name), getattr(self.st, name), name)
        self.assertEqual((back.months, back.pcohort, back.rev_cohort, back.hist_paid, back.mo_idx, extra),
                         (self.st.months, self.st.pcohort, self.st.rev_cohort, self.st.hist_paid, self.st.mo_idx, {"next_block": 4000}))
        with gzip.open(path, "wt") as fh:
            json.dump({"version": 1, "day": 3, "arrays": {}}, fh, separators=(",", ":"))
        self.assertEqual(A.state_version(path), 1)
        with self.assertRaises(A.StateVersionError):
            A.State.load(path)


# ------------------------------------------------------------------ the site files

def day_range(a, b):
    import datetime as dt
    d, out = dt.date.fromisoformat(a), []
    while d.isoformat() <= b:
        out.append(d.isoformat())
        d += dt.timedelta(days=1)
    return out


FIRST_PULL = "2026-01-23"


def onchain_fixture(src, out):
    """Aggregates for 1 Jan .. 3 Mar 2026 (+ the partial 4 Mar) and the market builder's volume file."""
    dates = day_range("2026-01-01", "2026-03-04")
    rows, daily_paid = [], []
    for i, d in enumerate(dates):
        r = dict.fromkeys(A.COLUMNS, 0)
        paid = 100 + i if d >= FIRST_PULL else 0
        daily_paid.append(paid)

        def win(n):
            return sum(daily_paid[max(0, i - n + 1):i + 1])
        r.update(date=d, first_block=i * 10, last_block=i * 10 + 9, partial=d == dates[-1],
                 pools_created=2, pools_created_cum=2 * (i + 1), accounts_first_funded=1, pools_balance_ge_1usd=i + 1, pools_unactivated=0,
                 user_deposits_usd=10.0, unique_depositors=1, net_flow_new_usd=10.0, net_flow_returning_usd=0.0, pool_tvl_usd=100.0 + i,
                 olp_vault_balance_usd=50.0, treasury_inflow_usd=2.0, treasury_balance_usd=2.0 * (i + 1), referral_pool_balance_usd=1.0,
                 active_pools=500, active_pools_7d=600, active_pools_30d=700,
                 accounts_paid=paid, accounts_paid_7d=win(7), accounts_paid_30d=win(30),
                 fees_to_treasury_usd=2.0 if paid else 0.0, fees_to_treasury_spread_usd=1.9 if paid else 0.0,
                 fees_to_treasury_transfer_fee_usd=0.1 if paid else 0.0, referral_claims_usd=1.0)
        rows.append([r[c] for c in A.COLUMNS])
    head = {"as_of_block": 999, "as_of_utc": "2026-03-04T06:00:00Z",
            "coverage": {"last_complete_day": dates[-2], "backfill_complete": True}}
    feb = [r for r in rows if r[0][:7] == "2026-02"]
    jan = [r for r in rows if r[0][:7] == "2026-01" and r[0] >= FIRST_PULL]
    paying = dict(head, first_day=FIRST_PULL, months_columns=["month", "payers", "spread_pulls_usd", "top10_usd", "top100_usd", "top1000_usd", "half_accounts", "median_usd"],
                  months=[["2026-01", 300, round(1.9 * len(jan), 2), 5.0, 9.0, 13.0, 40, 0.01], ["2026-02", 400, round(1.9 * len(feb), 2), 20.0, 40.0, 50.0, 30, 0.02]],
                  cohorts=[{"cohort": "2026-01", "size": 12, "paying": [["2026-01", 9], ["2026-02", 6]]},
                           {"cohort": "2026-02", "size": 28, "paying": [["2026-02", 21], ["2026-03", 7]]}],
                  revenue_by_cohort=[{"month": "2026-01", "by_cohort": {"2026-01": round(1.9 * len(jan), 2)}},
                                     {"month": "2026-02", "by_cohort": {"2026-01": 20.0, "2026-02": round(1.9 * len(feb) - 20.0, 2)}}])
    snap = dict(head, total_pool_balance_usd=100.0, concentration={"top_%d_share" % n: 1.0 for n in (1, 10, 100, 1000)},
                tiers=[{"pools": 1 if k == 0 else 0, "balance_usd": 100.0 if k == 0 else 0.0} for k in range(6)],
                top_pools=[[1, "0x" + "a" * 40, "0x" + "b" * 40, 100.0, 1.0, "2026-01-20"]])
    refs = dict(head, claims_total_usd=62.0, top_claimants=[[1, "0x" + "c" * 40, "0x" + "d" * 40, 3, 62.0, 1.0]])
    daily = dict(head, columns=A.COLUMNS, rows=rows)
    # the indexer's any-movement cohorts: [month, pools active, share]; sizes are the first-funded pools of each month
    cohorts = dict(head, cohorts=[{"cohort": "2026-01", "size": 31, "active": [["2026-01", 31, 1.0], ["2026-02", 20, 0.6452], ["2026-03", 9, 0.2903]]},
                                  {"cohort": "2026-02", "size": 28, "active": [["2026-02", 28, 1.0], ["2026-03", 12, 0.4286]]}])
    for name, doc in (("daily", daily), ("paying", paying), ("pools_snapshot", snap), ("referrals", refs), ("cohorts", cohorts)):
        with open(os.path.join(src, name + ".json"), "w") as fh:
            json.dump(doc, fh)
    vol_dates = day_range("2026-01-01", "2026-03-03")
    with open(os.path.join(out, "volume_daily.json"), "w") as fh:
        json.dump({"dates": vol_dates, "total": [1000.0] * len(vol_dates)}, fh)
    return rows


class SiteFiles(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.src, self.out, store = (os.path.join(self.tmp.name, k) for k in ("src", "out", "store"))
        for d in (self.src, self.out, store):
            os.makedirs(d)
        self.rows = onchain_fixture(self.src, self.out)
        self.env = dict(os.environ, VM_ONCHAIN_DATA=self.src, VM_SITE_DATA=self.out, VM_STORE=store)

    def tearDown(self):
        self.tmp.cleanup()

    def run_chain(self, *args):
        return subprocess.run([sys.executable, str(ROOT / "pipeline" / "build_chain.py")] + list(args), env=self.env,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)

    def read(self, name):
        with open(os.path.join(self.out, name)) as fh:
            return json.load(fh)

    def test_claimants_include_partial_day_but_payout_series_closes_at_midnight(self):
        path = Path(self.src) / "referrals.json"
        ref = json.loads(path.read_text())
        ref["claims_total_usd"] = 100
        path.write_text(json.dumps(ref))
        self.assertEqual(self.run_chain().returncode, 0)
        rewards = self.read("rewards.json")
        self.assertEqual(rewards["top10_share"], 0.62)
        self.assertEqual(rewards["dates"][-1], "2026-03-03")
        check = self.run_chain("--check")
        self.assertEqual(check.returncode, 0, check.stdout)
        rewards["claimants"][0]["share"] = rewards["top10_share"] = 1
        (Path(self.out) / "rewards.json").write_text(json.dumps(rewards))
        check = self.run_chain("--check")
        self.assertNotEqual(check.returncode, 0)
        self.assertIn("snapshot total", check.stdout)

    def test_active_accounts_stay_as_they_were_and_traded_accounts_start_when_each_window_is_whole(self):
        built = self.run_chain()
        self.assertEqual(built.returncode, 0, built.stdout)
        ac = self.read("accounts.json")
        # any USDC movement, every day from the first
        self.assertEqual((set(ac["active_1d"]), set(ac["active_7d"]), set(ac["active_30d"])), ({500}, {600}, {700}))
        for key, begin in (("traded_1d", "2026-01-24"), ("traded_7d", "2026-01-30"), ("traded_30d", "2026-02-22")):
            first = next(i for i, v in enumerate(ac[key]) if v is not None)
            self.assertEqual(ac["dates"][first], begin, key)
            self.assertTrue(all(v is not None for v in ac[key][first:]), key)
        self.assertEqual(ac["monthly"]["active_30d"], [700, 700])     # January and February, the 30-day count at month end
        co = self.read("cohorts.json")
        self.assertEqual([c["month"] for c in co["cohorts"]], ["2026-01", "2026-02"])
        self.assertEqual(co["cohorts"][1]["active"], [1.0])
        tr = self.read("cohorts_traded.json")
        self.assertEqual(tr["cohorts"], [{"month": "2026-02", "size": 28, "active": [0.75]}])
        self.assertEqual(tr["as_of"], "2026-03-01T00:00:00Z")
        check = self.run_chain("--check")
        self.assertEqual(check.returncode, 0, check.stdout)

    def test_a_treasury_inflow_apart_from_the_reported_figure_is_a_warning_and_never_a_failed_check(self):
        # the owner, 4 Dec 2026 ("2 warning"): the on-chain inflow's difference from the reported two-week inflow is told,
        # it never holds the site; the same rule stood at +0.73% overall that day against a 1% stop
        built = self.run_chain()
        self.assertEqual(built.returncode, 0, built.stdout)
        tre = self.read("treasury.json")
        dates, inflow = tre["dates"], tre["inflow"]
        self.assertGreaterEqual(len(dates), 16, "the fixture's treasury series is too short for a two-week period")
        start, end = dates[1], dates[15]
        onchain = round(sum(inflow[2:16]), 2)                  # UTC days start+1..end
        self.assertGreater(onchain, 0)
        with open(os.path.join(self.out, "financials.json"), "w") as fh:
            json.dump({"as_of": "2026-03-01T00:00:00Z", "periods": [{"start": start, "end": end, "treasury_inflow": round(onchain / 2, 2)}]}, fh)
        checked = self.run_chain("--check")
        self.assertEqual(checked.returncode, 0, checked.stdout)
        self.assertIn("warning: on-chain inflow %s to %s is 100.00%% from the reported inflow" % (start, end), checked.stdout)
        self.assertIn("warning: on-chain inflow over all covered report periods is 100.00% from the reported total", checked.stdout)

    def test_the_check_ties_every_active_figure_to_the_aggregates(self):
        self.assertEqual(self.run_chain().returncode, 0)
        ac = self.read("accounts.json")
        ac["traded_7d"][ac["dates"].index("2026-01-29")] = 5            # a window shown before it is whole
        ac["traded_1d"][-1] += 1
        with open(os.path.join(self.out, "accounts.json"), "w") as fh:
            json.dump(ac, fh)
        co = self.read("cohorts_traded.json")
        co["cohorts"][0]["active"] = [0.8]
        with open(os.path.join(self.out, "cohorts_traded.json"), "w") as fh:
            json.dump(co, fh)
        check = self.run_chain("--check")
        self.assertEqual(check.returncode, 1)
        for text in ("traded_7d must be null before 2026-01-30", "traded_1d differs from accounts_paid", "is not the paying count over the size"):
            self.assertIn(text, check.stdout)

    def test_gate_ties_the_site_files_and_the_aggregates(self):
        self.assertEqual(self.run_chain().returncode, 0)
        docs = {"accounts": self.read("accounts.json"), "cohorts_traded": self.read("cohorts_traded.json")}
        name = "accounts that traded: on-chain aggregates tie, and accounts and cohorts_traded tie to them"

        def problems():
            rep = gate.Report()
            old = gate.ONCHAIN_DATA
            gate.ONCHAIN_DATA = self.src
            try:
                gate.check_paying(rep, docs)
            finally:
                gate.ONCHAIN_DATA = old
            row = [r for r in rep.rows if r[1] == name]
            self.assertEqual(len(row), 1)
            return row[0][3] if row[0][2] == "fail" else []

        self.assertEqual(problems(), [])
        docs["accounts"]["traded_1d"][-1] += 1
        self.assertEqual(len(problems()), 1)
        docs["accounts"]["traded_1d"][-1] -= 1
        with open(os.path.join(self.src, "daily.json")) as fh:
            daily = json.load(fh)
        ix = daily["columns"].index("fees_to_treasury_transfer_fee_usd")
        daily["rows"][10][ix] = 0.15                                      # not a whole number of fees, and the pulls no longer add up
        with open(os.path.join(self.src, "daily.json"), "w") as fh:
            json.dump(daily, fh)
        found = problems()
        self.assertTrue(any("do not" in p or "!= pool -> treasury" in p for p in found), found)
        self.assertTrue(any("whole number" in p for p in found), found)


# ------------------------------------------------------------------ the CI increment

FAKE_RUN = r'''
import gzip, json, os, sys
args = sys.argv[1:]
state, out = args[args.index("--state-dir") + 1], args[args.index("--out") + 1]
with gzip.open(os.path.join(state, "agg_state.json.gz"), "rt") as fh:
    doc = json.load(fh)
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "seen.json"), "w") as fh:
    json.dump({"version": doc["version"], "day": doc["day"], "registry": open(os.path.join(state, "registry.bin.gz"), "rb").read().decode()}, fh)
with gzip.open(os.path.join(state, "agg_state.json.gz"), "wt") as fh:
    json.dump({"version": 2, "day": 9, "extra": {}}, fh, separators=(",", ":"))
with open(os.path.join(out, "daily.json"), "w") as fh:
    json.dump({"as_of_block": 7, "coverage": {"last_complete_day": "2026-11-29"}}, fh)
'''


def read_json(path):
    with open(path) as fh:
        return json.load(fh)


def gz(path, doc):
    with gzip.open(path, "wt") as fh:
        json.dump(doc, fh, separators=(",", ":"))


class Increment(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        t = self.tmp.name
        self.store, self.work, self.seed = (os.path.join(t, k) for k in ("store", "work", "seed"))
        self.branch = os.path.join(self.store, "onchain", "state")
        for d in (self.branch, os.path.join(self.store, "onchain", "aggregates"), self.seed):
            os.makedirs(d)
        with open(os.path.join(self.branch, "registry.bin.gz"), "w") as fh:
            fh.write("branch registry")
        with open(os.path.join(self.branch, "anchors.json"), "w") as fh:
            fh.write("{}")
        gz(os.path.join(self.branch, "agg_state.json.gz"), {"version": 1, "day": 5, "extra": {}})
        with open(os.path.join(self.branch, "STATE_INFO.json"), "w") as fh:
            json.dump({"last_complete_day": "2026-11-28"}, fh)
        with open(os.path.join(self.store, "onchain", "aggregates", "daily.json"), "w") as fh:
            json.dump({"coverage": {"last_complete_day": "2026-11-28"}}, fh)
        with open(os.path.join(self.store, "housekeeping.json"), "w") as fh:
            json.dump({"onchain_state_saved": "2026-11-28"}, fh)                 # the durable copy is not due by age
        self.fake = os.path.join(t, "fake_run.py")
        with open(self.fake, "w") as fh:
            fh.write(FAKE_RUN)

    def tearDown(self):
        self.tmp.cleanup()

    def increment(self):
        spec = SPEC_CI
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        env = {"VM_STORE": self.store, "VM_ONCHAIN_WORK": self.work, "VM_ONCHAIN_DATA": os.path.join(self.store, "onchain", "aggregates")}
        saved = {k: os.environ.get(k) for k in list(env) + ["VM_ONCHAIN_STATE", "GITHUB_OUTPUT"]}
        os.environ.update(env)
        os.environ.pop("VM_ONCHAIN_STATE", None)
        os.environ.pop("GITHUB_OUTPUT", None)
        argv = sys.argv
        sys.argv = ["onchain.py", "increment", "--today", "2026-11-30", "--seed-dir", self.seed, "--runner", sys.executable, self.fake]
        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out):
                code = mod.main()
        finally:
            sys.argv = argv
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        seen = os.path.join(self.tmp.name, "seen.json")
        found = read_json(seen) if os.path.exists(seen) else None
        if found:
            os.remove(seen)
        return code, out.getvalue(), found

    def branch_version(self):
        return A.state_version(os.path.join(self.branch, "agg_state.json.gz"))

    def test_an_older_state_starts_from_the_seed_and_replaces_the_durable_copy(self):
        gz(os.path.join(self.seed, "agg_state.json.gz"), {"version": 2, "day": 2, "extra": {}})
        with open(os.path.join(self.seed, "SEED_INFO.json"), "w") as fh:
            json.dump({"last_complete_day": "2026-11-25"}, fh)
        code, text, seen = self.increment()
        self.assertEqual(code, 0, text)
        self.assertIn("output updated=1", text)
        self.assertEqual(seen, {"version": 2, "day": 2, "registry": "branch registry"})   # the seed, with the state's registry
        self.assertEqual(self.branch_version(), 2)
        self.assertEqual(read_json(os.path.join(self.store, "housekeeping.json"))["onchain_state_saved"], "2026-11-30")

    def test_without_a_usable_seed_nothing_moves(self):
        code, text, seen = self.increment()
        self.assertEqual((code, seen), (0, None))
        self.assertIn("no usable seed", text)
        self.assertEqual(self.branch_version(), 1)
        gz(os.path.join(self.seed, "agg_state.json.gz"), {"version": 2, "day": 2, "extra": {}})
        with open(os.path.join(self.seed, "SEED_INFO.json"), "w") as fh:
            json.dump({"last_complete_day": "2026-11-29"}, fh)                      # newer than the state: its registry is too short
        code, text, seen = self.increment()
        self.assertEqual(seen, None)
        self.assertIn("no usable seed", text)

    def test_aggregates_from_an_older_aggregator_are_brought_up_at_once(self):
        # complete through yesterday, so the old rule would wait for the next UTC day; but there is no paying.json yet
        with open(os.path.join(self.store, "onchain", "aggregates", "daily.json"), "w") as fh:
            json.dump({"coverage": {"last_complete_day": "2026-11-29"}}, fh)
        gz(os.path.join(self.seed, "agg_state.json.gz"), {"version": 2, "day": 2, "extra": {}})
        with open(os.path.join(self.seed, "SEED_INFO.json"), "w") as fh:
            json.dump({"last_complete_day": "2026-11-25"}, fh)
        code, text, seen = self.increment()
        self.assertIn("running now", text)
        self.assertEqual((code, seen["version"], seen["day"]), (0, 2, 2))
        # once the aggregates hold paying.json, a day already complete waits again
        with open(os.path.join(self.store, "onchain", "aggregates", "paying.json"), "w") as fh:
            json.dump({}, fh)
        code, text, seen = self.increment()
        self.assertEqual(seen, None)
        self.assertIn("nothing to do until the next UTC day", text)

    def test_a_current_state_is_resumed_and_the_seed_left_alone(self):
        gz(os.path.join(self.branch, "agg_state.json.gz"), {"version": 2, "day": 5, "extra": {}})
        gz(os.path.join(self.seed, "agg_state.json.gz"), {"version": 2, "day": 2, "extra": {}})
        with open(os.path.join(self.seed, "SEED_INFO.json"), "w") as fh:
            json.dump({"last_complete_day": "2026-11-25"}, fh)
        code, text, seen = self.increment()
        self.assertEqual((code, seen["day"]), (0, 5))
        self.assertEqual(read_json(os.path.join(self.store, "housekeeping.json"))["onchain_state_saved"], "2026-11-28")


if __name__ == "__main__":
    unittest.main()
