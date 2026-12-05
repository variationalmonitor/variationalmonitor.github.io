#!/usr/bin/env python3
"""The store's copy on the Cloudflare site. Python standard library only.

    ci/store_copy.py pack STORE SITE        copy the store's files (a checkout of the data branch, without .git) into
                                            SITE/store/ and write SITE/store/manifest.json; ci/cf_deploy.py calls it
    ci/store_copy.py restore URL DIR        rebuild a store folder from a site address: every file the manifest lists,
                                            each checked against its size and SHA-256

The copy is there so that the Cloudflare site alone can rebuild everything if GitHub is gone:

    python3 ci/store_copy.py restore https://<domain> store
    . ci/env.sh store && VM_SITE_DATA=site/data python3 pipeline/build.py --offline

Cloudflare's limits (assets-only Worker, Free plan): at most 20,000 files per version and 25 MiB per file. `pack`
skips a store file over 25 MiB, and when the site and the store together would pass 20,000 files it skips store files
in this order: raw snapshots (snapshots/) oldest first, then the rest in reverse path order. Every skipped file is
listed in the manifest with its reason and printed as a warning; `restore` reports them too.

manifest.json
  {"format": 1, "created_at": "...Z", "data_commit": "<sha or null>", "file_count": n, "bytes": n,
   "files": [{"path": "days/2026-11-29.json", "size": 123, "sha256": "..."}, ...],
   "skipped": [{"path": "...", "size": n, "reason": "..."}]}

`restore` writes into DIR, keeps a file that already matches, never deletes, and exits 1 if any file could not be
fetched or did not match. The manifest's paths are checked: nothing is written outside DIR.

A clear file of the team's or a key file (ci/confidential.py, by name and by content) is never copied: it is left out
of the copy and of the public manifest, and named with its reason in an error line (audit S04, 5 Dec 2026).
"""
import argparse
import concurrent.futures
import datetime as dt
import hashlib
import json
import os
import posixpath
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import confidential  # noqa: E402  (what never leaves: the team's clear files, a key)

MAX_FILES = 20000
MAX_BYTES = 25 * 1024 * 1024
FOLDER = "store"
MANIFEST = "manifest.json"
# files wrangler reads as configuration at the asset root and never serves
NOT_ASSETS = {".assetsignore", "_headers", "_redirects"}


def log(msg):
    print(msg, flush=True)


def warn(msg):
    print("::warning title=Store copy::%s" % msg, flush=True)


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def walk(root, skip_dirs=(".git",)):
    """Relative posix paths of the regular files under root (no symlinks, no .git)."""
    out = []
    for folder, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in skip_dirs and not os.path.islink(os.path.join(folder, d)))
        for name in files:
            path = os.path.join(folder, name)
            if os.path.islink(path) or not os.path.isfile(path):
                continue
            out.append(os.path.relpath(path, root).replace(os.sep, "/"))
    return sorted(out)


def count_assets(site):
    return sum(1 for rel in walk(site, skip_dirs=()) if rel not in NOT_ASSETS)


def skip_order(paths):
    """Store paths in the order they are dropped when the file count is over: raw snapshots oldest first (their names
    are timestamps), then everything else in reverse path order."""
    raw = sorted(p for p in paths if p.startswith("snapshots/"))
    rest = sorted((p for p in paths if not p.startswith("snapshots/")), reverse=True)
    return raw + rest


def data_commit(store):
    try:
        out = subprocess.run(["git", "-C", store, "rev-parse", "HEAD"], capture_output=True, text=True, timeout=30)
        sha = out.stdout.strip()
        return sha if out.returncode == 0 and len(sha) == 40 else None
    except (OSError, subprocess.SubprocessError):
        return None


def pack(store, site, max_files=MAX_FILES, max_bytes=MAX_BYTES, now=None):
    """Copy the store into site/store/ within Cloudflare's limits; return the manifest. Raises on a store that cannot
    be read or a site that already has a store/ path (the caller then deploys the site alone)."""
    if not os.path.isdir(store):
        raise RuntimeError("no store folder at %s" % store)
    target = os.path.join(site, FOLDER)
    if os.path.lexists(target):
        raise RuntimeError("the site already has %s/; the store copy would overwrite it" % FOLDER)
    paths = walk(store)
    if MANIFEST in paths:
        raise RuntimeError("the store has its own %s at its root; it would clash with the copy's manifest" % MANIFEST)
    # hashed once here, before anything is copied: the team's clear files and key files never reach the public copy, and
    # are named nowhere public (not in the manifest's skipped list)
    digests = {rel: sha256_of(os.path.join(store, rel)) for rel in paths}
    refused = confidential.screen(store, paths, digests=digests)
    for rel in sorted(refused):
        print("::error title=Store copy::%s is never copied to the site: %s. Remove it from the data branch's folder; "
              "the team's files are committed sealed on main only (AGENTS.md rule 4)" % (rel, refused[rel]), flush=True)
    paths = [rel for rel in paths if rel not in refused]
    skipped, keep = [], []
    for rel in paths:
        size = os.path.getsize(os.path.join(store, rel))
        if size > max_bytes:
            skipped.append({"path": rel, "size": size, "reason": "larger than %d bytes" % max_bytes})
        else:
            keep.append(rel)
    room = max_files - count_assets(site) - 1          # one for the manifest
    if len(keep) > room:
        drop = set(skip_order(keep)[:len(keep) - max(room, 0)])
        for rel in sorted(drop):
            skipped.append({"path": rel, "size": os.path.getsize(os.path.join(store, rel)),
                            "reason": "over %d files with the site" % max_files})
        keep = [rel for rel in keep if rel not in drop]
    files, total = [], 0
    for rel in keep:
        src, dst = os.path.join(store, rel), os.path.join(target, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copyfile(src, dst)
        size = os.path.getsize(dst)
        files.append({"path": rel, "size": size, "sha256": digests[rel]})
        total += size
    now = now or dt.datetime.utcnow()
    manifest = {"format": 1, "created_at": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "data_commit": data_commit(store),
                "file_count": len(files), "bytes": total, "files": files,
                "skipped": sorted(skipped, key=lambda s: s["path"])}
    os.makedirs(target, exist_ok=True)
    with open(os.path.join(target, MANIFEST), "w") as fh:
        json.dump(manifest, fh, separators=(",", ":"))
    for s in manifest["skipped"]:
        warn("%s not copied to the Cloudflare site: %s" % (s["path"], s["reason"]))
    log("store copy: %d files, %.1f MB, %d skipped" % (len(files), total / 1e6, len(manifest["skipped"])))
    return manifest


def changed_bytes(manifest, live):
    """Bytes of the files in manifest that the live manifest does not already hold with the same content; None when
    the live manifest is unknown."""
    if not isinstance(live, dict) or not isinstance(live.get("files"), list):
        return None
    have = {(f.get("path"), f.get("sha256")) for f in live["files"] if isinstance(f, dict)}
    return sum(f["size"] for f in manifest["files"] if (f["path"], f["sha256"]) not in have)


# ---- restore -------------------------------------------------------------------------------------------------------

def fetch(url, timeout=60, tries=3):
    last = None
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "variational-monitor-restore",
                                                       "Cache-Control": "no-cache"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            last = "HTTP %d" % exc.code
            if exc.code == 404:
                break
        except (urllib.error.URLError, OSError) as exc:
            last = str(exc)
        time.sleep(2 * (attempt + 1))
    raise RuntimeError("%s: %s" % (url, last))


def safe_path(rel):
    """rel if it is a plain relative path inside the folder, else None."""
    if not isinstance(rel, str) or not rel or "\\" in rel or "\x00" in rel or rel.startswith("/"):
        return None
    norm = posixpath.normpath(rel)
    if norm != rel or norm.startswith("../") or norm == ".." or norm == ".":
        return None
    return rel


def restore(site_url, out, workers=8, fetcher=fetch):
    """Fetch site_url/store/manifest.json and every file it lists into out. Returns (restored, kept, failed, manifest)."""
    base = site_url.rstrip("/") + "/" + FOLDER + "/"
    manifest = json.loads(fetcher(base + MANIFEST + "?t=%d" % int(time.time())).decode("utf-8"))
    if manifest.get("format") != 1 or not isinstance(manifest.get("files"), list):
        raise RuntimeError("%s%s is not a store manifest" % (base, MANIFEST))
    jobs, failed = [], []
    for f in manifest["files"]:
        rel = safe_path(f.get("path")) if isinstance(f, dict) else None
        if rel is None:
            failed.append("unsafe path in the manifest: %r" % (f.get("path") if isinstance(f, dict) else f))
            continue
        jobs.append((rel, int(f["size"]), str(f["sha256"])))

    def one(job):
        rel, size, digest = job
        dst = os.path.join(out, *rel.split("/"))
        if os.path.isfile(dst) and os.path.getsize(dst) == size and sha256_of(dst) == digest:
            return "kept", rel
        body = fetcher(base + urllib.parse.quote(rel))
        if len(body) != size or hashlib.sha256(body).hexdigest() != digest:
            raise RuntimeError("%s: %d bytes, not the %d bytes and SHA-256 the manifest lists" % (rel, len(body), size))
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        tmp = dst + ".restore-tmp"
        with open(tmp, "wb") as fh:
            fh.write(body)
        os.replace(tmp, dst)
        return "restored", rel

    restored = kept = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        for fut in concurrent.futures.as_completed([pool.submit(one, j) for j in jobs]):
            try:
                state, _ = fut.result()
                if state == "kept":
                    kept += 1
                else:
                    restored += 1
            except Exception as exc:  # noqa: BLE001  (every failure is reported, none stops the others)
                failed.append(str(exc))
    return restored, kept, failed, manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("pack")
    p.add_argument("store")
    p.add_argument("site")
    p = sub.add_parser("restore")
    p.add_argument("url", help="the site address, e.g. https://example.com")
    p.add_argument("dir")
    args = parser.parse_args()
    if args.cmd == "pack":
        pack(args.store, args.site)
        return 0
    restored, kept, failed, manifest = restore(args.url, args.dir)
    log("restored %d files, %d already there, into %s (data commit %s, copied %s)"
        % (restored, kept, args.dir, manifest.get("data_commit"), manifest.get("created_at")))
    for s in manifest.get("skipped") or []:
        log("not in the copy: %s (%s)" % (s.get("path"), s.get("reason")))
    for msg in failed:
        log("FAILED: %s" % msg)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
