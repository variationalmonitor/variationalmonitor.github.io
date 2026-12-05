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
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from .util import parse_time, write_json

RPCS = ["https://arbitrum.gateway.tenderly.co", "https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"]
USDC = "0xaf88d065e77c8cc2239327c5edb3a432268e5831"
TREASURY = "0x5e91b40467fb8902c46a7b6cb90482363188d645"
TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
PAD = "0x" + "0" * 24 + TREASURY[2:]
CHUNK = 7200                    # blocks a request (about 30 minutes on Arbitrum)
STALE_BLOCKS = 86400 * 4        # a state further behind than about a day is rebuilt (unless it is still catching up)
BUDGET_S = 150                  # seconds of reading an hour at most: a slow endpoint never holds the publish job
TIMEOUT_S = 20                  # a request: an hour of the treasury's logs answers in about a second
UA = "variational-monitor (+https://varmonitor.xyz)"
KEEP_ORIGIN = object()           # the relay did not answer; None explicitly withdraws its opening

stamp = lambda t: datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
dayof = lambda t: stamp(t)[:10]


_answered = 0                   # the endpoint that answered last is asked first, as the relay does


def rpc(method, params, tries=3):
    """One call. The endpoint that answered last is asked first and a refusal goes to the next at once, so a throttled
    endpoint costs one refused request and not three tries with their pauses on every call (4 Dec 2026: the first one
    answered HTTP 429 and each call then took about seven seconds). A null result (a block the endpoint does not hold
    yet) is a refusal too. Every endpoint is asked up to `tries` times, with a pause between the rounds."""
    global _answered
    last = None
    for attempt in range(tries):
        for k in range(len(RPCS)):
            i = (_answered + k) % len(RPCS)
            try:
                req = urllib.request.Request(RPCS[i], data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode(),
                                             headers={"Content-Type": "application/json", "User-Agent": UA})
                d = json.loads(urllib.request.urlopen(req, timeout=TIMEOUT_S).read())
                if "error" in d:
                    raise RuntimeError(d["error"])
                if d.get("result") is None:
                    raise RuntimeError("no result")
                _answered = i
                return d["result"]
            except Exception as e:     # the next endpoint, then the next round
                last = e
        time.sleep(1 + attempt)
    raise RuntimeError("no Arbitrum endpoint answered %s: %s" % (method, last))


def block_ts(b):
    return int(rpc("eth_getBlockByNumber", [hex(b), False])["timestamp"], 16)


def block_at(ts, hi):
    """The first block at or after unix time `ts`."""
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


def logs(params):
    """eth_getLogs for one range. An endpoint that is throttled, behind the head or caps its range can answer [] where
    the chain holds transfers, and the state would then move past them for good: an empty answer is asked again of
    every endpoint and kept only if none has any."""
    got = rpc("eth_getLogs", [params])
    if got:
        return got
    for url in RPCS:
        try:
            req = urllib.request.Request(url, data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "eth_getLogs", "params": [params]}).encode(),
                                         headers={"Content-Type": "application/json", "User-Agent": UA})
            d = json.loads(urllib.request.urlopen(req, timeout=TIMEOUT_S).read())
            if d.get("result"):
                return d["result"]
        except Exception:      # noqa: BLE001 - the next endpoint
            time.sleep(2)
    return []


def inflows(a, b, deadline=None):
    """USDC transfers into the treasury in blocks a..b: [(block, index, unix time, usd, tx)], in chain order, and the last
    block read whole (b, or less when `deadline`, a time.time(), comes first: the next hour reads on from there)."""
    out, x, times, asked = [], a, {}, 0
    while x <= b:
        if deadline is not None and time.time() > deadline:
            return sorted(out), x - 1
        y = min(b, x + CHUNK - 1)
        got = logs({"address": USDC, "topics": [TRANSFER, None, PAD], "fromBlock": hex(x), "toBlock": hex(y)})
        rows, whole = [], y
        for l in sorted(got, key=lambda l: (int(l["blockNumber"], 16), int(l["logIndex"], 16))):
            n = int(l["blockNumber"], 16)
            # Arbitrum endpoints answer blockTimestamp "0x0" for their newest blocks (relay4's review), and one of them for
            # every log (arb1.arbitrum.io, 4 Dec 2026: an hour's 8,734 transfers in 121 blocks, all zero): a zero or
            # absent time is read from the block itself, never taken as 1970, and a block is asked for once however many
            # transfers it holds. The hour's budget holds here too: when it runs out the blocks before this one are
            # kept and the next hour reads on from it (the first block that needs its time is always read, so a read
            # moves on by a block at least).
            t = int(l.get("blockTimestamp") or "0x0", 16)
            if t:
                times.setdefault(n, t)
            else:
                if n not in times:
                    if asked and deadline is not None and time.time() > deadline:
                        whole = n - 1
                        break
                    times[n] = block_ts(n)
                    asked += 1
                t = times[n]
            rows.append((n, int(l["logIndex"], 16), t, int(l["data"], 16) / 1e6, l["transactionHash"]))
        out += [r for r in rows if r[0] <= whole]
        if whole < y:
            return sorted(out), whole
        x = y + 1
    return sorted(out), b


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
    return {"treasury": {"address": TREASURY, "usdc": USDC, "explorer": "https://arbiscan.io", "block": state["block"], "index": state["index"],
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
    """Read the treasury on from the stored state (online), save it, and return the base. `launch_at`: the token's
    first trade as sent by the relay, None for a withdrawn trade, or KEEP_ORIGIN during a source outage."""
    path = store / "var" / "treasury_state.json"
    state = json.loads(path.read_text(encoding="utf-8")) if path.exists() else None
    launch_t = launch_at
    if launch_at is not KEEP_ORIGIN and launch_at is not None:
        try:
            launch_t = parse_time(launch_at).timestamp()
        except (ValueError, TypeError, AttributeError, OverflowError):
            launch_t = None       # a malformed opening has no bearing on the treasury's other figures
    if state and set_origin(state, launch_t):
        write_json(path, state)    # a correction survives even when the independent treasury RPC is down
    if offline:
        return base_of(state, site_treasury)
    head_blk = rpc("eth_getBlockByNumber", ["latest", False])
    head, head_t = int(head_blk["number"], 16), int(head_blk["timestamp"], 16)
    deadline = time.time() + BUDGET_S
    if not state or state.get("block") is None or (head - state["block"] > STALE_BLOCKS and not state.get("catching_up")):
        # from the first day the site's series does not hold (three days back at most), and the 24 hours to the head
        day0 = head_t // 86400 * 86400
        last = (site_treasury or {}).get("dates") or []
        after = int(datetime.strptime(last[-1], "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp()) + 86400 if last else day0
        from_t = min(head_t - 2 * 86400, max(after, day0 - 3 * 86400), day0)
        if launch_t is KEEP_ORIGIN and state and state.get("since"):
            launch_t = state["since"]["t"]
        state = empty_state(from_t)
        first = block_at(from_t, head)
    else:
        first = state["block"] + 1
    rows, upto = inflows(first, head, deadline) if first <= head else ([], head)
    # read whole to the head, or to the last block the hour's budget reached (the state carries on from it next hour)
    state = apply(state, rows, upto, head_t if upto == head else block_ts(upto), launch_t)
    state["catching_up"] = upto < head
    write_json(path, state)
    return base_of(state, site_treasury)
