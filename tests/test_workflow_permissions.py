"""publish.yml's permissions, per job and per step (audit S05, 5 Dec 2026): each write permission only in the job that
writes, the job token and each secret only in the steps that use them, and no checkout that leaves the token in a
clone's git config for the steps after it (npm ci, the builders and Chrome run third-party code). Read from the file:
the triggers, versions and inputs are not judged here. Branch protection is the owner's setting, outside the file."""
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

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
        want = {"hosting": {"contents": "read"}, "build": {"contents": "write", "issues": "write", "id-token": "write"},
                "deploy": {"pages": "write", "id-token": "write"}, "cloudflare": {"contents": "read"}}
        self.assertEqual({j: W[j]["permissions"] for j in want}, want)
        self.assertEqual(sorted(j for j in W if j != "<top>"), sorted(want), "a new job declares its own permissions here")

    def test_the_job_token_reaches_only_the_steps_that_call_github(self):
        token = {(j, s["name"]) for j in W if j != "<top>" for s in W[j]["steps"]
                 if any("github.token" in v for v in s["env"].values())}
        self.assertEqual(token, {("build", "Open, update or close the gate issue"),
                                 ("build", "Open, update or close the report alert issue"),
                                 ("build", "Save the store to the data branch")})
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
        self.assertEqual(where, {"VM_SUPPLIED_KEY": {"Build the data files", "Gate"},
                                 "CLOUDFLARE_API_TOKEN": {"Deploy to Cloudflare"},
                                 "CLOUDFLARE_ACCOUNT_ID": {"Deploy to Cloudflare"}})

    def test_no_checkout_keeps_the_token_in_a_clone(self):
        for j in W:
            if j == "<top>" or j == "hosting":
                continue
            for s in W[j]["steps"]:
                if s["name"] and s["name"].startswith("Check out"):
                    self.assertEqual(s["with"].get("persist-credentials"), "false", "%s, %s" % (j, s["name"]))

    def test_the_store_push_authenticates_in_its_own_step_and_masks_the_header(self):
        body = wi.script_of("Save the store to the data branch")
        text = "\n".join(body)
        self.assertIn('echo "::add-mask::$auth"', text)
        self.assertIn("GIT_CONFIG_KEY_0=http.https://github.com/.extraheader", text)
        self.assertLess(text.index("::add-mask::"), text.index("commit-push"))
        # the header is git's environment for this step only: nothing is written to a git config file
        self.assertNotIn("git config", text)
        self.assertNotIn("remote set-url", text)

    def test_the_header_is_what_git_sends_and_nothing_is_written(self):
        body = wi.script_of("Save the store to the data branch")
        a = next(i for i, l in enumerate(body) if l.startswith("auth="))
        b = next(i for i, l in enumerate(body) if l.startswith("export GIT_CONFIG_COUNT"))
        script = "\n".join(body[a:b + 1]) + "\ngit config --get http.https://github.com/.extraheader"
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run(["git", "init", "-q", tmp], check=True)
            out = subprocess.run(["bash", "-c", script], cwd=tmp, env=dict(os.environ, GH_TOKEN="stand-in-token"),
                                 capture_output=True, text=True, check=True).stdout.strip().splitlines()
            self.assertEqual(out[-1], "AUTHORIZATION: basic eC1hY2Nlc3MtdG9rZW46c3RhbmQtaW4tdG9rZW4=")
            with open(os.path.join(tmp, ".git", "config")) as fh:
                self.assertNotIn("extraheader", fh.read())


if __name__ == "__main__":
    unittest.main()
