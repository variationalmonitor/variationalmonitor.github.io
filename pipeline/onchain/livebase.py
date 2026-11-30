"""Today's Protocol Treasury pulls, for the live strip on Overview. Python standard library only.

The strip shows gross revenue for the current UTC day, the accounts that traded in the last 15 minutes, the Protocol
Treasury's balance and the latest spread pulls. The browser reads Arbitrum itself for what happens after the base
written here (site/js/live.js); this module writes that base: every pull of the day up to a block, classified as
aggregate.py does in its step 5b, with the state the browser needs to carry on exactly.

Section 5b in short (findings.md). The treasury takes its share of each spread from the account's settlement pool as
a USDC transfer pool -> treasury. It also sweeps the $0.10 fee charged on each user deposit and withdrawal, later and
as a pull of its own: a pull of exactly k x $0.10 from a pool with at least k fees not yet swept is that sweep, and a
sweep to any fee receiver settles fees. Every other pool -> treasury transfer is a spread pull. A fee is charged on a
pool's Deposited or Withdrawn event whose party is not a Variational system address, and on a Deposited event whose
payer is the onboarding router. Only registered settlement pools count, and zero-value transfers are not in the ledger.

The browser uses the same rule (site/js/live-core.js). It cannot hold the registry, so it asks the chain whether a
source is a registered pool (the factory's getPool of the pool's poolUuid) and charges fees on any emitter of the two
events: an emitter that is not a pool never has a pull counted, so that changes nothing.
"""
import gzip
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402

TRANSFER_FEE = 100_000            # $0.10 in micro-USDC
WINDOW_S = 15 * 60                # accounts that traded: the last 15 minutes
TAPE = 8                          # latest spread pulls kept for the tape
TAPE_MIN_USD = 10                 # of gross revenue: the tape lists pulls this size or larger (26 Nov 2026: 3.1 a minute)
SYSTEM = set(C.SYSTEM)
# fee receivers of step 5b: every system address but the vault, the oracle and the referral reward pool
TARGETS = [a for a in C.SYSTEM if a not in (C.VAULT, C.ORACLE, C.REFERRAL_POOL)]
ORDER = ("tenderly", "arbitrum")  # tenderly first: its logs carry block timestamps, and it allows wider ranges
SPAN = {"transfers": 20_000, "events": 30_000, "factory": 1_000_000}


class Pulls:
    """Step 5b over logs in chain order. fee_due: {pool: fees charged and not yet swept}; is_pool(address) -> bool."""

    def __init__(self, fee_due, is_pool):
        self.fee_due = {a: n for a, n in fee_due.items() if n > 0}
        self.is_pool = is_pool

    def event(self, emitter, deposited, party):
        """A Deposited (deposited=True) or Withdrawn event of `emitter` with its payer or recipient `party`."""
        if party not in SYSTEM or (deposited and party == C.ROUTER_ONBOARD):
            self.fee_due[emitter] = self.fee_due.get(emitter, 0) + 1

    def transfer(self, src, dst, amount):
        """A USDC transfer to a fee receiver: 'spread', 'sweep', or None when it is neither (not from a pool, a zero
        value, or a pull to a receiver other than the treasury)."""
        if amount <= 0 or not self.is_pool(src):
            return None
        due = self.fee_due.get(src, 0)
        k = amount // TRANSFER_FEE if amount % TRANSFER_FEE == 0 else 0
        if k and k <= due:
            if due - k:
                self.fee_due[src] = due - k
            else:
                del self.fee_due[src]
            return "sweep" if dst == C.TREASURY else None
        return "spread" if dst == C.TREASURY else None


def topic_address(topic):
    return "0x" + topic[-40:].lower()


def decode(entry):
    """(block, log index, kind, a, b, amount) of one RPC log: kind 'xfer' (a = from, b = to) or 'dep' / 'wd'
    (a = the emitting pool, b = the party); None for any other log."""
    topics = entry.get("topics") or []
    block, lidx = int(entry["blockNumber"], 16), int(entry["logIndex"], 16)
    t0 = topics[0] if topics else None
    if t0 == C.T_TRANSFER and entry["address"].lower() == C.USDC and len(topics) == 3:
        data = entry.get("data") or "0x"
        return block, lidx, "xfer", topic_address(topics[1]), topic_address(topics[2]), int(data, 16) if len(data) > 2 else 0
    if t0 in (C.T_DEPOSITED, C.T_WITHDRAWN) and len(topics) >= 3:
        return block, lidx, "dep" if t0 == C.T_DEPOSITED else "wd", entry["address"].lower(), topic_address(topics[2]), 0
    return None


def run(pulls, logs):
    """Feed decoded logs in chain order. Returns [(block, log index, pool, micro)] of the spread pulls."""
    out = []
    for block, lidx, kind, a, b, amount in sorted(x for x in (decode(e) for e in logs) if x):
        if kind == "xfer":
            if pulls.transfer(a, b, amount) == "spread":
                out.append((block, lidx, a, amount))
        elif pulls.is_pool(a):
            pulls.event(a, kind == "dep", b)
    return out


# ----------------------------------------------------------------------------- reading the chain
def rpc_any(method, params):
    last = None
    for provider in ORDER:
        try:
            return C.rpc(provider, method, params, timeout=60, tries=4)
        except C.RpcSplit:
            raise
        except C.RpcError as exc:
            last = exc
    raise C.RpcError(str(last))


def get_logs(flt, lo, hi, stream):
    """Every log matching `flt` in [lo, hi], in ranges that halve when a provider refuses one and grow back."""
    out, cur, step = [], lo, SPAN[stream]
    while cur <= hi:
        end = min(hi, cur + step - 1)
        try:
            got = rpc_any("eth_getLogs", [dict(flt, fromBlock=hex(cur), toBlock=hex(end))])
        except C.RpcSplit:
            if end == cur:
                raise C.RpcError("a single block was refused at %d" % cur)
            step = max(1, (end - cur + 1) // 2)
            continue
        for entry in got:
            n = int(entry["blockNumber"], 16)
            if entry.get("removed") or not cur <= n <= end:
                raise C.RpcError("log outside [%d, %d] or removed at %d" % (cur, end, n))
        out += got
        cur = end + 1
        if len(got) < 4000:
            step = min(step * 2, SPAN[stream])
    return out


def transfer_filter():
    return {"address": C.USDC, "topics": [C.T_TRANSFER, None, [C.pad_topic(a) for a in TARGETS]]}


def event_filter():
    return {"topics": [[C.T_DEPOSITED, C.T_WITHDRAWN]]}


def factory_filter():
    return {"address": C.FACTORY, "topics": [C.T_POOL_CREATED]}


def new_pools(logs):
    """Pool addresses of PoolCreated logs (the factory's data layout, as indexer.decode_factory reads it)."""
    out = []
    for entry in logs:
        if entry.get("topics", [None])[0] != C.T_POOL_CREATED:
            continue
        body = entry["data"][2:]
        out.append("0x" + body[64 + 24:128])
    return out


def block_time(n):
    blk = rpc_any("eth_getBlockByNumber", [hex(n), False])
    return int(blk["timestamp"], 16)


def balance_of(address, block):
    data = "0x70a08231" + "0" * 24 + address[2:]
    return int(rpc_any("eth_call", [{"to": C.USDC, "data": data}, hex(block)]), 16)


# ----------------------------------------------------------------------------- the state
def load_state(state_dir):
    """(pool addresses in creation order, fee_due {pool: n}, first block after the state, last complete day)."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import aggregate
    with gzip.open(os.path.join(state_dir, "registry.bin.gz"), "rb") as handle:
        raw = handle.read()
    pools = ["0x" + raw[off:off + 20].hex() for off in range(0, len(raw), 46)]
    st, extra = aggregate.State.load(os.path.join(state_dir, "agg_state.json.gz"))
    if len(st.fee_due) > len(pools):
        raise ValueError("the state holds %d pools, the registry %d" % (len(st.fee_due), len(pools)))
    fee_due = {pools[i]: n for i, n in enumerate(st.fee_due) if n > 0}
    with open(os.path.join(state_dir, "STATE_INFO.json")) as handle:
        info = json.load(handle)
    return pools, fee_due, int(extra["next_block"]), info.get("last_complete_day")


def base(state_dir, share, now=None, log=print, top=None):
    """The base documents (live, live_state) for the current UTC day, or (None, reason)."""
    now = now or time.time()
    today = time.strftime("%Y-%m-%d", time.gmtime(now))
    yesterday = time.strftime("%Y-%m-%d", time.gmtime(now - 86400))
    pools, fee_due, lo, day = load_state(state_dir)
    if day != yesterday:
        return None, "the on-chain state is complete through %s, not %s" % (day, yesterday)
    if top is None:
        head = int(rpc_any("eth_blockNumber", []), 16)
        top = head - 4                               # a second behind the head, so every provider has it
    top_ts = block_time(top)
    if time.strftime("%Y-%m-%d", time.gmtime(top_ts)) != today:
        return None, "block %d is not on %s" % (top, today)
    t0 = time.time()
    created = new_pools(get_logs(factory_filter(), lo, top, "factory"))
    known = set(pools) | set(created)
    transfers = get_logs(transfer_filter(), lo, top, "transfers")
    events = get_logs(event_filter(), lo, top, "events")
    log("live: blocks %d to %d, %d transfers to fee receivers, %d pool events, %d pools created today (%.1fs)"
        % (lo, top, len(transfers), len(events), len(created), time.time() - t0))
    pulls = Pulls(fee_due, known.__contains__)
    spreads = run(pulls, transfers + events)
    total = sum(x[3] for x in spreads)
    # block times of the latest spread pulls: back from the newest block until the window and the tape are covered
    stamped = {int(e["blockNumber"], 16): int(e["blockTimestamp"], 16) for e in transfers if int(e.get("blockTimestamp") or "0x0", 16) > 0}
    times, last = {}, {}
    for block, _, pool, _ in spreads:
        last[pool] = block
    blocks = sorted({x[0] for x in spreads}, reverse=True)
    for i, block in enumerate(blocks):
        times[block] = stamped.get(block) or block_time(block)
        if times[block] < top_ts - WINDOW_S and i >= TAPE:
            break
    window = sorted([[pool[2:], times[b]] for pool, b in last.items() if b in times and times[b] >= top_ts - WINDOW_S], key=lambda x: (-x[1], x[0]))
    big = [x for x in sorted(spreads, reverse=True) if x[3] >= TAPE_MIN_USD * share * 1e6][:TAPE]
    for b in {x[0] for x in big} - set(times):
        times[b] = stamped.get(b) or block_time(b)
    tape = [[b, times[b], pool[2:], amount] for b, _, pool, amount in big]
    treasury = balance_of(C.TREASURY, top)
    stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(top_ts))
    live = {
        "as_of": stamp, "day": today, "block": top, "block_ts": top_ts, "day_first_block": lo, "share": share,
        "spread_pulls": total, "pulls": len(spreads), "gross_revenue": round(total / 1e6 / share, 2),
        "treasury": treasury, "window_s": WINDOW_S, "traded": len(window), "tape": tape,
    }
    state = {"as_of": stamp, "block": top, "window": window,
             "fee_due": {a[2:]: n for a, n in sorted(pulls.fee_due.items())}}
    return (live, state), None


def registry_index(state_dir):
    """{pool: creation index} of a state's registry (tests)."""
    with gzip.open(os.path.join(state_dir, "registry.bin.gz"), "rb") as handle:
        raw = handle.read()
    return {"0x" + raw[off:off + 20].hex(): off // 46 for off in range(0, len(raw), 46)}
