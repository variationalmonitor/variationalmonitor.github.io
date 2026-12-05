"""An hourly publish leaves the layout-shift check out only for code that passed the push's full page check (audit B13):
ci/full_check.py's fingerprint, its record in the store, and publish.yml's Gate step, whose decision is run here in bash
with the record present and absent. The standby decides the same way (tests/test_standby.py). No network."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("full_check_under_test", ROOT / "ci" / "full_check.py")
fc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fc)
sys.path.insert(0, str(ROOT / "tests"))
import test_workflow_inputs as wi  # noqa: E402  (run_blocks, the Gate step's script)


def repo(folder):
    git = lambda *a: subprocess.run(["git", "-C", folder] + list(a), check=True, capture_output=True, text=True).stdout
    git("init", "-q", "-b", "main")
    for rel in ("site/index.html", "pipeline/build.py", "qa/gate.py", "ci/live.py", ".github/workflows/publish.yml", "AGENTS.md"):
        p = Path(folder) / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(rel)
    git("add", "-A")
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "one")

    def change(rel, text):
        (Path(folder) / rel).write_text(text)
        git("add", "-A")
        git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "change " + rel)
    return change


class Fingerprint(unittest.TestCase):
    def test_it_names_what_a_publishing_push_may_touch_and_nothing_else(self):
        with tempfile.TemporaryDirectory() as code:
            change = repo(code)
            first = fc.fingerprint(code)
            self.assertRegex(first, r"^[0-9a-f]{12}$")
            change("AGENTS.md", "notes")
            self.assertEqual(fc.fingerprint(code), first, "a change outside publish.yml's paths keeps it")
            (Path(code) / "site" / "data.json").write_text("{}")
            self.assertEqual(fc.fingerprint(code), first, "files git does not track do not count")
            seen = {first}
            for rel in ("site/index.html", "pipeline/build.py", "qa/gate.py", "ci/live.py", ".github/workflows/publish.yml"):
                change(rel, rel + " v2")
                fp = fc.fingerprint(code)
                self.assertNotIn(fp, seen, rel)
                seen.add(fp)

    def test_no_checkout_no_fingerprint_never_passed(self):
        with tempfile.TemporaryDirectory() as code, tempfile.TemporaryDirectory() as store:
            self.assertIsNone(fc.fingerprint(code))
            self.assertEqual(fc.passed(store, code)[0], False)
            self.assertIsNone(fc.record(store, code))


class Record(unittest.TestCase):
    def test_passed_after_record_only_for_that_code(self):
        with tempfile.TemporaryDirectory() as code, tempfile.TemporaryDirectory() as store:
            change = repo(code)
            self.assertEqual(fc.passed(store, code)[0], False)
            fp = fc.record(store, code)
            ok, why = fc.passed(store, code)
            self.assertTrue(ok)
            self.assertIn(fp, why)
            change("site/index.html", "a revision whose push check failed")
            self.assertEqual(fc.passed(store, code)[0], False)

    def test_a_broken_record_is_no_pass_and_the_record_keeps_the_last_passes(self):
        with tempfile.TemporaryDirectory() as code, tempfile.TemporaryDirectory() as store:
            change = repo(code)
            os.makedirs(os.path.join(store, "checks"))
            with open(os.path.join(store, fc.RECORD), "w") as fh:
                fh.write("{not json")
            self.assertEqual(fc.passed(store, code)[0], False)
            for i in range(fc.KEEP + 3):
                change("qa/gate.py", "v%d" % i)
                fc.record(store, code)
            with open(os.path.join(store, fc.RECORD)) as fh:
                passes = json.load(fh)["passes"]
            self.assertEqual(len(passes), fc.KEEP)
            self.assertEqual(passes[-1]["code"], fc.fingerprint(code))


class GateStep(unittest.TestCase):
    """publish.yml's Gate step: its case statement and the line after the gate, run in bash with ci/full_check.py
    replaced by a stand-in that answers as the store would."""

    def decide(self, event, reason, recorded):
        body = wi.script_of("Gate")
        a, b = next(i for i, l in enumerate(body) if l.startswith('case "$EVENT:$REASON"')), next(i for i, l in enumerate(body) if l == "esac")
        stub = "mkdir -p ci; printf 'import sys\\nsys.exit(%d if sys.argv[1] == \"passed\" else 0)\\n' > ci/full_check.py\n" % (0 if recorded else 1)
        out, ran, _ = wi.bash(stub + "\n".join(body[a:b + 1]) + "\nprintf '%s' \"$SHIFT\"", EVENT=event, REASON=reason)
        return out, ran

    def test_an_hourly_run_leaves_the_check_out_only_for_code_with_a_recorded_pass(self):
        for event, reason in (("workflow_dispatch", "hourly"), ("workflow_dispatch", "report"), ("schedule", "")):
            self.assertEqual(self.decide(event, reason, recorded=True), (" --no-shift", False), (event, reason))
            self.assertEqual(self.decide(event, reason, recorded=False), ("", False), (event, reason))

    def test_a_push_and_a_run_by_hand_always_run_it(self):
        for event, reason in (("push", ""), ("workflow_dispatch", "manual"), ("workflow_dispatch", "")):
            for recorded in (True, False):
                self.assertEqual(self.decide(event, reason, recorded), ("", False), (event, reason, recorded))

    def test_a_full_pass_is_recorded_and_a_failed_record_never_fails_the_step(self):
        body = wi.script_of("Gate")
        line = next(l for l in body if "full_check.py record" in l)
        self.assertTrue(line.startswith('if [ -z "$SHIFT" ]; then'), line)
        self.assertIn("||", line, "a record that cannot be written warns; the gate's pass stands")
        gate = next(i for i, l in enumerate(body) if l.startswith("python3 qa/gate.py"))
        self.assertGreater(body.index(line), gate, "recorded only after the gate passed (bash -e stops on its failure)")


if __name__ == "__main__":
    unittest.main()
