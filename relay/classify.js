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
export function kindsMemo() { return { kind: new Map(), code: new Map(), retry: new Map(), codeWidths: new Map(), probeWidths: new Map(), codeThrottles: new Set() }; }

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
  // A multi-batch ledger read uses smaller, shared lanes once multiple independent sources have asked it to back off.
  // Its retry queues can converge on one source, so those lanes allow one in-flight request per source.
  const bulk = !!snapshot.bulk || (par > 1 && (rpc.urls?.length ?? 0) > 1 && deadline !== null && !pinInitialCode && list.length > batch);
  if (bulk) snapshot.bulk = true;
  const bounded = !!snapshot.active || (bulk && m.codeThrottles.size > 1);
  if (bounded) snapshot.active ||= new Set();
  const live = rpc.order ? rpc.order().filter((i) => !Array.isArray(rpc.alive) || rpc.alive.includes(i) || i === rpc.at) : [];
  const sources = new Set();
  const parallel = bounded ? live.filter(i => {
    const source = rpc.source(i);
    if (rpc.paused(i) || sources.has(source)) return false;
    sources.add(source);
    return true;
  }) : live;
  const n = Math.min(par || 1, parallel.length || 1);
  if (n > 1 && list.filter((a) => !m.kind.has(a)).length > 1) {
    const todo = list.filter((a) => !m.kind.has(a)), size = Math.ceil(todo.length / n), ord = parallel;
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
  const read = async (i, part, calls, width, accept, rejectedHint = null, widths = null, codeOnly = false) => {
    const window = rpc.wait(deadline);
    if (rpc.paused(i) || window <= 0) return;
    const provider = rpc.source(i), learned = widths?.get(provider);
    // The unfinished addresses stay in the caller's memo and can be tried on the next feed.
    if (snapshot.active?.has(provider)) return;
    snapshot.active?.add(provider);
    let values, narrowed = false;
    try { values = await rpc.batchAt(i, calls, { deadline, again: false, execution: true }); }
    catch (error) {
      last = error;
      // Narrow failed batches on a later invocation. Count complete address bundles so that the contract code,
      // selectors and owner still come from one canonical block and source.
      if (codeOnly) rpc.rememberCodeLimit?.(i, error.max);
      if (codeOnly && bulk && error.throttled) m.codeThrottles.add(provider);
      const timed = error.name === "TimeoutError" || error.message === "timeout";
      const widthEvidence = /^(?:HTTP (?:413|429)|classification batch width limit)$/.test(error.message) ||
        (timed && (deadline === null || window >= Math.min(300, rpc.timeoutMs)));
      if (widths && widthEvidence && (part.length > 1 || Number.isSafeInteger(error.max))) {
        const cap = Math.min(learned?.cap ?? Infinity, Number.isSafeInteger(error.max) ? Math.max(1, Math.floor(error.max / width)) : Infinity);
        // A transient refusal during a multi-batch read does not establish a hard width cap.
        const factor = bounded && !Number.isSafeInteger(error.max) ? 0.75 : 0.5;
        const max = Math.max(1, Math.min(cap, Math.floor(part.length * factor)));
        widths.set(provider, { max, cap, paced: bounded,
          until: Infinity, successes: 0 });
        narrowed = true;
      }
    } finally { snapshot.active?.delete(provider); }
    // A width learned with Retry-After must survive the entire provider pause. Start its expiry only after
    // the peer actually answers a request at the learned width.
    let accepted = 0;
    part.forEach(({ a, peers }, j) => {
      if (values && accept(a, values.slice(j * width, (j + 1) * width))) { accepted++; return; }
      m.retry.set(a, { peers: [...peers.filter(peer => peer !== i), i], rejectedHint: rejectedHint || m.retry.get(a)?.rejectedHint });
    });
    if (values && learned && part.length === learned.max) {
      if (learned.until === Infinity) learned.until = Date.now() + 60000;
      // A healthy smaller code read should not leave a recovered wallet source at one address for a minute.
      // Increase only after fully answered reads, at the next existing request slot and below an advertised cap.
      if (widths === m.codeWidths && accepted === part.length && ++learned.successes >= 2) {
        learned.max = Math.min(batch, learned.cap, learned.max + (bounded ? 1 : Math.max(1, Math.ceil(learned.max / 2))));
        learned.successes = 0;
      }
    }
    return narrowed;
  };
  for (let i = 0; i < list.length; i += batch) {
    const chunk = list.slice(i, i + batch).filter((a) => !m.kind.has(a));
    const needCode = chunk.filter((a) => !m.code.has(a));
    for (const [peer, group] of peerBatches(rpc, needCode, first, m.retry)) {
      const provider = rpc.source(peer);
      // Probe a small fraction of the requested width on a fresh source. A healthy source grows gradually;
      // a long catch-up never jumps back to full width solely because a minute passed.
      const previous = m.codeWidths.get(provider);
      if (bounded && !previous?.paced) {
        const cap = previous?.cap ?? Infinity, max = Math.min(previous?.max ?? Infinity, Math.ceil(Math.sqrt(batch)));
        m.codeWidths.set(provider, { max, cap, paced: true, until: Infinity, successes: 0 });
      }
      const learned = adaptCode || bounded ? m.codeWidths.get(provider) : null;
      const learnedMax = learned && (bounded || learned.until > Date.now()) ? learned.max : Infinity;
      const part = group.slice(0, Math.min(learnedMax, rpc.codeBatchLimit?.(peer) ?? Infinity));
      const tag = pinInitialCode ? await latest() : "latest";
      await read(peer, part, part.map(({ a }) => ["eth_getCode", [a, tag]]), 1, (a, [code]) => {
        if (typeof code !== "string") return false;
        // Preserve the ordinary lookup's existing provider preference. Retry queues take precedence over it.
        if (!pinInitialCode) rpc.at = peer;
        const wallet = isWallet(code);
        m.code.set(a, wallet);
        if (codeProof && !wallet) codeProof.set(a, { peer, tag, code });
        return true;
      }, null, adaptCode || bounded ? m.codeWidths : null, true);
    }
    for (const a of chunk) if (m.code.get(a) === true) m.kind.set(a, { kind: "wallet" });
    const contracts = chunk.filter((a) => m.code.get(a) === false && !m.kind.has(a));
    for (const [peer, group] of peerBatches(rpc, contracts, first, m.retry, codeProof)) {
      const learned = m.probeWidths.get(rpc.source(peer));
      const stride = Math.min(per, learned ? (learned.until > Date.now() ? learned.max : learned.cap) : per);
      // Never spend more RPC batches on narrow probes than this lane's configured full-size grouping permits.
      for (let k = 0; k < group.length && k / stride < Math.ceil(group.length / per); k += stride) {
        if (rpc.paused(peer) || rpc.wait(deadline) <= 0) break;
        const part = group.slice(k, k + stride);
        const preferred = blockHash && !part.some(({ a }) => lc(blockHash) === m.retry.get(a)?.rejectedHint) ? blockHash : null;
        const tag = preferred ? await classificationBlock(rpc, preferred, deadline, first) : await latest();
        // The hourly pass may already have read code at this exact hash and peer in this feed.
        const reuse = part.every(({ a }) => codeProof?.get(a)?.peer === peer && codeProof.get(a).tag.blockHash === tag.blockHash);
        const calls = part.flatMap(({ a }) => [
          ...(reuse ? [] : [["eth_getCode", [a, tag]]]),
          ...PROBES.map(data => ["eth_call", [{ to: a, data }, tag]])
        ]);
        const narrowed = await read(peer, part, calls, reuse ? PROBES.length : width, (a, values) => {
          const pinned = reuse ? [codeProof.get(a).code, ...values] : values;
          const currentWallet = pinInitialCode && !preferred && typeof pinned[0] === "string" && isWallet(pinned[0]);
          const kind = currentWallet ? { kind: "wallet" } : contractKind(t, pinned);
          if (!kind) return false;
          m.kind.set(a, kind);
          return true;
        }, preferred && tag.blockHash, m.probeWidths);
        if (narrowed) break;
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
