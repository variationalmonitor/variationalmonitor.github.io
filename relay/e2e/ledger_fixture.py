#!/usr/bin/python3
"""The ledger's agreement fixture (spec 48): EDGE's transfers from the token's deployment to a block, and the rehearsal
reader's figures at one or more blocks with nothing rounded, for tests/relay-ledger.test.mjs.

    /usr/bin/python3 -I relay/e2e/ledger_fixture.py --cache <rehearsal cache> \
        --as-of 2026-04-01T00:00Z,2026-04-14T00:00Z --out relay/fixtures/ledger/edge.json.gz

The reader is preview/rehearsal.py's own build(), run offline on the cache it filled: every network helper raises, so a
figure that needs something the cache lacks stops the run instead of fetching it. Inside it round() is the identity, so
its figures are the unrounded sums (the base it publishes rounds tokens to 0.01 and shares to 1e-6; the recipients file
rounds flows to 1e-4, which is what moved one wallet across the 0.1% line in `Recipients that exited`). A base is read
token only (no market) unless tokens were burned by then: a burn's dollar value needs the hour's price, so that one is
read with Bybit's cached candles. Its transfers are the cache's chunks joined, each (block, log index) once (the chunks
overlap where runs used other ranges; two that hold the same log must agree on it).

Written (gzipped JSON): `bases`, per as-of time the reader's token figures (genesis, did, bands, top, hourly, holders,
burn) with its block and the deposit addresses it learned; `inputs`, what the reader classified a destination with (the
exchange's own contract, the addresses exchanges publish, the DEX pools, the vesting contracts and their owners, the
burn address), the block its flows count from (ten before the distributor's first payment), for the largest-wallets
tile whether each address it weighed counted as a wallet, and what each of the largest holders is (its `what`); `transfers`, columnar: `addrs` (each address once, as its
first and last six hex characters) and per transfer the block (a difference from the one before), log index, sender and
receiver (indices into `addrs`), the amount in tokens as the reader holds it (a float; the test turns it into base units
exactly, from its binary value) and the block's time as a difference (exact where the cache has it, else placed between
the first blocks of the hours either side, as the reader's own block_time() does: the hour is exact either way, which is
all its hourly figures use; before the window, 12 s a slot back from its first hour, as the one guessed block; and a
recipient's transfer to an exchange or a pool is placed so only where its whole hour
lies inside the 24 hours that count, so that sum is the same wherever in the hour it falls).
"""
import argparse
import bisect
import glob
import gzip
import importlib.util
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def offline(*a, **_k):
    raise SystemExit("the reader asked the network for something its cache lacks (%s); this script never fetches" % (str(a)[:200],))


def load_reader():
    sys.path.insert(0, str(ROOT / "pipeline"))
    spec = importlib.util.spec_from_file_location("rehearsal_reader", ROOT / "preview" / "rehearsal.py")
    rh = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rh)
    return rh


def chunks(cache: Path):
    """Every cached Transfer log, once per (block, log index), with a check that overlapping chunks agree."""
    rows = {}
    for f in sorted(glob.glob(str(cache / "logs_*.json.gz"))):
        for l in json.loads(gzip.decompress(Path(f).read_bytes())):
            k = (l[0], l[1])
            if k in rows and rows[k][2:5] != l[2:5]:
                raise SystemExit("two cached chunks disagree at block %d log %d" % k)
            rows[k] = l
    out = [rows[k] for k in sorted(rows)]
    covered = sorted(tuple(map(int, Path(f).name[5:-8].split("_"))) for f in glob.glob(str(cache / "logs_*.json.gz")))
    return out, covered


def short(a):
    """An address as the fixture keeps it: its first and last six hex characters, the middle zeros (the zero and burn
    addresses stay themselves). Unique among the fixture's addresses (checked); the test expands every one the same way."""
    return a[2:8] + a[-6:]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--cache", required=True)
    ap.add_argument("--as-of", required=True, help="whole UTC hours, comma separated, e.g. 2026-04-01T00:00Z,2026-04-14T00:00Z")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    cache = Path(a.cache)
    rh = load_reader()
    rh.verify = lambda: None
    rh.http = rh.rpc = rh.rpc_batch = offline
    rh.round = lambda x, *_: x
    rh.TOKEN_ONLY = True

    logs, covered = chunks(cache)
    lo_c, hi_c = covered[0][0], max(b for _, b in covered)

    def transfers(x, y, _cache):
        if x < lo_c or y > hi_c:
            offline()
        i, j = bisect.bisect_left(logs, [x]), bisect.bisect_left(logs, [y + 1])
        return [list(l) for l in logs[i:j]]
    rh.transfers = transfers

    hour_blocks = json.loads((cache / "hour_blocks.json").read_text())
    by_ts = {int(datetime.strptime(h, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc).timestamp()): b for h, b in hour_blocks.items()}
    hour_list = sorted(by_ts)
    times = {int(k): v for k, v in json.loads((cache / "block_times.json").read_text()).items()}
    pre = rh.prelaunch(cache)
    guessed = []

    def block_at(ts, lo=rh.FIRST_BLOCK):
        if ts in by_ts:
            return by_ts[ts]
        # an hour the cache does not hold (only the holders' `seven`, seven days back, before the window): 12 s a slot back
        # from the window's first hour; used only when no transfer lies within 2,000 blocks of the guess either way, so the
        # balances it snapshots are the same whatever the exact block
        t0 = hour_list[0]
        guess = by_ts[t0] - (t0 - ts) // 12
        if any(abs(l[0] - guess) <= 2000 for l in pre + logs):
            raise SystemExit("block_at(%d) is a guess with transfers near it; the cache needs that hour" % ts)
        guessed.append((ts, guess))
        return guess
    rh.block_at = block_at

    now = {"cut": 0}
    stamped = {}

    def block_stamps(blocks, _cache):
        # the times of recipients' transfers to exchanges and pools (their minutes of the 24 hours): exact from the cache;
        # one it lacks is placed between the first blocks of its hour and the next, only where that whole hour lies inside
        # the 24 hours, so the sum is the same wherever in the hour it falls
        out = {}
        for b in blocks:
            if b in times:
                out[b] = times[b]
                continue
            k = bisect.bisect_right([by_ts[t] for t in hour_list], b) - 1
            if k < 0 or k + 1 >= len(hour_list) or hour_list[k] < now["cut"]:
                raise SystemExit("block %d's time is not cached and its hour reaches the 24-hour cut" % b)
            t0, b0, b1 = hour_list[k], by_ts[hour_list[k]], by_ts[hour_list[k + 1]]
            out[b] = stamped[b] = int(t0 + (b - b0) / max(1, b1 - b0) * 3600)
        return out
    rh.block_stamps = block_stamps

    # the `100 largest wallets` tile reads each candidate's code; one the cache lacks counts as a wallet, as the reader's
    # is_wallet() takes a missing code (recorded in `made`, and the test classifies with the same flags)
    codes = json.loads((cache / "codes.json").read_text())
    asked = {}

    def cached_codes(addresses, _cache):
        out = {}
        for x in addresses:
            if x in codes:
                out[x] = codes[x]
            asked[x] = rh.is_wallet(codes.get(x))
        return out
    rh.codes = cached_codes

    # CoinGecko's hourly volume across venues is only checked for presence by the reader and is not kept here
    rh.coingecko_hourly = lambda t0, t1: {rh.iso_hour(t1 - 3600): 0.0}
    first_pay = next(l for l in logs if l[2] == rh.DISTRIBUTOR)[0]
    bases, extra, live = [], None, None
    for when in a.as_of.split(","):
        as_of = datetime.strptime(when, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc)
        now["cut"] = int(as_of.timestamp()) - 86400 + 60      # the first minute the 24 hours to exchanges and DEXs keep
        # token only, unless tokens were burned by then: a burn's dollar value needs the hour's price, so that base is read
        # with the market (Bybit's cached candles)
        last = by_ts[int(as_of.timestamp())] - 1
        rh.TOKEN_ONLY = not any(l[3] == rh.BURN and first_pay - 10 <= l[0] <= last for l in logs)
        live, extra = rh.build(cache, as_of)
        bases.append((when, as_of, live, extra))
    when, as_of, live, extra = bases[-1]
    end_block = extra["block"]

    # the transfers: the token's deployment to the last as-of block
    rows = sorted(pre + [l for l in logs if l[0] <= end_block], key=lambda l: (l[0], l[1]))
    addrs = sorted({x for l in rows for x in (l[2], l[3])})
    keys = {x: short(x) for x in addrs}
    if len(set(keys.values())) != len(addrs):
        raise SystemExit("two addresses share a short form: keep more characters")
    exp = lambda x: "0x" + keys[x][:6] + "0" * 28 + keys[x][6:] if x in keys else x
    for x in (rh.BURN, "0x0000000000000000000000000000000000000000"):
        if x in keys and exp(x) != x:
            raise SystemExit("%s must stay itself in its short form" % x)

    def expand(o):
        """Every address in a reader figure in its short form, expanded (the test compares with the same form)."""
        if isinstance(o, str) and len(o) == 42 and o.startswith("0x"):
            return exp(o) if o in keys else "0x" + short(o)[:6] + "0" * 28 + short(o)[6:]
        if isinstance(o, list):
            return [expand(v) for v in o]
        if isinstance(o, dict):
            return {expand(k): expand(v) for k, v in o.items()}
        return o

    kind, locks, owners = extra["kind"], extra["locks"], extra["owners"]
    first = next(l for l in logs if l[2] == rh.DISTRIBUTOR)
    inputs = {"decimals": rh.DECIMALS, "supply": rh.SUPPLY, "distributor": rh.DISTRIBUTOR, "exclude": [rh.SPOT],
              "exchange": [rh.SPOT], "published": extra["published"],
              "pools": sorted([x for x, k in kind.items() if k == "pool"] + [rh.POOL_MANAGER]),
              "vesting": {x: owners.get(x) for x, v in sorted(locks.items()) if v}, "burn": [rh.BURN],
              # the flows count from ten blocks before the distributor's first payment (the reader's window); balances
              # from the token's deployment
              "flows_from": first[0] - 10,
              # every address the largest-wallets tile weighed, with whether it counted as a wallet (no code, or only an
              # EIP-7702 delegation)
              "wallet": {x: asked[x] for x in sorted(asked)},
              # what the reader's kinds cache says each of the largest holders is (wallet, contract or pool: its `what`)
              "kind": {x: kind[x] for x in sorted({h["address"] for _, _, l, _ in bases for h in l["holders"]["top"]}) if x in kind}}
    hours = live["hourly"]["ts"]
    edges = [hour_blocks[h] for h in hours]
    start = datetime.strptime(hours[0], "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc)
    placed = 0

    def ts_of(b):
        nonlocal placed
        if b in times:
            return times[b]
        if b in stamped:
            return stamped[b]
        if b < edges[0]:
            # before the window (balances only): 12 s a slot back from the window's first hour, the clock block_at()'s
            # guess uses, so a transfer falls on the same side of the holders' seven-day boundary as the reader put it
            return hour_list[0] - (by_ts[hour_list[0]] - b) * 12
        placed += 1
        return rh.block_time(b, edges, start, end_block, as_of)
    ix = {x: i for i, x in enumerate(addrs)}
    cols = {"b": [], "i": [], "f": [], "t": [], "v": [], "s": []}
    pb, ps, stamp = 0, 0, {}
    for b, i, frm, to, amt, _tx in rows:
        if b not in stamp:
            stamp[b] = ts_of(b)
        cols["b"].append(b - pb); cols["i"].append(i); cols["f"].append(ix[frm]); cols["t"].append(ix[to]); cols["v"].append(amt)
        cols["s"].append(stamp[b] - ps)
        pb, ps = b, stamp[b]
    out_bases = [{"as_of": w, "as_of_ts": int(t.timestamp()), "block": x["block"], "deposit_learned": expand(x["deposit"]),
                  **expand({k: l[k] for k in ("genesis", "did", "bands", "top", "hourly", "holders", "burn")})} for w, t, l, x in bases]
    doc = {"note": "relay/e2e/ledger_fixture.py: preview/rehearsal.py build(), token only, offline, round() the identity; "
                   "addresses kept as their first and last six hex characters",
           "bases": out_bases, "inputs": expand(inputs), "transfers": {"addrs": [keys[x] for x in addrs], **cols},
           "made": {"transfers": len(rows), "addresses": len(addrs), "times_placed": placed, "block_guesses": guessed,
                    "venue_times_placed": len(stamped), "codes_not_cached": expand(sorted(x for x in asked if x not in codes))}}
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(gzip.compress(json.dumps(doc, separators=(",", ":")).encode(), 9))
    print("wrote %s (%.2f MB): %d transfers to block %d, %d addresses, %d block times placed between hours, %d venue times "
          "placed, guesses %s; %s" % (out, out.stat().st_size / 1e6, len(rows), end_block, len(addrs), placed, len(stamped), guessed,
                                      "; ".join("%s: %d recipients, %d holders" % (b["as_of"], b["genesis"]["recipients"], b["holders"]["count"]) for b in out_bases)))


if __name__ == "__main__":
    if os.environ.get("PYTHONHASHSEED") != "0":
        # the reader sums floats in the order of Python's sets, so the last digits of its sums follow the string hashing; a
        # fixed seed gives the same fixture on every run. -s and an environment holding only that variable: what -I keeps
        # out stays out (no user site, no PYTHONPATH), and the script's own folder, first on the path, is this repository's
        os.execve(sys.executable, [sys.executable, "-s", os.path.abspath(__file__), *sys.argv[1:]], {"PYTHONHASHSEED": "0"})
    main()
