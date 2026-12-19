#!/usr/bin/env python3
"""The standby: the owner's Mac takes over the collector and the hourly build when GitHub stops running this
repository's jobs. Python standard library only. Best effort: launchd starts it only while the Mac is awake, so it is
correct when awake and silent otherwise.

    ci/standby.py run                   what launchd starts at minutes 8, 27, 38 and 57
    ci/standby.py status                mode, state, store commits not yet on origin/data, last decisions
    ci/standby.py arm | disarm          live, or SHADOW (the mode after install); either puts the state back to NORMAL
    ci/standby.py rehearse [--deploy]   refresh code and store, build, gate, stop before the deploy (or deploy)
    ci/standby.py rehearse --deploy --first-deploy
                                        the same, the gate passing an address with no build yet (qa/gate.py
                                        --first-deploy): by hand only, the Mac's way to a first deployment (on
                                        GitHub: Publish run by hand with first_deploy checked)
    ci/standby.py prepare               the folders and the two clones (ci/standby/install.sh runs it)
    ci/standby.py plist                 the launchd agent for this Mac, from ci/standby/agent.plist (install.sh)

Where it lives ($VM_STANDBY_HOME, default ~/variational-monitor-standby): code/ (a clone of main, moved to origin/main
at the start of each run when GitHub answers; never the owner's working checkout), store/ (a depth-1 clone of the data
branch in the private archive), mode, state.json, lock, standby.log (rotated at 2 MB, one line per event, UTC),
and output/ (the last full output of each step).

NORMAL (the default). A run 8 to 26 minutes after a :00 or :30 boundary (the :08 and :38 runs) judges that boundary.
GitHub is quiet when ALL of these hold:
  - this Mac has internet: the live site answers;
  - no tick.yml run created from 12 minutes before the boundary to 8 minutes after it is in progress or completed. A
    run still queued counts as not started, so does one that completed as startup_failure (it never ran a job), and
    so does every run when gh finds the repository hidden (HTTP 404, 403, 410, 451) or GitHub unreachable;
  - the collector's snapshot for the boundary is not on origin/data after a fetch (ci/capture.py boundary_stamp, the
    collector's own rule). A failed fetch counts as no snapshot only when gh also found GitHub hidden or unreachable;
  - no publish.yml run created since the boundary is in progress or completed: a failed gate on GitHub is not quiet.
When gh itself cannot be used on this Mac (not logged in, keychain, a timeout, an answer it cannot read) nothing is
judged. Not quiet: one log line. Quiet: TAKEOVER (state.json), one notification, then the catch-up below.
A NORMAL run at :27 or :57 exits at once.

TAKEOVER.
  - :27 and :57: one minute before the boundary it asks GitHub whether a tick.yml run for that boundary has started
    (in progress or completed); if so it does nothing. Otherwise it runs tick.yml's two steps with the workflow's
    entry points (ci/tick_mode.sh, then ci/capture.py once), and after an on-the-hour reading publish.yml's hourly
    build: build, gate against the live site with the page render (--no-shift only for code with a recorded pass of the
    full page check in store/, ci/full_check.py), deploy the public site to Cloudflare only on a pass. After a :30 reading it builds only when the site is behind.
  - :08 and :38: back to NORMAL, with a second notification, when GitHub's own tick runs succeeded for the last two
    boundaries. Otherwise a catch-up when the site is behind (its build is older than the last hour, 12 minutes after
    the hour) or the boundary just passed has no snapshot and passed less than 10 minutes ago.
  - Catch-up (also on entering TAKEOVER): `ci/recorder.py restore --store <store>` when ci/recorder.py exists and
    recorder/wrangler.toml carries a KV namespace id; a late reading only when the boundary passed less than 10
    minutes ago; then build, gate, deploy. Every build in TAKEOVER runs the recorder's restore first.
  - Differences from the workflows, on purpose: capture.py once runs with --no-push, VM_PUBLISH off and VM_COMPARE off
    (no comparison read on the Mac). The reading is
    committed in store/ and pushed by push_pending(), because once keeps pushing a refused reading for 25 minutes
    after its boundary, which would run into the next reading here, and because a dispatch of publish.yml means
    nothing while GitHub runs no jobs (this script builds instead). No gate or report-alert issue is opened. The site
    is deployed to Cloudflare only and the gate reads https://<VM_DOMAIN>. Playwright launches the installed Chrome
    (VM_BROWSER=chrome); no browser is downloaded. WORKFLOW_STEPS lists every step and what is done with it.

SHADOW (the mode after install) makes every decision and logs what it would do. It never takes a reading, commits,
pushes, deploys or notifies; its state moves as it would live. `arm` and `disarm` switch and put the state to NORMAL.

The store. Readings, the recorder's restores and builds that passed the numbers gate are committed in store/ through
ci/datastore.py commit-push --no-push, the store's commit path, and pushed by push_pending() when GitHub accepts it.
A refused push leaves the commits in store/ and the next run tries again; when the branch moved meanwhile, the commits
are laid onto its new tip by datastore's own reconciling commit-push. A build whose numbers failed is discarded, as a
fresh checkout on GitHub would be. Between runs store/ has no uncommitted change: a run cut short leaves the
collector's files (a reading) committed at the start of the next run and anything else discarded.

Each run holds a lock, keeps the Mac from idle sleep while it lasts (TAKEOVER only), and ends at a hard deadline: 26
minutes after its boundary, which is one minute before the next tick slot it does not own. Before its first git
command in code/ or store/ it removes the lock files a git process cut short left in that clone's .git/ (SHADOW too).

Cloudflare: wrangler's own login on this Mac (no token anywhere). The account id comes from `wrangler whoami` at run
time, is passed to the child that needs it and is never written or printed; every line logged passes a filter that
hides it, 32-character hex ids and e-mail addresses. No CLOUDFLARE_*, GH_TOKEN, XDG_* or WRANGLER_* variable of the
calling shell reaches a child: children get an allow-listed environment.
"""
import argparse
import calendar
import contextlib
import datetime as dt
import fcntl
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import xml.sax.saxutils

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import archive  # noqa: E402  (private archive remote and credential helper)
import capture  # noqa: E402  (boundary_stamp, stored_names: the collector's own rule for a boundary's snapshot)
import hosting  # noqa: E402  (domain_of)
import live     # noqa: E402  (live_meta: reads the deployed site)

PERIOD = 1800
TICK_FROM_S = 27 * 60          # a run 27 to 30 minutes into a half hour owns the boundary ahead (the :27 and :57 runs)
DEADLINE_AFTER_S = 26 * 60     # every run ends 26 minutes after its boundary: a minute before the next tick slot
JUDGE_AFTER_S = 8 * 60         # NORMAL judges a boundary from 8 minutes after it
RUN_FROM_S, RUN_TO_S = -12 * 60, 8 * 60   # a tick.yml run belongs to the boundary it was created 12 min before to 8 after
BACK_CHECK_S = 60              # TAKEOVER asks GitHub this long before the boundary whether its tick run started
LATE_S = 600                   # a late reading only when the boundary passed less than 10 minutes ago
BEHIND_AFTER_S = 12 * 60       # the site is behind when, 12 minutes after the hour, its build is older than the hour
BUILD_MIN_S = 10 * 60          # a build starts only with this much time left before the run's deadline
DEPLOY_MIN_S = 2 * 60
ONCHAIN_RESERVE_S = 8 * 60     # the on-chain increment leaves this much for the build, the gate and the deploy
NOT_STARTED = ("startup_failure",)
NORMAL, TAKEOVER = "normal", "takeover"
SHADOW, LIVE = "shadow", "live"
LABEL = "local.variational-monitor.standby"
TITLE = "Variational Monitor"
NOTE_TAKEOVER = "GitHub is not running its jobs. This Mac has taken over."
NOTE_BACK = "GitHub is running its jobs again. This Mac has stepped back."
DEFAULT_DOMAIN = "varmonitor.xyz"    # ci/live.py's default; the repository variable VM_DOMAIN wins once read
BASE_REF = "refs/standby/base"       # in store/: the origin/data commit the store's own commits sit on
LOG_MAX = 2 * 1000 * 1000
DECISIONS_KEPT = 20
CAPTURE_PATHS = ("snapshots/", "capture/", "exec/", "books/", "panel/", "compare/", "binance/")    # what the collector writes (ci/datastore.py)
GIT_LOCKS = ("index.lock", "shallow.lock", "HEAD.lock", "ORIG_HEAD.lock", "FETCH_HEAD.lock", "config.lock",
             "packed-refs.lock")    # in a clone's .git/, with every *.lock under .git/refs/ (clear_git_locks)
ENV_PASS = ("HOME", "USER", "LOGNAME", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "SHELL", "SSH_AUTH_SOCK",
            "__CF_USER_TEXT_ENCODING", "VM_BROWSER")
HEX32 = re.compile(r"\b[0-9a-f]{32}\b")
HEX64 = re.compile(r"\b[0-9a-fA-F]{64}\b")       # a 32-byte key written in hex (the supplied file's key) is never logged
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}")
NAMESPACE = re.compile(r'^\s*id\s*=\s*"([0-9a-f]{32})"', re.M)
GITHUB_URL = re.compile(r"github\.com[:/]([^/]+/[^/]+?)(\.git)?/?$")

# Every step of the jobs the standby mirrors, in order, with what the standby does with it. tests/test_standby.py
# parses the two workflow files and fails when a job's step names, a step's commands (`run`, whitespace folded, shell
# comments dropped), its `if` or the names of its variables differ from this table: change the standby with the
# workflow, then the table. Job-level variables are listed under the job.
WORKFLOW_ENV = {
    ("tick.yml", "tick"): ["GH_TOKEN", "VM_PUBLISH"],
    ("publish.yml", "hosting"): [],
    ("publish.yml", "build"): ["SITE_URL"],
    ("publish.yml", "deploy"): [],
    ("publish.yml", "cloudflare"): [],
}
WORKFLOW_STEPS = {
    ("tick.yml", "tick"): [
        {"name": "Check out the code", "if": None, "run": None, "env": [],
         "standby": "skipped: code/, the standby's own clone, is moved to origin/main (refresh_code)"},
        {'name': 'Check out the private archive',
         'if': None,
         'run': 'python3 ci/archive.py clone .store',
         'env': ['VM_ARCHIVE_WRITE_TOKEN'],
         'standby': "standby uses store/, a shallow private archive clone via the Mac's gh credential helper"},
        {"name": "Capture for real or as a shadow", "if": None, "run": "bash ci/tick_mode.sh", "env": ["VM_CAPTURE"],
         "standby": "capture(): the same script, VM_CAPTURE from the repository variable (last value read, else tick)"},
        {'name': 'Capture the boundary that is due',
         'if': None,
         'run': 'if [ "$SHADOW" = "0" ]; then python3 ci/archive.py run .store python3 ci/capture.py once '
                '--store .store > "$RUNNER_TEMP/archive-tick.log" 2>&1 || { echo "::error::The collector did not '
                'save its reading"; exit 1; } echo "Collector completed" else python3 ci/archive.py run .store '
                'python3 ci/capture.py once --store .store --shadow fi',
         'env': ['SHADOW', 'VM_COMPARE', 'VM_ARCHIVE_WRITE_TOKEN'],
         'standby': 'capture(): the same command with --no-push (push_pending pushes), VM_PUBLISH off and '
                    'VM_COMPARE off (its children get an allow-listed environment without it: the comparison '
                    'read runs on GitHub only)'},
    ],
    ("publish.yml", "hosting"): [
        {"name": "Check out the code", "if": None, "run": None, "env": [], "standby": "skipped: code/"},
        {'name': 'Read where to deploy',
         'if': None,
         'run': 'python3 ci/hosting.py route',
         'env': ['VM_HOST', 'VM_DOMAIN', 'EVENT', 'FIRST_DEPLOY'],
         'standby': 'not run: the standby deploys to Cloudflare only and gates https://<VM_DOMAIN> (the variable '
                    'read with gh and kept, checked by hosting.domain_of); a first deployment there only by '
                    'rehearse --deploy --first-deploy'},
    ],
    ("publish.yml", "deploy"): [
        {"name": "Deploy to GitHub Pages", "if": None, "run": None, "env": [],
         "standby": "skipped: GitHub Pages takes a deploy only from an Actions run"},
    ],
    ("publish.yml", "build"): [
        {"name": "Check out the code", "if": None, "run": None, "env": [], "standby": "skipped: code/"},
        {"name": "Skip a scheduled run while the deployed build is fresh", "if": None,
         "run": 'if [ "${{ github.event_name }}" = "schedule" ]; then python3 ci/live.py age --fresh-minutes 50 else '
                'echo "fresh=0" >> "$GITHUB_OUTPUT" fi',
         "env": [], "standby": "skipped: the standby's builds are never scheduled runs"},
        {'name': 'Check out the private archive',
         'if': "steps.due.outputs.fresh != '1'",
         'run': 'python3 ci/archive.py clone .store --with-first-trade-seed',
         'env': ['VM_ARCHIVE_WRITE_TOKEN'],
         'standby': "standby uses store/, a shallow private archive clone via the Mac's gh credential helper"},
        {'name': 'Set the paths',
         'if': "steps.due.outputs.fresh != '1'",
         'run': '. ci/env.sh .store',
         'env': [],
         'standby': "build(): exports the private store's paths using ci/env.sh"},
        {'name': 'On-chain increment',
         'if': "steps.due.outputs.fresh != '1'",
         'run': 'if { python3 ci/onchain.py restore-checkpoint && python3 ci/onchain.py increment; } > '
                '"$RUNNER_TEMP/archive-onchain.log" 2>&1; then echo "On-chain increment completed" else echo '
                '"::warning::On-chain increment failed" exit 1 fi',
         'env': [],
         'standby': 'build(): restore the archive checkpoint and try the same increment, then continue to the '
                    'gate'},
        {'name': 'Build the data files',
         'if': "steps.due.outputs.fresh != '1'",
         'run': 'mkdir -p qa/out python3 pipeline/build.py --verbose > qa/out/build.log 2>&1',
         'env': ['VM_SUPPLIED_KEY'],
         'standby': 'build(): the same command, its output in qa/out/build.log; the key for the sealed supplied '
                    "file from the Mac's key file (VM_SUPPLIED_KEY_FILE's default), never in a child's "
                    'environment'},
        {"name": "Prepare the page checks", "if": "steps.due.outputs.fresh != '1'",
         "run": "npm ci --no-audit --no-fund node render.mjs --probe || npx playwright install --with-deps "
                "chromium-headless-shell",
         "env": ["PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD"],
         "standby": "refresh_code() runs npm ci in qa/ when its lock changes; build() runs the probe with the installed "
                    "Chrome and downloads no browser"},
        {'name': 'Gate',
         'if': "steps.due.outputs.fresh != '1'",
         'run': 'python3 ci/live.py fetch --out qa/out/previous first=() case "$EVENT:$FIRST_DEPLOY" in '
                'workflow_dispatch:true) first+=(--first-deploy) ;; esac case "$EVENT:$REASON" in '
                'push:*|workflow_dispatch:manual|workflow_dispatch:) SHIFT="" ;; *) if python3 ci/full_check.py '
                'passed --store .store; then SHIFT=" --no-shift"; else SHIFT=""; fi ;; esac python3 qa/gate.py '
                '--previous qa/out/previous "${first[@]}" --render --render-args "--shots qa/out/shots$SHIFT" '
                '--out qa/out \\ --build-outcome "${{ steps.build.outcome }}" --build-log qa/out/build.log > '
                'qa/out/gate.log 2>&1 if [ -z "$SHIFT" ]; then python3 ci/full_check.py record --store .store || '
                'echo "::warning title=Full check::the pass could not be recorded; the next hourly run runs the '
                'full check"; fi',
         'env': ['VM_SUPPLIED_KEY', 'EVENT', 'REASON', 'FIRST_DEPLOY'],
         'standby': 'build(): the same commands as an hourly run: ci/full_check.py passed on store/ decides '
                    '--no-shift, a full pass is recorded in store/ (gate_render_args, record_full_pass); '
                    '--first-deploy only from rehearse --deploy --first-deploy (gate_command); the key from the '
                    "Mac's key file"},
        {'name': 'Read the verdict',
         'if': "always() && steps.due.outputs.fresh != '1'",
         'run': 'numbers=$(python3 -c "import json; '
                'print(int(json.load(open(\'qa/out/report.json\'))[\'numbers_ok\']))" 2>/dev/null || echo 0) '
                'deploy=0; [ "${{ steps.gate.outcome }}" = "success" ] && deploy=1 echo "numbers=$numbers" >> '
                '"$GITHUB_OUTPUT" echo "deploy=$deploy" >> "$GITHUB_OUTPUT" rm -rf qa/out/previous python3 '
                'ci/public_report.py qa/out/report.json > qa/out/public-report.md cat qa/out/public-report.md >> '
                '"$GITHUB_STEP_SUMMARY"',
         'env': [],
         'standby': 'build(): numbers_ok from qa/out/report.json, deploy only when the gate exited 0'},
        {"name": "Keep the gate report", "if": "always() && steps.due.outputs.fresh != '1'", "run": None, "env": [],
         "standby": "skipped: qa/out stays in code/ until the next build"},
        {'name': 'Open, update or close the gate issue',
         'if': "always() && steps.due.outputs.fresh != '1' && (steps.gate.outcome == 'success' || "
               "steps.gate.outcome == 'failure')",
         'run': 'bash ci/gate_issue.sh "$([ "${{ steps.gate.outcome }}" = "success" ] && echo pass || echo '
                'fail)" qa/out/public-report.md',
         'env': ['GH_TOKEN'],
         'standby': 'skipped: a failed gate is logged here, no issue is opened'},
        {"name": "Open, update or close the report alert issue", "if": "always() && steps.due.outputs.fresh != '1'",
         "run": "python3 ci/report_alert.py issue --store .store", "env": ["GH_TOKEN"],
         "standby": "skipped: issues stay with GitHub's runs"},
        {'name': 'Save the private archive',
         'if': "always() && steps.verdict.outputs.numbers == '1'",
         'run': 'if [ "$CHECKPOINT_UPDATED" = "1" ]; then python3 ci/onchain.py save-checkpoint fi python3 '
                'ci/datastore.py prune --dir .store > "$RUNNER_TEMP/archive-save.log" 2>&1 case "$REASON" in '
                'hourly|report|manual) WHY="$REASON" ;; *) WHY="$EVENT" ;; esac python3 ci/archive.py run .store '
                'python3 ci/datastore.py commit-push --dir .store \\ -m "publish $(date -u +%Y-%m-%dT%H:%MZ) '
                '($WHY)" --daily-if-new days/ --squash-if-due \\ >> "$RUNNER_TEMP/archive-save.log" 2>&1 || { '
                'echo "::error::The private archive was not saved"; exit 1; } echo "Private archive save '
                'completed"',
         'env': ['EVENT', 'REASON', 'VM_ARCHIVE_WRITE_TOKEN', 'CHECKPOINT_UPDATED'],
         'standby': 'build(): stage the checkpoint, prune and commit on a numbers pass, then push_pending() '
                    'sends the result'},
        {"name": "Draw the link-preview images", "if": "steps.verdict.outputs.deploy == '1'",
         "run": "node qa/og/pages.mjs --site site --budget 100", "env": [],
         "standby": "build(): the same command once the gate passed (preview_images), installed Chrome; best effort, the "
                    "result is logged and never changes the build's"},
        {"name": "Keep the deployed image where none was drawn", "if": "steps.verdict.outputs.deploy == '1'",
         "run": "python3 ci/live.py og --site site", "env": [],
         "standby": "build(): the same command after it (SITE_URL https://<VM_DOMAIN>); an image this Mac drew in an earlier "
                    "build also stays, as site/og/ is kept between builds"},
        {'name': 'Verify the public package',
         'if': "steps.verdict.outputs.deploy == '1'",
         'run': 'python3 ci/public_site.py site',
         'env': [],
         'standby': 'deploy(): cf_deploy.py validates the prepared public package before invoking Wrangler'},
        {"name": "Package the site", "if": "steps.verdict.outputs.deploy == '1'", "run": None, "env": [],
         "standby": "deploy(): site/ is copied without dot files, as the Pages package"},
    ],
    ("publish.yml", "cloudflare"): [
        {"name": "Check out the code", "if": None, "run": None, "env": [], "standby": "skipped: code/"},
        {"name": "Set up Node", "if": None, "run": None, "env": [], "standby": "skipped: this Mac's node"},
        {"name": "Get the folder packaged for Pages", "if": None, "run": None, "env": [],
         "standby": "skipped: deploy() copies site/"},
        {"name": "Unpack it", "if": None,
         "run": 'mkdir -p "$RUNNER_TEMP/site" tar -xf "$RUNNER_TEMP/pages/artifact.tar" -C "$RUNNER_TEMP/site"',
         "env": [], "standby": "skipped: deploy() copies site/"},
        {"name": "Install the pinned wrangler", "if": None, "run": "npm ci --prefix hosting --no-audit --no-fund",
         "env": [], "standby": "refresh_code(): the same command when hosting/package-lock.json changes"},
        {'name': 'Deploy to Cloudflare',
         'if': None,
         'run': 'python3 ci/cf_deploy.py --site "$RUNNER_TEMP/site" --domain "${{ needs.hosting.outputs.domain '
                '}}" --message "publish run ${{ github.run_id }}"',
         'env': ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'],
         'standby': "deploy(): the same command with --login (wrangler's own login, no token), the account id "
                    'from `wrangler whoami`'},
    ],
}


# ---------------------------------------------------------------- small helpers

def utc(t):
    return dt.datetime.utcfromtimestamp(t).strftime("%Y-%m-%dT%H:%M:%SZ")


def hhmm(t):
    return dt.datetime.utcfromtimestamp(t).strftime("%H:%M")


def parse_utc(text):
    return calendar.timegm(time.strptime(text, "%Y-%m-%dT%H:%M:%SZ"))


def hide(text, secrets=()):
    """text without the given secrets, 64-character hex keys, 32-character hex ids or e-mail addresses."""
    for secret in secrets:
        if secret:
            text = text.replace(secret, "[id hidden]")
    return EMAIL.sub("[e-mail hidden]", HEX32.sub("[id hidden]", HEX64.sub("[key hidden]", text)))


def last_line(text, prefix=None):
    lines = [line.strip() for line in (text or "").splitlines() if line.strip()]
    if prefix:
        lines = [line for line in lines if prefix in line] or lines
    return lines[-1][:300] if lines else ""


def position(now, period=PERIOD):
    """("tick", the boundary ahead) in the last three minutes before a boundary, else ("check", the one just passed)."""
    last = int(now // period) * period
    if now - last >= TICK_FROM_S:
        return "tick", last + period
    return "check", last


class GhError(object):
    """gh failed. kind: hidden (the repository answers 404, 403, 410 or 451), unreachable (GitHub cannot be reached
    or answers 5xx) or local (gh cannot be used on this Mac, or its answer cannot be read: nothing is judged)."""

    def __init__(self, kind, text):
        self.kind, self.text = kind, text

    def __repr__(self):
        return "GhError(%r, %r)" % (self.kind, self.text)


def gh_kind(text):
    t = (text or "").lower()
    code = re.search(r"http (\d{3})", t)
    code = int(code.group(1)) if code else None
    if "rate limit" in t or code == 401 or "gh auth login" in t or "bad credentials" in t or "not logged" in t \
            or "keyring" in t or "keychain" in t:
        return "local"
    if code in (403, 404, 410, 451) or "not found" in t or "repository access blocked" in t:
        return "hidden"
    if (code is not None and code >= 500) or any(s in t for s in (
            "error connecting", "dial tcp", "no such host", "connection refused", "connection reset", "i/o timeout",
            "tls handshake", "network is unreachable", "could not resolve")):
        return "unreachable"
    return "local"


def created(run):
    try:
        return parse_utc(run.get("created_at") or "")
    except ValueError:
        return None


def runs_for(runs, boundary):
    """The runs created from 12 minutes before the boundary to 8 minutes after it."""
    out = []
    for run in runs:
        t = created(run)
        if t is not None and boundary + RUN_FROM_S <= t < boundary + RUN_TO_S:
            out.append(run)
    return out


def started(run):
    """In progress, or completed in any way but startup_failure (which never ran a job). Queued is not started."""
    return run.get("status") == "in_progress" or (run.get("status") == "completed"
                                                  and run.get("conclusion") not in NOT_STARTED)


def said(run):
    t = created(run)
    state = run.get("status") if run.get("status") != "completed" else "completed %s" % run.get("conclusion")
    return "%s (created %s)" % (state, hhmm(t) if t is not None else "?")


def judge(boundary, site_ok, ticks, publishes, branch):
    """(quiet, reasons, notes) for the boundary just passed. ticks and publishes: run lists from gh, or a GhError;
    branch: the boundary's snapshot stamp on origin/data, "" when there is none, None when the fetch failed."""
    if not site_ok:
        return False, ["no internet on this Mac: the live site did not answer"], []
    reasons, notes = [], []
    gone = isinstance(ticks, GhError) and ticks.kind in ("hidden", "unreachable")
    for name, runs in (("tick.yml", ticks), ("publish.yml", publishes)):
        if isinstance(runs, GhError):
            if runs.kind == "local":
                reasons.append("gh cannot be used on this Mac (%s): not judged" % runs.text[:160])
            else:
                notes.append("gh: GitHub %s for the %s runs (counts as none started)" % (runs.kind, name))
    if not isinstance(ticks, GhError):
        mine = runs_for(ticks, boundary)
        reasons += ["GitHub's tick.yml run for %s is %s" % (hhmm(boundary), said(r)) for r in mine if started(r)]
        notes += ["a tick.yml run %s counts as not started" % said(r) for r in mine if not started(r)]
        if not mine:
            notes.append("no tick.yml run for %s" % hhmm(boundary))
    if not isinstance(publishes, GhError):
        reasons += ["a publish.yml run is %s" % said(r) for r in publishes
                    if (created(r) or 0) >= boundary and started(r)]
    if branch:
        reasons.append("the %s snapshot is on origin/data (%s)" % (hhmm(boundary), branch))
    elif branch is None:
        if gone:
            notes.append("origin/data could not be fetched either")
        else:
            reasons.append("origin/data could not be fetched while GitHub's API answers: not judged")
    else:
        notes.append("no %s snapshot on origin/data" % hhmm(boundary))
    return not reasons, reasons, notes


def back_for(boundary, ticks):
    """GitHub's started tick.yml run for the boundary ahead, else None. A gh error counts as none: when in doubt the
    Mac takes the reading too (the store keeps the first snapshot of a boundary; a missed one is lost for good)."""
    if isinstance(ticks, GhError):
        return None
    for run in runs_for(ticks, boundary):
        if started(run):
            return run
    return None


def returned(boundary, ticks):
    """True when GitHub's own tick.yml runs succeeded for the boundary just passed and the one before it."""
    if isinstance(ticks, GhError):
        return False

    def ok(b):
        return any(r.get("status") == "completed" and r.get("conclusion") == "success" for r in runs_for(ticks, b))
    return ok(boundary) and ok(boundary - PERIOD)


def behind(state, built_at, now):
    """True when, 12 minutes or more after the hour, the live build is older than the hour: it lacks the last
    on-the-hour reading. An unreadable site is not behind (nothing is built blind)."""
    hour = int(now // 3600) * 3600
    if state != "ok" or not built_at or now - hour < BEHIND_AFTER_S:
        return False
    try:
        return parse_utc(built_at) < hour
    except ValueError:
        return False


def repo_of(url):
    m = GITHUB_URL.search((url or "").strip())
    return m.group(1) if m else None


def render_plist(template, values):
    """The template with every __KEY__ replaced by its XML-escaped value; ValueError if one is left."""
    out = template
    for key, value in values.items():
        out = out.replace("__%s__" % key, xml.sax.saxutils.escape(value))
    left = re.findall(r"__[A-Z_]+__", out)
    if left:
        raise ValueError("placeholders left in the plist: %s" % ", ".join(sorted(set(left))))
    return out


class Deadline(Exception):
    pass


# ---------------------------------------------------------------- the standby

class Standby(object):
    def __init__(self, home=None, clock=time.time, sleep=time.sleep, echo=False):
        self.home = home or os.environ.get("VM_STANDBY_HOME") or os.path.expanduser("~/variational-monitor-standby")
        self.code = os.path.join(self.home, "code")
        self.store = os.path.join(self.home, "store")
        self.clock, self.sleep, self.echo = clock, sleep, echo
        self.until = None
        self.secrets = []
        self.children = set()
        self.account = None
        self.holding, self.unlocked = False, set()     # this run holds the standby's lock; clones already cleared
        self.mode = self.read_mode()
        self.state = self.read_state()

    # ------------------------------------------------------------ files

    def path(self, *parts):
        return os.path.join(self.home, *parts)

    def read_mode(self):
        try:
            with open(self.path("mode")) as fh:
                return LIVE if fh.read().strip() == LIVE else SHADOW
        except OSError:
            return SHADOW

    @property
    def shadow(self):
        return self.mode != LIVE

    def read_state(self):
        try:
            with open(self.path("state.json")) as fh:
                doc = json.load(fh)
            if doc.get("state") in (NORMAL, TAKEOVER):
                return doc
        except (OSError, ValueError):
            pass
        return {"state": NORMAL, "since": None, "decisions": [], "vars": {}, "npm": {}}

    def save_state(self):
        os.makedirs(self.home, exist_ok=True)
        tmp = self.path("state.json.tmp")
        with open(tmp, "w") as fh:
            json.dump(self.state, fh, indent=1, sort_keys=True)
            fh.write("\n")
        os.replace(tmp, self.path("state.json"))

    def set_state(self, value):
        self.state["state"], self.state["since"] = value, utc(self.clock())
        self.save_state()

    def log(self, msg):
        os.makedirs(self.home, exist_ok=True)
        line = "%s [%s %s] %s" % (utc(self.clock()), self.mode, self.state.get("state"), hide(msg, self.secrets))
        log = self.path("standby.log")
        try:
            if os.path.getsize(log) > LOG_MAX:
                if os.path.exists(log + ".1"):
                    os.replace(log + ".1", log + ".2")
                os.replace(log, log + ".1")
        except OSError:
            pass
        with open(log, "a") as fh:
            fh.write(line + "\n")
        if self.echo:
            print(line, flush=True)

    def decide(self, msg):
        """A decision: logged, and kept among the last ones `status` prints."""
        self.log(msg)
        kept = self.state.setdefault("decisions", [])
        kept.append("%s %s" % (utc(self.clock()), hide(msg, self.secrets)))
        del kept[:-DECISIONS_KEPT]
        self.save_state()

    @contextlib.contextmanager
    def locked(self):
        os.makedirs(self.home, exist_ok=True)
        fd = os.open(self.path("lock"), os.O_RDWR | os.O_CREAT, 0o644)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                yield False
                return
            self.holding, self.unlocked = True, set()
            try:
                yield True
            finally:
                self.holding = False
                fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)

    # ------------------------------------------------------------ processes

    def left(self):
        return float("inf") if self.until is None else self.until - self.clock()

    def env(self, **extra):
        """The allow-listed environment for a child: no token, key, account or config path of the calling shell."""
        env = {k: v for k, v in os.environ.items() if k in ENV_PASS}
        env.setdefault("VM_BROWSER", "chrome")
        env.update(GIT_TERMINAL_PROMPT="0", GH_PROMPT_DISABLED="1", GH_NO_UPDATE_NOTIFIER="1",
                   WRANGLER_SEND_METRICS="false", PYTHONUNBUFFERED="1")
        bins = os.path.join(self.code, "hosting", "node_modules", ".bin")
        env["PATH"] = bins + os.pathsep + env.get("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        env.update({k: v for k, v in extra.items() if v is not None})
        return env

    def sh(self, cmd, timeout, cwd=None, env=None, name=None, raw=False):
        """(exit code, output) of one command in its own process group; exit None when it was killed at its timeout
        or at the run's deadline. The output is filtered (hide) unless raw, and kept in output/<name>.txt."""
        timeout = min(timeout, self.left())
        if timeout <= 0:
            return None, "no time left before the run's deadline"
        try:
            proc = subprocess.Popen(cmd, cwd=cwd, env=env or self.env(), stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True,
                                    universal_newlines=True, errors="replace")
        except OSError as exc:
            return 127, "could not start %s: %s" % (cmd[0], exc)
        self.children.add(proc)
        try:
            out, _ = proc.communicate(timeout=timeout)
            code = proc.returncode
        except subprocess.TimeoutExpired:
            self.kill(proc)
            out, _ = proc.communicate()
            out = (out or "") + "\n[killed after %.0f s]" % timeout
            code = None
        finally:
            self.children.discard(proc)
        out = out or ""
        if not raw:
            out = hide(out, self.secrets)
            if name:
                os.makedirs(self.path("output"), exist_ok=True)
                with open(self.path("output", name + ".txt"), "w") as fh:
                    fh.write("$ %s\n%s" % (" ".join(cmd), out))
        return code, out

    @staticmethod
    def kill(proc):
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            proc.kill()

    def py(self, *args):
        return [sys.executable or "python3"] + list(args)

    def git(self, *args, timeout=120, where=None):
        """One git call in store/ (or `where`); its output unfiltered (paths and hashes, never a secret) and unsaved:
        anything of it that is logged passes hide() in log(). The run's first one in each clone clears its locks."""
        where = where or self.store
        self.clear_git_locks(where)
        env = self.env()
        if where == self.store and args[0] in ("fetch", "push"):
            env = archive.git_env(env)
            archive.verify_remote(self.store, env)
        return self.sh(["git", "-C", where] + list(args), timeout, env=env, raw=True)

    def clear_git_locks(self, where):
        """Once a run, before its first git command in code/ or store/: remove the lock files a git process cut short
        left in that clone's .git/. On 1 Dec 2026 a run stopped at its hard deadline after the Mac slept left
        store/.git/shallow.lock, and every fetch --depth 1 of data failed for 7.6 hours. Only while this run holds the
        standby's lock (no git process of ours is running), only in the standby's own two clones, nowhere else.
        SHADOW does it too: it is housekeeping of the standby's own clones, not a reading, commit, push or deploy."""
        if not self.holding or where in self.unlocked:
            return
        self.unlocked.add(where)
        name = {self.code: "code/", self.store: "store/"}.get(where)
        gitdir = os.path.join(where, ".git")
        if name is None or os.path.dirname(os.path.abspath(where)) != os.path.abspath(self.home) \
                or os.path.islink(gitdir) or not os.path.isdir(gitdir):
            return
        found = list(GIT_LOCKS)
        refs = os.path.join(gitdir, "refs")
        if os.path.isdir(refs) and not os.path.islink(refs):
            for top, _, files in os.walk(refs):         # symlinked folders are not followed
                found += sorted(os.path.relpath(os.path.join(top, f), gitdir) for f in files if f.endswith(".lock"))
        removed, failed = [], []
        for rel in found:
            try:
                os.remove(os.path.join(gitdir, rel))
                removed.append(rel)
            except FileNotFoundError:
                pass
            except OSError as exc:
                failed.append("%s (%s)" % (rel, exc.strerror or exc))
        said = []
        if removed:
            said.append("removed the lock files a run cut short left (%s)" % ", ".join(removed))
        if failed:
            said.append("could not remove %s" % ", ".join(failed))
        if said:
            self.log("%s: %s" % (name, "; ".join(said)))

    def rev(self, ref, where=None):
        code, out = self.git("rev-parse", "-q", "--verify", ref + "^{commit}", timeout=30, where=where)
        return out.strip() if code == 0 and out.strip() else None

    def start_deadline(self, until):
        """The hard stop: past `until` (plus a minute) every child is killed and the run exits. SIGALRM ends it cleanly
        while the Mac is awake; a thread that reads the wall clock every 5 seconds ends it within two minutes of the
        deadline after a sleep, which neither the alarm nor a child's timeout is sure to count."""
        self.until = until
        signal.signal(signal.SIGALRM, self.on_deadline)
        signal.alarm(max(1, int(until - self.clock()) + 60))
        if self.clock is time.time:
            threading.Thread(target=self.watchdog, daemon=True).start()

    def watchdog(self):
        while True:
            time.sleep(5)
            if self.until is not None and time.time() > self.until + 120:
                for proc in list(self.children):
                    self.kill(proc)
                self.log("hard deadline %s passed (the Mac slept during the run): stopped" % utc(self.until))
                os._exit(1)

    def on_deadline(self, *_):
        for proc in list(self.children):
            self.kill(proc)
        raise Deadline()

    def stay_awake(self):
        """No idle sleep while a live TAKEOVER run lasts (caffeinate exits with this process)."""
        if self.shadow:
            return
        try:
            subprocess.Popen(["caffeinate", "-i", "-w", str(os.getpid())], stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, start_new_session=True)
        except OSError:
            pass

    def notify(self, text):
        if self.shadow:
            self.log("would notify: %s" % text)
            return
        script = 'display notification "%s" with title "%s"' % (text.replace('"', "'"), TITLE)
        code, out = self.sh(["osascript", "-e", script], 20)
        self.log("notified: %s%s" % (text, "" if code == 0 else " (osascript failed: %s)" % last_line(out)))

    # ------------------------------------------------------------ GitHub

    @property
    def repo(self):
        """owner/name of code/'s origin (else of the checkout this script runs from), looked up once."""
        if not getattr(self, "_repo", None):
            try:
                self._repo = repo_of(self.origin_url())
            except RuntimeError:
                return None
        return self._repo

    def gh_runs(self, workflow, timeout=45):
        """The workflow's last 30 runs (id, status, conclusion, created_at, event), or a GhError."""
        repo = self.repo
        if not repo:
            return GhError("local", "no GitHub repository in code/'s origin")
        code, out = self.sh(["gh", "api", "repos/%s/actions/workflows/%s/runs?per_page=30" % (repo, workflow),
                             "--jq", "[.workflow_runs[] | {id, status, conclusion, created_at, event}]"], timeout)
        if code is None:
            return GhError("local", "gh did not answer within %d s" % timeout)
        if code != 0:
            return GhError(gh_kind(out), last_line(out) or "exit %d" % code)
        try:
            runs = json.loads(out)
            assert isinstance(runs, list)
            return runs
        except (ValueError, AssertionError):
            return GhError("local", "gh's answer is not a list of runs")

    def read_vars(self):
        """The repository variables (names and values; none is secret), kept in the state for when GitHub is gone."""
        repo = self.repo
        code, out = self.sh(["gh", "variable", "list", "-R", repo or "?", "--json", "name,value"], 45) if repo \
            else (1, "")
        if code == 0:
            try:
                self.state["vars"] = {v["name"]: v["value"] for v in json.loads(out)}
                self.save_state()
            except (ValueError, KeyError, TypeError):
                pass
        return self.state.get("vars") or {}

    @property
    def domain(self):
        try:
            return hosting.domain_of((self.state.get("vars") or {}).get("VM_DOMAIN") or DEFAULT_DOMAIN)
        except hosting.HostingError:
            return DEFAULT_DOMAIN

    def site(self):
        """ci/live.py's reading of the live site: (ok | none | invalid | error, meta)."""
        live.BASE = "https://" + self.domain
        try:
            return live.live_meta()
        except Exception as exc:  # noqa: BLE001  (an unreadable site is an answer, never a crash)
            self.log("the live site could not be read: %s" % exc)
            return "error", None

    def site_behind(self):
        state, meta = self.site()
        return behind(state, (meta or {}).get("built_at"), self.clock())

    def branch_stamp(self, boundary):
        """The boundary's snapshot stamp on origin/data after one fetch, "" when none, None when the fetch failed."""
        self.ensure_store()
        code, out = self.git("fetch", "-q", "--depth", "1", "origin", "data", timeout=180)
        if code != 0:
            self.log("origin/data could not be fetched: %s" % last_line(out))
            return None
        code, out = self.git("ls-tree", "--name-only", "FETCH_HEAD", "snapshots/", timeout=60)
        if code != 0:
            return None
        names = [os.path.basename(n) for n in out.splitlines() if n.endswith(".json.gz")]
        return capture.boundary_stamp(names, boundary, PERIOD) or ""

    # ------------------------------------------------------------ clones

    def origin_url(self):
        for where in (self.code, os.path.dirname(HERE)):
            if os.path.isdir(os.path.join(where, ".git")) or os.path.isfile(os.path.join(where, ".git")):
                code, out = self.sh(["git", "-C", where, "remote", "get-url", "origin"], 20)
                if code == 0 and repo_of(out):
                    return out.strip()
        raise RuntimeError("no GitHub origin to clone from")

    def ensure_code(self):
        if not os.path.isdir(os.path.join(self.code, ".git")):
            os.makedirs(self.home, exist_ok=True)
            code, out = self.sh(["git", "clone", "-q", "--depth", "1", "--branch", "main", "--single-branch",
                                 self.origin_url(), self.code], 600)
            if code != 0:
                raise RuntimeError("code/ could not be cloned: %s" % last_line(out))
            self.log("code/ cloned from main")

    def ensure_store(self):
        """Clone the private archive. An existing store must have been migrated explicitly."""
        env = archive.git_env(self.env())
        if not os.path.isdir(os.path.join(self.store, ".git")):
            archive.require_private(self.env())
            code, out = self.sh(archive.clone_args(self.store), 1200, env=env)
            if code:
                raise RuntimeError("store/ could not be cloned from the private archive: %s" % last_line(out))
            self.git("update-ref", BASE_REF, "HEAD")
            self.log("store/ cloned from the private archive")
        archive.verify_remote(self.store, env)

    def refresh_code(self, deps=True):
        """code/ moved to origin/main when GitHub answers; npm ci in qa/ and hosting/ when their lock files changed."""
        self.ensure_code()
        code, out = self.git("fetch", "-q", "--depth", "1", "origin", "main", where=self.code)
        if code == 0:
            self.git("reset", "-q", "--hard", "FETCH_HEAD", where=self.code)
        else:
            self.log("code/: origin/main could not be fetched, running %s (%s)" % (
                (self.rev("HEAD", self.code) or "?")[:7], last_line(out)))
        if not deps:
            return
        npm = self.state.setdefault("npm", {})
        for folder, cmd, extra in (("qa", ["npm", "ci", "--no-audit", "--no-fund"], {"PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD": "1"}),
                                   ("hosting", ["npm", "ci", "--prefix", "hosting", "--no-audit", "--no-fund"], {})):
            lock = os.path.join(self.code, folder, "package-lock.json")
            try:
                with open(lock, "rb") as fh:
                    digest = hashlib.sha256(fh.read()).hexdigest()
            except OSError:
                continue
            if npm.get(folder) == digest and os.path.isdir(os.path.join(self.code, folder, "node_modules")):
                continue
            cwd = os.path.join(self.code, folder) if folder == "qa" else self.code
            code, out = self.sh(cmd, 600, cwd=cwd, env=self.env(**extra), name="npm-" + folder)
            if code == 0:
                npm[folder] = digest
                self.save_state()
                self.log("npm ci in %s/: done" % folder)
            else:
                self.log("npm ci in %s/ failed: %s" % (folder, last_line(out)))

    def changed(self):
        """(present, deleted) in store/ against its HEAD, untracked files included."""
        code, out = self.git("status", "--porcelain", "-z", "--untracked-files=all", timeout=120)
        present, deleted = [], []
        for entry in (out if code == 0 else "").split("\0"):
            if len(entry) < 4:
                continue
            path = entry[3:]
            (deleted if "D" in entry[:2] and not os.path.exists(os.path.join(self.store, path)) else present).append(path)
        return present, deleted

    def datastore(self, *args, timeout=600, name="commit"):
        script = os.path.join(self.code, "ci", "datastore.py")
        env = archive.git_env(self.env())
        archive.verify_remote(self.store, env)
        return self.sh(self.py(script, *args), timeout, cwd=self.code, env=env, name=name)

    def commit_local(self, message):
        """ci/datastore.py commit-push --no-push: the store's commit path, committed in store/ only."""
        code, out = self.datastore("commit-push", "--dir", self.store, "-m", message, "--no-push", timeout=300)
        if code != 0:
            self.log("commit in store/ failed: %s" % last_line(out))
        return code == 0

    def tidy_store(self):
        """Between runs store/ has no uncommitted change. What a run cut short left: the collector's files (a reading)
        are committed, anything else (an unchecked build) is discarded, as a fresh checkout on GitHub would be. The
        index.lock and the other lock files it left in .git/ are removed before the first git call (clear_git_locks)."""
        present, deleted = self.changed()
        if not present and not deleted:
            return
        mine = [p for p in present + deleted if p.startswith(CAPTURE_PATHS)]
        other = [p for p in present + deleted if not p.startswith(CAPTURE_PATHS)]
        for path in other:
            if self.git("cat-file", "-e", "HEAD:" + path, timeout=30)[0] == 0:
                self.git("checkout", "-q", "HEAD", "--", path, timeout=60)
            elif os.path.isfile(os.path.join(self.store, path)):
                os.remove(os.path.join(self.store, path))
        if other:
            self.log("store/: discarded %d uncommitted paths a run cut short left (%s)" % (len(other), ", ".join(other[:3])))
        if mine:
            self.log("store/: committing %d collector paths a run cut short left" % len(mine))
            self.commit_local("capture files kept after a standby run was cut short")

    def discard(self):
        self.git("reset", "-q", "--hard", "HEAD", timeout=120)
        self.git("clean", "-fdq", timeout=120)

    def refresh_store(self, push=True, tidy=None):
        """Tidy what a run cut short left (live only, unless tidy is given), push what is pending (push_pending does
        nothing in SHADOW), then, with nothing pending, move store/ to origin/data."""
        self.ensure_store()
        if (not self.shadow) if tidy is None else tidy:
            self.tidy_store()
        if push:
            self.push_pending()
        base, head = self.rev(BASE_REF), self.rev("HEAD")
        if base is None:
            self.git("update-ref", BASE_REF, "HEAD")
            base = head
        present, deleted = self.changed()
        if head != base or present or deleted:
            self.log("store/: %s; built on as it is" % ("commits not yet on origin/data" if head != base
                                                        else "uncommitted changes"))
            return
        code, out = self.git("fetch", "-q", "--depth", "1", "origin", "data", timeout=300)
        if code != 0:
            self.log("store/: origin/data could not be fetched (%s); built on %s" % (last_line(out), (head or "?")[:7]))
            return
        tip = self.rev("FETCH_HEAD")
        if tip and tip != head:
            self.git("reset", "-q", "--hard", tip, timeout=300)
        if tip:
            self.git("update-ref", BASE_REF, tip)

    def push_pending(self):
        """Push store/'s own commits to origin/data. They sit on BASE_REF, the origin/data commit last seen. When the
        branch is still there, one push with --force-with-lease on it (a squash, ci/datastore.py --squash-if-due, makes
        a new root). When it moved, the commits are turned back into changes on BASE_REF and ci/datastore.py commit-push
        lays them onto the new tip (its own reconcile: snapshots already there are kept, .jsonl and .log merged by line).
        Refused or unreachable: everything stays committed in store/ for the next run. Returns pushed, kept or nothing."""
        if self.shadow:
            return "nothing"
        base, head = self.rev(BASE_REF), self.rev("HEAD")
        if not base or not head or head == base:
            return "nothing"
        try:
            archive.require_private(self.env())
        except ValueError as exc:
            self.decide("store: %s; pending commits kept on this Mac" % exc)
            return "kept"
        code, out = self.git("fetch", "-q", "--depth", "1", "origin", "data", timeout=300)
        if code != 0:
            self.decide("store: commits kept on this Mac, origin/data could not be fetched (%s)" % last_line(out))
            return "kept"
        tip = self.rev("FETCH_HEAD")
        if tip == base:
            code, out = self.git("push", "-q", "--force-with-lease=refs/heads/data:%s" % base, "origin",
                                 "HEAD:refs/heads/data", timeout=600)
            if code == 0:
                self.git("update-ref", BASE_REF, head)
                self.decide("store: pushed to origin/data (%s)" % head[:7])
                return "pushed"
            self.decide("store: push refused, commits kept on this Mac (%s)" % " | ".join(
                line.strip() for line in out.splitlines() if line.strip() and not line.startswith("hint:"))[:300])
            return "kept"
        self.git("reset", "-q", "--mixed", base, timeout=300)
        message = "standby: readings and builds kept on the owner's Mac while origin/data moved, laid onto its tip"
        code, out = self.datastore("commit-push", "--dir", self.store, "-m", message, timeout=900,
                                   name="commit-reconcile")
        if code == 0:
            self.git("update-ref", BASE_REF, self.rev("HEAD"))
            self.decide("store: origin/data had moved; the Mac's commits were laid onto it and pushed")
            return "pushed"
        # commit-push left the changes uncommitted on the newest tip it fetched: commit them here again
        newbase = self.rev("HEAD")
        self.commit_local(message)
        self.git("update-ref", BASE_REF, newbase)
        self.decide("store: origin/data had moved and the push was refused; commits kept on this Mac (%s)" %
                    last_line(out))
        return "kept"

    # ------------------------------------------------------------ the two jobs

    def capture(self, boundary, late=False):
        """tick.yml's steps for one boundary: ci/tick_mode.sh, then ci/capture.py once --no-push with VM_PUBLISH off.
        late: a catch-up reading (--max-wait-s 0 --late-s 600: never waits, only within 10 minutes of the boundary)."""
        out_file = self.path("output", "tick_mode.github_output")
        os.makedirs(os.path.dirname(out_file), exist_ok=True)
        if os.path.exists(out_file):
            os.remove(out_file)
        variables = self.state.get("vars") or {}
        code, out = self.sh(["bash", os.path.join("ci", "tick_mode.sh")], 120, cwd=self.code, name="tick_mode",
                            env=self.env(VM_CAPTURE=variables.get("VM_CAPTURE", "tick"), GITHUB_REPOSITORY=self.repo,
                                         GITHUB_OUTPUT=out_file))
        try:
            with open(out_file) as fh:
                shadow = "shadow=1" in fh.read()
        except OSError:
            shadow = False          # the script gave no verdict: capture, as it does when the runs cannot be listed
        cmd = self.py(os.path.join("ci", "capture.py"), "once", "--store", self.store, "--no-push")
        if late:
            cmd += ["--max-wait-s", "0", "--late-s", str(LATE_S)]
        if shadow:
            cmd.append("--shadow")
        self.log("%s reading %s: ci/tick_mode.sh says %s" % ("late" if late else "the", hhmm(boundary), last_line(out)))
        code, out = self.sh(cmd, boundary + DEADLINE_AFTER_S - self.clock(), cwd=self.code, name="capture",
                            env=self.env(VM_PUBLISH=""))
        self.decide("reading %s: %s (exit %s)" % (hhmm(boundary), last_line(out, "once done"), code))
        return code == 0

    def restore_recorder(self):
        """ci/recorder.py restore --store <store> when the recorder is set up on main; what it wrote is committed."""
        script = os.path.join(self.code, "ci", "recorder.py")
        try:
            with open(os.path.join(self.code, "recorder", "wrangler.toml")) as fh:
                namespace = NAMESPACE.search(fh.read())
        except OSError:
            namespace = None
        if not os.path.isfile(script) or not namespace:
            self.log("recorder: %s; no restore" % ("ci/recorder.py is not on main" if not os.path.isfile(script)
                                                   else "recorder/wrangler.toml has no KV namespace id"))
            return
        if self.shadow:
            self.log("would run ci/recorder.py restore --store store/ and commit what it writes")
            return
        account = self.cloudflare_account()[0]
        code, out = self.sh(self.py(script, "restore", "--store", self.store), min(300, self.left()), cwd=self.code,
                            env=self.env(CLOUDFLARE_ACCOUNT_ID=account), name="recorder")
        self.decide("recorder restore: %s (exit %s)" % (last_line(out), code))
        if self.changed() != ([], []):
            self.commit_local("recorder restore (standby)")

    def pipeline_env(self, work):
        """ci/env.sh's exports for store/ (VM_ONCHAIN_WORK set to the run's folder), plus SITE_URL."""
        base = self.env(VM_ONCHAIN_WORK=work, SITE_URL="https://" + self.domain)
        code, out = self.sh(["bash", "-c", '. ci/env.sh "$1" >/dev/null && env', "env.sh", self.store], 30,
                            cwd=self.code, env=base)
        for line in out.splitlines() if code == 0 else []:
            key, sep, value = line.partition("=")
            if sep and key.startswith("VM_"):
                base[key] = value
        if "VM_STORE" not in base:
            raise RuntimeError("ci/env.sh gave no paths: %s" % last_line(out))
        return base

    def build(self, reason, commit=True, first_deploy=False):
        """publish.yml's build job as an hourly run. Returns {"gate": exit code, "numbers": bool, "line": the gate's
        RESULT line, "last": its last line, "seconds": n}. commit=False (rehearse): nothing is committed and every
        change in store/ is discarded afterwards."""
        started_at = self.clock()
        work = self.path("onchain-run")
        shutil.rmtree(work, ignore_errors=True)
        for rel in (os.path.join("site", "data"), os.path.join("qa", "out"), ".cache"):
            shutil.rmtree(os.path.join(self.code, rel), ignore_errors=True)     # a runner starts without them
        os.makedirs(os.path.join(self.code, "qa", "out"), exist_ok=True)
        env = self.pipeline_env(work)
        self.sh(self.py("ci/datastore.py", "status", "--dir", self.store), 120, cwd=self.code, env=env,
                name="store-status")
        onchain_out = self.path("output", "onchain.github_output")
        if os.path.exists(onchain_out):
            os.remove(onchain_out)
        budget = min(40 * 60, self.left() - ONCHAIN_RESERVE_S)
        if budget >= 60:
            code, out = self.sh(self.py("ci/archive.py", "standby-seed", self.store), 120,
                                cwd=self.code, env=env, name="first-trade-seed")
            if code == 0:
                code, out = self.sh(self.py("ci/onchain.py", "restore-checkpoint"), 60, cwd=self.code, env=env,
                                    name="onchain-checkpoint")
            if code == 0:
                code, out = self.sh(self.py("ci/onchain.py", "increment"), budget, cwd=self.code,
                                    env=dict(env, GITHUB_OUTPUT=onchain_out), name="onchain")
            self.log("on-chain increment: %s (exit %s)" % (last_line(out), code))
        else:
            self.log("on-chain increment skipped: no time left; the next build tries again")
        code, out = self.sh(self.py("pipeline/build.py", "--verbose"), min(30 * 60, self.left()), cwd=self.code,
                            env=env, name="build")
        with open(os.path.join(self.code, "qa", "out", "build.log"), "w") as fh:
            fh.write(out)
        outcome = "success" if code == 0 else "failure"
        self.log("build: %s (%s)" % (outcome, last_line(out)))
        code, out = self.sh(["node", "render.mjs", "--probe"], 120, cwd=os.path.join(self.code, "qa"), env=env,
                            name="render-probe")
        self.log("page checks: %s" % last_line(out))
        code, out = self.sh(self.py("ci/live.py", "fetch", "--out", "qa/out/previous"), 600, cwd=self.code, env=env,
                            name="previous")
        self.log(last_line(out))
        render_args, full = self.gate_render_args(env)
        gate, out = self.sh(self.gate_command(outcome, render_args, first_deploy), min(20 * 60, self.left()),
                            cwd=self.code, env=env, name="gate")
        if gate == 0 and full and commit:
            self.record_full_pass(env)
        result = {"gate": gate, "numbers": False, "line": last_line(out, "RESULT:"), "last": last_line(out),
                  "blocking": []}
        try:
            with open(os.path.join(self.code, "qa", "out", "report.json")) as fh:
                report = json.load(fh)
            result["numbers"] = bool(report.get("numbers_ok"))
            result["blocking"] = ["%s: %s" % (b.get("section"), b.get("name")) for b in report.get("blocking") or []]
        except (OSError, ValueError):
            pass
        shutil.rmtree(os.path.join(self.code, "qa", "out", "previous"), ignore_errors=True)
        if gate == 0:
            self.preview_images(env)
        if commit and result["numbers"]:
            if os.path.isfile(onchain_out):
                with open(onchain_out) as fh:
                    updated = "updated=1" in fh.read().splitlines()
                if updated:
                    checkpoint_code, checkpoint_out = self.sh(self.py("ci/onchain.py", "save-checkpoint"), 120,
                                                               cwd=self.code, env=env, name="save-checkpoint")
                    if checkpoint_code != 0:
                        raise RuntimeError("could not stage the on-chain checkpoint: %s" % last_line(checkpoint_out))
            self.datastore("prune", "--dir", self.store, timeout=300, name="prune")
            code, out = self.datastore("commit-push", "--dir", self.store, "-m",
                                       "publish %s (standby %s)" % (utc(self.clock())[:16] + "Z", reason),
                                       "--daily-if-new", "days/", "--squash-if-due", "--no-push")
            self.log("store: %s" % last_line(out))
        else:
            self.discard()
            if commit:
                self.log("store: the numbers did not pass, nothing from this build is kept")
        shutil.rmtree(work, ignore_errors=True)
        result["seconds"] = round(self.clock() - started_at)
        return result

    def gate_command(self, outcome, render_args, first_deploy=False):
        """publish.yml's gate command; --first-deploy only when a rehearsal by hand asks for it."""
        return self.py("qa/gate.py", "--previous", "qa/out/previous", "--render", "--render-args", render_args,
                       "--out", "qa/out", "--build-outcome", outcome, "--build-log", "qa/out/build.log") + \
            (["--first-deploy"] if first_deploy else [])

    def gate_render_args(self, env):
        """(render.mjs's arguments, full): as an hourly run on GitHub, the layout-shift check is left out (--no-shift) only
        when this code has a recorded pass of the full page check in store/ (ci/full_check.py passed); otherwise the full
        check runs, controls blocking, about three minutes more on this Mac (audit B13)."""
        code, out = self.sh(self.py("ci/full_check.py", "passed", "--store", self.store), 120, cwd=self.code, env=env,
                            name="full-check")
        self.log(last_line(out) or "full page check: no answer from ci/full_check.py (exit %s): the full check runs" % code)
        return ("--shots qa/out/shots --no-shift", False) if code == 0 else ("--shots qa/out/shots", True)

    def record_full_pass(self, env):
        """A full page check passed on this code: recorded in store/ (ci/full_check.py record), committed with the build."""
        code, out = self.sh(self.py("ci/full_check.py", "record", "--store", self.store), 120, cwd=self.code, env=env,
                            name="full-check")
        self.log(last_line(out) or "full page check: the pass could not be recorded (exit %s)" % code)

    def preview_images(self, env):
        """publish.yml's two image steps after a passing gate: the pages' preview images (30 s), then the deployed copy of
        any not drawn. Best effort: logged, never a reason not to deploy."""
        code, out = self.sh(["node", "qa/og/pages.mjs", "--site", "site", "--budget", "100"], 120, cwd=self.code, env=env,
                            name="og-draw")
        self.log("preview images: %s (exit %s)" % (last_line(out), code))
        code, out = self.sh(self.py("ci/live.py", "og", "--site", "site"), 180, cwd=self.code, env=env, name="og-fill")
        self.log(last_line(out))

    def cloudflare_account(self):
        """(account id, None) from `wrangler whoami --json` when the login on this Mac sees exactly one account, else
        (None, why). The id is held in memory only and hidden from every line written."""
        if self.account:
            return self.account, None
        wrangler = os.path.join(self.code, "hosting", "node_modules", ".bin", "wrangler")
        code, out = self.sh([wrangler, "whoami", "--json"], 120, cwd=self.home, raw=True)
        try:
            doc = json.loads(out[out.index("{"):])
        except ValueError:
            doc = {}
        accounts = doc.get("accounts") or []
        if code != 0 or not doc.get("loggedIn"):
            return None, "wrangler is not logged in on this Mac (run `wrangler login`)"
        if len(accounts) != 1 or not accounts[0].get("id"):
            return None, "wrangler's login on this Mac sees %d accounts; the deploy needs exactly one" % len(accounts)
        self.account = accounts[0]["id"]
        self.secrets.append(self.account)
        return self.account, None

    def site_copy(self):
        """site/ as the Pages package holds it (dot files left out), in a fresh folder."""
        target = self.path("deploy", "site")
        shutil.rmtree(self.path("deploy"), ignore_errors=True)
        shutil.copytree(os.path.join(self.code, "site"), target,
                        ignore=lambda folder, names: [n for n in names if n.startswith(".")])
        return target

    def deploy(self, label, dry_run=False):
        """Deploy only the generated site with wrangler's own login."""
        if not dry_run and self.left() < DEPLOY_MIN_S:
            self.decide("deploy skipped: no time left before the next reading; the next run builds again")
            return False
        account, why = (None, None) if dry_run else self.cloudflare_account()
        if not dry_run and not account:
            self.decide("deploy skipped: %s" % why)
            return False
        cmd = self.py("ci/cf_deploy.py", "--site", self.site_copy(), "--domain", self.domain,
                      "--message", "standby %s" % label)
        cmd.append("--dry-run" if dry_run else "--login")
        code, out = self.sh(cmd, min(30 * 60, self.left()), cwd=self.code, env=self.env(CLOUDFLARE_ACCOUNT_ID=account),
                            name="deploy-dry-run" if dry_run else "deploy")
        shutil.rmtree(self.path("deploy"), ignore_errors=True)
        self.decide("%s: %s (exit %s)" % ("deploy dry run" if dry_run else "deploy", last_line(out), code))
        return code == 0

    def publish(self, reason, restore=True):
        """Recorder restore (when set up), build, gate, deploy on a pass: the hourly publish when GitHub is quiet."""
        if self.shadow:
            self.decide("would %sbuild, gate against https://%s and deploy on a pass (%s)" % (
                "restore from the recorder, " if restore else "", self.domain, reason))
            return
        if self.left() < BUILD_MIN_S:
            self.decide("no build (%s): %.0f minutes left before the next reading; a later run builds" % (
                reason, self.left() / 60))
            return
        if restore:
            self.restore_recorder()
        result = self.build(reason)
        self.push_pending()
        if result["gate"] == 0:
            self.decide("gate passed (%s, %d s): %s" % (reason, result["seconds"], result["line"]))
            self.deploy(reason)
        else:
            self.decide("gate failed (%s, exit %s): nothing deployed; %s; blocking: %s" % (
                reason, result["gate"], result["line"], "; ".join(result["blocking"][:5]) or "see output/gate.txt"))

    # ------------------------------------------------------------ the states

    def run(self):
        now = self.clock()
        slot, boundary = position(now)
        if self.state["state"] == NORMAL and slot == "tick":
            return 0                                    # NORMAL at :27 and :57: nothing to do
        with self.locked() as got:
            if not got:
                self.log("another standby run holds the lock: this one exits")
                return 0
            self.start_deadline(boundary + DEADLINE_AFTER_S)
            try:
                if self.state["state"] == NORMAL:
                    return self.normal(boundary, now)
                self.stay_awake()
                return self.takeover_tick(boundary) if slot == "tick" else self.takeover_check(boundary)
            except Deadline:
                self.decide("hard deadline %s reached: the run was stopped" % utc(self.until))
                return 1
            finally:
                signal.alarm(0)
                self.until = None       # the watchdog thread stands down

    def assess(self, boundary):
        state, _ = self.site()
        if state not in ("ok", "none", "invalid"):       # an answer of any kind: this Mac has internet
            return judge(boundary, False, None, None, None)
        self.read_vars()
        ticks, publishes = self.gh_runs("tick.yml"), self.gh_runs("publish.yml")
        return judge(boundary, True, ticks, publishes, self.branch_stamp(boundary))

    def normal(self, boundary, now):
        if now - boundary < JUDGE_AFTER_S:
            self.log("the %s boundary passed %.0f s ago: too early to judge" % (hhmm(boundary), now - boundary))
            return 0
        self.refresh_code(deps=False)
        quiet, reasons, notes = self.assess(boundary)
        if not quiet:
            self.decide("not quiet for %s: %s" % (hhmm(boundary), "; ".join(reasons)))
            self.refresh_store()        # keeps store/ near the branch tip; pushes what a TAKEOVER left unpushed
            return 0
        self.decide("GitHub is quiet for %s (%s): %s" % (hhmm(boundary), "; ".join(notes),
                                                        "would take over" if self.shadow else "taking over"))
        self.set_state(TAKEOVER)
        self.notify(NOTE_TAKEOVER)
        self.stay_awake()
        return self.catch_up(boundary)

    def catch_up(self, boundary):
        if self.shadow:
            self.decide("would catch up: recorder restore when set up, a late %s reading only if it passed less than "
                        "10 minutes ago, then build, gate, deploy" % hhmm(boundary))
            return 0
        self.refresh_code()
        self.refresh_store()
        self.restore_recorder()
        held = capture.boundary_stamp(capture.stored_names(self.store), boundary, PERIOD)
        ago = self.clock() - boundary
        if held:
            self.log("no late reading: %s already has a snapshot (%s)" % (hhmm(boundary), held))
        elif ago < LATE_S:
            self.capture(boundary, late=True)
        else:
            self.log("no late reading: %s passed %.0f s ago, 10 minutes or more" % (hhmm(boundary), ago))
        self.push_pending()
        self.publish("catch-up", restore=False)
        return 0

    def takeover_tick(self, boundary):
        self.refresh_code(deps=not self.shadow)
        self.refresh_store()
        self.read_vars()
        wait = boundary - BACK_CHECK_S - self.clock()
        if wait > 0:
            self.sleep(wait)
        ticks = self.gh_runs("tick.yml", timeout=30)
        run = back_for(boundary, ticks)
        if run:
            self.decide("GitHub's tick.yml run for %s is %s: this Mac does nothing" % (hhmm(boundary), said(run)))
            return 0
        why = ticks.kind if isinstance(ticks, GhError) else "no started tick.yml run"
        if self.shadow:
            self.decide("would take the %s reading (%s)%s" % (hhmm(boundary), why, ", then build, gate and deploy"
                                                              if boundary % 3600 == 0 else ""))
            return 0
        self.log("taking the %s reading: %s" % (hhmm(boundary), why))
        self.capture(boundary)
        self.push_pending()
        if boundary % 3600 == 0:
            self.publish("hourly")
        elif self.site_behind():
            self.publish("catch-up")
        return 0

    def takeover_check(self, boundary):
        self.refresh_code(deps=False)
        ticks = self.gh_runs("tick.yml")
        if returned(boundary, ticks):
            self.set_state(NORMAL)
            self.decide("GitHub's tick.yml runs succeeded for %s and %s: back to NORMAL" % (
                hhmm(boundary - PERIOD), hhmm(boundary)))
            self.notify(NOTE_BACK)
            return 0
        self.refresh_store()
        held = capture.boundary_stamp(capture.stored_names(self.store), boundary, PERIOD)
        late = not held and self.clock() - boundary < LATE_S
        if late or self.site_behind():
            self.log("catching up: %s" % ("the %s reading is missing" % hhmm(boundary) if late
                                          else "the site lacks the last on-the-hour reading"))
            return self.catch_up(boundary)
        self.decide("nothing due for %s: the reading is there or too late, the site is current (%s)" % (
            hhmm(boundary), "gh: %s" % ticks.kind if isinstance(ticks, GhError) else "GitHub not back"))
        return 0

    # ------------------------------------------------------------ commands

    def set_mode(self, mode):
        with self.locked() as got:
            if not got:
                print("a standby run is active; try again in a few minutes")
                return 1
            os.makedirs(self.home, exist_ok=True)
            with open(self.path("mode"), "w") as fh:
                fh.write(mode + "\n")
            self.mode = mode
            self.set_state(NORMAL)
            self.decide("mode set to %s; state NORMAL" % mode.upper())
        print("standby: %s, state NORMAL" % mode.upper())
        return 0

    def status(self):
        print("home:  %s" % self.home)
        print("mode:  %s" % ("LIVE" if not self.shadow else
                             "SHADOW (decides and logs; no reading, commit, push, deploy or notification)"))
        print("state: %s%s" % (self.state["state"].upper(), " since %s" % self.state["since"]
                               if self.state.get("since") else ""))
        if os.path.isdir(os.path.join(self.store, ".git")):
            base, head = self.rev(BASE_REF), self.rev("HEAD")
            if base and head and base != head:
                code, out = self.git("rev-list", "--count", "%s..HEAD" % base, timeout=30)
                print("store: commits not yet on origin/data (%s); pushed at the next run GitHub accepts" % (
                    out.strip() if code == 0 else "a squash"))
            else:
                print("store: in step with origin/data as last seen (%s)" % (head or "?")[:7])
        else:
            print("store: not cloned (run ci/standby/install.sh)")
        code, _ = self.sh(["launchctl", "print", "gui/%d/%s" % (os.getuid(), LABEL)], 20)
        print("agent: %s" % ("loaded (%s)" % LABEL if code == 0 else "not loaded"))
        print("last decisions:")
        for line in (self.state.get("decisions") or [])[-10:]:
            print("  " + line)
        return 0

    def rehearse(self, deploy=False, first_deploy=False):
        """Regardless of GitHub: refresh code and store, build, gate; stop before the deploy (or deploy). Never
        commits or pushes; store/ is left as it was found. first_deploy: the gate passes an address that serves no build
        yet (qa/gate.py --first-deploy), the Mac's way to a first deployment at https://<VM_DOMAIN>."""
        with self.locked() as got:
            if not got:
                print("a standby run is active; try again in a few minutes")
                return 1
            self.echo = True
            self.until = self.clock() + 45 * 60
            t0 = self.clock()
            self.log("rehearsal%s%s: start" % (" with a deploy" if deploy else "",
                                                ", as a first deployment (--first-deploy)" if first_deploy else ""))
            self.refresh_code()
            self.refresh_store(push=False, tidy=True)   # never pushes; a reading a cut-short run left is committed
            self.read_vars()
            result = self.build("rehearsal", commit=False, first_deploy=first_deploy)
            print("gate: exit %s, %d s" % (result["gate"], result["seconds"]))
            print("gate line: %s" % result["line"])
            print("gate last line: %s" % result["last"])
            ok = result["gate"] == 0
            if ok and deploy:
                ok = self.deploy("rehearsal")
            elif ok:
                ok = self.access_check() and self.deploy("rehearsal", dry_run=True)
            self.discard()
            self.log("rehearsal: done in %d s, %s" % (self.clock() - t0, "pass" if ok else "FAIL"))
            print("rehearsal: %d s in all" % (self.clock() - t0))
            return 0 if ok else 1

    def access_check(self):
        """Read-only proof that the deploy could run: wrangler's login, one account, the site Worker readable."""
        account, why = self.cloudflare_account()
        if not account:
            self.decide("deploy access: %s" % why)
            return False
        wrangler = os.path.join(self.code, "hosting", "node_modules", ".bin", "wrangler")
        code, out = self.sh([wrangler, "deployments", "list", "--config", os.path.join("hosting", "wrangler.toml")], 120,
                            cwd=self.code, env=self.env(CLOUDFLARE_ACCOUNT_ID=account, CI="true"),
                            name="deployments-list")
        self.decide("deploy access: wrangler login with one account; listing the site Worker's deployments %s" % (
            "works" if code == 0 else "failed: %s" % last_line(out)))
        return code == 0

    def prepare(self):
        os.makedirs(self.home, exist_ok=True)
        self.echo = True
        self.refresh_code()
        self.ensure_store()
        if not os.path.exists(self.path("mode")):
            with open(self.path("mode"), "w") as fh:
                fh.write(SHADOW + "\n")
        self.save_state()
        if not os.path.isfile(os.path.join(self.code, "ci", "standby.py")):
            print("code/ (origin/main) has no ci/standby.py: merge the standby into main and push it first")
            return 1
        return 0

    def plist(self, python, path):
        with open(os.path.join(HERE, "standby", "agent.plist")) as fh:
            template = fh.read()
        print(render_plist(template, {"LABEL": LABEL, "PYTHON": python, "HOME_DIR": self.home, "PATH": path,
                                      "USER_HOME": os.path.expanduser("~")}), end="")
        return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    for name in ("run", "status", "arm", "disarm", "prepare"):
        sub.add_parser(name)
    p = sub.add_parser("rehearse")
    p.add_argument("--deploy", action="store_true", help="also deploy the build to Cloudflare (once, in a safe window)")
    p.add_argument("--first-deploy", action="store_true",
                   help="by hand only: no address serves a build yet, so the gate does not compare history (qa/gate.py)")
    p = sub.add_parser("plist")
    p.add_argument("--python", required=True)
    p.add_argument("--path", required=True)
    args = parser.parse_args()
    os.environ.update(GIT_TERMINAL_PROMPT="0", GH_PROMPT_DISABLED="1")
    standby = Standby()
    if args.cmd == "run":
        try:
            return standby.run()
        except Exception as exc:  # noqa: BLE001  (one line in the log, never a silent death)
            standby.log("run failed: %s: %s" % (type(exc).__name__, str(exc)[:300]))
            return 1
    if args.cmd == "status":
        return standby.status()
    if args.cmd in ("arm", "disarm"):
        return standby.set_mode(LIVE if args.cmd == "arm" else SHADOW)
    if args.cmd == "rehearse":
        return standby.rehearse(deploy=args.deploy, first_deploy=args.first_deploy)
    if args.cmd == "plist":
        return standby.plist(args.python, args.path)
    return standby.prepare()


if __name__ == "__main__":
    sys.exit(main())
