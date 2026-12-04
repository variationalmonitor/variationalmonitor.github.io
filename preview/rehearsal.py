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


TOKEN_ONLY = False                 # --token-only: the token's own blocks, no market (a dry run's base at the first trade)
TRADES = None                      # Bybit's public archive of EDGE/USDT spot trades (--trades), one gzipped CSV per day
OPENING_MS = 500                   # the opening prints of 31 Mar (0.35, 0.1501 and 0.5355 within 106 ms) carry no
                                   # meaningful side: trades in the first half second of trading are left out


def net_minutes(cache: Path):
    """Net buy volume per minute (spec 42 item 4): market buys less market sells in USD (price x volume), the taker's side
    as the archive gives it (it agrees with the tick rule on 86% of trades), from Bybit's own trade archive. {minute: usd}
    over every day it holds, cached; {} without --trades."""
    if not TRADES:
        return {}
    f = cache / "net_minutes.json"
    if f.exists():
        return {int(k): v for k, v in json.loads(f.read_text()).items()}
    import csv
    out, first = defaultdict(float), None
    for day in sorted(Path(TRADES).glob("EDGEUSDT_*.csv.gz")):
        with gzip.open(day, "rt") as fh:
            for r in csv.DictReader(fh):
                t = int(float(r["timestamp"]))
                if first is None:
                    first = t
                if t < first + OPENING_MS:
                    continue
                u = float(r["price"]) * float(r["volume"])
                out[t // 60000 * 60] += u if r["side"].lower() == "buy" else -u
    out = {m: round(v, 2) for m, v in out.items()}
    f.write_text(json.dumps(out))
    return out


def side_minutes(cache: Path):
    """Each minute's taker buys and sells in USD from the same archive and rule as net_minutes: {minute: [buy, sell]}, for
    the preview's stand-in of Bybit's publicTrade stream (preview/relay_stub.mjs), which the relay sums into its bars'
    buy, sell and net as it does the venue's own trades. Cached; {} without --trades."""
    if not TRADES:
        return {}
    f = cache / "side_minutes.json"
    if f.exists():
        return {int(k): v for k, v in json.loads(f.read_text()).items()}
    import csv
    out, first = defaultdict(lambda: [0.0, 0.0]), None
    for day in sorted(Path(TRADES).glob("EDGEUSDT_*.csv.gz")):
        with gzip.open(day, "rt") as fh:
            for r in csv.DictReader(fh):
                t = int(float(r["timestamp"]))
                if first is None:
                    first = t
                if t < first + OPENING_MS:
                    continue
                out[t // 60000 * 60][0 if r["side"].lower() == "buy" else 1] += float(r["price"]) * float(r["volume"])
    out = {m: [round(b, 2), round(x, 2)] for m, (b, x) in out.items()}
    f.write_text(json.dumps(out))
    return out


def codes(addresses, cache: Path):
    """Each address's code, read again (the kinds cache predates EIP-7702): a wallet has none, or only a delegation
    (0xef0100 and an address), which still makes it a wallet (spec 42)."""
    f = cache / "codes.json"
    known = json.loads(f.read_text()) if f.exists() else {}
    need = sorted(a for a in set(addresses) if a not in known)
    for i in range(0, len(need), BATCH):
        part = need[i:i + BATCH]
        for a, c in zip(part, rpc_batch([("eth_getCode", [a, "latest"]) for a in part])):
            known[a] = c or "0x"
    f.write_text(json.dumps(known))
    return known


def is_wallet(code):
    return not code or len(code) <= 2 or (code.lower().startswith("0xef0100") and len(code) == 48)


def largest_wallets(balances, seven, week_old, exchanges, cache: Path, n=100):
    """The `100 largest wallets` tile (spec 42): the share of total supply held by the largest addresses that have no
    contract code (a delegation-only account counts as a wallet) and are not exchange addresses; its change over seven
    days in points once seven days exist."""
    def share(bal):
        ranked = [a for a, _ in sorted(bal.items(), key=lambda kv: -kv[1]) if a not in exchanges][:n * 4]
        code = codes(ranked, cache)
        top = [a for a in ranked if is_wallet(code.get(a))][:n]
        return sum(bal[a] for a in top) / SUPPLY
    now = share(balances)
    then = share({a: v for a, v in seven.items() if v > HOLDER_MIN}) if week_old else None
    return {"share": round(now, 6), "change_7d": round(now - then, 6) if then is not None else None}


def exchange_addresses():
    """(a) of spec 42's rule: the addresses the exchanges publish themselves on Ethereum (pipeline/config/
    exchange_addresses.json, each with the exchange's own page it was read from); empty until that file exists."""
    f = HERE.parent / "pipeline" / "config" / "exchange_addresses.json"
    if not f.exists():
        return set()
    doc = json.loads(f.read_text(encoding="utf-8"))
    return {a["address"].lower() for e in doc.get("exchanges", {}).values() for a in e.get("addresses", [])
            if str(a.get("chain", "")).lower() in ("ethereum", "eth") and str(a.get("source", "")).startswith("https://")}


def by_exchange(rows):
    """The volume by exchange table, as the page builds it from the relay's figures (site/js/varlive.js byExchange)."""
    rows = sorted(([n, p, v] for n, p, v in rows if v and v > 0), key=lambda r: -r[2])
    total = sum(r[2] for r in rows)
    # the reference exchange's row (Bybit's, the tile's price) is marked: the page keeps it on the tile's price
    return [{"exchange": n, "pair": "EDGE/USDT", "price": p, "volume_24h": round(v, 2), "share": round(v / total, 6) if total else 0,
             **({"ref": True} if n == "Bybit" else {})} for n, p, v in rows]


def bitget(interval, t0, t1, cache: Path):
    """Bitget spot EDGEUSDT candles starting in [t0, t1) (seconds), from Bitget's own public history API: [[start, open,
    high, low, close, quote turnover]], cached. The second spot venue of EDGE on its first days that the relay reads
    (spec 42: Bybit, Bitget, KuCoin and MEXC listed it; the others' EDGE is another token)."""
    f = cache / ("bitget_%s_%d_%d.json" % (interval, t0, t1))
    if f.exists():
        return json.loads(f.read_text())
    gran, step = {"1": ("1min", 60), "5": ("5min", 300), "60": ("1h", 3600)}[interval]
    out, end = {}, t1
    while end > t0:
        d = json.loads(http("https://api.bitget.com/api/v2/spot/market/history-candles?symbol=EDGEUSDT&granularity=%s&endTime=%d&limit=200" % (gran, end * 1000)))
        rows = d.get("data") or []
        if not rows:
            break
        for r in rows:
            t = int(r[0]) // 1000
            if t0 <= t < t1:
                out[t] = [t, float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[6])]
        first = min(int(r[0]) // 1000 for r in rows)
        if first >= end:
            break
        end = first
    rows = [out[t] for t in sorted(out)]
    f.write_text(json.dumps(rows))
    return rows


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

    # ---- the market: Bybit's candles, closed by the as-of time (none for a token-only base, `--token-only`: the token's
    # own blocks at the first trade's minute, for a dry run's launch, whose market the relay brings)
    t_end = int(end.timestamp())
    if TOKEN_ONLY:
        m1 = m5 = h1 = []
        first_trade = launch_price = price = at_price = high = low = change = None
        young, venue_24h, bg_24h, bg_price = True, 0.0, 0.0, None
    else:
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
        # the second venue (spec 42): Bitget's own rolling 24 hours and its candles' volume, added to the bars the relay
        # builds the same way (Bybit, the larger, sets the prices)
        bg_24h = sum(c[5] for c in bitget("1", t_end // 60 * 60 - 86400, t_end // 60 * 60, cache) if c[0] + 60 <= t_end)
        bg_last = bitget("1", t_end // 60 * 60 - 3600, t_end // 60 * 60, cache)
        bg_price = bg_last[-1][4] if bg_last else None
        def with_bitget(rows, interval):
            if not rows:
                return rows
            extra = {c[0]: c[5] for c in bitget(interval, rows[0][0], rows[-1][0] + 60 * int(interval), cache)}
            return [c[:5] + [c[5] + extra.get(c[0], 0.0)] for c in rows]
        m1, m5, h1 = with_bitget(m1, "1"), with_bitget(m5, "5"), with_bitget(h1, "60")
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

    # spec 42, what counts as an exchange: (a) an address the exchange itself publishes (pipeline/config/
    # exchange_addresses.json), (b) an address that forwarded tokens into one of (a), from that forwarding transfer on
    published, deposit, pending = exchange_addresses(), set(), defaultdict(list)

    def cat_of(r, d):
        if d == SPOT or d in published or d in deposit:
            return "exchange"
        if locks.get(d):
            return "locked" if owners.get(d) == r else "elsewhere"
        if kind.get(d) == "pool" or d == POOL_MANAGER:
            return "pool"
        return "elsewhere"

    st = {r: {"claimed": 0.0, "in": 0.0, "sent": 0.0, "to": defaultdict(float)} for r in recipients}
    # 24 hours before the as-of time: each recipient's holding then (the largest recipients' `24h`), and from then on
    # what recipients sent to an exchange or a DEX pool (the `To exchanges and DEXs, 24h` tile)
    block24 = block_at(int(end.timestamp()) - 86400, FIRST_BLOCK) - 1 if int(end.timestamp()) - 86400 > stamp_of(logs[0][0], cache) else None
    held24, claimed24, venue_rows, snapped = {}, {}, [], block24 is None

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
            if not snapped and b > block24:
                held24 = {r: sum(kept(r)) for r in recipients}
                claimed24 = {r: st[r]["claimed"] for r in recipients}
                snapped = True
            # rule (b): `frm` forwards to an exchange's own address, so what recipients sent it counts as sent to an exchange
            if to in published and frm in pending and frm not in deposit:
                deposit.add(frm)
                for r, x in pending.pop(frm):
                    st[r]["to"]["elsewhere"] -= x
                    st[r]["to"]["exchange"] += x
                    flows[r][4] += x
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
                    cat = cat_of(frm, to)
                    st[frm]["to"][cat] += amt
                    if st[frm]["claimed"] > 0:
                        if cat in ("exchange", "pool") and block24 is not None and b > block24:
                            venue_rows.append((b, amt))
                        elif cat in ("exchange", "pool") and block24 is None:
                            venue_rows.append((b, amt))
                        elif cat == "elsewhere" and published:
                            pending[to].append((frm, amt))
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

    # spec 42: still held per band, the recipients that exited, the 24 hours to exchanges and DEX pools
    band_of = lambda x: max(i for i, lo in enumerate(BANDS) if x >= lo)
    held_band = [0.0] * len(BANDS)
    for got, row in per.values():
        if got > 0:
            held_band[band_of(got)] += row["held"] + row["locked"]
    for i, b_ in enumerate(bands):
        b_["held_share"] = round(held_band[i] / b_["tokens"], 6) if b_["tokens"] else None
    exited = sum(1 for got, row in per.values() if got > 0 and row["held"] + row["locked"] < EXITED * got)
    vstamp = block_stamps(sorted({b for b, _ in venue_rows}), cache) if venue_rows else {}
    vmin = defaultdict(float)
    for b, x in venue_rows:
        vmin[vstamp[b] // 60 * 60] += x
    vmin = {m: v for m, v in vmin.items() if m > int(end.timestamp()) // 60 * 60 - 1440 * 60}
    to_venues = sum(vmin.values())

    top = sorted(per.items(), key=lambda kv: -kv[1][0])[:TOP]
    top_rows = []
    for a, (got, row) in top:
        still = row["held"] + row["locked"]
        # `24h`: what the recipient moved in or out over 24 hours, the claim left out (a claim and nothing else reads 0)
        h24, c24 = held24.get(a, 0.0), claimed24.get(a, 0.0)
        top_rows.append({"address": a, "tokens": round(got, 2), "held": round(still, 2), "share": round(got / funded, 6),
                         "held_24h": round(h24, 2), "claimed_24h": round(c24, 2), "change_24h": round((still - h24) - (got - c24), 2),
                         "exited": still < EXITED * got,
                         "where": {k: round(row[k] / got, 4) if got else 0 for k in CATS}})

    # ---- the burn
    days = sorted({hh[:10] for hh in hours})
    # net buy volume (spec 42 item 4): its rolling 24 hours, the minutes of them, per hour and per day
    net = net_minutes(cache)
    net_now = {m: v for m, v in net.items() if t_end - 86400 <= m < t_end}
    net_h = defaultdict(float)
    for m, v in net.items():
        if m < t_end:
            net_h[utc(m // 3600 * 3600)[:13] + ":00Z"] += v
    daily = {"net_buy": [round(sum(v for m, v in net.items() if utc(m)[:10] == d and m < t_end), 2) if net else None for d in days],
             "dates": days,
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
        "market": {"price": price, "change_24h": None if young else round(change, 6), "since_launch": round(price / launch_price - 1, 6) if launch_price else None,
                   "launch_price": launch_price, "first_trade": utc(first_trade) if first_trade else None, "high": high, "low": low,
                   "volume_24h": round(venue_24h + bg_24h, 2), "volume_label": "Spot, 2 exchanges", "at": utc(at_price) if at_price else None, "exchange": EXCHANGE,
                   # each exchange's own figures, as the relay sends them (`market.venues`): the volume by exchange table
                   "venues": {"bybit": {"venue": "bybit", "symbol": "EDGEUSDT", "quote": "USDT", "price_usd": price, "volume_24h_usd": round(venue_24h, 2)},
                              "bitget": {"venue": "bitget", "symbol": "EDGEUSDT", "quote": "USDT", "price_usd": bg_price, "volume_24h_usd": round(bg_24h, 2)}},
                   "by_exchange": by_exchange([("Bybit", price, venue_24h), ("Bitget", bg_price, bg_24h)]),
                   **({"net_buy_24h": round(sum(net_now.values()), 2), "net_label": "Bybit spot", "net_minutes": sorted([m, v] for m, v in net_now.items())} if net else {})},
        # each bar's net buy volume beside its volume (spec 42 item 4): the net buy card draws the price card's own bars
        "candles": {k: dict(b, **({"n": [round(sum(net.get(t, 0.0) for t in range(int(datetime.strptime(ts, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc).timestamp()), int(datetime.strptime(ts, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc).timestamp()) + 60 * b["step"], 60)), 2) for ts in b["ts"]]} if net else {}))
                    for k, b in dict(({"m1": candles(m1, 1)} if m1 else {}), m5=candles(m5, 5), h1=candles(h1, 60)).items()},
        "events": [{"ts": start.strftime("%Y-%m-%dT%H:%MZ"), "label": "Claiming opened", "on": "claimed"},
                   {"ts": utc(first_trade) if first_trade else None, "label": "First trade", "on": "price"}]
                  + ([{"ts": min(r["ts"] for r in burn_rows)[:16] + "Z", "label": "First burn", "on": "price"}] if burn_rows else []),
        "claims_latest": claims_latest,
        "chain": {"block": end_block, "decimals": DECIMALS, "burn": BURN, "exclude": [SPOT]},
        "genesis": {"tokens": round(funded, 2), "claimed": round(claimed_total, 2), "share": round(claimed_total / funded, 6),
                    "recipients": len(per), "held": round(kept_total, 2), "held_share": round(kept_total / claimed_total, 6) if claimed_total else None,
                    "median": round(median, 2) if median is not None else None,
                    "exited": exited, "exited_share": round(exited / len(per), 6) if per else 0,
                    "to_venues_24h": round(to_venues, 2), "to_venues_share": round(to_venues / claimed_total, 6) if claimed_total else 0,
                    "to_venues_minutes": sorted([m, round(v, 4)] for m, v in vmin.items())},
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
                   "held_share": [round(kept_h[hh] / funded, 6) for hh in hours], "holders": hold["hourly"],
                   "joined": hold["joined"], "left": hold["left"],
                   **({"net_buy": [round(net_h[hh], 2) if hh in net_h else None for hh in hours]} if net else {})},
        "daily": dict(daily, **holders_daily(days, hours, hold)),
        "holders": dict(hold["summary"], wallets_top=largest_wallets(hold["balances"], hold["seven"], hold["week_old"], published | deposit | {SPOT}, cache)),
    }
    if TOKEN_ONLY:
        for k in ("market", "candles"):
            live.pop(k, None)
        live["events"] = [e for e in live["events"] if e.get("ts")]
        live["token_only"] = True
    errors = [] if TOKEN_ONLY else var.check_live(live)
    if errors:
        raise SystemExit("; ".join(errors))
    when = lambda b: block_time(b, edges, start, end_block, end)
    return live, {"per": per, "moves": moves, "when": when, "funded": funded, "as_of": as_of_s, "balances": hold["balances"],
                  "flows": flows, "block": end_block, "kind": kind, "locks": locks, "owners": owners,
                  "published": sorted(published), "deposit": sorted(deposit), "pending": {d: [[r[2:2 + PREFIX], round(x, 4)] for r, x in q] for d, q in pending.items()}}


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
    # spec 42 item 12: addresses that joined (a balance from zero) and left (back to zero) in each hour of the window
    joined, left, jl = [], [], [0, 0]

    def move(a, d):
        nonlocal n
        if a in skip:
            return
        was = bal[a] > HOLDER_MIN
        bal[a] += d
        now = bal[a] > HOLDER_MIN
        n += (now and not was) - (was and not now)
        jl[0] += now and not was
        jl[1] += was and not now
    for hh_i in range(len(hours)):
        nxt = edges[hh_i + 1] if hh_i + 1 < len(edges) else end_block + 1
        # the balances the window began with (every transfer before its first block) are not joins of its first hour
        while li < len(logs) and logs[li][0] < edges[0]:
            if seven is None and logs[li][0] >= week:
                seven = dict(bal)
            b, _, frm, to, amt, _ = logs[li]
            move(frm, -amt)
            move(to, amt)
            li += 1
        jl[0] = jl[1] = 0
        while li < len(logs) and logs[li][0] < nxt:
            if seven is None and logs[li][0] >= week:
                seven = dict(bal)
            b, _, frm, to, amt, _ = logs[li]
            move(frm, -amt)
            move(to, amt)
            li += 1
        counts.append(n)
        joined.append(jl[0])
        left.append(jl[1])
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
    return {"summary": summary, "hourly": counts, "joined": joined, "left": left, "balances": live, "from_block": logs[0][0] if logs else 0, "seven": seven,
            "week_old": len(counts) > 7 * 24}


def holders_daily(days, hours, hold):
    """Each UTC day's holders (the count at the end of its last hour), and its joined and left (the sums of its hours):
    the Holders chart beyond 24 hours (site/js/varlive.js tier2 derives the same from the hours)."""
    out = {"holders": [], "joined": [], "left": []}
    for d in days:
        ix = [i for i, hh in enumerate(hours) if hh[:10] == d]
        out["holders"].append(hold["hourly"][ix[-1]] if ix else None)
        out["joined"].append(sum(hold["joined"][i] for i in ix) if ix else None)
        out["left"].append(sum(hold["left"][i] for i in ix) if ix else None)
    return out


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
           "burn": BURN, "exchange": [SPOT] + extra.get("deposit", []), "published": extra.get("published", []), "pending": extra.get("pending", {}),
           "pools": sorted([a for a, k in kind.items() if k == "pool"] + [POOL_MANAGER]),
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
        # where it went, for a pool or a vesting contract (known at the recording's end); an exchange or anywhere else is left
        # to the page, which applies spec 42's rule (an exchange's own address, a deposit address learned from it) itself
        c = cat_of(l[2], l[3])
        per_min[t // 60 * 60].append([t % 60, idx(l[2]), idx(l[3]), round(l[4], 4), CLS[c] if c in ("pool", "locked") else None, l[5] if claim_or_burn else None, l[0], l[1]])
    # the second venue (spec 42): Bitget's own minute candles and rolling 24 hours, for the relay's stub
    bg = {c[0]: c for c in bitget("1", t0 - 86400, t1, cache)}
    net, sides = net_minutes(cache), side_minutes(cache)
    minutes, roll, broll = [], sum(c[5] for t, c in bars.items() if t0 - 86400 <= t < t0), sum(c[5] for t, c in bg.items() if t0 - 86400 <= t < t0)
    for t in range(t0, t1, 60):
        c, g = bars.get(t), bg.get(t)
        roll += (c[5] if c else 0) - (bars[t - 86400][5] if t - 86400 in bars else 0)
        broll += (g[5] if g else 0) - (bg[t - 86400][5] if t - 86400 in bg else 0)
        minutes.append([utc(t), c[1] if c else None, c[2] if c else None, c[3] if c else None, c[4] if c else None,
                        round(c[5], 2) if c else 0, round(roll, 2), per_min.get(t, []),
                        [g[1], g[2], g[3], g[4], round(g[5], 2), round(broll, 2)] if g else None, net.get(t), sides.get(t)])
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
            "fields": ["minute", "open", "high", "low", "close", "volume", "volume_24h", "transfers", "bitget", "net", "sides"],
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
    # the first base is the token's own state at the first trade's minute (`--token-only`: EDGE's eleven hours of claims
    # before it), so Genesis Distribution and Holders open on it at the switch and move from there
    doc.update(speed=speed, launch=[{"at": doc["start"], "doc": first}, {"at": at(token_t), "doc": named}],
               base_at=at(first_trade))
    say("dry run: launch file at %s (time and venue), the token at %s (history from block %d, %s), the base at %s" % (
        doc["start"], at(token_t), funding[0], named["from_time"], doc["base_at"]))
    return doc


def history(cache: Path, until: datetime, out: Path):
    """Every token transfer from the distributor's funding to `until` (the replay's start), for the local relay's stub to
    serve before the replay's own (preview/relay_stub.mjs --history): the relay's ledger then reads the token from its
    first block, as at the real launch with `from_block` on the funding (spec 48). [block, index, from, to, tokens, tx, ts]
    with each block's time between the funding's and the end's (twelve seconds a block)."""
    probe = transfers(FIRST_BLOCK, FIRST_BLOCK + 2999, cache)
    fund = next(l for l in probe if l[3] == DISTRIBUTOR)[0]
    t_end = int(until.timestamp())
    end = block_at(t_end) - 1
    t_f = stamp_of(fund, cache)
    logs = transfers(fund, end, cache)
    rows = [[l[0], l[1], l[2], l[3], l[4], l[5], int(t_f + (l[0] - fund) * (t_end - t_f) / max(1, end - fund))] for l in logs]
    # and the balances before it, from the token's deployment (the mints to its allocations: the ledger's `token_block`)
    pre = [[l[0], l[1], l[2], l[3], l[4], l[5], int(t_f - (fund - l[0]) * 12)] for l in prelaunch(cache) if l[0] < fund]
    pre += [[l[0], l[1], l[2], l[3], l[4], l[5], int(t_f - (fund - l[0]) * 12)] for l in transfers(FIRST_BLOCK, fund - 1, cache)]
    rows = sorted(pre, key=lambda r: (r[0], r[1])) + rows
    out.write_bytes(gzip.compress(json.dumps({"from_block": fund, "token_block": deploy_block(cache), "until_block": end, "logs": rows}, separators=(",", ":")).encode()))
    say("history: %d transfers from block %d (the distributor's funding) to %d, %s" % (len(rows), fund, end, out))


def holders_snapshots(cache: Path, first, hours, edges, end_block, end, snaps):
    """The holders block at each time in `snaps` (unix seconds), as holders() gives it at the end of a window: for tier
    two, which the browser re-reads rather than keeps."""
    out = []
    for t in snaps:
        hrs = [h for h in hours if datetime.strptime(h, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc).timestamp() < t]
        blk = edges[len(hrs) - 1] + int((t - datetime.strptime(hrs[-1], "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc).timestamp()) / 12)
        at = datetime.fromtimestamp(t, timezone.utc)
        h = holders(cache, first, hrs, edges[:len(hrs)], min(blk, end_block), at, t, {}, {})
        out.append({"at": utc(t), "holders": h["summary"], "hourly": dict(zip(hrs, h["hourly"])),
                    "joined": dict(zip(hrs, h["joined"])), "left": dict(zip(hrs, h["left"]))})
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
    ap.add_argument("--history", help="write the token's transfers from the funding to --as-of into this file (the local relay's stub)")
    ap.add_argument("--token-only", action="store_true", help="a base of the token's own blocks at --as-of, no market (a dry run's first base)")
    ap.add_argument("--trades", help="Bybit's public archive of EDGE/USDT spot trades (a folder of EDGEUSDT_<day>.csv.gz): net buy volume")
    ap.add_argument("--launch", action="store_true", help="with --replay-until: the replay is a dry run of the launch (launch file "
                    "steps and the first base's arrival, `?start=launch`); its base is this reader's page file as of the time it names")
    args = ap.parse_args()
    cache = Path(args.cache)
    cache.mkdir(parents=True, exist_ok=True)
    global TRADES, TOKEN_ONLY
    TRADES, TOKEN_ONLY = args.trades, args.token_only
    as_of = datetime.strptime(args.as_of, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc) if args.as_of else None
    if args.history:
        history(cache, as_of, Path(args.history))
        return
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
    if TOKEN_ONLY:
        say("wrote %s as of %s (token only): genesis %.1f%% claimed by %d recipients; holders %d" % (
            args.out, live["as_of"], live["genesis"]["share"] * 100, live["genesis"]["recipients"], live["holders"]["count"]))
        return
    g, b, m = live["genesis"], live["burn"], live["market"]
    say("wrote %s as of %s: %d hours; %d 5-min and %d hourly candles; genesis %.1f%% claimed by %d recipients, %.1f%% still held; "
        "burned %s; price %s (since launch %+.1f%%), high %s, low %s, volume 24h $%s; holders %d" % (
            args.out, live["as_of"], len(live["hourly"]["ts"]), len(live["candles"]["m5"]["ts"]), len(live["candles"]["h1"]["ts"]),
            g["share"] * 100, g["recipients"], (g["held_share"] or 0) * 100, "{:,.0f}".format(b["tokens"]), m["price"],
            m["since_launch"] * 100, m["high"], m["low"], "{:,.0f}".format(m["volume_24h"]), live["holders"]["count"]))


if __name__ == "__main__":
    main()
