"""One file per UTC day (pipeline/build_days.py -> day/<date>.json): the builder on small invented site files, its own
check, the gate's ties (check_days) and its history rule for day files (compare_day), and the sample ci/live.py fetches.
No network."""
import argparse
import copy
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def _pipeline():
    """build_days, imported with pipeline/ first and tools/ (whose sources.py would shadow the package) left out."""
    own = lambda k: k in ("sources", "reports", "supplied", "market", "build_days") or k.startswith(("sources.", "reports.", "supplied.", "market."))
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [str(ROOT / "pipeline")] + [p for p in sys.path if Path(p or ".").resolve() != ROOT / "tools"]
    try:
        import build_days
        from sources import variational
        complete_from = variational.COMPLETE_FROM
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return build_days, complete_from


days, COMPLETE_FROM = _pipeline()
SPEC = importlib.util.spec_from_file_location("gate", ROOT / "qa" / "gate.py")
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)
SPEC_LIVE = importlib.util.spec_from_file_location("vm_live", ROOT / "ci" / "live.py")
live = importlib.util.module_from_spec(SPEC_LIVE)
SPEC_LIVE.loader.exec_module(live)

D1, D2, D3, D4, D5 = "2026-04-01", "2026-04-02", "2026-04-03", "2026-04-04", "2026-04-05"
FIRST_TF = D4          # the first TradFi listing in this invented history
N = None
CLS7 = ["crypto", "equity", "etf", "index", "commodity", "fx", "pre_ipo"]


def series(dates, total, group, cls, **extra):
    """volume_daily / oi_daily shape: group and cls given per date as dicts (None: no split that day)."""
    g = {k: [x[k] if x else None for x in group] for k in ["crypto_majors", "other_crypto", "tradfi_perp", "tradfi_swap"]}
    c = {k: [x.get(k, 0.0) if x else None for x in cls] for k in CLS7}
    return dict({"as_of": "2026-04-06T00:00:00Z", "dates": dates, "total": total, "group": g, "cls": c}, **extra)


def market(ticker, group, cls, dates, vol, oi, long_share=None, oi_long=None):
    m = {"ticker": ticker, "group": group, "cls": cls, "type": "swap" if ticker.endswith("-SWAP") else "perp",
         "dates": dates, "vol24h": vol, "oi": oi}
    if long_share is not None:
        m["long_share"] = long_share
    if oi_long is not None:
        m["oi_long"] = oi_long
    return m


def scopes():
    """markets_scope with one scope over the seven days to 5 Apr: a Crypto line from its seventh day, a Swaps line none."""
    dates = ["2026-03-30", "2026-03-31", D1, D2, D3, D4, D5]
    return {"scopes": {"all.all": {
        "dates": dates,
        "volume": {"bands": {"crypto_majors": [90.0] * 7, "other_crypto": [10.0] * 6 + [10.07], "swap": [None] * 3 + [10.0] * 4}},
        "oi": {"bands": {"crypto_majors": [45.0] * 7, "other_crypto": [5.0] * 7, "swap": [None] * 3 + [5.0] * 4}},
        "turnover": {"crypto": [None] * 6 + [2.0], "swap": [None] * 7},
    }}}


def site_files():
    dates = [D1, D2, D3, D4, D5]
    vgroups = [None, {"crypto_majors": 600.0, "other_crypto": 50.0, "tradfi_perp": 0.0, "tradfi_swap": 0.0},
               {"crypto_majors": 700.1, "other_crypto": 0.2, "tradfi_perp": 0.0, "tradfi_swap": 0.0},
               {"crypto_majors": 800.0, "other_crypto": 10.55, "tradfi_perp": 20.0, "tradfi_swap": 800.0},
               {"crypto_majors": 900.0, "other_crypto": 1.0, "tradfi_perp": 30.0, "tradfi_swap": 100.0}]
    vcls = [None, {"crypto": 650.0}, {"crypto": 700.3}, {"crypto": 810.55, "commodity": 20.0, "index": 800.0},
            {"crypto": 901.0, "commodity": 30.0, "index": 100.0}]
    vol = series(dates, [1000.0, 650.0, 700.3, 1630.55, 1031.0], vgroups, vcls,
                 split={"crypto": [1000.0, 650.0, 700.3, 810.55, 901.0], "tradfi": [0.0, 0.0, 0.0, 820.0, 130.0]},
                 sources=["omni", "defillama", "report_avg", "variational"], src=[2, 3, 3, 0, 0])
    ogroups = [None, {"crypto_majors": 300.0, "other_crypto": 20.0, "tradfi_perp": 0.0, "tradfi_swap": 0.0},
               {"crypto_majors": 310.0, "other_crypto": 5.0, "tradfi_perp": 0.0, "tradfi_swap": 0.0},
               {"crypto_majors": 320.0, "other_crypto": 5.0, "tradfi_perp": 10.0, "tradfi_swap": 40.0}, None]
    ocls = [None, {"crypto": 320.0}, {"crypto": 315.0}, {"crypto": 325.0, "commodity": 10.0, "index": 40.0}, None]
    oi = series(dates, [400.0, 320.0, 315.0, 375.0, None], ogroups, ocls,
                sources=["omni", "defillama", "report_half", "variational"], src=[2, 3, 3, 0, None])
    files = {
        "volume_daily": vol, "oi_daily": oi,
        "spreads_daily": {"as_of": vol["as_of"], "dates": [D3, D4, D5], "implied": [111.5, 222.0, 333.25], "share": [0.2] * 3},
        "accounts": {"as_of": vol["as_of"], "dates": dates, "traded_1d": [None, 7, 8, 9, 10], "active_1d": [11, 12, 13, 14, 15],
                     "first_funded": [1, 2, 3, 4, 5], "deposits": [100.5, 200.0, 300.0, 400.0, 500.0],
                     "withdrawals": [50.25, 60.0, 70.0, 80.0, 90.0]},
        "tvl": {"as_of": vol["as_of"], "dates": dates, "total": [1e4, 1.1e4, 1.2e4, 1.3e4, 1.4e4]},
        "treasury": {"as_of": vol["as_of"], "dates": [D2, D3, D4, D5], "balance": [10.0, 20.0, 30.0, 40.0],
                     "inflow": [10.0, 10.0, 10.0, 10.0], "outflow": [0.0] * 4},
        "financials": {"periods": [{"start": D1, "end": D4}]},       # its days are 2 to 4 Apr
        "events": [{"date": D4, "label": "Swaps launch"}],
        "markets_scope": scopes(),
        "markets_latest": {"rows": [{"ticker": "BTC-PERP", "listed": None}, {"ticker": "XAU-PERP", "listed": D4},
                                    {"ticker": "US100-SWAP", "listed": D4}, {"ticker": "KORU-PERP", "listed": D5}]},
        "market/BTC-PERP": market("BTC-PERP", "crypto_majors", "crypto", [D2, D3, D4, D5], [600.0, 700.1, 800.0, 900.0],
                                  [300.0, 310.0, 320.0, 330.0], [0.6, 0.61, 0.62, 0.63], [180.0, 189.1, 198.4, 207.9]),
        # last row on 2 Apr, before every listed market had a row each day: not a removal
        "market/OLD-PERP": market("OLD-PERP", "other_crypto", "crypto", [D2], [50.0], [20.0]),
        # last row on 4 Apr and absent from the latest reading: removed that day; no volume on 3 Apr
        "market/AAA-PERP": market("AAA-PERP", "other_crypto", "crypto", [D3, D4], [0.0, 10.55], [5.0, 5.0]),
        "market/XAU-PERP": market("XAU-PERP", "tradfi_perp", "commodity", [D4, D5], [20.0, 30.0], [10.0, 12.0]),
        "market/US100-SWAP": market("US100-SWAP", "tradfi_swap", "index", [D4, D5], [800.0, 100.0], [40.0, 45.0]),
        "market/KORU-PERP": market("KORU-PERP", "unclassified", "crypto", [D5], [1.0], [0.0]),
    }
    files["market/index"] = {"tickers": sorted(k[len("market/"):] for k in files if k.startswith("market/"))}
    return files


def write_site(folder, files):
    for name, doc in files.items():
        path = os.path.join(folder, name + ".json")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as fh:
            json.dump(doc, fh)


class Builder(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.out = self.tmp.name
        write_site(self.out, site_files())

    def tearDown(self):
        self.tmp.cleanup()

    def build(self):
        return days.build(self.out, first_tf=FIRST_TF, marks={})

    def test_the_constant_is_the_supplied_rows_own(self):
        self.assertEqual(gate.DAY_COMPLETE_FROM, COMPLETE_FROM)
        self.assertEqual(gate.DAY_PRICES_FROM, days.PRICES_FROM)

    def test_open_and_close_from_the_boundary_readings_and_none_before_our_own(self):
        # (prices from 3 Apr in this invented history) a day's open is the mark at the reading that opens it, the
        # boundary of the day before; its close at its own boundary, which opens the next day
        marks = {D2: {"BTC-PERP": 100.0}, D3: {"BTC-PERP": 101.5, "AAA-PERP": 2.0}, D4: {"BTC-PERP": 99.25, "XAU-PERP": 2410.5}}
        with mock.patch.object(days, "PRICES_FROM", D3):
            index, ds = days.build(self.out, first_tf=FIRST_TF, marks=marks)
            self.assertEqual(days.invariants(index, ds, days.load(self.out)[0]), [])
        self.assertEqual(len(ds[D2]["markets"][0]), 7)                       # before: no price
        btc = {d: next(m for m in ds[d]["markets"] if m[0] == "BTC-PERP") for d in (D3, D4, D5)}
        self.assertEqual([btc[D3][7:], btc[D4][7:], btc[D5][7:]], [[100.0, 101.5], [101.5, 99.25], [99.25, None]])
        # a market listed in the day has no open; one with no reading at the close has none either
        xau = next(m for m in ds[D4]["markets"] if m[0] == "XAU-PERP")
        self.assertEqual(xau[7:], [None, 2410.5])
        aaa = next(m for m in ds[D4]["markets"] if m[0] == "AAA-PERP")
        self.assertEqual(aaa[7:], [2.0, None])
        # the invariants: a close that is not the next day's open, a price before our own readings
        bad = copy.deepcopy(ds)
        next(m for m in bad[D4]["markets"] if m[0] == "BTC-PERP")[7] = 101.4
        with mock.patch.object(days, "PRICES_FROM", D3):
            self.assertTrue(any("close is not" in x for x in days.invariants(index, bad, days.load(self.out)[0])))
        early = copy.deepcopy(ds)
        early[D2]["markets"][0] += [1.0, 2.0]
        with mock.patch.object(days, "PRICES_FROM", D3):
            self.assertTrue(any("a price before" in x or "markets not one row" in x for x in days.invariants(index, early, days.load(self.out)[0])))

    def test_a_priced_month_carries_its_first_open_and_last_close(self):
        # a month from PRICES_FROM: each market's open on its first day and close on its last
        april = ["2026-04-%02d" % i for i in range(1, 31)]
        ds = {d: {"date": d, "markets": [["BTC-PERP", "crypto", "crypto", 10, 5, 0.5, 3, 100.0 + i, 101.0 + i]]} for i, d in enumerate(april)}
        with mock.patch.object(days, "PRICES_FROM", "2026-04-01"):
            m = days.month_sums({"last": "2026-04-30"}, ds)["2026-04"]
        self.assertEqual(m["markets"], [["BTC-PERP", "crypto", "crypto", 300, 100.0, 130.0]])
        # before it, volume only
        plain = {d: dict(doc, markets=[r[:7] for r in doc["markets"]]) for d, doc in ds.items()}
        self.assertEqual(days.month_sums({"last": "2026-04-30"}, plain)["2026-04"]["markets"], [["BTC-PERP", "crypto", "crypto", 300]])

    def test_a_mark_price_keeps_eight_significant_digits(self):
        self.assertEqual(days.price("163.7285884743461"), 163.72859)
        self.assertEqual(days.price("0.0000123456789012"), 1.2345679e-05)
        self.assertEqual(days.price("89192.123456"), 89192.123)
        self.assertIsNone(days.price(None))

    def test_the_boundary_marks_come_from_the_readings_the_sealed_days_name(self):
        import gzip
        store = os.path.join(self.tmp.name, "store")
        snaps = os.path.join(store, "snapshots")
        os.makedirs(os.path.join(store, "days")); os.makedirs(snaps)
        for d, src, off, approx in (("2026-11-29", "snapshots/20261130T0000Z.json.gz", 0.0, False),
                                    ("2026-11-30", "snapshots/20261201T0020Z.json.gz", 20.0, True)):
            with open(os.path.join(store, "days", d + ".json"), "w") as fh:
                json.dump({"date": d, "boundary_src": src, "offset_minutes": off, "approx": approx}, fh)
            with gzip.open(os.path.join(store, src), "wt") as fh:
                json.dump({"listings": [{"ticker": "BTC-PERP", "mark_price": "89192.12345678"}]}, fh)
        with mock.patch.object(days, "SNAPSHOT_DIRS", [snaps]):
            # the second day's boundary is twenty minutes from midnight, beyond the tolerance: no close from it
            self.assertEqual(days.boundary_marks(store), {"2026-11-29": {"BTC-PERP": 89192.123}})

    def test_a_day_with_markets_in_full(self):
        index, ds = self.build()
        self.assertEqual(list(ds), [D1, D2, D3, D4, D5])
        self.assertEqual(ds[D4], {
            "date": D4,
            "volume": {"total": 1630.55, "segments": {"crypto": 810.55, "tradfi_perp": 20.0, "swap": 800.0},
                       "classes": {"crypto": 810.55, "equity": 0.0, "etf": 0.0, "index": 800.0, "commodity": 20.0, "fx": 0.0, "pre_ipo": 0.0},
                       # the markets' whole-dollar volume per segment: what a market's share is of in the panel
                       "market_total": {"crypto": 811.0, "tradfi_perp": 20.0, "swap": 800.0}},
            "oi": {"total": 375.0, "segments": {"crypto": 325.0, "tradfi_perp": 10.0, "swap": 40.0},
                   "classes": {"crypto": 325.0, "equity": 0.0, "etf": 0.0, "index": 40.0, "commodity": 10.0, "fx": 0.0, "pre_ipo": 0.0}},
            # every market with a row that day, largest volume first (a tie at $800 to the smaller ticker), whole dollars,
            # its long share where its file has one
            "markets": [["BTC-PERP", "crypto", "crypto", 800, 320, 0.62, 198], ["US100-SWAP", "swap", "index", 800, 40, None, None],
                        ["XAU-PERP", "tradfi_perp", "commodity", 20, 10, None, None], ["AAA-PERP", "crypto", "crypto", 11, 5, None, None]],
            "revenue": {"implied": 222.0},
            "accounts": {"traded": 9, "active": 14, "first_funded": 4},
            "flows": {"deposits": 400.0, "withdrawals": 80.0},
            "tvl": 1.3e4,
            "treasury": {"balance": 30.0, "inflow": 10.0},
            "listed": ["US100-SWAP", "XAU-PERP"],
            "removed": ["AAA-PERP"],
            "events": ["Swaps launch"],
            "period": D4,
        })
        self.assertEqual(index, {"as_of": "2026-04-06T00:00:00Z", "first": D1, "last": D5, "markets_from": D2})

    def test_before_the_first_tradfi_listing_crypto_is_the_total_and_classes_stay_out(self):
        d1 = self.build()[1][D1]
        self.assertEqual(d1, {"date": D1,
                              "volume": {"total": 1000.0, "segments": {"crypto": 1000.0, "tradfi_perp": 0.0, "swap": 0.0}},
                              "oi": {"total": 400.0, "segments": {"crypto": 400.0, "tradfi_perp": 0.0, "swap": 0.0}},
                              "accounts": {"active": 11, "first_funded": 1}, "flows": {"deposits": 100.5, "withdrawals": 50.25},
                              "tvl": 1e4})

    def test_an_absent_key_means_no_data(self):
        ds = self.build()[1]
        self.assertNotIn("oi", ds[D5])                         # no open interest that day
        self.assertNotIn("period", ds[D5])                     # after the last report period
        self.assertNotIn("events", ds[D5])
        self.assertNotIn("traded", ds[D1]["accounts"])
        self.assertEqual(ds[D5]["markets"][-1], ["KORU-PERP", "crypto", "crypto", 1, 0, None, None])    # unclassified counts as crypto
        # a market without volume that day is still one of the day's markets
        self.assertEqual([m[0] for m in ds[D3]["markets"]], ["BTC-PERP", "AAA-PERP"])
        self.assertEqual(ds[D3]["markets"][1][3:5], [0, 5])
        self.assertNotIn("markets", ds[D1])

    def test_every_market_of_the_day_and_what_their_shares_are_of(self):
        ds = self.build()[1]
        self.assertEqual(ds[D5]["volume"]["market_total"], {"crypto": 901.0, "tradfi_perp": 30.0, "swap": 100.0})
        self.assertEqual(len(ds[D5]["markets"]), 4)
        self.assertNotIn("market_total", ds[D1]["volume"])      # no market rows that day
        for d, doc in ds.items():
            self.assertFalse({"turnover", "n"} & set(doc) | {"markets", "n"} & set(doc.get("volume", {})) | {"markets"} & set(doc.get("oi", {})), d)

    def test_listings_and_removals_only_where_every_market_has_a_row(self):
        ds = self.build()[1]
        self.assertNotIn("removed", ds[D2])                    # before COMPLETE_FROM a last row dates nothing
        self.assertNotIn("listed", ds[D2])
        self.assertEqual((ds[D3]["listed"], ds[D3]["removed"]), ([], []))
        self.assertEqual((ds[D5]["listed"], ds[D5]["removed"]), (["KORU-PERP"], []))
        self.assertEqual(ds[D2]["period"], D4)                 # a period's days run from start + 1 to end
        self.assertNotIn("period", ds[D1])


    def test_write_keeps_unchanged_files_and_removes_stale_ones(self):
        index, ds = self.build()
        self.assertEqual(days.write(self.out, index, ds)[:3], (5, 0, 0))
        with open(os.path.join(self.out, "day", "2026-03-01.json"), "w") as fh:
            fh.write("{}")
        self.assertEqual(days.write(self.out, index, ds)[:3], (0, 5, 1))
        self.assertFalse(os.path.exists(os.path.join(self.out, "day", "2026-03-01.json")))
        self.assertEqual(days.check(self.out, first_tf=FIRST_TF), 0)

    def test_the_check_fails_on_an_edited_missing_or_stale_file(self):
        index, ds = self.build()
        days.write(self.out, index, ds)
        path = os.path.join(self.out, "day", D4 + ".json")
        edited = copy.deepcopy(ds[D4])
        edited["volume"]["total"] = 1630.56
        with open(path, "w") as fh:
            json.dump(edited, fh)
        self.assertEqual(days.check(self.out, first_tf=FIRST_TF), 1)
        os.remove(path)
        self.assertEqual(days.check(self.out, first_tf=FIRST_TF), 1)
        days.write(self.out, index, ds)
        with open(os.path.join(self.out, "day", "2026-03-01.json"), "w") as fh:
            fh.write("{}")
        self.assertEqual(days.check(self.out, first_tf=FIRST_TF), 1)

    def test_the_check_holds_removals_to_flow_and_segments_to_the_split(self):
        index, ds = self.build()
        docs = days.load(self.out)[0]
        docs["flow"] = {"monthly": {"months": ["2026-04"], "removed": [1]}}
        self.assertEqual(days.invariants(index, ds, docs), [])
        docs["flow"]["monthly"]["removed"] = [2]
        self.assertEqual(days.invariants(index, ds, docs), ["day files remove 1 markets in 2026-04, flow.json 2"])
        docs["flow"]["monthly"]["removed"] = [1]
        docs["volume_daily"]["split"]["crypto"][3] = 810.56
        self.assertEqual(days.invariants(index, ds, docs), ["day/%s: volume segments do not match volume_daily.split" % D4])


class Gate(unittest.TestCase):
    def test_observed_close_requires_the_complete_same_market_set_and_no_extra_fields(self):
        day = {'boundary':'2026-12-14T00:00:00Z', 'date':'2026-12-13', 'approx':False, 'offset_minutes':0,
               'platform':{'vol_method':'cumulative_diff','volume_utc_day':'94','volume_24h_close':'91.23','markets':3}, 'listings':{
                   'ONE':{'vol24h':'81.003'}, 'TWO':{'vol24h':'10.227'}, 'THREE':{'vol24h':'0'}}}
        markets = [['ONE','crypto'],['TWO','tradfi_perp'],['THREE','swap']]
        row = {'crypto':81,'tradfi_perp':10.23,'swap':0}
        self.assertTrue(gate.close_volume_matches(day, markets, row, 94))
        self.assertFalse(gate.close_volume_matches(dict(day,offset_minutes=2), markets, row, 94))
        inside = dict(day, platform=dict(day['platform'],volume_utc_day='91.70'))
        self.assertFalse(gate.close_volume_matches(inside, markets, row, 91.70))
        mismatch = dict(day, platform=dict(day['platform'],volume_24h_close='100.002',volume_utc_day='120'),
                        listings={t: {'vol24h':'33.334'} for t in day['listings']})
        self.assertFalse(gate.close_volume_matches(mismatch, markets, dict.fromkeys(row,33.33), 120))
        for wrong in [dict(row, other=1), dict(row, swap=False), dict(row, crypto=80.99), dict(row, swap=-1)]:
            self.assertFalse(gate.close_volume_matches(day, markets, wrong, 94))
        self.assertFalse(gate.close_volume_matches(day, markets[:-1], row, 94))
        self.assertFalse(gate.close_volume_matches(day, markets, row, 91))
        self.assertFalse(gate.close_volume_matches(dict(day,boundary='2026-12-14T00:30:00Z'), markets, row, 94))
        day['platform']['volume_24h_close'] = '91.25'
        self.assertFalse(gate.close_volume_matches(day, markets, row, 94))

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        write_site(self.tmp.name, site_files())
        index, ds = days.build(self.tmp.name, first_tf=FIRST_TF)
        self.docs = dict(site_files(), **{"day/" + d: doc for d, doc in ds.items()}, **{"day/index": index})
        self.patch = mock.patch.object(gate, "first_tradfi", return_value=FIRST_TF)
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        self.tmp.cleanup()

    def rows(self, docs=None):
        rep = gate.Report()
        gate.check_days(rep, docs or self.docs)
        return {name: (st, det) for _, name, st, det in rep.rows}

    def failing(self, docs):
        return {name: det for name, (st, det) in self.rows(docs).items() if st == "fail"}

    def test_every_day_file_ties(self):
        rows = self.rows()
        self.assertEqual(len(rows), 6)
        self.assertEqual([st for st, _ in rows.values()], ["pass"] * 6)

    def test_open_and_close_tie_to_the_readings_and_chain(self):
        marks = {D2: {"BTC-PERP": 100.0}, D3: {"BTC-PERP": 101.5}, D4: {"BTC-PERP": 99.25}, D5: {"BTC-PERP": 98.0}}
        name = "day/<date>: each market's open and close are Omni's mark price at the day's boundary readings, from %s" % D3
        with mock.patch.object(days, "PRICES_FROM", D3):
            index, ds = days.build(self.tmp.name, first_tf=FIRST_TF, marks=marks)
        docs = dict(self.docs, **{"day/" + d: doc for d, doc in ds.items()})
        with mock.patch.object(gate, "DAY_PRICES_FROM", D3), mock.patch.object(gate, "day_reading_marks", side_effect=lambda d: marks.get(d)):
            self.assertNotIn(name, self.failing(docs))
            off = copy.deepcopy(docs)
            next(m for m in off["day/" + D4]["markets"] if m[0] == "BTC-PERP")[8] = 99.26     # not the reading, nor D5's open
            det = self.failing(off).get(name, [])
            self.assertTrue(any("readings give" in x for x in det) and any("close is not" in x for x in det))
            early = copy.deepcopy(docs)
            early["day/" + D2]["markets"][0] += [1.0, 2.0]
            self.assertIn(name, self.failing(early))

    def test_a_month_file_ties_to_its_days(self):
        # a whole month of days with markets (the fixture's April, filled out), its file their sums
        docs = copy.deepcopy(self.docs)
        tpl = docs["day/" + D5]
        april = ["2026-04-%02d" % i for i in range(1, 31)]
        for d in april:
            docs["day/" + d] = dict(copy.deepcopy(tpl), date=d)
        docs["day/index"] = dict(docs["day/index"], last="2026-04-30")
        index = docs["day/index"]
        month = days.month_sums(index, {d: docs["day/" + d] for d in april})
        self.assertEqual(list(month), ["2026-04"])
        self.assertEqual(month["2026-04"]["markets"][0][:3], tpl["markets"][0][:3])
        self.assertEqual(month["2026-04"]["markets"][0][3], tpl["markets"][0][3] * 30)
        name = "month/<YYYY-MM>: each market's volume is the sum of its days' in the day files, for every whole month, its price its first day's open and last day's close"
        self.assertNotIn(name, self.failing(dict(docs, **{"month/2026-04": month["2026-04"]})))
        off = copy.deepcopy(month["2026-04"])
        off["markets"][0][3] += 1
        self.assertIn(name, self.failing(dict(docs, **{"month/2026-04": off})))
        self.assertIn(name, self.failing(docs))                                   # missing
        self.assertIn(name, self.failing(dict(self.docs, **{"month/2026-03": off})))   # not a whole month of days

    def test_a_figure_off_by_a_cent_fails(self):
        docs = copy.deepcopy(self.docs)
        docs["day/" + D3]["revenue"]["implied"] = 111.51
        bad = self.failing(docs)
        self.assertEqual(len(bad), 1)
        self.assertIn("day/%s: revenue differ" % D3, list(bad.values())[0][0])

    def test_a_missing_day_file_or_a_wrong_index_fails(self):
        docs = copy.deepcopy(self.docs)
        del docs["day/" + D5]
        docs["day/index"]["markets_from"] = D3
        det = self.failing(docs)["day/<date>: one file per date of volume_daily, its index, the latest complete day"]
        self.assertTrue(any("1 dates of volume_daily have no day file" in x for x in det))
        self.assertTrue(any("latest complete day %s has no day file" % D5 in x for x in det))
        self.assertTrue(any("day/index.json is" in x for x in det))

    def test_segments_that_do_not_sum_and_markets_that_are_not_the_files_fail(self):
        docs = copy.deepcopy(self.docs)
        docs["day/" + D4]["oi"]["segments"]["swap"] = 41.0
        docs["day/" + D5]["markets"][0][4] = 331
        bad = self.failing(docs)
        self.assertIn("day/<date>: segments and classes sum to the day's total", bad)
        self.assertTrue(any(k.startswith("day/<date>: every market") for k in bad))

    def test_market_totals_and_long_shares_tie(self):
        for edit, where in ((lambda d: d["day/" + D4]["volume"]["market_total"].update(crypto=812.0), "market_total"),
                            (lambda d: d["day/" + D4]["markets"][0].__setitem__(5, 0.621), "every market"),
                            (lambda d: d["day/" + D4]["markets"][0].__setitem__(6, 199), "every market")):
            docs = copy.deepcopy(self.docs)
            edit(docs)
            det = [x for v in self.failing(docs).values() for x in v] + list(self.failing(docs))
            self.assertTrue(any(where in x for x in det), where)

    def test_markets_must_be_where_the_market_files_have_rows(self):
        docs = copy.deepcopy(self.docs)
        del docs["day/" + D2]["markets"]
        det = [x for v in self.failing(docs).values() for x in v]
        self.assertTrue(any("day/%s: markets present False" % D2 in x for x in det))

    def test_the_sample_is_the_latest_day_and_others_spread_over_the_history(self):
        ds = ["2026-01-%02d" % k for k in range(1, 32)] + ["2026-02-%02d" % k for k in range(1, 29)]
        s = gate.day_sample(ds)
        self.assertEqual(len(s), gate.DAY_SAMPLE + 1)
        self.assertEqual((s[0], s[-1]), (ds[0], ds[-1]))
        self.assertEqual(gate.day_sample(ds[:5]), ds[:5])


class History(unittest.TestCase):
    NOW = gate.parse_time("2026-04-07T00:00:00Z")

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        write_site(self.tmp.name, site_files())
        index, self.ds = days.build(self.tmp.name, first_tf=FIRST_TF)
        self.src = site_files()

    def tearDown(self):
        self.tmp.cleanup()

    def compare(self, day, new, accept=(), new_src=None):
        prev_docs = {"volume_daily": self.src["volume_daily"], "oi_daily": self.src["oi_daily"]}
        docs = {"volume_daily": new_src or self.src["volume_daily"], "oi_daily": self.src["oi_daily"]}
        return gate.compare_day("day/" + day, self.ds[day], new, prev_docs, docs, list(accept), self.NOW)

    def test_an_unchanged_day_passes(self):
        self.assertEqual(self.compare(D2, copy.deepcopy(self.ds[D2])), ([], [], []))

    def test_a_settled_day_is_held_and_a_provisional_one_may_move(self):
        new = copy.deepcopy(self.ds[D2])
        new["volume"]["total"] = 660.0
        b, r, a = self.compare(D2, new)
        self.assertEqual(b, ["day/%s volume.total: 650.0 -> 660.0 (+1.54%%)" % D2])
        new = copy.deepcopy(self.ds[D4])            # one of volume_daily's three newest dates
        new["volume"]["total"] = 1700.0
        self.assertEqual(self.compare(D4, new), ([], [], []))

    def test_a_change_of_the_days_source_is_a_restatement(self):
        new = copy.deepcopy(self.ds[D2])
        new["volume"]["total"] = 700.0
        src = copy.deepcopy(self.src["volume_daily"])
        src["src"][1] = 0
        b, r, a = self.compare(D2, new, new_src=src)
        self.assertEqual((b, len(r)), ([], 1))
        self.assertIn("source variational -> omni", r[0])

    def test_a_waiver_for_the_source_file_covers_the_day_file(self):
        new = copy.deepcopy(self.ds[D2])
        new["volume"]["total"] = 700.0
        accept = [{"file": "volume_daily", "series": "total", "from": D1, "to": D3, "reason": "x", "expires": "2026-12-31"}]
        b, r, a = self.compare(D2, new, accept)
        self.assertEqual((b, len(a)), ([], 1))

    def test_a_market_value_is_held_and_a_figure_may_not_vanish(self):
        new = copy.deepcopy(self.ds[D2])
        new["markets"][0][3] = 602
        del new["oi"]["segments"]
        b, r, a = self.compare(D2, new)
        self.assertEqual(sorted(b), sorted(["day/%s volume.markets BTC-PERP: 600 -> 602" % D2] +
                                           ["day/%s oi.segments.%s: %s became null" % (D2, k, v) for k, v in self.ds[D2]["oi"]["segments"].items()]))

    def test_a_deployed_day_file_that_is_no_longer_built_blocks_and_a_new_folder_is_not_compared(self):
        with tempfile.TemporaryDirectory() as prev:
            write_site(prev, {"_status": {"state": "ok"}, "day/" + D2: self.ds[D2]})
            rep = gate.Report()
            gate.check_history(rep, {}, prev, [], self.NOW)
            row = [r for r in rep.rows if r[1] == "deployed history unchanged beyond tolerance"][0]
            self.assertEqual((row[2], row[3][0]), ("fail", "day/%s.json was deployed and is no longer built" % D2))
        # day files this build adds are not compared (something else is, or the check fails: tests/test_previous_deploy.py)
        vol = {"dates": [D1], "total": [1.0]}
        with tempfile.TemporaryDirectory() as prev:
            write_site(prev, {"_status": {"state": "ok"}, "volume_daily": vol})
            rep = gate.Report()
            gate.check_history(rep, {"day/" + D2: self.ds[D2], "day/index": {}, "volume_daily": vol}, prev, [], self.NOW)
            self.assertEqual([r[2] for r in rep.rows], ["pass"])


class LiveSample(unittest.TestCase):
    def test_the_newest_days_and_a_rotating_sample(self):
        names = live.day_names({"first": "2026-01-01", "last": "2026-03-31"}, "2026-04-01")
        self.assertEqual(len(names), live.DAY_LAST + live.DAY_SAMPLE)
        self.assertEqual(names[-3:], ["day/2026-03-29", "day/2026-03-30", "day/2026-03-31"])
        self.assertNotEqual(names, live.day_names({"first": "2026-01-01", "last": "2026-03-31"}, "2026-04-02"))
        self.assertEqual(live.day_names({}, "2026-04-01"), [])

    def fetch(self, answers):
        def get(path, tries=3):
            return answers.get(path, (200, b'{"tickers": []}' if path == "market/index" else b"{}"))
        with tempfile.TemporaryDirectory() as out, \
                mock.patch.object(live, "read_meta", return_value=("ok", {"built_at": "2026-04-06T00:00:00Z"}, "")), \
                mock.patch.object(live, "get", side_effect=get):
            live.fetch(argparse.Namespace(out=out))
            with open(os.path.join(out, "_status.json")) as fh:
                return json.load(fh), sorted(os.listdir(os.path.join(out, "day")))

    def test_a_site_without_its_day_index_is_an_error(self):
        # every deployment has had day files since before 23 Nov 2026: a 404 is no longer "deployed before them"
        status, files = self.fetch({"day/index": (404, b"")})
        self.assertEqual((status["state"], files), ("error", []))
        self.assertIn("day/index: HTTP 404", status["errors"])

    def test_a_site_with_day_files_gives_its_index_and_a_sample(self):
        index = json.dumps({"first": D1, "last": D5}).encode()
        status, files = self.fetch({"day/index": (200, index)})
        self.assertEqual(files, ["%s.json" % d for d in (D1, D2, D3, D4, D5)] + ["index.json"])
        self.assertEqual(status["state"], "ok")


if __name__ == "__main__":
    unittest.main()
