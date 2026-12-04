#!/usr/bin/python3
"""The Protocol Treasury's inflow as the $VAR page's base carries it: Variational's real treasury, read now from Arbitrum.

    /usr/bin/python3 preview/treasury.py --data <built site data folder> --out <file> [--cache <file>]
    /usr/bin/python3 preview/treasury.py --data <folder> --fixture <file> [--minutes 10]
    /usr/bin/python3 preview/treasury.py --data <folder> --out <file> --from-day 2026-12-02     (also checks that day)

Variational's docs: "Currently, 20% of spreads paid is transferred to Variational's protocol treasury wallet", and "We
intend to use 100% of revenue directed to the treasury to buy and burn the $VAR token." The inflow is every USDC
transfer into the treasury address, the rule of the site's own daily series (pipeline/onchain/aggregate.py, step 6);
--from-day reads a day the site's treasury.json also holds and prints both, so the rule is checked, not assumed.

The base (the token file's `treasury` and `treasury_daily`): the head block and its time; the USD received in each
minute of the 24 hours to it (the browser keeps the 24-hour figure exact to the minute as it adds transfers and lets old
minutes go); today's total since 00:00 UTC; the latest five transactions into it (a settlement transaction carries one
transfer per pool); USDC sent out (none since the treasury began: listed as transfers out, and counted as buyback and
burn spend only once `buy_to` names where buys happen); and the per-day inflow: the site's treasury.json for the days it
holds (the last `--days`), the days after it from the transfers, and today so far. The page carries on from the block
(site/js/varlive.js). --cache keeps the transfers between runs so a refresh reads only the new blocks. --fixture writes
two bases a few minutes apart and every transfer between them, for tests/var-agree.test.mjs.

Public endpoints only: Tenderly's Arbitrum gateway, then arb1.arbitrum.io (both put the block's time on each log).
Python standard library only.
"""
import argparse
import gzip
import json
import os
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

RPCS = ["https://arbitrum.gateway.tenderly.co", "https://arb1.arbitrum.io/rpc"]
USDC = "0xaf88d065e77c8cc2239327c5edb3a432268e5831"
TREASURY = "0x5e91b40467fb8902c46a7b6cb90482363188d645"
TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
PAD = "0x" + "0" * 24 + TREASURY[2:]
CHUNK = 7200                       # blocks a request (about 30 minutes; Tenderly answered 12,000 logs an hour in one)
UA = "Mozilla/5.0 (compatible; stats-builder/1.0)"
NOTE = "Protocol Treasury, live"   # beside a rehearsal's token figures: the treasury's are real and on their own clock


def rpc(method, params):
    last = None
    for url in RPCS:
        for i in range(4):
            try:
                req = urllib.request.Request(url, data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode(),
                                             headers={"Content-Type": "application/json", "User-Agent": UA})
                d = json.loads(urllib.request.urlopen(req, timeout=90).read())
                if "error" in d:
                    raise RuntimeError(d["error"])
                return d["result"]
            except Exception as e:      # the next try, then the next endpoint
                last = e
                time.sleep(1 + i)
    raise RuntimeError("no endpoint answered %s: %s" % (method, last))


def logs(params):
    """eth_getLogs for one range. An endpoint that is throttled, behind the head or caps its range can answer [] where
    the chain holds transfers, so an empty answer is asked again of every endpoint and kept only if none has any (the
    previews' cache lost two days to such answers, 4 Dec 2026)."""
    got = rpc("eth_getLogs", [params])
    if got:
        return got
    for url in RPCS:
        for i in range(2):
            try:
                req = urllib.request.Request(url, data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "eth_getLogs", "params": [params]}).encode(),
                                             headers={"Content-Type": "application/json", "User-Agent": UA})
                d = json.loads(urllib.request.urlopen(req, timeout=90).read())
                if d.get("result"):
                    return d["result"]
                if "result" in d:
                    break
            except Exception:
                time.sleep(2 + 2 * i)
    return []


def save(path: Path, data: bytes):
    """Written whole or not at all: the director's refresh and the five-minute loop read and write the same files."""
    tmp = path.with_name(path.name + ".%d.tmp" % os.getpid())
    tmp.write_bytes(data)
    os.replace(tmp, path)


def block_ts(b):
    return int(rpc("eth_getBlockByNumber", [hex(b), False])["timestamp"], 16)


def block_at(ts, hi):
    """The first block at or after unix time `ts` (Arbitrum makes about four a second)."""
    lo = max(1, hi - int((block_ts(hi) - ts) * 4.5) - 50000)
    while block_ts(lo) > ts:
        lo = max(1, lo - 200000)
    while lo < hi:
        mid = (lo + hi) // 2
        if block_ts(mid) < ts:
            lo = mid + 1
        else:
            hi = mid
    return lo


def transfers(a, b, side):
    """Every USDC transfer into (side 2) or out of (side 1) the treasury in blocks a..b: [block, index, time, usd, tx, peer]."""
    out, x = [], a
    while x <= b:
        y = min(b, x + CHUNK - 1)
        topics = [TRANSFER, None, PAD] if side == 2 else [TRANSFER, PAD]
        for l in logs({"address": USDC, "topics": topics, "fromBlock": hex(x), "toBlock": hex(y)}):
            n = int(l["blockNumber"], 16)
            # Arbitrum endpoints answer blockTimestamp "0x0" for their newest blocks (relay4's review): a zero or absent
            # time is read from the block itself, never taken as 1970
            t = int(l.get("blockTimestamp") or "0x0", 16) or block_ts(n)
            peer = "0x" + l["topics"][1 if side == 2 else 2][-40:]
            out.append([n, int(l["logIndex"], 16), t, int(l["data"], 16) / 1e6, l["transactionHash"], peer])
        x = y + 1
    return out


stamp = lambda t: datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
dayof = lambda t: stamp(t)[:10]


def per_tx(rows, n=5):
    """The latest n transactions among the rows, newest first, each with its transfers added up."""
    txs = []
    for r in sorted(rows, key=lambda r: (r[0], r[1]), reverse=True):
        if txs and txs[-1]["tx"] == r[4]:
            txs[-1]["usd"] = round(txs[-1]["usd"] + r[3], 6)
        elif len(txs) < n:
            txs.append({"ts": stamp(r[2]), "usd": round(r[3], 6), "tx": r[4]})
        else:
            break
    return txs


def base(rows, outs, head, head_t, site, start_day, since=None, since_usd=None):
    """What the page needs at block `head` (time head_t), from the transfers up to it. The minutes of 48 hours (the 24
    hours and the 24 before them: the tile's change, spec 42); `since` and `since_usd`: the money since launch."""
    rows = [r for r in rows if r[0] <= head]
    outs = [r for r in outs if r[0] <= head]
    m_now = head_t // 60 * 60
    minutes = {}
    for r in rows:
        m = r[2] // 60 * 60
        if m > m_now - 2880 * 60:
            minutes[m] = minutes.get(m, 0.0) + r[3]
    last24 = sum(v for m, v in minutes.items() if m > m_now - 1440 * 60)
    prev24 = sum(v for m, v in minutes.items() if m <= m_now - 1440 * 60)
    today = dayof(head_t)
    by_day = {}
    for r in rows:
        by_day[dayof(r[2])] = by_day.get(dayof(r[2]), 0.0) + r[3]
    # the site's days, then the days after them the transfers cover whole, then today so far
    dates, inflow = [d for d in site["dates"] if d < today], [v for d, v in zip(site["dates"], site["inflow"]) if d < today]
    # the day after the site's last (the reader starts no later than it), or the first day the transfers cover whole
    d = datetime.strptime(dates[-1], "%Y-%m-%d") + timedelta(days=1) if dates else datetime.strptime(start_day, "%Y-%m-%d")
    while d.strftime("%Y-%m-%d") < today:
        k = d.strftime("%Y-%m-%d")
        if k >= start_day:
            dates.append(k)
            inflow.append(round(by_day.get(k, 0.0), 2))
        d += timedelta(days=1)
    dates.append(today)
    inflow.append(round(by_day.get(today, 0.0), 2))
    live = {"address": TREASURY, "usdc": USDC, "rpc": RPCS, "explorer": "https://arbiscan.io", "block": head, "as_of": stamp(head_t),
            # today: the same rounded value as today's entry of the per-day series, so the page prints one figure
            "inflow_24h": round(last24, 6), "prev_24h": round(prev24, 6), "change_24h": round(last24 / prev24 - 1, 6) if prev24 > 0 else None,
            "minutes_48h": True, "today": inflow[-1], "day": today,
            "minutes": sorted([m, round(v, 6)] for m, v in minutes.items()), "latest": per_tx(rows),
            "outs": [{"ts": stamp(r[2]), "usd": round(r[3], 6), "tx": r[4], "to": r[5]} for r in sorted(outs, reverse=True)[:5]],
            "buy_to": [], "note": NOTE,
            **({"since": since, "since_launch": round(since_usd, 2)} if since and since_usd is not None else {})}
    return live, {"dates": dates, "inflow": inflow}


def hours_back(args, head, head_t, rows, minutes):
    """Each hour's inflow for `--hours-days` days before the 48 hours of minutes (spec 42: since launch on a long view).
    Kept beside the cache (hours.json) as every transfer up to a block: the blocks after it are read (those the rows do
    not hold) or taken from the rows, each once."""
    f = Path(args.cache).with_name("hours.json") if args.cache else None
    c = json.loads(f.read_text()) if f and f.exists() else {"block": None, "hours": {}}
    hours, upto = {int(k): v for k, v in c["hours"].items()}, c["block"]
    add = lambda r: hours.__setitem__(r[2] // 3600 * 3600, hours.get(r[2] // 3600 * 3600, 0.0) + r[3])
    t_min = (head_t - args.hours_days * 86400) // 3600 * 3600
    first_row = rows[0][0] if rows else head + 1
    start = upto + 1 if upto is not None else block_at(t_min, head)
    if start < first_row:
        for r in transfers(start, min(head, first_row - 1), 2):
            add(r)
        upto = min(head, first_row - 1)
    for r in rows:
        if upto is None or r[0] > upto:
            add(r)
    hours = {h: v for h, v in hours.items() if h >= t_min}
    if f:
        save(f, json.dumps({"block": head, "hours": {str(k): round(v, 6) for k, v in sorted(hours.items())}}).encode())
    # the hours before the base's minutes, and of the hour they start in what came before them: nothing twice
    first = minutes[0][0] if minutes else head_t // 60 * 60
    hb = first // 3600 * 3600
    out = [[h, round(v, 6)] for h, v in sorted(hours.items()) if h < hb]
    if hb in hours:
        part = hours[hb] - sum(v for m, v in minutes if hb <= m < hb + 3600)
        if part > 1e-6:
            out.append([hb, round(part, 6)])
    return out


def site_series(data: Path, days: int):
    """The site's own per-day inflow (treasury.json), its last `days` days."""
    t = json.loads((data / "treasury.json").read_text(encoding="utf-8"))
    pairs = [(d, v) for d, v in zip(t["dates"], t["inflow"]) if v is not None][-days:]
    return {"dates": [d for d, _ in pairs], "inflow": [round(v, 2) for _, v in pairs]}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", required=True, help="a built site data folder (treasury.json)")
    ap.add_argument("--out", help="write the base here (JSON: {treasury, treasury_daily})")
    ap.add_argument("--cache", help="keep the transfers read here (gzipped JSON), so a refresh reads only new blocks")
    ap.add_argument("--days", type=int, default=30, help="days of the site's series the base carries (default 30)")
    ap.add_argument("--from-day", help="read from 00:00 UTC of this day (YYYY-MM-DD), and check it against the site's series")
    ap.add_argument("--lag", type=int, default=0, help="cut the base this many seconds before the head (a preview's refresh: "
                    "settlement transactions land about once a minute, so a page opened just after a refresh still has some to apply)")
    ap.add_argument("--since", help="the launch's first trade (UTC): the base carries the money since then (spec 42)")
    ap.add_argument("--hours-days", type=int, default=0, help="also each hour's inflow for this many days before the minutes (since launch)")
    ap.add_argument("--fixture", help="write the agreement fixture here instead (gzipped JSON)")
    ap.add_argument("--minutes", type=int, default=10, help="with --fixture: minutes between the two bases")
    args = ap.parse_args()
    site = site_series(Path(args.data), args.days)
    head_blk = rpc("eth_getBlockByNumber", ["latest", False])
    head, head_t = int(head_blk["number"], 16), int(head_blk["timestamp"], 16)
    if args.lag:
        head = block_at(head_t - args.lag, head)
        head_t = block_ts(head)
    # from the first day the site's series does not hold (no more than three days back), and the 24 hours to the head
    day0 = head_t // 86400 * 86400
    after = int(datetime.strptime(site["dates"][-1], "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp()) + 86400 if site["dates"] else day0
    t0 = min(head_t - 2 * 86400, max(after, day0 - 3 * 86400))
    if args.from_day:
        t0 = min(t0, int(datetime.strptime(args.from_day, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp()))
    # the first day the transfers cover whole (t0 is a midnight unless the 24 hours reach back further than it)
    start_day = dayof(t0 if t0 % 86400 == 0 else t0 + 86400 - t0 % 86400)
    began = time.time()
    cache = Path(args.cache) if args.cache else None
    rows, outs, have = [], [], None
    if cache and cache.exists():
        c = json.loads(gzip.decompress(cache.read_bytes()))
        if c.get("from_t", 1e18) <= t0:
            rows, outs, have = c["rows"], c["outs"], c["block"]
        elif c.get("from_t", 1e18) - t0 < 86400 and c.get("rows"):
            # a cache that starts a little after this window (another reader's head was later): only the gap is read
            b0, b1 = block_at(t0, head), c["rows"][0][0] - 1
            rows = transfers(b0, b1, 2) + c["rows"]
            outs = transfers(b0, b1, 1) + [o for o in c["outs"] if o[0] > b1]
            have = c["block"]
    first = block_at(t0, head) if have is None else have + 1
    rows += transfers(first, head, 2)
    outs += transfers(first, head, 1)
    rows = [r for r in rows if r[2] >= t0]
    outs = [r for r in outs if r[2] >= t0]
    if cache:
        save(cache, gzip.compress(json.dumps({"from_t": t0, "block": head, "rows": rows, "outs": outs}, separators=(",", ":")).encode(), 6))
    if args.from_day:
        k = args.from_day
        got = round(sum(r[3] for r in rows if dayof(r[2]) == k), 2)
        full = json.loads((Path(args.data) / "treasury.json").read_text(encoding="utf-8"))
        want = dict(zip(full["dates"], full["inflow"])).get(k)
        print("check %s: transfers into the treasury $%s, the site's treasury.json $%s" % (k, "{:,.2f}".format(got), want))
    since_usd = None
    if args.since:
        # the money since the launch's first trade: that day's transfers from that minute (read once, cached), the site's
        # own days after it, and the transfers of the days after the site's series
        st = int(datetime.strptime(args.since, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc).timestamp())
        sday = dayof(st)
        full = json.loads((Path(args.data) / "treasury.json").read_text(encoding="utf-8"))
        last = full["dates"][-1] if full["dates"] else sday
        cached = Path(args.cache).with_name("since_%d.json" % st) if args.cache else None
        if cached and cached.exists():
            first_day = json.loads(cached.read_text())
        else:
            b0, b1 = block_at(st, head), block_at((st // 86400 + 1) * 86400, head) - 1
            first_day = round(sum(r[3] for r in transfers(b0, b1, 2)), 6)
            if cached:
                cached.write_text(json.dumps(first_day))
        site_days = sum(v for d, v in zip(full["dates"], full["inflow"]) if v is not None and sday < d <= last)
        since_usd = first_day + site_days + sum(r[3] for r in rows if dayof(r[2]) > last and r[0] <= head)
    if args.fixture:
        a = block_at(head_t - args.minutes * 60, head)
        a_t = block_ts(a)
        ta, da = base(rows, outs, a, a_t, site, start_day)
        tb, db = base(rows, outs, head, head_t, site, start_day)
        doc = {"base_a": {"treasury": ta, "treasury_daily": da}, "base_b": {"treasury": tb, "treasury_daily": db},
               "transfers": [{"ts": stamp(r[2]), "usd": round(r[3], 6), "tx": r[4], "block": r[0], "index": r[1]}
                             for r in sorted(rows) if a < r[0] <= head]}
        Path(args.fixture).write_bytes(gzip.compress(json.dumps(doc, separators=(",", ":")).encode(), 9))
        print("fixture %s: %d transfers in %d minutes (%.0f KB)" % (args.fixture, len(doc["transfers"]), args.minutes, Path(args.fixture).stat().st_size / 1e3))
        return
    live, daily = base(rows, outs, head, head_t, site, start_day, args.since, since_usd)
    if args.hours_days:
        live["hours"] = hours_back(args, head, head_t, rows, live["minutes"])
    out = Path(args.out)
    tmp = out.with_suffix(".tmp")
    tmp.write_text(json.dumps({"treasury": live, "treasury_daily": daily}, separators=(",", ":")), encoding="utf-8")
    tmp.replace(out)
    print("treasury base at block %d (%s): %d transfers in, %d out, read in %.0f s; 24h $%s, today $%s; %.0f KB" % (
        head, live["as_of"], len(rows), len(outs), time.time() - began, "{:,.0f}".format(live["inflow_24h"]),
        "{:,.0f}".format(live["today"]), out.stat().st_size / 1e3))


if __name__ == "__main__":
    main()
