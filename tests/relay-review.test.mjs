// The independent review of relay4 at 7e78104 (4 Dec 2026): one test per defect it found, each failing on that commit.
// No live endpoint is called; stand-ins only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { agreedRange, LogReader, Rpc, tokenFilters, treasuryFilters, TRANSFER, TREASURY } from "../relay/chain.js";
import { Ledger } from "../relay/ledger.js";
import worker, { Relay, factsOf } from "../relay/worker.js";
import * as workerModule from "../relay/worker.js";
// read without importing them by name, so this file also runs (and fails item by item) on the commit it reviews
const forgetWalletLimits = workerModule.forgetWalletLimits || (() => {});
const WALLET_LIMITS = workerModule.WALLET_LIMITS || { per_ip: 10, window_s: 10, forward_per_s: 20 };
import { recordedChain } from "./relay-stub.mjs";
import { sqlStorage } from "./relay-sql.mjs";

const h = (n) => "0x" + n.toString(16), pad = (a) => "0x" + "0".repeat(24) + a.slice(2);
const amountWord = n => "0x" + n.toString(16).padStart(64, "0");
const Z = "0x" + "0".repeat(40), D = "0x" + "d".repeat(40);
const quiet = (t) => t.mock.method(console, "log", () => {});

test("item 1: an answer counts only from an endpoint that returns the range's last block; two lagging endpoints never outvote the truth", async () => {
  const validHash = "0x" + "a".repeat(64), otherHash = "0x" + "b".repeat(64);
  const token = "0x" + "ab".repeat(20);
  const logA = { address: token, transactionHash: "0x" + "cc".repeat(32), blockNumber: h(105), logIndex: "0x0", blockHash: validHash, topics: [TRANSFER, pad("0x" + "1".repeat(40)), pad("0x" + "2".repeat(40))], data: amountWord(5), removed: false };
  // A holds block 105 and its transfer; B and C are behind (no block 105: [] and a null header)
  const lag = { urls: ["a", "b", "c"], at: 0, async batchAt(i) { return i === 0 ? [[logA], { number: h(105), hash: validHash, timestamp: "0x10" }] : [[], null]; } };
  assert.equal(await agreedRange(lag, { address: token, topics: [TRANSFER] }, 100, 105, { have: { i: 0, logs: [logA], toHash: validHash } }), null, "B and C abstain: the range waits");
  assert.equal(await agreedRange(lag, { address: token, topics: [TRANSFER] }, 100, 105, {}), null);
  // B catches up: two endpoints holding block 105 agree, on the transfer and on the block's hash
  const ok = { ...lag, async batchAt(i) { return i === 2 ? [[], null] : [[logA], { number: h(105), hash: validHash, timestamp: "0x10" }]; } };
  const g = await agreedRange(ok, { address: token, topics: [TRANSFER] }, 100, 105, { have: { i: 0, logs: [logA], toHash: validHash } });
  assert.deepEqual([g.logs.length, g.toHash, g.endpoints], [1, validHash, [0, 1]]);
  // the same logs under another hash of block 105 (another fork) are not the same answer
  const fork = { ...lag, async batchAt(i) { return [[logA], { number: h(105), hash: i === 1 ? otherHash : validHash }]; } };
  assert.equal((await agreedRange(fork, { address: token, topics: [TRANSFER] }, 100, 105, { have: { i: 0, logs: [logA], toHash: validHash } })).endpoints.join(), "0,2");
  // the treasury's and the events' reader: an endpoint behind the head answers its range null and does not count; an
  // empty answer from one holding the range waits for a second holding it too
  const log = { address: TREASURY.usdc, topics: [TRANSFER, pad("0x" + "11".repeat(20)), pad(TREASURY.address)], data: amountWord(5e6), blockNumber: "0x6e", blockHash: "0x" + "6e".padStart(64, "0"), logIndex: "0x0",
    transactionHash: "0x" + "aa".repeat(32), blockTimestamp: "0x6a1b2c00", removed: false };
  const at110 = recordedChain({ logs: [log], head: 110, headTs: 1796346960, hashes: {} });
  const behind = recordedChain({ logs: [log], head: 108, headTs: 1796346960, hashes: {} });         // its head is 108
  const lagging = new Rpc(["https://a.example", "https://b.example", "https://c.example"], { fetchImpl: (u, i) => (u.includes("//a.") ? behind(u, i) : at110(u, i)) });
  const r = new LogReader({ rpc: lagging, filters: treasuryFilters(), from: 100, confirm: 0, span: 7200 });
  const got = await r.poll();
  assert.equal(got.logs.length, 1, "A, behind, did not count: B's payment in block 110 came through (C, holding it too, confirmed the empty filter)");
  assert.equal(r.next, 111);
  // the endpoint holding block 110 answers it empty (its log index behind), the only other is at 108: the range ends at
  // 108, the second head, so block 110 is not passed over; once the other holds 110, the payment comes through
  const emptyAt110 = recordedChain({ logs: [], head: 110, headTs: 1796346960, hashes: {} });
  let caught = false, indexed = false;
  const waits = new Rpc(["https://a.example", "https://b.example"], { fetchImpl: (u, i) => (u.includes("//a.") ? (indexed ? at110 : emptyAt110)(u, i) : (caught ? at110 : behind)(u, i)) });
  const r2 = new LogReader({ rpc: waits, filters: treasuryFilters(), from: 100, confirm: 0, span: 7200 });
  assert.equal((await r2.poll()).logs.length, 0);
  assert.equal(r2.next, 109, "read to 108, the second head: 110 not passed over");
  caught = true;
  await assert.rejects(r2.poll(), /independent agreement/);
  assert.equal(r2.next, 109, "a held block alone is insufficient while the two complete log lists disagree");
  indexed = true;
  assert.equal((await r2.poll()).logs.length, 1, "the payment in block 110, once a second indexer confirms the complete list");
  assert.equal(r2.next, 111);
});

function edge() {
  const d = JSON.parse(readFileSync(new URL("../relay/fixtures/chain/ethereum-edge.json", import.meta.url), "utf8"));
  const [TRANSFERS, DIST] = d.calls[0].res.map((x) => x.result);
  const TIMES = Object.fromEntries(d.calls[1].res.map((x) => [x.result.number, x.result.timestamp]));
  return { d, LOGS: [...TRANSFERS, ...DIST].map(({ blockTimestamp, ...r }) => r), TIMES };
}
function object(rpc, d, { env = {}, kv = {} } = {}) {
  const st = sqlStorage(), store = new Map(), sent = [];
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => store.set(k, JSON.parse(JSON.stringify(v))), getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {},
    sql: st.sql, transactionSync: st.transactionSync }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const facts = { chain: "ethereum", token: d.token, distributor: d.distributor, decimals: 18, from_block: d.from, token_block: d.from, supply: 1e9, exclude: [], exchange: [], pools: [], vesting: {}, burn: [] };
  const r = new Relay(ctx, { TREASURY: "off", LAUNCH: JSON.stringify(facts), OPS: { get: async (k) => (k in kv ? kv[k] : null) }, WATCH: { send: async (x) => { sent.push(x); return true; } }, ...env });
  return { r, st, store, sent, ctx, async start() { await r.ready; r.rpcs.set("ethereum", rpc); await r.arrange(factsOf(r.operator, null), Date.now()); return r; } };
}

test("item 2: a queued range another endpoint refuses as too wide is read by the ledger itself, halving, not left to stall", async (t) => {
  quiet(t);
  const { d, LOGS, TIMES } = edge();
  const wide = recordedChain({ logs: LOGS, head: d.to + 2, headTs: 1774960000, times: TIMES, hashes: {} });
  const narrow = recordedChain({ logs: LOGS, head: d.to + 2, headTs: 1774960000, times: TIMES, hashes: {}, refuseOver: 3 });
  const rpc = new Rpc(["https://a.example", "https://b.example", "https://c.example"], { fetchImpl: (u, i) => (new URL(u).host[0] === "a" ? wide(u, i) : narrow(u, i)) });
  const o = object(rpc, d), r = await o.start();
  r.token.reader.span = r.token.reader.maxSpan = 5; r.token.reader.maxRanges = 1;     // one five-block range: b and c refuse it
  await r.pollChain();
  for (let i = 0; i < 5 && r.ledger.cursor !== d.to; i++) await r.feedLedger(Date.now());
  assert.equal(r.ledger.cursor, d.to, `the ledger read the five blocks itself (${r.ledgerErr})`);
  assert.equal(r.ledger.exact().transfers, 201);
});

test("item 3: storage refusing writes never stops the clock for good; the owner is told once; the ledger's daily rows stop it first", async (t) => {
  quiet(t);
  const { d, LOGS, TIMES } = edge();
  let refuse = true, alarm = null, sets = 0;
  const o = object(new Rpc(["https://a.example"], { fetchImpl: recordedChain({ logs: LOGS, head: d.to + 2, headTs: 1774960000, times: TIMES, hashes: {} }) }), d,
    { env: { LEDGER_ROWS_DAY: "200", LEDGER_LAG_S: "1" } });
  o.ctx.storage.setAlarm = async (at) => { sets++; if (refuse) throw new Error("SQLITE_FULL: the daily rows written are spent"); alarm = at; };
  o.ctx.storage.getAlarm = async () => alarm;
  const r = await o.start();
  r.tick = async () => {};
  // the re-arm throws: the tick runs, and the handler throws only so the runtime runs it again (round 2, item 3a)
  await assert.rejects(r.alarm(), /could not be set/);
  await assert.rejects(r.alarm(), /could not be set/);
  assert.equal(o.sent.filter((x) => x.includes("could not set its next alarm")).length, 1, "told once");
  refuse = false;
  await r.watchClock(Date.now() + 31e3);                                  // the venues' timer finds no alarm and sets it
  assert.ok(alarm !== null && r.clockErr === null);
  // the ledger: its first range spends more than its 200 rows; the next feed finds the day's budget spent and stops
  r.token.reader.span = r.token.reader.maxSpan = 2; r.token.reader.maxRanges = 1;
  await r.pollChain();
  const at = r.ledger.cursor;
  await r.pollChain();
  assert.equal(r.hub.lg.status, "stopped");
  assert.match(r.hub.lg.note, /budget of 200 rows written today is spent/);
  assert.equal(r.ledger.cursor, at, "nothing more applied");
  await r.feedLedger(Date.now() + 86400e3);                               // the next UTC day
  assert.ok(r.ledger.cursor > at, "a new day's budget: it carries on");
});

test("item 4: the burns are counted in tokens only: no dollars in the ledger's work or on the wire (no card draws them)", () => {
  const cfg = { key: "b", decimals: 0, distributor: D, flows_from: 1, exclude: [], exchange: [], pools: [], vesting: {}, burn: [], holders: true, supply: 1000 };
  const DEAD = "0x000000000000000000000000000000000000dead", W = "0x" + "1".repeat(40);
  const l = new Ledger(sqlStorage(), cfg);
  l.apply({ from: 1, to: 1, ts: 60, transfers: [{ block: 1, index: 0, ts: 60, from: Z, to: W, amount: 100n }] });
  l.apply({ from: 2, to: 2, ts: 120, transfers: [{ block: 2, index: 0, ts: 120, from: W, to: DEAD, amount: 10n }] });
  l.apply({ from: 3, to: 3, ts: 180, transfers: [{ block: 3, index: 0, ts: 180, from: W, to: DEAD, amount: 5n }] });
  assert.equal(l.exact().burn.tokens, 15);
  assert.equal(l.wire().burn.tokens, 15);
  assert.equal("usd" in l.exact().burn, false, "not worked out");
  assert.equal("usd" in l.wire().burn, false, "not sent");
  assert.ok(l.wire().burn.list.every((x) => !("usd" in x)));
  assert.equal(Object.keys(l.s).some((k) => /usd|unpriced/.test(k)), false, "nor kept");
});

test("item 5: a wallet row says received and held are unknown while claims are unknown, not 0", () => {
  const R = "0x" + "1".repeat(40);
  const l = new Ledger(sqlStorage(), { key: "k", decimals: 0, distributor: D, flows_from: 10, exchange: [], pools: [], vesting: {}, burn: [], holders: true, supply: 1000 });
  l.apply({ from: 1, to: 11, ts: 100, transfers: [{ block: 1, index: 0, ts: 50, from: Z, to: D, amount: 1000n }, { block: 11, index: 0, ts: 100, from: D, to: R, amount: 500n }], kinds: { [R]: { kind: "wallet" } } });
  const w = l.walletRow(R);
  assert.deepEqual([w.recipients, w.row[1], w.row[2], w.row[6]], [null, null, null, 500]);
});

test("item 6: a vesting contract's end is not missed after a restart", () => {
  const cfg = { key: "k", decimals: 0, distributor: D, flows_from: 10, exclude: [], exchange: [], pools: [], vesting: {}, burn: [], holders: true, supply: 1000 };
  const R1 = "0x" + "1".repeat(40), V1 = "0x" + "a".repeat(40), R2 = "0x" + "2".repeat(40), V2 = "0x" + "b".repeat(40);
  const r1 = { from: 1, to: 11, ts: 500, transfers: [{ block: 1, index: 0, ts: 50, from: Z, to: D, amount: 1000n }, { block: 11, index: 0, ts: 500, from: D, to: R1, amount: 100n },
    { block: 11, index: 1, ts: 500, from: R1, to: V1, amount: 60n }], kinds: { [R1]: { kind: "wallet" }, [V1]: { kind: "vesting", owner: R1, until: 1000 } } };
  const r2 = { from: 12, to: 12, ts: 2000, transfers: [{ block: 12, index: 0, ts: 2000, from: D, to: R2, amount: 10n }], kinds: { [R2]: { kind: "wallet" }, [V2]: { kind: "vesting", owner: R2, until: 9000 } } };
  const a = new Ledger(sqlStorage(), cfg); a.apply(r1); a.apply(r2);
  const st = sqlStorage(); new Ledger(st, cfg).apply(r1);
  const b = new Ledger(st, cfg); b.apply(r2);                            // evicted between the two ranges
  const f = (l) => [l.exact().did[1].tokens, l.exact().genesis.held, Object.keys(l.s.vesting).length];
  assert.deepEqual(f(b), f(a));
  // (V1's end passed in both; V2's kind is kept as an input but no transfer reached it, so it has no row and no end to
  // watch: round 5, a row comes from a transfer and nothing else)
  assert.deepEqual(f(a), [0, 50, 0]);
});

test("item 7: wallet lookups that miss the edge cache are limited per caller and per second, in the Worker, before the object", async () => {
  forgetWalletLimits();
  let reached = 0;
  const env = { RELAY: { idFromName: (n) => n, get: () => ({ fetch: async () => { reached++; return new Response('{"row":[]}', { status: 200 }); } }) } };
  const ask = (ip, n) => worker.fetch(new Request(`https://varmonitor.xyz/live/wallet/0x${String(n).padStart(40, "0")}`, { headers: { "CF-Connecting-IP": ip } }), env, { waitUntil() {} });
  const t0 = Date.now();
  const codes = [];
  // (an IPv6 caller, one /64; round 2 keys IPv6 on its /64, so the addresses inside it are one caller)
  for (let i = 0; i < WALLET_LIMITS.per_ip + 1; i++) codes.push((await ask(`2001:db8:7:7::${i + 1}`, i)).status);
  assert.deepEqual(codes.slice(0, WALLET_LIMITS.per_ip), Array(WALLET_LIMITS.per_ip).fill(200));
  const no = await ask("2001:db8:7:7::99", 99);
  assert.equal(no.status, 429);
  assert.ok(+no.headers.get("Retry-After") >= 1);
  assert.equal(reached, WALLET_LIMITS.per_ip, "the eleventh never reached the object");
  if (Date.now() - t0 < 900) {
    // the ceiling a second across callers: twenty forwarded in this second, then 429 for anyone
    let ok = 0;
    for (let i = 0; i < 30; i++) if ((await ask(`203.0.113.${i}`, 1000 + i)).status === 200) ok++;
    assert.ok(ok <= WALLET_LIMITS.forward_per_s - WALLET_LIMITS.per_ip, `at most ${WALLET_LIMITS.forward_per_s} a second forwarded (${ok + WALLET_LIMITS.per_ip})`);
  }
  // and the object's own ceiling
  const o = object(new Rpc(["https://a.example"], { fetchImpl: async () => new Response("{}") }), edge().d);
  await o.r.ready;
  o.r.cfg.WALLET_RPS = 3;
  const s = [];
  for (let i = 0; i < 5; i++) s.push((await o.r.fetch(new Request(`https://relay/wallet/0x${"1".repeat(40)}`))).status);
  // (no ledger here: unavailable, 503, since the audit's B25; past the ceiling 429 either way)
  assert.deepEqual(s, [503, 503, 503, 429, 429]);
  forgetWalletLimits();
});

test("item 8: the reader count falls when a socket ends; a reader told `stale` is closed and counted out at once", async () => {
  const sockets = [], o = object(new Rpc(["https://a.example"], { fetchImpl: async () => new Response("{}") }), edge().d);
  o.ctx.getWebSockets = () => sockets;
  const r = o.r;
  await r.ready;
  const sock = () => { const s = { sent: [], closed: null, send(x) { this.sent.push(x); }, close(c) { this.closed = c; } }; sockets.push(s); return s; };
  const a = sock(); r.greetSocket(a, {});
  const b = sock(); r.greetSocket(b, {});
  assert.equal(r.readerCount(), 2);
  r.webSocketClose(a, 1000); r.webSocketError(a);                         // a close and an error: counted out once
  assert.equal(r.readerCount(), 1);
  const c = sock(); r.greetSocket(c, { snap: "edge" });                   // nothing to resume: told stale
  assert.equal(JSON.parse(c.sent[0]).t, "stale");
  assert.equal(c.closed, 4000);
  assert.equal(r.readerCount(), 1, "a storm's connect, stale, reconnect counts each reader once");
});

test("smaller: the switch kept at once, `off` stops the re-filing and the hourly reads, every export one the runtime takes", async (t) => {
  quiet(t);
  const { d, LOGS, TIMES } = edge();
  const o = object(new Rpc(["https://a.example"], { fetchImpl: recordedChain({ logs: LOGS, head: d.to + 2, headTs: 1774960000, times: TIMES, hashes: {} }) }), d, { kv: { ledger: "on" } });
  const r = await o.start();
  await r.readOperator(Date.now());
  o.kv = null;
  r.env.OPS = { get: async (k) => (k === "ledger" ? "rebuild 1" : null) };
  await r.readOperator(Date.now());
  assert.equal(o.store.get("state").ledger.switch, "rebuild 1", "saved at once, so an eviction does not start the rebuild over");
  r.env.OPS = { get: async (k) => (k === "ledger" ? "off" : null) };
  await r.readOperator(Date.now());
  let refiled = 0, rechecked = 0;
  r.ledger.setLists = () => { refiled++; return { added: 0, dropped: [] }; };
  r.recheckWallets = async () => { rechecked++; };
  r.ledger.s.cursor = d.from;
  await r.ledgerFacts(factsOf(r.operator, null), Date.now());
  r.next = {};
  await r.tick(Date.now()).catch(() => {});
  assert.deepEqual([refiled, rechecked], [0, 0], "off: no re-filing, no code check");
  // workerd refuses a module export that is neither a function nor an object (the wallet limits, exported as numbers, did)
  for (const [k, v] of Object.entries(workerModule)) assert.ok(typeof v === "function" || (typeof v === "object" && v !== null), k);
});

test("smaller: the ledger's calls wait no longer than its share of the tick, however slow the endpoints", async (t) => {
  quiet(t);
  const { d, LOGS, TIMES } = edge();
  const good = recordedChain({ logs: LOGS, head: d.to + 2, headTs: 1774960000, times: TIMES, hashes: {} });
  let slow = false;
  const hang = (u, init) => new Promise((resolve, reject) => { init.signal.addEventListener("abort", () => reject(init.signal.reason)); });
  const rpc = new Rpc(["https://a.example", "https://b.example", "https://c.example"], { fetchImpl: (u, i) => (slow && !String(i.body).includes("latest") ? hang(u, i) : good(u, i)) });
  const o = object(rpc, d, { env: { LEDGER_MS: "400", LEDGER_LAG_S: "1" } }), r = await o.start();
  r.token.reader.span = r.token.reader.maxSpan = 2; r.token.reader.maxRanges = 1;
  await r.pollChain();
  slow = true;                                                            // every endpoint now takes 8 s a call
  r.lgQueue.length = 0;
  r.token.reader.next = d.to + 1;
  const t0 = Date.now();
  await r.feedLedger(Date.now());
  // (twice its share and a request's stopping, for a loaded machine whose timers fire late; an unbounded call is 8 s)
  assert.ok(Date.now() - t0 < 2 * (400 + 350), `the ledger gave up its share after ${Date.now() - t0} ms`);
  assert.equal(r.hub.lg.status, "behind");
});

test("addendum: a log whose blockTimestamp is 0x0 takes its block's own time (relay3 dated 12 of 100 treasury payments 1970)", async () => {
  const log = { address: TREASURY.usdc, topics: [TRANSFER, pad("0x" + "11".repeat(20)), pad(TREASURY.address)], data: amountWord(5e6), blockNumber: "0x6e", blockHash: "0x" + "6e".padStart(64, "0"), logIndex: "0x0",
    transactionHash: "0x" + "aa".repeat(32), blockTimestamp: "0x0", removed: false };
  const chain = recordedChain({ logs: [log], head: 110, headTs: 1796346960, hashes: {}, times: { "0x6e": h(1796346900) } });
  const rpc = new Rpc(["https://a.example", "https://b.example"], { fetchImpl: chain });
  const got = await new LogReader({ rpc, filters: treasuryFilters(), from: 100, confirm: 0, span: 7200 }).poll();
  assert.equal(got.logs[0].ts, 1796346900, "not 0");
});
