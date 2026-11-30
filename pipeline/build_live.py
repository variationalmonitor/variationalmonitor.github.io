#!/usr/bin/env python3
"""The live strip's base: site/data/live.json and live_state.json. Python standard library only.

  /usr/bin/python3 pipeline/build_live.py             read today's Protocol Treasury pulls from Arbitrum up to a block
  /usr/bin/python3 pipeline/build_live.py --offline   no network: write nothing, remove a base left from another day
  /usr/bin/python3 pipeline/build_live.py --check     validate the two files

live.json   {as_of, day, block, block_ts, day_first_block, share, spread_pulls, pulls, gross_revenue, treasury,
             window_s, traded, tape}: the current UTC day's spread pulls in micro-USDC from its first block through
             `block` (pipeline/onchain/livebase.py), the treasury share in force (as spreads_daily.json takes it), the
             Protocol Treasury's USDC at `block`, how many accounts had a spread pull in the 15 minutes before it, and
             the latest spread pulls of $10 of gross revenue or more ([block, block time, pool without 0x, micro],
             newest first).
live_state.json {as_of, block, window, fee_due}: what the browser needs to carry on exactly after `block`, loaded
             after the strip's first frame: the accounts of that window ([pool without 0x, block time of its last spread
             pull]) and the $0.10 transfer fees charged and not yet swept, per pool (to tell a sweep from a spread pull).

It reads the on-chain state the increment keeps (registry.bin.gz, agg_state.json.gz: complete through yesterday) from
$VM_ONCHAIN_STATE, or the durable copy on the data branch, whichever is complete through yesterday. Without one, or
when Arbitrum cannot be read, it writes nothing and exits 0: the page then leaves the strip out. It never holds the
build.
"""
import argparse
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(HERE, "onchain"))
sys.path.insert(0, HERE)
OUT = os.environ.get("VM_SITE_DATA") or os.path.join(ROOT, "site", "data")
STORE = os.environ.get("VM_STORE") or os.path.join(ROOT, ".cache", "store")
FILES = ("live.json", "live_state.json")


def state_dirs():
    out = []
    for d in (os.environ.get("VM_ONCHAIN_STATE"), os.path.join(STORE, "onchain", "state")):
        if d and os.path.exists(os.path.join(d, "STATE_INFO.json")) and d not in out:
            out.append(d)
    return out


def last_day(d):
    try:
        with open(os.path.join(d, "STATE_INFO.json")) as fh:
            return json.load(fh).get("last_complete_day")
    except (OSError, ValueError):
        return None


def treasury_share(day):
    """The share in force on `day`, as spreads_daily.json takes it: the share of the report period that holds the day,
    else the newest period's."""
    from reports.spreads import shares_in_force
    with open(os.path.join(OUT, "financials.json")) as fh:
        periods = json.load(fh)["periods"]
    share = shares_in_force(periods).get(day)
    if share is None and day > periods[-1]["end"]:
        share = periods[-1]["treasury_share"]
    if not isinstance(share, (int, float)) or not 0 < share < 1:
        raise ValueError("no treasury share for %s" % day)
    return share


def remove():
    for name in FILES:
        path = os.path.join(OUT, name)
        if os.path.exists(path):
            os.remove(path)


def write(name, doc):
    os.makedirs(OUT, exist_ok=True)
    path = os.path.join(OUT, name)
    with open(path + ".tmp", "w") as fh:
        json.dump(doc, fh, separators=(",", ":"))
        fh.write("\n")
    os.replace(path + ".tmp", path)


def build():
    import livebase as live
    today = time.strftime("%Y-%m-%d", time.gmtime())
    yesterday = time.strftime("%Y-%m-%d", time.gmtime(time.time() - 86400))
    dirs = [d for d in state_dirs() if last_day(d) == yesterday]
    if not dirs:
        remove()
        print("live: no on-chain state complete through %s (%s); no base written, the page leaves the strip out"
              % (yesterday, ", ".join("%s: %s" % (d, last_day(d)) for d in state_dirs()) or "none found"))
        return 0
    try:
        docs, why = live.base(dirs[0], treasury_share(today))
    except Exception as exc:  # Arbitrum unreachable, a provider in trouble: the build goes on without the strip
        remove()
        print("live: base not written (%s: %s)" % (type(exc).__name__, str(exc)[:200]))
        return 0
    if docs is None:
        remove()
        print("live: base not written (%s)" % why)
        return 0
    base, state = docs
    write("live_state.json", state)
    write("live.json", base)
    print("live: %s through block %d (%s): %d spread pulls, gross revenue %.2f, %d accounts in the last %d minutes, "
          "%d pools with fees due" % (base["day"], base["block"], base["as_of"], base["pulls"], base["gross_revenue"],
                                      base["traded"], base["window_s"] // 60, len(state["fee_due"])))
    return 0


def check():
    path = os.path.join(OUT, "live.json")
    if not os.path.exists(path):
        print("live: no live.json (no base this build); nothing to check")
        return 0
    with open(path) as fh:
        b = json.load(fh)
    try:
        with open(os.path.join(OUT, "live_state.json")) as fh:
            f = json.load(fh)
    except (OSError, ValueError):
        f = None
    bad = []
    keys = ["as_of", "day", "block", "block_ts", "day_first_block", "share", "spread_pulls", "pulls", "gross_revenue",
            "treasury", "window_s", "traded", "tape"]
    if list(b) != keys:
        bad.append("live.json keys %s, expected %s" % (list(b), keys))
    else:
        if time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(b["block_ts"])) != b["as_of"] or b["as_of"][:10] != b["day"]:
            bad.append("as_of, block_ts and day disagree")
        if not b["day_first_block"] <= b["block"]:
            bad.append("the day's first block is after the base block")
        if not 0 < b["share"] < 1 or abs(b["gross_revenue"] - b["spread_pulls"] / 1e6 / b["share"]) > 0.006:
            bad.append("gross_revenue is not spread_pulls / share")
        if b["pulls"] < len(b["tape"]) or b["spread_pulls"] < sum(x[3] for x in b["tape"]):
            bad.append("the tape holds more than the day")
        if any(not (b["day_first_block"] <= blk <= b["block"]) or x < 10 * b["share"] * 1e6 for blk, _, _, x in b["tape"]):
            bad.append("a tape entry is outside the day or below $10 of gross revenue")
    if f is None or f.get("block") != b.get("block") or not isinstance(f.get("fee_due"), dict) \
            or any(not isinstance(n, int) or n <= 0 for n in f["fee_due"].values()) or not isinstance(f.get("window"), list):
        bad.append("live_state.json is missing or not at the base block")
    else:
        w = f["window"]
        if any(not (b["block_ts"] - b["window_s"] <= t <= b["block_ts"]) for _, t in w):
            bad.append("an account in the window traded outside it")
        if len({p for p, _ in w}) != len(w) or len(w) != b.get("traded"):
            bad.append("the window's accounts are not distinct or do not match the count in live.json")
    for line in bad:
        print("FAIL " + line)
    if not bad:
        print("live: %s through block %d, %d spread pulls, %d accounts in the window, %d pools with fees due"
              % (b["day"], b["block"], b["pulls"], b["traded"], len((f or {}).get("fee_due") or {})))
    return 1 if bad else 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--offline", action="store_true", help="no network: write nothing")
    ap.add_argument("--check", action="store_true", help="validate live.json and live_state.json")
    args = ap.parse_args()
    if args.check:
        return check()
    if args.offline:
        # a base from another day would be wrong to show; one from today stays (a second, offline pass of a build)
        path = os.path.join(OUT, "live.json")
        try:
            with open(path) as fh:
                stale = json.load(fh).get("day") != time.strftime("%Y-%m-%d", time.gmtime())
        except (OSError, ValueError):
            stale = False
        if stale:
            remove()
        print("live: offline, Arbitrum not read%s" % ("; a base from another day removed" if stale else ""))
        return 0
    return build()


if __name__ == "__main__":
    sys.exit(main())
