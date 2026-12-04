// The review's third round (of 10022fb, 5 Dec 2026): the budget lift, one slow endpoint stretching every poll, and a
// stuck second endpoint stopping a reader without a word. The whole class is tests/relay-endpoint-states.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { LogReader, Rpc, treasuryFilters } from "../relay/chain.js";
import { Relay, factsOf } from "../relay/worker.js";
import { recordedChain } from "./relay-stub.mjs";
import { sqlStorage } from "./relay-sql.mjs";

test("item 1: a new `ledger` value lifts the day's budget only while a budget stop is in force, and never a rebuild", async (t) => {
  t.mock.method(console, "log", () => {});
  const d = JSON.parse(readFileSync(new URL("../relay/fixtures/chain/ethereum-edge.json", import.meta.url), "utf8"));
  const [TR, DI] = d.calls[0].res.map((x) => x.result);
  const TIMES = Object.fromEntries(d.calls[1].res.map((x) => [x.result.number, x.result.timestamp]));
  const rpc = new Rpc(["https://a.example"], { fetchImpl: recordedChain({ logs: [...TR, ...DI].map(({ blockTimestamp, ...x }) => x), head: d.to + 2, headTs: 1774960000, times: TIMES, hashes: {} }) });
  const st = sqlStorage(), store = new Map(), kv = {}, sent = [];
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => store.set(k, JSON.parse(JSON.stringify(v))), getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {},
    sql: st.sql, transactionSync: st.transactionSync }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const facts = { chain: "ethereum", token: d.token, distributor: d.distributor, decimals: 18, from_block: d.from, token_block: d.from, supply: 1e9, exclude: [], exchange: [], pools: [], vesting: {}, burn: [] };
  const r = new Relay(ctx, { TREASURY: "off", LAUNCH: JSON.stringify(facts), LEDGER_ROWS_DAY: "200", LEDGER_LAG_S: "1", OPS: { get: async (k) => (k in kv ? kv[k] : null) }, WATCH: { send: async (x) => { sent.push(x); return true; } } });
  await r.ready;
  r.rpcs.set("ethereum", rpc);
  await r.arrange(factsOf(r.operator, null), Date.now());
  await r.readOperator(Date.now());
  r.token.reader.span = r.token.reader.maxSpan = 1; r.token.reader.maxRanges = 1;
  // a routine new value while the ledger is live: no lift, so the budget still stops it
  kv.ledger = "on 2026-12-05";
  await r.readOperator(Date.now());
  assert.equal(r.lgc.rows_lift ?? null, null, "no stop in force: nothing lifted");
  let polls = 0;
  while (r.lgc.status !== "stopped" && polls++ < 40) await r.pollChain();
  assert.equal(r.lgc.status, "stopped", "the budget of 200 stops it (the review saw 488 written with it still live)");
  // a rebuild while the budget stop is in force: not a lift
  kv.ledger = "rebuild 2026-12-05T10:00:00Z";
  await r.readOperator(Date.now());
  assert.equal(r.lgc.rows_lift ?? null, null, "a rebuild is not a lift");
  // another value while stopped by the budget: lifted for the rest of the day
  kv.ledger = "on, lift";
  await r.readOperator(Date.now());
  assert.equal(r.lgc.rows_lift, new Date().toISOString().slice(0, 10));
});

function slowWorld(states, signals = []) {
  const chain = recordedChain({ logs: [], head: 1000, headTs: Math.floor(Date.now() / 1000), hashes: {} });
  return async (u, init) => {
    const st = states[+new URL(u).host.match(/e(\d)/)[1]];
    if (st === "slow") { signals.push(init.signal); await new Promise((resolve, reject) => { const t = setTimeout(resolve, 20000); init.signal.addEventListener("abort", () => { clearTimeout(t); reject(init.signal.reason); }); }); }
    return chain(u, init);
  };
}
// A bound in real milliseconds holds on a loaded machine (timers fire late: a full rehearsal at load average 4.3 made a
// 200 ms poll take 385 ms): twice the code's own bound, still more than three times under the 8 s an unbounded request
// would take.

test("item 2: one endpoint that times out no longer holds a poll for its 8 s timeout: on as soon as two have answered", async () => {
  const urls = ["https://e0.example", "https://e1.example", "https://e2.example"];
  // the production timeout (8 s), the production bounds (a poll 2.5 s, its heads 1.2 s)
  const signals = [], rpc = new Rpc(urls, { fetchImpl: slowWorld(["slow", "healthy", "healthy"], signals) });
  const r = new LogReader({ rpc, filters: treasuryFilters(), from: 990, confirm: 0, span: 7200 });
  let t0 = performance.now();
  await r.poll();
  // on as soon as two answered, not at the heads' bound (1.2 s) nor the timeout (8 s): told by order, not by the clock,
  // the slow endpoint's request is still in flight (its abort has not fired) when the poll is over
  assert.ok(signals.length >= 1 && !signals[0].aborted, "the poll did not wait for the slow endpoint's request to be cut");
  assert.ok(performance.now() - t0 < 2 * 1200, `a poll took ${Math.round(performance.now() - t0)} ms (the review saw 8,014)`);
  assert.equal(r.next, 1001);
  // two of three timing out: the poll fails at the heads' bound, not after 8 s, and names the one that answered
  const r2 = new LogReader({ rpc: new Rpc(urls, { fetchImpl: slowWorld(["slow", "slow", "healthy"]) }), filters: treasuryFilters(), from: 990, confirm: 0, span: 7200 });
  t0 = performance.now();
  await assert.rejects(r2.poll(), /only e2\.example answered its head/);
  assert.ok(performance.now() - t0 < 2 * 1200, `failed after ${Math.round(performance.now() - t0)} ms (the heads' bound is 1.2 s, a request's timeout 8 s)`);
});

test("item 3: one endpoint down and another stuck: the reader's polls count as failures with a line naming the stuck endpoint", async () => {
  let T = 1000, now = 0;
  const live = () => recordedChain({ logs: [], head: T, headTs: 1796000000 + T, hashes: {} });
  const stuck = recordedChain({ logs: [], head: 1000, headTs: 1796001000, hashes: {} });
  const fetchImpl = (u, init) => { const i = +new URL(u).host.match(/e(\d)/)[1]; return i === 0 ? Promise.resolve(new Response("busy", { status: 503 })) : i === 1 ? stuck(u, init) : live()(u, init); };
  const r = new LogReader({ rpc: new Rpc(["https://e0.example", "https://e1.example", "https://e2.example"], { fetchImpl }), filters: treasuryFilters(), from: 990, confirm: 0, span: 7200,
    margin: 240, stuckMs: 60000, clock: () => now });
  const troubles = [];
  for (let k = 0; k < 8; k++) { now = k * 20000; await r.poll(); troubles.push(r.trouble); T += 80; }
  assert.equal(r.next, 1001, "it cannot pass block 1000 (only one endpoint holds more)");
  assert.equal(troubles.slice(0, 4).filter(Boolean).length, 0, "within the first minute, nothing");
  // from 80 s on, each poll is trouble (the relay counts it as a failure and tells the owner after six in a row), its
  // line naming the stuck endpoint at its block (the heads apart by more than the margin, or the end stuck for a minute)
  for (const x of troubles.slice(4)) assert.match(x, /e1\.example at 1000/);
});
