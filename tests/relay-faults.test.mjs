// Fault injection over a reader's poll, the ledger's feed and the hub's hand-over (the review's fourth round, 5 Dec 2026).
// Every awaited call inside a poll (each endpoint's head, a range's logs, a range's confirmation of an empty list, a
// range's block times, the hand-over of a range to the caller), in a one-range poll and in a four-range catch-up, is made
// to throw and, separately, to time out (the hand-over only throws), for the treasury's reader and the token's; then the
// reader polls on with nothing injected. Asserted: no event lost, none delivered twice, and the reader's place after the
// faulted poll is the end of the last range handed over. The same over the ledger's feed (its agreement, its address
// lookups, its block times when it reads a range itself) and the hub's hand-over through the relay's own poll. Every log
// carries a zero block time, as Arbitrum's newest do, so every range asks for its blocks' times. No live endpoint.
import test0 from "node:test";
import assert from "node:assert/strict";
import { LogReader, Rpc, tokenFilters, treasuryFilters, treasuryEvents, tokenEvents, TRANSFER, TREASURY } from "../relay/chain.js";
import { Relay, factsOf } from "../relay/worker.js";
import { sqlStorage } from "./relay-sql.mjs";

const h = (n) => "0x" + n.toString(16), pad = (a) => "0x" + "0".repeat(24) + a.slice(2);
const amountWord = n => "0x" + n.toString(16).padStart(64, "0");
const A = (n) => "0x" + n.toString(16).padStart(40, "0");
const TOKEN = A(0xe0), DIST = A(0xd1), TS0 = Math.floor(Date.now() / 1000) - 2000, EVERY = 5;
const urls = ["https://e0.example", "https://e1.example", "https://e2.example"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The endpoint matrix already controls these same clocks. Fault targets must be reached on their modeled first
// poll, rather than missed because unrelated parallel test files consumed its 300 ms of host CPU time. Timeouts
// still consume the exact original deadline; no reader budget or loss/cursor assertion is relaxed.
const test = (name, opts, fn) => {
  if (typeof opts === "function") { fn = opts; opts = {}; }
  return test0(name, opts, t => onClock(t, () => fn(t)));
};
async function onClock(t, fn) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const original = AbortSignal.timeout;
  AbortSignal.timeout = ms => { const c = new AbortController(); setTimeout(() => c.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms); return c.signal; };
  let done = false, value, error;
  Promise.resolve().then(fn).then(v => { value = v; }, e => { error = e; }).finally(() => { done = true; });
  try {
    while (!done) {
      for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r));
      if (!done) t.mock.timers.tick(1);
    }
  } finally { AbortSignal.timeout = original; t.mock.timers.reset(); }
  if (error) throw error;
  return value;
}

/** Three healthy endpoints over one chain at `w.T`; a payment (or a transfer) in every fifth block from `start`. */
function world(start) {
  const w = { T: 1000 };
  const tsOf = (b) => TS0 + b;
  const logsIn = (f, from, to) => {
    const out = [];
    for (let b = Math.max(start, Math.ceil(from / EVERY) * EVERY); b <= to; b += EVERY) {
      const base = { blockNumber: h(b), logIndex: "0x0", blockHash: "0x" + b.toString(16).padStart(64, "0"), blockTimestamp: "0x0", removed: false,
        transactionHash: "0x" + (b * 7).toString(16).padStart(64, "0") };
      if (String(f.address).toLowerCase() === TREASURY.usdc && f.topics && f.topics[2]) out.push({ ...base, address: TREASURY.usdc, topics: [TRANSFER, pad(A(0x11)), pad(TREASURY.address)], data: amountWord(1e6) });
      if (String(f.address).toLowerCase() === TOKEN) out.push({ ...base, address: TOKEN, topics: [TRANSFER, pad(b === start ? A(0) : DIST), pad(b === start ? DIST : A(0x5000 + b))], data: amountWord(b === start ? 1e9 : 10) });
    }
    return out;
  };
  const answer = ({ id, method, params }) => {
    if (method === "eth_getBlockByNumber") {
      const n = params[0] === "latest" ? w.T : parseInt(params[0], 16);
      return { id, result: n <= w.T ? { number: h(n), timestamp: h(tsOf(n)), hash: "0x" + n.toString(16).padStart(64, "0") } : null };
    }
    if (method === "eth_getLogs") { const f = params[0]; return { id, result: logsIn(f, parseInt(f.fromBlock, 16), Math.min(parseInt(f.toBlock, 16), w.T)) }; }
    if (method === "eth_getCode") return { id, result: "0x" };
    return { id, error: { code: 3, message: "execution reverted" } };
  };
  w.fetchImpl = async (u, init) => {
    const b = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(b) ? b.map(answer) : answer(b)), { status: 200, headers: { "content-type": "application/json" } });
  };
  w.paid = (from, to) => { const out = []; for (let b = Math.max(start, Math.ceil(from / EVERY) * EVERY); b <= to; b += EVERY) out.push(b); return out; };
  return w;
}

/** What kind of awaited call a request is, by what it asks. */
function kindOf(via, calls) {
  const m = calls[0][0], p = calls[0][1];
  if (via === "batchAt" && m === "eth_getBlockByNumber" && p[0] === "latest") return "head";
  if (via === "batch" && m === "eth_getLogs") return "logs";
  if (via === "batchAt" && calls.filter(([x]) => x === "eth_getLogs").length === 2 && p[0].address === TREASURY.usdc) return "treasury";
  if (via === "batchAt" && m === "eth_getLogs") return calls.length === 2 ? "confirm" : "agree";
  if ((via === "batch" || via === "batchAt") && calls.every(([x, q]) => x === "eth_getBlockByNumber" && q[0] !== "latest")) return "times";
  if (m === "eth_getCode" && calls.every(([method]) => method === "eth_getCode")) return "codes";
  if (via === "batch" && m === "eth_call") return "calls";
  return "other";
}

/** An Rpc whose `point` (kind#n, counted while `armed()`) throws or times out once. */
function faulty(rpc, fault, armed) {
  const seen = {}, hit = { done: false };
  const wrap = (via, orig) => async (...a) => {
    const calls = via === "batchAt" ? a[1] : a[0], opts = (via === "batchAt" ? a[2] : a[1]) || {};
    if (armed() && !hit.done && fault) {
      let k = kindOf(via, calls);
      if (k === "head" || k === "treasury") k = `${k}@${a[0]}`;
      // batchAt's internal HTTP-429 retry is not a second logical range vote.
      if (k.startsWith("treasury@") && opts.again === false) return orig.apply(rpc, a);
      if (fault?.point.startsWith("treasury@2") && !hit.done && k === "treasury@0") throw new Error("first voter unavailable");
      seen[k] = (seen[k] || 0) + 1;
      if (`${k}#${seen[k]}` === fault.point) {
        hit.done = true;
        if (fault.how === "timeout") {
          await sleep(Math.max(0, (opts.deadline || Date.now() + 300) - Date.now()));
          const e = new Error("The operation timed out"); e.name = "TimeoutError"; throw e;
        }
        throw new Error(`injected failure at ${fault.point}`);
      }
    }
    return orig.apply(rpc, a);
  };
  rpc.batch = wrap("batch", rpc.batch); rpc.batchAt = wrap("batchAt", rpc.batchAt);
  return hit;
}

async function readerRun(kind, multi, fault) {
  const start = multi ? 600 : 980, w = world(start);
  const rpc = new Rpc(urls, { fetchImpl: w.fetchImpl, timeoutMs: 400 });
  let armed = false;
  const hit = faulty(rpc, fault && fault.point.startsWith("hand") ? null : fault, () => armed);
  const r = new LogReader({ rpc, filters: kind === "treasury" ? treasuryFilters() : tokenFilters({ token: TOKEN, distributor: DIST }), from: start, confirm: 0,
    span: multi ? 100 : 2000, maxRanges: 4, readMs: 300, headMs: 100, margin: 20, stuckMs: 60000 });
  const got = new Map();
  let handed = null, ranges = 0;
  const take = (logs, to) => {
    const evs = kind === "treasury" ? treasuryEvents(logs, TREASURY).filter(([x]) => x === "tin") : tokenEvents(logs, { token: TOKEN, decimals: 0 }).filter(([x]) => x === "transfer");
    for (const [, e] of evs) got.set(e.block, (got.get(e.block) || 0) + 1);
    handed = to;
  };
  let used = false;
  const hand = async (g) => {
    used = true; ranges++;
    if (armed && fault && fault.point === `hand#${ranges}`) { hit.done = true; throw new Error(`injected failure at ${fault.point}`); }
    take(g.logs, g.to);
  };
  for (let k = 0; k < 7; k++) {
    armed = k === 0; ranges = 0;
    const before = r.next;
    handed = null;
    // (a reader without a hand-over, as before the fourth round, hands its logs over by returning them)
    try { const out = await r.poll({ hand }); if (!used && out.logs.length) take(out.logs, out.to); } catch { /* counted by the relay; read again next poll */ }
    if (k === 0) assert.equal(r.next - 1, handed !== null ? handed : before - 1, `${kind} ${multi ? "catch-up" : "one range"} ${fault ? `${fault.point} ${fault.how}` : "clean"}: the place is the end of the last range handed over`);
    w.T += 8;
  }
  const label = `${kind} ${multi ? "catch-up" : "one range"} ${fault ? `${fault.point} ${fault.how}` : "clean"}`;
  if (fault) assert.ok(hit.done, `${label}: the fault was reached`);
  for (const b of w.paid(start, r.next - 1)) assert.equal(got.get(b), 1, `${label}: block ${b} delivered ${got.get(b) || 0} times`);
  assert.ok([...got.keys()].every((b) => b < r.next), `${label}: nothing past its place`);
  assert.ok(r.next > 1000, `${label}: it caught up afterwards (${r.next})`);
}

const POINTS = {
  one: ["head@0#1", "head@1#1", "head@2#1", "logs#1", "confirm#1", "times#1", "hand#1"],
  multi: ["head@0#1", "head@1#1", "head@2#1", "logs#1", "logs#2", "logs#3", "logs#4", "confirm#1", "confirm#2", "confirm#3", "confirm#4",
    "times#1", "times#2", "times#3", "times#4", "hand#1", "hand#2", "hand#3", "hand#4"],
};
const TREASURY_POINTS = Object.fromEntries([1, 4].map(n => [n === 1 ? "one" : "multi", [
  ...[0, 1, 2].map(i => `head@${i}#1`),
  ...[0, 1, 2].flatMap(i => Array.from({ length: n }, (_, j) => `treasury@${i}#${j + 1}`)),
  ...Array.from({ length: n }, (_, j) => `times#${j + 1}`),
  ...Array.from({ length: n }, (_, j) => `hand#${j + 1}`),
]]));

for (const kind of ["treasury", "token"]) {
  test(`fault injection, the ${kind} reader: every awaited call of a poll throws and times out; nothing lost, nothing twice, the place where the last handed range ended (26 points)`, { timeout: 300000 }, async () => {
    const runs = [];
    for (const [cfg, points] of Object.entries(kind === "treasury" ? TREASURY_POINTS : POINTS)) {
      for (const point of points) for (const how of point.startsWith("hand") ? ["throw"] : ["throw", "timeout"]) runs.push(readerRun(kind, cfg === "multi", { point, how }));
    }
    runs.push(readerRun(kind, false, null), readerRun(kind, true, null));
    await Promise.all(runs);
  });
}

function ledgerRelay(start) {
  const w = world(start), st = sqlStorage(), store = new Map();
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => store.set(k, JSON.parse(JSON.stringify(v))), getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {},
    sql: st.sql, transactionSync: st.transactionSync }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const facts = { chain: "arbitrum", token: TOKEN, distributor: DIST, decimals: 0, from_block: start, token_block: start, supply: 1e9, exclude: [], exchange: [], pools: [], vesting: {}, burn: [] };
  const r = new Relay(ctx, { TREASURY: "off", LAUNCH: JSON.stringify(facts), READ_MS: "300", HEAD_MS: "100", LAG_S: "5", LEDGER_MS: "400", LEDGER_LAG_S: "1" });
  return { w, r, st };
}

test("fault injection, the ledger's feed: its agreement, its lookups and its block times throw and time out; every transfer applied once (14 points)", { timeout: 300000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const runs = [];
  const one = async (point, how, own) => {
    const start = 600, { w, r, st } = ledgerRelay(start);
    t.after(() => st.db.close());
    await r.ready;
    const rpc = new Rpc(urls, { fetchImpl: w.fetchImpl, timeoutMs: 400 });
    r.rpcs.set("arbitrum", rpc);
    await r.arrange(factsOf(r.operator, null), Date.now());
    r.token.reader.span = r.token.reader.maxSpan = 100;
    let inFeed = false;
    const feed = r.feedLedger.bind(r);
    r.feedLedger = async (...a) => { inFeed = true; try { if (own) r.lgQueue.length = 0; return await feed(...a); } finally { inFeed = false; own = false; } };
    let armed = true;
    const hit = faulty(rpc, { point, how }, () => armed && inFeed);
    for (let k = 0; k < 8; k++) { await r.pollChain(); if (k === 0) armed = false; w.T += 8; }
    const label = `ledger ${own ? "own reads " : ""}${point} ${how}`;
    assert.ok(hit.done, `${label}: the fault was reached`);
    const c = r.ledger.cursor;
    assert.ok(c >= 1000, `${label}: caught up (${c}, ${r.ledgerErr})`);
    const blocks = w.paid(start, c);
    assert.equal(r.ledger.s.transfers, blocks.length, `${label}: every transfer to block ${c} applied once`);
    const applied = st.db.prepare("SELECT block, idx, ts, tx, frm, too, amount FROM lg_log ORDER BY block, idx").all();
    assert.deepEqual(applied.map(({ block, idx, ts, tx, frm, too, amount }) => [block, idx, ts, tx, frm, too, amount]),
      blocks.map(block => [block, 0, TS0 + block, "0x" + (block * 7).toString(16).padStart(64, "0"),
        ...(block === start ? [A(0), DIST, "1000000000"] : [DIST, A(0x5000 + block), "10"])]),
      `${label}: SQLite preserves each receipt identity, timestamp and base-unit amount`);
  };
  for (const how of ["throw", "timeout"]) {
    for (const point of ["agree#1", "agree#2", "codes#1", "codes#2"]) runs.push(one(point, how, false));
    for (const point of ["agree#1", "times#1", "codes#1"]) runs.push(one(point, how, true));
  }
  await Promise.all(runs);
});

test("fault injection, the hub's hand-over: a range whose hand-over throws leaves nothing in the hub and is handed over once later (5 points)", { timeout: 300000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  for (const [multi, n] of [[false, 1], [true, 1], [true, 2], [true, 3], [true, 4]]) {
    const start = multi ? 600 : 980, w = world(start), store = new Map();
    const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => store.set(k, v), getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {} },
      blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
    const r = new Relay(ctx, { READ_MS: "300", HEAD_MS: "100" });
    await r.ready;
    r.rpcs.set("arbitrum", new Rpc(urls, { fetchImpl: w.fetchImpl, timeoutMs: 400 }));
    await r.arrange(factsOf(r.operator, null), Date.now());
    r.treasury.reader.next = r.treasury.reader.start = start;
    r.treasury.reader.span = r.treasury.reader.maxSpan = multi ? 100 : 2000;
    const orig = r.hub.events.bind(r.hub);
    let calls = 0, armed = true, lastTo = null;
    r.hub.events = (list) => { calls++; if (armed && calls === n) throw new Error("injected failure in the hand-over"); const s = orig(list); lastTo = list.length ? list[list.length - 1][1].block : lastTo; return s; };
    const before = r.treasury.reader.next;
    await r.pollTreasury();
    const label = `hub ${multi ? "catch-up" : "one range"} hand-over #${n}`;
    const placed = r.treasury.reader.next - 1, ranges = r.treasury.reader.ranges;
    assert.equal(placed, n === 1 ? before - 1 : ranges[ranges.length - 1].to, `${label}: the place`);
    armed = false;
    for (let k = 0; k < 6; k++) { w.T += 8; await r.pollTreasury(); }
    const inRing = new Map();
    for (const e of r.hub.ring) if (e.kind === "tin") inRing.set(e.block, (inRing.get(e.block) || 0) + 1);
    for (const b of w.paid(start, r.treasury.reader.next - 1)) assert.equal(inRing.get(b), 1, `${label}: block ${b} in the hub ${inRing.get(b) || 0} times`);
  }
});

test("a reader with no place yet starts `lookback` blocks back from what it may read (a line lost in 82289f4)", async () => {
  const w = world(900);
  const r = new LogReader({ rpc: new Rpc(urls, { fetchImpl: w.fetchImpl }), filters: treasuryFilters(), from: null, confirm: 0, span: 2000, lookback: 50 });
  await r.poll();
  assert.equal(r.start, 951);
  assert.equal(r.next, 1001);
});
