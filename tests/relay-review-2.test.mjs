// The review's second round on relay4 (5 Dec 2026, of 7d88ec6): the two stalls the first round's fixes opened (A, B),
// what stayed open of items 3, 4, 7 and 8, and the tests the reviewer found missing. Each test fails on 3a1aead, the
// commit the round started from (item 8's on 7e78104, by its behaviour). No live endpoint is called; stand-ins only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LogReader, Rpc, tokenFilters, tokenEvents, treasuryFilters, treasuryEvents, TRANSFER, TREASURY } from "../relay/chain.js";
import worker, { Relay, factsOf } from "../relay/worker.js";
import * as workerModule from "../relay/worker.js";
import { recordedChain } from "./relay-stub.mjs";
import { sqlStorage } from "./relay-sql.mjs";

const forgetWalletLimits = workerModule.forgetWalletLimits || (() => {});
const h = (n) => "0x" + n.toString(16), pad = (a) => "0x" + "0".repeat(24) + a.slice(2);
const amountWord = n => "0x" + n.toString(16).padStart(64, "0");
const A = (n) => "0x" + n.toString(16).padStart(40, "0");
const quiet = (t) => t.mock.method(console, "log", () => {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = 1796000000;

/** Three endpoints whose heads the test moves: endpoint i answers as a chain at heads[i] (logs, headers and block
 *  hashes only up to it). */
function threeEndpoints(logs, heads, { delay = 0, code = {} } = {}) {
  const fetchImpl = async (u, init) => {
    if (delay) await sleep(delay);
    const i = +new URL(u).host.match(/e(\d)/)[1];
    const calls = [].concat(JSON.parse(init.body));
    const times = Object.fromEntries(calls.filter(c => c.method === "eth_getBlockByNumber" && c.params[0] !== "latest").map(c => [c.params[0], h(T0 + Number(c.params[0]))]));
    return recordedChain({ logs: logs.map(l => ({ ...l, blockHash: l.blockHash || "0x" + Number(l.blockNumber).toString(16).padStart(64, "0") })), head: heads[i], headTs: T0 + heads[i], times, hashes: {}, code })(u, init);
  };
  return new Rpc(heads.map((_, i) => `https://e${i}.example`), { fetchImpl });
}

/** Moves the chain one poll on: the leader `perPoll` blocks, the second 1..K-1 behind it, the third K behind, never two
 *  at the same block; `order` says which endpoint is which. */
function advance(heads, perPoll, K, p, order) {
  const lead = Math.max(...heads) + perPoll, d = 1 + ((p * 7) % (K - 1));
  heads[order[0]] = lead; heads[order[1]] = lead - d; heads[order[2]] = lead - K;
}
const orderAt = (p) => (p < 10 ? [0, 1, 2] : [p % 3, (p + 1) % 3, (p + 2) % 3]);     // the followed endpoint leads first, then each in turn

test("finding A: three endpoints up to K = 10 blocks apart, never at one block, the followed one leading: the treasury reader moves every poll and each payment in the newest block comes once, one poll later at most", async () => {
  const K = 10, P = 20, perPoll = P * 4;                     // Arbitrum: four blocks a second; the treasury read every 20 s
  const heads = [1000, 997, 990], logs = [];
  const rpc = threeEndpoints(logs, heads);
  const r = new LogReader({ rpc, filters: treasuryFilters(), from: 980, confirm: 0, span: 7200 });
  const made = new Map(), got = new Map();
  let last = r.next;
  for (let p = 0; p < 30; p++) {
    const b = Math.max(...heads);                              // a payment in the newest block anywhere
    logs.push({ address: TREASURY.usdc, topics: [TRANSFER, pad(A(0x11)), pad(TREASURY.address)], data: amountWord(1e6), blockNumber: h(b), logIndex: "0x0",
      transactionHash: "0x" + b.toString(16).padStart(64, "0"), blockTimestamp: h(T0 + b), removed: false });
    made.set(b, p);
    const out = await r.poll();
    for (const [kind, e] of treasuryEvents(out.logs)) if (kind === "tin") got.set(e.block, [...(got.get(e.block) || []), p]);
    assert.ok(r.next > last, `poll ${p}: the reader moved (heads ${heads.join(", ")})`);
    last = r.next;
    advance(heads, perPoll, K, p, orderAt(p));
  }
  for (const [b, p] of made) {
    if (p === 29) continue;                                    // the last poll's payment comes with the next
    assert.equal((got.get(b) || []).length, 1, `the payment in block ${b} once`);
    assert.ok(got.get(b)[0] - p <= 1, `block ${b}: at most one poll (${P} s) late`);
  }
});

test("finding A: the token's reader, with blocks held back, moves every poll the same way", async () => {
  const K = 10, perPoll = 20, heads = [500, 496, 490], logs = [], token = A(0xe0), dist = A(0xd1);
  const r = new LogReader({ rpc: threeEndpoints(logs, heads), filters: tokenFilters({ token, distributor: dist }), from: 480, confirm: 2, span: 2000 });
  const made = new Map(), got = new Map();
  for (let p = 0; p < 20; p++) {
    const b = Math.max(...heads);
    logs.push({ address: token, topics: [TRANSFER, pad(A(1)), pad(A(1000 + p))], data: amountWord(5), blockNumber: h(b), logIndex: "0x0", transactionHash: "0x" + b.toString(16).padStart(64, "0"),
      blockTimestamp: h(T0 + b), removed: false });
    made.set(b, p);
    const before = r.next, out = await r.poll();
    for (const [, e] of tokenEvents(out.logs, { token, decimals: 0 })) got.set(e.block, [...(got.get(e.block) || []), p]);
    assert.ok(r.next > before, `poll ${p}: moved`);
    assert.ok(r.next - 1 <= [...heads].sort((x, y) => y - x)[1] - 2, "never past the second head less the two held back");
    advance(heads, perPoll, K, p, orderAt(p));
  }
  for (const [b, p] of made) if (p < 19) { assert.equal(got.get(b).length, 1); assert.ok(got.get(b)[0] - p <= 1); }
});

function relayOn(rpc, chain, facts, env = {}) {
  const st = sqlStorage(), store = new Map(), sent = [], kv = {};
  let alarm = 1;
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); ctx.puts = (ctx.puts || 0) + 1; },
    getAlarm: async () => alarm, setAlarm: async (a) => { alarm = a; }, deleteAlarm: async () => { alarm = null; }, sql: st.sql, transactionSync: st.transactionSync },
  blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const mk = () => new Relay(ctx, { TREASURY: "off", LAUNCH: JSON.stringify(facts), OPS: { get: async (k) => (k in kv ? kv[k] : null) }, WATCH: { send: async (x) => { sent.push(x); return true; } }, ...env });
  return {
    st, store, sent, kv, ctx, mk, setAlarm: (a) => { alarm = a; }, getAlarm: () => alarm,
    async start(r = mk()) { await r.ready; r.rpcs.set(chain, rpc); await r.arrange(factsOf(r.operator, null), Date.now()); return r; },
  };
}

test("finding A: the ledger agrees on every range the reader reads and keeps up within the same poll", async (t) => {
  quiet(t);
  const K = 10, heads = [1000, 996, 990], logs = [], token = A(0xe0), dist = A(0xd1);
  logs.push({ address: token, topics: [TRANSFER, pad(A(0)), pad(dist)], data: amountWord(1000000), blockNumber: h(985), logIndex: "0x0", transactionHash: "0x" + "1".padStart(64, "0"), blockTimestamp: h(T0 + 985), removed: false });
  const o = relayOn(threeEndpoints(logs, heads), "arbitrum", { chain: "arbitrum", token, distributor: dist, decimals: 0, from_block: 980, token_block: 980, supply: 1000000,
    exclude: [], exchange: [], pools: [], vesting: {}, burn: [] });
  const r = await o.start();
  for (let p = 0; p < 15; p++) {
    const b = Math.max(...heads);
    logs.push({ address: token, topics: [TRANSFER, pad(dist), pad(A(2000 + p))], data: amountWord(10), blockNumber: h(b), logIndex: "0x0", transactionHash: "0x" + b.toString(16).padStart(64, "0"),
      blockTimestamp: h(T0 + b), removed: false });
    const before = r.ledger.cursor;
    await r.pollChain();
    assert.ok(r.token.ok, `poll ${p}: ${r.token.err}`);
    assert.equal(r.ledger.cursor, r.token.reader.next - 1, `poll ${p}: the ledger at the reader's block (${r.ledgerErr})`);
    if (p > 0) assert.ok(r.ledger.cursor > before, `poll ${p}: the ledger moved`);
    advance(heads, 80, K, p, orderAt(p));
  }
  assert.equal(r.ledger.exact().genesis.recipients, 14, "every claim but the newest poll's");
});

test("finding B: lookups cut short by the ledger's share of a tick are kept, and the cursor moves in every feed", async (t) => {
  quiet(t);
  // one range bringing 500 new addresses (the distributor and 499 recipients, one in five a contract: exactly the
  // LEDGER_KINDS a range may look up, so it is not cut), each request answered in 250 ms: ten requests, 2.5 s of lookups
  // against the ledger's 1.5 s a tick
  const token = A(0xe0), dist = A(0xd1), logs = [], code = {};
  logs.push({ address: token, topics: [TRANSFER, pad(A(0)), pad(dist)], data: amountWord(1000000), blockNumber: h(101), logIndex: "0x0", transactionHash: "0x" + "1".padStart(64, "0"), blockTimestamp: h(T0), removed: false });
  for (let k = 0; k < 499; k++) {
    const to = A(0x10000 + k), b = 110 + Math.floor(k / 10);
    if (k % 5 === 4) code[to] = {};
    logs.push({ address: token, topics: [TRANSFER, pad(dist), pad(to)], data: amountWord(10), blockNumber: h(b), logIndex: h(k % 10), transactionHash: "0x" + (1000 + k).toString(16).padStart(64, "0"),
      blockTimestamp: h(T0 + b), removed: false });
  }
  const heads = [170, 170];
  const o = relayOn(threeEndpoints(logs, heads, { delay: 250, code }), "arbitrum", { chain: "arbitrum", token, distributor: dist, decimals: 0, from_block: 100, token_block: 100, supply: 1000000,
    exclude: [], exchange: [], pools: [], vesting: {}, burn: [] });
  const r = await o.start();
  r.token.reader.span = r.token.reader.maxSpan = 7200;
  // the reader reads the whole range once; its first feed starts here
  await r.pollChain();
  const cursors = [r.ledger.cursor];
  for (let f = 0; f < 10 && r.ledger.cursor < 170; f++) {
    await r.feedLedger(Date.now());
    cursors.push(r.ledger.cursor);
  }
  assert.equal(r.ledger.cursor, 170, `applied within ten feeds: ${cursors.join(" ")}`);
  for (let i = 1; i < cursors.length; i++) assert.ok(cursors[i] > cursors[i - 1], `feed ${i} moved the cursor: ${cursors.join(" ")}`);
  assert.equal(r.ledger.exact().genesis.recipients, 499);
});

test("item 3: the clock comes back with no venues (the runtime's retry, any request), the day's rows survive a restart, a new day or a new OPS value lifts a budget stop, and each stop is told", async (t) => {
  quiet(t);
  const d = JSON.parse(readFileSync(new URL("../relay/fixtures/chain/ethereum-edge.json", import.meta.url), "utf8"));
  const [TR, DI] = d.calls[0].res.map((x) => x.result);
  const TIMES = Object.fromEntries(d.calls[1].res.map((x) => [x.result.number, x.result.timestamp]));
  const LOGS = [...TR, ...DI].map(({ blockTimestamp, ...x }) => x);
  const rpc = new Rpc(["https://a.example"], { fetchImpl: recordedChain({ logs: LOGS, head: d.to + 2, headTs: 1774960000, times: TIMES, hashes: {} }) });
  const facts = { chain: "ethereum", token: d.token, distributor: d.distributor, decimals: 18, from_block: d.from, token_block: d.from, supply: 1e9, exclude: [], exchange: [], pools: [], vesting: {}, burn: [] };
  const o = relayOn(rpc, "ethereum", facts, { LEDGER_ROWS_DAY: "150", LEDGER_LAG_S: "1" });
  // (a) no venues open: a refused arming makes the alarm handler throw (the runtime runs it again); a request sets it
  let refuse = true;
  o.ctx.storage.setAlarm = async (a) => { if (refuse) throw new Error("SQLITE_FULL"); o.setAlarm(a); };
  o.setAlarm(null);
  const r1 = await o.start();
  assert.equal(r1.links.size, 0, "before the venues open");
  r1.tick = async () => {};
  await assert.rejects(r1.alarm(), /could not be set/);
  refuse = false;
  await r1.fetch(new Request("https://relay/state"));
  assert.ok(o.getAlarm() > Date.now(), "a request set the clock again");
  delete r1.tick;
  // (b) the ledger spends its 150 rows, the object restarts, and the count carries on from storage
  r1.token.reader.span = r1.token.reader.maxSpan = 1; r1.token.reader.maxRanges = 1;
  let polls = 0;
  while (r1.lgc.status !== "stopped" && polls++ < 40) await r1.pollChain();
  assert.equal(r1.lgc.status, "stopped");
  const day = new Date().toISOString().slice(0, 10), spent = r1.rowsSpent(r1.ledger, day);
  assert.ok(spent >= 150);
  await r1.save(Date.now());
  const r2 = await o.start(o.mk());
  // (all but the saved state's own row, which is counted after the state is written)
  assert.ok(Math.abs(r2.rowsSpent(r2.ledger, day) - spent) <= 1, `the day's rows survive the restart: ${spent} before, ${r2.rowsSpent(r2.ledger, day)} after`);
  const at = r2.ledger.cursor;
  await r2.pollChain();
  assert.equal(r2.ledger.cursor, at, "still stopped after the restart");
  assert.equal(o.sent.filter((x) => x.includes("rows written today is spent")).length, 1, "told once");
  // (d) the operator raises the day's budget in OPS: it carries on at once and the owner hears it is back
  o.kv.ledger_rows_day = String(spent + 100);
  await r2.readOperator(Date.now());
  await r2.pollChain();
  assert.ok(r2.ledger.cursor > at, "a higher budget lifts the stop");
  assert.equal(o.sent.filter((x) => x.includes("applying again")).length, 1);
  // spent again (an hour later, past the alerts' half-hour cooldown); a new value of the `ledger` key lifts it for the
  // rest of the day
  const later = () => { for (const k of Object.keys(r2.alerts.sent)) r2.alerts.sent[k] -= 3600e3; r2.alerts.win.start -= 3600e3; };
  later();
  polls = 0;
  while (r2.lgc.status !== "stopped" && polls++ < 40) await r2.pollChain();
  assert.equal(r2.lgc.status, "stopped");
  assert.equal(o.sent.filter((x) => x.includes("rows written today is spent")).length, 2, "the second stop is told too");
  o.kv.ledger = "on 2";
  await r2.readOperator(Date.now());
  await r2.pollChain();
  assert.notEqual(r2.lgc.status, "stopped", "lifted for the rest of the day by a new `ledger` value");
  // (c) a stop, the next UTC day it carries on and is back, and a later stop on that day is told again (the chain's
  // five blocks are applied by now, so the day's count is set by hand)
  r2.lgc.rows_lift = null; delete o.kv.ledger_rows_day;
  await r2.readOperator(Date.now());
  const msgs = (w) => o.sent.filter((x) => x.includes(w)).length, told = msgs("rows written today is spent");
  later();
  r2.ledger.s.rows_day = { day: new Date().toISOString().slice(0, 10), written: 10000 }; r2.ledger.dayRows = 0;
  await r2.feedLedger(Date.now());
  assert.equal(r2.lgc.status, "stopped");
  assert.equal(msgs("rows written today is spent"), told + 1);
  const tomorrow = Date.now() + 86400e3, nextDay = new Date(tomorrow).toISOString().slice(0, 10), backs = msgs("applying again");
  r2.ledger.s.rows_day = { day: nextDay, written: 10 }; r2.ledger.dayRows = 0;
  await r2.feedLedger(tomorrow);
  assert.notEqual(r2.lgc.status, "stopped");
  assert.equal(msgs("applying again"), backs + 1, "back on the new day");
  assert.equal(r2.lgc.told, false, "the flag is down");
  r2.ledger.s.rows_day = { day: nextDay, written: 10000 };
  await r2.feedLedger(tomorrow + 1000);
  assert.equal(r2.lgc.status, "stopped");
  assert.equal(msgs("rows written today is spent"), told + 2, "a later stop on the new day is told");
  // and with a token followed but no venues, the state is saved every SAVE_MS, not every 5 s tick
  o.ctx.puts = 0;
  r2.lastSave = Date.now();
  const n0 = Date.now();
  for (let k = 1; k <= 6; k++) await r2.tick(n0 + k * 5000).catch(() => {});
  assert.ok(o.ctx.puts <= 2, `saved ${o.ctx.puts} times in 30 s`);
});

test("item 7: the caller is checked first and an IPv6 caller is its /64, so one caller rotating addresses cannot shut others out; a shared IPv4 address is allowed more", async () => {
  forgetWalletLimits();
  let reached = 0;
  const env = { RELAY: { idFromName: (n) => n, get: () => ({ fetch: async () => { reached++; return new Response('{"row":[]}', { status: 200 }); } }) } };
  const ask = (ip, n) => worker.fetch(new Request(`https://varmonitor.xyz/live/wallet/0x${String(n).padStart(40, "0")}`, { headers: { "CF-Connecting-IP": ip } }), env, { waitUntil() {} });
  // one caller cycling through 40 addresses of its own /64 within a second
  const mine = [];
  for (let i = 0; i < 40; i++) mine.push((await ask(`2001:db8:abcd:12:${(i + 1).toString(16)}::1`, i)).status);
  assert.equal(mine.filter((s) => s === 200).length, 10, "ten for the whole /64");
  // someone else in the same second is still served
  assert.equal((await ask("2001:db8:ffff:1::1", 500)).status, 200);
  assert.equal((await ask("198.51.100.20", 501)).status, 200);
  // a carrier's shared IPv4 address: thirty in ten seconds for everyone behind it, then a wait in seconds
  forgetWalletLimits();
  const shared = [];
  for (let i = 0; i < 31; i++) { if (i === 18) await sleep(1000); shared.push(await ask("203.0.113.9", 600 + i)); }
  assert.equal(shared.filter((x) => x.status === 200).length, 30);
  assert.equal(shared[30].status, 429);
  assert.ok(+shared[30].headers.get("Retry-After") >= 1);
  forgetWalletLimits();
});

test("item 8: a storm of N readers reconnecting through snap=edge never counts more than N", async () => {
  const open = new Set();
  class Sock {
    constructor() { this.peer = null; this.sent = []; this.closed = null; }
    send(x) { this.sent.push(x); }
    close(code) { if (this.closed !== null) return; this.closed = code; open.delete(this); open.delete(this.peer); }
    accept() {}
  }
  const OrigResponse = globalThis.Response, hadPair = "WebSocketPair" in globalThis;
  globalThis.WebSocketPair = function () { const a = new Sock(), b = new Sock(); a.peer = b; b.peer = a; this[0] = a; this[1] = b; };
  globalThis.Response = class extends OrigResponse {
    constructor(body, init = {}) {
      if (init && init.status === 101) { super(null, { status: 200 }); Object.defineProperty(this, "status", { value: 101 }); this.webSocket = init.webSocket; } else super(body, init);
    }
  };
  try {
    const store = new Map();
    const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => store.set(k, v), getAlarm: async () => Date.now() + 5000, setAlarm: async () => {}, deleteAlarm: async () => {} },
      blockConcurrencyWhile: (fn) => fn(), acceptWebSocket: (ws) => open.add(ws), getWebSockets: () => [...open] };
    const r = new Relay(ctx, { TREASURY: "off" });
    await r.ready;
    const N = 40, connect = (q) => r.fetch(new Request(`https://relay/live/stream?${q}`, { headers: { Upgrade: "websocket" } }));
    let most = 0;
    for (let i = 0; i < N; i++) {
      // a page that held an earlier epoch: told `stale`; it closes, reads the edge's snapshot and connects again with it
      const res = await connect("snap=edge&epoch=gone&seq=5");
      const server = res.webSocket.peer, first = JSON.parse(server.sent[0]);
      assert.equal(first.t, "stale");
      res.webSocket.close(1000);
      r.webSocketClose(server, 1000);                                     // the runtime tells the object the socket ended
      most = Math.max(most, r.readerCount());
      const again = await connect(`snap=edge&epoch=${first.epoch}&seq=${first.seq}`);
      assert.equal(JSON.parse(again.webSocket.peer.sent[0]).t, "resume");
      most = Math.max(most, r.readerCount());
      assert.ok(r.readerCount() <= i + 1, `after ${i + 1} readers: counted ${r.readerCount()}`);
    }
    assert.ok(most <= N);
    assert.equal(r.readerCount(), N);
    assert.equal(open.size, N);
  } finally {
    globalThis.Response = OrigResponse;
    if (!hadPair) delete globalThis.WebSocketPair;
  }
});
