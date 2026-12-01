"""The live strip's base (pipeline/onchain/livebase.py, pipeline/build_live.py) and its tie to the browser's reading.

    /usr/bin/python3 -m unittest tests.test_live
"""
import gzip
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "pipeline", "onchain"))
import aggregate  # noqa: E402
import common as C  # noqa: E402
import livebase as live  # noqa: E402

FIXTURE = os.path.join(ROOT, "tests", "fixtures", "live_2026-11-26.json.gz")
CORE = os.path.join(ROOT, "site", "js", "live-core.js")
P, Q, USER = "0x" + "a1" * 20, "0x" + "b2" * 20, "0x" + "c3" * 20


def word(n):
    return "0x%064x" % n


class SameAddressesAsTheIndexer(unittest.TestCase):
    def test_live_core_names_the_indexer_s_addresses_and_topics(self):
        with open(CORE) as fh:
            js = fh.read()
        const = dict(re.findall(r"export const ([A-Z_]+) = '(0x[0-9a-f]+)';", js))
        for name in ("USDC", "FACTORY", "ORACLE", "VAULT", "TREASURY", "ROUTER_SETTLE", "ROUTER_ONBOARD", "OWNER", "REFERRAL_POOL",
                     "T_TRANSFER", "T_DEPOSITED", "T_WITHDRAWN"):
            self.assertEqual(const[name], getattr(C, name), name)
        providers = re.findall(r"'(0x[0-9a-f]{40})'", js[js.index("export const PROVIDERS"):js.index("];", js.index("export const PROVIDERS"))])
        self.assertEqual(providers, C.PROVIDERS)
        self.assertIn("export const SYSTEM = [VAULT, TREASURY, ORACLE, ROUTER_SETTLE, ROUTER_ONBOARD, OWNER, ...PROVIDERS];", js)
        self.assertEqual(C.SYSTEM, [C.VAULT, C.TREASURY, C.ORACLE, C.ROUTER_SETTLE, C.ROUTER_ONBOARD, C.OWNER] + C.PROVIDERS)
        self.assertEqual(live.TRANSFER_FEE, aggregate.TRANSFER_FEE)
        core = open(os.path.join(ROOT, "site", "js", "live.js")).read()
        self.assertIn("const TAPE_MIN = %d;" % live.TAPE_MIN_USD, core)   # the tape's threshold, the same on both sides
        self.assertNotIn(C.VAULT, live.TARGETS)
        self.assertNotIn(C.REFERRAL_POOL, live.TARGETS)
        self.assertEqual(live.TARGETS[0], C.TREASURY)


class TheRule(unittest.TestCase):
    def pulls(self, due=None, pools=(P, Q)):
        return live.Pulls(due or {}, set(pools).__contains__)

    def test_a_sweep_needs_k_fees_due(self):
        p = self.pulls({P: 2})
        self.assertEqual(p.transfer(P, C.TREASURY, 100000), "sweep")
        self.assertEqual(p.transfer(P, C.TREASURY, 200000), "spread")
        self.assertEqual(p.transfer(P, C.TREASURY, 100000), "sweep")
        self.assertEqual(p.transfer(P, C.TREASURY, 100000), "spread")
        self.assertEqual(p.transfer(P, C.TREASURY, 123456), "spread")

    def test_charges_sweeps_elsewhere_and_other_sources(self):
        p = self.pulls()
        p.event(P, True, USER)
        p.event(P, False, C.ROUTER_SETTLE)        # not a fee
        p.event(P, True, C.ROUTER_ONBOARD)        # a fee
        p.event(P, False, C.ROUTER_ONBOARD)       # not a fee
        self.assertEqual(p.fee_due, {P: 2})
        self.assertIsNone(p.transfer(P, C.PROVIDERS[0], 100000))  # settles one, no treasury pull
        self.assertEqual(p.fee_due, {P: 1})
        self.assertIsNone(p.transfer(USER, C.TREASURY, 500000))
        self.assertIsNone(p.transfer(P, C.TREASURY, 0))
        self.assertEqual(p.transfer(P, C.TREASURY, 100000), "sweep")
        self.assertEqual(p.fee_due, {})


def fixture_logs(fx):
    """RPC-shaped logs from the recorded day (a registered pool stands in for itself by its place in the fixture)."""
    pool = lambda i: "0x%040x" % (i + 1)
    others = ["0x" + a for a in fx["others"]]
    addr = lambda f: pool(f) if f >= 0 else others[-1 - f]
    logs, block = [], fx["first_block"]
    X = fx["xfer"]
    for i in range(len(X["b"])):
        block += X["b"][i]
        logs.append({"address": C.USDC, "topics": [C.T_TRANSFER, C.pad_topic(addr(X["f"][i])), C.pad_topic(live.TARGETS[X["t"][i]])],
                     "data": word(X["a"][i]), "blockNumber": hex(block), "logIndex": hex(X["l"][i])})
    block = fx["first_block"]
    E = fx["ev"]
    for i in range(len(E["b"])):
        block += E["b"][i]
        party = C.SYSTEM[E["p"][i]] if E["p"][i] >= 0 else "0x" + "11" * 20
        logs.append({"address": pool(E["e"][i]), "topics": [C.T_DEPOSITED if E["k"][i] == 1 else C.T_WITHDRAWN, word(0), C.pad_topic(party)],
                     "data": word(0), "blockNumber": hex(block), "logIndex": hex(E["l"][i])})
    return logs, set(others), {pool(i): n for i, n in fx["fee_due"]}


class ASealedDay(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with gzip.open(FIXTURE, "rt") as fh:
            cls.fx = json.load(fh)

    def test_the_base_s_rule_gives_the_sealed_day(self):
        logs, others, due = fixture_logs(self.fx)
        pulls = live.Pulls(due, lambda a: a not in others)
        spreads = live.run(pulls, logs)
        self.assertEqual(aggregate.usd(sum(x[3] for x in spreads)), self.fx["sealed"]["spread_usd"])
        self.assertEqual(len({x[2] for x in spreads}), self.fx["sealed"]["accounts_paid"])

    def test_the_fees_due_at_the_start_are_the_seed_s(self):
        with open(os.path.join(ROOT, "pipeline", "onchain", "seed", "SEED_INFO.json")) as fh:
            self.assertEqual(json.load(fh)["last_complete_day"], self.fx["seed_day"])
        seed, _ = aggregate.State.load(os.path.join(ROOT, "pipeline", "onchain", "seed", "agg_state.json.gz"))
        pools = self.fx["pools"]
        due = dict(self.fx["fee_due"])
        for i, k in enumerate(pools):
            self.assertEqual(due.get(i, 0), seed.fee_due[k] if k < len(seed.fee_due) else 0)


class TheCheck(unittest.TestCase):
    def base(self):
        return {"as_of": "2026-11-30T12:02:21Z", "day": "2026-11-30", "block": 528837799, "block_ts": 1796040141,
                "day_first_block": 528691193, "share": 0.2, "spread_pulls": 38161465287, "pulls": 109816, "gross_revenue": 190807.33,
                "treasury": 14593234629472, "window_s": 900, "traded": 2,
                "tape": [[528837600, 1796040085, P[2:], 3123000], [528837500, 1796040060, Q[2:], 2000000]]}

    def state(self):
        return {"as_of": "2026-11-30T12:02:21Z", "block": 528837799, "window": [[P[2:], 1796040085], [Q[2:], 1796039500]], "fee_due": {P[2:]: 1}}

    def check(self, base, state):
        with tempfile.TemporaryDirectory() as out:
            for name, doc in (("live.json", base), ("live_state.json", state)):
                if doc is not None:
                    with open(os.path.join(out, name), "w") as fh:
                        json.dump(doc, fh)
            env = dict(os.environ, VM_SITE_DATA=out)
            return subprocess.run([sys.executable, os.path.join(ROOT, "pipeline", "build_live.py"), "--check"], env=env,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)

    def test_a_good_base_passes_and_a_bad_one_fails(self):
        self.assertEqual(self.check(self.base(), self.state()).returncode, 0)
        self.assertEqual(self.check(None, None).returncode, 0)          # no base this build: nothing to check
        bad = self.base()
        bad["gross_revenue"] = 1.0
        self.assertEqual(self.check(bad, self.state()).returncode, 1)
        st = self.state()
        st["window"].append([P[2:], 1796040000])
        self.assertEqual(self.check(self.base(), st).returncode, 1)     # an account twice
        st = self.state()
        st["block"] -= 1
        self.assertEqual(self.check(self.base(), st).returncode, 1)     # not at the base block
        small = self.base()
        small["tape"][1][3] = 1999999                                   # $9.99 of gross revenue at a 20% share
        self.assertEqual(self.check(small, self.state()).returncode, 1)
        self.assertEqual(self.check(self.base(), None).returncode, 1)

    def test_a_build_with_no_base_still_writes_the_file_the_page_asks_for(self):
        # A missing live.json is a failed request on every load, which the gate blocks on: it held the 00:00 UTC
        # publish of 1 Dec 2026. Without a base the file says so and live_state.json is gone.
        none = {"as_of": "2026-12-01T00:04:25Z", "day": None}
        self.assertEqual(self.check(none, None).returncode, 0)
        self.assertEqual(self.check(none, self.state()).returncode, 1)              # a state file left behind
        self.assertEqual(self.check(dict(none, block=1), None).returncode, 1)       # neither a base nor "no base"
        with tempfile.TemporaryDirectory() as out:
            env = dict(os.environ, VM_SITE_DATA=out)
            run = lambda *a: subprocess.run([sys.executable, os.path.join(ROOT, "pipeline", "build_live.py")] + list(a), env=env,
                                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
            self.assertEqual(run("--offline").returncode, 0)
            with open(os.path.join(out, "live.json")) as fh:
                doc = json.load(fh)
            self.assertEqual(list(doc), ["as_of", "day"])
            self.assertIsNone(doc["day"])
            self.assertFalse(os.path.exists(os.path.join(out, "live_state.json")))
            self.assertEqual(run("--check").returncode, 0)
            # a base from another day is replaced; it would be wrong to show
            with open(os.path.join(out, "live.json"), "w") as fh:
                json.dump(self.base(), fh)
            with open(os.path.join(out, "live_state.json"), "w") as fh:
                json.dump(self.state(), fh)
            self.assertEqual(run("--offline").returncode, 0)
            with open(os.path.join(out, "live.json")) as fh:
                self.assertIsNone(json.load(fh)["day"])
            self.assertFalse(os.path.exists(os.path.join(out, "live_state.json")))


class NewPools(unittest.TestCase):
    def test_pool_created_logs_give_the_pool_address(self):
        data = "0x" + "%064x" % 0x60 + "0" * 24 + P[2:] + "%064x" % 0 * 4 + "%064x" % 1 + "0" * 24 + USER[2:]
        self.assertEqual(live.new_pools([{"topics": [C.T_POOL_CREATED], "data": data}]), [P])


if __name__ == "__main__":
    unittest.main()
