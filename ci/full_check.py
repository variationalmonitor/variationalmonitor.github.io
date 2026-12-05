#!/usr/bin/env python3
"""Which code has passed the push's full page check, so that an hourly publish leaves the layout-shift check out only for
code that passed it (audit B13, 5 Dec 2026). Python standard library and git only.

    ci/full_check.py passed --store DIR [--code DIR]    exit 0 when this code has a recorded pass, else 1 (and why)
    ci/full_check.py record --store DIR [--code DIR]    record a pass for this code (after a gate without --no-shift passed)
    ci/full_check.py fingerprint [--code DIR]            print this code's fingerprint

The full check is qa/gate.py --render without --no-shift: the layout-shift check, and the controls check blocking. A push
and a run by hand always run it; any other run (hourly, report, the fallback schedule, the standby) runs it too unless
`passed` finds this code's fingerprint, so a revision whose push check failed never ships on an hourly run with the check
left out. The first such run after a failed push costs about two to three minutes more (277 s against 118 s for the gate,
medians of 4 Dec 2026) and may be held by the check, as the push was.

The fingerprint: SHA-256 over the git tree ids at the checkout's HEAD of everything a push that publishes may touch
(publish.yml's paths: site, pipeline, qa, ci and publish.yml itself). It ignores files git does not track (site/data,
qa/out, qa/node_modules). No fingerprint (not a git checkout): never passed.

The record: checks/full_check.json in the store (the data branch, written only by the jobs, the standby included), the
last KEEP passes as {"code", "at"}; the publish job commits it with the store when the numbers passed, which they did
when the gate passed.
"""
import argparse
import datetime as dt
import hashlib
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PATHS = ("site", "pipeline", "qa", "ci", ".github/workflows/publish.yml")      # publish.yml's push paths
RECORD = os.path.join("checks", "full_check.json")
KEEP = 50


def fingerprint(code=ROOT):
    """Twelve hex characters naming the code at HEAD, or None when it cannot be read."""
    try:
        proc = subprocess.run(["git", "-C", code, "rev-parse"] + ["HEAD:%s" % p for p in PATHS], stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, universal_newlines=True, timeout=60)
    except (OSError, subprocess.SubprocessError):
        return None
    ids = proc.stdout.split()
    if proc.returncode != 0 or len(ids) != len(PATHS):
        return None
    return hashlib.sha256(" ".join("%s=%s" % pair for pair in zip(PATHS, ids)).encode()).hexdigest()[:12]


def load(store):
    try:
        with open(os.path.join(store, RECORD)) as fh:
            doc = json.load(fh)
        passes = doc.get("passes")
        return [p for p in passes if isinstance(p, dict) and isinstance(p.get("code"), str)] if isinstance(passes, list) else []
    except (OSError, ValueError, AttributeError):
        return []


def passed(store, code=ROOT):
    """(True | False, why)."""
    fp = fingerprint(code)
    if fp is None:
        return False, "the code's fingerprint cannot be read (not a git checkout): the full check runs"
    hit = next((p for p in load(store) if p["code"] == fp), None)
    if hit is None:
        return False, "code %s has no recorded pass of the full page check: it runs now (layout shift, controls blocking)" % fp
    return True, "code %s passed the full page check at %s: the layout-shift check is left out" % (fp, hit.get("at"))


def record(store, code=ROOT, now=None):
    fp = fingerprint(code)
    if fp is None:
        return None
    at = (now or dt.datetime.utcnow()).strftime("%Y-%m-%dT%H:%M:%SZ")
    passes = [p for p in load(store) if p["code"] != fp] + [{"code": fp, "at": at}]
    path = os.path.join(store, RECORD)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".tmp", "w") as fh:
        json.dump({"passes": passes[-KEEP:]}, fh, indent=1)
        fh.write("\n")
    os.replace(path + ".tmp", path)
    return fp


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    for name in ("passed", "record"):
        p = sub.add_parser(name)
        p.add_argument("--store", required=True)
        p.add_argument("--code", default=ROOT)
    p = sub.add_parser("fingerprint")
    p.add_argument("--code", default=ROOT)
    args = parser.parse_args()
    if args.cmd == "fingerprint":
        fp = fingerprint(args.code)
        print(fp or "none")
        return 0 if fp else 1
    if args.cmd == "passed":
        ok, why = passed(args.store, args.code)
        print("full page check: %s" % why)
        return 0 if ok else 1
    fp = record(args.store, args.code)
    print("full page check: %s" % ("pass recorded for code %s in %s" % (fp, os.path.join(args.store, RECORD)) if fp
                                   else "no fingerprint, nothing recorded"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
