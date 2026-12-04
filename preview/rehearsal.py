#!/usr/bin/python3
"""One-off: the $VAR page's launch state, rehearsed on a past launch (edgeX, EDGE, Ethereum, 31 Mar 2026).

    /usr/bin/python3 preview/rehearsal.py --cache <scratch folder> [--as-of 2026-03-31T18:30Z] [--out <file>]

writes preview/var-rehearsal.json (as of 14 Apr 2026 00:00 UTC, two weeks in) or the page as of any moment after the
first trade: every figure (claims, where claimed tokens are, the price, the tiles) is recomputed as of that time.

Not part of the pipeline; nothing live reads its output. The file has the shape of site/data/var_live.json once the
token trades (pipeline/reports/var.py: LIVE_KEYS, check_live) and carries "rehearsal": the page loads it only from a
preview build (preview/build_sites.py), which names it in a meta tag; the publish job packages site/, where it never is
(tests/test_rehearsal_not_shipped.py and the gate check it). No valuation is read or written: no market cap, no FDV,
no Polymarket figure (the owner, 3 Dec 2026).

Why edgeX: a perp DEX that airdropped to points holders, on an EVM chain, with its distribution contract named on its
own tokenomics page (https://pro.edgex.exchange/en-US/tokenomics), daily buy and burn from launch week, and CoinGecko
history.

The window: from the hour the distributor first paid out (31 Mar 2026 01:00 UTC, claiming opened) to the as-of time
(by default 00:00 UTC fourteen days later, 14 Apr 2026). An hourly value is the state at the end of its hour, or at the
as-of time in the hour that holds it. A daily value is the UTC day's sum.

Price and volume: Bybit's spot EDGE/USDT market, from Bybit's public market-data API (v5 kline), the exchange with the
most spot volume in EDGE on its first day (146.8M USDT on 31 Mar 2026; Bitget 4.5M; Binance listed no spot market,
only a perpetual). Five-minute candles for the first seven days of trading, hourly candles throughout; volume is each
candle's turnover in USDT. A candle counts once it has closed by the as-of time. Bybit's first trade was at 12:30 UTC on
31 Mar 2026, eleven and a half hours after claiming opened. The tile's 24-hour volume across venues is CoinGecko's.
Holders: every EDGE transfer from the token's deployment, balances replayed in block order; a holder is an address other
than the zero and burn addresses holding more than a millionth of a token.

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
BYBIT = "https://api.bybit.com/v5/market/kline?category=spot&symbol=EDGEUSDT"
EXCHANGE = "Bybit"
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
DAYS = 14                         # by default the rehearsal shows the first two weeks, to 00:00 UTC
BANDS = [0, 100, 1_000, 10_000, 100_000, 1_000_000]      # allocation size bands, tokens received
EXITED = 0.001                    # a recipient whose claim is still held below 0.1% of it has exited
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

_BLOCK_AT = {}


def block_at(ts, lo=FIRST_BLOCK):
    if (ts, lo) in _BLOCK_AT:
        return _BLOCK_AT[(ts, lo)]
    hi = int(rpc("eth_blockNumber", []), 16)
    lo0 = lo
    while lo < hi:
        mid = (lo + hi) // 2
        if int(rpc("eth_getBlockByNumber", [hex(mid), False])["timestamp"], 16) < ts:
            lo = mid + 1
        else:
            hi = mid
    _BLOCK_AT[(ts, lo0)] = lo
    return lo


_CHUNKS = {}                        # decoded log chunks, kept for the run (the replay reads them many times)


def transfers(a, b, cache: Path):
    """Every EDGE Transfer log in blocks a..b, cached per chunk: [block, logIndex, from, to, tokens, tx]."""
    out = []
    step = 1000
    x = a
    while x <= b:
        y = min(b, x + step - 1)
        f = cache / ("logs_%d_%d.json.gz" % (x, y))
        if str(f) in _CHUNKS:
            chunk = _CHUNKS[str(f)]
        elif f.exists():
            chunk = _CHUNKS[str(f)] = json.loads(gzip.decompress(f.read_bytes()))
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


# ------------------------------------------------------------------ market data

def coingecko_hourly(t0, t1):
    """CoinGecko's hourly readings in [t0, t1]: trailing 24-hour volume across venues, keyed by the hour it falls in."""
    d = json.loads(http("%s/coins/%s/market_chart/range?vs_currency=usd&from=%d&to=%d" % (COINGECKO, COINGECKO_ID, t0, t1)))
    volumes = {}
    for ms, v in d["total_volumes"]:
        volumes.setdefault(iso_hour(ms // 1000), v)
    return volumes


def bybit(interval, t0, t1, cache: Path):
    """Bybit spot EDGE/USDT candles starting in [t0, t1) (seconds): [[start, open, high, low, close, turnover]], cached."""
    f = cache / ("bybit_%s_%d_%d.json" % (interval, t0, t1))
    if f.exists():
        return json.loads(f.read_text())
    step = {"1": 60, "5": 300, "60": 3600, "D": 86400}[interval]
    out, a = {}, t0
    while a < t1:
        b = min(t1, a + 1000 * step)
        d = json.loads(http("%s&interval=%s&start=%d&end=%d&limit=1000" % (BYBIT, interval, a * 1000, b * 1000 - 1)))
        for r in d["result"]["list"]:
            t = int(r[0]) // 1000
            if t0 <= t < t1:
                out[t] = [t, float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[6])]
        a = b
    rows = [out[t] for t in sorted(out)]
    f.write_text(json.dumps(rows))
    return rows


def vesting_owners(contracts, cache: Path):
    """owner() of each vesting contract (OpenZeppelin's VestingWallet: the beneficiary), cached."""
    f = cache / "vesting_owner.json"
    known = json.loads(f.read_text()) if f.exists() else {}
    need = sorted(a for a in set(contracts) if a not in known)
    for i in range(0, len(need), BATCH):
        part = need[i:i + BATCH]
        for a, o in zip(part, rpc_batch([("eth_call", [{"to": a, "data": "0x8da5cb5b"}, "latest"]) for a in part])):
            known[a] = "0x" + o[-40:] if isinstance(o, str) and len(o) == 66 else None
    f.write_text(json.dumps(known))
    return known


def utc(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%MZ")


# ------------------------------------------------------------------ build

CATS = ["held", "locked", "exchange", "pool", "elsewhere"]
CAT_LABEL = {"held": "Held by recipient", "locked": "Locked in vesting", "exchange": "Sent to an exchange",
             "pool": "Into DEX pools", "elsewhere": "Moved elsewhere"}


def build(cache: Path, as_of: datetime | None = None) -> dict:
    verify()
    # the distributor's first transfer out opens the distribution
    probe = transfers(FIRST_BLOCK, FIRST_BLOCK + 2999, cache)
    first = next(l for l in probe if l[2] == DISTRIBUTOR)
    t_open = stamp_of(first[0], cache)
    start = datetime.fromtimestamp(t_open, timezone.utc).replace(minute=0, second=0, microsecond=0)
    end = as_of or (start + timedelta(days=DAYS)).replace(hour=0)
    if end <= start + timedelta(hours=1):
        raise SystemExit("the as-of time must be at least an hour after claiming opened (%s)" % start.isoformat())
    end_block = block_at(int(end.timestamp()), first[0]) - 1
    say("distribution opens at block %d (%s); as of %s, block %d" % (first[0], iso_hour(t_open), end.isoformat(), end_block))
    logs = [l for l in transfers(FIRST_BLOCK, end_block, cache) if l[0] >= first[0] - 10]
    logs.sort(key=lambda l: (l[0], l[1]))
    say("%d EDGE transfers in the window" % len(logs))

    funded = sum(l[4] for l in logs if l[3] == DISTRIBUTOR)
    claims = [l for l in logs if l[2] == DISTRIBUTOR and l[3] != SPOT]
    burns = [l for l in logs if l[3] == BURN]
    burners = sorted({l[2] for l in burns})
    n_hours = int((end - start).total_seconds() // 3600) + (1 if (end - start).total_seconds() % 3600 else 0)
    hours = [(start + timedelta(hours=i)).strftime("%Y-%m-%dT%H:00Z") for i in range(n_hours)]
    edges = hour_blocks(hours, first[0] - 400, cache)

    def hour_of(block):
        return hours[max(0, bisect.bisect_right(edges, block) - 1)]

    # ---- the market: Bybit's candles, closed by the as-of time
    t_end = int(end.timestamp())
    h1_all = bybit("60", int(start.timestamp()), t_end, cache)
    if not h1_all:
        raise SystemExit("Bybit has no EDGE/USDT trade before %s" % end.isoformat())
    m5_all = bybit("5", h1_all[0][0], min(t_end, h1_all[0][0] + 7 * 86400) // 300 * 300, cache)
    m5 = [c for c in m5_all if c[0] + 300 <= t_end]
    # one-minute candles while trading is less than a day old: the price card's finest bars on day one
    young_m1 = t_end - h1_all[0][0] <= 86400 + 3600
    m1 = [c for c in bybit("1", h1_all[0][0], t_end // 60 * 60, cache) if c[0] + 60 <= t_end] if young_m1 else []
    h1 = [c for c in h1_all if c[0] + 3600 <= t_end]
    first_trade = m5[0][0]
    launch_price = m5[0][4]                       # the close of the first five minutes of trading
    last = m5[-1] if m5 and (not h1 or m5[-1][0] + 300 >= h1[-1][0] + 3600) else h1[-1]
    price = last[4]
    at_price = last[0] + (300 if last in m5 else 3600)
    young = t_end - first_trade < 86400
    if young:
        change = price / launch_price - 1
    else:
        back = at_price - 86400
        ref = next((c for c in reversed(m5 + h1) if c[0] + (300 if c in m5 else 3600) <= back), None)
        change = price / ref[4] - 1
    after = [c for c in m5[1:]] + [c for c in h1 if c[0] >= first_trade + 7 * 86400]
    # none yet in the first five minutes of trading: the opening print is left out, so there is no high or low to give
    high, low = (max(c[2] for c in after), min(c[3] for c in after)) if after else (None, None)
    volumes = coingecko_hourly(int(start.timestamp()), t_end)
    vol_hour = max((hh for hh in volumes if hh < end.strftime("%Y-%m-%dT%H:%MZ")), default=None)
    if vol_hour is None:
        raise SystemExit("CoinGecko has no volume reading before %s" % end.isoformat())

    # the venue's own rolling 24 hours, as its ticker reports it live: the turnover of the minutes closed in the 24 hours
    minutes_24h = bybit("1", t_end // 60 * 60 - 86400, t_end // 60 * 60, cache)
    venue_24h = sum(c[5] for c in minutes_24h if c[0] + 60 <= t_end)
    price_at = {}
    for c in h1:
        price_at[utc(c[0])[:13] + ":00Z"] = c[4]

    def price_in(hh):
        k = [x for x in sorted(price_at) if x <= hh]
        return price_at[k[-1]] if k else None

    # ---- recipients over time: claimed, where it went, still held (theirs: in their wallet or locked for them)
    recipients = {l[3] for l in claims}
    dests = {l[3] for l in logs if l[2] in recipients}
    kind = kinds(dests, cache)
    locks = vesting([d for d in dests if kind.get(d) == "contract"], t_end, cache)
    owners = vesting_owners([d for d, v in locks.items() if v], cache)

    def cat_of(r, d):
        if d == SPOT:
            return "exchange"
        if locks.get(d):
            return "locked" if owners.get(d) == r else "elsewhere"
        if kind.get(d) == "pool" or d == POOL_MANAGER:
            return "pool"
        return "elsewhere"

    st = {r: {"claimed": 0.0, "in": 0.0, "sent": 0.0, "to": defaultdict(float)} for r in recipients}

    def kept(r):
        """What of r's claim is still theirs: (held in the wallet, locked for them), tokens from elsewhere leaving first."""
        x = st[r]
        if x["claimed"] <= 0:
            return 0.0, 0.0
        moved = min(x["claimed"], max(0.0, x["sent"] - x["in"]))
        locked = moved * x["to"]["locked"] / x["sent"] if x["sent"] > 0 else 0.0
        return x["claimed"] - moved, locked

    total_kept = 0.0
    claimed_h, kept_h = {}, {}
    moves = defaultdict(list)          # per recipient: its claim and what it sent, (block, tokens, kind, to, tx)
    flows = defaultdict(lambda: [0.0] * 6)   # every address: claimed, in, sent, sent to locked, to an exchange, to a pool
    c_total = 0.0
    burned_h = defaultdict(float)
    burn_rows = []
    li = 0
    for hh_i, hh in enumerate(hours):
        nxt = edges[hh_i + 1] if hh_i + 1 < len(edges) else end_block + 1
        while li < len(logs) and logs[li][0] < nxt:
            b, _, frm, to, amt, tx = logs[li]
            li += 1
            touched = {x for x in (frm, to) if x in recipients}
            before = {r: sum(kept(r)) for r in touched}
            flow(flows, frm, to, amt, lambda: cat_of(frm, to))
            if frm == DISTRIBUTOR and to in recipients and to != SPOT:
                st[to]["claimed"] += amt
                c_total += amt
                moves[to].append((b, amt, "claim", frm, tx))
            else:
                if frm in recipients:
                    st[frm]["sent"] += amt
                    st[frm]["to"][cat_of(frm, to)] += amt
                    moves[frm].append((b, amt, dest_kind(frm, to, kind, locks, owners), to, tx))
                if to in recipients and frm != DISTRIBUTOR:
                    st[to]["in"] += amt
            for r in touched:
                total_kept += sum(kept(r)) - before[r]
            if to == BURN:
                burned_h[hh] += amt
                p = price_in(hh) or launch_price
                burn_rows.append({"ts": datetime.fromtimestamp(stamp_of(b, cache), timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                                  "tokens": amt, "usd": amt * p, "tx": tx, "day": hh[:10]})
        claimed_h[hh], kept_h[hh] = c_total, total_kept

    # ---- what each recipient's claim is now, by where it is
    per = {}
    for r in recipients:
        x = st[r]
        held, locked = kept(r)
        moved = x["claimed"] - held
        row = {"held": held, "locked": locked}
        rest = moved - locked
        out_sent = x["sent"] - x["to"]["locked"]
        for k in ("exchange", "pool", "elsewhere"):
            row[k] = rest * x["to"][k] / out_sent if out_sent > 0 else 0.0
        per[r] = (x["claimed"], row)
    total = {k: sum(v[1][k] for v in per.values()) for k in CATS}
    claimed_total = sum(v[0] for v in per.values())
    kept_total = total["held"] + total["locked"]

    # ---- allocation size bands and the median
    sizes = sorted(v[0] for v in per.values())
    median = (sizes[len(sizes) // 2] if len(sizes) % 2 else (sizes[len(sizes) // 2 - 1] + sizes[len(sizes) // 2]) / 2) if sizes else None
    bands = []
    for i, lo in enumerate(BANDS):
        hi = BANDS[i + 1] if i + 1 < len(BANDS) else None
        inside = [s for s in sizes if s >= lo and (hi is None or s < hi)]
        label = ("Under %s" % fmt_tokens(hi)) if lo == 0 else ("%s and over" % fmt_tokens(lo)) if hi is None else "%s to %s" % (fmt_tokens(lo), fmt_tokens(hi))
        bands.append({"label": label, "recipients": len(inside), "tokens": round(sum(inside), 2),
                      "share": round(sum(inside) / funded, 6) if funded else 0})

    top = sorted(per.items(), key=lambda kv: -kv[1][0])[:TOP]
    top_rows = []
    for a, (got, row) in top:
        still = row["held"] + row["locked"]
        top_rows.append({"address": a, "tokens": round(got, 2), "held": round(still, 2), "share": round(got / funded, 6),
                         "exited": still < EXITED * got,
                         "where": {k: round(row[k] / got, 4) if got else 0 for k in CATS}})

    # ---- the burn
    days = sorted({hh[:10] for hh in hours})
    daily = {"dates": days,
             "burned": [round(sum(r["tokens"] for r in burn_rows if r["day"] == d), 2) for d in days],
             "burned_usd": [round(sum(r["usd"] for r in burn_rows if r["day"] == d), 2) for d in days]}
    burned = sum(r["tokens"] for r in burn_rows)
    since = lambda d: sum(r["tokens"] for r in burn_rows if (end - datetime.strptime(r["ts"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)).total_seconds() <= d * 86400)

    t_hold = time.time()
    hold = holders(cache, first, hours, edges, end_block, end, t_end, kind, locks)
    say("holders: %d now, replayed from block %d in %.1f s" % (hold["summary"]["count"], hold["from_block"], time.time() - t_hold))
    as_of_s = end.strftime("%Y-%m-%dT%H:%M:%SZ")
    # the latest claims, newest first, with their blocks' own times (the page's Latest claims list, which live events extend)
    latest = sorted(claims, key=lambda l: (l[0], l[1]))[-5:][::-1]
    exact = block_stamps([l[0] for l in latest], cache)
    claims_latest = [{"ts": datetime.fromtimestamp(exact[l[0]], timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "tokens": round(l[4], 2),
                      "wallet": l[3], "tx": l[5]} for l in latest]
    candles = lambda cs, step: {"step": step, "ts": [utc(c[0]) for c in cs], "o": [c[1] for c in cs], "h": [c[2] for c in cs],
                                "l": [c[3] for c in cs], "c": [c[4] for c in cs], "v": [round(c[5], 2) for c in cs]}
    live = {
        "as_of": as_of_s,
        "rehearsal": "%s (%s)" % (NAME, SYMBOL),
        "token": {"name": NAME, "symbol": SYMBOL, "chain": "Ethereum", "contract": TOKEN, "distributor": DISTRIBUTOR,
                  "explorer": EXPLORER, "coingecko_id": COINGECKO_ID, "launch_at": start.strftime("%Y-%m-%dT%H:%M:%SZ"),
                  "supply": SUPPLY},
        "market": {"price": price, "change_24h": None if young else round(change, 6), "since_launch": round(price / launch_price - 1, 6),
                   "launch_price": launch_price, "first_trade": utc(first_trade), "high": high, "low": low,
                   "volume_24h": round(venue_24h, 2), "volume_label": "%s spot" % EXCHANGE, "at": utc(at_price), "exchange": EXCHANGE},
        "candles": dict(({"m1": candles(m1, 1)} if m1 else {}), m5=candles(m5, 5), h1=candles(h1, 60)),
        "events": [{"ts": start.strftime("%Y-%m-%dT%H:%MZ"), "label": "Claiming opened", "on": "claimed"},
                   {"ts": utc(first_trade), "label": "First trade", "on": "price"}]
                  + ([{"ts": min(r["ts"] for r in burn_rows)[:16] + "Z", "label": "First burn", "on": "price"}] if burn_rows else []),
        "claims_latest": claims_latest,
        "chain": {"block": end_block, "decimals": DECIMALS, "burn": BURN, "exclude": [SPOT]},
        "genesis": {"tokens": round(funded, 2), "claimed": round(claimed_total, 2), "share": round(claimed_total / funded, 6),
                    "recipients": len(per), "held": round(kept_total, 2), "held_share": round(kept_total / claimed_total, 6) if claimed_total else None,
                    "median": round(median, 2) if median is not None else None},
        "burn": {"tokens": round(burned, 2), "usd": round(sum(r["usd"] for r in burn_rows), 2),
                 "share": round(burned / SUPPLY, 6), "last_24h": round(since(1), 2), "per_hour": round(since(1) / 24, 2),
                 "spent_24h": None, "treasury": burners[0] if burners else None,
                 "per_day": round(since(7) / 7, 2), "transfers": len(burn_rows), "from": burners,
                 "list": [{"ts": r["ts"], "tokens": round(r["tokens"], 2), "tx": r["tx"]}
                          for r in sorted(burn_rows, key=lambda r: r["ts"], reverse=True)]},
        "did": {"at": as_of_s, "rows": [{"key": k, "label": CAT_LABEL[k], "tokens": round(total[k], 2),
                                         "share": round(total[k] / claimed_total, 6) if claimed_total else 0} for k in CATS]},
        "bands": {"rows": bands, "median": round(median, 2) if median is not None else None, "edges": BANDS},
        "top": top_rows,
        "hourly": {"ts": hours, "claimed_share": [round(claimed_h[hh] / funded, 6) for hh in hours],
                   "held_share": [round(kept_h[hh] / funded, 6) for hh in hours], "holders": hold["hourly"]},
        "daily": daily,
        "holders": hold["summary"],
    }
    errors = var.check_live(live)
    if errors:
        raise SystemExit("; ".join(errors))
    when = lambda b: block_time(b, edges, start, end_block, end)
    return live, {"per": per, "moves": moves, "when": when, "funded": funded, "as_of": as_of_s, "balances": hold["balances"],
                  "flows": flows, "block": end_block, "kind": kind, "locks": locks, "owners": owners}


HOLDER_MIN = 1e-6                  # a balance above a millionth of a token makes a holder
HOLDER_BANDS = [0, 1, 100, 1_000, 10_000, 100_000, 1_000_000]


def deploy_block(cache: Path):
    """The block the token contract was created in (the first block with its code), cached."""
    f = cache / "deploy_block.json"
    if f.exists():
        return json.loads(f.read_text())
    lo, hi = 1, FIRST_BLOCK
    while lo < hi:
        mid = (lo + hi) // 2
        if len(rpc("eth_getCode", [TOKEN, hex(mid)])) > 2:
            hi = mid
        else:
            lo = mid + 1
    f.write_text(json.dumps(lo))
    return lo


def prelaunch(cache: Path):
    """Every transfer from the token's deployment to the window's first block: the balances the launch began with."""
    f = cache / "prelaunch_logs.json.gz"
    if f.exists():
        return json.loads(gzip.decompress(f.read_bytes()))
    a, out, step = deploy_block(cache), [], 20000
    while a < FIRST_BLOCK:
        b = min(FIRST_BLOCK - 1, a + step - 1)
        try:
            raw = rpc("eth_getLogs", [{"address": TOKEN, "topics": [TRANSFER], "fromBlock": hex(a), "toBlock": hex(b)}])
        except RuntimeError:
            if step > 500:
                step //= 4
                continue
            raise
        out += [[int(l["blockNumber"], 16), int(l["logIndex"], 16), addr_of(l["topics"][1]), addr_of(l["topics"][2]), units(l["data"]), l["transactionHash"]] for l in raw]
        a = b + 1
    f.write_bytes(gzip.compress(json.dumps(out).encode()))
    return out


def holders(cache: Path, first, hours, edges, end_block, end, t_end, kind, locks):
    """Holders from the chain: balances replayed from the token's deployment in block order, the count at the end of each
    hour of the window, the count 24 hours before the end, bands of balance, and the largest holders with their change over
    seven days. Contracts say what they are only where the chain shows it (a pool answers token0/token1, a vesting
    contract OpenZeppelin's schedule) or edgeX's tokenomics page names it (the airdrop and spot contracts)."""
    pre = prelaunch(cache)
    logs = sorted(pre + transfers(FIRST_BLOCK, end_block, cache), key=lambda l: (l[0], l[1]))
    week = block_at(int((t_end - 7 * 86400) // 3600 * 3600), deploy_block(cache)) if t_end - 7 * 86400 > 0 else 0
    bal, n = defaultdict(float), 0
    skip = {"0x0000000000000000000000000000000000000000", BURN}
    counts, seven, li = [], None, 0

    def move(a, d):
        nonlocal n
        if a in skip:
            return
        was = bal[a] > HOLDER_MIN
        bal[a] += d
        now = bal[a] > HOLDER_MIN
        n += (now and not was) - (was and not now)
    for hh_i in range(len(hours)):
        nxt = edges[hh_i + 1] if hh_i + 1 < len(edges) else end_block + 1
        while li < len(logs) and logs[li][0] < nxt:
            if seven is None and logs[li][0] >= week:
                seven = dict(bal)
            b, _, frm, to, amt, _ = logs[li]
            move(frm, -amt)
            move(to, amt)
            li += 1
        counts.append(n)
    if seven is None:
        seven = dict(bal)
    live = {a: v for a, v in bal.items() if v > HOLDER_MIN}
    hours_back = 24
    change = counts[-1] - counts[-1 - hours_back] if len(counts) > hours_back else None
    bands = []
    for i, lo in enumerate(HOLDER_BANDS):
        hi = HOLDER_BANDS[i + 1] if i + 1 < len(HOLDER_BANDS) else None
        inside = [v for v in live.values() if (v > lo if lo else v > HOLDER_MIN) and (hi is None or v <= hi)]
        label = ("Up to %s" % fmt_tokens(hi)) if lo == 0 else ("Over %s" % fmt_tokens(lo)) if hi is None else "%s to %s" % (fmt_tokens(lo), fmt_tokens(hi))
        bands.append({"label": label, "holders": len(inside), "tokens": round(sum(inside), 2), "share": round(sum(inside) / SUPPLY, 6)})
    top = sorted(live.items(), key=lambda kv: -kv[1])[:TOP]
    kinds_top = kinds([a for a, _ in top], cache)
    locks_top = vesting([a for a, _ in top if kinds_top.get(a) == "contract"], t_end, cache)
    named = {DISTRIBUTOR: "Airdrop Contract", SPOT: "edgeX Spot Contract"}

    def what(a):
        if a in named:
            return named[a]
        k = kinds_top.get(a)
        if k == "pool" or a == POOL_MANAGER:
            return "DEX pool"
        if locks_top.get(a):
            return "Vesting contract"
        return "Contract" if k == "contract" else None
    summary = {"count": counts[-1], "change_24h": change, "since_launch": counts[-1] - counts[0], "at_launch": counts[0],
               "bands": bands,
               "top": [{"address": a, "balance": round(v, 2), "share": round(v / SUPPLY, 6), "change_7d": round(v - seven.get(a, 0.0), 2),
                        "what": what(a)} for a, v in top]}
    return {"summary": summary, "hourly": counts, "balances": live, "from_block": logs[0][0] if logs else 0}


CLS = {"elsewhere": 0, "exchange": 1, "locked": 2, "pool": 3}


def flow(flows, frm, to, amt, cls):
    """One transfer's flows, as the reader counts them for a recipient and the browser for every address: a claim from the
    distributor, else what the sender sent (by where it went) and what the receiver got from elsewhere."""
    if frm == DISTRIBUTOR and to != SPOT:
        flows[to][0] += amt
        return
    f = flows[frm]
    f[2] += amt
    c = cls()
    if c == "locked":
        f[3] += amt
    elif c == "exchange":
        f[4] += amt
    elif c == "pool":
        f[5] += amt
    if frm != DISTRIBUTOR:
        flows[to][1] += amt


PREFIX = 12                        # hex characters of an address that key the recipients file


def write_recipients(extra, path: Path):
    """What the browser needs to apply transfers exactly as the reader does, beside the base: every address with flows
    by then, keyed by its first PREFIX hex characters (48 bits; a false match among a few hundred thousand addresses is
    about one in ten thousand million), with its flows [claimed, in, sent, to locked, to an exchange, to a pool] (zeros
    at the end left out), and the lists that classify a destination: the exchange's deposit contract, the DEX pools and
    the vesting contracts with their owners."""
    rows = {}
    for a, f in extra["flows"].items():
        if not any(abs(v) > 1e-9 for v in f) or a in ("0x0000000000000000000000000000000000000000",):
            continue
        k = a[2:2 + PREFIX]
        if k in rows:
            raise SystemExit("two addresses share the prefix %s: lengthen PREFIX" % k)
        v = [round(x, 4) for x in f]
        while v and v[-1] == 0:
            v.pop()
        rows[k] = v
    kind, locks, owners = extra["kind"], extra["locks"], extra["owners"]
    doc = {"as_of": extra["as_of"], "block": extra["block"], "prefix": PREFIX, "distributor": DISTRIBUTOR, "exclude": [SPOT],
           "burn": BURN, "exchange": [SPOT], "pools": sorted([a for a, k in kind.items() if k == "pool"] + [POOL_MANAGER]),
           "vesting": {a: owners.get(a) for a, v in locks.items() if v},
           "fields": ["claimed", "in", "sent", "locked", "exchange", "pool"], "rows": rows}
    path.write_text(json.dumps(doc, separators=(",", ":")), encoding="utf-8")
    say("recipients file: %d addresses, %.1f MB" % (len(rows), path.stat().st_size / 1e6))


def dest_kind(r, d, kind, locks, owners):
    """Where a recipient's tokens went: an exchange's documented deposit contract, a vesting contract it owns, a DEX pool,
    a wallet (no code) or another contract."""
    if d == SPOT:
        return "exchange"
    if locks.get(d):
        return "locked" if owners.get(d) == r else "contract"
    if kind.get(d) == "pool" or d == POOL_MANAGER:
        return "pool"
    return "wallet" if kind.get(d) == "wallet" else "contract"


def block_time(b, edges, start, end_block, end):
    """A block's time, from the first blocks of the hours either side (exact at each hour, to the slot between them)."""
    i = max(0, bisect.bisect_right(edges, b) - 1)
    a, z = edges[i], edges[i + 1] if i + 1 < len(edges) else end_block + 1
    t0 = start.timestamp() + 3600 * i
    t1 = min(t0 + 3600, end.timestamp())
    return int(t0 + (b - a) / max(1, z - a) * (t1 - t0))


WALLET_TRANSFERS = 50              # a wallet's movements kept in its lookup row, newest first
KIND_CODE = {"claim": 0, "exchange": 1, "pool": 2, "wallet": 3, "contract": 4, "locked": 5}


def write_wallets(extra, live, folder: Path):
    """Every recipient, in files by the first two hex characters of its address (folder/<xx>.json): address -> [rank,
    received, held (in its address or a vesting contract it owns), where its claim is in thousandths (held, locked,
    exchange, pool, elsewhere), its movements in all, its latest WALLET_TRANSFERS movements [unix time, tokens, kind code,
    to], its balance now]; and every other holder as [null, 0, 0, null, 0, [], its balance]. Chain data only; no label on
    any wallet."""
    per, moves, when = extra["per"], extra["moves"], extra["when"]
    ranked = sorted(per.items(), key=lambda kv: (-kv[1][0], kv[0]))
    files = defaultdict(dict)
    for rank, (a, (got, row)) in enumerate(ranked, 1):
        mv = sorted(moves.get(a, []), key=lambda m: m[0], reverse=True)
        split = [round(1000 * row[k] / got) if got else 0 for k in CATS]
        files[a[2:4]][a[2:]] = [rank, round(got, 2), round(row["held"] + row["locked"], 2), split, len(mv),
                                [[when(m[0]), round(m[1], 2), KIND_CODE[m[2]], m[3][2:]] for m in mv[:WALLET_TRANSFERS]],
                                round(extra["balances"].get(a, 0.0), 2)]
    # an address with no allocation that holds the token: its balance only
    for a, v in extra["balances"].items():
        if a not in per:
            files[a[2:4]][a[2:]] = [None, 0, 0, None, 0, [], round(v, 2)]
    folder.mkdir(parents=True, exist_ok=True)
    for old in folder.glob("*.json"):
        old.unlink()
    head = {"as_of": extra["as_of"], "symbol": SYMBOL, "recipients": len(per), "explorer": EXPLORER,
            "cats": CATS, "kinds": list(KIND_CODE), "transfers_kept": WALLET_TRANSFERS}
    for prefix, rows in files.items():
        (folder / ("%s.json" % prefix)).write_text(json.dumps(dict(head, rows=rows), separators=(",", ":")), encoding="utf-8")
    sizes = [f.stat().st_size for f in folder.glob("*.json")]
    say("wallets: %d files, %.1f MB in all, largest %.0f KB" % (len(sizes), sum(sizes) / 1e6, max(sizes) / 1e3))


def block_stamps(blocks, cache: Path):
    """Exact block times, 100 to a batch, cached with stamp_of's."""
    f = cache / "block_times.json"
    known = json.loads(f.read_text()) if f.exists() else {}
    need = sorted({b for b in blocks if str(b) not in known})
    for i in range(0, len(need), BATCH):
        part = need[i:i + BATCH]
        for b, blk in zip(part, rpc_batch([("eth_getBlockByNumber", [hex(b), False]) for b in part])):
            known[str(b)] = int(blk["timestamp"], 16)
    f.write_text(json.dumps(known))
    return {b: known[str(b)] for b in blocks}


def replay(cache: Path, start: datetime, until: datetime, every: int = 600) -> dict:
    """The launch as it arrived from `start` to `until`, a market minute at a time: the venue's one-minute candle and its
    rolling 24-hour turnover, and every transfer of the token in the minute, with its block's own time, its addresses (by
    index into `addrs`), its tokens, where it went from the sender's side (CLS, classified as the reader classifies a
    recipient's destination) and, for a claim or a burn, its transaction. Tier two rides along: the holders block as it
    stood every `every` market seconds. The preview plays it at sixty times speed through site/js/varlive.js."""
    probe = transfers(FIRST_BLOCK, FIRST_BLOCK + 2999, cache)
    first = next(l for l in probe if l[2] == DISTRIBUTOR)
    open_h = datetime.fromtimestamp(stamp_of(first[0], cache), timezone.utc).replace(minute=0, second=0, microsecond=0)
    t0, t1 = int(start.timestamp()), int(until.timestamp())
    b0, b1 = block_at(t0, first[0]), block_at(t1, first[0]) - 1
    logs = sorted((l for l in transfers(FIRST_BLOCK, b1, cache) if l[0] >= first[0] - 10), key=lambda l: (l[0], l[1]))
    recipients = {l[3] for l in logs if l[2] == DISTRIBUTOR and l[3] != SPOT}
    dests = {l[3] for l in logs if l[2] in recipients}
    kind = kinds(dests, cache)
    locks = vesting([d for d in dests if kind.get(d) == "contract"], t1, cache)
    owners = vesting_owners([d for d, v in locks.items() if v], cache)

    def cat_of(r, d):
        if d == SPOT:
            return "exchange"
        if locks.get(d):
            return "locked" if owners.get(d) == r else "elsewhere"
        if kind.get(d) == "pool" or d == POOL_MANAGER:
            return "pool"
        return "elsewhere"
    window = [l for l in logs if b0 <= l[0] <= b1]
    stamp = block_stamps(sorted({l[0] for l in window}), cache)
    addrs, at = [], {}

    def idx(a):
        if a not in at:
            at[a] = len(addrs)
            addrs.append(a)
        return at[a]
    bars = {c[0]: c for c in bybit("1", t0 - 86400, t1, cache)}
    per_min = defaultdict(list)
    for l in window:
        t = stamp[l[0]]
        claim_or_burn = (l[2] == DISTRIBUTOR and l[3] != SPOT) or l[3] == BURN
        # its block and log index too, so a relay fed from the recording (preview/relay_stub.mjs) gives the chain's own places
        per_min[t // 60 * 60].append([t % 60, idx(l[2]), idx(l[3]), round(l[4], 4), CLS[cat_of(l[2], l[3])], l[5] if claim_or_burn else None, l[0], l[1]])
    minutes, roll = [], sum(c[5] for t, c in bars.items() if t0 - 86400 <= t < t0)
    for t in range(t0, t1, 60):
        c = bars.get(t)
        roll += (c[5] if c else 0) - (bars[t - 86400][5] if t - 86400 in bars else 0)
        minutes.append([utc(t), c[1] if c else None, c[2] if c else None, c[3] if c else None, c[4] if c else None,
                        round(c[5], 2) if c else 0, round(roll, 2), per_min.get(t, [])])
    # tier two: the holders block every `every` seconds, from the token's deployment
    n_hours = int((until - open_h).total_seconds() // 3600) + 1
    hours = [(open_h + timedelta(hours=i)).strftime("%Y-%m-%dT%H:00Z") for i in range(n_hours)]
    edges = hour_blocks(hours, first[0] - 400, cache)
    snaps = list(range(t0 + every, t1 + 1, every))
    tier2 = holders_snapshots(cache, first, hours, edges, b1, until, snaps)
    say("replay: %d minutes from %s, %d transfers (%d claims, %d burns), %d addresses, %d holder snapshots" % (
        len(minutes), utc(t0), len(window), sum(1 for l in window if l[2] == DISTRIBUTOR and l[3] != SPOT),
        sum(1 for l in window if l[3] == BURN), len(addrs), len(tier2)))
    return {"replay": "%s (%s)" % (NAME, SYMBOL), "start": utc(t0), "until": utc(t1), "speed": 60, "venue": EXCHANGE,
            "fields": ["minute", "open", "high", "low", "close", "volume", "volume_24h", "transfers"],
            "transfer": ["second", "from", "to", "tokens", "cls", "tx", "block", "index"], "cls": list(CLS), "addrs": addrs,
            "token": TOKEN, "distributor": DISTRIBUTOR, "burn": BURN, "decimals": DECIMALS,
            "minutes": minutes, "tier2": tier2}


def launch_dry_run(cache: Path, doc: dict, start: datetime, token_after: int = 5, base_after: int = 10, speed: int = 20) -> dict:
    """A replay as a dry run of the launch (spec 33, `?start=launch`): the launch file as the page would re-read it, and
    the first base's arrival, by market time. At the start the file holds the time and the venue only (the first trade's
    minute, Bybit, EDGEUSDT); `token_after` market minutes after the first trade it gains the chain, the token, the
    Genesis Distribution contract, the burn address and where the token's history starts (the block of the distributor's
    funding, and its time); `base_after` minutes after that the first base arrives (preview/<start>/var-base.json, written
    by this reader as of that minute). EDGE's claim contract first acted at 01:32 UTC, eleven hours before its first
    trade (12:30), so its history is too far back to read in a browser (site/js/launch.js HISTORY_MS): the token's cards
    wait for the base. Played at `speed` (20: three seconds a market minute)."""
    bars = {c[0]: c for c in bybit("1", int(start.timestamp()), int(start.timestamp()) + 3600, cache)}
    first_trade = min(t for t, c in bars.items() if c[5] > 0)
    probe = transfers(FIRST_BLOCK, FIRST_BLOCK + 2999, cache)
    funding = next(l for l in probe if l[3] == DISTRIBUTOR)
    at = lambda t: datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    first = {"at": utc(first_trade), "venues": [{"venue": "bybit", "symbol": SYMBOL + "USDT"}]}
    token_t = first_trade + token_after * 60
    named = dict(first, chain={"name": "Ethereum", "explorer": EXPLORER, "rpc": [], "decimals": DECIMALS}, token=TOKEN,
                 distributor=DISTRIBUTOR, burn=BURN, from_block=funding[0], from_time=at(stamp_of(funding[0], cache)), supply=SUPPLY)
    doc.update(speed=speed, launch=[{"at": doc["start"], "doc": first}, {"at": at(token_t), "doc": named}],
               base_at=at(token_t + base_after * 60))
    say("dry run: launch file at %s (time and venue), the token at %s (history from block %d, %s), the base at %s" % (
        doc["start"], at(token_t), funding[0], named["from_time"], doc["base_at"]))
    return doc


def holders_snapshots(cache: Path, first, hours, edges, end_block, end, snaps):
    """The holders block at each time in `snaps` (unix seconds), as holders() gives it at the end of a window: for tier
    two, which the browser re-reads rather than keeps."""
    out = []
    for t in snaps:
        hrs = [h for h in hours if datetime.strptime(h, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc).timestamp() < t]
        blk = edges[len(hrs) - 1] + int((t - datetime.strptime(hrs[-1], "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc).timestamp()) / 12)
        at = datetime.fromtimestamp(t, timezone.utc)
        h = holders(cache, first, hrs, edges[:len(hrs)], min(blk, end_block), at, t, {}, {})
        out.append({"at": utc(t), "holders": h["summary"], "hourly": dict(zip(hrs, h["hourly"]))})
    return out


def fmt_tokens(v):
    return "{:,.0f}".format(v) if v < 1000 else ("%dK" % (v // 1000) if v < 1_000_000 else "%dM" % (v // 1_000_000))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--cache", required=True, help="scratch folder for raw logs (outside the repository)")
    ap.add_argument("--as-of", help="UTC time to rebuild the page at, e.g. 2026-03-31T18:30Z (default: 14 days in, 00:00 UTC)")
    ap.add_argument("--out", default=str(HERE / "var-rehearsal.json"))
    ap.add_argument("--wallets", help="also write every recipient's lookup row into this folder (<xx>.json by address prefix)")
    ap.add_argument("--replay-until", help="write the replay from --as-of to this UTC time to --out, instead of a page file")
    ap.add_argument("--recipients", help="also write the recipients file the browser applies transfers with, beside the base")
    ap.add_argument("--launch", action="store_true", help="with --replay-until: the replay is a dry run of the launch (launch file "
                    "steps and the first base's arrival, `?start=launch`); its base is this reader's page file as of the time it names")
    args = ap.parse_args()
    cache = Path(args.cache)
    cache.mkdir(parents=True, exist_ok=True)
    as_of = datetime.strptime(args.as_of, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc) if args.as_of else None
    if args.replay_until:
        until = datetime.strptime(args.replay_until, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc)
        doc = replay(cache, as_of, until)
        if args.launch:
            doc = launch_dry_run(cache, doc, as_of)
        Path(args.out).write_text(json.dumps(doc, separators=(",", ":")) + "\n", encoding="utf-8")
        say("replay file %.1f MB" % (Path(args.out).stat().st_size / 1e6))
        return
    live, extra = build(cache, as_of)
    if args.wallets:
        write_wallets(extra, live, Path(args.wallets))
    if args.recipients:
        write_recipients(extra, Path(args.recipients))
    Path(args.out).write_text(json.dumps(live, separators=(",", ":")) + "\n", encoding="utf-8")
    g, b, m = live["genesis"], live["burn"], live["market"]
    say("wrote %s as of %s: %d hours; %d 5-min and %d hourly candles; genesis %.1f%% claimed by %d recipients, %.1f%% still held; "
        "burned %s; price %s (since launch %+.1f%%), high %s, low %s, volume 24h $%s; holders %d" % (
            args.out, live["as_of"], len(live["hourly"]["ts"]), len(live["candles"]["m5"]["ts"]), len(live["candles"]["h1"]["ts"]),
            g["share"] * 100, g["recipients"], (g["held_share"] or 0) * 100, "{:,.0f}".format(b["tokens"]), m["price"],
            m["since_launch"] * 100, m["high"], m["low"], "{:,.0f}".format(m["volume_24h"]), live["holders"]["count"]))


if __name__ == "__main__":
    main()
