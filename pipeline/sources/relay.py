#!/usr/bin/env python3
"""Half-hourly copies of Variational's stats API before our own capture, kept by a public relay.

The public GitHub repository cryptgaku/fr-relay commits a raw copy of the Omni stats endpoint `/metadata/stats`
(the earlier response shape that wayback.py reads) every 15 minutes since 17 Oct 2026 08:31 UTC, and the UTC time
of each pull in `ts.txt`. Its copy of 24 Nov 2026 00:00 equals the capture loop's snapshot of that boundary in every
field the earlier shape carries.

`fill` takes, for each half-hourly boundary from FIRST to LAST that no stored snapshot covers, the copy pulled
within a minute of it, converts it with wayback.convert and writes it to the seed folder as <stamp>.json.gz, where
the market builder reads it like any other snapshot. The boundaries are the capture loop's, so a day sealed from
these copies is sampled as a live day is. FIRST is the first boundary that closes a UTC day of its own (a copy
before 12:00 UTC belongs to the day before, which the relay does not reach); LAST is the end of 22 Nov 2026, the
first day of our own capture. A copy is not used when it does not parse, is an error body (the API answers 429
"Service is busy"), is the same file as the copy before it (the pull failed and the old file was committed again),
repeats the counters of the copy before it, or does not tie to its own listings. A boundary without a usable copy
stays empty; nothing is estimated.

    /usr/bin/python3 pipeline/sources/relay.py             clone or update the relay, check every copy, fill
    /usr/bin/python3 pipeline/sources/relay.py --offline   the same from the clone on disk
    /usr/bin/python3 pipeline/sources/relay.py --scan      check every copy and print the counts only

The market builder calls `fill` on every run. Once <store>/relay.json records a fill, it reads and calls nothing.
"""
import glob
import gzip
import json
import os
import subprocess
import sys
from datetime import datetime, timedelta

if __name__ == "__main__":
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from sources.wayback import convert   # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
STORE = os.environ.get("VM_STORE") or os.path.join(ROOT, ".cache", "store")
SNAPSHOT_DIRS = [p for p in os.environ.get("VM_SNAPSHOTS", "").split(os.pathsep) if p] or [
    os.path.join(ROOT, ".cache", "snapshots_seed"), os.path.join(ROOT, ".cache", "snapshots"), os.path.join(STORE, "snapshots")]
SEED_DIR = next((p for p in SNAPSHOT_DIRS if os.path.basename(os.path.normpath(p)) == "snapshots_seed"), SNAPSHOT_DIRS[0])
REPO = "https://github.com/cryptgaku/fr-relay.git"
CLONE = os.environ.get("VM_RELAY") or os.path.join(ROOT, ".cache", "relay")
INDEX = os.path.join(STORE, "relay.json")
FIRST = datetime(2026, 10, 17, 12, 0)
LAST = datetime(2026, 11, 23, 0, 0)
STEP = timedelta(minutes=30)
NEAR = timedelta(seconds=60)


def git(*args, inp=None):
    r = subprocess.run(["git", "-C", CLONE] + list(args), input=inp, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if r.returncode != 0:
        raise RuntimeError("git %s failed: %s" % (args[0], r.stderr.decode(errors="replace").strip()[-300:]))
    return r.stdout


def update(log):
    if os.path.isdir(os.path.join(CLONE, ".git")):
        git("fetch", "-q", "origin")
        git("reset", "-q", "--hard", "origin/HEAD")
    else:
        os.makedirs(os.path.dirname(CLONE), exist_ok=True)
        r = subprocess.run(["git", "clone", "-q", REPO, CLONE], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if r.returncode != 0:
            raise RuntimeError("git clone failed: %s" % r.stderr.decode(errors="replace").strip()[-300:])
    log("relay: %s at %s" % (REPO, git("rev-parse", "HEAD").decode().strip()[:12]))


class Blobs:
    """Reads blobs through one `git cat-file --batch` process."""

    def __init__(self):
        self.p = subprocess.Popen(["git", "-C", CLONE, "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def get(self, spec):
        self.p.stdin.write(spec.encode() + b"\n")
        self.p.stdin.flush()
        head = self.p.stdout.readline().split()
        if len(head) < 3 or head[1] == b"missing":
            return None, None
        body = self.p.stdout.read(int(head[2]))
        self.p.stdout.read(1)
        return head[0].decode(), body

    def close(self):
        self.p.stdin.close()
        self.p.stdout.close()
        self.p.wait()


def parse_ts(s):
    return datetime.strptime(s.strip()[:19], "%Y-%m-%dT%H:%M:%S")


def scan(swaps=None):
    """One row per relay commit, oldest first: {commit, t, status, blob, v1}. `v1` is kept for usable copies only.

    status: ok, missing (no vari.json), empty, busy (the API's 429 answer), html, truncated, not_json, error_body
    (JSON without listings), same_file (the copy before it byte for byte), same_counters, untied (totals do not tie).
    """
    lines = git("log", "--reverse", "--format=%H %ct").decode().split("\n")
    blobs, rows, prev_blob, prev_sig = Blobs(), [], None, None
    try:
        for line in lines:
            if not line.strip():
                continue
            sha, ct = line.split()
            _, ts = blobs.get(sha + ":ts.txt")
            try:
                t = parse_ts(ts.decode()) if ts else datetime.utcfromtimestamp(int(ct))
            except ValueError:
                t = datetime.utcfromtimestamp(int(ct))
            blob, body = blobs.get(sha + ":vari.json")
            row = {"commit": sha, "t": t, "blob": blob, "status": "ok", "v1": None}
            rows.append(row)
            if blob is None:
                row["status"] = "missing"
                continue
            if blob == prev_blob:
                row["status"] = "same_file"
                continue
            prev_blob = blob
            if not body.strip():
                row["status"] = "empty"
                continue
            try:
                v1 = json.loads(body)
            except ValueError:
                text = body[:400].decode(errors="replace").lower()
                row["status"] = ("busy" if "busy" in text or "429" in text else "html" if "<" in text[:20]
                                 else "truncated" if body.lstrip()[:1] in (b"{", b"[") else "not_json")
                continue
            if not isinstance(v1, dict) or not isinstance(v1.get("listings"), list):
                row["status"] = "error_body"
                continue
            try:
                convert(v1, t.strftime("%Y%m%d%H%M%S"), swaps or {})
            except (ValueError, KeyError, TypeError):
                row["status"] = "untied"
                continue
            sig = (v1["cumulative_volume"], v1["total_volume_24h"], v1["open_interest"])
            if sig == prev_sig:
                row["status"] = "same_counters"
                continue
            prev_sig = sig
            row["v1"] = v1
    finally:
        blobs.close()
    return rows


def stamps_on_disk():
    out = set()
    for folder in SNAPSHOT_DIRS:
        for path in glob.glob(os.path.join(folder, "*.json.gz")):
            out.add(os.path.basename(path)[:14])
    return out


def names_today():
    """Swap listing name -> ticker, from the newest snapshot in today's response shape."""
    files = sorted((os.path.basename(p), p) for folder in SNAPSHOT_DIRS for p in glob.glob(os.path.join(folder, "*.json.gz")))
    for _, path in reversed(files):
        with gzip.open(path, "rt", encoding="utf-8") as fh:
            d = json.load(fh)
        if any("contract_type" in l for l in d.get("listings", [])):
            return {l["name"]: l["ticker"] for l in d["listings"] if l.get("contract_type") == "swap"}
    return {}


def boundaries():
    b = FIRST
    while b <= LAST:
        yield b
        b += STEP


def pick(rows):
    """{boundary: the usable copy nearest it within NEAR}, and {boundary: why there is none}."""
    got, why = {}, {}
    by_min = {}
    for r in rows:
        by_min.setdefault(r["t"].replace(second=0) , []).append(r)
    for b in boundaries():
        near = [r for m in (b - timedelta(minutes=1), b, b + timedelta(minutes=1)) for r in by_min.get(m, [])
                if abs(r["t"] - b) <= NEAR]
        ok = [r for r in near if r["v1"] is not None]
        if ok:
            got[b] = min(ok, key=lambda r: (abs(r["t"] - b), r["t"]))
        else:
            why[b] = ",".join(sorted({r["status"] for r in near})) or "no copy"
    return got, why


def report(rows, log):
    counts = {}
    for r in rows:
        counts[r["status"]] = counts.get(r["status"], 0) + 1
    log("relay: %d commits %s to %s; %s" % (len(rows), rows[0]["t"], rows[-1]["t"],
                                            ", ".join("%s %d" % kv for kv in sorted(counts.items(), key=lambda kv: -kv[1]))))
    gaps = [(b["t"] - a["t"], a["t"], b["t"]) for a, b in zip(rows, rows[1:])]
    late = [g for g in gaps if g[0] > timedelta(minutes=16)]
    log("relay: %d gaps over 16 minutes between commits%s" % (len(late), "; longest: " + ", ".join(
        "%s to %s (%s)" % (a, b, d) for d, a, b in sorted(late, reverse=True)[:5]) if late else ""))
    return counts


def fill(offline=False, log=print, force=False):
    """Write the converted copies the seed folder lacks. Returns the number written, or None when nothing ran."""
    if os.path.exists(INDEX) and not force:
        return None
    try:
        if not offline:
            update(log)
        elif not os.path.isdir(os.path.join(CLONE, ".git")):
            log("relay: no clone at %s (offline): nothing filled" % CLONE)
            return None
        swaps = names_today()
        rows = scan(swaps)
    except (OSError, RuntimeError) as exc:
        log("relay: not read (%s); the days stay as they are" % str(exc)[:200])
        return None
    counts = report(rows, log)
    got, why = pick(rows)
    have = stamps_on_disk()
    os.makedirs(SEED_DIR, exist_ok=True)
    written, covered, renamed = [], [], set()
    for b in sorted(got):
        stamp = b.strftime("%Y%m%dT%H%MZ")
        if stamp in have:
            covered.append(stamp)
            continue
        r = got[b]
        out, unmatched = convert(r["v1"], r["t"].strftime("%Y%m%d%H%M%S"), swaps)
        renamed.update("%s->%s" % (a, c) for a, _n, c in unmatched)
        out.pop("_archive", None)
        out["_relay"] = {"repo": REPO, "commit": r["commit"], "pulled_at": r["t"].strftime("%Y-%m-%dT%H:%M:%SZ"),
                         "note": "earlier response shape, converted by pipeline/sources/relay.py"}
        with gzip.open(os.path.join(SEED_DIR, stamp + ".json.gz"), "wt", encoding="utf-8") as fh:
            json.dump(out, fh, separators=(",", ":"))
        written.append(stamp)
    n = sum(1 for _ in boundaries())
    log("relay: %d half-hourly boundaries %s to %s: %d written to %s, %d already on disk, %d without a usable copy"
        % (n, FIRST, LAST, len(written), SEED_DIR, len(covered), len(why)))
    if why:
        log("  without a usable copy: %s" % ", ".join("%s (%s)" % (b.strftime("%Y-%m-%dT%H:%MZ"), w) for b, w in sorted(why.items())))
    if renamed:
        log("  swaps named by rule (no listing of that name today): %s" % ", ".join(sorted(renamed)))
    os.makedirs(STORE, exist_ok=True)
    with open(INDEX, "w", encoding="utf-8") as fh:
        json.dump({"repo": REPO, "commit": rows[-1]["commit"], "commits": len(rows), "statuses": counts,
                   "first": FIRST.strftime("%Y-%m-%dT%H:%MZ"), "last": LAST.strftime("%Y-%m-%dT%H:%MZ"),
                   "written": written, "on_disk": covered,
                   "no_copy": {b.strftime("%Y-%m-%dT%H:%MZ"): w for b, w in sorted(why.items())}}, fh, indent=1)
        fh.write("\n")
    return len(written)


def main():
    if "--scan" in sys.argv:
        if "--offline" not in sys.argv:
            update(print)
        rows = scan(names_today())
        report(rows, print)
        got, why = pick(rows)
        midnights = [b for b in boundaries() if b.hour == 0 and b.minute == 0]
        print("relay: usable copy within a minute of %d of %d boundaries; of %d midnights %d" % (
            len(got), len(got) + len(why), len(midnights), sum(1 for b in midnights if b in got)))
        for b in midnights:
            if b not in got:
                print("  midnight without a usable copy: %s (%s)" % (b, why[b]))
        return 0
    fill(offline="--offline" in sys.argv, force="--force" in sys.argv)
    return 0


if __name__ == "__main__":
    sys.exit(main())
