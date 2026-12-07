"""The Protocol Treasury's base for the $VAR page (data/var_treasury.json), built by the hourly publish job (spec 36).

The page's third tile and the buyback and burn cards carry the treasury's inflow on from this base with the relay's
`tin` events (site/js/varlive.js): the USD received in each minute of the 24 hours to the base's block, today's total,
the latest five transactions into it, the per-day series, and the block it ends on (the page's place on the relay's
stream). Variational's docs: "Currently, 20% of spreads paid is transferred to Variational's protocol treasury wallet";
"We intend to use 100% of revenue directed to the treasury to buy and burn the $VAR token."

Kept small in the store (var/treasury_state.json: the minutes, today, the latest transactions, the days completed since
the site's own series ends, the block read to), so an hourly run reads only the hour's new logs from Arbitrum; a state
older than a day, or none, is rebuilt from the 24 hours to the head. The inflow is every USDC transfer into the treasury
address, the rule of the site's own daily series (pipeline/onchain/aggregate.py step 6). Offline: the base as the state
holds it, no read. Public endpoints only, the relay's (relay/chain.js CHAINS.arbitrum).
"""
from __future__ import annotations

import json
import re
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from email.utils import parsedate_to_datetime
from itertools import chain
from typing import NamedTuple
from urllib.parse import urlsplit
from datetime import datetime, timezone
from pathlib import Path

from .util import parse_time, write_json

RPCS = ["https://arb1.arbitrum.io/rpc", "https://nodes.sequence.app/arbitrum",
        "https://arbitrum.gateway.tenderly.co", "https://arbitrum-one-rpc.publicnode.com"]
USDC = "0xaf88d065e77c8cc2239327c5edb3a432268e5831"
TREASURY = "0x5e91b40467fb8902c46a7b6cb90482363188d645"
TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
PAD = "0x" + "0" * 24 + TREASURY[2:]
CHUNK = 7200                    # blocks a request (about 30 minutes on Arbitrum)
BUDGET_S = 150                  # seconds of reading an hour at most: a slow endpoint never holds the publish job
TIMEOUT_S = 20                  # a request: an hour of the treasury's logs answers in about a second
UA = "variational-monitor (+https://varmonitor.xyz)"
KEEP_ORIGIN = object()           # the relay did not answer; None explicitly withdraws its opening
SANE = 1577836800                # missing block times cannot put financial rows at 1970
CHAIN = 42161
WORD = re.compile(r"0x[0-9a-f]{64}", re.I)
ADDR_TOPIC = re.compile(r"0x0{24}[0-9a-f]{40}", re.I)
QUANTITY = re.compile(r"0x[0-9a-f]+", re.I)
ROWS_CAP = 10_000                # a list at a common provider cap cannot prove the range complete
RESPONSE_CAP = 16 * 1024 * 1024
LOG_LIMIT = re.compile(r"(?:maximum|max) (?:allowed )?block range|limited to .{0,60}block range|"
                       r"range (?:is )?too (?:large|wide)|range limit|too many (?:logs|results)|"
                       r"(?:logs?|results?|response size) (?:limit|exceed)|query returned more than", re.I)
_paused_until = {}


class TreasuryRangeLimit(ValueError):
    """The provider explicitly refused the requested log range or reached a response cap."""


class Header(NamedTuple):
    block: int
    hash: str
    ts: int

stamp = lambda t: datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
dayof = lambda t: stamp(t)[:10]


def quantity(value):
    if not isinstance(value, str) or not QUANTITY.fullmatch(value):
        raise ValueError("invalid Arbitrum quantity")
    return int(value, 16)


def word(value, pattern=WORD):
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise ValueError("invalid Arbitrum hash, topic or data")
    return value.lower()


def header(raw, now, expected=None):
    n, h, t = quantity(raw["number"]), word(raw["hash"]), quantity(raw["timestamp"])
    if n <= 0 or (expected is not None and n != expected) or not SANE <= t <= now:
        raise ValueError("invalid Arbitrum block header")
    return Header(n, h, t)


def request(url, calls, deadline):
    now = time.monotonic()
    if now < _paused_until.get(url, 0):
        raise TimeoutError("Arbitrum endpoint is honoring Retry-After")
    timeout = min(TIMEOUT_S, deadline - now)
    if timeout <= 0:
        raise TimeoutError("Treasury reading budget exhausted")
    batch = [{"jsonrpc": "2.0", "id": i, "method": method, "params": params}
             for i, (method, params) in enumerate(calls)]
    payload = batch if len(batch) > 1 else batch[0]
    req = urllib.request.Request(url, data=json.dumps(payload).encode(),
                                 headers={"Content-Type": "application/json", "User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            body = response.read(RESPONSE_CAP + 1)
    except urllib.error.HTTPError as err:
        retry = err.headers.get("Retry-After") if err.headers else None
        if retry and err.code in (429, 503):
            try:
                delay = float(retry) if retry.isascii() and retry.isdigit() else parsedate_to_datetime(retry).timestamp() - time.time()
                _paused_until[url] = time.monotonic() + max(0, delay)
            except (OverflowError, ValueError, TypeError):
                pass
        err.close()
        raise
    if time.monotonic() >= deadline:
        raise TimeoutError("Treasury reading budget exhausted")
    if len(body) > RESPONSE_CAP:
        if any(method == "eth_getLogs" for method, _ in calls):
            raise TreasuryRangeLimit("Treasury logs exceeded the response size limit")
        raise ValueError("oversized Arbitrum response")
    result = json.loads(body)
    replies = result if len(batch) > 1 else [result]
    if not isinstance(replies, list) or len(replies) != len(calls):
        raise ValueError("incomplete Arbitrum RPC response")
    indexed = {r["id"]: r for r in replies}
    if set(indexed) != set(range(len(calls))):
        raise ValueError("incomplete Arbitrum RPC response")
    for i, (method, _) in enumerate(calls):
        error = indexed[i].get("error")
        if isinstance(error, dict) and method == "eth_getLogs" and LOG_LIMIT.search(str(error.get("message", ""))):
            raise TreasuryRangeLimit("Arbitrum provider refused the Treasury log range")
    results = [indexed[i].get("result") for i in range(len(calls))]
    if any(result is None for result in results):
        raise ValueError("incomplete Arbitrum RPC response")
    if time.monotonic() >= deadline:
        raise TimeoutError("Treasury reading budget exhausted")
    return results


def providers():
    seen = set()
    for url in RPCS:
        host = urlsplit(url).hostname.rstrip(".")
        if host not in seen:
            seen.add(host)
            yield url


def advisory_header(which, deadline, now):
    # Head selection and the bootstrap search are advisory. Each financial range binds both headers again.
    for url in providers():
        try:
            raw, = request(url, [("eth_getBlockByNumber", [which, False])], deadline)
            return header(raw, now, None if which == "latest" else int(which, 16))
        except (OSError, ValueError, KeyError, TypeError):
            continue
    raise RuntimeError(f"no Arbitrum endpoint supplied block {which}")


def block_at(ts, head, deadline, now):
    """Find the first block at or after the start of the first complete UTC day to scan."""
    lo, hi = max(1, head.block - int((head.ts - ts) * 4.5) - 50000), head.block
    while lo > 1 and advisory_header(hex(lo), deadline, now).ts >= ts:
        lo = max(1, lo - 200000)
    while lo < hi:
        mid = (lo + hi) // 2
        if advisory_header(hex(mid), deadline, now).ts < ts:
            lo = mid + 1
        else:
            hi = mid
    return lo


def log_list(raw, start, end):
    if not isinstance(raw, list):
        raise ValueError("missing Treasury log list")
    if len(raw) >= ROWS_CAP:
        raise TreasuryRangeLimit("capped Treasury log list")
    ordered, positions, blocks, transactions = [], set(), {}, {}
    for item in raw:
        if item.get("removed", False) is not False:
            raise ValueError("removed Treasury log")
        n, i = quantity(item["blockNumber"]), quantity(item["logIndex"])
        block_hash, tx = word(item["blockHash"]), word(item["transactionHash"])
        topics = item["topics"]
        if (not start <= n <= end.block or i >= 2 ** 53 or (n, i) in positions or
                (n == end.block and block_hash != end.hash) or blocks.setdefault(n, block_hash) != block_hash or
                not isinstance(item["address"], str) or item["address"].lower() != USDC or
                not isinstance(topics, list) or len(topics) != 3 or word(topics[0]) != TRANSFER or
                word(topics[2], ADDR_TOPIC) != PAD):
            raise ValueError("out-of-range, duplicate or mismatched Treasury log")
        sender = word(topics[1], ADDR_TOPIC)
        transaction_index = quantity(item["transactionIndex"])
        if transactions.setdefault(tx, (n, transaction_index)) != (n, transaction_index):
            raise ValueError("inconsistent Treasury transaction position")
        positions.add((n, i))
        ordered.append((n, i, block_hash, tx, transaction_index, sender, int(word(item["data"]), 16)))
    return tuple(sorted(ordered)), blocks


def range_vote(url, start, stop, deadline, now, anchor, origin):
    query = {"address": USDC, "topics": [TRANSFER, None, PAD], "fromBlock": hex(start), "toBlock": hex(stop)}
    raw, end_raw, prev_raw, chain = request(url, [("eth_getLogs", [query]),
                                                ("eth_getBlockByNumber", [hex(stop), False]),
                                                ("eth_getBlockByNumber", [hex(start - 1), False]),
                                                ("eth_chainId", [])], deadline)
    end, prev = header(end_raw, now, stop), header(prev_raw, now, start - 1)
    if quantity(chain) != CHAIN or prev.ts > end.ts or (anchor is not None and prev != anchor):
        raise ValueError("range does not join the Arbitrum Treasury anchor")
    rows, blocks = log_list(raw, start, end)
    times = {end.block: end.ts}
    # A bootstrap proves that the persisted start really precedes the first scanned block.
    if anchor is None:
        start_raw, = request(url, [("eth_getBlockByNumber", [hex(start), False])], deadline)
        first = header(start_raw, now, start)
        if not prev.ts < origin <= first.ts <= end.ts or (start in blocks and blocks[start] != first.hash):
            raise ValueError("Treasury bootstrap does not begin at the UTC boundary")
        times[start] = first.ts
    other = sorted(blocks.keys() - times.keys())
    for offset in range(0, len(other), 32):
        batch = other[offset:offset + 32]
        stamps = request(url, [("eth_getBlockByNumber", [hex(n), False]) for n in batch], deadline)
        for n, raw_block in zip(batch, stamps):
            b = header(raw_block, now, n)
            if b.hash != blocks[n] or not prev.ts <= b.ts <= end.ts:
                raise ValueError("Treasury log is outside its canonical block")
            times[n] = b.ts
    ordered = [times[n] for n in sorted(times)]
    if ordered != sorted(ordered):
        raise ValueError("Treasury block times are out of order")
    return prev, end, rows, times


def agreed_range(start, stop, deadline, now, anchor, origin):
    def vote(url):
        try:
            return range_vote(url, start, stop, deadline, now, anchor, origin)
        except TreasuryRangeLimit as error:
            return error
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return None

    urls = list(providers())
    if len(urls) < 2:
        return None
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = list(pool.map(vote, urls[:2]))

    votes, capped = [], 0
    for result in chain(first, (vote(url) for url in urls[2:])):
        if isinstance(result, TreasuryRangeLimit):
            capped += 1
        elif result is not None:
            if result in votes:
                _, end, rows, times = result
                return [(n, i, times[n], amount / 1e6, tx) for n, i, _, tx, _, _, amount in rows], end
            votes.append(result)
    if capped and capped + len(votes) >= 2:
        raise TreasuryRangeLimit("Treasury range requires a narrower proof")
    return None


def inflows(first, head, deadline, now, anchor, origin):
    """Apply only whole agreed ranges. Split refused ranges without advancing past an unverified block."""
    rows, start, span = [], first, CHUNK
    while start <= head.block and time.monotonic() < deadline:
        stop = min(head.block, start + span - 1)
        try:
            agreed = agreed_range(start, stop, deadline, now, anchor, origin)
        except TreasuryRangeLimit:
            if start == stop:
                break
            span = (stop - start + 1) // 2
            continue
        if agreed is None:
            break
        batch, anchor = agreed
        rows.extend(batch)
        start = stop + 1
    return rows, anchor


def empty_state(from_t: int) -> dict:
    return {"v": 1, "block": None, "index": None, "head_t": None, "from_t": from_t, "minutes": {}, "hours": {},
            "hours_from": -(-from_t // 3600) * 3600, "day": None, "today": 0.0, "latest": [], "days": {}}


def minutes_from(state):
    """Earliest fully covered minute, including covered intervals with zero payments."""
    start = -(-state["from_t"] // 60) * 60
    head = state.get("head_t")
    return max(start, (head // 60 - 2879) * 60) if head is not None else start


def hours_from(state):
    start, head = state.get("hours_from"), state.get("head_t")
    if start is None or "hours" not in state:
        return None
    return max(start, ((head - 30 * 86400) // 3600 + 1) * 3600) if head is not None else start


def set_origin(state, launch_t):
    """Reconcile the exact first trade against the holdings before the next batch of transfers is applied."""
    if launch_t is KEEP_ORIGIN or (state.get("since") or {}).get("t") == launch_t:
        return False
    if launch_t is None:
        state.pop("since", None)
        return True
    total = None
    if state["from_t"] <= launch_t:
        if state.get("head_t") is None or launch_t > state["head_t"]:
            total = 0.0
        else:
            for size, start, bins in ((60, minutes_from(state), state["minutes"]), (3600, hours_from(state), state.get("hours", {}))):
                bucket = int(launch_t // size) * size
                if start is not None and bucket >= start:
                    # An aggregate cannot split payments on opposite sides of an origin inside the same nonempty bin.
                    if bucket == launch_t or not bins.get(str(bucket)):
                        total = sum(v for k, v in bins.items() if int(k) >= launch_t)
                    break
    state["since"] = {"t": launch_t, "usd": total or 0.0, "whole": total is not None}
    return True


def apply(state: dict, rows, head: int, head_t: int, launch_t=KEEP_ORIGIN) -> dict:
    """The rows (in chain order) onto the state, then the 24 hours run to the head's time: the Ledger's rule in
    site/js/varlive.js (treasuryIn, treasuryAt), so the page carries on from exactly this. `launch_t`: the token's first
    trade; from then on every payment is added up (`since`, spec 42), whole only when the state held every minute from it."""
    mins = {int(k): v for k, v in state["minutes"].items()}
    hours = {int(k): v for k, v in state.get("hours", {}).items()}     # since launch past the 48 hours (spec 42), 30 days
    if "hours_from" not in state:
        # Older stores do not record when their hourly series started. The retained complete minutes can certify these
        # hours even when an earlier build did not yet keep an hourly index.
        start = -(-minutes_from(state) // 3600) * 3600
        state["hours_from"] = start
        hours = {h: v for h, v in hours.items() if h < start}
        for m, v in mins.items():
            if m >= start:
                h = m // 3600 * 3600
                hours[h] = hours.get(h, 0.0) + v
        state["hours"] = {str(h): v for h, v in hours.items()}
    set_origin(state, launch_t)

    def roll(t):
        d = dayof(t)
        if state["day"] is None:
            state["day"] = d
        elif d > state["day"]:
            # a day completed: kept only when the state saw it from its start
            if int(datetime.strptime(state["day"], "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp()) >= state["from_t"]:
                state["days"][state["day"]] = round(state["today"], 2)
            state["day"], state["today"] = d, 0.0

    for block, index, t, usd, tx in rows:
        roll(t)
        m = t // 60 * 60
        mins[m] = mins.get(m, 0.0) + usd
        hours[t // 3600 * 3600] = hours.get(t // 3600 * 3600, 0.0) + usd
        state["today"] += usd
        if state.get("since") and t >= state["since"]["t"]:          # the rows read now come after the state's block
            state["since"]["usd"] += usd
        if state["latest"] and state["latest"][0]["tx"] == tx:
            state["latest"][0]["usd"] = round(state["latest"][0]["usd"] + usd, 6)
        else:
            state["latest"] = ([{"ts": stamp(t), "usd": round(usd, 6), "tx": tx}] + state["latest"])[:5]
        state["block"], state["index"] = block, index
    roll(head_t)
    edge = head_t // 60 * 60 - 2880 * 60           # 48 hours: the 24 and the 24 before them (the tile's change, spec 42)
    state["minutes"] = {str(k): round(v, 6) for k, v in sorted(mins.items()) if k > edge}
    state["hours"] = {str(k): round(v, 6) for k, v in sorted(hours.items()) if k > head_t - 30 * 86400}
    state["block"], state["index"], state["head_t"] = head, None, head_t          # every block to the head is read: whole
    state["today"] = round(state["today"], 6)
    state["days"] = {d: v for d, v in sorted(state["days"].items())[-10:]}
    return state


def hours_before(state: dict, mins: list) -> list:
    """The hours before the base's minutes, and of the hour they start in what came before them (nothing twice)."""
    hours = {int(h): v for h, v in state.get("hours", {}).items()}
    hb = (mins[0][0] if mins else state["head_t"] // 60 * 60) // 3600 * 3600
    out = [[h, v] for h, v in sorted(hours.items()) if h < hb]
    part = hours.get(hb, 0.0) - sum(v for m, v in mins if hb <= m < hb + 3600)
    if part > 1e-6:
        out.append([hb, round(part, 6)])
    return out


def base_of(state: dict, site_treasury: dict | None, days: int = 30) -> dict:
    """data/var_treasury.json: what the page reads (the shape preview/treasury.py writes for the previews)."""
    if not state or state.get("block") is None:
        return {}
    today = state["day"]
    dates, inflow = [], []
    if site_treasury:
        pairs = [(d, v) for d, v in zip(site_treasury.get("dates", []), site_treasury.get("inflow", [])) if v is not None and d < today][-days:]
        dates, inflow = [d for d, _ in pairs], [round(v, 2) for _, v in pairs]
    for d, v in sorted(state["days"].items()):
        if d < today and (not dates or d > dates[-1]):
            dates.append(d); inflow.append(v)
    today_v = round(state["today"], 2)
    dates.append(today); inflow.append(today_v)
    mins = sorted([int(k), v] for k, v in state["minutes"].items())
    cut = state["head_t"] // 60 * 60 - 1440 * 60
    last24, prev24 = sum(v for m, v in mins if m > cut), sum(v for m, v in mins if m <= cut)
    coverage = {"from": state["from_t"], "hash": state["head_hash"]} if state.get("head_hash") else None
    return {"treasury": {"address": TREASURY, "usdc": USDC, "chain": "arbitrum", "coverage": coverage, "explorer": "https://arbiscan.io",
                         "block": state["block"], "index": state["index"],
                         "as_of": stamp(state["head_t"]), "inflow_24h": round(last24, 6), "prev_24h": round(prev24, 6),
                         "change_24h": round(last24 / prev24 - 1, 6) if prev24 > 0 else None, "minutes_48h": True, "today": today_v, "day": today,
                         # whole hours before the minutes, for since launch on a long view (site/js/varlive.js sinceAt)
                         "hours": hours_before(state, mins), "minutes_from": minutes_from(state), "hours_from": hours_from(state),
                         "minutes": mins, "latest": state["latest"], "outs": [], "buy_to": [],
                         # since launch, as of the block: the money from the token's first trade (site/js/varlive.js sinceAt)
                         **({"since": datetime.fromtimestamp(state["since"]["t"], timezone.utc).isoformat().replace("+00:00", "Z"),
                             "since_launch": round(state["since"]["usd"], 2) if state["since"]["whole"] else None}
                            if state.get("since") else {})},
            "treasury_daily": {"dates": dates, "inflow": inflow}}


def check(doc) -> list[str]:
    """The base's contract (empty = pass): empty, or a treasury whose minutes add to its 24 hours and whose last day is today."""
    if doc == {}:
        return []
    errors = []
    t, d = (doc or {}).get("treasury"), (doc or {}).get("treasury_daily")
    if not isinstance(t, dict) or not isinstance(d, dict):
        return ["var_treasury: not {treasury, treasury_daily}"]
    if abs(sum(v for _, v in t.get("minutes", [])) - t.get("inflow_24h", 0) - t.get("prev_24h", 0)) > 0.01:
        errors.append("var_treasury: the minutes do not add to inflow_24h and prev_24h")
    if t.get("since") and t.get("since_launch") is not None and d.get("dates") and t["since"][:10] >= d["dates"][0]:
        # since launch is never larger than the by-day rows from the launch's day (the table on the page, spec 42)
        held = sum(v for day, v in zip(d["dates"], d["inflow"]) if day >= t["since"][:10] and v is not None)
        if t.get("since_launch", 0) > held + 0.01:
            errors.append("var_treasury: since_launch %.2f is larger than the days from %s (%.2f)" % (t["since_launch"], t["since"][:10], held))
    if not d.get("dates") or d["dates"][-1] != t.get("day") or abs(d["inflow"][-1] - t.get("today", 0)) > 0.005:
        errors.append("var_treasury: today's entry of the per-day series is not treasury.today")
    if d.get("dates") != sorted(set(d.get("dates", []))):
        errors.append("var_treasury: the per-day series is not ascending days")
    if not isinstance(t.get("block"), int):
        errors.append("var_treasury: no block (the page's place on the relay's stream)")
    return errors


def build(store: Path, site_treasury: dict | None, offline: bool, now: float | None = None, launch_at=KEEP_ORIGIN) -> dict:
    """Read advancing, independently agreed Treasury ranges. Keep a dated legacy base while a new scan catches up."""
    path = store / "var" / "treasury_state.json"
    saved = json.loads(path.read_text(encoding="utf-8")) if path.exists() else None
    launch_t = launch_at
    if launch_at is not KEEP_ORIGIN and launch_at is not None:
        try:
            launch_t = parse_time(launch_at).timestamp()
        except (ValueError, TypeError, AttributeError, OverflowError):
            launch_t = None

    active = saved if saved and saved.get("head_hash") else (saved or {}).get("verified_scan")
    if active and set_origin(active, launch_t):
        write_json(path, saved)
    if offline:
        return base_of(saved, site_treasury)

    now = time.time() if now is None else now
    deadline = time.monotonic() + BUDGET_S
    head = advisory_header("latest", deadline, now)
    if active is None:
        day = head.ts // 86400 * 86400
        active = empty_state(day - 2 * 86400)
        if launch_t is KEEP_ORIGIN and saved and saved.get("since"):
            launch_t = saved["since"]["t"]
    origin = active["from_t"]
    prior = Header(active["block"], active["head_hash"], active["head_t"]) if active.get("head_hash") else None
    first = prior.block + 1 if prior else block_at(origin, head, deadline, now)
    rows, covered = inflows(first, head, deadline, now, prior, origin)
    if not covered or covered == prior:
        return base_of(saved, site_treasury)

    active = apply(active, rows, covered.block, covered.ts, launch_t)
    active["head_hash"] = covered.hash
    active["catching_up"] = covered.block < head.block
    # The previous one-provider result remains frozen until the replacement independently holds the full comparison
    # window and reaches at least that observation. Historical reports are read as published, never rewritten here.
    if covered.ts - origin >= 2 * 86400 and covered.block >= ((saved or {}).get("block") or 0) and covered.ts >= ((saved or {}).get("head_t") or 0):
        saved = active
    else:
        saved = {**(saved or {}), "verified_scan": active}
    write_json(path, saved)
    return base_of(saved, site_treasury)
