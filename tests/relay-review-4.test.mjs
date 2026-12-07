// The review's fourth round (of 82289f4, 5 Dec 2026) and the coordinator's deploy items: a block-time request failing in
// a catch-up, two moving endpoints outvoting the right one, the 80% notice. The whole class of faults is
// tests/relay-faults.test.mjs; the endpoints' states, tests/relay-endpoint-states.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LogReader, Rpc, treasuryFilters, treasuryEvents, TRANSFER, TREASURY } from "../relay/chain.js";
import { Relay, factsOf } from "../relay/worker.js";
import { recordedChain } from "./relay-stub.mjs";
import { sqlStorage } from "./relay-sql.mjs";

const h = (n) => "0x" + n.toString(16), pad = (a) => "0x" + "0".repeat(24) + a.slice(2);
const amountWord = n => "0x" + n.toString(16).padStart(64, "0");
const pay = (b) => ({ address: TREASURY.usdc, topics: [TRANSFER, pad("0x" + "11".repeat(20)), pad(TREASURY.address)], data: amountWord(1e6), blockNumber: h(b), blockHash: "0x" + b.toString(16).padStart(64, "0"), logIndex: "0x0",
  transactionHash: "0x" + b.toString(16).padStart(64, "0"), blockTimestamp: "0x0", removed: false });

test("item 1: a block-time request failing in a four-range catch-up loses nothing: the place stays at the last range handed over", async () => {
  const logs = [105, 115, 125, 135].map(pay), chain = recordedChain({ logs, head: 140, headTs: 1796000140, hashes: {} });
  let timesCalls = 0, fail = true;
  const fetchImpl = (u, init) => {
    const b = JSON.parse(init.body), calls = Array.isArray(b) ? b : [b];
    // the block-time request of the second range (block 115's header), on every endpoint, while `fail`
    if (fail && calls.every((c) => c.method === "eth_getBlockByNumber" && c.params[0] !== "latest") && calls.some((c) => c.params[0] === h(115))) { timesCalls++; return Promise.resolve(new Response("busy", { status: 503 })); }
    return chain(u, init);
  };
  const r = new LogReader({ rpc: new Rpc(["https://a.example", "https://b.example"].map((x) => x), { fetchImpl }), filters: treasuryFilters(), from: 100, confirm: 0, span: 10, maxRanges: 4 });
  const got = new Map();
  const hand = (g) => { for (const [k, e] of treasuryEvents(g.logs, TREASURY)) if (k === "tin") got.set(e.block, (got.get(e.block) || 0) + 1); };
  await r.poll({ hand }).catch(() => {});
  assert.equal(r.next, 110, "the place: after the first range only (the review saw it move to 130)");
  assert.deepEqual([...got.keys()], [105]);
  fail = false;
  for (let k = 0; k < 3; k++) await r.poll({ hand });
  assert.deepEqual([105, 115, 125, 135].map((b) => got.get(b)), [1, 1, 1, 1], "every payment once");
});

test("the dormant public Treasury can recover a historical range only after its archive peer agrees", async (t) => {
  const before = 99, ts = 1796000140, hash = pay(before).blockHash;
  const log = { ...pay(105), blockTimestamp: h(ts) };
  const chain = recordedChain({ logs: [log], head: 110, headTs: ts, hashes: {}, times: { [h(before)]: h(ts), [h(110)]: h(ts) } });
  const archive = "arb-one.api.pocket.network";
  let archiveAgrees = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const host = new URL(url).hostname, body = JSON.parse(init.body), requests = [].concat(body);
    if (host === "arb1.arbitrum.io") return new Response("busy", { status: 429 });
    if (host === "arbitrum-one-rpc.publicnode.com" && requests.some(x => x.method === "eth_getLogs")) {
      const reply = requests.map(x => ({ id: x.id, error: { code: -32602, message: "Archive requests require a personal token" } }));
      return Response.json(reply);
    }
    if (host === archive && !archiveAgrees) return new Response("unavailable", { status: 503 });
    return chain(url, init);
  });
  const storage = { get: async () => null, put: async () => {}, getAlarm: async () => 1, setAlarm: async () => {} };
  const ctx = { storage, blockConcurrencyWhile: fn => fn(), getWebSockets: () => [] };
  const relay = new Relay(ctx, {});
  await relay.ready;
  relay.cursors.treasury = { next: before + 1, anchor: { block: before, hash } };
  await relay.arrange(factsOf(null, null), Date.now());

  const ordinary = relay.rpcFor(TREASURY.chain), treasury = relay.treasury.rpc;
  assert.equal(ordinary.urls.some(url => new URL(url).hostname === archive), false);
  assert.equal(treasury.stats.by, ordinary.stats.by);
  assert.equal(treasury.throttled, ordinary.throttled);
  assert.equal(relay.treasuryReadMs(), 6000);
  relay.links.set("active", {});
  assert.equal(relay.treasuryReadMs(), relay.cfg.READ_MS);
  relay.links.clear();
  relay.role = "rehearsal";
  assert.equal(relay.rpcForTreasury(TREASURY.chain), ordinary);
  assert.equal(relay.treasuryReadMs(), relay.cfg.READ_MS);
  relay.role = "live";
  const fixture = new Relay(ctx, { CHAIN_RPC: '{"arbitrum":["https://fixture.example"]}' });
  await fixture.ready;
  assert.equal(fixture.rpcForTreasury(TREASURY.chain), fixture.rpcFor(TREASURY.chain));

  await relay.pollTreasury();
  assert.equal(relay.treasury.reader.next, before + 1);
  assert.equal(relay.hub.heads.treasury, undefined);
  archiveAgrees = true;
  await relay.pollTreasury();
  assert.equal(relay.treasury.reader.next, 111);
  assert.equal(relay.hub.heads.treasury.n, 110);
  const { events } = JSON.parse(relay.hub.state());
  assert.deepEqual(events.filter(([, kind]) => kind === "tin").map(([, , event]) => [event.block, event.usd]), [[105, 1]]);
});

test("item 2: two moving endpoints 300 blocks behind the right one outvote it, and after a minute that is trouble, told with the line", async () => {
  let T = 100000, now = 0;
  const at = (lag) => (u, init) => {
    const calls = [].concat(JSON.parse(init.body));
    const times = Object.fromEntries(calls.filter(c => c.method === "eth_getBlockByNumber" && c.params[0] !== "latest").map(c => [c.params[0], h(1796000000 + Math.floor(Number(c.params[0]) / 4))]));
    return recordedChain({ logs: [], head: T - lag, headTs: 1796000000 + Math.floor((T - lag) / 4), times, hashes: {} })(u, init);
  };
  const ends = [at(0), at(300), at(302)];
  const fetchImpl = (u, init) => ends[+new URL(u).host.match(/e(\d)/)[1]](u, init);
  const r = new LogReader({ rpc: new Rpc(["https://e0.example", "https://e1.example", "https://e2.example"], { fetchImpl }), filters: treasuryFilters(), from: 99000, confirm: 0, span: 7200,
    margin: 240, stuckMs: 60000, clock: () => now });
  const lines = [];
  for (let k = 0; k < 6; k++) { now = k * 20000; await r.poll(); lines.push(r.trouble); T += 80; }
  assert.deepEqual(lines.slice(0, 4), [null, null, null, null], "within its first minute: only in the status");
  assert.match(lines[4], /e0\.example has been more than 240 blocks ahead of e1\.example and e2\.example for 1 min while moving .* 300 blocks behind/);
});

test("item 3: one notice a day when the token figures pass 80% of the day's write budget, with the numbers", async (t) => {
  t.mock.method(console, "log", () => {});
  const d = JSON.parse(readFileSync(new URL("../relay/fixtures/chain/ethereum-edge.json", import.meta.url), "utf8"));
  const [TR, DI] = d.calls[0].res.map((x) => x.result);
  const TIMES = Object.fromEntries(d.calls[1].res.map((x) => [x.result.number, x.result.timestamp]));
  const rpc = new Rpc(["https://a.example"], { fetchImpl: recordedChain({ logs: [...TR, ...DI].map(({ blockTimestamp, ...x }) => x), head: d.to + 2, headTs: 1774960000, times: TIMES, hashes: {} }) });
  const st = sqlStorage(), store = new Map(), sent = [], kv = {};
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => store.set(k, JSON.parse(JSON.stringify(v))), getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {},
    sql: st.sql, transactionSync: st.transactionSync }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const facts = { chain: "ethereum", token: d.token, distributor: d.distributor, decimals: 18, from_block: d.from, token_block: d.from, supply: 1e9, exclude: [], exchange: [], pools: [], vesting: {}, burn: [] };
  const r = new Relay(ctx, { TREASURY: "off", LAUNCH: JSON.stringify(facts), LEDGER_LAG_S: "1", OPS: { get: async (k) => (k in kv ? kv[k] : null) }, WATCH: { send: async (x) => { sent.push(x); return true; } } });
  await r.ready;
  r.rpcs.set("ethereum", rpc);
  await r.arrange(factsOf(r.operator, null), Date.now());
  kv.ledger_rows_day = "4000000";
  await r.readOperator(Date.now());
  const day = new Date().toISOString().slice(0, 10);
  r.ledger.s.rows_day = { day, written: 3200000 }; r.ledger.dayRows = 0;
  await r.feedLedger(Date.now());
  await r.feedLedger(Date.now() + 1000);
  assert.deepEqual(sent.filter((x) => x.includes("80%")), ["The token figures have used 80% of today's write budget (3.2M of 4M); they stop at 100% until 00:00 UTC unless the budget is raised."]);
  assert.notEqual(r.lgc.status, "stopped");
});
