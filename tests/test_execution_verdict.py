"""Execution's comparison after the outside audit of 4 Dec 2026 (spec 50): the verdict decided in the builder sample by sample
at source precision, a fee that changed inside a range, one observation per venue and reading, ranges ending on the build's
day, the capture's own matching verdict, one rule for an unusable quote, and the configuration and the store read once.
Synthetic samples only: no venue, no Omni API.

    /usr/bin/python3 -m unittest tests.test_execution_verdict
"""
import builtins
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "pipeline"))
import compare as C  # noqa: E402
import build_execution as BE  # noqa: E402
import importlib.util  # noqa: E402

SPEC = importlib.util.spec_from_file_location("gate_ev", os.path.join(ROOT, "qa", "gate.py"))
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)

with open(os.path.join(ROOT, "pipeline", "config", "venues.json")) as fh:
    CONFIG = json.load(fh)


def cost(snap, key, size, omni, hl=None, hl_gap=5.0, lt=None, lt_gap=5.0, hl_fee=4.5, lt_fee=0.0, **kw):
    """A stored sample as pipeline/capture_hl.py build_samples writes it, with the capture's own flags."""
    at = "%s-%s-%sT%s:%s:30.000Z" % (snap[:4], snap[4:6], snap[6:8], snap[9:11], snap[11:13])
    pair = next((m for m in CONFIG["markets"] if key in (m["key"], m["omni"])), {})
    symbol = key.rsplit("-", 1)[0]
    row = {"snap": snap, "src": "live", "key": key, "size": size, "omni_bps": omni, "omni_at": at,
           "hl": pair.get("hl", symbol), "hl_book_bps": hl, "gap_s": hl_gap if hl is not None else None, "hl_at": at, "hl_fee_side_bps": hl_fee,
           "matched": omni is not None and hl is not None and abs(hl_gap) <= 45}
    if lt is not None or "lighter" in kw:
        row.update({"lighter": kw.pop("lighter", (pair.get("lighter") or {}).get("symbol", symbol)), "lighter_book_bps": lt, "lighter_gap_s": lt_gap if lt is not None else None,
                    "lighter_fee_side_bps": lt_fee, "lighter_at": at, "lighter_status": "ok" if lt is not None else "insufficient_depth",
                    "lighter_matched": omni is not None and lt is not None and abs(lt_gap) <= 45})
    row.update(kw)
    return row


def write(store, folder, day, rows):
    os.makedirs(os.path.join(store, folder), exist_ok=True)
    with open(os.path.join(store, folder, day + ".jsonl"), "a") as fh:
        for r in rows:
            fh.write(json.dumps(r) + "\n")


def snaps(day, n):
    return ["%sT%02d%02dZ" % (day.replace("-", ""), i // 2, 30 * (i % 2)) for i in range(n)]


class Base(unittest.TestCase):
    floor = 1

    def setUp(self):
        for patch in (mock.patch.dict(os.environ, {"VM_COMPARE_PUBLISH": "on"}), mock.patch.object(C, "FLOOR", self.floor),
                      mock.patch.object(gate, "COMPARE_FLOOR", self.floor)):
            patch.start()
            self.addCleanup(patch.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = self.tmp.name
        self.latest = {"as_of": "2026-12-02T07:00:00Z", "rows": [
            {"ticker": "BTC-PERP", "name": "Bitcoin", "type": "perp", "vol24h": 500.0},
            {"ticker": "AAA-PERP", "name": "Aaa", "type": "perp", "vol24h": 900.0},
            {"ticker": "XAU-SWAP", "name": "Gold", "type": "swap", "group": "tradfi_swap", "vol24h": 100.0}]}
        saved = gate.STORE
        gate.STORE = self.store
        self.addCleanup(setattr, gate, "STORE", saved)

    def gate_problems(self, doc):
        rep = gate.Report()
        gate.check_execution_compare(rep, {"execution_compare": doc, "markets_latest": self.latest})
        return rep.rows[-1][3] if rep.rows[-1][2] == "fail" else []

    def daily_documents(self, ticker):
        docs = C.daily(CONFIG, self.store, {ticker}, self.latest["as_of"])
        return {"market/index": {"tickers": [ticker]}, "market_cost/index": {"tickers": sorted(docs)},
                **{"market_cost/" + t: doc for t, doc in docs.items()}}

    def daily_gate_problems(self, docs):
        rep = gate.Report()
        gate.check_market_cost(rep, docs)
        return rep.rows[-1][3] if rep.rows[-1][2] == "fail" else []

    def build(self):
        doc = C.build(CONFIG, self.store, self.latest)
        self.assertEqual(C.check(CONFIG, self.store, doc, self.latest), [])
        self.assertEqual(self.gate_problems(doc), [])
        return doc


class Verdict(Base):
    """B26, B27: Omni is cheapest where its unrounded median is below every counted venue's unrounded median lower bound,
    each sample's own cost less that sample's own rounding (with fees: plus two of its own fee reading)."""

    def test_b26_the_rounding_is_taken_sample_by_sample(self):
        # Omni 9.76 against Hyperliquid's books 9, 10, 10.5, 11, 12, the middle two read on a coarser book that may overstate
        # them by 5: the median rounding is 0, so the old bound (10.5 - 0) gave Omni the win; sample by sample the bound is
        # the median of 9, 10, 5.5, 6, 12 = 9, and Omni's 9.76 is not below it
        books, rounds = [9.0, 10.0, 10.5, 11.0, 12.0], [0.0, 0.0, 5.0, 5.0, 0.0]
        write(self.store, "compare", "2026-12-02", [
            dict(cost(s, "AAA-PERP", "1m", 9.76, hl=b), hl_round_bps=r, hl_agg="nsf4" if r else "finest")
            for s, b, r in zip(snaps("2026-12-02", 5), books, rounds)])
        doc = self.build()
        c = doc["range"]["7D"]["AAA-PERP"]["1m"]
        self.assertEqual((c["omni"], c["hl"], c["hl_round"]), (9.76, 10.5, 0.0))
        self.assertIs(c["cheapest"], False)
        # with two 4.5 bps fees each sample's bound is 9 more: 18, 19, 14.5, 15, 21, median 18
        self.assertIs(c["cheapest_fee"], True)
        bad = json.loads(json.dumps(doc))
        bad["range"]["7D"]["AAA-PERP"]["1m"]["cheapest"] = True
        self.assertTrue(any("cheapest" in p for p in self.gate_problems(bad)))
        self.assertTrue(C.check(CONFIG, self.store, bad, self.latest))

    def test_b27_the_verdict_is_decided_before_rounding(self):
        # XAU-SWAP at $1K without fees: Omni 0.2688 against Hyperliquid 0.2743; both print 0.27, Omni is cheaper
        write(self.store, "compare", "2026-12-02", [cost(s, "XAU-SWAP", "1k", 0.2688, hl=0.2743, hl_fee=0.9)
                                                    for s in snaps("2026-12-02", 3)])
        c = self.build()["range"]["7D"]["XAU-SWAP"]["1k"]
        self.assertEqual((c["omni"], c["hl"]), (0.27, 0.27))
        self.assertIs(c["cheapest"], True)
        self.assertIs(c["cheapest_fee"], True)

    def test_no_verdict_without_both_sides(self):
        write(self.store, "compare", "2026-12-02", [
            cost("20261202T0000Z", "AAA-PERP", "100k", None, hl=3.0),             # Omni does not quote
            cost("20261202T0000Z", "AAA-PERP", "1m", 3.0, hl=None, lt=None, lighter="AAA")])
        doc = self.build()
        self.assertEqual((doc["range"]["7D"]["AAA-PERP"]["100k"]["cheapest"], doc["range"]["7D"]["AAA-PERP"]["100k"]["cheapest_fee"]), (None, None))
        self.assertNotIn("AAA-PERP", [m for m in doc["range"]["7D"] if doc["range"]["7D"][m].get("1m", {}).get("cheapest") is not None])


class Fees(Base):
    """B11, B29: each fee reading on its own; the figure with fees is the median of the samples' own all-in costs."""
    floor = 8

    def test_b11_two_verified_rates_in_one_range_do_not_fail_the_build(self):
        # trade[XYZ] gold leaves growth mode: four samples at 0.9 bps a side, then four at 9; the old median of the readings
        # (4.95 a side) is no verified rate and stopped the build
        ss = snaps("2026-12-02", 8)
        write(self.store, "compare", "2026-12-02", [cost(s, "XAU-SWAP", "100k", 2.0, hl=1.0 + i / 10, hl_fee=0.9 if i < 4 else 9.0)
                                                    for i, s in enumerate(ss)])
        c = self.build()["range"]["7D"]["XAU-SWAP"]["100k"]
        self.assertEqual(c["hl"], 1.35)
        self.assertEqual(c["hl_fee"], 18.0)                       # the fee in force at the range's newest sample
        # each sample's own all-in cost: 2.8, 2.9, 3.0, 3.1, 19.4, 19.5, 19.6, 19.7: median 11.25
        self.assertEqual(c["hl_all"], 11.25)
        self.assertIs(c["cheapest_fee"], True)                    # Omni 2.0 against a lower bound of 11.25

    def test_b11_the_nine_pairs_file_takes_a_fee_change_too(self):
        ss = snaps("2026-12-02", 8)
        write(self.store, "exec", "2026-12-02", [cost(s, "XAU", "100k", 2.0, hl=1.0, hl_fee=0.9 if i < 4 else 9.0)
                                                 for i, s in enumerate(ss)])
        doc, _ = BE.build(CONFIG, self.store)
        self.assertEqual(doc["by"]["XAU"]["100k"]["hl_fee"], [18.0])
        path = os.path.join(self.store, "ev.json")
        BE.write(doc, path)
        errors, _, _ = BE.check(CONFIG, self.store, path)
        self.assertEqual(errors, [])

    def test_b29_a_lighter_reading_that_says_zero_no_longer_applies_withholds_the_fee(self):
        # one verified zero, then seven samples on which Lighter's own market list gave a taker fee other than zero (the
        # capture records no fee there): the zero is not published
        ss = snaps("2026-12-02", 8)
        write(self.store, "compare", "2026-12-02", [cost(s, "AAA-PERP", "100k", 2.0, lt=1.0, lt_fee=0.0 if i == 0 else None)
                                                    for i, s in enumerate(ss)])
        c = self.build()["range"]["7D"]["AAA-PERP"]["100k"]
        self.assertEqual((c["lighter"], c["lighter_n"]), (1.0, 8))
        self.assertEqual((c["lighter_fee"], c["lighter_all"]), (None, None))      # drawn as the book, "fee not included"

    def test_a_hyperliquid_sample_that_read_no_fee_takes_the_rate_in_force(self):
        # missing (the settings could not be read) is not "not verified": the reading nearest before it, else after it
        rows = [cost("20261202T0000Z", "XAU", "100k", 2.0, hl=3.0, hl_fee=None), cost("20261202T0030Z", "XAU", "100k", 2.0, hl=3.0, hl_fee=9.0),
                cost("20261202T0100Z", "XAU", "100k", 2.0, hl=3.0, hl_fee=None), cost("20261202T0130Z", "XAU", "100k", 2.0, hl=3.0, hl_fee=0.9)]
        rates = C.fee_rates(CONFIG, "XAU-SWAP")
        self.assertEqual(C.own_fees(rates, "hl", rows), [9.0, 9.0, 9.0, 0.9])
        self.assertIsNone(C.own_fees(rates, "hl", rows[:1]))                          # no reading at all
        self.assertIsNone(C.own_fees(rates, "hl", rows + [dict(rows[1], hl_fee_side_bps=5.0)]))   # a rate not verified

    def test_a_rate_matching_another_dex_does_not_verify_a_sample(self):
        t = "AAA-PERP"
        write(self.store, "compare", "2026-12-01", [
            dict(cost(s, t, "100k", 2.0, hl=3.0, hl_fee=0.9), hl="xyz:AAA")
            for s in snaps("2026-12-01", 8)])
        write(self.store, "compare", "2026-12-02", [
            dict(cost(s, t, size, 2.0, hl=5.0, hl_fee=0.9), hl="para:AAA")
            for size in ("100k", "1m") for s in snaps("2026-12-02", 8)])
        doc = self.build()
        cell = doc["range"]["7D"][t]["100k"]
        self.assertEqual((cell["hl_n"], cell["hl"], cell["hl_fee"], cell["hl_all"]), (16, 4.0, None, None))
        self.assertIn("not verified (AAA)", doc["venues"][0]["fee_note"])
        cell.update(hl_fee=1.8, hl_all=5.8)
        self.assertTrue(any("hl_fee" in p for p in self.gate_problems(doc)))

        docs = self.daily_documents(t)
        cols = docs["market_cost/" + t]["cost"]
        self.assertEqual(cols["100k"]["hl"], [4.8, None])
        self.assertEqual(cols["1m"]["hl_book"], [None, 5.0])
        self.assertEqual(self.daily_gate_problems(docs), [])
        cols["100k"]["hl"][1] = 6.8
        self.assertTrue(any("2026-12-02 hl" in p for p in self.daily_gate_problems(docs)))

    def test_two_verified_instruments_keep_their_own_fees_in_the_same_range(self):
        t = "AAA-PERP"
        for day, coin, book, fee in (("2026-12-01", "xyz:AAA", 3.0, 0.9), ("2026-12-02", "AAA", 10.0, 4.5)):
            write(self.store, "compare", day, [dict(cost(s, t, "100k", 2.0, hl=book, hl_fee=fee), hl=coin)
                                                for s in snaps(day, 8)])
        cell = self.build()["range"]["7D"][t]["100k"]
        self.assertEqual((cell["hl_n"], cell["hl"], cell["hl_fee"], cell["hl_all"]), (16, 6.5, 9.0, 11.9))
        docs = self.daily_documents(t)
        self.assertEqual(docs["market_cost/" + t]["cost"]["100k"]["hl"], [4.8, 19.0])
        self.assertEqual(self.daily_gate_problems(docs), [])

    def test_missing_fees_take_readings_only_from_the_same_instrument(self):
        t, day = "AAA-PERP", "2026-12-02"
        ss = snaps(day, 8)
        instruments = [("xyz:AAA", 0.9), ("xyz:kAAA", None), ("xyz:AAA", None), ("xyz:kAAA", 9.0),
                       ("xyz:kAAA", None), ("xyz:AAA", 9.0), ("xyz:AAA", None), ("xyz:AAA", None)]
        rows = [dict(cost(s, t, "100k", 2.0, hl=3.0, hl_fee=f), hl=coin)
                for s, (coin, f) in zip(ss, instruments)]
        write(self.store, "compare", day, rows)
        write(self.store, "compare", day, [dict(r, size="1m", hl_fee_side_bps=None) if r["hl"] == "xyz:kAAA" else dict(r, size="1m")
                                           for r in rows])
        block = self.build()["range"]["7D"][t]
        self.assertEqual((block["100k"]["hl_fee"], block["100k"]["hl_all"]), (18.0, 21.0))
        self.assertEqual((block["1m"]["hl_fee"], block["1m"]["hl_all"]), (None, None))
        rates = C.fee_rates(CONFIG, t)
        self.assertEqual(C.own_fees(rates, "hl", rows), [0.9, 9.0, 0.9, 9.0, 9.0, 9.0, 9.0, 9.0])
        self.assertIsNone(C.own_fees(rates, "hl", rows + [dict(rows[0], hl=None)]))
        self.assertEqual(self.daily_gate_problems(self.daily_documents(t)), [])

    def test_a_malformed_instrument_cannot_make_a_fee_verified(self):
        ticker = "AAA-PERP"
        rates = C.fee_rates(CONFIG, ticker)
        gate_rates = gate.compare_rates(CONFIG)
        for coin, fee in (("core:AAA", 4.5), ("xyz:", 0.9), ("xyz:AAA:other", 0.9), (" ", 4.5), ("xyz: AAA", 0.9)):
            with self.subTest(coin=coin):
                row = {"hl": coin, "hl_fee_side_bps": fee}
                self.assertIsNone(C.own_fees(rates, "hl", [row]))
                self.assertIsNone(gate.compare_fees(gate_rates, ticker, "hl", [row]))


class OneObservation(Base):
    """B28: one counted observation per venue and reading, each with the Omni quote it was paired with."""

    def test_b28_a_lighter_match_on_the_refresh_line_counts(self):
        write(self.store, "exec", "2026-12-02", [
            dict(cost("20261202T0700Z", "BTC", "100k", 1.0, hl=0.5, lt=None, lighter="BTC"), omni="BTC-PERP"),          # live
            dict(cost("20261202T0700Z", "BTC", "100k", 1.2, hl=0.6, hl_gap=60.0, lt=0.7), omni="BTC-PERP", src="refresh")])
        c = self.build()["range"]["7D"]["BTC-PERP"]["100k"]
        self.assertEqual((c["hl"], c["hl_n"]), (0.5, 1))
        self.assertEqual((c["lighter"], c["lighter_n"]), (0.7, 1))
        self.assertEqual((c["omni"], c["omni_n"]), (1.0, 1))                      # one Omni quote for the reading
        doc, _ = BE.build(CONFIG, self.store)
        b = doc["by"]["BTC"]["100k"]
        self.assertEqual((b["n"], b["hl_book"], b["lighter_n"], b["lighter_book"], b["lighter_omni"]), ([1], [0.5], [1], [0.7], [1.2]))

    def test_b28_a_compare_line_does_not_displace_a_venue_it_missed(self):
        write(self.store, "exec", "2026-12-02", [dict(cost("20261202T0700Z", "BTC", "100k", 1.0, hl=0.5), omni="BTC-PERP")])
        write(self.store, "compare", "2026-12-02", [cost("20261202T0700Z", "BTC-PERP", "100k", 1.5, hl=0.9, hl_gap=50.0, lt=0.8)])
        c = self.build()["range"]["7D"]["BTC-PERP"]["100k"]
        self.assertEqual((c["hl"], c["hl_n"], c["lighter"], c["lighter_n"]), (0.5, 1, 0.8, 1))
        self.assertEqual((c["omni"], c["omni_n"]), (1.5, 1))                      # the compare line's quote comes first


class Window(Base):
    """B30, B40, B39."""

    def test_b30_ranges_end_on_the_builds_day(self):
        # the feed stalled on 20 Nov; the build's day is 2 Dec: 7D holds nothing, 30D holds the old samples
        write(self.store, "compare", "2026-11-20", [cost(s, "AAA-PERP", "100k", 2.0, hl=3.0) for s in snaps("2026-11-20", 3)])
        doc = self.build()
        self.assertEqual((doc["range_end"], doc["readings"]["last"]), ("2026-12-02", "2026-11-20"))
        self.assertEqual(doc["as_of"][:10], "2026-11-20")                         # the newest reading's time, kept apart
        self.assertEqual((doc["range"]["7D"]["AAA-PERP"]["100k"]["hl_n"], doc["range"]["7D"]["AAA-PERP"]["100k"]["hl"]), (0, None))
        self.assertEqual(doc["range"]["30D"]["AAA-PERP"]["100k"]["hl_n"], 3)
        bad = json.loads(json.dumps(doc))
        bad["range_end"] = "2026-11-20"
        self.assertTrue(self.gate_problems(bad))

    def test_no_reading_no_range_end(self):
        doc = self.build()
        self.assertEqual((doc["range_end"], doc["markets"]), (None, []))

    def test_b40_the_captures_own_verdict_decides_the_window(self):
        # a true gap of 45.0004 s failed the capture's window and is stored as 45.000: it does not count
        write(self.store, "compare", "2026-12-02", [
            cost("20261202T0000Z", "AAA-PERP", "100k", 2.0, hl=3.0, hl_gap=45.0, matched=False, lt=4.0, lt_gap=-45.0, lighter_matched=False),
            cost("20261202T0030Z", "AAA-PERP", "100k", 2.5, hl=3.5, lt=4.5)])
        c = self.build()["range"]["7D"]["AAA-PERP"]["100k"]
        self.assertEqual((c["hl_n"], c["lighter_n"], c["omni_n"]), (1, 1, 1))

    def test_b39_a_quote_the_market_pages_call_unavailable_is_no_quote_here(self):
        # a placeholder bid: 8,476.01 bps is wider than the two-sided rule allows (bid at least half the ask, 6,666.67 bps)
        write(self.store, "compare", "2026-12-02", [cost("20261202T0000Z", "AAA-PERP", "100k", 8476.01, hl=3.0),
                                                    cost("20261202T0030Z", "AAA-PERP", "100k", 2.0, hl=3.0)])
        c = self.build()["range"]["7D"]["AAA-PERP"]["100k"]
        self.assertEqual((c["omni"], c["omni_n"], c["hl_n"]), (2.0, 1, 2))


class Daily(Base):
    """market_cost/: rules 1 to 3 within a day."""

    def test_a_days_figure_with_fees_is_the_median_of_its_samples_own_costs(self):
        ss = snaps("2026-12-02", 4)
        write(self.store, "compare", "2026-12-02", [cost(s, "XAU-SWAP", "100k", 2.0, hl=1.0 + i, hl_fee=0.9 if i < 2 else 9.0)
                                                    for i, s in enumerate(ss)])
        write(self.store, "exec", "2026-12-02", [dict(cost(ss[0], "XAU", "100k", 2.0, hl=None, lt=0.5), omni="XAU-SWAP")])
        docs = C.daily(CONFIG, self.store, {"XAU-SWAP"}, "x")
        c = docs["XAU-SWAP"]["cost"]["100k"]
        # 1.0+1.8, 2.0+1.8, 3.0+18, 4.0+18: median (3.8 + 21) / 2
        self.assertEqual(c["hl"], [12.4])
        self.assertEqual(c["lighter"], [0.5])                                     # the exec line's Lighter book counts too
        site = {"market/index": {"tickers": ["XAU-SWAP"]}, "market_cost/index": {"as_of": "x", "tickers": sorted(docs)}}
        site.update({"market_cost/" + t: d for t, d in docs.items()})
        rep = gate.Report()
        gate.check_market_cost(rep, site)
        self.assertEqual([r[2] for r in rep.rows if r[1].startswith("market_cost against")], ["pass"])


class ReadOnce(Base):
    """E10, E11."""

    def test_e10_the_pair_configuration_is_parsed_once_a_build(self):
        write(self.store, "compare", "2026-12-02", [cost(s, t, "100k", 2.0, hl=3.0) for s in snaps("2026-12-02", 2) for t in ("AAA-PERP", "XAU-SWAP")])
        real, opened = builtins.open, []
        with mock.patch("builtins.open", lambda p, *a, **k: (opened.append(p), real(p, *a, **k))[1]):
            C.build(CONFIG, self.store, self.latest)
            C.build(CONFIG, self.store, self.latest)
        self.assertLessEqual(opened.count(C.PAIRS), 1)

    def test_e11_the_gate_reads_the_store_once_for_both_checks(self):
        write(self.store, "compare", "2026-12-02", [cost(s, "AAA-PERP", "100k", 2.0, hl=3.0) for s in snaps("2026-12-02", 2)])
        cfg = CONFIG
        first = gate.compare_samples(cfg)
        with mock.patch.object(gate, "_jsonl", side_effect=AssertionError("read again")):
            self.assertIs(gate.compare_samples(cfg), first)
        write(self.store, "compare", "2026-12-02", [cost("20261202T0300Z", "AAA-PERP", "100k", 2.0, hl=3.0)])
        self.assertIsNot(gate.compare_samples(cfg), first)                       # a changed file is read again


if __name__ == "__main__":
    unittest.main()
