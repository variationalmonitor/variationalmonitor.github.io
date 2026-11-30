#!/usr/bin/env python3
"""Record one sealed UTC day of the logs the live strip reads, for the replay tests. Reads Arbitrum and a copy of the
data branch; writes tests/fixtures/live_<day>.json.gz. Not run by the tests.

    /usr/bin/python3 tests/fixtures/record_live_day.py --store <data branch checkout> --day 2026-11-26

The day must be the one after pipeline/onchain/seed's last complete day: the fees due at its start come from that seed
(the tests tie them to it by registry index). Stored, per log, only what the rule reads: block (as a step from the one
before) and log index, the transfer's from, to and amount, the event's emitter, kind and party. A registered pool is
written as its place in `pools`, which holds its index in the registry (registry.bin.gz on the data branch gives its
address back); `fee_due` is [place in pools, fees due at the start of the day]; a fee receiver is written as its
place in live.TARGETS, an event's party as its place in common.SYSTEM or -1 for any other address, and a source that
is not a pool by its address: the rule reads only whether two addresses are the same, whether a source is a pool and
whether a party is a system address. Events are kept for the pools the browser could ask about: those with a pull of
k x $0.10 that the fees due at the start, less the sweeps before it, do not cover.
"""
import argparse
import gzip
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "pipeline", "onchain"))
import aggregate  # noqa: E402
import common as C  # noqa: E402
import livebase as live  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--store", required=True)
    ap.add_argument("--day", required=True)
    args = ap.parse_args()
    seed_info = json.load(open(os.path.join(ROOT, "pipeline", "onchain", "seed", "SEED_INFO.json")))
    daily = json.load(open(os.path.join(args.store, "onchain", "aggregates", "daily.json")))
    ci = {c: i for i, c in enumerate(daily["columns"])}
    row = next(r for r in daily["rows"] if r[ci["date"]] == args.day and not r[ci["partial"]])
    prev = next(r for r in daily["rows"] if r[ci["date"]] == seed_info["last_complete_day"])
    if prev[ci["last_block"]] + 1 != row[ci["first_block"]]:
        raise SystemExit("%s is not the day after the seed's last complete day" % args.day)
    lo, hi = row[ci["first_block"]], row[ci["last_block"]]
    index = live.registry_index(os.path.join(args.store, "onchain", "state"))
    seed, _ = aggregate.State.load(os.path.join(ROOT, "pipeline", "onchain", "seed", "agg_state.json.gz"))
    transfers = live.get_logs(live.transfer_filter(), lo, hi, "transfers")
    decoded = sorted(live.decode(e) for e in transfers)
    # the pools whose events the browser may ask for: those with a pull of k x $0.10 that the fees due at the start,
    # less the sweeps before it, do not cover (a covered pull is a sweep whatever was charged since, so it asks nothing)
    due0 = {a: seed.fee_due[k] for a, k in index.items() if k < len(seed.fee_due) and seed.fee_due[k] > 0}
    swept, candidates = {}, set()
    for _, _, _, src, _, amount in decoded:
        if src in index and amount > 0 and amount % live.TRANSFER_FEE == 0:
            k = amount // live.TRANSFER_FEE
            if k > due0.get(src, 0) - swept.get(src, 0):
                candidates.add(src)
            else:
                swept[src] = swept.get(src, 0) + k
    events = sorted(live.decode(e) for e in live.get_logs(live.event_filter(), lo, hi, "events") if e["address"].lower() in candidates)
    others = sorted({src for _, _, _, src, _, _ in decoded if src not in index})
    system = list(C.SYSTEM)
    # a registered pool is written as its registry index, any other source as its address (nothing in the rule reads
    # an address's value, only whether two are the same and whether it is a pool or a system address)
    # sources in order of first appearance: `pools` gives each one's registry index
    pools, local = [], {}
    xfer = {"b": [], "l": [], "f": [], "t": [], "a": []}
    prev = lo
    for block, lidx, _, src, dst, amount in decoded:
        xfer["b"].append(block - prev)
        prev = block
        xfer["l"].append(lidx)
        if src in index and src not in local:
            local[src] = len(pools)
            pools.append(index[src])
        xfer["f"].append(local[src] if src in index else -1 - others.index(src))
        xfer["t"].append(live.TARGETS.index(dst))
        xfer["a"].append(amount)
    ev = {"b": [], "l": [], "e": [], "k": [], "p": []}
    prev = lo
    for block, lidx, kind, emitter, party, _ in events:
        ev["b"].append(block - prev)
        prev = block
        ev["l"].append(lidx)
        ev["e"].append(local[emitter])
        ev["k"].append(1 if kind == "dep" else 2)
        ev["p"].append(system.index(party) if party in system else -1)
    fee_due = [[i, seed.fee_due[k]] for i, k in enumerate(pools) if k < len(seed.fee_due) and seed.fee_due[k] > 0]
    doc = {
        "day": args.day, "first_block": lo, "last_block": hi, "seed_day": seed_info["last_complete_day"],
        "sealed": {"spread_usd": row[ci["fees_to_treasury_spread_usd"]], "accounts_paid": row[ci["accounts_paid"]],
                   "transfer_fee_usd": row[ci["fees_to_treasury_transfer_fee_usd"]]},
        "pools": pools, "others": [a[2:] for a in others], "fee_due": fee_due, "xfer": xfer, "ev": ev,
    }
    path = os.path.join(ROOT, "tests", "fixtures", "live_%s.json.gz" % args.day)
    with gzip.open(path, "wt", compresslevel=9) as fh:
        json.dump(doc, fh, separators=(",", ":"))
    print("%s: %d transfers, %d events of %d pools, %d sources not pools, %d pools with fees due -> %s (%d bytes)"
          % (args.day, len(xfer["b"]), len(ev["b"]), len(candidates), len(others), len(fee_due), path, os.path.getsize(path)))


if __name__ == "__main__":
    main()
