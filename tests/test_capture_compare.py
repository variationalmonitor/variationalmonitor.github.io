"""pipeline/capture_compare.py (the comparison read, VM_COMPARE) and ci/capture.py once end to end with it.

No network: every venue call is a stub, the Omni reading is the stored test document, and the panel's answers are
pipeline/capture_panel.py's own, from test_venue_panel's stubs. The end-to-end cases check that with VM_COMPARE off,
shadow or on, and with the read failing, raising or overrunning, the files the collector wrote before (snapshots/,
exec/, capture/) are byte for byte the same, and that only `on` writes compare/."""
import gzip
import json
import os
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from venue_fixtures import *  # noqa: E402,F401,F403
import test_venue_panel as tvp  # noqa: E402

(capture_compare, compare_build) = pipeline("capture_compare", "compare")
capture = tvp.capture


def stub_books(jobs, timeout=2.5):
    """fetch_books: a deep book for every coin asked, at the known mids (10 for any other)."""
    out = {}
    for coin, agg in jobs:
        mid = MIDS.get(coin, 10.0)
        out[(coin, agg)] = dict(book(mid, mid * 1e-5, 2e6 / mid, 20, NOW * 1000 - 100, 4, 4), coin=coin)
    return out


def stub_lighter(ids, timeout):
    books = {i: dict(book(50.0, 0.001, 1e4, 200, NOW * 1000 - 100, 4, 4), src="ws") for i in ids}
    stats = {i: {"funding_rate": "0.0012", "_ts": NOW * 1000} for i in ids}
    return books, stats, None


class FakePanel:
    """The panel's answers as capture_panel.Panel holds them."""

    def __init__(self, docs):
        self.lock = threading.Lock()
        self.results = {k: (time.time(), v, None) for k, v in docs.items()}
        self.threads = [(k, None) for k in docs]


def panel_docs():
    return {"hl:": tvp.HL_ANSWERS[""], "hl:xyz": tvp.HL_ANSWERS["xyz"], "hl:para": tvp.HL_ANSWERS["para"],
            "lighter:orderBookDetails": tvp.LIGHTER_DETAILS}


class Plan(unittest.TestCase):
    def test_mode_is_off_unless_exactly_shadow_or_on(self):
        for value, want in ((None, "off"), ("", "off"), ("off", "off"), ("Shadow", "off"), ("shadow", "shadow"), (" on ", "on")):
            env = {} if value is None else {"VM_COMPARE": value}
            self.assertEqual(capture_compare.mode(env), want, value)

    def test_markets_groups_pairs_and_the_cap(self):
        listings = {l["ticker"]: l for l in json.loads(OMNI_RAW)["listings"]}
        listings["BTC-PERP"]["mark_price"] = "10.25"          # agrees with the stub's main-dex mark
        listings["ETH-PERP"]["mark_price"] = "99"             # does not: no symbol pair, but ETH is a reviewed pair
        listings["ATOM-PERP"]["mark_price"] = "14.30"         # ATOM's stub mark is 14.25: within 2%
        listings["UKOIL-SWAP"] = {"ticker": "UKOIL-SWAP", "volume_24h": "9", "contract_type": "swap"}
        cls = {"ATOM-PERP": {"group": "other_crypto"}, "1000PEPE-PERP": {"group": "other_crypto"}, "TSLA-PERP": {"group": "tradfi_perp"},
               "BTC-PERP": {"group": "crypto_majors"}, "UKOIL-SWAP": {"group": "tradfi_swap"}}
        extra = [{"omni": "UKOIL-SWAP", "hl": "xyz:BRENTOIL", "hl_dex": "xyz", "taker_fee_bps": 0.9, "lighter": None}]
        hl_pairs = [{"omni": "TSLA-PERP", "hl": ["xyz:TSLA", "para:TSLA"]}]
        docs = {"": tvp.HL_ANSWERS[""], "xyz": tvp.HL_ANSWERS["xyz"], "para": tvp.HL_ANSWERS["para"]}
        docs["para"][1][0]["dayNtlVlm"] = "99999"             # para's TSLA trades more: it is the one priced
        markets, _ = capture_compare.plan(listings, cls, CONFIG, extra, hl_pairs, docs, tvp.LIGHTER_DETAILS)
        by = {m["key"]: m for m in markets}
        self.assertEqual(by["UKOIL-SWAP"]["pair"], "compare_pairs.json")
        self.assertIsNone(by["UKOIL-SWAP"]["hl"])             # xyz:BRENTOIL is not live in the stub
        self.assertEqual((by["TSLA-PERP"]["hl"], by["TSLA-PERP"]["group"]), ("para:TSLA", "tradfi_perp"))
        self.assertEqual(by["ETH-PERP"]["pair"], "venues.json")
        self.assertEqual(by["ATOM-PERP"]["hl"], "ATOM")
        self.assertEqual(by["1000PEPE-PERP"]["hl"], "kPEPE")  # k is a thousand units
        self.assertNotIn("LIGHTER-PERP", by)                  # inactive on Lighter, absent on Hyperliquid
        with mock.patch.object(capture_compare, "CAP", 2):
            markets, _ = capture_compare.plan(listings, cls, CONFIG, extra, hl_pairs, docs, tvp.LIGHTER_DETAILS)
        groups = [m["group"] for m in markets]
        self.assertTrue(all(groups.count(g) <= 2 for g in set(groups)))


class Read(unittest.TestCase):
    def run_reader(self, run_mode, hl=None, lt=stub_lighter, budget_s=8.0, panel=None):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        hl = hl or types.SimpleNamespace(fetch_books=stub_books, round_trip=capture_hl.hl.round_trip)
        reader = capture_compare.Reader(tmp.name, OMNI_RAW, STAMP, panel or FakePanel(panel_docs()), run_mode,
                                        hl=hl, lt_read=lt, budget_s=budget_s).start()
        started = time.time()
        text = reader.finish()
        return tmp.name, text, time.time() - started

    def test_shadow_reads_and_writes_nothing(self):
        store, text, _ = self.run_reader("shadow")
        self.assertFalse(os.path.exists(os.path.join(store, "compare")))
        self.assertRegex(text, r"^compare \(shadow\): \d+ markets .*hyperliquid \d+ requests, weight \d+ of 300, 0 refused")
        self.assertIn("would write", text)

    def test_on_appends_samples_and_funding_that_compare_py_reads(self):
        store, text, _ = self.run_reader("on")
        path = capture_compare.day_file(store, STAMP)
        self.assertTrue(path.endswith("compare/%s.jsonl.gz" % DAY))
        with gzip.open(path, "rt") as fh:
            lines = [json.loads(l) for l in fh]
        cost = [l for l in lines if l.get("kind") != "funding"]
        funding = [l for l in lines if l.get("kind") == "funding"]
        self.assertTrue(cost and funding)
        self.assertEqual({l["size"] for l in cost}, {"1k", "100k", "1m"})
        self.assertTrue(all(l["src"] == "compare" and l["snap"] == STAMP and l.get("pair") for l in cost))
        btc = next(l for l in funding if l["key"] == "BTC-PERP")
        self.assertAlmostEqual(btc["hl_funding"], 0.1095)     # 0.0000125 an hour, annualised
        self.assertAlmostEqual(btc["lighter_funding"], 0.10512)
        self.assertIn("wrote", text)
        rows, _, _, counts = compare_build.read(store, CONFIG)
        self.assertEqual(counts["compare"], 1)
        # a second reading on the same day is one more member of the same file
        self.run_reader("on")
        reader = capture_compare.Reader(store, OMNI_RAW, "20261124T1030Z", FakePanel(panel_docs()), "on",
                                        hl=types.SimpleNamespace(fetch_books=stub_books, round_trip=capture_hl.hl.round_trip),
                                        lt_read=stub_lighter).start()
        reader.finish()
        with gzip.open(path, "rt") as fh:
            snaps = {json.loads(l)["snap"] for l in fh}
        self.assertEqual(snaps, {STAMP, "20261124T1030Z"})

    def test_the_weight_cap_holds(self):
        asked = []

        def counting(jobs, timeout=2.5):
            asked.extend(jobs)
            return stub_books(jobs)
        with mock.patch.object(capture_compare, "HL_WEIGHT_CAP", 10):
            _, text, _ = self.run_reader("shadow", hl=types.SimpleNamespace(fetch_books=counting, round_trip=capture_hl.hl.round_trip))
        self.assertLessEqual(2 * len(asked), 10)
        self.assertIn("weight 10 of 10", text)

    def test_a_failure_is_caught_and_nothing_is_written(self):
        def boom(jobs, timeout=2.5):
            raise RuntimeError("socket closed")
        store, text, _ = self.run_reader("on", hl=types.SimpleNamespace(fetch_books=boom, round_trip=capture_hl.hl.round_trip))
        self.assertTrue(text.startswith("compare (on): failed, nothing kept: RuntimeError: socket closed"), text)
        self.assertFalse(os.path.exists(os.path.join(store, "compare")))

    def test_an_overrun_is_dropped_at_the_budget(self):
        def slow(ids, timeout):
            time.sleep(1.5)
            return stub_lighter(ids, timeout)
        store, text, took = self.run_reader("on", lt=slow, budget_s=0.4)
        self.assertLess(took, 1.2)
        self.assertTrue(text.startswith("compare (on): not done within 0 s, dropped"), text)
        time.sleep(1.4)                                       # the thread ends later and still writes nothing
        self.assertFalse(os.path.exists(os.path.join(store, "compare")))

    def test_without_the_panel_s_answers_only_the_reviewed_pairs_are_read_and_no_hyperliquid_book(self):
        _, text, _ = self.run_reader("shadow", panel=FakePanel({}))
        self.assertIn("compare (shadow): 9 markets", text)
        self.assertIn("hyperliquid 0 requests, weight 0 of 300", text)


class OnceWithCompare(unittest.TestCase):
    """ci/capture.py once with VM_COMPARE off, shadow and on, against the collector without the read."""

    def run_once(self, store, value, fetch=stub_books, lt=stub_lighter, **kw):
        env = {k: v for k, v in os.environ.items() if k != "VM_COMPARE"}
        if value is not None:
            env["VM_COMPARE"] = value
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(capture_compare.hyperliquid, "fetch_books", fetch), \
                mock.patch.object(capture_compare, "lighter_read", lt):
            return tvp.OnceEndToEnd.run_once(self, store, **kw)

    def test_off_shadow_and_on_leave_the_reading_byte_for_byte(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        at = lambda name: os.path.join(tmp.name, name)
        rc, out_old = self.run_once(at("old"), None, new=False)
        before = tvp.old_files(at("old"))
        for value in (None, "off", "shadow", "on"):
            rc, out = self.run_once(at(str(value)), value)
            self.assertEqual(rc, 0, out)
            self.assertEqual(tvp.old_files(at(str(value))), before, value)
            written = os.path.exists(os.path.join(at(str(value)), "compare"))
            self.assertEqual(written, value == "on", value)
            self.assertEqual("venues: compare (" in out, value in ("shadow", "on"), (value, out))
        self.assertIn("venues: compare (on):", out)

    def test_a_raising_or_overrunning_read_changes_nothing_and_the_exit_code_stays(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        at = lambda name: os.path.join(tmp.name, name)
        self.run_once(at("old"), None, new=False)
        before = tvp.old_files(at("old"))

        def boom(jobs, timeout=2.5):
            raise RuntimeError("refused")

        def slow(ids, timeout):
            time.sleep(1.0)
            return stub_lighter(ids, timeout)
        rc, out = self.run_once(at("boom"), "on", fetch=boom)
        self.assertEqual(rc, 0)
        self.assertEqual(tvp.old_files(at("boom")), before)
        self.assertIn("compare (on): failed, nothing kept: RuntimeError: refused", out)
        with mock.patch.object(capture_compare, "BUDGET_S", 0.3):
            rc, out = self.run_once(at("slow"), "on", lt=slow)
        self.assertEqual(rc, 0)
        self.assertEqual(tvp.old_files(at("slow")), before)
        self.assertIn("not done within", out)
        with mock.patch.object(capture_compare, "start", side_effect=RuntimeError("cannot start")):
            rc, out = self.run_once(at("nostart"), "shadow")
        self.assertEqual(rc, 0)
        self.assertEqual(tvp.old_files(at("nostart")), before)
        self.assertIn("compare read not started: RuntimeError: cannot start", out)


if __name__ == "__main__":
    unittest.main()
