"""A workflow never pastes text a caller chooses into a step's script (the outside audit of 4 Dec 2026, S01).

A dispatch's `reason` is free text from whoever may start publish.yml. Pasted into a `run:` block it becomes part of the
script, in a step that holds the key of the supplied file and in a job that may write the repository. It now reaches the
shell as a quoted variable. This holds the rule for every workflow, and the two steps' behaviour for the reasons the
capture loop and a person give.
"""
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = sorted((ROOT / ".github" / "workflows").glob("*.yml"))
# what a caller controls: a dispatch's inputs and the event's payload (titles, messages, branch names)
CALLER = re.compile(r"\$\{\{[^}]*(\binputs\.|\bgithub\.event\.|\bgithub\.head_ref\b|\bgithub\.ref_name\b)[^}]*\}\}")


def run_blocks(path):
    """[(step name, [script lines])] for every `run:` of a workflow file, by indentation (the files use two spaces)."""
    lines, out, name, i = path.read_text().split("\n"), [], None, 0
    while i < len(lines):
        text, indent = lines[i].strip(), len(lines[i]) - len(lines[i].lstrip(" "))
        if text.startswith("- name:"):
            name = text[len("- name:"):].strip()
        elif text.startswith("name:") and indent >= 8:
            name = text[len("name:"):].strip()
        if text.startswith("run:"):
            value = text[len("run:"):].strip()
            if value in ("|", "|-", ">", ">-"):
                body, j = [], i + 1
                while j < len(lines) and (not lines[j].strip() or len(lines[j]) - len(lines[j].lstrip(" ")) > indent):
                    body.append(lines[j].strip())
                    j += 1
                out.append((name, body))
                i = j
                continue
            out.append((name, [value]))
        i += 1
    return out


def script_of(step):
    for name, body in run_blocks(ROOT / ".github" / "workflows" / "publish.yml"):
        if name == step:
            return body
    raise AssertionError("publish.yml has no step named %r" % step)


def bash(script, **env):
    with tempfile.TemporaryDirectory() as tmp:
        canary = os.path.join(tmp, "ran")
        full = dict(os.environ, CANARY=canary, **env)
        proc = subprocess.run(["bash", "-c", script], env=full, cwd=tmp, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              universal_newlines=True, timeout=20)
        return proc.stdout, os.path.exists(canary), os.listdir(tmp)


# reasons that try to leave a quoted string, start a command or expand one
HOSTILE = ['x"; touch "$CANARY"; echo "', "'; touch \"$CANARY\"; '", "$(touch $CANARY)", "`touch $CANARY`", "manual\ntouch $CANARY",
           'hourly" ;; *) touch "$CANARY" ;; esac; case x in "']


class NoCallerTextInAScript(unittest.TestCase):
    def test_no_run_block_of_any_workflow_holds_an_input_or_an_event_field(self):
        self.assertTrue(WORKFLOWS)
        found = []
        for path in WORKFLOWS:
            for name, body in run_blocks(path):
                for line in body:
                    if CALLER.search(line):
                        found.append("%s, step %r: %s" % (path.name, name, line[:120]))
        self.assertEqual(found, [], "pass it through the step's env and quote the variable")

    def test_the_scanner_sees_what_it_looks_for(self):
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "bad.yml"
            bad.write_text("jobs:\n  a:\n    steps:\n      - name: one\n        run: |\n          echo \"${{ inputs.reason }}\"\n"
                           "      - name: two\n        run: echo ${{ github.event.head_commit.message }}\n"
                           "      - name: three\n        env:\n          R: ${{ inputs.reason }}\n        run: echo \"$R\"\n")
            hits = [name for name, body in run_blocks(bad) if any(CALLER.search(line) for line in body)]
        self.assertEqual(hits, ["one", "two"])


class TheReasonIsData(unittest.TestCase):
    def shift(self, event, reason, recorded=True):
        """The Gate step's decision; ci/full_check.py is a stand-in that says whether this code passed the full check
        (tests/test_full_check.py holds the real one), removed again before the folder is listed."""
        body = script_of("Gate")
        a, b = next(i for i, l in enumerate(body) if l.startswith('case "$EVENT:$REASON"')), next(i for i, l in enumerate(body) if l == "esac")
        stub = "mkdir -p ci; printf 'import sys\\nsys.exit(%d)\\n' > ci/full_check.py\n" % (0 if recorded else 1)
        return bash(stub + "\n".join(body[a:b + 1]) + "\nrm -rf ci\nprintf '%s' \"$SHIFT\"", EVENT=event, REASON=reason)

    def why(self, event, reason):
        body = script_of("Save the private archive")
        line = next(l for l in body if l.startswith("case "))
        return bash(line + "\nprintf '%s' \"$WHY\"", EVENT=event, REASON=reason)

    def test_the_layout_shift_check_runs_on_a_push_and_by_hand_and_on_data_runs_of_code_that_never_passed_it(self):
        for event, reason, want in [("push", "", ""), ("workflow_dispatch", "manual", ""), ("workflow_dispatch", "", ""),
                                    ("workflow_dispatch", "hourly", " --no-shift"), ("workflow_dispatch", "report", " --no-shift"),
                                    ("schedule", "", " --no-shift")]:
            out, ran, _ = self.shift(event, reason)
            self.assertEqual((out, ran), (want, False), "%s:%s" % (event, reason))
            out, ran, _ = self.shift(event, reason, recorded=False)
            self.assertEqual((out, ran), ("", False), "%s:%s, no recorded pass" % (event, reason))

    def test_the_commit_names_a_known_reason_or_the_event(self):
        for event, reason, want in [("push", "", "push"), ("schedule", "", "schedule"), ("workflow_dispatch", "manual", "manual"),
                                    ("workflow_dispatch", "hourly", "hourly"), ("workflow_dispatch", "report", "report"),
                                    ("workflow_dispatch", "", "workflow_dispatch")]:
            out, ran, _ = self.why(event, reason)
            self.assertEqual((out, ran), (want, False), "%s:%s" % (event, reason))

    def first(self, event, value):
        body = script_of("Gate")
        line = next(l for l in body if l.startswith('case "$EVENT:$FIRST_DEPLOY"'))
        return bash("first=()\n" + line + "\nprintf '%s' \"${first[@]}\"", EVENT=event, FIRST_DEPLOY=value)

    def test_first_deploy_is_honoured_on_a_run_by_hand_only_and_hostile_text_runs_nothing(self):
        # the boolean dispatch input `first_deploy` (second review of 5 Dec 2026) reaches the script as a variable
        for event, value, want in [("workflow_dispatch", "true", "--first-deploy"), ("workflow_dispatch", "false", ""),
                                   ("workflow_dispatch", "", ""), ("schedule", "true", ""), ("push", "true", "")]:
            out, ran, _ = self.first(event, value)
            self.assertEqual((out, ran), (want, False), "%s:%s" % (event, value))
        for value in HOSTILE:
            self.assertEqual(self.first("workflow_dispatch", value), ("", False, []), repr(value))

    def test_a_hostile_reason_runs_nothing(self):
        for reason in HOSTILE:
            out, ran, left = self.shift("workflow_dispatch", reason)
            self.assertEqual((out, ran, left), (" --no-shift", False, []), repr(reason))
            out, ran, left = self.why("workflow_dispatch", reason)
            self.assertEqual((out, ran, left), ("workflow_dispatch", False, []), repr(reason))


if __name__ == "__main__":
    unittest.main()
