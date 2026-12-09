"""The generated site package is validated before the Cloudflare upload."""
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

    def run_deploy(self, plan, dry=False, login=None):
        (self.bin / "plan.json").write_text(json.dumps(plan))
        args = types.SimpleNamespace(site=str(self.site), domain="example.com",
                                     message="publish run 1", dry_run=dry, wrangler=str(self.wrangler),
                                     config=str(ROOT / "hosting" / "wrangler.toml"))
        if login is not None:
            args.login = login

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cf.deploy(args)
        calls_path = self.bin / "calls.jsonl"
        calls = [json.loads(line) for line in calls_path.read_text().splitlines()] if calls_path.exists() else []
        return code, calls, out.getvalue()

    def test_the_public_site_goes_out_in_one_deploy(self):
        code, calls, out = self.run_deploy([0])
        self.assertEqual(code, 0)
        self.assertEqual([c["store"] for c in calls], [False])
        args = calls[0]["args"]
        self.assertEqual(args[:2], ["deploy", "--config"])
        self.assertEqual(args[args.index("--assets") + 1], str(self.site))
        self.assertEqual(args[args.index("--domain") + 1], "example.com")
        self.assertEqual(args[args.index("--message") + 1], "publish run 1")
        self.assertNotIn("--dry-run", args)

    def test_a_failed_site_deploy_is_a_failure(self):
        code, calls, _ = self.run_deploy([1, 0])
        self.assertEqual(code, 1)
        self.assertEqual(len(calls), 1)

    def test_a_store_copy_or_raw_checkpoint_never_reaches_wrangler(self):
        for rel in ("store/manifest.json", ".store/snapshots/a.json", "data/anchors.bin", "data/coingecko/a.json"):
            with self.subTest(rel=rel):
                path = self.site / rel
                write(path, "raw")
                code, calls, out = self.run_deploy([0])
                self.assertEqual((code, calls), (1, []))
                self.assertIn("private or unsupported path", out)
                path.unlink()
                if path.parent != self.site / "data":
                    path.parent.rmdir()
                if (self.site / ".store").is_dir():
                    (self.site / ".store").rmdir()

    def test_symlinks_never_reach_wrangler(self):
        (self.site / "data" / "external.json").symlink_to(self.site / "index.html")
        code, calls, _ = self.run_deploy([0])
        self.assertEqual((code, calls), (1, []))

    def test_only_intended_data_paths_and_contents_reach_wrangler(self):
        write(self.site / "data" / "market_detail.csv", "raw,source,columns\n")
        code, calls, out = self.run_deploy([0])
        self.assertEqual((code, calls), (1, []))
        self.assertIn("unrecognized data output", out)
        (self.site / "data" / "market_detail.csv").unlink()
        # A valid public path alone cannot grant permission to release a secret file's contents.
        write(self.site / "data" / "omni-points-history.csv", "f" * 64 + "\n")
        code, calls, out = self.run_deploy([0])
        self.assertEqual((code, calls), (1, []))
        self.assertIn("confidential input", out)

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
        self.assertEqual((code, [c["store"] for c in calls]), (0, [False]))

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
