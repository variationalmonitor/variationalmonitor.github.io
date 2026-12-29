"""The report alert (ci/report_alert.py): a report post newer than the newest full report that is not full, or no
full report for over 16 days. Shown by the gate as a warning, and kept as one GitHub issue through a stubbed gh."""
from datetime import datetime, timedelta
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "ci" / "report_alert.py"


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


ra = _load("report_alert_under_test", SCRIPT)
gate = _load("gate_for_report_alert", ROOT / "qa" / "gate.py")


def _collect():
    """The pipeline's reports.collect. Its `sources` and `reports` packages would be shadowed by tools/ on sys.path,
    so they are imported from pipeline/ and the modules other tests loaded are put back."""
    own = lambda k: k in ("sources", "reports") or k.startswith(("sources.", "reports."))
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [str(ROOT / "pipeline")] + [p for p in sys.path if Path(p or ".").resolve() != ROOT / "tools"]
    try:
        from reports import collect, financials, spreads, var
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return collect, financials, spreads, var


collect, financials, spreads, var = _collect()

CORE = {"spreads_paid": 4908930, "net_revenue": 3208936, "rewards": -217813, "net_profit": 2991123,
        "treasury_inflow": 981786, "olp_pnl": 2009337, "lifetime_olp_pnl": 26492418}
OCT30, NOV13 = "2026-10-30T17:40:12Z", "2026-11-13T18:51:03Z"


def record(published_at, post_id, drop=(), warnings=(), full=None, **extra):
    rec = {"published_at": published_at, "source_url": "https://t.me/variational_io/%d" % post_id,
           "cumulative_volume": 400e9 + post_id, "id": "telegram:%d" % post_id}
    rec.update({k: (None if k in drop else v) for k, v in CORE.items()})
    rec.update({"full": not drop if full is None else full, "filled_from_x": [], "warnings": list(warnings)})
    rec.update(extra)
    return rec


def today():
    return [record("2026-10-16T16:37:20Z", 430), record(OCT30, 445), record(NOV13, 459)]


def at(stamp):
    return datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%SZ")


NOT_READ = "not read: 2W OLP Profit = $2,104,551; Lifetime OLP Profit = $28,596,969"
INCOMPLETE = record("2026-11-27T17:02:11Z", 470, drop=("olp_pnl", "lifetime_olp_pnl"), warnings=[NOT_READ])
INCOMPLETE_LINE = ("Incomplete: the report posted 2026-11-27 17:02 UTC (https://t.me/variational_io/470) is not a full "
                   "update, so Operating Results stays on the period ending 2026-11-13. Core lines missing: olp_pnl, "
                   "lifetime_olp_pnl. Warnings: " + NOT_READ + ".")
OVERDUE_LINE = ("Overdue: 17 days since the newest full report, posted 2026-11-13 18:51 UTC "
                "(https://t.me/variational_io/459); the limit is 16 days.")

PUBLIC_INCOMPLETE = ("Incomplete: the report posted 2026-11-27 17:02 UTC is not a full update, so Operating Results "
                     "stays on the period ending 2026-11-13. Core lines missing: olp_pnl, lifetime_olp_pnl.")
PUBLIC_OVERDUE = ("Overdue: 17 days since the newest full report, posted 2026-11-13 18:51 UTC; the limit is 16 days.")


class Conditions(unittest.TestCase):
    def test_nothing_to_report(self):
        self.assertEqual(ra.alerts(today(), at("2026-11-24T12:00:00Z")), [])
        # the limit is more than 16 days, not 16 days
        self.assertEqual(ra.alerts(today(), at(NOV13) + timedelta(days=16)), [])
        self.assertEqual(ra.status_note(today(), at("2026-11-24T12:00:00Z")), "newest full report 2026-11-13 18:51 UTC, 10 days ago")

    def test_incomplete_names_date_url_missing_lines_and_warnings(self):
        self.assertEqual(ra.alerts(today() + [INCOMPLETE], at("2026-11-27T18:00:00Z")), [INCOMPLETE_LINE])

    def test_incomplete_without_warnings_says_none(self):
        rec = record("2026-11-27T17:02:11Z", 470, drop=("net_profit",))
        line, = ra.alerts(today() + [rec], at("2026-11-27T18:00:00Z"))
        self.assertIn("Core lines missing: net_profit. Warnings: none.", line)

    def test_older_partial_records_are_not_alerts(self):
        legacy = record("2026-02-20T15:00:00Z", 300, drop=tuple(CORE))
        self.assertEqual(ra.alerts([legacy] + today(), at("2026-11-24T12:00:00Z")), [])

    def test_untrusted_date_never_reaches_public_issue(self):
        records = today() + [INCOMPLETE]
        records[-2]["metrics_date"] = "2026-11-13 internal details"
        with patch.object(ra, "load_records", return_value=records), patch.object(ra, "sync_issue") as send, \
                patch("builtins.print") as output:
            self.assertEqual(ra.main(["issue"]), 2)
            send.assert_not_called()
            output.assert_called_once_with("the report store is unreadable")

    def test_overdue_gives_date_and_days(self):
        self.assertEqual(ra.alerts(today(), at(NOV13) + timedelta(days=17)), [OVERDUE_LINE])
        line, = ra.alerts(today(), at(NOV13) + timedelta(days=16, seconds=1))
        self.assertTrue(line.startswith("Overdue: 16 days since the newest full report, posted 2026-11-13 18:51 UTC"))

    def test_both_at_once(self):
        self.assertEqual(ra.alerts(today() + [INCOMPLETE], at(NOV13) + timedelta(days=17)), [INCOMPLETE_LINE, OVERDUE_LINE])

    def test_aware_now_is_read_as_utc(self):
        from datetime import timezone
        now = (at(NOV13) + timedelta(days=17)).replace(tzinfo=timezone.utc).astimezone(timezone(timedelta(hours=9)))
        self.assertEqual(ra.alerts(today(), now), [OVERDUE_LINE])

    def test_no_full_record_is_an_alert(self):
        self.assertEqual(ra.alerts([record(NOV13, 459, drop=("olp_pnl",))], at(NOV13)),
                         ["Incomplete: reports.json holds 1 report-like records and none is full."])

    def test_record_made_full_from_the_x_post_counts_as_full(self):
        def post(pid, when, lifetime):
            return {"id": pid, "time": when, "edited": False, "text": "\n".join([
                "**Metrics**", "* Total Volume Traded: $%dB" % pid, "* Current Dual-Sided OI: $1.54B",
                "* 2W Spreads Paid (Gross Revenue): $4,908,930", "* 2W Net Revenue: $3,208,936",
                "* 2W Rewards: ($217,813)", "* 2W Net Profit: $2,991,123", "* 2W Protocol Treasury Inflow: $981,786",
                "* 2W OLP PnL: $2,009,337", "* Lifetime OLP PnL: %s" % lifetime])}
        with tempfile.TemporaryDirectory() as tmp:
            store = Path(tmp)
            (store / "telegram").mkdir()
            posts = [post(445, OCT30, "$24,483,081"), post(459, NOV13, "")]   # Telegram printed the label, no figure
            (store / "telegram" / "posts.json").write_text(json.dumps({"channel": "variational_io", "posts": posts}))
            x = dict(post(459, "2026-11-13T19:02:44Z", "$26,492,418"), id="2121317860740063501",
                     url="https://x.com/variational_io/status/2121317860740063501")
            with patch.object(collect.xposts, "load", return_value=[]):
                alone = collect.collect(store)
            with patch.object(collect.xposts, "load", return_value=[x]):
                filled = collect.collect(store)
        # without the X post the Telegram record is not full, and that is an alert
        self.assertFalse(alone[-1]["full"])
        line, = ra.alerts(alone, at("2026-11-14T00:00:00Z"))
        self.assertIn("Core lines missing: lifetime_olp_pnl. Warnings: printed without a figure: lifetime_olp_pnl.", line)
        # the X post fills the figure: the record is full and nothing is reported
        self.assertTrue(filled[-1]["full"])
        self.assertEqual(filled[-1]["filled_from_x"], ["lifetime_olp_pnl"])
        self.assertEqual(ra.alerts(filled, at("2026-11-14T00:00:00Z")), [])


class DelayedReport(unittest.TestCase):
    HEADING = "The metrics included in this update are from 12/25/26.\n**Metrics (From 12/25/26)**"

    @staticmethod
    def post(i, stamp, heading):
        lines = [heading, "Total Volume Traded: $%dB" % (10 + i),
                 "2W Spreads Paid (Gross Revenue): $100,000", "2W Net Revenue: $60,000",
                 "2W Rewards: ($10,000)", "2W Net Profit: $50,000",
                 "2W Protocol Treasury Inflow: $20,000", "2W OLP PnL: $30,000",
                 "Lifetime OLP PnL: $%d" % (30000 * i)]
        return {"id": i, "time": stamp + "T16:51:28Z", "text": "\n".join(lines)}

    def reports(self, heading, xp=None, follow=False, day="2026-12-28", omit=False):
        posts = [self.post(1, "2026-12-11", "Metrics"), self.post(2, day, heading)]
        if omit:
            posts[1]["text"] = posts[1]["text"].replace("Gross Revenue", "unknown line")
        if follow:
            posts.append(self.post(3, "2027-01-08", "Metrics"))
        with patch.object(collect.telegram, "load", return_value={"posts": posts}), \
                patch.object(collect.xposts, "load", return_value=[xp] if xp else []):
            return collect.collect(Path("."))

    def test_cutoff_drives_current_and_next_window_without_lookahead(self):
        records = self.reports(self.HEADING, follow=True)
        self.assertNotIn("metrics_date", records[0])
        self.assertEqual(records[1]["metrics_date"], "2026-12-25")
        days = {d: 1 for d in spreads.period_days("2026-12-11", "2026-12-25")}
        f = financials.build(records[:2], days)
        self.assertEqual(financials.check(f), [])
        self.assertEqual(f["as_of"], "2026-12-28T16:51:28Z")
        self.assertEqual(f["olp_summary"]["lifetime_as_of"], "2026-12-25")
        self.assertEqual(f["periods"][-1]["treasury_inflow_onchain"], 14)
        full = financials.build(records)
        self.assertEqual(financials.check(full), [])
        for p, end in zip(full["periods"][1:], ["2026-12-25", "2027-01-08"]):
            self.assertEqual((p["end"], p["days"], p["volume"], p["spreads_bps"]), (end, 14, 10**9, 1))
        shares = spreads.shares_in_force(full["periods"])
        self.assertTrue(all(shares[d] == 0.2 for d in spreads.period_days("2026-12-11", "2027-01-08")))
        for when, end in [("2026-12-27", "2026-12-11"), ("2026-12-28", "2026-12-25")]:
            self.assertEqual(var.annual_revenue(full["periods"], when)[1], end)
        full["periods"][1]["published_at"] += " invalid"
        self.assertTrue(financials.check(full))

    def test_cross_check_and_later_evidence(self):
        xp = dict(self.post(2, "2026-12-29", "METRICS (FROM 12/25/26)"),
                  id="2137593724343660560", url="https://x.com/variational_io/status/2137593724343660560")
        self.assertIn(xp["id"], collect.xposts.STATUS_IDS)
        rows = self.reports(self.HEADING, xp)
        self.assertEqual(len(rows), 2)
        self.assertEqual(financials.build(rows)["as_of"], rows[-1]["published_at"])
        for rows in [self.reports("Metrics", xp), self.reports(self.HEADING, xp, omit=True)]:
            f = financials.build(rows)
            self.assertEqual(f["as_of"], xp["time"])
            self.assertEqual(var.annual_revenue(f["periods"], "2026-12-28")[1], "2026-12-11")
        self.assertFalse(self.reports("Metrics (From 12/24/26)", xp)[-1]["full"])
        earlier = dict(xp, time="2026-12-24T23:00:00Z", text=self.post(2, "2026-12-24", "Metrics")["text"])
        self.assertFalse(self.reports(self.HEADING, earlier, day="2026-12-26", omit=True)[-1]["full"])

    def test_ambiguous_dates_hold_only_the_candidate_until_corrected(self):
        for heading in ["Metrics", "Metrics (From 2/30/26)", "Metrics (From 12/29/26)",
                        "Metrics (From unknown)", "Metrics (From 12/23/26)",
                        self.HEADING.replace("12/25", "12/24", 1),
                        "The metrics included in this update are from 12/25/26. "
                        "The metrics included in this update are from 12/24/26."]:
            with self.subTest(heading=heading):
                rows = self.reports(heading)
                self.assertFalse(rows[-1]["full"])
                self.assertTrue(rows[-1]["date_issue"])
                self.assertEqual(financials.build(rows), financials.build(rows[:1]))
                alerts = ra.alerts(rows, at("2026-12-28T19:00:00Z"), public=True)
                self.assertIn("check the period dates", alerts[0])
                self.assertNotIn("https://", alerts[0])
        self.assertEqual(ra.alerts(self.reports(self.HEADING), at("2026-12-28T19:00:00Z")), [])
        gap = self.reports("Metrics", follow=True)
        self.assertFalse(gap[-1]["full"])
        self.assertIn("Restore the next consecutive", ra.alerts(gap, at("2027-01-09T00:00:00Z"))[0])
        self.assertTrue(self.reports(self.HEADING, follow=True)[-1]["full"])

    def test_gate_checks_both_clocks_and_the_volume_delta(self):
        rows = self.reports(self.HEADING)
        rows[0]["cumulative_volume"] = 100000000000.02
        rows[1]["cumulative_volume"] = 120000000000.11
        f = financials.build(rows)
        now = "2026-12-29T00:00:00Z"
        with tempfile.TemporaryDirectory() as tmp, patch.object(gate, "STORE", tmp), \
                patch.object(gate, "ONCHAIN_DATA", tmp):
            (Path(tmp) / "telegram").mkdir()
            for path, obj in [("reports.json", rows), ("telegram/posts.json", {"posts": []}),
                              ("telegram/state.json", {"checked_at": now})]:
                (Path(tmp) / path).write_text(json.dumps(obj))
            def status():
                result = gate.Report()
                gate.check_freshness(result, {"financials": f}, at(now))
                return next(s for _, k, s, _ in result.rows if k.startswith("reports parsed"))
            self.assertEqual(status(), "pass")
            p = f["periods"][-1]
            for field, bad in [("end", "2026-12-28"), ("start", "2026-12-14"),
                               ("published_at", now), ("volume", p["volume"] + 0.01)]:
                with patch.dict(p, {field: bad}):
                    self.assertEqual(status(), "fail")

    def test_only_explicit_metrics_dates_override_normal_cadence(self):
        for heading in ["Metrics (as of: 12/25/26)", "### Metrics (from 12/25/26)", "Metrics (Through 2026-12-25)",
                        "Metrics: as of 12/25/26", "Metrics – through 12/25/26",
                        "Welcome! The metrics included in this update are from 12/25/2026."]:
            self.assertEqual(self.reports(heading, day="2026-12-26")[-1]["metrics_date"], "2026-12-25")
        for d in ["2026-12-24", "2026-12-25", "2026-12-26"]:
            rec = self.reports("Next contest from 01/01/27.\nMetrics", day=d)[-1]
            self.assertTrue(rec["full"])
            self.assertNotIn("metrics_date", rec)

    def test_material_edit_controls_availability_but_later_wording_does_not(self):
        post = self.post(2, "2026-12-28", self.HEADING)
        post["revisions"] = [
            {"text": post["text"].replace("$100,000", ""), "seen_at": "2026-12-29T08:00:00Z"},
            {"text": post["text"] + "\nOther news", "seen_at": "2026-12-30T12:00:00Z"}]
        with patch.object(collect.telegram, "load", return_value={"posts": [post]}), \
                patch.object(collect.xposts, "load", return_value=[]):
            r, = collect.collect(Path("."))
        self.assertEqual(r["available_at"], "2026-12-29T08:00:00Z")


class Gate(unittest.TestCase):
    """The gate shows the alert as a warning in its freshness group and never as a blocking line."""

    def rows(self, records, now, alerts=None):
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, "telegram"))
            for name, doc in (("reports.json", records), ("telegram/posts.json", {"posts": []}),
                              ("telegram/state.json", {"checked_at": now})):
                with open(os.path.join(tmp, name), "w") as fh:
                    json.dump(doc, fh)
            rep = gate.Report()
            with patch.object(gate, "STORE", tmp), patch.object(gate, "ONCHAIN_DATA", os.path.join(tmp, "none")):
                if alerts:
                    with patch.object(gate, "load_report_alert", side_effect=alerts):
                        gate.check_freshness(rep, {}, at(now))
                else:
                    gate.check_freshness(rep, {}, at(now))
        return [r for r in rep.rows if r[1].startswith("operating update")]

    def test_no_alert_passes(self):
        (_, _, status, details), = self.rows(today(), "2026-11-24T12:00:00Z")
        self.assertEqual((status, details), ("pass", ["newest full report 2026-11-13 18:51 UTC, 10 days ago"]))

    def test_alerts_are_warnings(self):
        (section, _, status, details), = self.rows(today() + [INCOMPLETE], "2026-11-30T18:51:03Z")
        self.assertEqual((section, status, details), ("freshness", "warn", [INCOMPLETE_LINE, OVERDUE_LINE]))

    def test_a_check_that_cannot_run_is_still_only_a_warning(self):
        (_, _, status, details), = self.rows(today(), "2026-11-24T12:00:00Z", alerts=SyntaxError("invalid syntax"))
        self.assertEqual(status, "warn")
        self.assertIn("could not be judged: SyntaxError", details[0])


def check(diff, reported=6360000.0):
    """revenue_check.json whose latest closed period's daily sum differs from the reported figure by `diff`."""
    return {"as_of": "2026-12-04T00:00:00Z", "columns": ["start", "end", "reported", "daily_sum", "difference"],
            "rows": [["2026-10-30", "2026-11-13", 4908930, 4930000.0, 0.0043],
                     ["2026-11-13", "2026-11-27", reported, round(reported * (1 + diff), 2), diff]]}


class Reconcile(unittest.TestCase):
    """Overview's Gross revenue is the daily figure (4 Dec 2026): its sum over the latest closed period against the
    reported figure warns in the gate past 5% and opens the report-alert issue past 10%; it never blocks."""

    def gate_rows(self, doc):
        rep = gate.Report()
        with tempfile.TemporaryDirectory() as tmp, patch.object(gate, "STORE", tmp), patch.object(gate, "ONCHAIN_DATA", os.path.join(tmp, "none")):
            gate.check_freshness(rep, {"revenue_check": doc} if doc is not None else {}, at("2026-11-30T00:00:00Z"))
        return [(r[2], r[3]) for r in rep.rows if r[1].startswith("gross revenue, daily")]

    def test_within_five_percent_nothing(self):
        self.assertEqual(ra.reconcile(check(0.0074), ra.RECONCILE_WARN), [])
        self.assertEqual(ra.alerts(today(), at("2026-11-24T12:00:00Z"), check(0.0074)), [])
        self.assertEqual(self.gate_rows(check(0.0074)), [("pass", ["2026-11-13 to 2026-11-27: +0.74% (2 periods)"])])

    def test_past_five_percent_the_gate_warns_and_no_issue(self):
        line = ("Daily gross revenue: the period 2026-11-13 to 2026-11-27 adds up to 6,741,600.00 against 6,360,000.00 "
                "reported (+6.00%), past 5%.")
        self.assertEqual(ra.reconcile(check(0.06), ra.RECONCILE_WARN), [line])
        self.assertEqual(ra.alerts(today(), at("2026-11-24T12:00:00Z"), check(0.06)), [])
        self.assertEqual(self.gate_rows(check(0.06)), [("warn", [line])])

    def test_past_ten_percent_the_issue_too(self):
        lines = ra.alerts(today(), at("2026-11-24T12:00:00Z"), check(-0.12))
        self.assertEqual(lines, ["Daily gross revenue: the period 2026-11-13 to 2026-11-27 adds up to 5,596,800.00 against "
                                 "6,360,000.00 reported (-12.00%), past 10%."])
        self.assertEqual([st for st, _ in self.gate_rows(check(-0.12))], ["warn"])

    def test_a_missing_file_is_only_a_warning(self):
        self.assertEqual(self.gate_rows(None), [("warn", ["revenue_check.json is missing or has no closed period"])])
        self.assertEqual(ra.alerts(today(), at("2026-11-24T12:00:00Z"), None), [])


GH_STUB = r'''#!/usr/bin/python3
import json, os, sys
d = os.environ["GH_STUB_DIR"]
args = sys.argv[1:]
call = {"args": args}
if "--body-file" in args and args[args.index("--body-file") + 1] == "-":
    call["stdin"] = sys.stdin.read()
with open(os.path.join(d, "calls.jsonl"), "a") as fh:
    fh.write(json.dumps(call) + "\n")
if args[:2] == ["issue", "list"]:
    rc = int(open(os.path.join(d, "list_rc")).read()) if os.path.exists(os.path.join(d, "list_rc")) else 0
    if rc:
        sys.stderr.write("HTTP 502\n"); sys.exit(rc)
    sys.stdout.write(open(os.path.join(d, "list.json")).read())
elif args[:2] == ["issue", "create"]:
    print("https://github.com/variationalmonitor/variationalmonitor.github.io/issues/12")
'''


class Issue(unittest.TestCase):
    """`report_alert.py issue` against a fake gh on PATH that records its arguments."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        (self.dir / "bin").mkdir()
        gh = self.dir / "bin" / "gh"
        gh.write_text(GH_STUB)
        gh.chmod(0o755)
        self.store = self.dir / "store"
        self.store.mkdir()
        self.open_issues([])

    def tearDown(self):
        self.tmp.cleanup()

    def open_issues(self, issues):
        (self.dir / "list.json").write_text(json.dumps(issues))

    def run_issue(self, records, now):
        if records is not None:
            (self.store / "reports.json").write_text(json.dumps(records))
        env = dict(os.environ, PATH="%s%s%s" % (self.dir / "bin", os.pathsep, os.environ.get("PATH", "")),
                   GH_STUB_DIR=str(self.dir))
        env.pop("VM_STORE", None)
        res = subprocess.run([sys.executable, str(SCRIPT), "issue", "--store", str(self.store), "--now", now],
                             capture_output=True, text=True, env=env)
        log = self.dir / "calls.jsonl"
        calls = [json.loads(l) for l in log.read_text().splitlines()] if log.exists() else []
        return res, calls

    def verbs(self, calls):
        return [c["args"][:2] for c in calls]

    def test_first_alert_opens_the_issue_with_the_alert_text(self):
        res, calls = self.run_issue(today() + [INCOMPLETE], "2026-11-27T18:00:00Z")
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self.verbs(calls), [["issue", "list"], ["label", "create"], ["issue", "create"]])
        self.assertEqual(calls[0]["args"], ["issue", "list", "--label", "report-alert", "--state", "open",
                                            "--json", "number,body", "--limit", "20"])
        create = calls[2]
        self.assertEqual(create["args"][create["args"].index("--label") + 1], "report-alert")
        self.assertEqual(create["stdin"], PUBLIC_INCOMPLETE + "\n")
        for text in (create["stdin"], res.stdout, res.stderr):
            self.assertNotIn(NOT_READ, text)
            self.assertNotIn(INCOMPLETE["source_url"], text)

    def test_both_conditions_make_one_body(self):
        res, calls = self.run_issue(today() + [INCOMPLETE], "2026-11-30T18:51:03Z")
        self.assertEqual(calls[-1]["stdin"], PUBLIC_INCOMPLETE + "\n\n" + PUBLIC_OVERDUE + "\n")

    def test_body_unchanged_means_no_edit(self):
        # GitHub may hand the body back with CRLF line ends and without the final newline
        self.open_issues([{"number": 12, "body": (PUBLIC_INCOMPLETE + "\n\n" + PUBLIC_OVERDUE).replace("\n", "\r\n")}])
        res, calls = self.run_issue(today() + [INCOMPLETE], "2026-11-30T20:00:00Z")
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self.verbs(calls), [["issue", "list"]])

    def test_changed_text_edits_the_open_issue(self):
        self.open_issues([{"number": 12, "body": PUBLIC_INCOMPLETE + "\n"}])
        res, calls = self.run_issue(today() + [INCOMPLETE], "2026-11-30T18:51:03Z")
        self.assertEqual(self.verbs(calls), [["issue", "list"], ["issue", "edit"]])
        self.assertEqual(calls[1]["args"][:3], ["issue", "edit", "12"])
        self.assertEqual(calls[1]["stdin"], PUBLIC_INCOMPLETE + "\n\n" + PUBLIC_OVERDUE + "\n")

    def test_resolved_means_close(self):
        self.open_issues([{"number": 12, "body": PUBLIC_OVERDUE + "\n"}])
        nxt = record("2026-11-27T17:02:11Z", 470)
        res, calls = self.run_issue(today() + [nxt], "2026-11-27T18:00:00Z")
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self.verbs(calls), [["issue", "list"], ["issue", "close"]])
        self.assertEqual(calls[1]["args"][:4], ["issue", "close", "12", "--comment"])

    def test_nothing_open_and_nothing_to_report_is_one_listing(self):
        res, calls = self.run_issue(today(), "2026-11-24T12:00:00Z")
        self.assertEqual(res.returncode, 0)
        self.assertEqual(self.verbs(calls), [["issue", "list"]])

    def test_a_failed_listing_opens_nothing(self):
        (self.dir / "list_rc").write_text("1")
        res, calls = self.run_issue(today() + [INCOMPLETE], "2026-11-27T18:00:00Z")
        self.assertEqual(res.returncode, 1)
        self.assertEqual(self.verbs(calls), [["issue", "list"]])

    def test_an_unreadable_store_leaves_the_issue_alone(self):
        res, calls = self.run_issue(None, "2026-11-27T18:00:00Z")
        self.assertEqual(res.returncode, 2)
        self.assertIn("the report store is unreadable", res.stdout)
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
