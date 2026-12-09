#!/usr/bin/env python3
"""Validate and stage the old cache and pinned files in the private archive clone."""
import argparse
import datetime as dt
import gzip
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

from ci import archive, onchain


CHECKPOINT_FILES = (*onchain.STATE_FILES, onchain.INFO)
SEED_FILES = ("agg_state.json.gz", "depth_state.json.gz", "SEED_INFO.json", "DEPTH_INFO.json")
LEGACY_FILES = ("markets.json", "market-history.json", *("market-history/%s.json" % day for day in (
    "2026-11-02", "2026-11-04", "2026-11-11", "2026-11-20", "2026-11-21",
)))
REGISTRY_RECORD = struct.Struct(">40xIH")
RETENTION_ENVELOPE = b"VM-GENESIS-RETENTION\0v1"
PUBLIC_URL = "https://github.com/variationalmonitor/variationalmonitor.github.io.git"
PUBLIC_REF = "refs/heads/data"
PUBLIC_SEED = "e50aae30c762bfad091af03958f03ec7c9eea049"
SYNC_MARKER = "migration/public-data-sync.json"
PRIVATE_PATHS = ("onchain/checkpoint", "onchain/seed", "legacy/public-data", "migration")
SNAPSHOT_DIRS = ("snapshots", "snapshots_seed")
COMMIT_SHA = re.compile(r"[0-9a-f]{40}")


class SyncError(ValueError):
    """A safe, public explanation of why this public-to-private bridge stopped."""


def git(store, *args, **kwargs):
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0")
    return subprocess.run(["git", "-C", str(store), *args], env=env, capture_output=True, check=True, **kwargs).stdout


def in_paths(path, roots):
    return any(path == root or path.startswith(root + "/") for root in roots)


def entries(store, tree):
    files = {}
    for record in git(store, "ls-tree", "-rz", tree).split(b"\0"):
        if record:
            meta, path = record.split(b"\t", 1)
            files[path.decode()] = tuple(meta.decode().split())
    return files


def public_entries(files):
    return {path: value for path, value in files.items() if not in_paths(path, PRIVATE_PATHS)}


def sync_public(store, tip):
    """Apply only verified public changes from a linear history, leaving private additions intact."""
    if not COMMIT_SHA.fullmatch(tip):
        raise SyncError("Public data ref did not resolve to a full commit SHA")
    if git(store, "status", "--porcelain", "-z"):
        raise SyncError("Private checkout must be clean before synchronization")
    marker = store / SYNC_MARKER
    stamp = (json.loads(safe_file(store, SYNC_MARKER).read_text()) if marker.exists()
             else {"version": 1, "public_commit": PUBLIC_SEED})
    base = stamp.get("public_commit", "")
    if stamp.get("version") != 1 or not isinstance(base, str) or not COMMIT_SHA.fullmatch(base):
        raise SyncError("Private synchronization marker is invalid")
    try:
        git(store, "merge-base", "--is-ancestor", PUBLIC_SEED if not marker.exists() else base, tip)
        base_tree = git(store, "rev-parse", base + "^{tree}").decode().strip()
    except subprocess.CalledProcessError:
        raise SyncError("Public history has no verified shared predecessor. Reconcile the trees manually") from None
    if marker.exists() and stamp.get("public_tree") != base_tree:
        raise SyncError("Private synchronization marker does not match the public predecessor tree")
    before, private, after = (entries(store, tree) for tree in (base, "HEAD", tip))
    if public_entries(private) != before:
        raise SyncError("Private data differs from the verified public predecessor outside migrated paths")
    if any(in_paths(path, PRIVATE_PATHS) for path in after):
        raise SyncError("Public data contains a private-only migration path")
    before_snapshots = {path: value for path, value in before.items() if in_paths(path, SNAPSHOT_DIRS)}
    if not before_snapshots or any(after.get(path) != value for path, value in before_snapshots.items()):
        raise SyncError("Public data removed or replaced an existing archived snapshot")
    changed = {path for path in before.keys() | after.keys() if before.get(path) != after.get(path)}
    if any(after[path][:2] != ("100644", "blob") for path in changed & after.keys()):
        raise SyncError("Public data introduced a non-regular file")
    if changed:
        # Git applies the validated blob changes to the private index and worktree without checking out public code.
        diff = git(store, "diff", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv", base, tip)
        git(store, "apply", "--index", "--binary", "-", input=diff)
    merged = entries(store, git(store, "write-tree").decode().strip())
    if public_entries(merged) != after or any(merged.get(path) != value for path, value in private.items()
                                                  if in_paths(path, PRIVATE_PATHS)):
        raise SyncError("Staged archive tree does not match the verified synchronization plan")
    if any(path.is_symlink() for path in (marker, *marker.parents)):
        raise SyncError("Private synchronization marker path is unsafe")
    marker.parent.mkdir(parents=True, exist_ok=True)
    stamp = {"version": 1, "public_commit": tip, "public_tree": git(store, "rev-parse", tip + "^{tree}").decode().strip()}
    marker.write_text(json.dumps(stamp, indent=2) + "\n")
    print("Verified public synchronization for %s (%d changed files, %d existing snapshots preserved)"
          % (tip, len(changed), len(before_snapshots)))


def sync_manifest(store, ref):
    """Hash each migrated file's name and bytes independently of its Git object ID."""
    files = entries(store, ref)
    manifest = hashlib.sha256()
    count = 0
    for path, entry in sorted(files.items()):
        if in_paths(path, PRIVATE_PATHS):
            if entry[:2] != ("100644", "blob"):
                raise SyncError("Migrated private path is not a regular file")
            manifest.update(path.encode() + b"\0" + hashlib.sha256(git(store, "cat-file", "blob", entry[2])).digest())
            count += 1
    if not count or SYNC_MARKER not in files:
        raise SyncError("Verified tree has no migration marker")
    return manifest.hexdigest()


def safe_file(root, rel):
    """Reject symlinks at any path component, including the checkpoint directory."""
    path = root / rel
    if any(p.is_symlink() for p in (path, *path.parents)) or not path.is_file():
        raise ValueError("A required migration input is missing or unsafe: %s" % rel)
    return path


def checkpoint(folder, agg, *, retention=False):
    files = {name: safe_file(folder, name) for name in CHECKPOINT_FILES}
    info = json.loads(files[onchain.INFO].read_text())
    raw_anchors = json.loads(files["anchors.json"].read_text())
    state, extra = agg.State.load(str(files["agg_state.json.gz"]))
    day = dt.date.fromisoformat(info["last_complete_day"])
    through = raw_anchors["through_block"]
    tip = info.get("as_of_block", through if retention else None)
    close = extra["last_block"]
    next_block = extra["next_block"]
    by_day = {name: (block, timestamp) for name, block, timestamp in raw_anchors["anchors"]}
    next_day = day + dt.timedelta(days=1)
    day_anchor = by_day.get(day.isoformat(), (None, None))
    next_anchor = by_day.get(next_day.isoformat(), (None, None))
    if (state.day < 0 or state.rows[state.day][:4] != [day.isoformat(), day_anchor[0], close, False]
            or any(type(value) is not int or value <= 0 for value in (tip, close, next_block, through))
            or tip != through or next_block - 1 != close or next_block != next_anchor[0] or close > through
            or len(by_day) != len(raw_anchors["anchors"])):
        raise ValueError("Checkpoint date or block metadata disagrees with its registry and aggregate state")

    previous = (-1, -1)
    pools = 0
    with gzip.open(files["registry.bin.gz"], "rb") as registry:
        for chunk in iter(lambda: registry.read(4096 * REGISTRY_RECORD.size), b""):
            if len(chunk) % REGISTRY_RECORD.size:
                raise ValueError("Checkpoint registry contains a partial record")
            for block, log_index in REGISTRY_RECORD.iter_unpack(chunk):
                if (block, log_index) <= previous or block > through:
                    raise ValueError("Checkpoint registry order or block coverage is invalid")
                previous = (block, log_index)
                pools += block < next_block
    if any(len(getattr(state, name)) != pools for name, _ in agg.State.PER_POOL):
        raise ValueError("Checkpoint registry and aggregate pool counts differ")

    sealed = folder / agg.R.SEALED_FILE
    if sealed.exists() or sealed.is_symlink():
        sealed = safe_file(folder, sealed.name)
        with sealed.open("rb") as source:
            if (source.read(len(RETENTION_ENVELOPE)) != RETENTION_ENVELOPE
                    or sealed.stat().st_size <= len(RETENTION_ENVELOPE) + 28):
                raise ValueError("Unexpected encrypted retention checkpoint format")
        files[sealed.name] = sealed
    elif retention:
        raise ValueError("A retention base must have an encrypted checkpoint")
    return (day, tip), files


def reaches_aggregates(onchain_store, latest):
    daily = json.loads(safe_file(onchain_store, "aggregates/daily.json").read_text())
    return (latest[0] >= dt.date.fromisoformat(daily["coverage"]["last_complete_day"])
            and latest[1] >= daily["as_of_block"])


def import_checkpoint(store, cache, agg):
    onchain_store = store / "onchain"
    dest = onchain_store / "checkpoint"
    candidates = {onchain_store / "state": checkpoint(onchain_store / "state", agg)}
    for folder in (cache, dest):
        if folder.exists() or folder.is_symlink():
            candidates[folder] = checkpoint(folder, agg)
    latest, files = max(reversed(tuple(candidates.values())), key=lambda entry: entry[0])
    if (not reaches_aggregates(onchain_store, latest)
            or latest[1] < max(date_height[1] for date_height, _ in candidates.values())):
        raise ValueError("No validated checkpoint reaches the archived aggregate day and latest checkpoint height")
    copies = {dest / name: path for name, path in files.items()}
    bases = []
    for folder in (cache, dest):
        base = folder / "retention-base"
        if base.exists() or base.is_symlink():
            bases.append(checkpoint(base, agg, retention=True))
        # Keep the previous validated payout replay state if the new checkpoint has no joined sidecar.
        if agg.R.SEALED_FILE not in files and folder in candidates:
            folder_tip, folder_files = candidates[folder]
            if agg.R.SEALED_FILE in folder_files:
                bases.append((folder_tip, folder_files))
    if bases:
        _, base_files = max(reversed(bases), key=lambda entry: entry[0])
        copies.update({dest / "retention-base" / name: path for name, path in base_files.items()})
    return latest, copies


def verify_checkpoint_after_sync(store):
    for folder, names in (("onchain/seed", SEED_FILES), ("legacy/public-data", LEGACY_FILES)):
        for name in names:
            safe_file(store / folder, name)
    latest, _ = checkpoint(store / "onchain/checkpoint", onchain.aggregator())
    if not reaches_aggregates(store / "onchain", latest):
        raise SyncError("Stored private checkpoint trails the synced aggregates. Use migrate mode with the latest cache")


def stage(store, cache, source, *, write=False):
    agg = onchain.aggregator()
    latest, copies = import_checkpoint(store, cache, agg)
    for source_folder, dest, filenames in (
        ("pipeline/onchain/seed", "onchain/seed", SEED_FILES),
        ("public/data", "legacy/public-data", LEGACY_FILES),
    ):
        for name in filenames:
            src = safe_file(source / source_folder, name)
            target = store / dest / name
            if target.is_file() and safe_file(store, target.relative_to(store)).read_bytes() != src.read_bytes():
                raise ValueError("Existing archive input is different from the pinned source: %s" % name)
            copies[target] = src
    for target in copies:
        if any(p.is_symlink() for p in (target, *target.parents)):
            raise ValueError("Archive migration destination contains a symlink")
    if write:
        # Some replay inputs may come from the old destination. Read every input before replacing any of them.
        with tempfile.TemporaryDirectory() as tmp:
            staged = {}
            for target, src in copies.items():
                if target != src:
                    staged[target] = Path(tmp) / str(len(staged))
                    shutil.copyfile(src, staged[target])
            for target, src in staged.items():
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src, target)
        old_sealed = store / "onchain/checkpoint" / agg.R.SEALED_FILE
        if old_sealed not in copies:
            old_sealed.unlink(missing_ok=True)
    print("%s archive migration for verified %s checkpoint through block %d (%d allowlisted files)"
          % ("Staged" if write else "Validated", *latest, len(copies)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("store", "cache", "source"):
        parser.add_argument("--" + name, type=lambda value: Path(value).absolute(), required=name == "store")
    parser.add_argument("--stage", action="store_true")
    parser.add_argument("--sync-public", action="store_true")
    parser.add_argument("--sync-only", action="store_true")
    parser.add_argument("--manifest", metavar="TREE")
    args = parser.parse_args()
    try:
        archive.verify_remote(args.store)
        if args.manifest:
            print(sync_manifest(args.store, args.manifest))
            return 0
        if args.sync_public:
            git(args.store, "-c", "credential.helper=", "fetch", "--no-tags", PUBLIC_URL, PUBLIC_REF)
            tip = git(args.store, "rev-parse", "FETCH_HEAD^{commit}").decode().strip()
            sync_public(args.store, tip)
        if args.sync_only:
            verify_checkpoint_after_sync(args.store)
        else:
            if not args.cache or not args.source:
                parser.error("checkpoint migration requires --cache and --source")
            stage(args.store, args.cache, args.source, write=args.stage)
    except SyncError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError, EOFError,
            onchain.aggregator().StateVersionError, subprocess.CalledProcessError):
        # Keep JSON decoder context and filenames out of public workflow logs.
        print("Archive migration validation failed. Check the source revision, checkpoint day and block, and archive origin.",
              file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
