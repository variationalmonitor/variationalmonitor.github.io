"""Gross revenue by account (revenue_accounts.json): which months are shown, the figures at the treasury share in force,
and the gate's ties to paying.json and spreads_daily.json. Synthetic inputs; no network."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))
from reports import account_revenue as R  # noqa: E402
from reports.spreads import period_days, shares_in_force  # noqa: E402

SPEC = importlib.util.spec_from_file_location("gate", ROOT / "qa" / "gate.py")
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)

# the reported periods as they stand: 10%, the period that holds the 25 Mar 2026 change, then 20%
FIN = {"periods": [{"start": s, "end": e, "treasury_share": v} for s, e, v in (
    ("2026-02-20", "2026-03-06", 0.1), ("2026-03-06", "2026-03-20", 0.1), ("2026-03-20", "2026-04-03", 0.169),
    ("2026-04-03", "2026-04-17", 0.2), ("2026-04-17", "2026-05-01", 0.2), ("2026-05-01", "2026-05-15", 0.2))]}


def month_row(month, payers, total, top10, top100, top1000, half, median):
    return [month, payers, total, top10, top100, top1000, half, median]


PAYING = {
    "first_day": "2026-01-23", "months_columns": R.PAYING_COLUMNS,
    "months": [month_row("2026-01", 100, 50.0, 10.0, 30.0, 50.0, 12, 0.1),
               month_row("2026-02", 120, 60.0, 12.0, 40.0, 60.0, 15, 0.1),
               month_row("2026-03", 130, 70.0, 14.0, 50.0, 70.0, 14, 0.1),
               month_row("2026-04", 200, 1000.0, 600.0, 900.0, 1000.0, 3, 1.0),
               month_row("2026-05", 300, 2000.0, 400.0, 1500.0, 1990.0, 40, 2.5)],
    "cohorts": [],
    "revenue_by_cohort": [{"month": "2026-04", "by_cohort": {"2025-01": 100.0, "2025-10": 300.0, "2026-01": 200.0, "2026-03": 150.0, "2026-04": 245.0, "none": 5.0}},
                          {"month": "2026-05", "by_cohort": {"2025-05": 500.0, "2026-04": 1000.0, "2026-05": 500.0}}],
}


class Build(unittest.TestCase):
    def test_months_with_one_share_throughout_and_why_the_others_are_left_out(self):
        doc = R.build(FIN, PAYING)
        self.assertEqual(doc["monthly"]["months"], ["2026-04", "2026-05"])
        self.assertEqual([(x["month"], x["reason"]) for x in doc["left_out"]], [
            ("2026-01", "before the first whole month of treasury pulls"),
            ("2026-02", "no reported treasury share for some of its days"),
            ("2026-03", "the treasury share changed within the month (0.1, 0.2)")])
        self.assertEqual(doc["as_of"], "2026-06-01T00:00:00Z")

    def test_figures_at_the_share_in_force_and_shares_of_the_month(self):
        mo = R.build(FIN, PAYING)["monthly"]
        self.assertEqual((mo["accounts"], mo["half"], mo["treasury_share"]), ([200, 300], [3, 40], [0.2, 0.2]))
        self.assertEqual(mo["per_account"], [25, 33.33])            # 1,000 / 0.2 / 200 and 2,000 / 0.2 / 300
        self.assertEqual(mo["revenue"], [5000, 10000])              # 1,000 / 0.2 and 2,000 / 0.2: per_account's other part
        self.assertEqual(mo["median"], [5, 12.5])
        self.assertEqual((mo["top10"], mo["top100"], mo["top1000"]), ([0.6, 0.2], [0.9, 0.75], [1.0, 0.995]))
        # April: 995 from accounts with a month first funded (the 5 with none is left out of the base)
        self.assertEqual([mo[g][0] for g, _, _ in R.AGE_GROUPS], [round(100 / 995, 4), round(300 / 995, 4), round(200 / 995, 4),
                                                                   round(150 / 995, 4), round(245 / 995, 4)])
        self.assertEqual([mo[g][1] for g, _, _ in R.AGE_GROUPS], [0.25, 0.0, 0.0, 0.5, 0.25])

    def test_the_check_rebuilds_and_ties_every_closed_month(self):
        doc = R.build(FIN, PAYING)
        self.assertEqual(R.check(doc, FIN, PAYING), [])
        bad = copy.deepcopy(doc)
        bad["monthly"]["per_account"][1] = 33.0
        self.assertIn("revenue_accounts.json differs from a rebuild from paying.json and financials.json", R.check(bad, FIN, PAYING))
        bad = copy.deepcopy(doc)
        bad["left_out"] = bad["left_out"][1:]
        self.assertTrue(any("shown or left out" in e for e in R.check(bad, FIN, PAYING)))
        self.assertEqual(R.check({"as_of": None}, FIN, PAYING), ["revenue_accounts.json missing or malformed"])


class GateTie(unittest.TestCase):
    NAME = "revenue_accounts: against paying.json and the treasury share of spreads_daily"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        with open(os.path.join(self.tmp.name, "paying.json"), "w") as fh:
            json.dump(PAYING, fh)
        share_of = shares_in_force(FIN["periods"])
        days = [d for p in FIN["periods"] for d in period_days(p["start"], p["end"])] + ["2026-05-%02d" % d for d in range(16, 32)]
        self.docs = {"revenue_accounts": R.build(FIN, PAYING),
                     "spreads_daily": {"dates": days, "share": [share_of.get(d, 0.2) for d in days]}}

    def tearDown(self):
        self.tmp.cleanup()

    def problems(self):
        rep, old = gate.Report(), gate.ONCHAIN_DATA
        gate.ONCHAIN_DATA = self.tmp.name
        try:
            gate.check_revenue_accounts(rep, self.docs)
        finally:
            gate.ONCHAIN_DATA = old
        row = [r for r in rep.rows if r[1] == self.NAME]
        self.assertEqual(len(row), 1)
        return row[0][3] if row[0][2] == "fail" else []

    def test_the_built_file_ties(self):
        self.assertEqual(self.problems(), [])

    def test_a_month_on_two_shares_or_a_wrong_figure_fails(self):
        sp = self.docs["spreads_daily"]
        sp["share"][sp["dates"].index("2026-04-10")] = 0.1
        self.assertTrue(any(p.startswith("2026-04: shown, but its days carry") for p in self.problems()))
        sp["share"][sp["dates"].index("2026-04-10")] = 0.2
        self.docs["revenue_accounts"]["monthly"]["top100"][1] = 0.7
        self.docs["revenue_accounts"]["monthly"]["age_0"][0] = 0.3
        found = self.problems()
        self.assertTrue(any("top100" in p for p in found) and any("age_0" in p for p in found), found)

    def test_a_closed_month_missing_from_the_file_fails(self):
        self.docs["revenue_accounts"]["left_out"].pop()
        self.assertTrue(any("are not the closed months of paying.json" in p for p in self.problems()))


if __name__ == "__main__":
    unittest.main()
