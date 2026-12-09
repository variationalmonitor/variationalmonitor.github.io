#!/usr/bin/env python3
"""One-command runs for the on-chain pipeline. Standard library only.

  python3 run.py local     incremental index of the full local store, then rebuild every output
                           (resumes from .cache/onchain/state when it exists, otherwise full rebuild)
  python3 run.py ci        CI run from the compact state directory only (no full SQLite needed):
                           bootstrap a small store from <state-dir>, index the new blocks, fold them
                           into the saved aggregator state, write data/onchain/*.json and the new state
  python3 run.py rebuild   full rebuild of outputs + state from the local store (no indexing)
  python3 run.py seed      full rebuild from the local store opened read-only, saved as the seed state in
                           <private archive>/onchain/seed/ (for an older aggregator version)
"""
import argparse
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import common as C  # noqa: E402
from aggregate import STATE_VERSION, checkpoint_has_depth  # noqa: E402
from retention import PRIVATE_FILE  # noqa: E402

PY = sys.executable or "python3"


def sh(*cmd):
    print("+", " ".join(cmd), flush=True)
    subprocess.run(list(cmd), check=True)


def run_aggregate(agg, idx, db_args, out, state_in, state_out, reconcile, payouts=None):
    """Fold + reconcile. When pools fail to reconcile, fetch their direct transfers and fold again."""
    tmp = state_out + ".next"
    base = [PY, agg] + db_args + ["--out", out, "--state-out", tmp]
    if state_in:
        base += ["--state-in", state_in]
    if reconcile:
        base.append("--reconcile")
    private = os.path.join(os.path.dirname(state_out), PRIVATE_FILE)
    private_tmp = private + ".next"
    if payouts:
        base += ["--payouts", payouts, "--retention-in", private, "--retention-out", private_tmp]
    print("+", " ".join(base), flush=True)
    code = subprocess.run(base).returncode
    if code == 3:
        sh(PY, idx, *db_args, "repair")
        if payouts and os.path.exists(private_tmp):
            os.remove(private_tmp)
        print("+", " ".join(base), flush=True)
        code = subprocess.run(base).returncode
    if code not in (0, 3):
        raise SystemExit("aggregate failed with exit code %d" % code)
    os.replace(tmp, state_out)
    if payouts and os.path.exists(private_tmp):
        if code == 0:
            os.replace(private_tmp, private)
        else:
            os.remove(private_tmp)
    if code == 3:
        print("WARNING: balances still do not reconcile after repair; see reconciliation in data/onchain/pools_snapshot.json", flush=True)
    return code


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("mode", choices=("local", "ci", "rebuild", "seed"))
    parser.add_argument("--payouts", help="apply covered relay payouts in the CI fold")
    parser.add_argument("--to-block", type=int, help="bounded catch-up block, verified by the indexer")
    parser.add_argument("--state-dir", default=os.path.join(C.CACHE_DIR, "state"))
    parser.add_argument("--out", default=C.DATA_DIR)
    parser.add_argument("--db", default=None, help="seed: the full store to read (default: the local store)")
    parser.add_argument("--seed-dir", default=os.path.join(os.environ.get("VM_STORE", os.path.join(C.ROOT, ".cache", "store")), "onchain", "seed"))
    parser.add_argument("--tenderly", default="3")
    parser.add_argument("--arbitrum", default="2")
    parser.add_argument("--sequence", default="1")
    parser.add_argument("--no-reconcile", action="store_true")
    args = parser.parse_args()
    idx, agg = os.path.join(HERE, "indexer.py"), os.path.join(HERE, "aggregate.py")
    state = os.path.join(args.state_dir, "agg_state.json.gz")
    workers = ["--tenderly", args.tenderly, "--arbitrum", args.arbitrum, "--sequence", args.sequence]

    if args.mode == "seed":
        # The store is only read: the seed is the state at its last complete UTC day, in the current state version.
        for folder in (args.seed_dir, args.out, C.CACHE_DIR):  # the aggregator writes a diagnostic to the cache folder
            os.makedirs(folder, exist_ok=True)
        tmp = os.path.join(args.seed_dir, "agg_state.json.gz.next")
        sh(PY, agg, "--db", args.db or C.DB_PATH, "--read-only", "--out", args.out, "--state-out", tmp)
        with open(os.path.join(args.out, "daily.json")) as handle:
            daily = json.load(handle)
        os.replace(tmp, os.path.join(args.seed_dir, "agg_state.json.gz"))
        info = {"state_version": STATE_VERSION, "last_complete_day": daily["coverage"]["last_complete_day"],
                "store_synced_block": daily["as_of_block"], "built_utc": C.utc_iso(time.time()),
                "built_from": "the full local store, read-only (pipeline/onchain/run.py seed)"}
        with open(os.path.join(args.seed_dir, "SEED_INFO.json"), "w") as handle:
            json.dump(info, handle, indent=1, sort_keys=True)
            handle.write("\n")
        size = os.path.getsize(os.path.join(args.seed_dir, "agg_state.json.gz"))
        print("seed: state version %d at %s -> %s (%d bytes)" % (STATE_VERSION, info["last_complete_day"], args.seed_dir, size))
        return 0

    os.makedirs(args.state_dir, exist_ok=True)

    if args.mode == "ci":
        db = os.path.join(args.state_dir, "ci_window.sqlite")
        for suffix in ("", "-wal", "-shm", ".lock"):
            if os.path.exists(db + suffix):
                os.remove(db + suffix)
        sh(PY, idx, "--db", db, "bootstrap", "--state-dir", args.state_dir)
        target = ["--to-block", str(args.to_block)] if args.to_block is not None else []
        sh(PY, idx, "--db", db, "update", *workers, *target)
        code = run_aggregate(agg, idx, ["--db", db], args.out, state, state, not args.no_reconcile, args.payouts)
        sh(PY, idx, "--db", db, "export-registry", "--state-dir", args.state_dir)
        for suffix in ("", "-wal", "-shm", ".lock"):
            if os.path.exists(db + suffix):
                os.remove(db + suffix)
        return 4 if code == 3 else 0
    if args.mode == "local":
        sh(PY, idx, "update", *workers)
    # A state from before the verified depth series needs a full-store rebuild.
    resume = state if args.mode == "local" and checkpoint_has_depth(state) else None
    code = run_aggregate(agg, idx, [], args.out, resume, state, not args.no_reconcile)
    sh(PY, idx, "export-registry", "--state-dir", args.state_dir)
    return 4 if code == 3 else 0


if __name__ == "__main__":
    sys.exit(main())
