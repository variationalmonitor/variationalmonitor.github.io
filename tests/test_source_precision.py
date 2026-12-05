"""Ratios and ranks at source precision (audit B43): turnover, long share and the long/short ratio are divided from the
API's own decimal figures, never from figures already rounded to cents, and the latest table is ranked by the API's
24-hour volume; only the written figure is rounded. The market builder's sealed days and the intraday window keep the
API's strings, so the daily and half-hourly series follow the same rule, and the gate ties the latest table's ratios and
order to the raw snapshot. Invented markets; one is shaped on UB-PERP at 22:00 UTC on 4 Dec 2026, whose ratio printed
211.8889 against 202.0 from its own figures."""
from datetime import datetime
import gzip
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def _market():
    own = lambda k: k == "sources" or k.startswith("sources.")
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [str(ROOT / "pipeline")] + [p for p in sys.path if Path(p or ".").resolve() != ROOT / "tools"]
    try:
        from market import facts, intraday, outputs, store
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return facts, intraday, outputs, store


facts, intraday, outputs, store = _market()
SPEC = importlib.util.spec_from_file_location("gate_sp", ROOT / "qa" / "gate.py")
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)

# UB-PERP's figures in the 22:00 UTC snapshot of 4 Dec 2026
UB = {"vol": "626.377450", "long": "19.065268244467621800000000000", "short": "0.0943825160617209000000000000"}
STAMP = "2026-12-04T22:00:00Z"


def listing(ticker, vol, long_, short, raw=False):
    """A listing as store.Ref.load gives it (raw=False) or as the API's snapshot holds it (raw=True)."""
    if raw:
        return {"ticker": ticker, "name": ticker[:-5], "contract_type": "perpetual", "volume_24h": vol,
                "open_interest": {"long_open_interest": long_, "short_open_interest": short},
                "funding": {"last": {"annualized_rate": "0.1095"}}, "quotes": {}}
    return {"ticker": ticker, "name": ticker[:-5], "type": "perp", "vol24h": vol, "oi_long": long_, "oi_short": short,
            "funding": {"last": {"annualized_rate": "0.1095"}}, "quotes": {}}


class Ref:
    def __init__(self, key, listings):
        self.key, self.t = key, datetime.strptime(key, "%Y-%m-%dT%H:%M:%SZ")
        self.snap = {"listings": listings, "platform": {}}

    def load(self):
        return self.snap

    def drop(self):
        pass


class Classifier:
    fin_cfg = {}

    def get(self, ticker, typ, name):
        return ("other_crypto", "crypto", None)


# two markets whose 24-hour volumes round to the same cent: B has more, though A sorts first by ticker
TIED = [listing("A-PERP", "5.001", "1", "1"), listing("B-PERP", "5.004", "1", "1")]


def latest(listings):
    with patch.object(store, "fin_ref_for", return_value={}):
        return outputs.latest_json(Ref(STAMP, listings), Classifier(), None, {})[0]


class Latest(unittest.TestCase):
    def test_ratios_are_divided_from_the_api_figures(self):
        row = latest([listing("UB-PERP", UB["vol"], UB["long"], UB["short"])])["rows"][0]
        self.assertEqual((row["oi_long"], row["oi_short"]), (19.07, 0.09))           # written to the cent
        self.assertEqual(row["ls_ratio"], 202.0)                                     # not 211.8889 (19.07 / 0.09)
        self.assertEqual(row["long_share"], 0.9951)                                  # not 0.9953
        self.assertEqual(row["turnover"], 32.6925)                                   # not 32.6921

    def test_a_short_side_under_half_a_cent_still_has_a_ratio(self):
        row = latest([listing("X-PERP", "1", "2", "0.004")])["rows"][0]
        self.assertEqual((row["oi_short"], row["ls_ratio"]), (0.0, 500.0))
        row = latest([listing("X-PERP", "1", "2", "0")])["rows"][0]
        self.assertIsNone(row["ls_ratio"])

    def test_the_table_is_ranked_by_the_api_volume(self):
        rows = latest(TIED)["rows"]
        self.assertEqual([r["vol24h"] for r in rows], [5.0, 5.0])
        self.assertEqual([r["ticker"] for r in rows], ["B-PERP", "A-PERP"])
        rows = latest([listing("B-PERP", "5", "1", "1"), listing("A-PERP", "5", "1", "1")])["rows"]
        self.assertEqual([r["ticker"] for r in rows], ["A-PERP", "B-PERP"], "an exact tie goes by ticker")


class Series(unittest.TestCase):
    def test_a_sealed_day_divides_its_own_strings(self):
        row = {"name": "Unibase", "type": "perp", "group": "other_crypto", "cls": "crypto", "sgroup": "other_crypto",
               "vol24h": UB["vol"], "oi_long": UB["long"], "oi_short": UB["short"], "vol_c": 62638, "long_c": 1907, "short_c": 9,
               "funding_ann": 0.1095, "fin_long_ann": None, "fin_short_ann": None, "ba": {}}
        files, _ = outputs.market_files({"2026-12-03": {"rows": {"UB-PERP": row}, "approx": False, "raw": {},
                                                        "boundary": datetime(2026, 12, 4)}}, ["UB-PERP"], None)
        f = files["UB-PERP"]
        self.assertEqual((f["oi_long"], f["oi_short"]), ([19.07], [0.09]))
        self.assertEqual((f["ls_ratio"], f["long_share"]), ([202.0], [0.9951]))

    def test_the_intraday_window_divides_the_api_figures(self):
        with patch.object(store, "fin_ref_for", return_value={}):
            out = intraday.collect([Ref(STAMP, [listing("UB-PERP", UB["vol"], UB["long"], UB["short"])])], {}, Classifier())
        m = out["markets"]["UB-PERP"]
        self.assertEqual((m["oi_short"], m["ls_ratio"]), ([0.09], [202.0]))


class Facts(unittest.TestCase):
    def test_a_tie_at_the_cent_keeps_the_table_s_order(self):
        rows = latest(TIED)["rows"]
        fx = facts.facts({r["ticker"]: {"ticker": r["ticker"], "dates": ["2026-12-03"]} for r in rows}, rows, [])
        self.assertEqual((fx["B-PERP"]["rank"], fx["A-PERP"]["rank"]), (1, 2))


class GateTie(unittest.TestCase):
    def check(self, rows, raw_listings):
        with tempfile.TemporaryDirectory() as snaps:
            with gzip.open(os.path.join(snaps, "20261204T2200Z.json.gz"), "wt") as fh:
                vol = sum(float(l["volume_24h"]) for l in raw_listings)
                oi = 2 * sum(float(l["open_interest"]["long_open_interest"]) + float(l["open_interest"]["short_open_interest"]) for l in raw_listings)
                json.dump({"listings": raw_listings, "total_volume_24h": str(vol), "open_interest": str(oi),
                           "cumulative_volume": "1"}, fh)
            rep = gate.Report()
            with patch.object(gate, "SNAPSHOT_DIRS", [snaps]):
                gate.check_latest_against_raw(rep, {"markets_latest": {"as_of": STAMP, "rows": rows}})
            [(_, name, status, details)] = rep.rows
            return status, details

    def test_the_gate_ties_ratios_and_order_to_the_raw_snapshot(self):
        raw = [listing("UB-PERP", UB["vol"], UB["long"], UB["short"], raw=True)] + \
              [listing(l["ticker"], l["vol24h"], l["oi_long"], l["oi_short"], raw=True) for l in TIED]
        rows = latest([listing("UB-PERP", UB["vol"], UB["long"], UB["short"])] + TIED)["rows"]
        self.assertEqual(self.check(rows, raw)[0], "pass")
        cents = [dict(r, ls_ratio=211.8889) if r["ticker"] == "UB-PERP" else r for r in rows]
        status, details = self.check(cents, raw)
        self.assertEqual(status, "fail")
        self.assertTrue(any("UB-PERP ls_ratio" in d for d in details), details)
        swapped = [rows[0], rows[2], rows[1]]
        status, details = self.check(swapped, raw)
        self.assertEqual(status, "fail")
        self.assertTrue(any("not ranked by the snapshot's 24-hour volume" in d for d in details), details)


if __name__ == "__main__":
    unittest.main()
