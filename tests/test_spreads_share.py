"""spreads_daily: the treasury share doubles on 25 Mar 2026, inside the report period ending 3 Apr 2026.

The builder (pipeline/reports/spreads.py) and the gate (qa/gate.py check_v31) each date the change on their own;
both must split that period at 25 Mar and agree on every day."""
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _spreads():
    """pipeline/reports/spreads.py, imported from pipeline/ (tools/ has packages of the same names)."""
    own = lambda k: k == "reports" or k.startswith("reports.")
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [str(ROOT / "pipeline")] + [p for p in sys.path if Path(p or ".").resolve() != ROOT / "tools"]
    try:
        from reports import spreads
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return spreads


spreads = _spreads()
gate = _load("gate_for_spreads_share", ROOT / "qa" / "gate.py")

# the three periods around the change, as reported (treasury_share = treasury inflow / spreads paid)
PERIODS = [
    {"start": "2026-03-06", "end": "2026-03-20", "spreads_paid": 1763330, "treasury_share": 0.1},
    {"start": "2026-03-20", "end": "2026-04-03", "spreads_paid": 1556120, "treasury_share": 0.169},
    {"start": "2026-04-03", "end": "2026-04-17", "spreads_paid": 1563380, "treasury_share": 0.2},
]


def treasury(periods, before=100.0, after=200.0, change="2026-03-25"):
    """A treasury.json whose inflow is exactly the true share of a flat 1,000 a day."""
    days = sorted({d for p in periods for d in spreads.period_days(p["start"], p["end"])})
    inflow = [before if d < change else after for d in days]
    return {"as_of": "2026-04-18T00:30:00Z", "dates": days, "inflow": inflow, "balance": inflow, "outflow": [0] * len(days)}


class ShareChangeTests(unittest.TestCase):
    def test_period_holding_the_change_is_split(self):
        share = spreads.shares_in_force(PERIODS)
        self.assertEqual(share["2026-03-20"], 0.1)
        self.assertEqual(share["2026-03-21"], 0.1)
        self.assertEqual(share["2026-03-24"], 0.1)
        self.assertEqual(share["2026-03-25"], 0.2)
        self.assertEqual(share["2026-04-03"], 0.2)
        self.assertEqual(share["2026-04-04"], 0.2)

    def test_change_in_the_newest_period_is_refused(self):
        with self.assertRaises(ValueError):
            spreads.shares_in_force(PERIODS[:2])

    def _build(self, periods):
        fin = {"periods": [dict(p, spreads_paid=14000) for p in periods]}
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "treasury.json").write_text(json.dumps(treasury(periods)))
            doc, rows = spreads.build(fin, Path(tmp))
        return fin, doc, rows

    def test_the_verification_file_adds_each_period_from_the_day_after_the_last_report(self):
        # revenue_check.json: every closed period's daily sum (start + 1 through end, so a boundary day is counted once)
        # against the reported gross revenue
        fin, doc, rows = self._build(PERIODS)
        chk = spreads.reconciliation(doc, fin)
        self.assertEqual(chk["columns"], ["start", "end", "reported", "daily_sum", "difference"])
        self.assertEqual(chk["rows"], [["2026-03-06", "2026-03-20", 14000, 14000.0, 0.0], ["2026-03-20", "2026-04-03", 14000, 14000.0, 0.0],
                                       ["2026-04-03", "2026-04-17", 14000, 14000.0, 0.0]])
        self.assertEqual(chk["as_of"], doc["as_of"])
        # a period reported 4% lower reads +4.17%
        low = {"periods": [dict(p) for p in fin["periods"]]}
        low["periods"][-1]["spreads_paid"] = 13440
        self.assertEqual(spreads.reconciliation(doc, low)["rows"][-1][4], 0.0417)

    def test_build_recovers_a_flat_revenue(self):
        fin, doc, rows = self._build(PERIODS)
        self.assertEqual(doc["dates"][0], "2026-03-07")
        self.assertEqual(set(doc["implied"]), {1000.0})
        self.assertEqual([r[4] for r in rows], [0.0, 0.0, 0.0])

    def test_gate_agrees_with_the_builder_and_rejects_a_blended_share(self):
        fin, doc, _ = self._build(PERIODS)
        tre = treasury(PERIODS)
        rep = gate.Report()
        gate.check_v31(rep, {"financials": fin, "treasury": tre, "spreads_daily": doc})
        row = [r for r in rep.rows if r[1].startswith("spreads_daily")][0]
        self.assertEqual(row[2], "pass", row[3])
        blended = dict(doc, share=[0.169 if "2026-03-20" < d <= "2026-04-03" else s for d, s in zip(doc["dates"], doc["share"])])
        rep = gate.Report()
        gate.check_v31(rep, {"financials": fin, "treasury": tre, "spreads_daily": blended})
        row = [r for r in rep.rows if r[1].startswith("spreads_daily")][0]
        self.assertEqual(row[2], "fail")
        self.assertTrue(any("2026-03-25: share 0.169, the share in force is 0.2" in x for x in row[3]))


if __name__ == "__main__":
    unittest.main()
