"""publish.yml's permissions, per job and per step (audit S05, 5 Dec 2026): each write permission only in the job that
writes, the job token and each secret only in the steps that use them, and no checkout that leaves the token in a
clone's git config for the steps after it (npm ci, the builders and Chrome run third-party code). Read from the file:
the triggers, versions and inputs are not judged here. Branch protection is the owner's setting, outside the file."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from ci import archive

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github" / "workflows" / "publish.yml"
sys.path.insert(0, str(ROOT / "tests"))
import test_workflow_inputs as wi  # noqa: E402


def blocks(text):
    """{"<top>": {permissions}, job: {"permissions": {...}, "env": {...}, "steps": [{"name", "env": {...}, "with": {...}}]}}"""
    lines = text.split("\n")
    out, job, step, section, sub = {"<top>": {}}, None, None, None, None
    for line in lines:
        if not line.strip() or line.strip().startswith("#"):
            continue
        indent, t = len(line) - len(line.lstrip(" ")), line.strip()
        if indent == 0:
            section = t.rstrip(":").split(":")[0]
            job = None
            continue
        if section == "permissions" and indent == 2:
            k, _, v = t.partition(":")
            out["<top>"][k.strip()] = v.split("#")[0].strip()
        if section != "jobs":
            continue
        if indent == 2:
            job = t.rstrip(":")
            out[job] = {"permissions": None, "env": {}, "steps": []}
            sub = None
        elif indent == 4:
            sub = t.split(":")[0]
            if sub == "permissions":
                out[job]["permissions"] = {}
        elif indent == 6 and sub == "permissions":
            k, _, v = t.partition(":")
            out[job]["permissions"][k.strip()] = v.split("#")[0].strip()
        elif indent == 6 and sub == "env":
            k, _, v = t.partition(":")
            out[job]["env"][k.strip()] = v.strip()
        elif sub == "steps":
            if indent == 6 and t.startswith("- "):
                step = {"name": None, "env": {}, "with": {}}
                out[job]["steps"].append(step)
                t, indent = t[2:], 8
            if indent == 8:
                key, _, value = t.partition(":")
                step["_in"] = key
                if key == "name":
                    step["name"] = value.strip()
            elif indent == 10 and step.get("_in") in ("env", "with"):
                k, _, v = t.partition(":")
                step[step["_in"]][k.strip()] = v.strip()
    return out


W = blocks(WORKFLOW.read_text())


class Permissions(unittest.TestCase):
    def test_the_default_is_read_only_and_each_job_names_its_own(self):
        self.assertEqual(W["<top>"], {"contents": "read"})
        want = {"hosting": {"contents": "read"}, "build": {"contents": "read", "issues": "write", "id-token": "write"},
                "deploy": {"pages": "write", "id-token": "write"}, "cloudflare": {"contents": "read"}}
        self.assertEqual({j: W[j]["permissions"] for j in want}, want)
        self.assertEqual(sorted(j for j in W if j != "<top>"), sorted(want), "a new job declares its own permissions here")

    def test_the_job_token_reaches_only_the_steps_that_call_github(self):
        token = {(j, s["name"]) for j in W if j != "<top>" for s in W[j]["steps"]
                 if any("github.token" in v for v in s["env"].values())}
        self.assertEqual(token, {("build", "Open, update or close the gate issue"),
                                 ("build", "Open, update or close the report alert issue")})
        self.assertFalse(any("github.token" in v or "secrets." in v for j in W if j != "<top>" for v in W[j]["env"].values()),
                         "no token or secret at job level")

    def test_each_secret_only_where_it_is_used(self):
        where = {}
        for j in W:
            if j == "<top>":
                continue
            for s in W[j]["steps"]:
                for k, v in list(s["env"].items()) + list(s["with"].items()):
                    for name in re.findall(r"secrets\.([A-Z_]+)", v):
                        where.setdefault(name, set()).add(s["name"])
        self.assertEqual(where, {"VM_ARCHIVE_WRITE_TOKEN": {"Check out the private archive", "Save the private archive"},
                                 "VM_SUPPLIED_KEY": {"Build the data files", "Gate"},
                                 "CLOUDFLARE_API_TOKEN": {"Deploy to Cloudflare"},
                                 "CLOUDFLARE_ACCOUNT_ID": {"Deploy to Cloudflare"}})

    def test_no_checkout_keeps_the_token_in_a_clone(self):
        for j in W:
            if j == "<top>":
                continue
            for s in W[j]["steps"]:
                if s["name"] and s["name"] == "Check out the code":
                    self.assertEqual(s["with"].get("persist-credentials"), "false", "%s, %s" % (j, s["name"]))

    def test_archive_secrets_require_main_only_environment_and_public_raw_cache_is_absent(self):
        workflows = ROOT / ".github" / "workflows"
        for name in ("publish.yml", "tick.yml", "capture.yml", "restore.yml"):
            with self.subTest(name=name):
                text = (workflows / name).read_text()
                self.assertIn("environment: private-archive", text)
                self.assertIn("github.ref == 'refs/heads/main'", text)
                self.assertIn("python3 ci/archive.py clone .store", text)
                self.assertIn("python3 ci/archive.py run .store", text)
                self.assertNotIn("contents: write", text)
                self.assertNotIn("actions/cache/", text)
        self.assertIn("path: qa/out/public-report.md", WORKFLOW.read_text())

    def test_restore_only_exposes_oidc_to_backup_reads_and_writer_to_archive_operations(self):
        path = WORKFLOW.with_name("restore.yml")
        text = path.read_text()
        job = blocks(text)["restore"]
        self.assertEqual(job["permissions"], {"contents": "read", "id-token": "write"})
        self.assertNotIn("CLOUDFLARE_API_TOKEN", text)
        self.assertNotIn("CLOUDFLARE_ACCOUNT_ID", text)
        self.assertEqual(job["env"], {})
        writer_steps = {step["name"] for step in job["steps"] if "VM_ARCHIVE_WRITE_TOKEN" in step["env"]}
        self.assertEqual(writer_steps, {"Check out the private archive", "Restore what the recorder holds and the store lacks"})
        scripts = dict(wi.run_blocks(path))
        dry = scripts["Validate the Recorder's backups without saving"]
        self.assertTrue(any("--backup-reader --dry-run >" in line for line in dry))
        self.assertFalse(any("--commit" in line or "archive.py run" in line for line in dry))
        self.assertIn("--backup-reader --commit", scripts["Restore what the recorder holds and the store lacks"][0])

    def test_archive_http_header_is_scoped_and_not_written_to_the_checkout(self):
        env = archive.git_env(os.environ, "stand-in-token")
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run(["git", "init", "-q", tmp], check=True)
            for url, code in ((archive.URL + "/info/refs", 0),
                              ("https://github.com/variationalmonitor/variationalmonitor.github.io.git/info/refs", 1)):
                proc = subprocess.run(["git", "config", "--get-urlmatch", "http.extraHeader", url],
                                      cwd=tmp, env=env, capture_output=True, text=True)
                self.assertEqual(proc.returncode, code)
                self.assertEqual("eC1hY2Nlc3MtdG9rZW46c3RhbmQtaW4tdG9rZW4=" in proc.stdout, code == 0)
            self.assertNotIn("extraheader", (Path(tmp) / ".git" / "config").read_text())

    def test_private_archive_identity_and_visibility_must_both_match(self):
        expected = dict(id=archive.REPOSITORY_ID, private=True, visibility="private", full_name=archive.REPOSITORY)
        for doc, valid in ((expected, True), (dict(expected, private=False), False),
                           (dict(expected, visibility="internal"), False), (dict(expected, visibility="public"), False),
                           (dict(expected, visibility=None), False), (dict(expected, visibility=["private"]), False),
                           ({k: v for k, v in expected.items() if k != "visibility"}, False),
                           (dict(expected, id=1), False), (dict(expected, full_name="other/repository"), False),
                           (None, False)):
            with self.subTest(doc=doc):
                result = subprocess.CompletedProcess([], 0, "HTTP/2.0 200 OK\n\n" + json.dumps(doc), "")
                with patch.object(archive.subprocess, "run", return_value=result) as mocked:
                    if valid:
                        archive.require_private({}, "stand-in-token")
                    else:
                        with self.assertRaisesRegex(ValueError, "repository identity and visibility"):
                            archive.require_private({}, "stand-in-token")
                    self.assertEqual(mocked.call_args.kwargs["env"]["GH_TOKEN"], "stand-in-token")
                    self.assertEqual(mocked.call_count, 1)


if __name__ == "__main__":
    unittest.main()
