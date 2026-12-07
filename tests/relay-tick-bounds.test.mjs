// A tick ends within its cadence whatever it waits on (round 2, item 4: the deployed relay's slowest tick took 19,355 ms
// against a 5 s or 20 s cadence). Every call a tick awaits outside the object is made to hang in turn, never answering
// (a fetch until its own abort), and one tick is timed: the OPS keys, the docs, the docs' ERC-20 checks, the token's
// decimals, the treasury's endpoints, the token's endpoints (its reader and the ledger), a venue's socket, Coinbase's
// REST stats, KuCoin's connect token, a message to the owner, the hourly check's balance read and the hourly code
// check. The cadence here is 5 s (the token's, CHAIN_MS, as deployed), the tick's budget 3.5 s (TICK_SPARE_MS 1.5 s); a tick may take
// the budget, a range's block times 500 ms past it, one message's 500 ms, and what a request in flight takes to stop, so
// it is held to the cadence.
// The object's own storage (its saved state, its alarm) is local and not made to hang. Stand-ins only: no network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Relay } from "../relay/worker.js";
import { CHAINS, TRANSFER } from "../relay/chain.js";
import { sqlStorage } from "./relay-sql.mjs";

const DOCS = readFileSync(new URL("../relay/fixtures/docs/llms-excerpt.txt", import.meta.url), "utf8");
const A = (n) => "0x" + n.toString(16).padStart(40, "0"), TOKEN = A(0xe0), DIST = A(0xd1), R1 = A(0x71);
const hex = (n) => "0x" + n.toString(16), pad = (a) => "0x" + "0".repeat(24) + a.slice(2);
const amountWord = n => "0x" + n.toString(16).padStart(64, "0");
const CADENCE = 5000;
const POINTS = ["ops", "docs", "erc20", "decimals", "treasury", "token", "socket", "coinbase", "kucoin", "watch", "check", "code"];

function rig(point, { decimals = true } = {}) {
  const st = sqlStorage(), store = new Map(), sockets = [];
  let hang = null;
  const never = (init) => new Promise((_, no) => { if (init && init.signal) init.signal.addEventListener("abort", () => no(init.signal.reason)); });
  const head = () => 1200 + Math.floor((Date.now() - T0) / 250);
  const T0 = Date.now();
  const rpc = (chain, body) => {
    const one = (q) => {
      const { id, method, params } = q;
      if (method === "eth_getBlockByNumber") { const n = params[0] === "latest" ? head() : parseInt(params[0], 16); return { id, result: n > head() ? null : { number: hex(n), timestamp: hex(1796346960 + n), hash: "0x" + n.toString(16).padStart(64, "0") } }; }
      if (method === "eth_getLogs") {
        const f = params[0], a = parseInt(f.fromBlock, 16), b = Math.min(parseInt(f.toBlock, 16), head());
        const out = [];
        if (chain === "ethereum" && String(f.address).toLowerCase() === TOKEN) for (let k = Math.max(a, 1000); k <= b; k++) {
          out.push({ address: TOKEN, blockNumber: hex(k), logIndex: "0x0", blockHash: "0x" + k.toString(16).padStart(64, "0"), removed: false, blockTimestamp: hex(1796346960 + k),
            transactionHash: "0x" + (k * 7).toString(16).padStart(64, "0"), topics: [TRANSFER, pad(k === 1000 ? A(0) : DIST), pad(k === 1000 ? DIST : R1)], data: amountWord(k === 1000 ? 1e9 : 1) });
        }
        return { id, result: out };
      }
      if (method === "eth_getCode") return { id, result: "0x" };
      if (method === "eth_call" && params[0].data === "0x313ce567") return { id, result: hex(18) };
      if (method === "eth_call") return { id, result: "0x" + "0".repeat(64) };
      return { id, error: { code: -32601, message: "no such method" } };
    };
    return Array.isArray(body) ? body.map(one) : one(body);
  };
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("docs.example")) { if (hang === "docs") return never(init); return new Response(DOCS); }
    if (init.headers && (init.headers.Upgrade || init.headers.upgrade)) { if (hang === "socket") return never(init); return new Response("no", { status: 426 }); }
    if (u.includes("/stats")) { if (hang === "coinbase") return never(init); return new Response("{}", { status: 200 }); }
    if (u.includes("bullet")) { if (hang === "kucoin") return never(init); return new Response("{}", { status: 200 }); }
    const m = u.match(/https:\/\/(\w+)\.rpc\.example/);
    if (m) {
      const body = JSON.parse(init.body), text = init.body;
      if (hang === "treasury" && m[1] === "arbitrum") return never(init);
      if (hang === "token" && m[1] === "ethereum") return never(init);
      if (hang === "erc20" && /0x5e91b40467fb8902c46a7b6cb90482363188d645|0x74bbbb0e7f0bad6938509dd4b556a39a4db1f2cd/i.test(text)) return never(init);
      if (hang === "decimals" && text.includes("0x313ce567")) return never(init);
      if (hang === "check" && text.includes("0x70a08231")) return never(init);
      if (hang === "code" && m[1] === "ethereum" && text.includes("eth_getCode")) return never(init);
      return new Response(JSON.stringify(rpc(m[1], body)), { status: 200 });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const kv = { launch: JSON.stringify({ chain: "ethereum", token: TOKEN, distributor: DIST, ...(decimals ? { decimals: 18 } : {}), from_block: 1000, token_block: 1000, supply: 1e9,
    exclude: [], exchange: [], pools: [], vesting: {}, burn: [], venues: [{ venue: "bybit", symbol: "VARUSDT" }, { venue: "coinbase", symbol: "VAR-USD" }, { venue: "kucoin", symbol: "VAR-USDT" }] }) };
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => 1, setAlarm: async () => {},
    deleteAlarm: async () => {}, delete: async (k) => store.delete(k), sql: st.sql, transactionSync: st.transactionSync },
    blockConcurrencyWhile: (fn) => fn(), acceptWebSocket(ws) { sockets.push(ws); }, getWebSockets: () => sockets };
  const env = { DOCS_URL: "https://docs.example/llms-full.txt", CHAIN_MS: String(CADENCE), TICK_MS: String(CADENCE), IDLE_TICK_MS: String(CADENCE), LEDGER_LAG_S: "1",
    CHAIN_RPC: JSON.stringify(Object.fromEntries(Object.keys(CHAINS).map((k) => [k, [`https://${k}.rpc.example`, `https://${k}.rpc.example/b`]]))),
    OPS: { get: (k) => (hang === "ops" ? new Promise(() => {}) : Promise.resolve(k in kv ? kv[k] : null)) },
    WATCH: { send: (x) => (hang === "watch" ? new Promise(() => {}) : Promise.resolve(true)) } };
  return { ctx, env, fetchImpl, set: (h) => { hang = h; }, store };
}

test("a tick ends within its cadence whatever single call it awaits hangs (12 points), and does the rest of its work", { timeout: 300000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const worst = {};
  for (const point of POINTS) {
    const g = rig(point, { decimals: point !== "decimals" });
    globalThis.fetch = g.fetchImpl;
    const r = new Relay(g.ctx, g.env);
    await r.ready;
    if (point !== "decimals" && point !== "ops") { await r.tick(Date.now()); await r.tick(Date.now()); }        // warmed up: the token followed, the ledger applying
    g.set(point);
    // everything due at once in the timed tick
    r.next = {}; r.docsMeta.read_at = 0; r.checked = {};
    if (point === "watch") r.lgc.rebuild = "rebuild 2026-12-05T20:00Z";                                         // a message in this tick
    for (const l of r.links.values()) { if (l.legs) for (const leg of l.legs) { leg.state = "closed"; leg.retryAt = 0; } l.planRetryAt = 0; l.restNext = 0; l.volAt = -Infinity; l.startedAt = -Infinity; }
    const t0 = performance.now();
    // (raced against twice the cadence, so a tick that never ends fails here instead of holding the run)
    const done = await Promise.race([r.tick(Date.now()).then(() => true), new Promise((ok) => setTimeout(() => ok(false), 2 * CADENCE).unref())]);
    const ms = performance.now() - t0;
    assert.ok(done, `${point}: the tick did not end within twice its cadence`);
    worst[point] = Math.round(ms);
    if (process.env.TICK_DEBUG) process.stdout.write(`# ${point}: ${JSON.stringify({ rest: [...r.links.values()].map((l) => [l.key, l.stats.rest, l.restNext, l.volAt, l.startedAt]), ms: Math.round(ms), cursor: r.ledger && r.ledger.cursor, lg: r.lgc.status, docs: r.docs, treasury: r.treasury && r.treasury.reader.next, token: r.token && r.token.reader.next, links: r.links.size, err: r.ledgerErr, terr: r.token && r.token.err })}\n`);
    assert.ok(ms <= CADENCE, `${point}: the tick took ${Math.round(ms)} ms against a ${CADENCE} ms cadence`);
    assert.ok(r.ticks.n >= 1, `${point}: the tick finished`);
    if (point !== "ops" && point !== "decimals") assert.ok(r.token && r.ledger, `${point}: the token and its ledger followed`);
  }
  process.stdout.write(`# the tick with each call hanging, ms: ${JSON.stringify(worst)}\n`);
});
