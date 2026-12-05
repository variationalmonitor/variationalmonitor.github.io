// What an address is, from the chain, as the rehearsal reader decides it (preview/rehearsal.py kinds(), vesting(),
// vesting_owners(), codes()): a wallet (no code, or only an EIP-7702 delegation: 0xef0100 and an address), a DEX pool (a
// contract whose token0() or token1() is the token), a vesting contract (OpenZeppelin's VestingWallet: start(),
// duration() and end() answer, start is set and end is start plus duration; its owner() is the beneficiary, and it locks
// tokens until `end`), or another contract. Asked at the latest block, 100 calls to a batch. And the addresses exchanges
// publish themselves (spec 42 rule (a), pipeline/config/exchange_addresses.json), for the token's chain.

export const SEL = { token0: "0x0dfe1681", token1: "0xd21220a7", start: "0xbe9a6555", duration: "0x0fb5a6b4", end: "0xefbe1c1c", owner: "0x8da5cb5b" };
// Uniswap v4's one pool contract, which holds every v4 pool's tokens (the reader's POOL_MANAGER, Ethereum). Another
// chain's is a launch fact (`pools`).
export const POOL_MANAGER = { ethereum: "0x000000000004444c5dc75cb358380d2e3de08a90" };
const lc = (a) => String(a || "").toLowerCase();
const word = (v) => typeof v === "string" && v.length === 66;

export const isWallet = (code) => !code || code.length <= 2 || (lc(code).startsWith("0xef0100") && code.length === 48);

/** {address: {kind: "wallet" | "pool" | "vesting" | "contract", owner?, until?}} for each address. Throws when an
 *  endpoint fails or leaves a code unanswered (the caller tries again later); a call that reverts is an answer (no).
 *  The addresses are taken in their order, 100 at a time, each hundred finished (code, then the contracts' calls, then
 *  the vesting contracts' owners) before the next. `memo` ({kind, code, vest}: Maps): what was looked up, kept by the
 *  caller between calls, so a lookup cut short by `deadline` is not asked again (finding B: the ledger threw its
 *  lookups away when its share of the tick ran out, and each feed began the same lookups again). */
export function kindsMemo() { return { kind: new Map(), code: new Map(), vest: new Map() }; }

export async function kindsOf(rpc, token, addresses, batch = 100, { deadline = null, memo = null, par = 1, first = null } = {}) {
  const t = lc(token).slice(2), m = memo || kindsMemo();
  const list = [...new Set(addresses.map(lc))];
  // (round 13: `par` > 1 splits the addresses across that many endpoints at once, each part asked of its own first)
  // (only endpoints that answered their heads lately, so a slow or down one is not handed a part to hold up)
  const live = rpc.order ? rpc.order().filter((i) => !Array.isArray(rpc.alive) || rpc.alive.includes(i) || i === rpc.at) : [];
  const n = Math.min(par || 1, live.length || 1);
  if (n > 1 && list.filter((a) => !m.kind.has(a)).length > 1) {
    const todo = list.filter((a) => !m.kind.has(a)), size = Math.ceil(todo.length / n), ord = live;
    await Promise.all(Array.from({ length: n }, (_, k) => todo.slice(k * size, (k + 1) * size)).filter((x) => x.length)
      .map((part, k) => kindsOf(rpc, token, part, batch, { deadline, memo: m, par: 1, first: ord[k % ord.length] ?? null })));
    return Object.fromEntries(list.map((a) => [a, m.kind.get(a)]));
  }
  const per = Math.max(1, Math.floor(batch / 5));
  for (let i = 0; i < list.length; i += batch) {
    const chunk = list.slice(i, i + batch).filter((a) => !m.kind.has(a));
    const needCode = chunk.filter((a) => !m.code.has(a));
    if (needCode.length) {
      const codes = await rpc.batch(needCode.map((a) => ["eth_getCode", [a, "latest"]]), { tolerant: true, deadline, first });
      for (let j = 0; j < needCode.length; j++) {
        if (typeof codes[j] !== "string") throw new Error(`no code answered for ${needCode[j]}`);
        m.code.set(needCode[j], isWallet(codes[j]));
      }
    }
    for (const a of chunk) if (m.code.get(a) === true) m.kind.set(a, { kind: "wallet" });
    const contracts = chunk.filter((a) => m.code.get(a) === false && !m.kind.has(a) && !m.vest.has(a));
    for (let k = 0; k < contracts.length; k += per) {
      const part = contracts.slice(k, k + per);
      const calls = part.flatMap((a) => ["token0", "token1", "start", "duration", "end"].map((x) => ["eth_call", [{ to: a, data: SEL[x] }, "latest"]]));
      const got = await rpc.batch(calls, { tolerant: true, deadline, first });
      part.forEach((a, j) => {
        const [t0, t1, s, d, e] = got.slice(j * 5, j * 5 + 5);
        if ([t0, t1].some((v) => word(v) && v.slice(-40).toLowerCase() === t)) m.kind.set(a, { kind: "pool" });
        else if ([s, d, e].every(word) && BigInt(s) > 0n && BigInt(e) === BigInt(s) + BigInt(d)) m.vest.set(a, Number(BigInt(e)));
        else m.kind.set(a, { kind: "contract" });
      });
    }
    const vest = chunk.filter((a) => m.vest.has(a) && !m.kind.has(a));
    for (let k = 0; k < vest.length; k += batch) {
      const part = vest.slice(k, k + batch);
      const got = await rpc.batch(part.map((a) => ["eth_call", [{ to: a, data: SEL.owner }, "latest"]]), { tolerant: true, deadline, first });
      part.forEach((a, j) => { m.kind.set(a, { kind: "vesting", until: m.vest.get(a), owner: word(got[j]) ? "0x" + got[j].slice(-40).toLowerCase() : null }); m.vest.delete(a); });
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
