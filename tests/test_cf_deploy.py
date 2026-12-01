"""The Cloudflare deploy (ci/cf_deploy.py) against a stand-in wrangler: the site always goes out, the store copy rides
along only when it is small, goes second when it is large or new, and a store problem is a warning, never a failure."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import types
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("cf_deploy_under_test", ROOT / "ci" / "cf_deploy.py")
cf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cf)

# The stand-in: logs its arguments and whether the assets folder carries the store copy, prints a line with an e-mail
# address (as wrangler may on an authentication error), and exits with the next code in plan.json.
FAKE = r'''#!%s
import json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
args = sys.argv[1:]
folder = args[args.index("--assets") + 1]
with open(os.path.join(here, "calls.jsonl"), "a") as fh:
    fh.write(json.dumps({"args": args, "store": os.path.isfile(os.path.join(folder, "store", "manifest.json")),
                         "files": sum(len(f) for _, _, f in os.walk(folder))}) + "\n")
plan_path = os.path.join(here, "plan.json")
with open(plan_path) as fh:
    plan = json.load(fh)
code = plan.pop(0) if plan else 0
with open(plan_path, "w") as fh:
    json.dump(plan, fh)
print("Authentication error, logged in as someone@example.com")
sys.exit(code)
''' % sys.executable


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data)


class DeployTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.site = root / "site"
        write(self.site / "index.html", "<!doctype html>")
        write(self.site / "data" / "meta.json", "{}")
        self.store = root / "store"
        write(self.store / "reports.json", '{"reports": []}')
        write(self.store / "days" / "2026-11-29.json", "{}")
        self.bin = root / "bin"
        self.bin.mkdir()
        self.wrangler = self.bin / "wrangler"
        self.wrangler.write_text(FAKE)
        self.wrangler.chmod(self.wrangler.stat().st_mode | stat.S_IEXEC)
        env = {"CLOUDFLARE_API_TOKEN": "t", "CLOUDFLARE_ACCOUNT_ID": "a"}
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.tmp.cleanup)

    def run_deploy(self, plan, live="same", store=True, dry=False, login=None):
        (self.bin / "plan.json").write_text(json.dumps(plan))
        args = types.SimpleNamespace(site=str(self.site), domain="example.com", store=str(self.store) if store else "",
                                     message="publish run 1", dry_run=dry, wrangler=str(self.wrangler),
                                     config=str(ROOT / "hosting" / "wrangler.toml"))
        if login is not None:
            args.login = login

        def fetch_live(domain):
            self.assertEqual(domain, "example.com")
            if live == "same":     # the live copy already holds these files: nothing to upload
                return json.loads((self.site / "store" / "manifest.json").read_text())
            return live

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cf.deploy(args, fetch_live=fetch_live)
        calls_path = self.bin / "calls.jsonl"
        calls = [json.loads(line) for line in calls_path.read_text().splitlines()] if calls_path.exists() else []
        return code, calls, out.getvalue()

    def test_a_small_store_change_rides_along_in_one_deploy(self):
        code, calls, out = self.run_deploy([0])
        self.assertEqual(code, 0)
        self.assertEqual([c["store"] for c in calls], [True])
        args = calls[0]["args"]
        self.assertEqual(args[:2], ["deploy", "--config"])
        self.assertEqual(args[args.index("--assets") + 1], str(self.site))
        self.assertEqual(args[args.index("--domain") + 1], "example.com")
        self.assertEqual(args[args.index("--message") + 1], "publish run 1")
        self.assertNotIn("--dry-run", args)

    def test_no_live_copy_deploys_the_site_first_then_the_store(self):
        code, calls, out = self.run_deploy([0, 0], live=None)
        self.assertEqual(code, 0)
        self.assertEqual([c["store"] for c in calls], [False, True])
        self.assertEqual(calls[0]["files"], 2)          # exactly the Pages folder
        self.assertTrue((self.site / "store" / "manifest.json").is_file())

    def test_a_large_store_change_also_goes_second(self):
        with mock.patch.object(cf, "INLINE_LIMIT", 1):
            code, calls, _ = self.run_deploy([0, 0], live={"files": []})
        self.assertEqual([c["store"] for c in calls], [False, True])

    def test_a_failed_deploy_with_the_store_is_retried_without_it_and_is_only_a_warning(self):
        code, calls, out = self.run_deploy([1, 0])
        self.assertEqual(code, 0)
        self.assertEqual([c["store"] for c in calls], [True, False])
        self.assertIn("::warning", out)

    def test_the_site_failing_alone_is_a_failure(self):
        code, calls, out = self.run_deploy([1, 1])
        self.assertEqual(code, 1)
        code, calls, out = self.run_deploy([1], live=None)
        self.assertEqual(code, 1)

    def test_the_store_failing_after_the_site_went_out_is_a_warning(self):
        code, calls, out = self.run_deploy([0, 1], live=None)
        self.assertEqual(code, 0)
        self.assertEqual([c["store"] for c in calls], [False, True])
        self.assertIn("::warning title=Cloudflare deploy::the site is deployed but its store copy is not", out)

    def test_a_store_that_cannot_be_packed_means_the_site_alone(self):
        write(self.store / "manifest.json", "{}")       # clashes with the copy's manifest
        code, calls, out = self.run_deploy([0])
        self.assertEqual(code, 0)
        self.assertEqual([c["store"] for c in calls], [False])
        self.assertFalse((self.site / "store").exists())
        self.assertIn("the store copy was left out of this deploy", out)

    def test_without_a_store_checkout_the_site_goes_out_alone(self):
        code, calls, _ = self.run_deploy([0], store=False)
        self.assertEqual((code, [c["store"] for c in calls]), (0, [False]))

    def test_wrangler_output_never_shows_an_email_address(self):
        _, _, out = self.run_deploy([0])
        self.assertNotIn("someone@example.com", out)
        self.assertIn("[e-mail hidden]", out)

    def test_missing_secrets_or_an_unbuilt_folder_fail_before_wrangler_runs(self):
        with mock.patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": ""}):
            code, calls, out = self.run_deploy([0])
        self.assertEqual((code, calls), (1, []))
        self.assertIn("CLOUDFLARE_API_TOKEN is not set", out)
        (self.site / "data" / "meta.json").unlink()
        code, calls, _ = self.run_deploy([0])
        self.assertEqual((code, calls), (1, []))

    def test_login_deploys_without_a_token(self):
        # the standby on the owner's Mac: wrangler's own login, the account id from `wrangler whoami`
        with mock.patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": ""}):
            code, calls, _ = self.run_deploy([0], login=True)
        self.assertEqual((code, [c["store"] for c in calls]), (0, [True]))

    def test_login_still_needs_the_account(self):
        with mock.patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": "", "CLOUDFLARE_ACCOUNT_ID": ""}):
            code, calls, out = self.run_deploy([0], login=True)
        self.assertEqual((code, calls), (1, []))
        self.assertIn("CLOUDFLARE_ACCOUNT_ID is not set (from `wrangler whoami`)", out)

    def test_login_refuses_while_a_token_is_set(self):
        code, calls, out = self.run_deploy([0], login=True)       # setUp sets CLOUDFLARE_API_TOKEN
        self.assertEqual((code, calls), (1, []))
        self.assertIn("CLOUDFLARE_API_TOKEN must not be set", out)

    def test_dry_run_needs_no_secrets_and_passes_dry_run(self):
        with mock.patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": "", "CLOUDFLARE_ACCOUNT_ID": ""}):
            code, calls, _ = self.run_deploy([0, 0], dry=True)
        self.assertEqual(code, 0)
        self.assertTrue(all("--dry-run" in c["args"] for c in calls))

    def test_a_hung_wrangler_is_killed_at_its_timeout(self):
        self.wrangler.write_text("#!/bin/sh\nsleep 30\n")
        args = types.SimpleNamespace(wrangler=str(self.wrangler), config="x")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            ok = cf.wrangler(args, str(self.site), "example.com", "", 1, False, "site")
        self.assertFalse(ok)
        self.assertIn("timed out", out.getvalue())


if __name__ == "__main__":
    unittest.main()
