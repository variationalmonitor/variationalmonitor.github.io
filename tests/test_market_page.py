"""A market's own page, one level deeper: what places it (pipeline/market/facts.py -> `facts` in market/<TICKER>.json)
and its round-trip cost per UTC day against the other venues (pipeline/compare.py daily -> market_cost/), with the
gate's ties for both. Invented markets and samples only.

    /usr/bin/python3 -m unittest tests.test_market_page
"""
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "pipeline"))
import compare as C  # noqa: E402
from market import facts as F  # noqa: E402

SPEC = importlib.util.spec_from_file_location("gate_mp", os.path.join(ROOT, "qa", "gate.py"))
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)

with open(os.path.join(ROOT, "pipeline", "config", "venues.json")) as fh:
    CONFIG = json.load(fh)
PAIRS = [{"key": "XAU", "label": "Gold", "perp": "XAU-PERP", "swap": "XAU-SWAP"}, {"key": "CL", "label": "WTI", "perp": "CL-PERP", "swap": "USOIL-SWAP"}]


def market(ticker, dates=("2026-12-01", "2026-12-02"), ts=()):
    return {"ticker": ticker, "dates": list(dates), "intraday": {"ts": list(ts)}}


class Facts(unittest.TestCase):
    def setUp(self):
        # in the table's order, as outputs.latest_json writes it: by the API's own volume, which the written cents do not
        # carry (ZZZ-PERP traded $0.004, AAA-PERP and YYY-PERP nothing, all three print $0.00), an exact tie by ticker
        self.rows = [{"ticker": "BTC-PERP", "vol24h": 300.0}, {"ticker": "XAU-SWAP", "vol24h": 100.0},
                     {"ticker": "ZZZ-PERP", "vol24h": 0.0}, {"ticker": "AAA-PERP", "vol24h": 0.0}, {"ticker": "YYY-PERP", "vol24h": 0.0}]
        self.files = {r["ticker"]: market(r["ticker"]) for r in self.rows}
        self.files["XAU-PERP"] = market("XAU-PERP", dates=("2026-11-10", "2026-11-16"))      # removed on 16 Nov
        self.files["NEW-PERP"] = market("NEW-PERP", dates=(), ts=("2026-11-20T09:30Z", "2026-11-20T10:00Z"))

    def test_rank_share_neighbours_and_a_tie_at_the_cent_in_the_table_s_order(self):
        fx = F.facts(self.files, self.rows, PAIRS)
        self.assertEqual(fx["BTC-PERP"], {"rank": 1, "of": 5, "share": 0.75, "prev": None, "next": "XAU-SWAP", "removed": None, "twin": None})
        self.assertEqual(fx["XAU-SWAP"]["rank"], 2)
        self.assertEqual(fx["XAU-SWAP"]["share"], 0.25)
        self.assertEqual(fx["ZZZ-PERP"]["share"], 0.0)                  # under a cent of 400 dollars rounds to six decimals
        # the three print the same cent: the table's order (the API's volume), not the ticker (which would put AAA first)
        self.assertEqual([fx[t]["rank"] for t in ("ZZZ-PERP", "AAA-PERP", "YYY-PERP")], [3, 4, 5])
        self.assertEqual((fx["ZZZ-PERP"]["prev"], fx["ZZZ-PERP"]["next"]), ("XAU-SWAP", "AAA-PERP"))
        self.assertEqual((fx["YYY-PERP"]["prev"], fx["YYY-PERP"]["next"]), ("AAA-PERP", None))

    def test_a_small_market_keeps_a_share_above_zero(self):
        rows = [{"ticker": "BIG-PERP", "vol24h": 3e9}, {"ticker": "SMALL-PERP", "vol24h": 132000.0}]
        fx = F.facts({r["ticker"]: market(r["ticker"]) for r in rows}, rows, [])
        self.assertEqual(fx["SMALL-PERP"]["share"], 4.4e-05)

    def test_removed_markets_and_the_same_underlying(self):
        fx = F.facts(self.files, self.rows, PAIRS)
        self.assertEqual(fx["XAU-PERP"], {"rank": None, "of": None, "share": None, "prev": None, "next": None, "removed": "2026-11-16", "twin": "XAU-SWAP"})
        self.assertEqual(fx["XAU-SWAP"]["twin"], "XAU-PERP")
        self.assertEqual(fx["NEW-PERP"]["removed"], "2026-11-20")       # no daily row: the day of its last half-hourly point
        self.assertIsNone(fx["BTC-PERP"]["twin"])
        del self.files["XAU-PERP"]
        self.assertIsNone(F.facts(self.files, self.rows, PAIRS)["XAU-SWAP"]["twin"])    # a twin without a page is not linked

    def gate_problems(self, files, rows, pairs):
        docs = {"markets_latest": {"rows": rows}, "swap_pairs": {"pairs": pairs}, "market/index": {"tickers": sorted(files)}}
        for t, f in files.items():
            m = {k: [0.0] * len(f["dates"]) for k in gate.MARKET_KEYS}
            m.update(f, listed=None, type="perp", group="other_crypto", cls="crypto")
            docs["market/" + t] = m
        rep = gate.Report()
        gate.check_ties(rep, docs)
        row = [r for r in rep.rows if r[1].startswith("market/<TICKER> facts")]
        self.assertEqual(len(row), 1)
        return row[0][3] if row[0][2] == "fail" else []

    def test_gate_ties_the_facts_to_the_latest_table(self):
        placed = F.facts(self.files, self.rows, PAIRS)
        files = {t: dict(f, facts=placed[t]) for t, f in self.files.items()}
        self.assertEqual(self.gate_problems(files, self.rows, PAIRS), [])
        files["BTC-PERP"] = dict(files["BTC-PERP"], facts=dict(placed["BTC-PERP"], rank=2))
        self.assertEqual(len(self.gate_problems(files, self.rows, PAIRS)), 1)
        files["BTC-PERP"]["facts"] = placed["BTC-PERP"]
        files["XAU-SWAP"] = dict(files["XAU-SWAP"], facts=dict(placed["XAU-SWAP"], twin=None))
        self.assertEqual(len(self.gate_problems(files, self.rows, PAIRS)), 1)


def sample(snap, key, size, omni, hb=None, hl_gap=5.0, lt=None, lt_gap=5.0, hl_fee=4.5, lt_fee=0.0, **kw):
    symbol = key.rsplit("-", 1)[0]
    row = {"snap": snap, "key": key, "size": size, "omni_bps": omni, "omni_at": "2026-12-02T06:59:30.000Z",
           "hl": symbol, "hl_book_bps": hb, "gap_s": hl_gap if hb is not None else None, "hl_at": "2026-12-02T06:59:40.000Z",
           "hl_fee_side_bps": hl_fee, "matched": omni is not None and hb is not None and abs(hl_gap) <= 45}
    if lt is not None:
        row.update({"lighter": symbol, "lighter_book_bps": lt, "lighter_gap_s": lt_gap, "lighter_fee_side_bps": lt_fee,
                    "lighter_at": "2026-12-02T06:59:41.000Z"})
    row.update(kw)
    return row


def write(store, folder, day, rows):
    os.makedirs(os.path.join(store, folder), exist_ok=True)
    with open(os.path.join(store, folder, day + ".jsonl"), "a") as fh:
        for r in rows:
            fh.write(json.dumps(r) + "\n")


class Daily(unittest.TestCase):
    def setUp(self):
        patch = mock.patch.dict(os.environ, {"VM_COMPARE_PUBLISH": "on"})       # these read compare/: the switch on
        patch.start()
        self.addCleanup(patch.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.store = self.tmp.name
        write(self.store, "compare", "2026-12-01", [
            sample("20261201T0000Z", "AAA-PERP", "100k", 1.0, hb=2.0, lt=3.0),
            sample("20261201T0030Z", "AAA-PERP", "100k", 3.0, hb=4.0, lt=5.0),
            sample("20261201T0100Z", "AAA-PERP", "100k", 9.0, hb=9.0, hl_gap=60.0, lt=None),    # no venue counts
            sample("20261201T0000Z", "AAA-PERP", "1k", 0.5),                                     # Omni alone: no size
            sample("20261201T0000Z", "NVDA-PERP", "100k", 2.0, hb=1.0, hl_fee=1.3, hl="io:NVDA"),   # unverified dex
            sample("20261201T0000Z", "GONE-PERP", "100k", 2.0, hb=1.0),                          # no market page
        ])
        write(self.store, "compare", "2026-12-02", [
            sample("20261202T0000Z", "AAA-PERP", "100k", 2.0, hb=3.0, hl_fee=5.0, lt=1.0),     # a rate venues.json lacks
            sample("20261202T0000Z", "AAA-PERP", "1m", 6.0, hb=8.0),
        ])
        self.pages = {"AAA-PERP", "NVDA-PERP", "BTC-PERP"}

    def tearDown(self):
        self.tmp.cleanup()

    def test_daily_medians_with_fees_and_counts(self):
        docs = C.daily(CONFIG, self.store, self.pages, "2026-12-02T07:00:00Z")
        self.assertEqual(sorted(docs), ["AAA-PERP", "NVDA-PERP"])
        a = docs["AAA-PERP"]
        self.assertEqual(a["dates"], ["2026-12-01", "2026-12-02"])
        self.assertEqual(sorted(a["cost"]), ["100k", "1m"])             # $1K: no venue counts on any day
        c = a["cost"]["100k"]
        self.assertEqual(c["omni"], [2.0, 2.0])                          # the 60-second book counts for no venue
        self.assertEqual(c["hl"], [12.0, None])                          # median 3.0 plus two 4.5 bps fees; 5 bps is not verified
        self.assertEqual(c["lighter"], [4.0, 1.0])                       # Lighter's Standard account: no fee
        self.assertEqual(c["n"], [2, 1])
        self.assertEqual(a["cost"]["1m"], {"omni": [None, 6.0], "hl": [None, 17.0], "n": [0, 1], "omni_n": [0, 1], "hl_n": [0, 1], "lighter_n": [0, 0]})
        self.assertEqual(docs["NVDA-PERP"]["cost"]["100k"], {"omni": [2.0], "hl_book": [1.0], "n": [1], "omni_n": [1], "hl_n": [1], "lighter_n": [0]})   # fee never verified
        self.assertEqual(a["venues"], [{"key": "hl", "label": "Hyperliquid"}, {"key": "lighter", "label": "Lighter"}])

    def test_check_passes_on_a_rebuild_and_fails_on_a_change(self):
        docs = C.daily(CONFIG, self.store, self.pages, "x")
        index = {"as_of": "x", "tickers": sorted(docs)}
        self.assertEqual(C.check_daily(CONFIG, self.store, docs, index, self.pages, "x"), [])
        bad = json.loads(json.dumps(docs))
        bad["AAA-PERP"]["cost"]["100k"]["omni"][0] = 2.5
        self.assertTrue(C.check_daily(CONFIG, self.store, bad, index, self.pages, "x"))
        self.assertTrue(C.check_daily(CONFIG, self.store, docs, {"tickers": ["AAA-PERP"]}, self.pages, "x"))

    def test_gate_recomputes_the_files_from_the_store(self):
        docs = C.daily(CONFIG, self.store, self.pages, "2026-12-02T07:00:00Z")
        site = {"market/index": {"tickers": sorted(self.pages)}, "market_cost/index": {"as_of": "x", "tickers": sorted(docs)}}
        site.update({"market_cost/" + t: d for t, d in docs.items()})
        saved = gate.STORE
        gate.STORE = self.store
        try:
            def problems(s):
                rep = gate.Report()
                gate.check_market_cost(rep, s)
                row = [r for r in rep.rows if r[1].startswith("market_cost against")]
                return row[0][3] if row[0][2] == "fail" else []
            self.assertEqual(problems(site), [])
            changed = json.loads(json.dumps(site))
            changed["market_cost/AAA-PERP"]["cost"]["100k"]["lighter"][1] = 1.5
            self.assertEqual(len(problems(changed)), 1)
            changed = json.loads(json.dumps(site))
            changed["market_cost/AAA-PERP"]["cost"]["100k"]["hl"][1] = 9.0     # a fee the store does not verify
            self.assertEqual(len(problems(changed)), 1)
            changed = json.loads(json.dumps(site))
            del changed["market_cost/NVDA-PERP"]
            self.assertTrue(problems(changed))
        finally:
            gate.STORE = saved

    def test_no_samples_no_files(self):
        with tempfile.TemporaryDirectory() as empty:
            self.assertEqual(C.daily(CONFIG, empty, self.pages, "x"), {})


if __name__ == "__main__":
    unittest.main()
