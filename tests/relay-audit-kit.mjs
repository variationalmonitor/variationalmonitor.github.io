// A small stand-in chain and relay object for the outside audit's tests (tests/relay-audit*.test.mjs): a token's
// Transfer logs at blocks the test chooses, served by three JSON-RPC endpoints that are honest unless told otherwise
// (`lie(i, call, result)` rewrites endpoint i's answers), and a Relay on Node's SQLite with its OPS keys and the owner's
// messages in memory. No network: every answer is made here. Not a test file itself.
import { Rpc, TRANSFER } from "../relay/chain.js";
import { Relay, factsOf } from "../relay/worker.js";
import { sqlStorage } from "./relay-sql.mjs";

export const A = (n) => "0x" + n.toString(16).padStart(40, "0");
export const TOKEN = A(0xe0), DIST = A(0xd1), ZERO = A(0), DEAD = "0x000000000000000000000000000000000000dead";
export const ONE = 10n ** 18n;
export const TS0 = 1774900000;
const hex = (n) => "0x" + n.toString(16), pad = (a) => "0x" + "0".repeat(24) + a.slice(2);
export const hashOf = (b, salt = "") => "0x" + (salt + b.toString(16)).padStart(64, "0");

/** A transfer for the chain: block, log index, from, to, whole tokens (or base units with `units`). */
export const tr = (block, index, from, to, tokens, units = false) => ({ block, index, from, to, amount: units ? BigInt(tokens) : BigInt(tokens) * ONE });

/** The chain: `transfers` (tr()), its head `w.head`, block times 12 s apart from TS0, hashes hashOf(b) unless
 *  `w.hashes[b]` says otherwise. `lie(i, method, params, result)` may rewrite endpoint i's answer; `down` a set of
 *  endpoint indices answering 503. */
export function chain(transfers, { head = 100, lie = null, down = new Set(), urls = ["https://e0.example", "https://e1.example", "https://e2.example"], calls = [] } = {}) {
  const w = { head, hashes: {}, transfers, down, calls, heads: null };
  const log = (t) => ({ address: TOKEN, blockNumber: hex(t.block), logIndex: hex(t.index), blockHash: w.hashes[t.block] || hashOf(t.block), removed: false,
    transactionHash: "0x" + (t.block * 1000 + t.index).toString(16).padStart(64, "0"), topics: [TRANSFER, pad(t.from), pad(t.to)], data: "0x" + t.amount.toString(16).padStart(64, "0"),
    blockTimestamp: hex(TS0 + t.block * 12) });
  const headOf = (i) => (w.heads && w.heads[i] !== undefined ? w.heads[i] : w.head);
  const answer = (i, { id, method, params }) => {
    const top = headOf(i);
    let result;
    if (method === "eth_getBlockByNumber") {
      const n = params[0] === "latest" ? top : parseInt(params[0], 16);
      result = n > top ? null : { number: hex(n), timestamp: hex(TS0 + n * 12), hash: w.hashes[n] || hashOf(n), parentHash: w.hashes[n - 1] || hashOf(n - 1) };
    } else if (method === "eth_blockNumber") result = hex(top);
    else if (method === "eth_getLogs") {
      const f = params[0], a = parseInt(f.fromBlock, 16), b = Math.min(parseInt(f.toBlock, 16), top);
      result = String(f.address).toLowerCase() === TOKEN && (!f.topics || !f.topics[0] || f.topics[0] === TRANSFER)
        ? w.transfers.filter((t) => t.block >= a && t.block <= b).sort((x, y) => x.block - y.block || x.index - y.index).map(log) : [];
    } else if (method === "eth_getCode") result = "0x";
    else if (method === "eth_call") return { id, error: { code: 3, message: "execution reverted" } };
    else return { id, error: { code: -32601, message: "no such method" } };
    if (lie) { const r = lie(i, method, params, result); if (r && r.error) return { id, error: r.error }; if (r !== undefined) result = r; }
    return { id, result };
  };
  w.fetchImpl = async (u, init) => {
    const i = urls.indexOf(new URL(u).origin);
    calls.push(i);
    if (w.down.has(i)) return new Response("busy", { status: 503 });
    const body = JSON.parse(init.body), out = Array.isArray(body) ? body.map((x) => answer(i, x)) : answer(i, body);
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  };
  w.rpc = () => new Rpc(urls, { fetchImpl: w.fetchImpl, timeoutMs: 2000 });
  return w;
}

/** A relay object on Node's SQLite over chain `w`: its launch facts `launch` (the operator's KV value, changed with
 *  o.setFacts()), OPS keys `kv`, the owner's messages in `sent`. `o.start()` waits for it and makes it follow the token. */
export function object(w, { launch = {}, kv = {}, env = {}, st = sqlStorage(), store = new Map(), sql = null } = {}) {
  const sent = [];
  const storage = { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => 1,
    setAlarm: async () => {}, deleteAlarm: async () => {}, delete: async (k) => store.delete(k), sql: sql || st.sql, transactionSync: st.transactionSync };
  const ctx = { storage, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  kv.launch = JSON.stringify({ chain: "arbitrum", token: TOKEN, distributor: DIST, decimals: 18, supply: 1000, exclude: [], exchange: [], pools: [], vesting: {}, burn: [], ...launch });
  const r = new Relay(ctx, { TREASURY: "off", OPS: { get: async (k) => (k in kv ? kv[k] : null) }, WATCH: { send: async (text) => { sent.push(text); return true; } },
    LEDGER_LAG_S: "1", ...env });
  const o = { r, st, sent, store, ctx, kv, w,
    facts: () => factsOf(r.operator, null),
    setFacts(more) { kv.launch = JSON.stringify({ ...JSON.parse(kv.launch), ...more }); },
    async start() {
      await r.ready;
      r.rpcs.set("arbitrum", w.rpc());
      await r.readOperator(Date.now());
      await r.arrange(o.facts(), Date.now());
      // the reader's clock stands still unless a test moves it (`o.clock`): the stand-in's head moves only when a test
      // moves it, and the stuck rule must not depend on how fast this machine runs (round 2, item 6)
      if (r.token) r.token.reader.clock = () => o.clock;
      return r;
    },
    clock: Date.now(),
    /** One tick's chain work: the operator's facts read again, the ledger's facts, the chain polled (and so the ledger fed). */
    async step(now = Date.now()) {
      r.next.ops = 0;
      await r.readOperator(now);
      const f = o.facts();
      r.hub.set("launch", f);
      await r.arrange(f, now);
      if (r.token && !r.token.reader.kit) { r.token.reader.clock = () => o.clock; r.token.reader.kit = true; }
      if (r.lgc && r.lgc.rebuild) await r.rebuildLedger(f, now);
      await r.ledgerFacts(f, now);
      if (r.token) await r.pollChain();
      return r;
    },
    /** A new object on the same storage (an eviction, a deploy). */
    again(opts = {}) { return object(w, { launch: JSON.parse(kv.launch), kv, env, st, store, ...opts }); },
  };
  return o;
}
