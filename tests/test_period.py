"""period.json, the reporting period in progress on Overview: the day convention, the cumulative series, the
comparison at the same day, the builder's check and the gate's own recomputation. Synthetic inputs; no network."""
import copy
from datetime import date, timedelta
import importlib.util
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))
from reports import period as P  # noqa: E402

SPEC = importlib.util.spec_from_file_location("gate", ROOT / "qa" / "gate.py")
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)

NAME = "period: the current period on Overview against financials and spreads_daily"


def iso(d):
    return d.isoformat()


def financials():
    # two reported periods: 30 Oct to 13 Nov and 13 Nov to 27 Nov 2026 (days start + 1 to end)
    return {"as_of": "2026-11-27T14:47:53Z", "periods": [
        {"start": "2026-10-30", "end": "2026-11-13", "spreads_paid": 4_900_000},
        {"start": "2026-11-13", "end": "2026-11-27", "spreads_paid": 6_355_130},
    ]}


def spreads_daily(through="2026-12-02", as_of="2026-12-03T00:00:00Z", gap=None):
    d, dates, implied = date(2026, 10, 31), [], []
    while iso(d) <= through:
        dates.append(iso(d))
        implied.append(None if iso(d) == gap else round(300_000 + 1_000.37 * (d - date(2026, 10, 31)).days, 2))
        d += timedelta(days=1)
    return {"as_of": as_of, "dates": dates, "implied": implied, "share": [0.2] * len(dates)}


class Build(unittest.TestCase):
    def setUp(self):
        self.fin, self.sd = financials(), spreads_daily()
        self.doc = P.build(self.fin, self.sd)

    def test_day_one_is_the_day_after_the_latest_reports_end(self):
        cur, prev = self.doc["current"], self.doc["previous"]
        self.assertEqual((cur["start"], cur["end"]), ("2026-11-27", "2026-12-11"))
        self.assertEqual(cur["days"][0], "2026-11-28")
        self.assertEqual(cur["days"][-1], "2026-12-11")
        self.assertEqual(len(cur["days"]), 14)
        self.assertEqual((prev["start"], prev["end"], prev["days"][0], prev["days"][-1]), ("2026-11-13", "2026-11-27", "2026-11-14", "2026-11-27"))

    def test_cumulative_over_complete_days_and_the_comparison_at_the_same_day(self):
        cur, prev, cmp = self.doc["current"], self.doc["previous"], self.doc["comparison"]
        by = dict(zip(self.sd["dates"], self.sd["implied"]))
        self.assertEqual(cur["complete_days"], 5)                        # 28 Nov to 2 Dec
        self.assertEqual(cur["to_date"], round(sum(by[d] for d in cur["days"][:5]), 2))
        self.assertEqual(len(prev["cumulative"]), 14)
        self.assertEqual(prev["cumulative"][-1], round(sum(by[d] for d in prev["days"]), 2))
        self.assertEqual(cmp["day"], 5)
        self.assertEqual(cmp["previous_at_day"], prev["cumulative"][4])
        self.assertEqual(cmp["change"], round(cur["to_date"] / prev["cumulative"][4] - 1, 4))

    def test_the_day_in_progress_never_counts(self):
        sd = spreads_daily(through="2026-12-03", as_of="2026-12-03T05:00:00Z")   # 3 Dec carries a partial figure
        self.assertEqual(P.build(self.fin, sd)["current"]["complete_days"], 5)

    def test_a_missing_day_stops_the_series(self):
        doc = P.build(self.fin, spreads_daily(gap="2026-11-30"))
        self.assertEqual(doc["current"]["complete_days"], 2)

    def test_before_the_first_complete_day_there_is_no_figure_and_no_comparison(self):
        doc = P.build(self.fin, spreads_daily(through="2026-11-27", as_of="2026-11-28T00:00:00Z"))
        self.assertEqual(doc["current"]["cumulative"], [])
        self.assertIsNone(doc["current"]["to_date"])
        self.assertIsNone(doc["comparison"])
        self.assertEqual(P.check(doc, self.fin, spreads_daily(through="2026-11-27", as_of="2026-11-28T00:00:00Z")), [])

    def test_no_projection_and_no_valuation(self):
        self.assertEqual(list(self.doc), ["as_of", "days", "current", "previous", "comparison"])
        text = str(self.doc).lower()
        for word in ("projection", "forecast", "fdv", "score", "pace"):
            self.assertNotIn(word, text)

    def test_the_check_passes_and_catches_a_wrong_figure(self):
        self.assertEqual(P.check(self.doc, self.fin, self.sd), [])
        bad = copy.deepcopy(self.doc)
        bad["current"]["to_date"] += 1
        self.assertTrue(P.check(bad, self.fin, self.sd))
        self.assertEqual(P.check(None, self.fin, self.sd), ["period.json missing or malformed"])


class GateTie(unittest.TestCase):
    def setUp(self):
        fin, sd = financials(), spreads_daily()
        self.docs = {"financials": fin, "spreads_daily": sd, "period": P.build(fin, sd)}

    def problems(self):
        rep = gate.Report()
        gate.check_period(rep, self.docs)
        row = [r for r in rep.rows if r[1] == NAME]
        self.assertEqual(len(row), 1)
        return row[0][3] if row[0][2] == "fail" else []

    def test_the_built_file_ties(self):
        self.assertEqual(self.problems(), [])

    def test_a_series_that_counts_the_day_in_progress_fails(self):
        self.docs["spreads_daily"] = spreads_daily(through="2026-12-03", as_of="2026-12-03T05:00:00Z")
        self.docs["period"] = P.build(self.docs["financials"], spreads_daily(through="2026-12-03", as_of="2026-12-04T00:00:00Z"))
        self.assertTrue(any("current cumulative" in p for p in self.problems()))

    def test_the_other_day_convention_fails(self):
        # start to end - 1: day 1 would be the report's own end date
        doc = self.docs["period"]
        doc["current"]["days"] = [iso(date(2026, 11, 27) + timedelta(days=i)) for i in range(14)]
        self.assertTrue(any(p.startswith("current period") for p in self.problems()))

    def test_a_wrong_comparison_fails(self):
        self.docs["period"]["comparison"]["change"] = 0.5
        self.assertTrue(any(p.startswith("comparison") for p in self.problems()))

    def test_a_projection_is_not_in_the_contract(self):
        self.docs["period"]["projection"] = {"p50": 1}
        self.assertTrue(any("keys" in p for p in self.problems()))

    def test_the_file_is_required(self):
        self.assertEqual(gate.REQUIRED["period"], ["as_of", "days", "current", "previous", "comparison"])


if __name__ == "__main__":
    unittest.main()
