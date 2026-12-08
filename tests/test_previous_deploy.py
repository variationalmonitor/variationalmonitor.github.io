"""The history check against the previous deployment (ci/live.py fetch, qa/gate.py check_history) cannot pass by
comparing nothing: a deployed meta.json that cannot be read or is not a Variational Monitor build is an error, never a
first deployment (that is said by hand, qa/gate.py --first-deploy); a file the deployment's own indexes list and that
cannot be fetched is an error; a file the gate compares that the deployment did not serve is an error; and a comparison
of no series fails. The standby and hosting.py, which read the same meta.json, still tell an answer from no answer.
No network: every read of the site is a stub."""
import argparse
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def _load(name, path):
    saved = list(sys.path)
    try:
        spec = importlib.util.spec_from_file_location(name, path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    finally:
        sys.path[:] = saved


gate = _load("gate_prev", ROOT / "qa" / "gate.py")
live = _load("live_prev", ROOT / "ci" / "live.py")
hosting = _load("hosting_prev", ROOT / "ci" / "hosting.py")
sb = _load("standby_prev", ROOT / "ci" / "standby.py")

META = {"built_at": "2026-12-04T21:17:52Z", "code": "4bd9a8dee222", "data_as_of": "2026-12-04T21:00:00Z",
        "continuous_start": "2026-10-18", "stale_after_minutes": 120}
NOW = gate.dt.datetime(2026, 12, 4, 22, 0, 0)
VOL = {"dates": ["2026-12-01", "2026-12-02"], "total": [1.0, 2.0], "src": [0, 0], "sources": ["omni"]}


def write_site(folder, files):
    for name, doc in files.items():
        path = os.path.join(folder, name + ".json")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as fh:
            json.dump(doc, fh)


def history(previous, docs=None, first_deploy=False):
    rep = gate.Report()
    gate.check_history(rep, docs or {}, previous, [], NOW, first_deploy=first_deploy)
    return [(r[1], r[2], r[3]) for r in rep.rows if r[0] == "history"]


class LiveMeta(unittest.TestCase):
    def meta(self, status, body):
        with mock.patch.object(live, "get", return_value=(status, body)):
            return live.live_meta()

    def test_a_v2_build(self):
        self.assertEqual(self.meta(200, json.dumps(META).encode()), ("ok", META))

    def test_no_build_there(self):
        self.assertEqual(self.meta(404, b""), ("none", None))

    def test_an_answer_that_is_not_a_v2_meta_json_is_invalid_not_none(self):
        bad = [b"<html>an old site</html>", b"[]", json.dumps({"built_at": META["built_at"]}).encode(),
               json.dumps(dict(META, built_at="yesterday")).encode(), json.dumps(dict(META, continuous_start=None)).encode()]
        for body in bad:
            self.assertEqual(self.meta(200, body)[0], "invalid", body)

    def test_a_site_that_cannot_be_read(self):
        self.assertEqual(self.meta(0, b"timed out"), ("error", None))


class Fetch(unittest.TestCase):
    def fetch(self, answers, state=("ok", META, "")):
        def get(path, tries=3):
            if path in answers:
                return answers[path]
            if path == "market/index":
                return 200, json.dumps({"tickers": ["BTC-PERP"]}).encode()
            if path == "day/index":
                return 200, json.dumps({"first": "2026-12-01", "last": "2026-12-02"}).encode()
            return 200, b"{}"
        with tempfile.TemporaryDirectory() as out, mock.patch.object(live, "read_meta", return_value=state), \
                mock.patch.object(live, "get", side_effect=get), contextlib.redirect_stdout(io.StringIO()):
            live.fetch(argparse.Namespace(out=out))
            with open(os.path.join(out, "_status.json")) as fh:
                return json.load(fh)

    def test_everything_served(self):
        doc = self.fetch({})
        self.assertEqual((doc["state"], doc["errors"]), ("ok", []))
        self.assertIn("market/BTC-PERP", doc["fetched"])
        self.assertIn("day/2026-12-02", doc["fetched"])
        self.assertIn("rewards-depth", doc["fetched"])

    def test_unavailable_reward_history_is_a_fetch_error(self):
        doc = self.fetch({"rewards-depth": (0, b"timed out")})
        self.assertEqual(doc["state"], "error")
        self.assertIn("rewards-depth: timed out", doc["errors"])

    def test_a_market_the_deployed_index_lists_and_that_is_not_served_is_an_error(self):
        doc = self.fetch({"market/BTC-PERP": (404, b"")})
        self.assertEqual(doc["state"], "error")
        self.assertTrue(any(e.startswith("market/BTC-PERP: HTTP 404") for e in doc["errors"]), doc["errors"])

    def test_a_day_the_deployed_index_lists_and_that_is_not_served_is_an_error(self):
        doc = self.fetch({"day/2026-12-01": (404, b"")})
        self.assertEqual(doc["state"], "error")
        self.assertTrue(any(e.startswith("day/2026-12-01: HTTP 404") for e in doc["errors"]), doc["errors"])

    def test_an_index_that_is_missing_or_unreadable_is_an_error(self):
        for name in ("market/index", "day/index"):
            for answer in ((404, b""), (200, b"not json"), (200, b"[]")):
                doc = self.fetch({name: answer})
                self.assertEqual(doc["state"], "error", (name, answer))
                self.assertTrue(any(e.startswith(name + ":") for e in doc["errors"]), (name, answer, doc["errors"]))

    def test_no_build_or_an_invalid_one_is_written_as_it_is_and_fetches_nothing(self):
        for state in (("none", None, "meta.json answers HTTP 404"), ("invalid", None, "meta.json is not JSON")):
            doc = self.fetch({}, state=state)
            self.assertEqual((doc["state"], doc["fetched"], doc["why"]), (state[0], [], state[2]))


class History(unittest.TestCase):
    def test_no_build_deployed_is_an_error_unless_the_first_deployment_is_said_by_hand(self):
        for state in ("none", "invalid"):
            with tempfile.TemporaryDirectory() as prev:
                write_site(prev, {"_status": {"state": state, "base": "https://example.com", "why": "HTTP 404"}})
                [(name, status, details)] = history(prev)
                self.assertEqual(status, "fail", state)
                self.assertIn("--first-deploy", details[0])
                [(name, status, details)] = history(prev, first_deploy=True)
                self.assertEqual(status, "pass", state)
                self.assertIn("first deployment, said by hand", details[0])

    def test_the_first_deploy_flag_never_skips_a_site_that_has_a_build(self):
        with tempfile.TemporaryDirectory() as prev:
            write_site(prev, {"_status": {"state": "ok", "missing": []}, "volume_daily": VOL})
            new = dict(VOL, total=[1.0, 5.0])
            rows = history(prev, {"volume_daily": new}, first_deploy=True)
            self.assertEqual(rows[-1][1], "fail")

    def test_a_folder_without_its_status_file_is_an_error(self):
        with tempfile.TemporaryDirectory() as prev:
            write_site(prev, {"volume_daily": VOL})
            [(name, status, details)] = history(prev, {"volume_daily": VOL})
            self.assertEqual(status, "fail")
            self.assertIn("_status.json", details[0])

    def test_a_comparison_of_no_series_fails(self):
        with tempfile.TemporaryDirectory() as prev:
            write_site(prev, {"_status": {"state": "ok", "missing": []}})
            [(name, status, details)] = history(prev)
            self.assertEqual(status, "fail")
            self.assertTrue(any("no series was compared" in d for d in details), details)

    def test_a_compared_file_the_deployment_did_not_serve_fails(self):
        with tempfile.TemporaryDirectory() as prev:
            write_site(prev, {"_status": {"state": "ok", "missing": ["oi_daily", "events"]}, "volume_daily": VOL})
            [(name, status, details)] = history(prev, {"volume_daily": VOL})
            self.assertEqual(status, "fail")
            self.assertEqual([d for d in details if "oi_daily" in d],
                             ["oi_daily.json was not served by the previous deployment (HTTP 404), so its history was not "
                              "compared; if the file is new in this revision, give it a rule in HISTORY in a later push, "
                              "once a deployment serves it"])
            self.assertFalse(any("events" in d for d in details), "a file the gate does not compare is not required")

    def test_a_good_comparison_passes(self):
        with tempfile.TemporaryDirectory() as prev:
            write_site(prev, {"_status": {"state": "ok", "missing": []}, "volume_daily": VOL})
            rows = history(prev, {"volume_daily": VOL})
            self.assertEqual(rows[-1][1], "pass")
            self.assertRegex(rows[-1][2][0], r"^[1-9]\d* series compared across 1 files")

    def test_legacy_weekly_migration_and_following_publish(self):
        old = {"ledgerThrough": "2026-11-29", "rows": []}
        first = {"week": "2026-11-23", "through": "2026-11-29", "distinctWallets": 4}
        next_week = {"week": "2026-11-30", "through": "2026-12-06", "distinctWallets": 6}
        current = dict(old, ledgerThrough="2026-12-07", weeks=[first, next_week])
        with tempfile.TemporaryDirectory() as prev:
            status = {"state": "ok", "missing": []}
            new = {"volume_daily": VOL, "rewards-depth": current}
            for prior in (old, dict(old, weeks=[first])):
                with self.subTest(prior=prior):
                    write_site(prev, {"_status": status, "volume_daily": VOL, "rewards-depth": prior})
                    self.assertEqual(history(prev, new)[-1][1], "pass")

            for invalid in (None, [], [dict(first, distinctWallets=3)]):
                with self.subTest(invalid=invalid):
                    write_site(prev, {"_status": status, "volume_daily": VOL, "rewards-depth": dict(old, weeks=invalid)})
                    name, outcome, details = history(prev, new)[-1]
                    self.assertEqual(outcome, "fail", name)
                    self.assertTrue(any("rewards-depth" in d for d in details))

    def test_reward_history_must_be_served_on_later_publishes(self):
        with tempfile.TemporaryDirectory() as prev:
            write_site(prev, {"_status": {"state": "ok", "missing": ["rewards-depth"]}, "volume_daily": VOL})
            _, outcome, details = history(prev, {"volume_daily": VOL})[-1]
            self.assertEqual(outcome, "fail")
            self.assertTrue(any("rewards-depth.json was not served" in d for d in details))


class Readers(unittest.TestCase):
    def test_hosting_stops_cloudflare_on_an_address_with_no_build_or_an_invalid_one(self):
        for state in ("none", "invalid"):
            with self.assertRaises(hosting.HostingError, msg=state):
                hosting.route({"VM_HOST": "cloudflare", "VM_DOMAIN": "example.com"}, read=lambda url, s=state: s)
        self.assertEqual(hosting.route({"VM_HOST": "cloudflare", "VM_DOMAIN": "example.com"}, read=lambda url: "ok")["pages"], "0")

    def test_the_standby_counts_an_invalid_answer_as_an_answer(self):
        class S(sb.Standby):
            def __init__(self, state):
                self.fake = state

            def site(self):
                return self.fake, None

            def read_vars(self):
                return {}

            def gh_runs(self, workflow, timeout=45):
                return []

            def branch_stamp(self, boundary):
                return ""

        for state, answered in (("ok", True), ("none", True), ("invalid", True), ("error", False)):
            quiet, reasons, notes = S(state).assess(1764583200)
            self.assertEqual(not any("no internet" in r for r in reasons), answered, state)


if __name__ == "__main__":
    unittest.main()
