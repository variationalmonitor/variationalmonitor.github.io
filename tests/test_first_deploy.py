"""The history check reads one address, the run's own deploy target, and a first deployment there needs a person
(second review of 5 Dec 2026). Two cases the reviewer reproduced:

1. VM_HOST cloudflare, the domain's meta.json erring (or 404, or not a v2 build) while Pages still serves an older full
   build: the site address fell through to Pages, the gate compared with that days-old copy, and a +20% restatement of
   a settled day passed. Now the address is the domain's, whatever Pages holds: an error holds the deploy, as before
   the branch, and no build there stops the run until a person says it is a first deployment.
2. VM_HOST unset, Pages serving only the forwarder and the domain down or VM_DOMAIN removed: every run failed and no
   path could put a build on Pages. Now Publish run by hand with `first_deploy` checked gates with --first-deploy;
   nothing else sets it (a dispatch's own text never reaches a script: rule 8).
No network: every read of a site is a stub."""
import datetime as dt
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
import test_workflow_inputs as wi  # noqa: E402


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


hosting = _load("hosting_first", ROOT / "ci" / "hosting.py")
gate = _load("gate_first", ROOT / "qa" / "gate.py")
PAGES = hosting.PAGES_URL
NOW = dt.datetime(2026, 12, 5, 10, 0, 0)
DATES = ["2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24"]


def volume(total):
    return {"dates": DATES, "total": total, "src": [0] * len(DATES), "sources": ["omni"]}


DEPLOYED = volume([100.0, 100.0, 100.0, 100.0, 100.0])      # what the domain serves: the previous deployment
RESTATED = volume([100.0, 120.0, 100.0, 100.0, 100.0])      # this build: 21 Nov, a settled day, +20%
OLD_COPY = volume([100.0, 120.0, 100.0, 100.0])             # an older full build left on Pages (it never saw 24 Nov)


def history_for(site, sites):
    """The gate's history row for what ci/live.py fetch would write when reading `site` from {url: (state, files)}."""
    state, files = sites[site]
    with tempfile.TemporaryDirectory() as prev:
        status = {"state": state, "base": site, "missing": [], "errors": ["meta.json: HTTP 503"] if state == "error" else []}
        if state in ("none", "invalid"):
            status["why"] = "meta.json answers HTTP 404"
        for name, doc in dict(files, _status=status).items():
            with open(os.path.join(prev, name + ".json"), "w") as fh:
                json.dump(doc, fh)
        rep = gate.Report()
        gate.check_history(rep, {"volume_daily": RESTATED}, prev, [], NOW)
        return rep.rows[-1][2], rep.rows[-1][3]


class OneAddress(unittest.TestCase):
    def test_a_restatement_never_passes_against_an_old_copy_on_pages(self):
        for domain_state in ("error", "none", "invalid"):
            sites = {PAGES: ("ok", {"volume_daily": OLD_COPY}), "https://example.com": (domain_state, {})}
            read = lambda url: sites[url][0]
            env = {"VM_HOST": "cloudflare", "VM_DOMAIN": "example.com"}
            try:
                site = hosting.route(env, read=read)["site_url"]
            except hosting.HostingError:
                continue                                    # the run stops before anything is built or deployed
            self.assertEqual(site, "https://example.com", domain_state)
            self.assertEqual(history_for(site, sites)[0], "fail", domain_state)

    def test_the_gate_reads_the_deploy_target_only(self):
        read = lambda url: "ok"
        self.assertEqual(hosting.route({}, read=read)["site_url"], PAGES)
        self.assertEqual(hosting.route({"VM_DOMAIN": "example.com"}, read=read)["site_url"], PAGES)
        self.assertEqual(hosting.route({"VM_HOST": "both", "VM_DOMAIN": "example.com"}, read=read)["site_url"], PAGES)
        self.assertEqual(hosting.route({"VM_HOST": "cloudflare", "VM_DOMAIN": "example.com"}, read=read)["site_url"],
                         "https://example.com")
        seen = []
        hosting.route({"VM_HOST": "both", "VM_DOMAIN": "example.com"}, read=lambda url: seen.append(url) or "none")
        self.assertEqual(seen, [], "both reads no address: the gate reads Pages, as before the branch")

    def test_an_error_at_the_target_holds_the_deploy(self):
        sites = {"https://example.com": ("error", {})}
        site = hosting.route({"VM_HOST": "cloudflare", "VM_DOMAIN": "example.com"}, read=lambda url: "error")["site_url"]
        self.assertEqual(history_for(site, sites)[0], "fail")

    def test_cloudflare_with_no_build_at_the_domain_stops_unless_a_person_runs_a_first_deployment(self):
        env = {"VM_HOST": "cloudflare", "VM_DOMAIN": "example.com"}
        for state in ("none", "invalid"):
            with self.assertRaises(hosting.HostingError) as caught:
                hosting.route(env, read=lambda url, state=state: state)
            self.assertIn("first_deploy", str(caught.exception))
            self.assertNotIn("set VM_HOST to both", str(caught.exception))
            for event in ("schedule", "push", "workflow_dispatch"):
                if event != "workflow_dispatch":
                    with self.assertRaises(hosting.HostingError):
                        hosting.route(dict(env, EVENT=event, FIRST_DEPLOY="true"), read=lambda url, state=state: state)
            r = hosting.route(dict(env, EVENT="workflow_dispatch", FIRST_DEPLOY="true"), read=lambda url, state=state: state)
            self.assertEqual(r["site_url"], "https://example.com")


class AWayThrough(unittest.TestCase):
    def first(self, event, value):
        body = wi.script_of("Gate")
        line = next(l for l in body if l.startswith("case \"$EVENT:$FIRST_DEPLOY\""))
        out, ran, left = wi.bash("first=()\n" + line + "\nprintf '%s' \"${first[@]}\"", EVENT=event, FIRST_DEPLOY=value)
        return out, ran, left

    def test_publish_by_hand_with_first_deploy_checked_gates_with_the_flag(self):
        self.assertEqual(self.first("workflow_dispatch", "true")[:2], ("--first-deploy", False))
        body = "\n".join(wi.script_of("Gate"))
        self.assertIn('python3 qa/gate.py --previous qa/out/previous "${first[@]}"', body)

    def test_nothing_else_sets_it(self):
        for event, value in (("workflow_dispatch", "false"), ("workflow_dispatch", ""), ("schedule", "true"), ("push", "true"),
                             ("workflow_dispatch", "TRUE"), ("workflow_dispatch", "true "), ("workflow_dispatch", "1")):
            self.assertEqual(self.first(event, value)[:2], ("", False), (event, value))
        for value in wi.HOSTILE:
            self.assertEqual(self.first("workflow_dispatch", value), ("", False, []), repr(value))

    def test_the_input_is_a_boolean_that_defaults_false_and_reaches_scripts_only_through_env(self):
        text = (ROOT / ".github" / "workflows" / "publish.yml").read_text()
        block = text[text.index("      first_deploy:"):text.index("  schedule:")]
        self.assertIn("type: boolean", block)
        self.assertIn("default: false", block)
        self.assertEqual(text.count("${{ inputs.first_deploy }}"), 2, "the Gate step's env and the route step's env")

    def test_unset_with_pages_on_the_forwarder_and_no_domain_has_a_way_through(self):
        site = hosting.route({}, read=lambda url: "none")["site_url"]
        self.assertEqual(site, PAGES)
        with tempfile.TemporaryDirectory() as prev:
            with open(os.path.join(prev, "_status.json"), "w") as fh:
                json.dump({"state": "none", "base": site, "why": "meta.json answers HTTP 404"}, fh)
            rep = gate.Report()
            gate.check_history(rep, {}, prev, [], NOW)
            self.assertEqual(rep.rows[-1][2], "fail")
            self.assertIn("first_deploy", rep.rows[-1][3][0], "the message says what a person does")
            rep = gate.Report()
            gate.check_history(rep, {}, prev, [], NOW, first_deploy=True)
            self.assertEqual(rep.rows[-1][2], "pass")


if __name__ == "__main__":
    unittest.main()
