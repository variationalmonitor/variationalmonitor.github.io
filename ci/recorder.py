#!/usr/bin/env python3
"""Readings the recorder took (recorder/worker.js) brought into a store folder. Python standard library only.

    ci/recorder.py list [--url URL] [--store DIR]          what the recorder holds; with --store, which the store lacks
    ci/recorder.py restore --store DIR [--url URL] [--commit] [--dry-run]

The recorder serves what it holds at <URL>/recorder/index.json and <URL>/recorder/<key>, GET only, no token. It holds
a reading only when the collector's snapshot of that boundary was not on the data branch four minutes after it, and
for 30 days.

restore: for every recorded reading whose :00 or :30 boundary has no snapshot in DIR/snapshots (ci/capture.py
boundary_stamp, the collector's own rule: any stamp from the boundary to the next one), the body is checked with the
collector's validate() and written as the collector's tick() writes it: snapshots/<stamp>.json.gz, gzip level 9,
mtime 0, through a .tmp file, plus one line in capture/<day>.log by the collector's write_log(), marked
"source": "recorder". The stamp is the recorder's key, the UTC minute its response ended, so the reading keeps its
true time, about four minutes after the boundary (never moved to the boundary). The book samples a collector run
takes (exec/, books/, panel/) cannot be had afterwards and are not written. A reading whose boundary already has a
snapshot is left alone. With --commit, what was written goes to the data branch through ci/datastore.py commit_push,
the store's normal commit path. Exit 1 when the list, a needed body or the commit could not be had; a body that fails
validate() is reported and skipped, as the collector would have dropped it.
"""
import argparse
import calendar
import datetime as dt
import gzip
import json
import os
import re
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import capture        # noqa: E402  (validate, boundary_stamp, stored_names, write_log: the collector's own)
import datastore      # noqa: E402  (commit_push: the store's commit path)
import store_copy     # noqa: E402  (fetch: plain HTTPS with retries, as the store copy restore uses)

DEFAULT_URL = "https://varmonitor.xyz"
PERIOD_S = 1800
KEY_RE = re.compile(r"^\d{8}T\d{4}Z$")


def log(msg):
    print(msg, flush=True)


def warn(msg):
    print("::warning title=Recorder::%s" % msg, flush=True)


def epoch(text):
    """'2026-12-01T10:04:01.234Z' (the Worker's toISOString) to epoch seconds; None when it does not parse."""
    try:
        return calendar.timegm(time.strptime(str(text)[:19], "%Y-%m-%dT%H:%M:%S"))
    except ValueError:
        return None


def stamp_epoch(stamp):
    return calendar.timegm(time.strptime(stamp, "%Y%m%dT%H%MZ"))


def read_index(url, fetcher=store_copy.fetch):
    """The readings the recorder holds, oldest first. Raises RuntimeError when the list cannot be had or read."""
    raw = fetcher(url.rstrip("/") + "/recorder/index.json?t=%d" % int(time.time()))
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise RuntimeError("%s/recorder/index.json is not JSON (%s)" % (url.rstrip("/"), exc))
    if not isinstance(doc, dict) or doc.get("format") != 1 or not isinstance(doc.get("readings"), list):
        raise RuntimeError("%s/recorder/index.json is not the recorder's list" % url.rstrip("/"))
    return sorted((r for r in doc["readings"] if isinstance(r, dict)), key=lambda r: str(r.get("key")))


def plan(reading, names):
    """(boundary epoch or None, why or None) for one listed reading against the store's snapshot names: why is None
    when the reading is needed, else the reason it is left alone."""
    key = str(reading.get("key"))
    if not KEY_RE.match(key):
        return None, "not a reading's key"
    boundary = epoch(reading.get("boundary"))
    if boundary is None or boundary % PERIOD_S:
        return None, "no :00 or :30 boundary in its metadata"
    if not boundary <= stamp_epoch(key) < boundary + PERIOD_S:
        return boundary, "taken outside its boundary's half hour"
    held = capture.boundary_stamp(names, boundary, PERIOD_S)
    if held:
        return boundary, "the store has %s for this boundary" % held
    return boundary, None


def write_snapshot(store, stamp, raw):
    """The collector's write in tick(), line for line: the same file name, gzip settings and .tmp file, so the bytes
    are the ones tick() writes for the same response at the same minute. Returns the size written."""
    path = os.path.join(store, "snapshots", stamp + ".json.gz")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "wb") as fh, gzip.GzipFile(fileobj=fh, mode="wb", compresslevel=9, mtime=0) as gz:
        gz.write(raw)
    os.replace(tmp, path)
    return os.path.getsize(path)


def restore(store, url=DEFAULT_URL, fetcher=store_copy.fetch, dry_run=False, now=None):
    """Bring every needed recorded reading into store. Returns {"written": [stamps], "kept": n, "rejected": [...],
    "failed": [...]}; raises RuntimeError when the list cannot be had."""
    base = url.rstrip("/")
    out = {"written": [], "kept": 0, "rejected": [], "failed": []}
    readings = read_index(base, fetcher)
    log("the recorder holds %d reading%s" % (len(readings), "" if len(readings) == 1 else "s"))
    for reading in readings:
        key = str(reading.get("key"))
        boundary, why = plan(reading, capture.stored_names(store))
        if why:
            out["kept"] += 1
            log("  %s: left alone, %s" % (key, why))
            continue
        if dry_run:
            out["written"].append(key)
            log("  %s: would be written for the %s UTC boundary" % (key, capture.hhmm(boundary)))
            continue
        try:
            raw = fetcher(base + "/recorder/" + key)
        except Exception as exc:     # noqa: BLE001  (every failure is reported, none stops the others)
            out["failed"].append("%s: %s" % (key, exc))
            log("  %s: FAILED, %s" % (key, exc))
            continue
        if isinstance(reading.get("bytes"), int) and len(raw) != reading["bytes"]:
            out["failed"].append("%s: %d bytes, the list says %d" % (key, len(raw), reading["bytes"]))
            log("  %s: FAILED, %d bytes, the list says %d" % (key, len(raw), reading["bytes"]))
            continue
        if raw[:2] == b"\x1f\x8b":
            raw = gzip.decompress(raw)  # a body the runtime did not decode; curl --compressed would have
        try:
            _, summary = capture.validate(raw)
        except ValueError as exc:
            out["rejected"].append("%s: %s" % (key, exc))
            warn("%s not restored: %s (the collector would have dropped it too)" % (key, exc))
            continue
        size = write_snapshot(store, key, raw)
        ended = reading.get("ended")
        t = epoch(ended)
        t = stamp_epoch(key) if t is None else t       # the log line's time: when the response ended, as tick() logs
        capture.write_log(store, dict(summary, t=capture.iso(t)[:19] + "Z", ok=True, stamp=key, bytes=size, attempts=1,
                                      waited_s=0.0, source="recorder", boundary=reading.get("boundary"),
                                      fetch_started=reading.get("started"), fetch_ended=ended,
                                      restored_at=(now or dt.datetime.utcnow()).strftime("%Y-%m-%dT%H:%M:%SZ")))
        out["written"].append(key)
        log("  %s: written for the %s UTC boundary, %d bytes (%d listings)" % (
            key, capture.hhmm(boundary), size, summary["listings"]))
    return out


def commit(store, written):
    """Commit and push what restore wrote, through the store's own path. Returns the commit_push result."""
    message = "restore %d recorded reading%s: %s" % (len(written), "" if len(written) == 1 else "s", " ".join(written))
    return datastore.commit_push(store, message)


def list_readings(url=DEFAULT_URL, store=None, fetcher=store_copy.fetch):
    readings = read_index(url, fetcher)
    names = capture.stored_names(store) if store else None
    for r in readings:
        line = "%s  boundary %s  ended %s  HTTP %s  %s bytes" % (r.get("key"), r.get("boundary"), r.get("ended"),
                                                                 r.get("status"), r.get("bytes"))
        if names is not None:
            _, why = plan(r, names)
            line += "  " + ("MISSING from the store" if why is None else "left alone: " + why)
        log(line)
    log("%d reading%s held" % (len(readings), "" if len(readings) == 1 else "s"))
    return readings


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("list")
    p.add_argument("--url", default=DEFAULT_URL, help="the site address the recorder's route is on")
    p.add_argument("--store", help="a store folder: say which readings it lacks")
    p = sub.add_parser("restore")
    p.add_argument("--store", required=True, help="a store folder, normally a checkout of the data branch")
    p.add_argument("--url", default=DEFAULT_URL, help="the site address the recorder's route is on")
    p.add_argument("--commit", action="store_true", help="commit and push what was written (ci/datastore.py)")
    p.add_argument("--dry-run", action="store_true", help="say what would be written, write nothing")
    args = parser.parse_args()
    try:
        if args.cmd == "list":
            list_readings(args.url, args.store)
            return 0
        result = restore(args.store, args.url, dry_run=args.dry_run)
    except RuntimeError as exc:
        log("FAILED: %s" % exc)
        return 1
    log("%s %d, left alone %d, rejected %d, failed %d" % ("would write" if args.dry_run else "written",
        len(result["written"]), result["kept"], len(result["rejected"]), len(result["failed"])))
    code = 1 if result["failed"] else 0
    if args.commit and result["written"] and not args.dry_run:
        try:
            commit(args.store, result["written"])
        except RuntimeError as exc:
            log("FAILED: the commit did not reach the data branch: %s" % exc)
            code = 1
    return code


if __name__ == "__main__":
    sys.exit(main())
