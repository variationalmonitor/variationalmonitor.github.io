"""Execution: every shared market (pipeline/compare.py -> execution_compare.json) and the funding heatmap
(pipeline/market/outputs.py funding_map_json -> funding_map.json). Synthetic samples and market files only.

    /usr/bin/python3 -m unittest tests.test_execution_compare
"""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "pipeline"))
import compare as C  # noqa: E402
from market import outputs  # noqa: E402
import importlib.util  # noqa: E402

SPEC = importlib.util.spec_from_file_location("gate_ec", os.path.join(ROOT, "qa", "gate.py"))
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)

with open(os.path.join(ROOT, "pipeline", "config", "venues.json")) as fh:
    CONFIG = json.load(fh)


def cost(snap, key, size, omni, hl=None, hl_gap=5.0, lt=None, lt_gap=5.0, hl_fee=4.5, lt_fee=0.0, **kw):
    pair = next((m for m in CONFIG["markets"] if key in (m["key"], m["omni"])), {})
    symbol = key.rsplit("-", 1)[0]
    row = {"snap": snap, "src": "live", "key": key, "size": size, "omni_bps": omni, "omni_at": "2026-12-02T06:59:30.000Z",
           "hl": pair.get("hl", symbol), "hl_book_bps": hl, "gap_s": hl_gap if hl is not None else None, "hl_at": "2026-12-02T06:59:40.000Z",
           "hl_fee_side_bps": hl_fee, "matched": omni is not None and hl is not None and abs(hl_gap) <= 45}
    if lt is not None or "lighter" in kw:
        row.update({"lighter": kw.get("lighter", (pair.get("lighter") or {}).get("symbol", symbol)), "lighter_book_bps": lt, "lighter_gap_s": lt_gap if lt is not None else None,
                    "lighter_fee_side_bps": lt_fee, "lighter_at": "2026-12-02T06:59:41.000Z"})
    return row


def write(store, folder, day, rows):
    os.makedirs(os.path.join(store, folder), exist_ok=True)
    with open(os.path.join(store, folder, day + ".jsonl"), "a") as fh:
        for r in rows:
            fh.write(json.dumps(r) + "\n")


class Compare(unittest.TestCase):
    """The medians, fees, rounding and rows, with the publish switch on and the floor at one sample, so each case can use
    a handful (the floor and the switch have cases of their own below, at their real settings)."""

    def setUp(self):
        for patch in (mock.patch.dict(os.environ, {"VM_COMPARE_PUBLISH": "on"}), mock.patch.object(C, "FLOOR", 1),
                      mock.patch.object(gate, "COMPARE_FLOOR", 1)):
            patch.start()
            self.addCleanup(patch.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.store = self.tmp.name
        self.latest = {"as_of": "2026-12-02T07:00:00Z", "rows": [
            {"ticker": "BTC-PERP", "name": "Bitcoin", "type": "perp", "vol24h": 500.0},
            {"ticker": "AAA-PERP", "name": "Aaa", "type": "perp", "vol24h": 900.0},
            {"ticker": "XAU-SWAP", "name": "Gold", "type": "swap", "vol24h": 100.0},
            {"ticker": "ZZZ-PERP", "name": "Zzz", "type": "perp", "vol24h": 5.0}]}

    def tearDown(self):
        self.tmp.cleanup()

    def test_window_fees_funding_and_ranking(self):
        write(self.store, "compare", "2026-12-02", [
            cost("20261202T0700Z", "AAA-PERP", "100k", 3.0, hl=2.0, lt=4.0),
            cost("20261202T0730Z", "AAA-PERP", "100k", 5.0, hl=6.0, hl_gap=50.0, lt=8.0),     # Hyperliquid out of window
            cost("20261202T0700Z", "AAA-PERP", "1m", None, hl=9.0, lt=None, lighter="AAA"),  # Omni does not quote $1M
            {"snap": "20261202T0700Z", "key": "AAA-PERP", "kind": "funding", "omni_funding": 0.1, "hl_funding": 0.2, "lighter_funding": None},
            {"snap": "20261202T0730Z", "key": "AAA-PERP", "kind": "funding", "omni_funding": 0.3, "hl_funding": 0.4, "lighter_funding": -0.1},
        ])
        doc = C.build(CONFIG, self.store, self.latest)
        self.assertEqual([m["key"] for m in doc["markets"]], ["AAA-PERP"])
        c = doc["range"]["7D"]["AAA-PERP"]["100k"]
        self.assertEqual((c["hl"], c["hl_n"]), (2.0, 1))                 # the 50-second book does not count
        self.assertEqual((c["lighter"], c["lighter_n"]), (6.0, 2))
        self.assertEqual((c["omni"], c["omni_n"]), (4.0, 2))             # Omni counts where any venue does
        self.assertEqual((c["hl_fee"], c["lighter_fee"]), (9.0, 0.0))    # two taker fees
        m1 = doc["range"]["All"]["AAA-PERP"]["1m"]
        self.assertEqual((m1["omni"], m1["hl"], m1["omni_n"]), (None, 9.0, 0))   # no Omni dot, Hyperliquid's stays
        f = doc["range"]["All"]["AAA-PERP"]["funding"]
        self.assertEqual((f["n"], f["omni"], f["hl"], f["lighter"]), (2, 0.2, 0.3, -0.1))
        self.assertEqual(C.check(CONFIG, self.store, doc, self.latest), [])

    def test_exec_samples_fill_the_reviewed_pairs_and_compare_wins(self):
        write(self.store, "exec", "2026-12-01", [
            dict(cost("20261201T0000Z", "BTC", "100k", 1.0, hl=0.5), omni="BTC-PERP"),
            dict(cost("20261202T0700Z", "BTC", "100k", 7.0, hl=7.0), omni="BTC-PERP"),
            dict(cost("20261201T0000Z", "XAU", "1m", 2.0, hl=3.0, hl_fee=9.0), omni="XAU-SWAP"),
        ])
        write(self.store, "compare", "2026-12-02", [cost("20261202T0700Z", "BTC-PERP", "100k", 1.5, hl=0.7)])
        doc = C.build(CONFIG, self.store, self.latest)
        self.assertEqual([m["key"] for m in doc["markets"]], ["BTC-PERP", "XAU-SWAP"])     # by Omni volume
        c = doc["range"]["All"]["BTC-PERP"]["100k"]
        self.assertEqual((c["omni_n"], c["omni"], c["hl"]), (2, 1.25, 0.6))   # the compare reading replaced exec's 07:00
        x = doc["range"]["All"]["XAU-SWAP"]["1m"]
        self.assertEqual((x["hl"], x["hl_fee"]), (3.0, 18.0))                  # trade[XYZ] gold, 9 bps a side
        self.assertEqual(doc["range"]["All"]["XAU-SWAP"]["funding"], {"n": 0, "omni": None, "hl": None, "lighter": None,
                          "omni_n": 0, "hl_n": 0, "lighter_n": 0, "common_n": None})

    def test_a_sample_without_a_fee_reading_does_not_withhold_the_fee(self):
        # 11 Nov 2026: two of a swap's first twelve samples priced the book and read no fee; the other readings stand
        rows = [dict(cost("20261111T0600Z", "XAU", "100k", 2.0, hl=3.0, hl_fee=None), omni="XAU-SWAP"),
                dict(cost("20261111T0630Z", "XAU", "100k", 2.0, hl=3.0, hl_fee=9.0), omni="XAU-SWAP"),
                dict(cost("20261202T0700Z", "XAU", "100k", 2.0, hl=3.0, hl_fee=9.0), omni="XAU-SWAP")]
        rates = C.fee_rates(CONFIG, "XAU-SWAP")
        self.assertEqual(C.fee(rates, "hl", rows), 18.0)
        self.assertIsNone(C.fee(rates, "hl", rows[:1]))                 # no reading at all: no fee
        self.assertIsNone(C.fee(rates, "hl", rows + [dict(rows[1], hl_fee_side_bps=5.0)]))   # an unverified reading still withholds

    def test_unverified_fee_is_withheld_and_cap(self):
        rows = [cost("20261202T0700Z", "AAA-PERP", "100k", 3.0, hl=2.0, hl_fee=5.0)]
        rows += [cost("20261202T0700Z", "M%02d-PERP" % i, "100k", 1.0, hl=1.0) for i in range(60)]
        write(self.store, "compare", "2026-12-02", rows)
        latest = {"rows": self.latest["rows"] + [{"ticker": "M%02d-PERP" % i, "vol24h": float(i)} for i in range(60)]}
        doc = C.build(CONFIG, self.store, latest)
        self.assertIsNone(doc["range"]["All"]["AAA-PERP"]["100k"]["hl_fee"])
        self.assertEqual(len(doc["markets"]), C.CAP)
        self.assertEqual(doc["markets"][0]["key"], "AAA-PERP")

    def test_groups(self):
        write(self.store, "compare", "2026-12-02", [cost("20261202T0700Z", t, "100k", 1.0, hl=1.0) for t in ("BTC-PERP", "XAU-SWAP")])
        latest = {"rows": [dict(r, group={"BTC-PERP": "crypto_majors", "XAU-SWAP": "tradfi_swap"}.get(r["ticker"], "other_crypto"))
                           for r in self.latest["rows"]]}
        doc = C.build(CONFIG, self.store, latest)
        self.assertEqual([(m["key"], m["group"]) for m in doc["markets"]], [("BTC-PERP", "crypto"), ("XAU-SWAP", "swap")])

    def test_tradfi_perpetual_fees_follow_the_dex_priced(self):
        rows = [dict(cost("20261202T0730Z", "NVDA-PERP", "100k", 2.0, hl=1.0, hl_fee=0.9), hl="xyz:NVDA"),
                dict(cost("20261202T0730Z", "AAPL-PERP", "100k", 2.0, hl=1.0, hl_fee=1.3), hl="io:AAPL")]
        write(self.store, "compare", "2026-12-02", rows)
        latest = {"rows": [{"ticker": "NVDA-PERP", "group": "tradfi_perp", "vol24h": 9.0}, {"ticker": "AAPL-PERP", "group": "tradfi_perp", "vol24h": 8.0}]}
        doc = C.build(CONFIG, self.store, latest)
        self.assertEqual([m["group"] for m in doc["markets"]], ["tradfi_perp", "tradfi_perp"])
        self.assertEqual(doc["range"]["All"]["NVDA-PERP"]["100k"]["hl_fee"], 1.8)    # trade[XYZ] growth mode, verified
        self.assertIsNone(doc["range"]["All"]["AAPL-PERP"]["100k"]["hl_fee"])         # a dex venues.json has not verified
        note = doc["venues"][0]["fee_note"]
        self.assertIn("on trade[XYZ] 0.9 bps (NVDA)", note)
        self.assertIn("not verified (AAPL)", note)
        self.assertEqual(C.check(CONFIG, self.store, doc, latest), [])

    def test_compare_pairs_extend_the_reviewed_swaps(self):
        rates = C.fee_rates(CONFIG, "UKOIL-SWAP")
        self.assertEqual(rates("hl", "xyz:BRENTOIL"), CONFIG["hyperliquid"]["verified_taker_bps"]["xyz"])
        self.assertEqual(rates("lighter", "BRENTOIL"), [0.0])
        self.assertFalse(rates("hl", "xyz:OTHER"))
        self.assertEqual({m["omni"] for m in C.reviewed(CONFIG)} - {m["omni"] for m in CONFIG["markets"]},
                         {"UKOIL-SWAP", "COPP-SWAP", "HOIL-SWAP"})
        self.assertTrue(all(m["underlying"].get("match") for m in C.reviewed(CONFIG)))

    def test_lighter_tradfi_appears_after_historical_hyperliquid_only_samples(self):
        ticker = "US500-PERP"
        latest = {"rows": [{"ticker": ticker, "group": "tradfi_perp", "vol24h": 9.0}]}
        write(self.store, "compare", "2026-12-02", [
            dict(cost("20261202T0700Z", ticker, "100k", 3.0, hl=1.0, hl_fee=0.9), hl="xyz:SPY", pair="hl_pairs.json"),
            dict(cost("20261202T0730Z", ticker, "100k", 3.0, lt=2.0, lighter="SPY"), hl=None, pair="lighter_pairs.json"),
            {"snap": "20261202T0730Z", "key": ticker, "kind": "funding", "lighter_funding": 0.1, "lighter": "SPY"},
        ])
        doc = C.build(CONFIG, self.store, latest)
        self.assertEqual((doc["markets"][0]["hl"], doc["markets"][0]["lighter"]), ("xyz:SPY", "SPY"))
        cell = doc["range"]["All"][ticker]["100k"]
        self.assertEqual((cell["hl_all"], cell["lighter_all"], cell["lighter_fee"]), (2.8, 2.0, 0.0))
        self.assertEqual(doc["range"]["All"][ticker]["funding"]["lighter"], 0.1)
        self.assertEqual(C.daily(CONFIG, self.store, {ticker})[ticker]["cost"]["100k"]["lighter"], [2.0])
        self.assertEqual(C.fee_rates(CONFIG, ticker)("lighter", "US500"), ())

        with mock.patch.object(gate, "STORE", self.store):
            rep = gate.Report()
            gate.check_execution_compare(rep, {"execution_compare": doc, "markets_latest": latest})
            self.assertEqual(rep.rows[-1][2], "pass", rep.rows[-1])
            write(self.store, "compare", "2026-12-02", [
                {"snap": "20261202T0800Z", "key": ticker, "kind": "funding", "lighter_funding": 0.1, "lighter": "US500"},
            ])
            doc = C.build(CONFIG, self.store, latest)
            rep = gate.Report()
            gate.check_execution_compare(rep, {"execution_compare": doc, "markets_latest": latest})
            self.assertTrue(any("unreviewed Lighter TradFi" in p for p in rep.rows[-1][3]))

    def test_tradfi_rank_keeps_room_for_both_venues(self):
        ranked = ["US500-PERP", "QQQ-PERP", "NVDA-PERP", "AAPL-PERP"]
        latest = {"rows": [{"ticker": ticker, "group": "tradfi_perp", "vol24h": 9.0 - i} for i, ticker in enumerate(ranked)]}
        write(self.store, "compare", "2026-12-02", [
            dict(cost("20261202T0730Z", "US500-PERP", "100k", 3.0, lt=2.0, lighter="SPY"), hl=None),
            dict(cost("20261202T0730Z", "QQQ-PERP", "100k", 3.0, lt=2.0, lighter="QQQ"), hl=None),
            dict(cost("20261202T0730Z", "NVDA-PERP", "100k", 3.0, hl=2.0), hl="xyz:NVDA"),
            dict(cost("20261202T0730Z", "AAPL-PERP", "100k", 3.0, hl=2.0), hl="xyz:AAPL"),
        ])
        with mock.patch.object(C, "CAP", 1), mock.patch.object(gate, "COMPARE_CAP", 1), mock.patch.object(gate, "STORE", self.store):
            doc = C.build(CONFIG, self.store, latest)
            self.assertEqual([row["key"] for row in doc["markets"]], ["US500-PERP", "NVDA-PERP"])
            self.assertEqual(C.check(CONFIG, self.store, doc, latest), [])
            rep = gate.Report()
            gate.check_execution_compare(rep, {"execution_compare": doc, "markets_latest": latest})
            self.assertEqual(rep.rows[-1][2], "pass", rep.rows[-1])

    def test_invalid_funding_cannot_reach_a_mean_or_a_site_file(self):
        ticker = "NVDA-PERP"
        latest = {"rows": [{"ticker": ticker, "group": "tradfi_perp"}]}
        write(self.store, "compare", "2026-12-02", [
            {"key": ticker, "snap": "20261202T%02d00Z" % i, "kind": "funding", "lighter": "NVDA", "lighter_funding": rate}
            for i, rate in enumerate((float("nan"), float("inf"), True, 0.0))
        ])
        doc = C.build(CONFIG, self.store, latest)
        self.assertEqual(doc["range"]["All"][ticker]["funding"]["lighter"], 0.0)
        with mock.patch.object(gate, "STORE", self.store):
            rep = gate.Report()
            gate.check_execution_compare(rep, {"execution_compare": doc, "markets_latest": latest})
            self.assertEqual(rep.rows[-1][2], "pass", rep.rows[-1])
            doc["range"]["All"][ticker]["funding"]["lighter"] = float("nan")
            self.assertTrue(any("invalid funding" in problem for problem in C.check(CONFIG, self.store, doc, latest)))
            gate.check_execution_compare(rep, {"execution_compare": doc, "markets_latest": latest})
            self.assertEqual(rep.rows[-1][2], "fail")

    def test_hyperliquid_rounding_rides_with_its_cost(self):
        # the coarser book's rounding: the median over the samples the venue's cost counts in, 0 on the finest book; null
        # exactly where the count is 0; Lighter's books are exact and carry none
        rows = [dict(cost("20261202T0700Z", "AAA-PERP", "1m", 9.0, hl=6.0, lt=8.0), hl_round_bps=1.2, hl_agg="nsf4"),
                dict(cost("20261202T0730Z", "AAA-PERP", "1m", 9.0, hl=6.4, lt=8.0), hl_round_bps=0.8, hl_agg="nsf4"),
                dict(cost("20261202T0800Z", "AAA-PERP", "1m", 9.0, hl=5.0, lt=8.0), hl_round_bps=0.0, hl_agg="finest"),
                dict(cost("20261202T0830Z", "AAA-PERP", "1m", 9.0, hl=9.9, hl_gap=60.0, lt=8.0), hl_round_bps=7.0),   # out of the window
                dict(cost("20261202T0700Z", "AAA-PERP", "100k", 3.0, hl=None, lt=4.0))]
        write(self.store, "compare", "2026-12-02", rows)
        doc = C.build(CONFIG, self.store, self.latest)
        c = doc["range"]["7D"]["AAA-PERP"]["1m"]
        self.assertEqual((c["hl"], c["hl_n"], c["hl_round"]), (6.0, 3, 0.8))
        self.assertNotIn("lighter_round", c)
        k = doc["range"]["7D"]["AAA-PERP"]["100k"]
        self.assertEqual((k["hl_n"], k["hl_round"]), (0, None))
        self.assertEqual(C.check(CONFIG, self.store, doc, self.latest), [])
        # the gate recomputes it from the store as it recomputes the medians
        saved = gate.STORE
        gate.STORE = self.store
        try:
            def problems(d):
                rep = gate.Report()
                gate.check_execution_compare(rep, {"execution_compare": d, "markets_latest": self.latest})
                return rep.rows[-1][3] if rep.rows[-1][2] == "fail" else []
            self.assertEqual(problems(doc), [])
            changed = json.loads(json.dumps(doc))
            changed["range"]["All"]["AAA-PERP"]["1m"]["hl_round"] = 1.2
            self.assertTrue(any("hl_round" in p for p in problems(changed)))
        finally:
            gate.STORE = saved
        doc["range"]["7D"]["AAA-PERP"]["100k"]["hl_round"] = 0.0
        self.assertTrue(any("hl_round must be" in e for e in C.check(CONFIG, self.store, doc, self.latest)))

    def test_no_samples_no_rows(self):
        doc = C.build(CONFIG, self.store, self.latest)
        self.assertEqual(doc["markets"], [])
        self.assertEqual(C.check(CONFIG, self.store, doc, self.latest), [])


class FloorAndSwitch(unittest.TestCase):
    """A figure only from 8 samples (funding from 8 readings), and compare/ only while the publish switch is on."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = self.tmp.name
        self.latest = {"as_of": "2026-12-02T07:00:00Z", "rows": [
            {"ticker": "BTC-PERP", "name": "Bitcoin", "type": "perp", "vol24h": 500.0},
            {"ticker": "AAA-PERP", "name": "Aaa", "type": "perp", "vol24h": 900.0}]}
        snaps = ["20261202T%02d%02dZ" % (h, m) for h in range(6) for m in (0, 30)]          # twelve readings
        # AAA: Hyperliquid in every reading, Lighter in seven: Lighter's median stays out; funding in seven readings
        write(self.store, "compare", "2026-12-02",
              [cost(s, "AAA-PERP", "100k", 3.0, hl=2.0 + i / 10, lt=4.0 if i < 7 else None) for i, s in enumerate(snaps)]
              + [{"snap": s, "key": "AAA-PERP", "kind": "funding", "omni_funding": 0.1, "hl_funding": 0.2 if i < 7 else None}
                 for i, s in enumerate(snaps)])
        # the nine pairs' BTC from exec/, twelve readings; a compare line of the same readings would replace them
        write(self.store, "exec", "2026-12-02", [dict(cost(s, "BTC", "100k", 1.0, hl=0.5), omni="BTC-PERP") for s in snaps])

    def test_a_figure_needs_eight_samples_and_a_mean_eight_readings(self):
        with mock.patch.dict(os.environ, {"VM_COMPARE_PUBLISH": "on"}):
            doc = C.build(CONFIG, self.store, self.latest)
            self.assertEqual(C.check(CONFIG, self.store, doc, self.latest), [])
        c = doc["range"]["7D"]["AAA-PERP"]["100k"]
        self.assertEqual((c["omni_n"], c["hl_n"], c["lighter_n"]), (12, 12, 7))
        self.assertEqual((c["hl"], c["hl_round"], c["hl_fee"]), (2.55, 0.0, 9.0))
        self.assertEqual((c["lighter"], c["lighter_fee"]), (None, None))         # seven samples: absent
        f = doc["range"]["7D"]["AAA-PERP"]["funding"]
        self.assertEqual(c["common_n"], 12)  # third venue below threshold
        self.assertEqual((f["omni_n"], f["hl_n"], f["lighter_n"], f["common_n"]), (12, 7, 0, None))
        self.assertEqual((f["n"], f["omni"], f["hl"]), (12, 0.1, None))         # seven readings: absent
        bad = json.loads(json.dumps(doc))
        bad["range"]["7D"]["AAA-PERP"]["100k"]["lighter"] = 4.0
        self.assertTrue(any("below 8" in e for e in C.check(CONFIG, self.store, bad, self.latest)))
        # the gate's tie applies the same floor
        saved, gate.STORE = gate.STORE, self.store
        try:
            with mock.patch.dict(os.environ, {"VM_COMPARE_PUBLISH": "on"}):
                rep = gate.Report()
                gate.check_execution_compare(rep, {"execution_compare": doc, "markets_latest": self.latest})
                self.assertEqual(rep.rows[-1][2], "pass", rep.rows[-1][3])
                rep = gate.Report()
                gate.check_execution_compare(rep, {"execution_compare": bad, "markets_latest": self.latest})
                self.assertEqual(rep.rows[-1][2], "fail")
        finally:
            gate.STORE = saved

    def test_disjoint_slots_and_bad_coverage_are_detected(self):
        only_one = [{"omni_funding": 0, "hl_funding": None}] * 8 + [{"hl_funding": 0.2}] * 8
        f = C.fund(only_one)
        self.assertEqual((f["omni"], f["hl"], f["common_n"]), (0, 0.2, 0))
        with mock.patch.dict(os.environ, {"VM_COMPARE_PUBLISH": "on"}), mock.patch.object(gate, "STORE", self.store):
            doc = C.build(CONFIG, self.store, self.latest)
            for field, key in (("100k", "common_n"), ("funding", "hl_n")):
                bad = json.loads(json.dumps(doc))
                bad["range"]["7D"]["AAA-PERP"][field][key] += 1
                rep = gate.Report()
                gate.check_execution_compare(rep, {"execution_compare": bad, "markets_latest": self.latest})
                self.assertEqual(rep.rows[-1][2], "fail")

    def test_with_the_switch_off_compare_is_not_read(self):
        off = C.build(CONFIG, self.store, self.latest, C.read(self.store, CONFIG, wider=False))
        with mock.patch.dict(os.environ, {"VM_COMPARE_PUBLISH": "off"}):
            self.assertEqual(C.build(CONFIG, self.store, self.latest), off)
            self.assertFalse(C.publish_wider())
            self.assertFalse(gate.compare_wider())
            self.assertEqual(C.check(CONFIG, self.store, off, self.latest), [])
        self.assertEqual([m["key"] for m in off["markets"]], ["BTC-PERP"])           # the nine pairs only
        self.assertEqual(off["readings"]["compare"], 0)
        with mock.patch.dict(os.environ, {"VM_COMPARE_PUBLISH": "on"}):
            self.assertTrue(C.publish_wider() and gate.compare_wider())
            self.assertEqual([m["key"] for m in C.build(CONFIG, self.store, self.latest)["markets"]], ["AAA-PERP", "BTC-PERP"])
        # without the variable, the setting decides, and it is on (the owner's word, 4 Dec 2026: "publish")
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("VM_COMPARE_PUBLISH", None)
            with open(C.SETTINGS) as fh:
                self.assertEqual(json.load(fh)["publish"], "on")
            self.assertTrue(C.publish_wider() and gate.compare_wider())


class FundingMap(unittest.TestCase):
    def files(self):
        days = ["2026-01-22", "2026-01-24", "2026-01-25", "2026-01-26"]
        mk = lambda vol, rate, typ="perp", group="other_crypto": {"type": typ, "group": group, "dates": days, "vol24h": [vol] * 4,
                                                                  "funding_ann": [rate, rate, None, rate]}
        out = {"P%02d-PERP" % i: mk(float(i + 1), 0.01 * i) for i in range(20)}
        out.update({"T%d-PERP" % i: mk(float(i), 0.02, group="tradfi_perp") for i in range(1, 4)})
        out["S-SWAP"] = mk(1e9, None, "swap", "tradfi_swap")
        return out

    def test_top_fifteen_perpetuals_from_24_jan(self):
        fm = outputs.funding_map_json(self.files(), "2026-01-27T00:00:00Z")
        self.assertEqual(fm["tickers"][0], "P19-PERP")
        self.assertEqual(len(fm["groups"]["all"]), 15)
        self.assertNotIn("S-SWAP", fm["tickers"])
        self.assertEqual(fm["dates"], ["2026-01-24", "2026-01-25", "2026-01-26"])
        self.assertEqual(fm["rate"]["P19-PERP"], [0.19, None, 0.19])
        self.assertEqual(fm["vol_window"]["P19-PERP"], 80.0)
        self.assertEqual(fm["groups"]["all"], fm["groups"]["crypto"])           # the TradFi ones trade less
        self.assertEqual(fm["groups"]["tradfi_perp"], ["T3-PERP", "T2-PERP", "T1-PERP"])
        self.assertEqual(len(fm["tickers"]), 18)                               # the union, by volume
        self.assertIn("T1-PERP", fm["rate"])


if __name__ == "__main__":
    unittest.main()
