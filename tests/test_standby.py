"""ci/standby.py: the owner's Mac takes over the collector and the hourly build when GitHub runs no jobs.

Pure decisions (quiet or not, GitHub back, the site behind, the slot and deadline of a run) on plain data; the two
states driven through a stand-in whose GitHub, site, git and job calls are stubs; push_pending and the store's
tidying on real git repositories (a bare remote and depth-1 clones, the remote refusing pushes through a hook); and the
drift guard: the jobs of tick.yml and publish.yml parsed from the files, step by step, against WORKFLOW_STEPS.
Nothing here calls the network or the Omni stats API."""
import calendar
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import plistlib
import subprocess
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


sb = _load("standby_under_test", ROOT / "ci" / "standby.py")
ds = sb.capture.datastore

T0 = calendar.timegm((2026, 12, 1, 10, 0, 0, 0, 0, 0))     # a :00 boundary, 10:00 UTC
HALF = T0 + 1800                                           # 10:30
MIN = 60


def run(created, status="completed", conclusion="success"):
    return {"id": int(created), "status": status, "conclusion": conclusion,
            "created_at": sb.utc(created), "event": "workflow_dispatch"}


# ---------------------------------------------------------------- the drift guard

def parse_workflow(path):
    """{job: {"env": [names], "steps": [{"name", "if", "run", "env"}]}} from one workflow file. Enough YAML for this
    repository's workflows (block mappings, `- name:` steps, `run: |` and `run: >-` blocks), not a general parser.
    `run` is folded to one line with shell comments dropped, as WORKFLOW_STEPS holds it."""
    lines = Path(path).read_text().splitlines()

    def fold(parts):
        return " ".join(p for p in (x.strip() for x in parts) if p and not p.startswith("#")) or None

    def block(i, indent):
        body, j = [], i + 1
        while j < len(lines) and (not lines[j].strip() or len(lines[j]) - len(lines[j].lstrip(" ")) > indent):
            body.append(lines[j])
            j += 1
        return body, j

    jobs, job, section, step, key = {}, None, None, None, None
    in_jobs, i = False, 0
    while i < len(lines):
        line = lines[i]
        text, indent = line.strip(), len(line) - len(line.lstrip(" "))
        if not text or text.startswith("#"):
            i += 1
            continue
        if indent == 0:
            in_jobs = text == "jobs:"
        elif in_jobs and indent == 2:
            job, section = text.rstrip(":"), None
            jobs[job] = {"env": [], "steps": []}
        elif in_jobs and indent == 4:
            section = text.split(":")[0]
        elif in_jobs and section == "env" and indent == 6:
            jobs[job]["env"].append(text.split(":")[0])
        elif in_jobs and section == "steps":
            if indent == 6 and text.startswith("- "):
                step = {"name": None, "if": None, "run": None, "env": []}
                jobs[job]["steps"].append(step)
                text, indent = text[2:], 8
            if indent == 8:
                key, _, value = text.partition(":")
                value = value.strip()
                if key in ("name", "if", "run"):
                    if value in ("|", "|-", ">", ">-"):
                        body, i = block(i, 8)
                        step[key] = fold(body)
                        continue
                    step[key] = fold([value])
            elif indent == 10 and key == "env":
                step["env"].append(text.split(":")[0])
        i += 1
    return jobs


class DriftGuard(unittest.TestCase):
    """Covers every job of tick.yml and publish.yml: the job names, each job's variables, and for every step its name
    and order, `run` (whitespace folded, shell comments dropped), `if` and the names of its variables. Not covered:
    the triggers, `uses:` versions, `with:` inputs, timeouts and permissions."""

    def test_the_workflows_still_match_what_the_standby_mirrors(self):
        recorded = {}
        for (workflow, job), steps in sb.WORKFLOW_STEPS.items():
            recorded.setdefault(workflow, {})[job] = steps
        for workflow, jobs in recorded.items():
            parsed = parse_workflow(ROOT / ".github" / "workflows" / workflow)
            self.assertEqual(sorted(parsed), sorted(jobs), "%s: jobs added or removed; decide what the standby does "
                                                         "with them in ci/standby.py WORKFLOW_STEPS" % workflow)
            for job, steps in jobs.items():
                where = "%s job %s" % (workflow, job)
                self.assertEqual(sorted(parsed[job]["env"]), sorted(sb.WORKFLOW_ENV[(workflow, job)]), where + " env")
                self.assertEqual([s["name"] for s in parsed[job]["steps"]], [s["name"] for s in steps],
                                 where + ": steps added, removed or renamed; mirror them in ci/standby.py first")
                for got, want in zip(parsed[job]["steps"], steps):
                    for field in ("run", "if"):
                        self.assertEqual(got[field], want[field], "%s, step %r: %s changed; change ci/standby.py to "
                                                                  "match, then WORKFLOW_STEPS" % (where, got["name"], field))
                    self.assertEqual(sorted(got["env"]), sorted(want["env"]), "%s, step %r: env" % (where, got["name"]))
                    self.assertTrue(want["standby"], "%s, step %r says what the standby does" % (where, got["name"]))

    def test_the_parser_sees_a_changed_command(self):
        text = (ROOT / ".github" / "workflows" / "tick.yml").read_text()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "tick.yml"
            path.write_text(text.replace("python3 ci/capture.py once --store .store --shadow",
                                         "python3 ci/capture.py once --store .store --shadow --new-flag"))
            steps = parse_workflow(path)["tick"]["steps"]
        self.assertIn("--new-flag", steps[-1]["run"])
        self.assertNotEqual(steps[-1]["run"], sb.WORKFLOW_STEPS[("tick.yml", "tick")][-1]["run"])


# ---------------------------------------------------------------- pure decisions

class Slots(unittest.TestCase):
    def test_the_last_three_minutes_before_a_boundary_are_its_tick_slot(self):
        self.assertEqual(sb.position(T0 - 3 * MIN), ("tick", T0))          # :57
        self.assertEqual(sb.position(HALF - 3 * MIN + 5), ("tick", HALF))  # :27:05
        self.assertEqual(sb.position(T0 + 8 * MIN), ("check", T0))         # :08
        self.assertEqual(sb.position(HALF + 8 * MIN), ("check", HALF))     # :38
        self.assertEqual(sb.position(T0 + 26 * MIN), ("check", T0))        # a run woken at :26
        self.assertEqual(sb.position(T0), ("check", T0))

    def test_every_run_ends_a_minute_before_the_next_tick_slot_it_does_not_own(self):
        for now in (T0 - 3 * MIN, T0 + 8 * MIN, T0 + 20 * MIN):
            _, boundary = sb.position(now)
            self.assertEqual(boundary + sb.DEADLINE_AFTER_S, T0 + 26 * MIN)    # :26, before the :27 run
        self.assertLess(T0 + 26 * MIN, HALF - 3 * MIN)


class Judge(unittest.TestCase):
    """Quiet only when every condition holds; each condition alone makes it not quiet."""

    def judge(self, site_ok=True, ticks=(), publishes=(), branch=""):
        ticks = ticks if isinstance(ticks, sb.GhError) else list(ticks)
        publishes = publishes if isinstance(publishes, sb.GhError) else list(publishes)
        return sb.judge(HALF, site_ok, ticks, publishes, branch)

    def test_quiet_when_nothing_ran_and_nothing_is_on_the_branch(self):
        quiet, reasons, notes = self.judge()
        self.assertTrue(quiet, reasons)
        self.assertIn("no tick.yml run for 10:30", notes)
        self.assertIn("no 10:30 snapshot on origin/data", notes)

    def test_no_internet_is_not_quiet_and_asks_nothing_else(self):
        quiet, reasons, _ = sb.judge(HALF, False, None, None, None)
        self.assertFalse(quiet)
        self.assertEqual(reasons, ["no internet on this Mac: the live site did not answer"])

    def test_a_tick_run_in_progress_or_completed_is_not_quiet(self):
        for r in (run(HALF - 3 * MIN, "in_progress", None), run(HALF - 3 * MIN), run(HALF - 3 * MIN, conclusion="failure"),
                  run(HALF - 3 * MIN, conclusion="cancelled"), run(HALF + 5 * MIN)):
            quiet, reasons, _ = self.judge(ticks=[r])
            self.assertFalse(quiet, r)
            self.assertIn("GitHub's tick.yml run for 10:30", reasons[0])

    def test_a_queued_run_or_a_startup_failure_counts_as_not_started(self):
        for r in (run(HALF - 3 * MIN, "queued", None), run(HALF - 3 * MIN, "completed", "startup_failure")):
            quiet, reasons, notes = self.judge(ticks=[r])
            self.assertTrue(quiet, (r, reasons))
            self.assertTrue(any("counts as not started" in n for n in notes))

    def test_runs_of_other_boundaries_do_not_count(self):
        quiet, _, _ = self.judge(ticks=[run(T0 - 3 * MIN), run(HALF - 13 * MIN), run(HALF + 8 * MIN)])
        self.assertTrue(quiet)

    def test_the_snapshot_on_the_branch_is_not_quiet(self):
        quiet, reasons, _ = self.judge(branch="20261201T1030Z")
        self.assertEqual((quiet, reasons), (False, ["the 10:30 snapshot is on origin/data (20261201T1030Z)"]))

    def test_a_publish_run_that_started_since_the_boundary_is_not_quiet_even_if_it_failed(self):
        for r in (run(HALF + MIN, conclusion="failure"), run(HALF + MIN, "in_progress", None)):
            quiet, reasons, _ = self.judge(publishes=[r])
            self.assertFalse(quiet, r)
            self.assertIn("a publish.yml run is", reasons[0])
        quiet, _, _ = self.judge(publishes=[run(HALF - MIN), run(HALF + MIN, "queued", None)])
        self.assertTrue(quiet)          # one from before the boundary, one that never started

    def test_a_hidden_or_unreachable_github_counts_as_no_run(self):
        for kind in ("hidden", "unreachable"):
            gone = sb.GhError(kind, "x")
            quiet, reasons, notes = self.judge(ticks=gone, publishes=gone, branch=None)
            self.assertTrue(quiet, (kind, reasons))
            self.assertIn("origin/data could not be fetched either", notes)

    def test_gh_that_cannot_be_used_here_judges_nothing(self):
        quiet, reasons, _ = self.judge(ticks=sb.GhError("local", "gh auth login"), publishes=[])
        self.assertFalse(quiet)
        self.assertIn("gh cannot be used on this Mac", reasons[0])

    def test_a_failed_fetch_while_github_answers_judges_nothing(self):
        quiet, reasons, _ = self.judge(branch=None)
        self.assertEqual((quiet, reasons), (False, ["origin/data could not be fetched while GitHub's API answers: "
                                                    "not judged"]))


class GhErrors(unittest.TestCase):
    def test_kinds(self):
        cases = {
            "gh: Not Found (HTTP 404)": "hidden",
            "HTTP 451: Repository access blocked": "hidden",
            "HTTP 403: Forbidden (https://api.github.com/repos/o/r)": "hidden",
            "HTTP 403: API rate limit exceeded for user": "local",
            "HTTP 401: Bad credentials": "local",
            "To get started with GitHub CLI, please run:  gh auth login": "local",
            "HTTP 502: Bad Gateway": "unreachable",
            "error connecting to api.github.com": "unreachable",
            'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host': "unreachable",
            "something else entirely": "local",
        }
        for text, kind in cases.items():
            self.assertEqual(sb.gh_kind(text), kind, text)


class BackAndBehind(unittest.TestCase):
    def test_github_is_back_for_a_boundary_once_its_tick_run_started(self):
        self.assertIsNotNone(sb.back_for(HALF, [run(HALF - 3 * MIN, "in_progress", None)]))
        self.assertIsNone(sb.back_for(HALF, [run(HALF - 3 * MIN, "queued", None)]))      # queued: the Mac captures too
        self.assertIsNone(sb.back_for(HALF, [run(T0 - 3 * MIN)]))
        self.assertIsNone(sb.back_for(HALF, sb.GhError("hidden", "x")))

    def test_back_to_normal_after_two_boundaries_in_a_row(self):
        two = [run(HALF - 3 * MIN), run(T0 - 3 * MIN)]
        self.assertTrue(sb.returned(HALF, two))
        self.assertFalse(sb.returned(HALF, two[:1]))
        self.assertFalse(sb.returned(HALF, [run(HALF - 3 * MIN), run(T0 - 3 * MIN, conclusion="failure")]))
        self.assertFalse(sb.returned(HALF, [run(HALF - 3 * MIN, "in_progress", None), run(T0 - 3 * MIN)]))
        self.assertFalse(sb.returned(HALF, sb.GhError("unreachable", "x")))

    def test_the_site_is_behind_when_it_lacks_the_last_on_the_hour_reading(self):
        old = sb.utc(T0 - 55 * MIN)
        self.assertFalse(sb.behind("ok", old, T0 + 11 * MIN))       # the hourly build may still be on its way
        self.assertTrue(sb.behind("ok", old, T0 + 12 * MIN))
        self.assertFalse(sb.behind("ok", sb.utc(T0 + 2 * MIN), T0 + 40 * MIN))
        self.assertFalse(sb.behind("error", None, T0 + 40 * MIN))   # nothing is built blind


class Hide(unittest.TestCase):
    def test_ids_and_addresses_never_reach_a_line(self):
        line = sb.hide("account 0123456789abcdef0123456789abcdef of someone@example.com, token XYZ", secrets=["XYZ"])
        self.assertNotIn("0123456789abcdef", line)
        self.assertNotIn("someone@", line)
        self.assertNotIn("XYZ", line)
        sha = "0123456789abcdef0123456789abcdef01234567"          # a git commit stays readable
        self.assertIn(sha, sb.hide(sha))


class Plist(unittest.TestCase):
    def test_the_template_names_no_user_and_renders_for_this_mac(self):
        template = (ROOT / "ci" / "standby" / "agent.plist").read_text()
        self.assertNotIn("/Users/", template)
        out = sb.render_plist(template, {"LABEL": sb.LABEL, "PYTHON": "/usr/bin/python3", "HOME_DIR": "/h/a & b",
                                         "PATH": "/usr/bin:/bin", "USER_HOME": "/h"})
        doc = plistlib.loads(out.encode())
        self.assertEqual(doc["ProgramArguments"], ["/usr/bin/python3", "/h/a & b/code/ci/standby.py", "run"])
        self.assertEqual(sorted(d["Minute"] for d in doc["StartCalendarInterval"]), [8, 27, 38, 57])
        self.assertEqual(doc["EnvironmentVariables"]["VM_STANDBY_HOME"], "/h/a & b")
        self.assertFalse(doc["RunAtLoad"])
        with self.assertRaises(ValueError):
            sb.render_plist(template, {"LABEL": "x"})


# ---------------------------------------------------------------- the two states, with stubs

class FakeClock(object):
    def __init__(self, now):
        self.now = float(now)

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        assert seconds >= 0
        self.now += seconds


class Fake(sb.Standby):
    """GitHub, the site, git, the clones and the jobs replaced by stubs; every call is recorded in .calls."""

    def __init__(self, home, now, mode=sb.SHADOW, state=sb.NORMAL, site=("ok", None), ticks=(), publishes=(),
                 branch="", held=None):
        os.makedirs(home, exist_ok=True)
        with open(os.path.join(home, "mode"), "w") as fh:
            fh.write(mode)
        with open(os.path.join(home, "state.json"), "w") as fh:
            json.dump({"state": state, "since": None, "decisions": [], "vars": {}, "npm": {}}, fh)
        self.fake_clock = FakeClock(now)
        super().__init__(home=home, clock=self.fake_clock, sleep=self.fake_clock.sleep)
        self.calls = []
        self.fake_site, self.fake_branch = site, branch
        self.fake_runs = {"tick.yml": ticks, "publish.yml": publishes}
        if held:
            os.makedirs(os.path.join(self.store, "snapshots"), exist_ok=True)
            open(os.path.join(self.store, "snapshots", held + ".json.gz"), "w").close()

    def site(self):
        self.calls.append("site")
        return self.fake_site

    def gh_runs(self, workflow, timeout=45):
        self.calls.append("gh " + workflow)
        runs = self.fake_runs[workflow]
        return runs if isinstance(runs, sb.GhError) else list(runs)

    def branch_stamp(self, boundary):
        self.calls.append("branch")
        return self.fake_branch

    def read_vars(self):
        return {}

    def refresh_code(self, deps=True):
        self.calls.append("refresh_code")

    def refresh_store(self, push=True, tidy=None):
        self.calls.append("refresh_store")

    def stay_awake(self):
        self.calls.append("stay_awake")

    def sh(self, cmd, timeout, cwd=None, env=None, name=None, raw=False):
        self.calls.append(("sh", list(cmd), dict(env or {})))
        return 0, ""

    def capture(self, boundary, late=False):
        self.calls.append(("capture", sb.hhmm(boundary), late))
        return True

    def restore_recorder(self):
        self.calls.append("restore")

    def push_pending(self):
        self.calls.append("push")

    def build(self, reason, commit=True):
        self.calls.append(("build", reason))
        return {"gate": 0, "numbers": True, "line": "RESULT: PASS", "last": "", "blocking": [], "seconds": 1}

    def deploy(self, label, dry_run=False):
        self.calls.append(("deploy", label))
        return True

    def jobs(self):
        """The job calls in the order they were made."""
        return [c for c in self.calls if (isinstance(c, tuple) and c[0] in ("capture", "build", "deploy"))
                or c in ("restore", "push")]

    def subprocesses(self):
        return [c[1] for c in self.calls if isinstance(c, tuple) and c[0] == "sh"]

    def log_text(self):
        with open(self.path("standby.log")) as fh:
            return fh.read()


class States(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = os.path.join(self.tmp.name, "home")

    def fake(self, now, **kw):
        return Fake(self.home, now, **kw)

    def test_normal_at_27_and_57_exits_at_once(self):
        for now in (HALF - 3 * MIN, T0 - 3 * MIN + 30):
            s = self.fake(now, mode=sb.LIVE)
            self.assertEqual(s.run(), 0)
            self.assertEqual(s.calls, [])
            self.assertFalse(os.path.exists(s.path("standby.log")))

    def test_normal_does_not_judge_a_boundary_younger_than_8_minutes(self):
        s = self.fake(HALF + 5 * MIN, mode=sb.LIVE)
        s.run()
        self.assertEqual(s.calls, [])
        self.assertIn("too early to judge", s.log_text())

    def test_normal_not_quiet_is_one_decision_and_no_job(self):
        s = self.fake(HALF + 8 * MIN, mode=sb.LIVE, ticks=[run(HALF - 3 * MIN)], branch="20261201T1030Z")
        s.run()
        self.assertEqual(s.state["state"], sb.NORMAL)
        self.assertEqual(s.jobs(), [])
        decisions = s.read_state()["decisions"]
        self.assertEqual(len(decisions), 1)
        self.assertIn("not quiet for 10:30: GitHub's tick.yml run for 10:30 is completed success", decisions[0])
        self.assertNotIn("osascript", json.dumps(s.subprocesses()))

    def test_normal_without_internet_asks_github_nothing(self):
        s = self.fake(HALF + 8 * MIN, mode=sb.LIVE, site=("error", None))
        s.run()
        self.assertNotIn("gh tick.yml", s.calls)
        self.assertIn("no internet on this Mac", s.read_state()["decisions"][-1])

    def test_quiet_enters_takeover_notifies_once_and_catches_up(self):
        s = self.fake(HALF + 8 * MIN, mode=sb.LIVE)
        s.run()
        self.assertEqual(s.read_state()["state"], sb.TAKEOVER)
        notes = [c for c in s.subprocesses() if c[0] == "osascript"]
        self.assertEqual(len(notes), 1)
        self.assertIn(sb.NOTE_TAKEOVER, notes[0][2])
        # catch-up: the recorder first, a late reading (8 minutes after the boundary), then the build and the deploy
        self.assertEqual(s.jobs(), ["restore", ("capture", "10:30", True), "push", ("build", "catch-up"), "push",
                                    ("deploy", "catch-up")])

    def test_shadow_decides_the_same_and_does_nothing(self):
        s = self.fake(HALF + 8 * MIN)
        s.run()
        self.assertEqual(s.read_state()["state"], sb.TAKEOVER)      # the state moves as it would live
        self.assertEqual(s.jobs(), [])
        self.assertEqual(s.subprocesses(), [])
        log = s.log_text()
        self.assertIn("would take over", log)
        self.assertIn("would notify: " + sb.NOTE_TAKEOVER, log)
        self.assertIn("would catch up", log)

    def test_takeover_tick_does_nothing_when_github_s_run_started(self):
        s = self.fake(HALF - 3 * MIN, mode=sb.LIVE, state=sb.TAKEOVER, ticks=[run(HALF - 3 * MIN + 7, "in_progress", None)])
        s.run()
        self.assertEqual(s.jobs(), [])
        self.assertEqual(s.fake_clock.now, HALF - sb.BACK_CHECK_S)   # asked one minute before the boundary
        self.assertIn("this Mac does nothing", s.read_state()["decisions"][-1])

    def test_takeover_tick_captures_and_publishes_after_an_on_the_hour_reading(self):
        s = self.fake(T0 - 3 * MIN, mode=sb.LIVE, state=sb.TAKEOVER, ticks=[run(T0 - 3 * MIN + 7, "queued", None)])
        s.run()
        self.assertEqual(s.jobs(), [("capture", "10:00", False), "push", "restore", ("build", "hourly"), "push",
                                    ("deploy", "hourly")])
        self.assertIn("stay_awake", s.calls)

    def test_takeover_tick_at_30_builds_only_when_the_site_is_behind(self):
        fresh = ("ok", {"built_at": sb.utc(T0 + 2 * MIN)})
        s = self.fake(HALF - 3 * MIN, mode=sb.LIVE, state=sb.TAKEOVER, site=fresh)
        s.run()
        self.assertEqual(s.jobs(), [("capture", "10:30", False), "push"])
        stale = ("ok", {"built_at": sb.utc(T0 - 58 * MIN)})
        s = self.fake(HALF - 3 * MIN, mode=sb.LIVE, state=sb.TAKEOVER, site=stale)
        s.run()
        self.assertEqual(s.jobs(), [("capture", "10:30", False), "push", "restore", ("build", "catch-up"), "push",
                                    ("deploy", "catch-up")])

    def test_takeover_tick_in_shadow_says_what_it_would_do(self):
        s = self.fake(T0 - 3 * MIN, state=sb.TAKEOVER, ticks=sb.GhError("hidden", "HTTP 404"))
        s.run()
        self.assertEqual(s.jobs(), [])
        self.assertIn("would take the 10:00 reading (hidden), then build, gate and deploy", s.read_state()["decisions"][-1])

    def test_takeover_returns_to_normal_after_two_successful_github_boundaries(self):
        s = self.fake(HALF + 8 * MIN, mode=sb.LIVE, state=sb.TAKEOVER, ticks=[run(HALF - 3 * MIN), run(T0 - 3 * MIN)])
        s.run()
        self.assertEqual(s.read_state()["state"], sb.NORMAL)
        self.assertEqual(s.jobs(), [])
        notes = [c for c in s.subprocesses() if c[0] == "osascript"]
        self.assertEqual(len(notes), 1)
        self.assertIn(sb.NOTE_BACK, notes[0][2])

    def test_takeover_stays_after_one_successful_boundary(self):
        s = self.fake(HALF + 8 * MIN, mode=sb.LIVE, state=sb.TAKEOVER, ticks=[run(HALF - 3 * MIN)],
                      site=("ok", {"built_at": sb.utc(T0 + 2 * MIN)}), held="20261201T1030Z")
        s.run()
        self.assertEqual(s.read_state()["state"], sb.TAKEOVER)
        self.assertEqual(s.jobs(), [])
        self.assertIn("nothing due for 10:30", s.read_state()["decisions"][-1])

    def test_the_10_minute_rule_for_a_late_reading(self):
        current = ("ok", {"built_at": sb.utc(T0 + 2 * MIN)})
        s = self.fake(HALF + 9 * MIN, mode=sb.LIVE, state=sb.TAKEOVER, site=current)     # woken at :39
        s.run()
        self.assertIn(("capture", "10:30", True), s.jobs())
        s = self.fake(HALF + 10 * MIN, mode=sb.LIVE, state=sb.TAKEOVER, site=current)    # :40: too late, site current
        s.run()
        self.assertEqual(s.jobs(), [])
        stale = ("ok", {"built_at": sb.utc(T0 - 50 * MIN)})
        s = self.fake(T0 + 15 * MIN, mode=sb.LIVE, state=sb.TAKEOVER, site=stale)        # :15, site behind: no reading
        s.run()
        self.assertNotIn(("capture", "10:00", True), s.jobs())
        self.assertIn(("build", "catch-up"), s.jobs())
        self.assertIn("passed 900 s ago, 10 minutes or more", s.log_text())

    def test_a_late_reading_is_not_taken_when_the_boundary_has_a_snapshot(self):
        s = self.fake(HALF + 8 * MIN, mode=sb.LIVE, held="20261201T1036Z")
        s.run()                                         # quiet (the branch lacks it), but the store already holds one
        self.assertNotIn(("capture", "10:30", True), s.jobs())
        self.assertIn("already has a snapshot (20261201T1036Z)", s.log_text())

    def test_no_build_without_the_time_for_one(self):
        s = self.fake(HALF + 20 * MIN, mode=sb.LIVE, state=sb.TAKEOVER, site=("ok", {"built_at": sb.utc(T0 - 50 * MIN)}))
        s.run()                                         # 6 minutes before the deadline
        self.assertEqual([c for c in s.jobs() if c[0] == "build"], [])
        self.assertIn("no build (catch-up)", s.read_state()["decisions"][-1])

    def test_the_preview_images_are_publish_yml_s_two_commands_in_the_code_clone(self):
        s = self.fake(HALF + 8 * MIN, mode=sb.LIVE)
        s.preview_images({"SITE_URL": "https://example.com"})
        cmds = s.subprocesses()
        self.assertEqual(cmds[0], ["node", "qa/og/pages.mjs", "--site", "site", "--budget", "100"])
        self.assertEqual(cmds[1][-4:], ["ci/live.py", "og", "--site", "site"])
        self.assertTrue(all(c[2].get("SITE_URL") == "https://example.com" for c in s.calls if isinstance(c, tuple) and c[0] == "sh"))
        steps = {st["name"]: st for st in sb.WORKFLOW_STEPS[("publish.yml", "build")]}
        self.assertEqual(" ".join(cmds[0]), steps["Draw the link-preview images"]["run"])
        self.assertTrue(" ".join(cmds[1]).endswith(steps["Keep the deployed image where none was drawn"]["run"][len("python3 "):]))

    def test_the_gate_leaves_the_layout_shift_check_out_only_for_code_with_a_recorded_full_pass(self):
        # audit B13: as publish.yml's Gate step, ci/full_check.py passed on store/ decides; a full pass is recorded there
        for answer, want in ((0, ("--shots qa/out/shots --no-shift", False)), (1, ("--shots qa/out/shots", True))):
            s = self.fake(HALF + 8 * MIN, mode=sb.LIVE)
            s.sh = lambda cmd, timeout, cwd=None, env=None, name=None, raw=False, s=s, answer=answer: (
                s.calls.append(("sh", list(cmd), dict(env or {}))) or (answer, "full page check: ..."))
            self.assertEqual(s.gate_render_args({}), want)
            self.assertEqual(s.subprocesses()[-1][-4:], ["ci/full_check.py", "passed", "--store", s.store])
            s.record_full_pass({})
            self.assertEqual(s.subprocesses()[-1][-4:], ["ci/full_check.py", "record", "--store", s.store])
        import inspect
        src = inspect.getsource(sb.Standby.build)
        self.assertIn("render_args, full = self.gate_render_args(env)", src)
        self.assertIn("if gate == 0 and full and commit:", src)
        self.assertNotIn("--shots qa/out/shots --no-shift", src, "no fixed --no-shift left in build()")

    def test_a_first_deployment_is_gated_with_the_flag_only_from_a_rehearsal_by_hand(self):
        # review of 5 Dec 2026: the way through when no address serves a build (ci/hosting.py, qa/gate.py --first-deploy)
        s = self.fake(HALF + 8 * MIN, mode=sb.LIVE)
        plain = s.gate_command("success", "--shots qa/out/shots")
        self.assertNotIn("--first-deploy", plain)
        self.assertEqual(s.gate_command("success", "--shots qa/out/shots", first_deploy=True), plain + ["--first-deploy"])
        import inspect
        self.assertIn("first_deploy=first_deploy", inspect.getsource(sb.Standby.rehearse))
        for method in (sb.Standby.takeover_tick, sb.Standby.catch_up, sb.Standby.normal):
            self.assertNotIn("first_deploy", inspect.getsource(method), "only a rehearsal by hand passes the flag")
        with mock.patch("sys.argv", ["standby.py", "rehearse", "--deploy", "--first-deploy"]), \
                mock.patch.object(sb.Standby, "rehearse", return_value=0) as reh, mock.patch.object(sb.Standby, "__init__", return_value=None):
            sb.main()
        reh.assert_called_once_with(deploy=True, first_deploy=True)

    def test_the_lock_lets_one_run_at_a_time(self):
        s = self.fake(HALF + 8 * MIN, mode=sb.LIVE)
        with s.locked() as got:
            self.assertTrue(got)
            other = self.fake(HALF + 8 * MIN, mode=sb.LIVE)
            self.assertEqual(other.run(), 0)
            self.assertEqual(other.calls, [])
            self.assertIn("another standby run holds the lock", other.log_text())
        with s.locked() as got:
            self.assertTrue(got)                        # released

    def test_a_run_stopped_at_its_deadline_says_so_and_frees_the_lock(self):
        s = self.fake(HALF - 3 * MIN, mode=sb.LIVE, state=sb.TAKEOVER)

        def overrun(boundary, late=False):
            raise sb.Deadline()
        s.capture = overrun
        self.assertEqual(s.run(), 1)
        self.assertIn("hard deadline 2026-12-01T10:56:00Z reached", s.read_state()["decisions"][-1])
        self.assertIsNone(s.until)
        with s.locked() as got:
            self.assertTrue(got)

    def test_arm_and_disarm_put_the_state_back_to_normal(self):
        s = self.fake(HALF + 8 * MIN, state=sb.TAKEOVER)
        with contextlib.redirect_stdout(io.StringIO()):
            s.set_mode(sb.LIVE)
        self.assertEqual((s.read_mode(), s.read_state()["state"]), (sb.LIVE, sb.NORMAL))
        with contextlib.redirect_stdout(io.StringIO()):
            s.set_mode(sb.SHADOW)
        self.assertEqual(s.read_mode(), sb.SHADOW)


class Capture(unittest.TestCase):
    """capture(): tick.yml's two steps, with --no-push and VM_PUBLISH off; tick_mode.sh's verdict is followed."""

    def captured(self, verdict, late=False):
        with tempfile.TemporaryDirectory() as tmp:
            s = Fake(tmp, HALF - MIN, mode=sb.LIVE)
            s._repo = "owner/repo"
            seen = []

            def sh(cmd, timeout, cwd=None, env=None, name=None, raw=False):
                seen.append((list(cmd), dict(env or {}), timeout))
                if name == "tick_mode" and verdict is not None:
                    with open(env["GITHUB_OUTPUT"], "w") as fh:
                        fh.write("shadow=%s\n" % verdict)
                return 0, "once done: a snapshot was saved"
            s.sh = sh
            sb.Standby.capture(s, HALF if not late else HALF - 31 * MIN, late=late)
            return seen

    def test_the_two_steps(self):
        mode, once = self.captured("0")
        self.assertEqual(mode[0], ["bash", os.path.join("ci", "tick_mode.sh")])
        self.assertEqual((mode[1]["VM_CAPTURE"], mode[1]["GITHUB_REPOSITORY"]), ("tick", "owner/repo"))
        self.assertEqual(once[0][1:], [os.path.join("ci", "capture.py"), "once", "--store", once[0][4], "--no-push"])
        self.assertTrue(once[0][4].endswith(os.sep + "store"))
        self.assertEqual(once[1]["VM_PUBLISH"], "")
        for key in ("GH_TOKEN", "CLOUDFLARE_API_TOKEN", "GITHUB_OUTPUT"):
            self.assertNotIn(key, once[1])

    def test_a_late_reading_never_waits_and_keeps_to_10_minutes(self):
        _, once = self.captured("0", late=True)
        self.assertEqual(once[0][-4:], ["--max-wait-s", "0", "--late-s", "600"])

    def test_the_shadow_verdict_of_tick_mode_is_followed_and_no_verdict_captures(self):
        self.assertEqual(self.captured("1")[1][0][-1], "--shadow")
        self.assertEqual(self.captured(None)[1][0][-1], "--no-push")


class Environment(unittest.TestCase):
    def test_children_get_no_token_account_or_config_path_of_the_shell(self):
        shell = {"PATH": "/usr/bin", "HOME": "/h", "CLOUDFLARE_API_TOKEN": "t", "CLOUDFLARE_ACCOUNT_ID": "a",
                 "GH_TOKEN": "g", "XDG_CONFIG_HOME": "/x", "WRANGLER_HOME": "/w", "VM_PUBLISH": "on"}
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, shell, clear=True):
            env = sb.Standby(home=tmp).env()
        for key in ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "GH_TOKEN", "XDG_CONFIG_HOME", "WRANGLER_HOME",
                    "VM_PUBLISH"):
            self.assertNotIn(key, env)
        self.assertEqual((env["HOME"], env["GIT_TERMINAL_PROMPT"], env["VM_BROWSER"]), ("/h", "0", "chrome"))
        self.assertTrue(env["PATH"].endswith(os.pathsep + "/usr/bin"))
        self.assertIn(os.path.join("hosting", "node_modules", ".bin"), env["PATH"])


# ---------------------------------------------------------------- the store, on real git

GIT_ID = ["-c", "user.name=test", "-c", "user.email=test@example.invalid"]


def git(cwd, *args):
    return subprocess.run(["git", "-C", cwd] + GIT_ID + list(args), check=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, universal_newlines=True).stdout


def write(d, rel, data):
    path = os.path.join(d, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as fh:
        fh.write(data)


class Store(unittest.TestCase):
    """push_pending and tidy_store against a bare remote: pushed when GitHub takes it, kept when it refuses, laid onto
    the new tip when the branch moved meanwhile."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        empty = os.path.join(self.tmp.name, "gitconfig")
        open(empty, "w").close()
        env = mock.patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": empty, "GIT_CONFIG_NOSYSTEM": "1",
                                           "GIT_TERMINAL_PROMPT": "0"})
        env.start()
        self.addCleanup(env.stop)
        self.remote = os.path.join(self.tmp.name, "remote.git")
        archive_remote = mock.patch.object(sb.archive, "URL", "file://" + self.remote)
        archive_remote.start()
        self.addCleanup(archive_remote.stop)
        private_check = mock.patch.object(sb.archive, "require_private")
        private_check.start()
        self.addCleanup(private_check.stop)
        subprocess.run(["git", "init", "-q", "--bare", "-b", "data", self.remote], check=True)
        seed = os.path.join(self.tmp.name, "seed")
        subprocess.run(["git", "init", "-q", "-b", "data", seed], check=True)
        write(seed, "capture/2026-12-01.log", '{"t":"2026-12-01T09:30:01Z"}\n')
        write(seed, "snapshots/20261201T0930Z.json.gz", "0930")
        git(seed, "add", "-A")
        git(seed, "commit", "-q", "-m", "seed")
        git(seed, "push", "-q", "file://" + self.remote, "data")
        self.home = os.path.join(self.tmp.name, "home")
        os.makedirs(self.home)
        with open(os.path.join(self.home, "mode"), "w") as fh:
            fh.write(sb.LIVE)
        self.s = sb.Standby(home=self.home)
        self.s.code = str(ROOT)                         # ci/datastore.py from this checkout
        self.s.env = lambda **extra: dict(os.environ, **{k: v for k, v in extra.items() if v is not None})
        self.s.datastore = self.datastore
        subprocess.run(["git", "clone", "-q", "--depth", "1", "--branch", "data", "file://" + self.remote,
                        self.s.store], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        git(self.s.store, "update-ref", sb.BASE_REF, "HEAD")

    def datastore(self, *args, timeout=600, name="commit"):
        """ci/datastore.py's own main(), in this process, without its back-off sleeps between push attempts."""
        out = io.StringIO()
        with mock.patch.object(sys, "argv", ["datastore.py"] + list(args)), mock.patch.object(ds.time, "sleep"), \
                contextlib.redirect_stdout(out):
            code = ds.main()
        return code, out.getvalue()

    def capture_locally(self, stamp):
        write(self.s.store, "snapshots/%s.json.gz" % stamp, stamp)
        with open(os.path.join(self.s.store, "capture", "2026-12-01.log"), "a") as fh:
            fh.write('{"stamp":"%s"}\n' % stamp)
        self.assertTrue(self.s.commit_local("capture %s" % stamp))

    def remote_files(self):
        return set(subprocess.run(["git", "-C", self.remote, "ls-tree", "-r", "--name-only", "data"], check=True,
                                  stdout=subprocess.PIPE, universal_newlines=True).stdout.split())

    def refuse(self, on=True):
        hook = os.path.join(self.remote, "hooks", "pre-receive")
        if on:
            with open(hook, "w") as fh:
                fh.write("#!/bin/sh\necho 'refused by the test remote' >&2\nexit 1\n")
            os.chmod(hook, 0o755)
        elif os.path.exists(hook):
            os.remove(hook)

    def quiet(self, fn, *args):
        with contextlib.redirect_stdout(io.StringIO()):
            return fn(*args)

    def test_nothing_pending_pushes_nothing(self):
        self.assertEqual(self.s.push_pending(), "nothing")

    def test_shadow_never_pushes(self):
        self.capture_locally("20261201T1000Z")
        self.s.mode = sb.SHADOW
        self.assertEqual(self.s.push_pending(), "nothing")
        self.assertNotIn("snapshots/20261201T1000Z.json.gz", self.remote_files())

    def test_a_reading_goes_out_when_github_takes_it(self):
        self.capture_locally("20261201T1000Z")
        self.assertEqual(self.s.push_pending(), "pushed")
        self.assertIn("snapshots/20261201T1000Z.json.gz", self.remote_files())
        self.assertEqual(self.s.rev(sb.BASE_REF), self.s.rev("HEAD"))

    def test_a_refused_push_keeps_every_reading_and_the_next_run_pushes_them(self):
        self.refuse()
        self.capture_locally("20261201T1000Z")
        self.assertEqual(self.s.push_pending(), "kept")
        self.capture_locally("20261201T1030Z")
        self.assertEqual(self.s.push_pending(), "kept")
        self.assertNotIn("snapshots/20261201T1000Z.json.gz", self.remote_files())
        self.assertIn("push refused", self.s.read_state()["decisions"][-1])
        self.refuse(False)
        self.assertEqual(self.s.push_pending(), "pushed")
        self.assertTrue({"snapshots/20261201T1000Z.json.gz", "snapshots/20261201T1030Z.json.gz"} <= self.remote_files())

    def test_when_the_branch_moved_the_mac_s_commits_are_laid_onto_its_tip(self):
        self.refuse()
        self.capture_locally("20261201T1000Z")
        self.assertEqual(self.s.push_pending(), "kept")
        self.refuse(False)
        other = os.path.join(self.tmp.name, "github")    # GitHub came back and took the 10:30 reading
        subprocess.run(["git", "clone", "-q", "--depth", "1", "--branch", "data", "file://" + self.remote, other],
                       check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        write(other, "snapshots/20261201T1030Z.json.gz", "github")
        with open(os.path.join(other, "capture", "2026-12-01.log"), "a") as fh:
            fh.write('{"stamp":"20261201T1030Z","who":"github"}\n')
        git(other, "add", "-A")
        git(other, "commit", "-q", "-m", "capture 20261201T1030Z")
        git(other, "push", "-q", "origin", "HEAD:data")
        self.assertEqual(self.s.push_pending(), "pushed")
        self.assertTrue({"snapshots/20261201T1000Z.json.gz", "snapshots/20261201T1030Z.json.gz"} <= self.remote_files())
        log = subprocess.run(["git", "-C", self.remote, "show", "data:capture/2026-12-01.log"], check=True,
                             stdout=subprocess.PIPE, universal_newlines=True).stdout
        self.assertIn('"stamp":"20261201T1000Z"', log)    # merged by line: both runs' lines are there
        self.assertIn('"who":"github"', log)

    def test_when_the_branch_moved_and_the_push_is_refused_the_commits_stay_on_the_new_tip(self):
        self.capture_locally("20261201T1000Z")
        other = os.path.join(self.tmp.name, "github")
        subprocess.run(["git", "clone", "-q", "--depth", "1", "--branch", "data", "file://" + self.remote, other],
                       check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        write(other, "days/2026-11-30.json", "{}")
        git(other, "add", "-A")
        git(other, "commit", "-q", "-m", "publish")
        git(other, "push", "-q", "origin", "HEAD:data")
        tip = git(other, "rev-parse", "HEAD").strip()
        self.refuse()
        self.assertEqual(self.s.push_pending(), "kept")
        self.assertEqual(self.s.rev(sb.BASE_REF), tip)
        self.assertEqual(self.s.changed(), ([], []))      # committed again, nothing left loose
        self.assertTrue(os.path.exists(os.path.join(self.s.store, "days", "2026-11-30.json")))
        self.assertTrue(os.path.exists(os.path.join(self.s.store, "snapshots", "20261201T1000Z.json.gz")))
        self.refuse(False)
        self.assertEqual(self.s.push_pending(), "pushed")
        self.assertIn("snapshots/20261201T1000Z.json.gz", self.remote_files())

    def test_onchain_checkpoint_and_aggregates_survive_an_overlapping_pending_mac_build(self):
        other = os.path.join(self.tmp.name, "github")
        subprocess.run(["git", "clone", "-q", "--depth", "1", "--branch", "data", "file://" + self.remote, other],
                       check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        checkpoint = "onchain/checkpoint/STATE_INFO.json"
        encrypted = "onchain/checkpoint/retention-base/owners.enc"
        aggregate = "onchain/aggregates/daily.json"
        for path in (checkpoint, encrypted, aggregate):
            write(other, path, "previous verified copy")
        git(other, "add", "-A")
        git(other, "commit", "-qm", "previous copy")
        git(other, "push", "-q", "origin", "HEAD:data")
        self.s.refresh_store()
        write(self.s.store, checkpoint, "stale Mac result")
        write(self.s.store, aggregate, "stale Mac aggregate")
        os.remove(os.path.join(self.s.store, encrypted))
        self.capture_locally("20261201T1000Z")
        for path in (checkpoint, encrypted, aggregate):
            write(other, path, "new verified copy")
        git(other, "commit", "-qam", "latest verified copy")
        git(other, "push", "-q", "origin", "HEAD:data")
        self.assertEqual(self.s.push_pending(), "pushed")
        self.assertIn("snapshots/20261201T1000Z.json.gz", self.remote_files())
        for path in (checkpoint, encrypted, aggregate):
            self.assertEqual(git(self.s.store, "show", "HEAD:" + path).strip(), "new verified copy")

    def test_a_run_cut_short_leaves_its_reading_committed_and_its_build_discarded(self):
        write(self.s.store, "snapshots/20261201T1000Z.json.gz", "1000")
        write(self.s.store, "binance/20261201T1000Z.json", "{}")
        write(self.s.store, "compare/2026-12-01.jsonl.gz", "pair")
        write(self.s.store, "days/2026-11-30.json", "{}")                 # an unchecked build's file
        write(self.s.store, "capture/2026-12-01.log", "changed by a build\n")   # capture-owned: kept
        self.s.tidy_store()
        self.assertEqual(self.s.changed(), ([], []))
        self.assertFalse(os.path.exists(os.path.join(self.s.store, "days", "2026-11-30.json")))
        shown = git(self.s.store, "show", "--name-only", "--format=", "HEAD").split()
        self.assertIn("snapshots/20261201T1000Z.json.gz", shown)
        self.assertIn("binance/20261201T1000Z.json", shown)
        self.assertIn("compare/2026-12-01.jsonl.gz", shown)


class GitLocks(unittest.TestCase):
    """The lock files a git process cut short leaves in code/.git/ or store/.git/ (1 Dec 2026: a run stopped at its
    hard deadline after the Mac slept left store/.git/shallow.lock, and every fetch --depth 1 failed for 7.6 hours)
    are removed before the run's first git command in that clone, only under the standby's lock, only in its own two
    clones. A bare remote with main and data, depth-1 clones as ensure_code and ensure_store make them; SHADOW mode."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        empty = os.path.join(self.tmp.name, "gitconfig")
        open(empty, "w").close()
        env = mock.patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": empty, "GIT_CONFIG_NOSYSTEM": "1",
                                           "GIT_TERMINAL_PROMPT": "0"})
        env.start()
        self.addCleanup(env.stop)
        self.remote = os.path.join(self.tmp.name, "remote.git")
        archive_remote = mock.patch.object(sb.archive, "URL", "file://" + self.remote)
        archive_remote.start()
        self.addCleanup(archive_remote.stop)
        private_check = mock.patch.object(sb.archive, "require_private")
        private_check.start()
        self.addCleanup(private_check.stop)
        subprocess.run(["git", "init", "-q", "--bare", "-b", "data", self.remote], check=True)
        self.seed = {}
        for branch, rel in (("main", "ci/standby.py"), ("data", "snapshots/20261201T1000Z.json.gz")):
            seed = self.seed[branch] = os.path.join(self.tmp.name, "seed-" + branch)
            subprocess.run(["git", "init", "-q", "-b", branch, seed], check=True)
            write(seed, rel, branch)
            git(seed, "add", "-A")
            git(seed, "commit", "-q", "-m", "seed " + branch)
            git(seed, "push", "-q", "file://" + self.remote, branch)
        self.home = os.path.join(self.tmp.name, "home")
        self.clock = FakeClock(HALF + 8 * MIN)                  # the :38 run that judges 10:30
        self.s = sb.Standby(home=self.home, clock=self.clock, sleep=self.clock.sleep)
        self.assertTrue(self.s.shadow)
        self.s.env = lambda **extra: dict(os.environ, **{k: v for k, v in extra.items() if v is not None})
        for branch, where in (("main", self.s.code), ("data", self.s.store)):
            subprocess.run(["git", "clone", "-q", "--depth", "1", "--branch", branch, "--single-branch",
                            "file://" + self.remote, where], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        git(self.s.store, "update-ref", sb.BASE_REF, "HEAD")

    def advance(self, branch, rel):
        """GitHub moves on: one new commit on the remote's branch; its hash."""
        seed = self.seed[branch]
        write(seed, rel, rel)
        git(seed, "add", "-A")
        git(seed, "commit", "-q", "-m", rel)
        git(seed, "push", "-q", "file://" + self.remote, branch)
        return git(seed, "rev-parse", "HEAD").strip()

    def leave(self, clone, *names):
        for name in names:
            path = os.path.join(clone, ".git", name)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            open(path, "w").close()

    def left(self, clone, *names):
        return [n for n in names if os.path.exists(os.path.join(clone, ".git", n))]

    def log_text(self):
        with open(self.s.path("standby.log")) as fh:
            return fh.read()

    def test_a_shallow_lock_left_in_store_no_longer_stops_the_fetch_that_judges_a_boundary(self):
        self.advance("data", "snapshots/20261201T1030Z.json.gz")
        self.leave(self.s.store, "shallow.lock")
        self.assertIsNone(self.s.branch_stamp(HALF))            # without the standby's lock: the defect, untouched
        self.assertIn("origin/data could not be fetched", self.log_text())
        self.assertEqual(self.left(self.s.store, "shallow.lock"), ["shallow.lock"])
        self.s.site = lambda: ("ok", None)
        self.s.read_vars = lambda: {}
        self.s.gh_runs = lambda workflow, timeout=45: []
        self.assertEqual(self.s.run(), 0)                       # a whole NORMAL run, as launchd starts it
        self.assertEqual(self.s.read_state()["decisions"][-1].split(" ", 1)[1],
                         "not quiet for 10:30: the 10:30 snapshot is on origin/data (20261201T1030Z)")
        self.assertEqual(self.left(self.s.store, "shallow.lock"), [])
        log = self.log_text()
        self.assertEqual(log.count("store/: removed the lock files a run cut short left (shallow.lock)"), 1)
        self.assertNotIn("could not remove", log)
        self.assertEqual(self.s.rev("HEAD"), git(self.seed["data"], "rev-parse", "HEAD").strip())

    def test_a_lock_left_in_code_no_longer_stops_refresh_code(self):
        tip = self.advance("main", "ci/new.py")
        stale = ("shallow.lock", "index.lock", "HEAD.lock", "refs/heads/main.lock")
        self.leave(self.s.code, *stale)
        before = self.s.rev("HEAD", self.s.code)
        self.s.refresh_code(deps=False)                         # without the standby's lock: still stuck
        self.assertEqual(self.s.rev("HEAD", self.s.code), before)
        self.assertIn("code/: origin/main could not be fetched", self.log_text())
        with self.s.locked() as got:
            self.assertTrue(got)
            self.s.refresh_code(deps=False)
        self.assertEqual(self.s.rev("HEAD", self.s.code), tip)
        self.assertTrue(os.path.exists(os.path.join(self.s.code, "ci", "new.py")))
        self.assertEqual(self.left(self.s.code, *stale), [])
        self.assertIn("code/: removed the lock files a run cut short left (index.lock, shallow.lock, HEAD.lock, "
                      "refs/heads/main.lock)", self.log_text())

    def test_nothing_outside_the_two_clones_is_touched(self):
        every = sb.GIT_LOCKS + ("refs/heads/main.lock",)
        outside = os.path.join(self.tmp.name, "checkout")      # say, the owner's working checkout
        inside = os.path.join(self.home, "other")              # a repository in the standby's folder, not a clone of it
        for repo in (outside, inside):
            subprocess.run(["git", "init", "-q", "-b", "main", repo], check=True)
            self.leave(repo, *every)
        decoys = [os.path.join(self.home, "index.lock"), os.path.join(self.home, "shallow.lock"),
                  os.path.join(self.s.code, "yarn.lock"), os.path.join(self.s.code, "refs", "heads", "main.lock"),
                  os.path.join(self.s.store, "shallow.lock"), os.path.join(self.s.code, ".git", "objects", "x.lock")]
        for path in decoys:
            write(os.path.dirname(path), os.path.basename(path), "")
        self.leave(self.s.code, "index.lock")
        self.leave(self.s.store, "shallow.lock", "refs/standby/base.lock")
        with self.s.locked() as got:
            self.assertTrue(got)
            self.s.refresh_code(deps=False)
            self.s.branch_stamp(HALF)
            for where in (outside, inside, self.home):          # not a clone of the standby: nothing, even here
                self.s.git("status", where=where)
                self.s.clear_git_locks(where)
            self.s.code = outside                               # what the Store tests do with the real checkout
            self.s.git("status", where=self.s.code)
        self.assertEqual(self.left(os.path.join(self.home, "code"), "index.lock"), [])
        self.assertEqual(self.left(self.s.store, "shallow.lock", "refs/standby/base.lock"), [])
        for repo in (outside, inside):
            self.assertEqual(self.left(repo, *every), list(every), repo)
        for path in decoys:
            self.assertTrue(os.path.exists(path), path)


if __name__ == "__main__":
    unittest.main()
