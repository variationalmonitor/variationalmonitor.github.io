// The ledger's guards (spec 48 step 5): a range taken only when two endpoints agree on it (block hashes included), a
// lying endpoint outvoted, a range no two agree on read again in halves; the hash of the last block applied read again
// with the next range (a replaced block stops the ledger); applying that fails stops the ledger at its last good block
// while everything else carries on, one message to the owner, tried again every minute or at once on the operator's
// word; the operator's switch; a queue lost to a restart read back by the ledger itself; at most so many transfers a
// tick; the hourly check, which tells and corrects nothing. EDGE's recorded blocks through the JSON-RPC stand-in; no
// live endpoint is called and nothing is sent anywhere.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Rpc, agreedRange, tokenFilters, RangeRefused, logsKey } from "../relay/chain.js";
import { Relay, factsOf } from "../relay/worker.js";
import { recordedChain } from "./relay-stub.mjs";
import { sqlStorage } from "./relay-sql.mjs";

const d = JSON.parse(readFileSync(new URL("../relay/fixtures/chain/ethereum-edge.json", import.meta.url), "utf8"));
const [TRANSFERS, DIST] = d.calls[0].res.map((x) => x.result);
const TIMES = Object.fromEntries(d.calls[1].res.map((x) => [x.result.number, x.result.timestamp]));
const strip = (l) => { const { blockTimestamp, ...rest } = l; return rest; };
const LOGS = [...TRANSFERS, ...DIST].map(strip);
const FILTER = tokenFilters({ token: d.token })[0];
const hex = (n) => "0x" + n.toString(16);

/** Endpoints a, b, c over the recording: `lie` names one that drops the first transfer of every answer. */
function endpoints({ lie = null, hashes = {}, down = new Set(), refuse = Infinity, balance = null, who = d.distributor } = {}) {
  const calls = [];
  const good = recordedChain({ logs: LOGS, head: d.to + 2, headTs: 1774960000, times: TIMES, hashes, refuseOver: refuse, calls,
    code: balance === null ? {} : { [d.token]: { ["0x70a08231" + "0".repeat(24) + who.slice(2)]: "0x" + balance.toString(16).padStart(64, "0") } } });
  const fetchImpl = async (url, init) => {
    const host = new URL(url).host[0];
    calls.push(host);
    if (down.has(host)) return new Response("busy", { status: 503 });
    const res = await good(url, init);
    if (host !== lie) return res;
    const body = await res.json(), drop = (r) => (Array.isArray(r.result) && r.result.length && r.result[0].topics ? { ...r, result: r.result.slice(1) } : r);
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(drop) : drop(body)), { status: 200 });
  };
  return { rpc: new Rpc(["https://a.example", "https://b.example", "https://c.example"], { fetchImpl }), calls };
}

test("agreedRange: two endpoints that agree; a third breaks a disagreement; none: null; a refused range throws", async () => {
  let e = endpoints();
  let g = await agreedRange(e.rpc, FILTER, d.from, d.to, { prev: d.from - 1 });
  assert.equal(g.logs.length, 201); assert.deepEqual(g.endpoints, [0, 1]);
  assert.equal(g.toHash, TRANSFERS.find(l => l.blockNumber === hex(d.to)).blockHash, "the header identifies the recorded log's block");
  assert.equal(g.prevHash, "0x" + (d.from - 1).toString(16).padStart(64, "0"));
  e = endpoints({ lie: "a" });
  g = await agreedRange(e.rpc, FILTER, d.from, d.to);
  assert.equal(g.logs.length, 201, "a and b differ, c sides with b");
  assert.deepEqual(g.endpoints, [1, 2]);
  e = endpoints({ lie: "b" });
  const have = (await e.rpc.batchAt(1, [["eth_getLogs", [{ ...FILTER, fromBlock: hex(d.from), toBlock: hex(d.to) }]]]))[0];
  g = await agreedRange(e.rpc, FILTER, d.from, d.to, { have: { i: 1, logs: have } });
  assert.equal(g.logs.length, 201, "the reader's own answer (from the lying b) is outvoted by c and a");
  assert.equal(g.same, false);
  e = endpoints({ down: new Set(["b", "c"]) });
  assert.equal(await agreedRange(e.rpc, FILTER, d.from, d.to), null, "one answer is not two");
  e = endpoints({ refuse: 2 });
  await assert.rejects(agreedRange(e.rpc, FILTER, d.from, d.to), RangeRefused);
  assert.notEqual(logsKey(TRANSFERS), logsKey(TRANSFERS.map((l) => ({ ...l, blockHash: "0x1" }))), "a different block hash is a disagreement");
});

// (this fixture's slice of EDGE starts after the distributor was funded, so it pays out more than it is counted as
// holding: the owner is told so once, round 13; the lines asserted here are the others)
const said = (o) => o.sent.filter((x) => !/paid out as claims/.test(x));
function object(e, { env = {}, kv = {}, launch = {} } = {}) {
  const store = new Map(), st = sqlStorage(), sent = [];
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => 1,
    setAlarm: async () => {}, deleteAlarm: async () => {}, sql: st.sql, transactionSync: st.transactionSync }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const facts = { chain: "ethereum", token: d.token, distributor: d.distributor, decimals: 18, from_block: d.from, token_block: d.from, supply: 1e9, exclude: [], exchange: [], pools: [], vesting: {}, burn: [], ...launch };
  const r = new Relay(ctx, { TREASURY: "off", LAUNCH: JSON.stringify(facts), OPS: { get: async (k) => (k in kv ? kv[k] : null) },
    WATCH: { send: async (text) => { sent.push(text); return true; } }, ...env });
  return { r, st, sent, store, ctx, kv, async start(span = 500) {
    await r.ready;
    r.rpcs.set("ethereum", e.rpc);
    await r.arrange(factsOf(r.operator, null), Date.parse("2026-03-31T18:00:00Z"));
    r.token.reader.span = r.token.reader.maxSpan = span; r.token.reader.maxRanges = 1;
    return r;
  } };
}

test("the object outvotes a lying endpoint: the chain reader's answer from it is replaced by the two that agree", async (t) => {
  t.mock.method(console, "log", () => {});
  const e = endpoints({ lie: "a" }), o = object(e), r = await o.start();
  await r.pollChain();
  assert.equal(r.hub.lg.block, d.to);
  assert.equal(r.ledger.exact().transfers, 201, "every transfer, though the reader's endpoint dropped one");
  assert.equal(r.hub.lg.status, "live");
});

test("a block replaced after it was applied stops the ledger; everything else carries on; one message; a new OPS value tries again", async (t) => {
  t.mock.method(console, "log", () => {});
  const hashes = {}, e = endpoints({ hashes }), o = object(e), r = await o.start(2);
  await r.pollChain();
  assert.equal(r.ledger.cursor, d.from + 1);
  const ts = r.hub.lg.ts;
  hashes[hex(d.from + 1)] = "0x" + "ee".repeat(32);                     // its last block, replaced
  await r.pollChain();
  assert.equal(r.hub.lg.status, "stopped");
  assert.match(r.hub.lg.note, /replaced after the ledger applied it/);
  assert.equal(r.ledger.cursor, d.from + 1, "stopped at its last good block");
  assert.equal(r.hub.lg.ts, ts, "its figures keep their own time");
  assert.equal(r.hub.heads.chain.n, d.to + 2, "the chain reader carried on");
  assert.ok(r.hub.ring.some((x) => x.kind === "transfer" && x.block >= d.from + 2), "and its events went out");
  assert.equal(said(o).length, 1);
  assert.match(said(o)[0], /^The token's ledger stopped at block 24777601 \(block 24777601 was replaced/);
  await r.pollChain();
  await r.feedLedger(Date.now() + 61000);
  assert.equal(said(o).length, 1, "told once");
  assert.equal(r.hub.lg.status, "stopped", "the hash still differs");
  delete hashes[hex(d.from + 1)];
  o.kv.ledger = "resume 1";
  await r.readOperator(Date.now());
  assert.equal(r.lgc.retry_at, 0);
  await r.feedLedger(Date.now());
  assert.equal(r.hub.lg.status, "live");
  assert.equal(r.ledger.cursor, d.to, "carried on from its cursor, reading what it missed itself");
  assert.equal(r.ledger.exact().transfers, 201);
  assert.match(said(o).at(-1), /^The token's ledger is applying again, from block 24777601/);
});

test("applying that fails stops the ledger at its last good block; tried again a minute later, it carries on", async (t) => {
  t.mock.method(console, "log", () => {});
  const e = endpoints(), o = object(e), r = await o.start(2);
  await r.pollChain();
  const apply = r.ledger.apply.bind(r.ledger);
  let fail = true;
  r.ledger.apply = (x) => { if (fail) throw new Error("disk full"); return apply(x); };
  await r.pollChain();
  assert.equal(r.hub.lg.status, "stopped");
  assert.match(r.hub.lg.note, /applying blocks 24777602 to 24777603 failed: disk full/);
  assert.equal(r.status(Date.now()).ledger.status, "stopped");
  fail = false;
  await r.pollChain();
  assert.equal(r.ledger.cursor, d.from + 1, "waits for its minute");
  await r.feedLedger(Date.now() + 61000);
  assert.equal(r.ledger.cursor, d.to);
  assert.equal(r.hub.lg.status, "live");
  assert.deepEqual(said(o).map((s) => s.slice(0, 40)), ["The token's ledger stopped at block 2477", "The token's ledger is applying again, fr"]);
});

test("the operator's switch: off pauses the ledger (readers see it), on carries on from its cursor", async (t) => {
  t.mock.method(console, "log", () => {});
  const e = endpoints(), o = object(e, { kv: { ledger: "off" } }), r = await o.start(2);
  await r.readOperator(Date.now());
  await r.pollChain(); await r.pollChain();
  assert.equal(r.ledger.cursor, null);
  assert.equal(r.hub.lg, null);
  assert.equal(r.status(Date.now()).ledger.status, "off");
  r.lgQueue.length = 0;                                                   // and the queue lost meanwhile (a restart)
  await r.pollChain();
  assert.equal(r.ledger.cursor, null);
  o.kv.ledger = "on";
  await r.readOperator(Date.now());
  await r.feedLedger(Date.now());
  assert.equal(r.ledger.cursor, d.to, "from the facts' first block, reading what the queue lost itself");
  assert.equal(r.ledger.exact().transfers, 201);
  assert.equal(r.hub.lg.status, "live");
});

test("a queue lost to a restart: the ledger reads the blocks itself, two endpoints agreeing, halving a range refused", async (t) => {
  t.mock.method(console, "log", () => {});
  const e = endpoints({ refuse: 2 }), o = object(e), r = await o.start(1);
  await r.pollChain();                                                    // block from: applied
  r.lgQueue.length = 0;
  r.token.reader.next = d.to + 1;                                         // the reader is past the rest already
  r.lgSpan = 8;
  await r.feedLedger(Date.now());
  assert.equal(r.ledger.cursor, d.to);
  assert.equal(r.ledger.exact().transfers, 201);
  // its first read (eight blocks) was refused: only halving got it there
});

test("at most LEDGER_CAP transfers a tick, cut at block boundaries; the same figures in the end", async (t) => {
  t.mock.method(console, "log", () => {});
  const e = endpoints(), o = object(e, { env: { LEDGER_CAP: "50", LEDGER_LAG_S: "1" } }), r = await o.start(500);
  await r.pollChain();
  const first = r.ledger.cursor;
  assert.ok(first < d.to, "not all at once");
  assert.equal(r.hub.lg.status, "behind");
  let n = 0;
  while (r.ledger.cursor < d.to && n++ < 20) await r.feedLedger(Date.now());
  assert.equal(r.ledger.exact().transfers, 201);
  assert.equal(r.hub.lg.status, "live");
  const whole = object(endpoints()), w = await whole.start(500);
  await w.pollChain();
  const ts = r.ledger.s.ts;
  assert.deepEqual(r.ledger.listsExact(ts), w.ledger.listsExact(ts));
  assert.deepEqual(r.ledger.exact(), w.ledger.exact());
});

test("the hourly check: quiet when all agrees; one plain line with the numbers when not; nothing corrected", async (t) => {
  t.mock.method(console, "log", () => {});
  const ok = object(endpoints()), r = await ok.start();
  await r.pollChain();
  const dist = r.ledger.audit().distributor;
  assert.ok(dist < 0n, "these five blocks hold the distributor's payments, not its funding");
  const e = endpoints({ balance: 0n }), o = object(e), r2 = await o.start();
  await r2.pollChain();
  await r2.auditLedger(Date.now());
  assert.equal(said(o).length, 1);
  assert.match(said(o)[0], /^The token's ledger fails its hourly check at block 24777604: the distributor holds 0 on the chain and -[\d,.]+ in the ledger\. Nothing was corrected/);
  const row = o.st.db.prepare("SELECT a, bal FROM lg_addr WHERE bal > '0' ORDER BY bal DESC LIMIT 1").get();
  o.st.db.prepare("UPDATE lg_addr SET bal = ? WHERE a = ?").run("0".repeat(30) + "1" + "0".repeat(9), row.a);
  const a = r2.ledger.audit();
  assert.match(a.bad.join("; "), /^balances sum to -?[\d,.]+, not 0; holders: \d+ addresses, \d+ counted|^balances sum to/);
  assert.equal(o.st.db.prepare("SELECT bal FROM lg_addr WHERE a = ?").get(row.a).bal, "0".repeat(30) + "1" + "0".repeat(9), "nothing corrected");
  // a distributor whose whole history is in these blocks: one of the recipients, as far as the check is concerned
  const who = "0x" + TRANSFERS.find((l) => l.topics[1].endsWith(d.distributor.slice(2))).topics[2].slice(-40);
  const probe = object(endpoints(), { launch: { distributor: who } });
  await (await probe.start()).pollChain();
  const held = probe.r.ledger.audit().distributor;
  assert.ok(held > 0n);
  const clean = object(endpoints({ balance: held, who }), { launch: { distributor: who } });
  await (await clean.start()).pollChain();
  await clean.r.auditLedger(Date.now());
  assert.equal(clean.sent.length, 0, "no message when everything agrees");
  assert.equal(clean.r.status(Date.now()).ledger.audit.ok, true);
});

test("the operator's rebuild: emptied and read again from its first block, the same figures; an eviction half way resumes from the cursor", async (t) => {
  t.mock.method(console, "log", () => {});
  const hashes = {}, e = endpoints({ hashes }), o = object(e, { kv: { ledger: "on" }, env: { LEDGER_LAG_S: "1" } }), r = await o.start(2);
  await r.readOperator(Date.now());
  while (r.ledger.cursor === null || r.ledger.cursor < d.to) await r.pollChain();
  const before = r.ledger.exact(), lists = r.ledger.listsExact(r.ledger.s.ts);
  o.kv.ledger = "rebuild 2026-12-04T20:00Z";
  await r.readOperator(Date.now());
  const f = factsOf(r.operator, null);
  await r.arrange(f, Date.now());
  await r.rebuildLedger(f, Date.now());
  assert.equal(r.ledger.cursor, null, "emptied");
  assert.equal(o.st.db.prepare("SELECT count(*) n FROM lg_addr").get().n, 0);
  assert.match(said(o).at(-1), /^The token's ledger is being rebuilt from block 24777600 on the operator's word/);
  r.cfg.LEDGER_READS = 1;                                                 // one range a tick, to stop half way
  await r.feedLedger(Date.now());
  assert.ok(r.ledger.cursor >= d.from && r.ledger.cursor < d.to, "part of the way");
  assert.equal(r.hub.lg.status, "behind");
  // evicted: a new object on the same storage carries on from the ledger's cursor
  await r.save(Date.now());
  const r2 = new Relay(o.ctx, { TREASURY: "off", LAUNCH: JSON.stringify(factsOf(r.operator, null) && JSON.parse(r.env.LAUNCH)), OPS: r.env.OPS, WATCH: r.env.WATCH });
  await r2.ready;
  r2.rpcs.set("ethereum", e.rpc);
  await r2.arrange(factsOf(r2.operator, null), Date.now());
  r2.token.reader.next = d.to + 1;                                        // its reader past the end: the ledger reads alone
  const at = r2.ledger.cursor;
  assert.ok(at >= d.from && at < d.to, "kept its cursor across the eviction");
  while (r2.ledger.cursor < d.to) await r2.feedLedger(Date.now());
  assert.deepEqual(r2.ledger.exact(), before);
  assert.deepEqual(r2.ledger.listsExact(r2.ledger.s.ts), lists);
  assert.equal(r2.hub.lg.status, "live");
});
