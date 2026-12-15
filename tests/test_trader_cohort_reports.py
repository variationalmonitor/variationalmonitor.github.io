import json
import sys
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "ci"))
from pipeline.reports import trader_cohorts as report
import public_site


class CohortReports(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.close = "2026-02-22"
        self.fin = {"periods": [{"start": "2026-02-20", "end": self.close, "treasury_share": .2}]}
        self.rows = []
        monday = date(2026, 2, 2)
        for n in range(3):
            week = monday + timedelta(weeks=n)
            self.rows.append(dict(week=str(week), through=str(week+timedelta(days=6)), current=1, prior=1, returned=1, share=1.0))
        self.ledger = {"as_of": self.close, "first_reliable": "2026-01-24", "first_trade_counts": [["2026-01-24", 1]],
                       "pulls": [["2026-01-31", "2026-01", 1, 400000], ["2026-02-21", "2026-01", 4, 1000000]]}
        self.write("first-trade-pulls", self.ledger)
        self.write(report.WEEKLY, {"as_of": self.close, "rows": self.rows})
        self.write(report.RETENTION, {"as_of": self.close, "first_reliable": "2026-01-24",
                                     "cohorts": [{"month": "2026-01", "size": 1, "eligible": [1]*4, "returned": [1,0,0,1]}]})

    def write(self, name, value):
        (self.root/(name + ".json")).write_text(json.dumps(value))

    def test_reprices_only_the_affected_spread_day_when_a_report_changes(self):
        docs = report.build(self.root, self.fin, self.close)
        revenue = docs[report.REVENUE]["cohorts"][0]
        self.assertEqual(revenue["revenue"], [4,0,0,5])
        self.assertEqual(revenue["estimated"], [True,True,True,True])
        for key, value in docs.items():
            report.check_public(key,value)
        self.fin["periods"][0]["treasury_share"] = .25
        revised = report.build(self.root, self.fin, self.close)
        self.assertEqual(revised[report.REVENUE]["cohorts"][0]["revenue"], [4,0,0,4])
        self.assertEqual(revised[report.WEEKLY], docs[report.WEEKLY])

    def test_missing_positive_pull_and_stale_sunday_rejected(self):
        self.ledger["pulls"].pop()
        self.write("first-trade-pulls", self.ledger)
        with self.assertRaisesRegex(ValueError,"returning traders"):
            report.build(self.root, self.fin, self.close)
        self.write(report.WEEKLY, {"as_of":"2026-02-15", "rows":self.rows[:-1]})
        with self.assertRaisesRegex(ValueError,"Sunday"):
            report.build(self.root,self.fin,self.close)

    def test_frequency_requires_valid_day_counts_and_at_least_five_returners(self):
        doc = report.build(self.root, self.fin, self.close)[report.RETENTION]
        row = doc["cohorts"][0]
        with self.assertRaisesRegex(ValueError, "active days"):
            report.check_public(report.RETENTION, doc, require_days=True)
        row.update(size=5, eligible=[5]*4, returned=[5, 1, 4, 0], days=[35, None, None, None])
        report.check_public(report.RETENTION, doc, require_days=True)
        for invalid in ([36, None, None, None], [5, 1, None, None], [5, None, 9, None],
                        [4, None, None, None], [5], [True, None, None, None]):
            row["days"] = invalid
            with self.assertRaisesRegex(ValueError, "active days"):
                report.check_public(report.RETENTION, doc)

    def test_public_package_rejects_raw_fields_and_values(self):
        # Only the three display outputs belong in the package.
        site = self.root/"public"
        (site/"data").mkdir(parents=True)
        (site/"data/meta.json").write_text("{}")
        (site/"index.html").write_text("")
        docs = report.build(self.root,self.fin,self.close)
        for key, doc in docs.items():
            path = site/"data"/(key+".json")
            path.write_text(json.dumps(doc))
            public_site.verify(site)
            nested = doc["rows" if key==report.WEEKLY else "cohorts"][0]
            nested["wallet"] = "private sample"
            path.write_text(json.dumps(doc))
            with self.assertRaisesRegex(ValueError,"invalid public"):
                public_site.verify(site)
            nested.pop("wallet")
            path.write_text('{"through":"unexpected",' + json.dumps(doc)[1:])
            with self.assertRaisesRegex(ValueError, "invalid public"):
                public_site.verify(site)
            path.write_text(json.dumps(doc))
