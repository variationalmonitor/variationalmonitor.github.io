#!/usr/bin/python3
"""One-off: the $VAR page's launch state, rehearsed on a past launch (edgeX, EDGE, Ethereum, 31 Mar 2026).

    /usr/bin/python3 preview/rehearsal.py --cache <scratch folder>     writes preview/var-rehearsal.json

Not part of the pipeline; nothing live reads its output. The file has the shape of site/data/var_live.json once the
token trades (pipeline/reports/var.py: LIVE_KEYS, check_live) and carries "rehearsal": the page loads it only from a
preview build (preview/build_sites.py), which names it in a meta tag; the publish job packages site/, where it never is
(tests/test_rehearsal_not_shipped.py and the gate check it). No valuation is read or written: no market cap, no FDV,
no Polymarket figure (the owner, 3 Dec 2026).

Why edgeX: a perp DEX that airdropped to points holders, on an EVM chain, with its distribution contract named on its
own tokenomics page (https://pro.edgex.exchange/en-US/tokenomics), daily buy and burn from launch week, and CoinGecko
history.

The window: from the hour the distributor first paid out (31 Mar 2026 01:00 UTC) to 00:00 UTC fourteen days later
(14 Apr 2026), the as-of time. An hourly value is the state at the end of its hour (cumulative through hh:59:59);
an hourly price is CoinGecko's reading inside that hour. A daily value is the UTC day's sum.

Addresses, each checked when this runs (it stops if any check fails):
  TOKEN        0xb0076de78dc50581770bba1d211ddc0ad4f2a241  the EDGE token: linked as the token on edgeX's tokenomics
               page; CoinGecko `edgex` lists it as its Ethereum contract; on chain name "Edge", symbol "EDGE", 18
               decimals, total supply 1,000,000,000.
  DISTRIBUTOR  0x12f2375dc85aaf8b76e8c9411855915ca25dffad  "Airdrop Contract" on the same page. On chain it received
               291,916,108.66 EDGE on 31 Mar 2026 and sent the unclaimed rest to the "edgeX Spot Contract"
               (0x7f861a7db997b4f6e5ef9954a3b5d5b29c463cb2) on 19 Apr 2026, as the page says.
  BURN         0x000000000000000000000000000000000000dEaD  where EDGE is burned (the page's "buyback burn"; the token's
               total supply never falls, so a burn is a transfer here). Whoever sends it is read from the chain.

Sources: Ethereum through Tenderly's public gateway (archive logs, no key); CoinGecko's public API (hourly price and
24-hour volume, within its 365-day window). Python standard library only.
"""
from __future__ import annotations

import argparse
import bisect
import gzip
import json
import sys
import time
import urllib.error
import urllib.request
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "pipeline"))
from reports import var  # noqa: E402

RPC = "https://mainnet.gateway.tenderly.co"          # archive logs and old blocks
STATE_RPC = "https://ethereum-rpc.publicnode.com"     # code and calls at the latest block, 100 to a batch
COINGECKO = "https://api.coingecko.com/api/v3"
UA = "Mozilla/5.0 (compatible; stats-builder/1.0)"
NAME, SYMBOL, COINGECKO_ID = "edgeX", "EDGE", "edgex"
TOKEN = "0xb0076de78dc50581770bba1d211ddc0ad4f2a241"
DISTRIBUTOR = "0x12f2375dc85aaf8b76e8c9411855915ca25dffad"
SPOT = "0x7f861a7db997b4f6e5ef9954a3b5d5b29c463cb2"
BURN = "0x000000000000000000000000000000000000dead"
POOL_MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90"   # Uniswap v4's one pool contract on Ethereum (Uniswap's
                                                              # deployment list); v2 and v3 pools answer token0/token1
EXPLORER = "https://etherscan.io"
SUPPLY = 10 ** 9
DECIMALS = 18
FIRST_BLOCK = 24774000            # 31 Mar 2026 00:4x UTC, before the distributor's first transfer
DAYS = 14                         # the rehearsal shows the first two weeks, to 00:00 UTC
TOP = 100
BATCH = 100
TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"


def say(msg):
    print(msg, flush=True)


def http(url, data=None, tries=8):
    last = None
    for i in range(tries):
        time.sleep(0.25 if data else 0)       # a public gateway: a quarter second between calls
        try:
            req = urllib.request.Request(url, data=data, headers={"User-Agent": UA, "Content-Type": "application/json",
                                                                  "Accept": "application/json", "Accept-Encoding": "gzip"})
            with urllib.request.urlopen(req, timeout=90) as r:
                body = r.read()
                if r.headers.get("Content-Encoding") == "gzip" or body[:2] == b"\x1f\x8b":
                    body = gzip.decompress(body)
                return body
        except urllib.error.HTTPError as e:
            last = e
            time.sleep((15 if e.code == 429 else 3) * (i + 1))
        except (urllib.error.URLError, OSError) as e:
            last = e
            time.sleep(3 * (i + 1))
    raise RuntimeError("%s: %s" % (url[:80], last))


def rpc(method, params):
    d = json.loads(http(RPC, json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()))
    if "error" in d:
        raise RuntimeError(d["error"])
    return d["result"]


def rpc_batch(calls, url=STATE_RPC):
    body = json.dumps([{"jsonrpc": "2.0", "id": i, "method": m, "params": p} for i, (m, p) in enumerate(calls)]).encode()
    out = {d["id"]: d.get("result") for d in json.loads(http(url, body))}
    return [out.get(i) for i in range(len(calls))]


def addr_of(topic):
    return "0x" + topic[-40:]


def units(hexv):
    return int(hexv, 16) / 10 ** DECIMALS


def text_of(hexv):
    b = bytes.fromhex(hexv[2:])
    n = int.from_bytes(b[32:64], "big")
    return b[64:64 + n].decode()


def iso_hour(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:00Z")


def stamp_of(block, cache: Path):
    f = cache / "block_times.json"
    known = json.loads(f.read_text()) if f.exists() else {}
    if str(block) not in known:
        known[str(block)] = int(rpc("eth_getBlockByNumber", [hex(block), False])["timestamp"], 16)
        f.write_text(json.dumps(known))
    return known[str(block)]


# ------------------------------------------------------------------ checks

def verify():
    """Stop unless the token and the distributor are what the docstring says."""
    name = text_of(rpc("eth_call", [{"to": TOKEN, "data": "0x06fdde03"}, "latest"]))
    symbol = text_of(rpc("eth_call", [{"to": TOKEN, "data": "0x95d89b41"}, "latest"]))
    decimals = int(rpc("eth_call", [{"to": TOKEN, "data": "0x313ce567"}, "latest"]), 16)
    supply = int(rpc("eth_call", [{"to": TOKEN, "data": "0x18160ddd"}, "latest"]), 16)
    if (name, symbol, decimals, supply) != ("Edge", SYMBOL, DECIMALS, SUPPLY * 10 ** DECIMALS):
        raise SystemExit("token check failed: %r" % ((name, symbol, decimals, supply),))
    if len(rpc("eth_getCode", [DISTRIBUTOR, "latest"])) <= 2:
        raise SystemExit("the distributor has no code")
    cg = json.loads(http("%s/coins/%s?localization=false&tickers=false&market_data=false&community_data=false"
                         "&developer_data=false" % (COINGECKO, COINGECKO_ID)))
    if (cg.get("platforms") or {}).get("ethereum", "").lower() != TOKEN:
        raise SystemExit("CoinGecko's %s is not this contract: %s" % (COINGECKO_ID, cg.get("platforms")))
    say("verified: %s %s, %d decimals, supply %s; distributor has code; CoinGecko %s -> %s" % (
        name, symbol, decimals, "{:,}".format(SUPPLY), COINGECKO_ID, TOKEN))


# ------------------------------------------------------------------ chain

def block_at(ts, lo=FIRST_BLOCK):
    hi = int(rpc("eth_blockNumber", []), 16)
    while lo < hi:
        mid = (lo + hi) // 2
        if int(rpc("eth_getBlockByNumber", [hex(mid), False])["timestamp"], 16) < ts:
            lo = mid + 1
        else:
            hi = mid
    return lo


def transfers(a, b, cache: Path):
    """Every EDGE Transfer log in blocks a..b, cached per chunk: [block, logIndex, from, to, tokens, tx]."""
    out = []
    step = 1000
    x = a
    while x <= b:
        y = min(b, x + step - 1)
        f = cache / ("logs_%d_%d.json.gz" % (x, y))
        if f.exists():
            chunk = json.loads(gzip.decompress(f.read_bytes()))
        else:
            try:
                raw = rpc("eth_getLogs", [{"address": TOKEN, "topics": [TRANSFER], "fromBlock": hex(x), "toBlock": hex(y)}])
            except RuntimeError:
                if step > 50:
                    step //= 2
                    continue
                raise
            chunk = [[int(l["blockNumber"], 16), int(l["logIndex"], 16), addr_of(l["topics"][1]), addr_of(l["topics"][2]),
                      units(l["data"]), l["transactionHash"]] for l in raw]
            f.write_bytes(gzip.compress(json.dumps(chunk).encode()))
        out += chunk
        x = y + 1
        step = 1000
    return out


def hour_blocks(hours, first_block, cache: Path):
    """The first block at or after each hour, exactly: a guess at 12 seconds a slot from the block before, then the
    guess and the block before it read until they straddle the hour. Cached."""
    f = cache / "hour_blocks.json"
    known = json.loads(f.read_text()) if f.exists() else {}
    ts = {}

    def stamp(b):
        if b not in ts:
            ts[b] = int(rpc("eth_getBlockByNumber", [hex(b), False])["timestamp"], 16)
        return ts[b]
    prev = first_block
    for hh in hours:
        if hh in known:
            prev = known[hh]
            continue
        target = int(datetime.strptime(hh, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc).timestamp())
        b = max(prev, prev + (target - stamp(prev)) // 12)
        while stamp(b) < target:
            b += max(1, (target - stamp(b)) // 12)
        while b > prev and stamp(b - 1) >= target:
            b -= max(1, (stamp(b - 1) - target) // 12)
        while stamp(b) < target:
            b += 1
        known[hh] = prev = b
        f.write_text(json.dumps(known))
    return [known[hh] for hh in hours]


def kinds(addresses, cache: Path):
    """Each address as 'wallet' (no code), 'pool' (a contract whose token0() or token1() is EDGE) or 'contract'."""
    f = cache / "kinds.json"
    known = json.loads(f.read_text()) if f.exists() else {}
    need = sorted(a for a in set(addresses) if a not in known)
    for i in range(0, len(need), BATCH):
        part = need[i:i + BATCH]
        codes = rpc_batch([("eth_getCode", [a, "latest"]) for a in part])
        contracts = [a for a, c in zip(part, codes) if c and len(c) > 2]
        for a, c in zip(part, codes):
            known[a] = "wallet" if not c or len(c) <= 2 else "contract"
        if contracts:
            t0 = rpc_batch([("eth_call", [{"to": a, "data": "0x0dfe1681"}, "latest"]) for a in contracts])
            t1 = rpc_batch([("eth_call", [{"to": a, "data": "0xd21220a7"}, "latest"]) for a in contracts])
            for a, x, y in zip(contracts, t0, t1):
                if any(isinstance(v, str) and len(v) == 66 and v[-40:] == TOKEN[2:] for v in (x, y)):
                    known[a] = "pool"
        if i % (BATCH * 20) == 0:
            f.write_text(json.dumps(known))
    f.write_text(json.dumps(known))
    return known


def vesting(contracts, until: int, cache: Path):
    """The contracts that answer OpenZeppelin VestingWallet's start(), duration() and end(), with an end after `until`:
    tokens still locked then."""
    f = cache / "vesting.json"
    known = json.loads(f.read_text()) if f.exists() else {}
    need = sorted(a for a in set(contracts) if a not in known)
    for i in range(0, len(need), BATCH):
        part = need[i:i + BATCH]
        starts = rpc_batch([("eth_call", [{"to": a, "data": "0xbe9a6555"}, "latest"]) for a in part])
        durations = rpc_batch([("eth_call", [{"to": a, "data": "0x0fb5a6b4"}, "latest"]) for a in part])
        ends = rpc_batch([("eth_call", [{"to": a, "data": "0xefbe1c1c"}, "latest"]) for a in part])
        for a, x, y, z in zip(part, starts, durations, ends):
            ok = all(isinstance(v, str) and len(v) == 66 for v in (x, y, z))
            known[a] = int(z, 16) if ok and int(x, 16) > 0 and int(z, 16) == int(x, 16) + int(y, 16) else 0
    known = {a: (v if isinstance(v, int) else 0) for a, v in known.items()}
    f.write_text(json.dumps(known))
    return {a: v > until for a, v in known.items()}


# ------------------------------------------------------------------ CoinGecko

def coingecko_hourly(t0, t1):
    """CoinGecko's hourly readings in [t0, t1]: price and trailing 24-hour volume, each keyed by the hour it falls in."""
    d = json.loads(http("%s/coins/%s/market_chart/range?vs_currency=usd&from=%d&to=%d" % (COINGECKO, COINGECKO_ID, t0, t1)))
    prices, volumes = {}, {}
    for ms, p in d["prices"]:
        prices.setdefault(iso_hour(ms // 1000), p)       # the first reading inside the hour
    for ms, v in d["total_volumes"]:
        volumes.setdefault(iso_hour(ms // 1000), v)
    return prices, volumes


# ------------------------------------------------------------------ build

def build(cache: Path) -> dict:
    verify()
    # the distributor's first transfer out opens the distribution
    probe = transfers(FIRST_BLOCK, FIRST_BLOCK + 2999, cache)
    first = next(l for l in probe if l[2] == DISTRIBUTOR)
    t_open = stamp_of(first[0], cache)
    start = datetime.fromtimestamp(t_open, timezone.utc).replace(minute=0, second=0, microsecond=0)
    end = (start + timedelta(days=DAYS)).replace(hour=0)
    end_block = block_at(int(end.timestamp()), first[0]) - 1
    say("distribution opens at block %d (%s); window to %s, block %d" % (first[0], iso_hour(t_open), end.isoformat(), end_block))
    logs = [l for l in transfers(FIRST_BLOCK, end_block, cache) if l[0] >= first[0] - 10]
    logs.sort(key=lambda l: (l[0], l[1]))
    say("%d EDGE transfers in the window" % len(logs))

    # the distributor's inflow is the Genesis amount; transfers out (not to the Spot Contract) are claims
    funded = sum(l[4] for l in logs if l[3] == DISTRIBUTOR)
    claims = [l for l in logs if l[2] == DISTRIBUTOR and l[3] != SPOT]
    burns = [l for l in logs if l[3] == BURN]
    burners = sorted({l[2] for l in burns})

    n_hours = int((end - start).total_seconds() // 3600)
    hours = [(start + timedelta(hours=i)).strftime("%Y-%m-%dT%H:00Z") for i in range(n_hours)]
    edges = hour_blocks(hours, first[0] - 400, cache)        # edges[i]: the first block of hour i

    def hour_of(block):
        return hours[max(0, bisect.bisect_right(edges, block) - 1)]
    prices, volumes = coingecko_hourly(int(start.timestamp()), int(end.timestamp()) - 1)

    claimed_h, per = defaultdict(float), defaultdict(float)
    recipients = set()
    for l in claims:
        claimed_h[hour_of(l[0])] += l[4]
        per[l[3]] += l[4]
        recipients.add(l[3])
    price_at, last = {}, None
    for hh in hours:
        last = prices.get(hh, last)
        price_at[hh] = last

    burn_rows = []
    for l in burns:
        hh = hour_of(l[0])
        if price_at.get(hh) is None:
            raise SystemExit("a burn before the first CoinGecko price: %s" % hh)
        burn_rows.append({"ts": datetime.fromtimestamp(stamp_of(l[0], cache), timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                          "tokens": l[4], "usd": l[4] * price_at[hh], "tx": l[5], "day": hh[:10]})

    hourly = {"ts": hours, "price": [], "claimed_share": []}
    c = 0.0
    for hh in hours:
        c += claimed_h[hh]
        hourly["price"].append(round(prices[hh], 6) if hh in prices else None)
        hourly["claimed_share"].append(round(c / funded, 6))
    days = sorted({hh[:10] for hh in hours})
    daily = {"dates": days,
             "burned": [round(sum(r["tokens"] for r in burn_rows if r["day"] == d), 2) for d in days],
             "burned_usd": [round(sum(r["usd"] for r in burn_rows if r["day"] == d), 2) for d in days]}

    # where claimed tokens were at the end of the window: what never left, and what left by destination
    out_to = defaultdict(lambda: defaultdict(float))
    inflow_other = defaultdict(float)
    for l in logs:
        if l[2] in recipients:
            out_to[l[2]][l[3]] += l[4]
        if l[3] in recipients and l[2] != DISTRIBUTOR:
            inflow_other[l[3]] += l[4]
    dests = [d for r in out_to for d in out_to[r]]
    say("classifying %d destinations" % len(set(dests)))
    kind = kinds(dests, cache)
    locks = vesting([d for d in set(dests) if kind.get(d) == "contract"], int(end.timestamp()), cache)
    did = defaultdict(float)
    held_of = {}
    for r, claimed in per.items():
        sent = sum(out_to[r].values())
        # tokens from other sources leave first; what is left of the claim is held
        moved = min(claimed, max(0.0, sent - inflow_other[r]))
        held_of[r] = claimed - moved
        did["held"] += claimed - moved
        if moved > 0:
            for d, amt in out_to[r].items():
                # the edgeX Spot Contract is named on edgeX's tokenomics page: EDGE sent there is deposited to the exchange
                k = ("exchange" if d == SPOT else "vesting" if locks.get(d)
                     else "pool" if kind.get(d) == "pool" or d == POOL_MANAGER else "elsewhere")
                did[k] += moved * amt / sent
    claimed_total = sum(per.values())
    rows = [{"label": "Held by recipient", "key": "held"}, {"label": "In vesting contracts", "key": "vesting"},
            {"label": "Sent to an exchange", "key": "exchange"}, {"label": "Into DEX pools", "key": "pool"},
            {"label": "Moved elsewhere", "key": "elsewhere"}]
    for r in rows:
        r["tokens"] = round(did[r["key"]], 2)
        r["share"] = round(did[r["key"]] / claimed_total, 6)
    top = sorted(per.items(), key=lambda kv: -kv[1])[:TOP]

    # the market at the last hour: CoinGecko's price and trailing 24-hour volume, and the price 24 hours before
    end_hour = hours[-1]
    if end_hour not in prices or hours[-25] not in prices or end_hour not in volumes:
        raise SystemExit("CoinGecko has no reading in %s or 24 hours before it" % end_hour)
    price, prev = round(prices[end_hour], 6), round(prices[hours[-25]], 6)

    burned = sum(r["tokens"] for r in burn_rows)
    since = lambda d: sum(r["tokens"] for r in burn_rows if (end - datetime.strptime(r["ts"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)).total_seconds() <= d * 86400)
    as_of = end.strftime("%Y-%m-%dT%H:%M:%SZ")
    live = {
        "as_of": as_of,
        "rehearsal": "%s (%s)" % (NAME, SYMBOL),
        "token": {"name": NAME, "symbol": SYMBOL, "chain": "Ethereum", "contract": TOKEN, "distributor": DISTRIBUTOR,
                  "explorer": EXPLORER, "coingecko_id": COINGECKO_ID, "launch_at": start.strftime("%Y-%m-%dT%H:%M:%SZ"),
                  "supply": SUPPLY},
        "market": {"price": price, "change_24h": round(price / prev - 1, 6), "volume_24h": round(volumes[end_hour], 2),
                   "at": end_hour},
        "genesis": {"tokens": round(funded, 2), "claimed": round(claimed_total, 2),
                    "share": round(claimed_total / funded, 6), "recipients": len(per)},
        "burn": {"tokens": round(burned, 2), "usd": round(sum(r["usd"] for r in burn_rows), 2),
                 "share": round(burned / SUPPLY, 6), "last_24h": round(since(1), 2), "per_hour": round(since(1) / 24, 2),
                 "per_day": round(since(7) / 7, 2), "transfers": len(burn_rows), "from": burners,
                 "list": [{"ts": r["ts"], "tokens": round(r["tokens"], 2), "tx": r["tx"]}
                          for r in sorted(burn_rows, key=lambda r: r["ts"], reverse=True)]},
        "did": {"at": as_of, "rows": [{k: r[k] for k in ("label", "tokens", "share")} for r in rows]},
        "top": [{"address": a, "tokens": round(v, 2), "held": round(held_of[a], 2), "share": round(v / funded, 6)} for a, v in top],
        "hourly": hourly,
        "daily": daily,
    }
    errors = var.check_live(live)
    if errors:
        raise SystemExit("; ".join(errors))
    return live


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--cache", required=True, help="scratch folder for raw logs (outside the repository)")
    ap.add_argument("--out", default=str(HERE / "var-rehearsal.json"))
    args = ap.parse_args()
    cache = Path(args.cache)
    cache.mkdir(parents=True, exist_ok=True)
    live = build(cache)
    Path(args.out).write_text(json.dumps(live, separators=(",", ":")) + "\n", encoding="utf-8")
    g, b, m = live["genesis"], live["burn"], live["market"]
    say("wrote %s: %d hours, %d days; genesis %s, %.1f%% claimed by %d recipients; burned %s EDGE (%s in 24h, $%s); "
        "price %s (%+.2f%% 24h), volume 24h $%s" % (
            args.out, len(live["hourly"]["ts"]), len(live["daily"]["dates"]), "{:,.0f}".format(g["tokens"]), g["share"] * 100,
            g["recipients"], "{:,.0f}".format(b["tokens"]), "{:,.0f}".format(b["last_24h"]), "{:,.0f}".format(b["usd"]),
            m["price"], m["change_24h"] * 100, "{:,.0f}".format(m["volume_24h"])))


if __name__ == "__main__":
    main()
