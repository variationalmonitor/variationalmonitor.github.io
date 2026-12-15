#!/usr/bin/env python3
"""The on-chain increment for the publish job. Python standard library only.

    ci/onchain.py increment     run the indexer's CI increment when a new UTC day is complete, adopt its outputs
    ci/onchain.py status        where the aggregates and the state copies stand

Paths come from ci/env.sh: VM_STORE (data branch checkout), VM_ONCHAIN_DATA (= <store>/onchain/aggregates),
VM_ONCHAIN_STATE (working state restored from and saved to the private archive).

What lives where
  <store>/onchain/aggregates/*.json   the indexer's daily aggregates (about 0.4 MB). Committed with every
                                      successful increment, so any publish run can build the on-chain files.
  <store>/onchain/checkpoint/         registry.bin.gz, agg_state.json.gz, anchors.json and STATE_INFO.json
                                      (about 12 MB). Updated after each increment when the numbers gate passes.
  <store>/onchain/state/              the same three files on the data branch, rewritten once every
                                      STATE_SAVE_DAYS: the durable copy. If the checkpoint is lost the increment
                                      starts from here and re-reads at most that many days of blocks.

The increment runs at most once per UTC day: only when the aggregates' last complete day is before yesterday, or
at once when the aggregates lack OUTPUT_OF_VERSION (written by an older aggregator: the builders would fail on them).
A failed run changes nothing; the next hourly publish tries again. The indexer's exit code 4 (balances not
reconciled after repair) still adopts the outputs: the gate reads the reconciliation and decides.

A state saved by an older aggregator (STATE_VERSION in pipeline/onchain/aggregate.py) cannot be resumed. The run then
keeps that state's registry.bin.gz and anchors.json and takes agg_state.json.gz from <store>/onchain/seed/, built from
the full local ledger (`pipeline/onchain/run.py seed`). Bootstrapping from the seed re-reads every block after the
seed's last complete day once, about 100 seconds per day of blocks, and the new state goes to the data branch at once.
The verified depth checkpoint can be newer than the durable registry or add a missing archive series. It takes the
normal bootstrap path, which fills the remaining factory prefix and verifies its order before reading transfers
after the seeded close. First-trade cohorts likewise start from the pinned private seed only when a checkpoint
has no usable cohort history. The seed uses the normal registry and anchor paths and persists with the checkpoint
only after the matching aggregates pass the build's numbers gate.
"""
import argparse
import datetime as dt
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
STATE_FILES = ("registry.bin.gz", "agg_state.json.gz", "anchors.json")
INFO = "STATE_INFO.json"
STATE_SAVE_DAYS = 7
RETENTION_REPLAY_DAYS = 7
TIMEOUT_S = 40 * 60
OUTPUT_OF_VERSION = "paying.json"  # an aggregate the current state version writes and older ones did not
DEPTH_SEED = "depth_state.json.gz"
DEPTH_INFO = "DEPTH_INFO.json"
FIRST_TRADE_SEED = "first-trade-seed.json.gz"


def aggregator():
    """pipeline/onchain/aggregate.py, for its state version (imported late: it brings the indexer with it)."""
    sys.path.insert(0, os.path.join(ROOT, "pipeline", "onchain"))
    import aggregate
    return aggregate


def log(msg):
    print(msg, flush=True)


def read_json(path):
    try:
        with open(path) as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def last_complete_day(aggregates):
    doc = read_json(os.path.join(aggregates, "daily.json"))
    return ((doc or {}).get("coverage") or {}).get("last_complete_day")


def state_day(folder):
    """The last complete day a state folder was saved at, or None when the folder is not a full state."""
    if not all(os.path.exists(os.path.join(folder, f)) for f in STATE_FILES):
        return None
    return (read_json(os.path.join(folder, INFO)) or {}).get("last_complete_day") or "0000-00-00"


def copy_state(src, dst):
    os.makedirs(dst, exist_ok=True)
    for name in STATE_FILES + (INFO,):
        if os.path.exists(os.path.join(src, name)):
            shutil.copy2(os.path.join(src, name), os.path.join(dst, name))


def paths():
    store = os.environ.get("VM_STORE")
    if not store:
        raise SystemExit("VM_STORE is not set: source ci/env.sh first")
    work = os.environ.get("VM_ONCHAIN_WORK") or os.path.join(os.environ.get("RUNNER_TEMP", "/tmp"), "vm-onchain")
    return {
        "store": store,
        "aggregates": os.environ.get("VM_ONCHAIN_DATA") or os.path.join(store, "onchain", "aggregates"),
        "branch_state": os.path.join(store, "onchain", "state"),
        "checkpoint": os.path.join(store, "onchain", "checkpoint"),
        "retention_base": os.path.join(os.environ.get("VM_ONCHAIN_STATE") or os.path.join(work, "state"), "retention-base"),
        "retention_origin": os.path.join(store, "onchain", "retention-origin"),
        "cache_state": os.environ.get("VM_ONCHAIN_STATE") or os.path.join(work, "state"),
        "run": os.path.join(work, "run"),
    }


def copy_checkpoint(source, target):
    """Copy resumable state, including encrypted retention only. Ignore scratch and unknown files."""
    sealed = aggregator().R.SEALED_FILE
    for sub in ("", "retention-base"):
        current = os.path.join(source, sub)
        if state_day(current):
            dest = os.path.join(target, sub)
            copy_state(current, dest)
            secret = os.path.join(current, sealed)
            if os.path.isfile(secret):
                shutil.copy2(secret, os.path.join(dest, sealed))


def output(key, value):
    target = os.environ.get("GITHUB_OUTPUT")
    if target:
        with open(target, "a") as fh:
            fh.write("%s=%s\n" % (key, value))
    log("  output %s=%s" % (key, value))


def status(_args):
    p = paths()
    log("aggregates   %s  last complete day %s" % (p["aggregates"], last_complete_day(p["aggregates"])))
    log("cache state  %s  %s" % (p["cache_state"], state_day(p["cache_state"])))
    log("branch state %s  %s" % (p["branch_state"], state_day(p["branch_state"])))
    return 0


def prepare_retention(p, source, args, due, now, agg, token=None, cache_key=None, history=None):
    """Use the newest checkpoint with a covered claim prefix. A kept outage base can replay missing days."""
    R = agg.R
    until = max(int(now) // R.DAY * R.DAY - 1, R.cutoff(now))
    previous = read_json(os.path.join(p["aggregates"], R.FILE))
    published = (previous or {}).get("public", {}).get("as_of") or ""
    published_history = (previous or {}).get("public", {}).get("token", {}).get("payout_history")
    # The observed opening is its own point. Until then, allow time for Arbitrum finality and look beyond 06:00.
    if not published or history != published_history:
        until = max(until, int(now) - 30 * 60)
    if not due and history == published_history and published >= R.iso(R.cutoff(now)):
        return source, None, None
    seed = os.path.join(args.seed_dir, "agg_state.json.gz")
    seed_day = (read_json(os.path.join(args.seed_dir, "SEED_INFO.json")) or {}).get("last_complete_day")
    sources = [(folder, state_day(folder), os.path.join(folder, "agg_state.json.gz"))
               for folder in (source, p["cache_state"], p["branch_state"], p["retention_base"], p["retention_origin"])]
    sources.append((source, seed_day, seed))
    anchors = (read_json(os.path.join(source, "anchors.json")) or {}).get("anchors") or []
    by_day = {row[0]: row[1] for row in anchors}
    budget = time.monotonic() + 125
    seen = set()
    for folder, day, state in sorted(sources, key=lambda entry: entry[1] or "", reverse=True):
        if state in seen or not day or day == "0000-00-00" or (state == seed and day > state_day(source)):
            continue
        seen.add(state)
        if agg.state_version(state) != agg.STATE_VERSION:
            continue
        since = R.midnight(day) + R.DAY - 1
        if since > until or budget <= time.monotonic():
            continue
        end = since + RETENTION_REPLAY_DAYS * R.DAY
        replay_block = by_day.get(R.iso(end + 1)[:10]) if end < until else None
        if replay_block and due:
            return source, None, None  # the ordinary midnight run takes precedence; the next hourly publish replays
        try:
            sealed = os.path.join(folder, R.SEALED_FILE)
            previous = R.cached_checkpoint(sealed, cache_key) if state != seed and folder in (p["cache_state"], p["retention_base"]) else None
            feed = R.read_payouts(since, end if replay_block else until, previous,
                                   token=token, budget=budget - time.monotonic())
        except (OSError, TypeError, ValueError, OverflowError) as exc:
            log("::warning::retention payout coverage unavailable (%s)" % type(exc).__name__)
            return source, None, None
        if not feed or not feed["first_at"]:
            return source, None, None
        if not feed["gap"]:
            if replay_block:
                feed["recovery_block"] = replay_block
            elif feed["first_at"] > feed["until"]:
                return source, None, None
            return folder, seed if state == seed else None, feed
    return source, None, None


def check_depth_bundle(folder, agg):
    bundle = {name: read_json(os.path.join(folder, name)) for name in agg.D.FILES}
    daily = read_json(os.path.join(folder, "daily.json"))
    if not daily or not all(bundle.values()):
        return "missing completed-day depth files"
    try:
        agg.D.validate(bundle, daily)
    except (KeyError, IndexError, AttributeError, TypeError, ValueError) as exc:
        return str(exc)
    return None


def load_first_trade_seed(path, latest_day, agg):
    """Authenticate the private seed before parsing it or replacing a checkpoint."""
    import gzip
    try:
        with open(path, "rb") as fh:
            body = fh.read(8 * 1024 * 1024 + 1)
        if hashlib.sha256(body).hexdigest() != agg.F.SEED_SHA256:
            return None
        with gzip.GzipFile(fileobj=io.BytesIO(body)) as handle:
            state = json.load(handle)
        values = state["rows"][state["day"]]
        if len(values) != len(agg.COLUMNS):
            return None
        row = dict(zip(agg.COLUMNS, values))
        day = row["date"]
        extra = state["extra"]
        if (state["version"] != agg.STATE_VERSION or state["day"] < 0 or not state.get("depth")
                or row["partial"] or row["last_block"] + 1 != extra["next_block"]
                or extra["last_block"] != row["last_block"] or day > latest_day
                or extra.get("registry_sha256", "").strip("0123456789abcdef")
                or len(extra.get("registry_sha256", "")) != 64
                or agg.F.FirstTrade.as_date(state["first_trade"]["day"]).isoformat() != day):
            return None
        return body, day
    except (OSError, EOFError, KeyError, IndexError, ValueError, TypeError, AttributeError):
        return None


def first_trade_stale(folder, agg, through):
    try:
        day = dt.date.fromisoformat(through)
    except (TypeError, ValueError):
        return True
    if day >= agg.F.SIZE_TAIL_START:
        tail = read_json(os.path.join(folder, agg.F.SIZE_TAIL))
        entries = tail.get("days") if isinstance(tail, dict) else None
        if (not isinstance(entries, list) or len(entries) != (day - agg.F.SIZE_TAIL_START).days + 1
                or any(not isinstance(row, list) or len(row) != 3 or row[0] !=
                       (agg.F.SIZE_TAIL_START + dt.timedelta(days=i)).isoformat() for i, row in enumerate(entries))):
            return True
    for name in (agg.F.RETENTION, agg.F.PULLS):
        doc = read_json(os.path.join(folder, name))
        if not isinstance(doc, dict) or doc.get("as_of") != through:
            return True
    doc = read_json(os.path.join(folder, agg.F.WEEKLY))
    rows = doc.get("rows") if isinstance(doc, dict) else None
    expected = (day - dt.timedelta(days=(day.weekday() + 1) % 7)).isoformat()
    return (not isinstance(rows, list) or not rows or not isinstance(rows[-1], dict)
            or doc.get("as_of") != expected or rows[-1].get("through") != expected)


def validate_first_trade_out(folder, checkpoint, agg, through):
    try:
        completed, _ = agg.State.load(checkpoint)
        if completed.first_trade is None:
            return "missing completed-day first-trade state"
        if first_trade_stale(folder, agg, through):
            return "missing or stale first-trade aggregate files"
        if dt.date.fromisoformat(through) >= agg.F.SIZE_TAIL_START:
            tail = completed.first_trade.size_tail_output()
            if not tail or tail != read_json(os.path.join(folder, agg.F.SIZE_TAIL)):
                return "private size history and completed checkpoint differ"
        expected = completed.first_trade.outputs()
        actual = {name: read_json(os.path.join(folder, name)) for name in agg.F.FILES}
        if expected != actual or expected[agg.F.RETENTION]["as_of"] != completed.rows[completed.day][0]:
            return "first-trade checkpoint and aggregate files differ"
    except (OSError, EOFError, KeyError, IndexError, ValueError, TypeError, AttributeError, agg.StateVersionError):
        return "first-trade checkpoint is missing or damaged"
    return None


def increment(args):
    p = paths()
    today = dt.datetime.utcnow().date() if not args.today else dt.date.fromisoformat(args.today)
    yesterday = (today - dt.timedelta(days=1)).isoformat()
    have = last_complete_day(p["aggregates"])
    agg = aggregator()
    depth_seed = os.path.join(args.seed_dir, DEPTH_SEED)
    depth_info = read_json(os.path.join(args.seed_dir, DEPTH_INFO))
    depth_required = depth_info is not None or os.path.isfile(depth_seed)
    depth_stale = depth_required and check_depth_bundle(p["aggregates"], agg) is not None
    # aggregates written by an older aggregator lack what the builders now read: run at once rather than at the next
    # UTC day, or every build until then would fail (the first publish after a state version change)
    stale = have is not None and not os.path.exists(os.path.join(p["aggregates"], OUTPUT_OF_VERSION))
    seed_path = os.path.join(args.seed_dir, FIRST_TRADE_SEED)
    cache_day, branch_day = state_day(p["cache_state"]), state_day(p["branch_state"])
    cohort_sources = [folder for folder, day in ((p["cache_state"], cache_day), (p["branch_state"], branch_day))
                      if day and agg.checkpoint_first_trade_day(os.path.join(folder, "agg_state.json.gz")) == day]
    cohorts_expected = bool(cohort_sources or os.path.isfile(seed_path)
                            or os.path.isfile(os.path.join(p["aggregates"], agg.F.RETENTION)))
    cohorts_stale = cohorts_expected and first_trade_stale(p["aggregates"], agg, have)
    due = not have or have < yesterday or args.force or stale or depth_stale or cohorts_stale
    if cache_day is None and branch_day is None:
        log("::warning::on-chain: no indexer state in the cache or on the data branch; the on-chain files cannot advance "
            "(seed <data>/onchain/state from .cache/onchain/state)")
        output("updated", 0)
        return 0
    source = p["cache_state"] if (cache_day or "") >= (branch_day or "") else p["branch_state"]
    if cohort_sources:
        source = max(cohort_sources, key=state_day)
    if due and depth_required and not agg.checkpoint_has_depth(os.path.join(source, "agg_state.json.gz")):
        other = p["branch_state"] if source == p["cache_state"] else p["cache_state"]
        if state_day(other) and agg.checkpoint_has_depth(os.path.join(other, "agg_state.json.gz")):
            source = other
    R = agg.R
    payouts = retention_seed = cache_key = None
    if not args.today:   # --today is the existing deterministic increment test clock
        publisher = R.publisher_token()
        access = R.publisher_access(publisher) if publisher else None
        if access:
            cache_key, history = access
            source, retention_seed, payouts = prepare_retention(p, source, args, due, time.time(), agg, publisher, cache_key, history)
    if not due and not payouts:
        log("on-chain: complete through %s, nothing to do until the next UTC day" % have)
        output("updated", 0)
        return 0
    if stale and have and have >= yesterday:
        log("on-chain: complete through %s, but the aggregates have no %s (written before state version 2); running now"
            % (have, OUTPUT_OF_VERSION))
    log("on-chain: aggregates complete through %s; state from %s (%s; cache %s, branch %s)"
        % (have, source, state_day(source), cache_day, branch_day))
    run_state, run_out = os.path.join(p["run"], "state"), os.path.join(p["run"], "out")
    shutil.rmtree(p["run"], ignore_errors=True)
    os.makedirs(p["run"], mode=0o700)
    copy_state(source, run_state)
    private = R.PRIVATE_FILE
    sealed = R.SEALED_FILE
    if payouts and not retention_seed and source in (p["cache_state"], p["retention_base"]):
        body = R.cache_bytes("decrypt", os.path.join(source, sealed), cache_key)
        if body is not None:
            R.copy_private(os.path.join(run_state, private), body)
    if retention_seed:
        shutil.copy2(retention_seed, os.path.join(run_state, "agg_state.json.gz"))
    seeded = None
    recovery_block = payouts.get("recovery_block") if payouts else None
    state_path = os.path.join(run_state, "agg_state.json.gz")
    if depth_required and not recovery_block and not agg.checkpoint_has_depth(state_path):
        day = (depth_info or {}).get("last_complete_day")
        if not day or day > yesterday or agg.state_version(depth_seed) != agg.STATE_VERSION or not agg.checkpoint_has_depth(depth_seed):
            log("::warning::on-chain: verified depth seed is unavailable for this UTC day; keeping prior aggregates")
            output("updated", 0)
            shutil.rmtree(p["run"], ignore_errors=True)
            return 0
        # The bootstrap keeps the anchored registry prefix and fetches only the uncovered factory tail before the seed.
        shutil.copy2(depth_seed, state_path)
        seeded = day
        if payouts and payouts["since"] != R.midnight(day) + R.DAY - 1:
            payouts = None  # the independent payout checkpoint retains its own replay interval
        log("on-chain: starting daily depth from the verified UTC close of %s" % day)
    version = agg.state_version(state_path)
    if version != agg.STATE_VERSION:
        seed = os.path.join(args.seed_dir, "agg_state.json.gz")
        seed_info = read_json(os.path.join(args.seed_dir, "SEED_INFO.json")) or {}
        seed_day = seed_info.get("last_complete_day")
        if agg.state_version(seed) != agg.STATE_VERSION or not seed_day or seed_day > state_day(source):
            log("::warning::on-chain: the state is version %s, the aggregator reads %d, and there is no usable seed in %s "
                "(seed day %s, state day %s); the on-chain files cannot advance" % (version, agg.STATE_VERSION, args.seed_dir, seed_day, state_day(source)))
            output("updated", 0)
            return 0
        shutil.copy2(seed, os.path.join(run_state, "agg_state.json.gz"))
        seeded = seed_day
        log("on-chain: the state is version %s; starting from the seed of %s (state version %d) with the state's registry "
            "and anchors, so the blocks after %s are read again" % (version, seed_day, agg.STATE_VERSION, seed_day))
    if cohorts_expected and not recovery_block and not agg.checkpoint_first_trade_day(state_path):
        verified_seed = load_first_trade_seed(seed_path, yesterday, agg)
        if verified_seed is None:
            log("::warning::first-trade seed missing or invalid; keeping the published on-chain files")
            output("updated", 0)
            shutil.rmtree(p["run"], ignore_errors=True)
            return 0
        body, seeded = verified_seed
        with open(state_path, "wb") as fh:
            fh.write(body)
        if payouts and payouts["since"] != R.midnight(seeded) + R.DAY - 1:
            payouts = None
        log("on-chain: initializing first-trade cohorts at the verified UTC close of %s" % seeded)
    os.makedirs(run_out, exist_ok=True)
    os.makedirs(os.path.join(ROOT, ".cache", "onchain"), exist_ok=True)   # the aggregator writes a diagnostic there
    runner = args.runner or [sys.executable or "python3", os.path.join(ROOT, "pipeline", "onchain", "run.py")]
    cmd = list(runner) + ["ci", "--state-dir", run_state, "--out", run_out]
    if recovery_block:
        cmd += ["--to-block", str(recovery_block)]
    if payouts:
        payout_path = os.path.join(p["run"], "payouts.json")
        with open(payout_path, "w") as fh:
            json.dump(payouts, fh, separators=(",", ":"))
        cmd += ["--payouts", payout_path]
    log("+ " + " ".join(cmd))
    try:
        code = subprocess.run(cmd, timeout=TIMEOUT_S, env=dict(os.environ, VM_ONCHAIN_SIZE_TAIL="1")).returncode
    except subprocess.TimeoutExpired:
        code = "timeout"
    new_day = last_complete_day(run_out)
    retained = R.read_checkpoint(os.path.join(run_state, private)) if code == 0 and payouts else None
    end = R.midnight(new_day) + R.DAY - 1 if new_day else None
    encrypted = R.cache_bytes("encrypt", os.path.join(run_state, private), cache_key) if retained and retained.get("through") == end else None
    if recovery_block:
        if not encrypted:
            log("::warning::retention catch-up could not seal its next range")
            output("updated", 0)
            shutil.rmtree(p["run"], ignore_errors=True)
            return 0
        with open(os.path.join(run_state, INFO), "w") as fh:
            json.dump({"last_complete_day": new_day}, fh)
        shutil.rmtree(p["retention_base"], ignore_errors=True)
        copy_state(run_state, p["retention_base"])
        R.copy_private(os.path.join(p["retention_base"], sealed), encrypted)
        shutil.rmtree(p["run"], ignore_errors=True)
        log("retention: private catch-up checkpoint complete through %s" % new_day)
        output("updated", 1)
        return 0
    if depth_required:
        problem = None
        if code != 0:
            problem = "increment exit %s" % code
        else:
            problem = check_depth_bundle(run_out, agg)
            if not problem:
                try:
                    completed, _ = agg.State.load(state_path)
                    if completed.depth is None or completed.rows[completed.day][0] != new_day:
                        problem = "depth checkpoint and aggregate dates differ"
                    elif completed.depth.outputs() != {name: read_json(os.path.join(run_out, name)) for name in agg.D.FILES}:
                        problem = "depth checkpoint and aggregate files differ"
                    else:
                        completed.depth.validate_pending_week(completed.claims)
                except (OSError, KeyError, ValueError, TypeError, IndexError, EOFError, agg.StateVersionError):
                    problem = "depth checkpoint is missing or damaged"
            if not problem and have and new_day == have < yesterday and not depth_stale:
                problem = "the next UTC close is not indexed yet"
        if problem:
            log("::warning::on-chain depth not adopted (%s); keeping the files through %s" % (problem, have))
            output("updated", 0)
            shutil.rmtree(p["run"], ignore_errors=True)
            return 0
    if code not in (0, 4) or not new_day or (have and new_day < have) or state_day(run_state) is None:
        log("::warning::on-chain increment failed (exit %s, last complete day %s); keeping the files through %s"
            % (code, new_day, have))
        output("updated", 0)
        shutil.rmtree(p["run"], ignore_errors=True)
        return 0
    if cohorts_expected:
        problem = validate_first_trade_out(run_out, state_path, agg, new_day)
        if not problem and have and new_day == have < yesterday:
            problem = "the next UTC close is not indexed yet"
        if problem:
            log("::warning::on-chain first-trade aggregates not adopted (%s); keeping the files through %s" % (problem, have))
            output("updated", 0)
            shutil.rmtree(p["run"], ignore_errors=True)
            return 0
    if code == 4:
        log("::warning::on-chain balances did not reconcile after repair; outputs adopted, the gate reads the reconciliation")
    # The payout join leaves scratch only encrypted. The on-chain checkpoint remains in the private archive.
    recovery = os.path.join(p["run"], "retention-base")
    if not encrypted:
        hold = source if source == p["cache_state"] and os.path.isfile(os.path.join(source, sealed)) else p["retention_base"]
        if state_day(hold) and os.path.isfile(os.path.join(hold, sealed)):
            copy_state(hold, recovery)
            shutil.copy2(os.path.join(hold, sealed), os.path.join(recovery, sealed))
    if payouts and not state_day(p["retention_origin"]):
        # Archive the pre-payout spread baseline so cache eviction can restart without publishing the join.
        origin = p["retention_origin"]
        if payouts["first_at"] > payouts["since"]:
            copy_state(source, origin)
            if retention_seed:
                shutil.copy2(retention_seed, os.path.join(origin, "agg_state.json.gz"))
                info = read_json(os.path.join(args.seed_dir, "SEED_INFO.json"))
                with open(os.path.join(origin, INFO), "w") as fh:
                    json.dump(info, fh)
    # adopt: aggregates into the checkout, state into the cache folder, and into the checkout when the durable copy is due
    os.makedirs(p["aggregates"], exist_ok=True)
    for name in sorted(os.listdir(run_out)):
        if not name.endswith(".json"):
            continue
        if name == R.FILE:
            if code != 0 or not payouts or cache_key is None:
                continue
            previous = read_json(os.path.join(p["aggregates"], name))
            current = read_json(os.path.join(run_out, name))
            if previous and current and previous["key"] == current["key"] and previous["public"]["as_of"] >= current["public"]["as_of"]:
                continue
        shutil.copy2(os.path.join(run_out, name), os.path.join(p["aggregates"], name))
    info = {"last_complete_day": new_day, "saved_at": dt.datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ"),
            "as_of_block": (read_json(os.path.join(run_out, "daily.json")) or {}).get("as_of_block")}
    with open(os.path.join(run_state, INFO), "w") as fh:
        json.dump(info, fh, indent=1, sort_keys=True)
        fh.write("\n")
    shutil.rmtree(p["cache_state"], ignore_errors=True)
    copy_state(run_state, p["cache_state"])
    if encrypted:
        R.copy_private(os.path.join(p["cache_state"], sealed), encrypted)
    if state_day(recovery):
        shutil.move(recovery, p["retention_base"])
    hk_path = os.path.join(p["store"], "housekeeping.json")
    hk = read_json(hk_path) or {}
    saved = hk.get("onchain_state_saved")
    # a state started from the seed replaces the durable copy at once: an older one would send the next cold start
    # back to the seed and through every block since it again
    due = branch_day is None or saved is None or (today - dt.date.fromisoformat(saved)).days >= STATE_SAVE_DAYS or seeded is not None
    if due:
        copy_state(run_state, p["branch_state"])
        hk["onchain_state_saved"] = today.isoformat()
        with open(hk_path, "w") as fh:
            json.dump(hk, fh, indent=1, sort_keys=True)
            fh.write("\n")
    log("on-chain: advanced %s -> %s; state saved to the cache%s"
        % (have, new_day, " and to the data branch (durable copy)" if due else "; durable copy on the branch is from %s" % saved))
    output("updated", 1)
    shutil.rmtree(p["run"], ignore_errors=True)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("increment")
    p.add_argument("--force", action="store_true", help="run even if the aggregates are complete through yesterday")
    p.add_argument("--today", help="UTC date to plan against (testing)")
    p.add_argument("--runner", nargs="+", help="command to run instead of pipeline/onchain/run.py (testing)")
    p.add_argument("--seed-dir", help="where the seed state lives (testing)")
    sub.add_parser("restore-checkpoint", help="copy the private archive checkpoint to scratch")
    sub.add_parser("save-checkpoint", help="stage the completed scratch checkpoint in the private archive")
    sub.add_parser("status")
    args = parser.parse_args()
    if args.cmd == "status":
        return status(args)
    p = paths()
    if args.cmd == "increment":
        if args.seed_dir is None:
            args.seed_dir = os.path.join(p["store"], "onchain", "seed")
            if not all(os.path.isfile(os.path.join(args.seed_dir, name)) for name in
                       ("agg_state.json.gz", "SEED_INFO.json", DEPTH_SEED, DEPTH_INFO)):
                raise SystemExit("verified on-chain seeds are missing from the private archive")
        return increment(args)
    if args.cmd == "restore-checkpoint":
        copy_checkpoint(p["checkpoint"], p["cache_state"])
    else:
        shutil.rmtree(p["checkpoint"], ignore_errors=True)
        copy_checkpoint(p["cache_state"], p["checkpoint"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
