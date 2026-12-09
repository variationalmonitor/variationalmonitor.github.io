#!/usr/bin/env python3
"""Readings the recorder took (recorder/worker.js) brought into a store folder. Python standard library only.

    ci/recorder.py list [--store DIR]                       what the recorder holds; with --store, which the store lacks
    ci/recorder.py restore --store DIR [--commit] [--dry-run]

The recorder has no public address. The restore workflow uses --backup-reader to read saved backups through a
dedicated service authenticated with GitHub Actions OIDC. Local recovery uses the Recorder's KV namespace through
the Wrangler CLI with its own login, or directly through Cloudflare's REST API when CLOUDFLARE_API_TOKEN and
CLOUDFLARE_ACCOUNT_ID are set locally.
The account id is never printed: errors name the API, not the address, and wrangler's output is passed on with ids
and e-mail addresses hidden. --kv-local DIR reads a local wrangler store instead (wrangler dev --persist-to DIR), for
a run against stubs.

restore: for every recorded reading whose :00 or :30 boundary has no snapshot in DIR/snapshots (ci/capture.py
boundary_stamp, the collector's own rule: any stamp from the boundary to the next one), the body is checked with the
collector's validate() and written as the collector's tick() writes it: snapshots/<stamp>.json.gz, gzip level 9,
mtime 0, through a .tmp file, plus one line in capture/<day>.log by the collector's write_log(), marked
"source": "recorder". The stamp is the recorder's key, the UTC minute its response ended, so the reading keeps its
true time, a few minutes after the boundary (never moved to the boundary). The book samples a collector run takes
(exec/, books/, panel/) cannot be had afterwards and are not written. A reading whose boundary already has a snapshot
is left alone. With --commit, what was written goes to the data branch through ci/datastore.py commit_push, the
store's normal commit path. Exit 1 when the list, a needed body or the commit could not be had; a body that fails
validate() is reported and skipped, as the collector would have dropped it.
With --dry-run, read and validate each needed body without writing files or committing. A failed or rejected body
makes the dry run fail. With --backup-reader and no needed body, validate one retained backup if available.
"""
import argparse
import calendar
import datetime as dt
import gzip
import io
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import backup_recovery  # noqa: E402  (the GitHub Actions backup-only reader)
import capture        # noqa: E402  (validate, boundary_stamp, stored_names, write_log: the collector's own)
import datastore      # noqa: E402  (commit_push: the store's commit path)

CONFIG = os.path.join(ROOT, "recorder", "wrangler.toml")
BINDING = "RECORDS"
API = "https://api.cloudflare.com/client/v4"
PERIOD_S = 1800
KEY_RE = re.compile(r"^\d{8}T\d{4}Z$")
NAMESPACE_RE = re.compile(r"^[0-9a-f]{32}$")
NO_PERMISSION = ("the Cloudflare token may not read the recorder's KV namespace (HTTP 403): give CLOUDFLARE_API_TOKEN "
                 "the account permission \"Workers KV Storage: Read\"")
HIDE = [(re.compile(r"\b[0-9a-f]{32}\b"), "[id hidden]"),
        (re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}"), "[e-mail hidden]")]


def log(msg):
    print(msg, flush=True)


def warn(msg):
    print("::warning title=Recorder::%s" % msg, flush=True)


def hide(text):
    for pattern, mask in HIDE:
        text = pattern.sub(mask, text)
    return text


def epoch(text):
    """'2026-12-01T10:06:01.234Z' (the Worker's toISOString) to epoch seconds; None when it does not parse."""
    try:
        return calendar.timegm(time.strptime(str(text)[:19], "%Y-%m-%dT%H:%M:%S"))
    except ValueError:
        return None


def stamp_epoch(stamp):
    return calendar.timegm(time.strptime(stamp, "%Y%m%dT%H%MZ"))


def namespace_id(config=CONFIG):
    """The id of the KV namespace bound as RECORDS in recorder/wrangler.toml (read as text: no TOML parser in 3.9)."""
    with open(config) as fh:
        text = fh.read()
    for block in re.split(r"^\[\[kv_namespaces\]\]\s*$", text, flags=re.M)[1:]:
        block = re.split(r"^\[", block, maxsplit=1, flags=re.M)[0]
        binding = re.search(r'^binding\s*=\s*"([^"]*)"', block, re.M)
        ident = re.search(r'^id\s*=\s*"([^"]*)"', block, re.M)
        if binding and binding.group(1) == BINDING and ident:
            if not NAMESPACE_RE.match(ident.group(1)):
                raise RuntimeError("%s has no KV namespace id yet: create the namespace and put its id there "
                                   "(AGENTS.md, The recorder)" % os.path.relpath(config, ROOT))
            return ident.group(1)
    raise RuntimeError("%s binds no KV namespace as %s" % (os.path.relpath(config, ROOT), BINDING))


def api_error_codes(exc):
    """The error codes in a Cloudflare API error body ({"errors": [{"code": ...}]}), else an empty set."""
    try:
        return {e.get("code") for e in json.loads(exc.read().decode("utf-8")).get("errors") or [] if isinstance(e, dict)}
    except Exception:     # noqa: BLE001  (a body that cannot be read says nothing)
        return set()


def reading(name, expiration, metadata):
    """One listed key as restore uses it: {key, the Worker's metadata..., expires}."""
    out = {"key": name}
    if isinstance(metadata, dict):
        out.update(metadata)
    out["expires"] = (dt.datetime.utcfromtimestamp(expiration).strftime("%Y-%m-%dT%H:%M:%SZ")
                      if isinstance(expiration, (int, float)) else None)
    return out


class RestKV:
    """The namespace through Cloudflare's REST API (keys list and values get), with a token."""
    via = "Cloudflare's API"

    def __init__(self, token, account, namespace, base=API, timeout=60, tries=3, sleep=time.sleep):
        self.token, self.namespace, self.timeout, self.tries, self.sleep = token, namespace, timeout, tries, sleep
        self._root = "%s/accounts/%s/storage/kv/namespaces/%s" % (base.rstrip("/"), urllib.parse.quote(account), namespace)

    def _get(self, path, what):
        last = None
        for attempt in range(self.tries):
            req = urllib.request.Request(self._root + path, headers={"Authorization": "Bearer " + self.token,
                                                                     "User-Agent": "variational-monitor-restore"})
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    return resp.read()
            except urllib.error.HTTPError as exc:
                codes = api_error_codes(exc)
                if exc.code == 403 or 10000 in codes:       # 10000: Cloudflare's "Authentication error"
                    raise RuntimeError(NO_PERMISSION)
                if exc.code == 401:
                    raise RuntimeError("the Cloudflare API refused CLOUDFLARE_API_TOKEN (HTTP 401): it is wrong or expired")
                if exc.code == 404:
                    raise RuntimeError("the Cloudflare API answered HTTP 404 for %s%s" % (what, "" if what.startswith(
                        "value") else ": check the namespace id in recorder/wrangler.toml and the account"))
                last = "HTTP %d" % exc.code
            except (urllib.error.URLError, OSError) as exc:
                last = hide(str(getattr(exc, "reason", exc)))
            if attempt < self.tries - 1:
                self.sleep(2 * (attempt + 1))
        raise RuntimeError("the Cloudflare API could not be read for %s: %s" % (what, last))

    def list(self):
        """Every key, page by page while there is a cursor (a page can be empty with more to come)."""
        out, cursor = [], ""
        for _ in range(1000):
            query = "?limit=1000" + ("&cursor=" + urllib.parse.quote(cursor) if cursor else "")
            raw = self._get("/keys" + query, "the key list")
            try:
                doc = json.loads(raw.decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                raise RuntimeError("the Cloudflare API's key list is not JSON")
            if not doc.get("success", False) or not isinstance(doc.get("result"), list):
                raise RuntimeError("the Cloudflare API's key list failed: %s" % hide(json.dumps(doc.get("errors"))[:300]))
            out += [reading(k.get("name"), k.get("expiration"), k.get("metadata")) for k in doc["result"]
                    if isinstance(k, dict)]
            cursor = (doc.get("result_info") or {}).get("cursor") or ""
            if not cursor:
                return out
        raise RuntimeError("the Cloudflare API's key list did not end after 1000 pages")

    def get(self, key):
        return self._get("/values/" + urllib.parse.quote(key, safe=""), "value %s" % key)


class WranglerKV:
    """The namespace through the wrangler CLI and its own login (--remote), or a local store (--local --persist-to)."""

    def __init__(self, namespace, wrangler="wrangler", local=None, run=subprocess.run):
        self.namespace, self.wrangler, self.run = namespace, wrangler, run
        self.where = ["--local", "--persist-to", local] if local else ["--remote"]
        self.via = "wrangler (local store)" if local else "wrangler"

    def _call(self, args, what):
        cmd = [self.wrangler, "kv", "key"] + args + ["--namespace-id", self.namespace] + self.where
        try:
            proc = self.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=180,
                            env=dict(os.environ, WRANGLER_SEND_METRICS="false"))
        except (OSError, subprocess.SubprocessError) as exc:
            raise RuntimeError("wrangler could not be run for %s (%s): install it and run `wrangler login`" % (what, exc))
        if proc.returncode != 0:
            said = [line for line in proc.stderr.decode("utf-8", "replace").splitlines() + proc.stdout.decode(
                "utf-8", "replace").splitlines() if line.strip()]
            raise RuntimeError("wrangler failed for %s: %s" % (what, hide(" | ".join(said[-3:]))[:400] or "?"))
        return proc.stdout

    def list(self):
        out = self._call(["list"], "the key list")
        text = out.decode("utf-8", "replace")
        start = text.find("[")              # wrangler prints the list as JSON; anything before it is not the list
        try:
            keys = json.loads(text[start:]) if start >= 0 else None
        except ValueError:
            keys = None
        if not isinstance(keys, list):
            raise RuntimeError("wrangler's key list is not JSON: %s" % hide(text.strip()[:200]))
        return [reading(k.get("name"), k.get("expiration"), k.get("metadata")) for k in keys if isinstance(k, dict)]

    def get(self, key):
        return self._call(["get", key], "value %s" % key)


def source(env=None, config=CONFIG, local=None, wrangler="wrangler", backup_reader=False):
    """Use the explicit GitHub reader or the existing local REST/Wrangler options."""
    env = os.environ if env is None else env
    if backup_reader:
        return backup_recovery.BackupReader(env)
    namespace = namespace_id(config)
    if not local and env.get("CLOUDFLARE_API_TOKEN") and env.get("CLOUDFLARE_ACCOUNT_ID"):
        return RestKV(env["CLOUDFLARE_API_TOKEN"], env["CLOUDFLARE_ACCOUNT_ID"], namespace)
    return WranglerKV(namespace, wrangler=wrangler, local=local)


def read_index(kv):
    """(readings oldest first, the names of other keys held, such as the probe's)."""
    keys = kv.list()
    readings = sorted((r for r in keys if KEY_RE.match(str(r.get("key")))), key=lambda r: r["key"])
    others = sorted(str(r.get("key")) for r in keys if not KEY_RE.match(str(r.get("key"))))
    return readings, others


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


def read_backup(kv, item):
    """Read and check one saved response with the collector's normal validation."""
    try:
        raw = kv.get(item["key"])
    except Exception as exc:     # noqa: BLE001  (a failed read need not stop the other backups)
        raise RuntimeError(str(exc)) from None
    if isinstance(item.get("bytes"), int) and len(raw) != item["bytes"]:
        raise RuntimeError("%d bytes, the list says %d" % (len(raw), item["bytes"]))
    cap = backup_recovery.MAX_READING_BYTES
    if raw[:2] == b"\x1f\x8b":
        try:
            with gzip.GzipFile(fileobj=io.BytesIO(raw)) as compressed:
                raw = compressed.read(cap + 1)
        except (OSError, EOFError, zlib.error):
            raise ValueError("invalid gzip body") from None
    if len(raw) > cap:
        raise ValueError("backup body exceeds the size limit")
    _, summary = capture.validate(raw)
    return raw, summary


def restore(store, kv, dry_run=False, now=None, verify_sample=False):
    """Restore needed readings, or validate them in memory for a dry run. Returns counts and validated stamps."""
    out = {"written": [], "kept": 0, "rejected": [], "failed": [], "sampled": 0}
    readings, _ = read_index(kv)
    log("the recorder holds %d reading%s (read through %s)" % (len(readings), "" if len(readings) == 1 else "s", kv.via))
    for item in readings:
        key = item["key"]
        names = capture.stored_names(store)
        if dry_run:
            names.extend(out["written"])
        boundary, why = plan(item, names)
        if why:
            out["kept"] += 1
            log("  %s: left alone, %s" % (key, why))
            continue
        try:
            raw, summary = read_backup(kv, item)
        except RuntimeError as exc:
            out["failed"].append("%s: %s" % (key, exc))
            log("  %s: FAILED, %s" % (key, exc))
            continue
        except ValueError as exc:
            out["rejected"].append("%s: %s" % (key, exc))
            warn("%s not restored: %s (the collector would have dropped it too)" % (key, exc))
            continue
        if dry_run:
            out["written"].append(key)
            log("  %s: validated for the %s UTC boundary" % (key, capture.hhmm(boundary)))
            continue
        size = write_snapshot(store, key, raw)
        ended = item.get("ended")
        t = epoch(ended)
        t = stamp_epoch(key) if t is None else t       # the log line's time: when the response ended, as tick() logs
        capture.write_log(store, dict(summary, t=capture.iso(t)[:19] + "Z", ok=True, stamp=key, bytes=size, attempts=1,
                                      waited_s=0.0, source="recorder", boundary=item.get("boundary"),
                                      fetch_started=item.get("started"), fetch_ended=ended,
                                      restored_at=(now or dt.datetime.utcnow()).strftime("%Y-%m-%dT%H:%M:%SZ")))
        out["written"].append(key)
        log("  %s: written for the %s UTC boundary, %d bytes (%d listings)" % (
            key, capture.hhmm(boundary), size, summary["listings"]))
    if dry_run and verify_sample and readings and not (out["written"] or out["failed"] or out["rejected"]):
        try:
            read_backup(kv, readings[-1])
            out["sampled"] = 1
        except RuntimeError as exc:
            out["failed"].append(str(exc))
        except ValueError as exc:
            out["rejected"].append(str(exc))
    return out


def commit(store, written):
    """Commit and push what restore wrote, through the store's own path. Returns the commit_push result."""
    message = "restore %d recorded reading%s: %s" % (len(written), "" if len(written) == 1 else "s", " ".join(written))
    return datastore.commit_push(store, message)


def list_readings(kv, store=None):
    readings, others = read_index(kv)
    names = capture.stored_names(store) if store else None
    for r in readings:
        line = "%s  boundary %s  ended %s  HTTP %s  %s bytes" % (r.get("key"), r.get("boundary"), r.get("ended"),
                                                                 r.get("status"), r.get("bytes"))
        if names is not None:
            _, why = plan(r, names)
            line += "  " + ("MISSING from the store" if why is None else "left alone: " + why)
        log(line)
    log("%d reading%s held (read through %s)%s" % (len(readings), "" if len(readings) == 1 else "s", kv.via,
                                                    "; other keys: " + ", ".join(others) if others else ""))
    return readings


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    for name in ("list", "restore"):
        p = sub.add_parser(name)
        p.add_argument("--store", required=name == "restore",
                       help="a store folder, normally a checkout of the data branch" if name == "restore"
                       else "a store folder: say which readings it lacks")
        p.add_argument("--config", default=CONFIG, help="the recorder's wrangler.toml (its KV namespace id)")
        p.add_argument("--kv-local", metavar="DIR", help="read a local wrangler store (wrangler dev --persist-to DIR)")
        p.add_argument("--wrangler", default="wrangler", help="the wrangler command, when the API is not used")
        p.add_argument("--backup-reader", action="store_true", help="read through the GitHub Actions backup service")
        if name == "restore":
            p.add_argument("--commit", action="store_true", help="commit and push what was written (ci/datastore.py)")
            p.add_argument("--dry-run", action="store_true", help="read and validate needed bodies without writing")
    args = parser.parse_args()
    if args.backup_reader and args.kv_local:
        parser.error("--backup-reader cannot be combined with --kv-local")
    try:
        kv = source(config=args.config, local=args.kv_local, wrangler=args.wrangler, backup_reader=args.backup_reader)
        if args.cmd == "list":
            list_readings(kv, args.store)
            return 0
        result = restore(args.store, kv, dry_run=args.dry_run, verify_sample=args.backup_reader)
    except RuntimeError as exc:
        log("FAILED: %s" % exc)
        return 1
    counts = "%s %d, left alone %d, rejected %d, failed %d" % ("would write" if args.dry_run else "written",
        len(result["written"]), result["kept"], len(result["rejected"]), len(result["failed"]))
    if args.dry_run and args.backup_reader:
        counts += ", sampled %d" % result["sampled"]
    log(counts)
    code = 1 if result["failed"] or (args.dry_run and result["rejected"]) else 0
    if args.commit and result["written"] and not args.dry_run:
        try:
            commit(args.store, result["written"])
        except RuntimeError as exc:
            log("FAILED: the commit did not reach the data branch: %s" % exc)
            code = 1
    return code


if __name__ == "__main__":
    sys.exit(main())
