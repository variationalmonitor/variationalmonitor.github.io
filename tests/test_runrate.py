"""runrate.json, the run-rate strip at the top of Overview: each figure as its home card prints it, the change against
12 weeks earlier, the series, and the gate's own recomputation. Synthetic inputs; no network."""
import copy
from datetime import date, timedelta
import importlib.util
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))
from reports import runrate as R  # noqa: E402

SPEC = importlib.util.spec_from_file_location("gate", ROOT / "qa" / "gate.py")
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)

D0 = date(2026, 7, 10)
LINES = ("spreads_paid", "net_revenue", "net_profit", "treasury_inflow", "olp_pnl")


def financials(n=10, null_volume_at=None):
    periods = []
    for i in range(n):
        start, end = D0 + timedelta(days=14 * i), D0 + timedelta(days=14 * (i + 1))
        volume = None if i == null_volume_at else 10e9 + 1e9 * i
        spreads = 3_000_000 + 250_000 * i
        treasury, olp = round(spreads * 0.2), 1_000_000 + 50_000 * i
        net_profit = treasury + olp
        periods.append({
            "start": start.isoformat(), "end": end.isoformat(), "days": 14, "volume": volume, "spreads_paid": spreads,
            "net_revenue": net_profit + 100_000, "net_profit": net_profit, "treasury_inflow": treasury, "olp_pnl": olp,
            "spreads_bps": round(spreads / volume * 1e4, 2) if volume else None,
            "net_profit_margin": round(net_profit / spreads, 4), "treasury_share": round(treasury / spreads, 4),
        })
    return {
        "as_of": periods[-1]["end"] + "T09:00:00Z", "periods": periods,
        "cumulative": dict([("ends", [p["end"] for p in periods])] + [(k, [sum(q[k] for q in periods[:i + 1]) for i in range(n)]) for k in LINES]),
        "annualised": {k: periods[-1][k] * 26 for k in LINES},
    }


def accounts(days=200):
    first = date(2026, 6, 1)
    dates = [(first + timedelta(days=i)).isoformat() for i in range(days)]
    return {"as_of": dates[-1] + "T00:00:00Z", "dates": dates, "traded_30d": [None] * 30 + [10_000 + 10 * i for i in range(days - 30)],
            "first_funded": [5 + (i % 3) for i in range(days)]}




class Build(unittest.TestCase):
    def setUp(self):
        self.fin = financials()
        self.inputs = (self.fin, accounts())
        self.rr = R.build(*self.inputs)

    def test_each_figure_is_the_latest_period_times_26(self):
        last, st = self.fin["periods"][-1], self.rr["stages"]
        self.assertEqual(self.rr["period"], {"start": last["start"], "end": last["end"]})
        self.assertEqual(st["volume"]["value"], last["volume"] * 26)
        for key, field in (("gross_revenue", "spreads_paid"), ("net_profit", "net_profit"), ("treasury", "treasury_inflow")):
            self.assertEqual(st[key]["value"], self.fin["annualised"][field])

    def test_the_change_is_against_the_period_six_before(self):
        ps, st = self.fin["periods"], self.rr["stages"]
        self.assertEqual(st["volume"]["base_end"], ps[-7]["end"])
        self.assertEqual((date.fromisoformat(ps[-1]["end"]) - date.fromisoformat(ps[-7]["end"])).days, 84)
        self.assertEqual(st["gross_revenue"]["change"], round(ps[-1]["spreads_paid"] / ps[-7]["spreads_paid"] - 1, 4))
        self.assertEqual(st["volume"]["change"], round(ps[-1]["volume"] / ps[-7]["volume"] - 1, 4))

    def test_accounts_are_the_30_day_count_against_84_days_before(self):
        a, s = self.inputs[1], self.rr["stages"]["accounts"]
        self.assertEqual((s["value"], s["date"]), (a["traded_30d"][-1], a["dates"][-1]))
        back = (date.fromisoformat(a["dates"][-1]) - timedelta(days=84)).isoformat()
        self.assertEqual(s["base_date"], back)
        self.assertEqual(s["base"], a["traded_30d"][a["dates"].index(back)])
        self.assertEqual(len(s["spark"]["values"]), 90)

    def test_five_stages_three_rates_no_valuation_and_no_all_time_figure(self):
        st, last = self.rr["stages"], self.fin["periods"][-1]
        self.assertEqual(list(st), ["accounts", "volume", "gross_revenue", "net_profit", "treasury"])
        self.assertEqual(st["net_profit"]["spark"]["dates"], [p["end"] for p in self.fin["periods"][-8:]])
        self.assertEqual(st["net_profit"]["spark"]["values"][-1], st["net_profit"]["value"])
        self.assertEqual(self.rr["rates"], {"per_dollar": last["spreads_bps"], "margin": last["net_profit_margin"],
                                            "treasury_share": last["treasury_share"]})
        self.assertFalse(any("all_time" in s or "fdv" in s for s in st.values()))
        self.assertNotIn("fdv", str(self.rr).lower())

    def test_a_period_without_volume_has_no_change(self):
        fin = financials(null_volume_at=3)            # the period six before the latest
        rr = R.build(fin, accounts())
        self.assertIsNone(rr["stages"]["volume"]["base"])
        self.assertIsNone(rr["stages"]["volume"]["change"])
        self.assertEqual(R.check(rr, fin, accounts()), [])

    def test_the_check_passes_and_catches_a_wrong_figure(self):
        self.assertEqual(R.check(self.rr, *self.inputs), [])
        bad = copy.deepcopy(self.rr)
        bad["stages"]["treasury"]["value"] += 1
        self.assertTrue(R.check(bad, *self.inputs))
        bad = copy.deepcopy(self.rr)
        bad["stages"]["accounts"]["change"] = 0.5
        self.assertTrue(any("change" in e for e in R.check(bad, *self.inputs)))
        self.assertEqual(R.check(None, *self.inputs), ["runrate.json missing or malformed"])
        bad = copy.deepcopy(self.rr)
        bad["stages"]["fdv"] = {"value": 1e9, "spark": {"dates": [], "values": []}}
        self.assertTrue(any("stages" in e for e in R.check(bad, *self.inputs)))
        bad = copy.deepcopy(self.rr)
        bad["rates"]["fdv_revenue"] = 6.5
        self.assertTrue(any("rates" in e for e in R.check(bad, *self.inputs)))


class GateTie(unittest.TestCase):
    NAME = "runrate: the Overview strip against financials and accounts"

    def setUp(self):
        fin = financials()
        self.docs = {"financials": fin, "accounts": accounts()}
        self.docs["runrate"] = R.build(fin, self.docs["accounts"])

    def problems(self):
        rep = gate.Report()
        gate.check_runrate(rep, self.docs)
        row = [r for r in rep.rows if r[1] == self.NAME]
        self.assertEqual(len(row), 1)
        return row[0][3] if row[0][2] == "fail" else []

    def test_the_built_file_ties(self):
        self.assertEqual(self.problems(), [])

    def test_a_figure_the_home_card_would_not_print_fails(self):
        self.docs["runrate"]["stages"]["gross_revenue"]["value"] *= 1.01
        self.assertTrue(any(p.startswith("gross_revenue") for p in self.problems()))

    def test_a_change_against_the_wrong_period_fails(self):
        ps = self.docs["financials"]["periods"]
        s = self.docs["runrate"]["stages"]["net_profit"]
        s["base"], s["base_end"] = ps[-2]["net_profit"] * 26, ps[-2]["end"]
        s["change"] = round(ps[-1]["net_profit"] / ps[-2]["net_profit"] - 1, 4)
        self.assertTrue(any("not the period six before" in p for p in self.problems()))

    def test_accounts_and_rates_are_checked(self):
        self.docs["runrate"]["stages"]["accounts"]["value"] += 1
        self.docs["runrate"]["rates"]["margin"] = 0.9
        found = self.problems()
        for want in ("accounts ", "rate margin"):
            self.assertTrue(any(p.startswith(want) for p in found), (want, found))

    def test_a_valuation_or_an_all_time_figure_fails(self):
        self.docs["runrate"]["stages"]["fdv"] = {"value": 1e9}
        self.assertTrue(any(p.startswith("runrate.stages is") for p in self.problems()))
        del self.docs["runrate"]["stages"]["fdv"]
        self.docs["runrate"]["rates"]["fdv_revenue"] = 6.5
        self.docs["runrate"]["stages"]["volume"]["all_time"] = 5e11
        found = self.problems()
        self.assertTrue(any("runrate.rates are" in p for p in found), found)
        self.assertTrue(any("carry ['all_time']" in p for p in found), found)

    def test_the_file_is_required(self):
        self.assertEqual(gate.REQUIRED["runrate"], ["as_of", "period", "per_year", "stages", "rates"])
        self.assertTrue(set(gate.REQUIRED["runrate"]) <= set(self.docs["runrate"]))


if __name__ == "__main__":
    unittest.main()
