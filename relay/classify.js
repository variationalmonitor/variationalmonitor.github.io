// What an address is, from the chain, as the rehearsal reader decides it (preview/rehearsal.py kinds(), vesting(),
// vesting_owners(), codes()): a wallet (no code, or only an EIP-7702 delegation: 0xef0100 and an address), a DEX pool (a
// contract whose token0() or token1() is the token), a vesting contract (OpenZeppelin's VestingWallet: start(),
// duration() and end() answer, start is set and end is start plus duration; its owner() is the beneficiary, and it locks
// tokens until `end`), or another contract. Dependent selectors use the same recent canonical block. And the addresses exchanges
// publish themselves (spec 42 rule (a), pipeline/config/exchange_addresses.json), for the token's chain.

export const SEL = { token0: "0x0dfe1681", token1: "0xd21220a7", start: "0xbe9a6555", duration: "0x0fb5a6b4", end: "0xefbe1c1c", owner: "0x8da5cb5b" };
// Uniswap v4's one pool contract, which holds every v4 pool's tokens (the reader's POOL_MANAGER, Ethereum). Another
// chain's is a launch fact (`pools`).
export const POOL_MANAGER = { ethereum: "0x000000000004444c5dc75cb358380d2e3de08a90" };
const lc = (a) => String(a || "").toLowerCase();
const ABI_WORD = /^0x[0-9a-f]{64}$/i;
const ABI_ADDRESS = /^0x0{24}[0-9a-f]{40}$/i;
const absent = v => v === null || lc(v) === "0x";
const abiAddress = v => absent(v) ? null : typeof v === "string" && ABI_ADDRESS.test(v) ? "0x" + lc(v.slice(-40)) : undefined;
const abiUint = v => absent(v) ? null : typeof v === "string" && ABI_WORD.test(v) ? BigInt(v) : undefined;
const PROBES = [SEL.token0, SEL.token1, SEL.start, SEL.duration, SEL.end, SEL.owner];

export const isWallet = (code) => !code || code.length <= 2 || (lc(code).startsWith("0xef0100") && code.length === 48);

/** {address: {kind: "wallet" | "pool" | "vesting" | "contract", owner?, until?}} for each address. Throws when an
 *  endpoint fails or leaves a needed call unanswered (the caller tries again later); a call that reverts is an answer (no).
 *  Addresses are taken in their order, each chunk's code and contract probes finished before the next. A positive
 *  latest code result identifies a candidate. Its code and dependent selectors are then read at the same pin.
 *  `memo` retains completed addresses between calls. Incomplete dependent probes are retried together. */
export function kindsMemo() { return { kind: new Map(), code: new Map(), retry: new Map(), codeWidths: new Map() }; }

// Keep each incomplete address's peer queue despite changes in the global preference and parallel hints. A failed
// peer goes to the back. A paused peer stays in place and can be tried as soon as its cooldown ends.
function peerBatches(rpc, addresses, first, retry, codeProof) {
  const order = new Map();
  for (const i of [first, ...rpc.order()]) {
    if (i === null) continue;
    const host = rpc.source(i);
    if (!order.has(host)) order.set(host, i);
  }
  const groups = new Map();
  const ordinary = [...order.values()];
  for (const a of addresses) {
    const proven = codeProof?.get(a)?.peer;
    const peers = retry.get(a)?.peers || (proven === undefined || proven === ordinary[0] ? ordinary :
      [proven, ...ordinary.filter(i => rpc.source(i) !== rpc.source(proven))]);
    const i = peers.find(i => !rpc.paused(i));
    if (i === undefined) continue;
    if (!groups.has(i)) groups.set(i, []);
    groups.get(i).push({ a, peers });
  }
  return groups;
}

async function classificationBlock(rpc, blockHash, deadline, first) {
  const hash = blockHash || (await rpc.batch([["eth_getBlockByNumber", ["latest", false]]], { deadline, first }))[0]?.hash;
  if (typeof hash !== "string" || !ABI_WORD.test(hash)) throw new Error("classification needs a canonical block hash");
  return { blockHash: lc(hash), requireCanonical: true };
}

function contractKind(token, [code, token0, token1, start, duration, end, owner]) {
  // The pin may precede deployment. Every dependent result needs contract code at that exact hash.
  if (typeof code !== "string" || isWallet(code)) return;
  const pair = [abiAddress(token0), abiAddress(token1)];
  if (pair.includes(token)) return { kind: "pool" };
  const vest = [start, duration, end].map(abiUint);
  if (pair.includes(undefined) || vest.includes(undefined)) return;
  const [s, d, e] = vest;
  if (!(s > 0n && d !== null && e === s + d)) return { kind: "contract" };
  const account = abiAddress(owner);
  if (account !== undefined && e <= BigInt(Number.MAX_SAFE_INTEGER)) return { kind: "vesting", until: Number(e), owner: account };
}

export async function kindsOf(rpc, token, addresses, batch = 100, { deadline = null, memo = null, par = 1, first = null,
  blockHash = null, pinInitialCode = false, adaptCode = !pinInitialCode, snapshot = {} } = {}) {
  const t = lc(token), m = memo || kindsMemo();
  const list = [...new Set(addresses.map(lc))];
  // (round 13: `par` > 1 splits the addresses across that many endpoints at once, each part asked of its own first)
  // (only endpoints that answered their heads lately, so a slow or down one is not handed a part to hold up)
  const live = rpc.order ? rpc.order().filter((i) => !Array.isArray(rpc.alive) || rpc.alive.includes(i) || i === rpc.at) : [];
  const n = Math.min(par || 1, live.length || 1);
  if (n > 1 && list.filter((a) => !m.kind.has(a)).length > 1) {
    const todo = list.filter((a) => !m.kind.has(a)), size = Math.ceil(todo.length / n), ord = live;
    const done = await Promise.allSettled(Array.from({ length: n }, (_, k) => todo.slice(k * size, (k + 1) * size)).filter((x) => x.length)
      .map((part, k) => kindsOf(rpc, token, part, batch, { deadline, memo: m, par: 1, first: ord[k % ord.length] ?? null, blockHash, pinInitialCode, adaptCode, snapshot })));
    const error = done.find(x => x.status === "rejected");
    if (error) throw error.reason;
    return Object.fromEntries(list.map((a) => [a, m.kind.get(a)]));
  }
  const width = PROBES.length + 1, per = Math.max(1, Math.floor(batch / width));
  const codeProof = pinInitialCode ? new Map() : null;
  const latest = () => (snapshot.tag ||= classificationBlock(rpc, null, deadline, first));
  let last;
  const read = async (i, part, calls, width, accept, rejectedHint = null, narrowCode = false) => {
    if (rpc.paused(i) || rpc.wait(deadline) <= 0) return;
    let values;
    try { values = await rpc.batchAt(i, calls, { deadline, again: false, execution: true }); }
    catch (error) {
      last = error;
      // A blocked wide getCode call contributes no evidence. Use one smaller request on a later invocation,
      // without retrying the same peer here or changing the dependent selector proof.
      if (narrowCode && calls.length > 1 && (error.name === "TimeoutError" ||
          /^(?:HTTP (?:413|429)|timeout|eth_getCode batch width limit)$/.test(error.message))) {
        const max = Math.min(error.max || Infinity, Math.floor(calls.length / 2));
        m.codeWidths.set(rpc.source(i), { max, until: Infinity });
      }
    }
    // A width learned with Retry-After must survive the entire provider pause. Start its expiry only after
    // the peer actually answers a request at the learned width.
    const learned = narrowCode ? m.codeWidths.get(rpc.source(i)) : null;
    if (values && learned?.until === Infinity && calls.length === learned.max) learned.until = Date.now() + 60000;
    part.forEach(({ a, peers }, j) => {
      if (values && accept(a, values.slice(j * width, (j + 1) * width))) return;
      m.retry.set(a, { peers: [...peers.filter(peer => peer !== i), i], rejectedHint: rejectedHint || m.retry.get(a)?.rejectedHint });
    });
  };
  for (let i = 0; i < list.length; i += batch) {
    const chunk = list.slice(i, i + batch).filter((a) => !m.kind.has(a));
    const needCode = chunk.filter((a) => !m.code.has(a));
    for (const [peer, group] of peerBatches(rpc, needCode, first, m.retry)) {
      const learned = adaptCode ? m.codeWidths.get(rpc.source(peer)) : null;
      const part = learned && learned.until > Date.now() ? group.slice(0, learned.max) : group;
      const tag = pinInitialCode ? await latest() : "latest";
      await read(peer, part, part.map(({ a }) => ["eth_getCode", [a, tag]]), 1, (a, [code]) => {
        if (typeof code !== "string") return false;
        // Preserve the ordinary lookup's existing provider preference. Retry queues take precedence over it.
        if (!pinInitialCode) rpc.at = peer;
        const wallet = isWallet(code);
        m.code.set(a, wallet);
        if (codeProof && !wallet) codeProof.set(a, { peer, tag, code });
        return true;
      }, null, adaptCode);
    }
    for (const a of chunk) if (m.code.get(a) === true) m.kind.set(a, { kind: "wallet" });
    const contracts = chunk.filter((a) => m.code.get(a) === false && !m.kind.has(a));
    for (const [peer, group] of peerBatches(rpc, contracts, first, m.retry, codeProof)) {
      for (let k = 0; k < group.length; k += per) {
        if (rpc.paused(peer) || rpc.wait(deadline) <= 0) break;
        const part = group.slice(k, k + per);
        const preferred = blockHash && !part.some(({ a }) => lc(blockHash) === m.retry.get(a)?.rejectedHint) ? blockHash : null;
        const tag = preferred ? await classificationBlock(rpc, preferred, deadline, first) : await latest();
        // The hourly pass may already have read code at this exact hash and peer in this feed.
        const reuse = part.every(({ a }) => codeProof?.get(a)?.peer === peer && codeProof.get(a).tag.blockHash === tag.blockHash);
        const calls = part.flatMap(({ a }) => [
          ...(reuse ? [] : [["eth_getCode", [a, tag]]]),
          ...PROBES.map(data => ["eth_call", [{ to: a, data }, tag]])
        ]);
        await read(peer, part, calls, reuse ? PROBES.length : width, (a, values) => {
          const pinned = reuse ? [codeProof.get(a).code, ...values] : values;
          const currentWallet = pinInitialCode && !preferred && typeof pinned[0] === "string" && isWallet(pinned[0]);
          const kind = currentWallet ? { kind: "wallet" } : contractKind(t, pinned);
          if (!kind) return false;
          m.kind.set(a, kind);
          return true;
        }, preferred && tag.blockHash);
      }
    }
    for (const a of chunk) if (m.kind.has(a)) m.retry.delete(a);
    if (chunk.some((a) => !m.kind.has(a))) {
      throw new Error(last ? `classification calls remain unresolved: ${last.message}` : "classification calls remain unresolved");
    }
  }
  return Object.fromEntries(list.map((a) => [a, m.kind.get(a)]));
}

/** Each exchange's published addresses on `chain`: its per-address entries and its bulk lists (an archive's addresses
 *  for one chain and one label, tools/exchange_archives.py), each read from the exchange's own page or file
 *  (an https source; Ethereum is also written "eth"). {exchange: {addresses: Set, snapshots: [dates], sources: [urls]}}. */
function byExchange(doc, chain) {
  const names = chain === "ethereum" ? ["ethereum", "eth"] : [lc(chain)];
  const ok = (x) => names.includes(lc(x.chain)) && String(x.source || "").startsWith("https://");
  const out = {};
  for (const [ex, e] of Object.entries((doc && doc.exchanges) || {})) {
    const got = { addresses: new Set(), snapshots: new Set(), sources: new Set() };
    for (const a of e.addresses || []) if (ok(a)) { got.addresses.add(lc(a.address)); got.sources.add(a.source); }
    for (const l of e.lists || []) if (ok(l)) { for (const a of l.addresses || []) got.addresses.add(lc(a)); got.sources.add(l.source); if (l.snapshot) got.snapshots.add(l.snapshot); }
    if (got.addresses.size) out[ex] = got;
  }
  return out;
}

/** The addresses exchanges publish themselves on `chain` (the reader's exchange_addresses()), sorted. */
export function publishedOn(doc, chain) {
  const out = new Set();
  for (const e of Object.values(byExchange(doc, chain))) for (const a of e.addresses) out.add(a);
  return [...out].sort();
}

/** Which exchanges' published addresses count on `chain`, for the page's coverage line (made from the config, never
 *  typed): [{exchange, addresses (how many), snapshot (the archive's date, null for addresses read from a page)}], the
 *  exchange with the most first. */
export function publishersOn(doc, chain) {
  return Object.entries(byExchange(doc, chain))
    .map(([exchange, e]) => ({ exchange, addresses: e.addresses.size, snapshot: [...e.snapshots].sort().pop() || null }))
    .sort((x, y) => y.addresses - x.addresses || (x.exchange < y.exchange ? -1 : 1));
}
