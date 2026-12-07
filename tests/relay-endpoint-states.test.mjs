// Every combination of three endpoints' states that matters (the review's third round, 5 Dec 2026), for each reader:
// the Protocol Treasury's, the token's events, and the token's ledger. Each endpoint is one of
//   healthy  at the chain's head
//   behind   3 blocks behind the head (within the margin)
//   far      the margin and 20 blocks behind, moving
//   stuck    its head frozen where the run began
//   slow     answers only after the timeout (honest otherwise)
//   down     answers HTTP 503
//   ahead    reports a head 100,000 blocks ahead (a wrong head; its blocks and logs up to the real head are honest)
// 84 combinations (three of seven, repetition allowed) for each of the three readers: 252 cells. The chain makes 8 blocks
// a poll, with a log in every block. In every cell: (1) with two or more healthy (at the head, or behind within the
// margin) it moves every poll;
// (2) it never passes over a log an honest endpoint holds (every block from its start to its place, each once); (3) when
// it stops moving, the owner is told (the relay's count of polls that failed or reported trouble reaches its threshold)
// within the bound, with a line that names an endpoint; (4) no poll takes longer than its bound. Times are scaled down
// (timeout 2,500 ms, a poll 200 ms, the heads 80 ms; production: 8 s, 2.5 s, 1.2 s; on a clock the test controls, round 15), the minutes are the relay's own (a
// simulated clock: the treasury read every 20 s, the token every 5 s, the stuck time 60 s, told after 6 and 12 in a row).
import test0 from "node:test";
import assert from "node:assert/strict";
import { LogReader, Rpc, tokenFilters, treasuryFilters, treasuryEvents, tokenEvents, TRANSFER, TREASURY } from "../relay/chain.js";
import { Relay, factsOf } from "../relay/worker.js";
import { sqlStorage } from "./relay-sql.mjs";

const STATES = ["healthy", "behind", "far", "stuck", "slow", "down", "ahead"];
// "healthy" in the review's sense: at the head, or behind it within the margin
const HEALTHY = new Set(["healthy", "behind"]);
// left unhandled on purpose (AGENTS.md): when no endpoint is at the real head (none healthy or behind within the margin:
// 35 of the 84 combinations) no rule can see how far behind the reader is; the lag check is asserted wherever one is
const SEEN = (states) => states.some((x) => HEALTHY.has(x));
// the two ways each cell is run: (a) one range a poll, every log with its time; (b) a catch-up of several ranges a poll
// (100-block ranges, four a poll, from 400 blocks back) with every log's time zero, as Arbitrum's newest blocks have
const VARIANTS = { a: { from: 900, span: 2000, zero: false }, b: { from: 600, span: 100, zero: true } };
const MARGIN = 20, PER_POLL = 8, START = 900, TS0 = Math.floor(Date.now() / 1000);
const READ = 200, HEAD = 80;
// (round 15) Every run here is on a clock the test controls (`onClock`): Date and setTimeout are mocked, AbortSignal.timeout
// runs on that clock, and the clock moves a millisecond at a time while a run is pending, all its pending work settled
// first. A poll's time is then its own, whatever the machine's load (real-time bounds with a slack of two failed on busy
// machines: 385 ms for a 200 ms poll on 4 Dec, 702 ms on 5 Dec), so the bounds are exact: no poll outlasts its read
// bound by more than the clock's step, and a request in flight stops at it (the endpoints' timeout, TIMEOUT, is twelve
// times the bound).
const TIMEOUT = 2500, STEP = 1;
// every test of this file on that clock
const test = (name, opts, fn) => test0(name, opts, (t) => onClock(t, () => fn(t)));
const POLL_MAX = READ + STEP;
async function onClock(t, fn) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const orig = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => { const c = new AbortController(); setTimeout(() => c.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms); return c.signal; };
  let done = false, out, err;
  Promise.resolve().then(fn).then((v) => { out = v; }, (e) => { err = e; }).finally(() => { done = true; });
  try {
    while (!done) {
      for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
      if (!done) t.mock.timers.tick(STEP);
    }
  } finally { AbortSignal.timeout = orig; t.mock.timers.reset(); }
  if (err) throw err;
  return out;
}
const sleepOn = (ms, signal) => new Promise((ok, no) => { const x = setTimeout(ok, ms); if (signal) signal.addEventListener("abort", () => { clearTimeout(x); no(signal.reason); }); });
const h = (n) => "0x" + n.toString(16), pad = (a) => "0x" + "0".repeat(24) + a.slice(2);
const amountWord = n => "0x" + n.toString(16).padStart(64, "0");
const A = (n) => "0x" + n.toString(16).padStart(40, "0");
const TOKEN = A(0xe0), DIST = A(0xd1);
// the worst state on endpoint 0, the one followed first
const cells = [];
for (let a = 0; a < 7; a++) for (let b = a; b < 7; b++) for (let c = b; c < 7; c++) cells.push([STATES[c], STATES[b], STATES[a]]);

/** The chain and three endpoints in `states`; `w.T` is the chain's head (moved by the test). */
function world(states, cadence, zero = false, reach = 6, lat = 0, { T0 = 1000, first = START, codeLat = 0 } = {}) {
  const w = { T: T0, n429: {}, lat, first, codeLat, limit: Infinity };
  const tsOf = (b) => TS0 - 86400 + Math.round(((b - 1000) * cadence) / PER_POLL);
  // (item 10) archive: at the head, serving only ranges that start within `reach` blocks of it (publicnode's free tier);
  // holds: a block under the head, holding its own head; under: four under; *429: the same, every third request HTTP 429
  // (round 3) flaky: at the head, refusing ranges older than `reach` blocks on every other request (refusals that come
  // and go)
  const headOf = (st) => ({ healthy: w.T, behind: w.T - 3, far: w.T - MARGIN - 20, stuck: 1000, ahead: w.T + 100000, archive: w.T,
    holds: w.T - 1, under: w.T - 4, holds429: w.T - 1, under429: w.T - 4, flaky: w.T })[st];
  w.flip = 0;
  const logsIn = (f, from, to) => {
    const out = [];
    for (let b = Math.max(from, w.first); b <= to; b++) {
      const base = { blockNumber: h(b), logIndex: "0x0", blockHash: "0x" + b.toString(16).padStart(64, "0"), blockTimestamp: zero ? "0x0" : h(tsOf(b)), removed: false,
        transactionHash: "0x" + (b * 7).toString(16).padStart(64, "0") };
      if (String(f.address).toLowerCase() === TREASURY.usdc && f.topics && f.topics[2]) out.push({ ...base, address: TREASURY.usdc, topics: [TRANSFER, pad(A(0x11)), pad(TREASURY.address)], data: amountWord(1e6) });
      if (String(f.address).toLowerCase() === TOKEN) out.push({ ...base, address: TOKEN, topics: [TRANSFER, pad(b === START ? A(0) : DIST), pad(b === START ? DIST : A(0x5000 + b))], data: amountWord(b === START ? 1e9 : 10) });
    }
    return out;
  };
  const answer = (st, { id, method, params }, flakyRefusal = null) => {
    const head = headOf(st), held = Math.min(head, w.T);
    if (method === "eth_getBlockByNumber") {
      if (params[0] === "latest") return { id, result: { number: h(head), timestamp: h(tsOf(held)), hash: "0x" + head.toString(16).padStart(64, "0") } };
      const n = parseInt(params[0], 16);
      return { id, result: n <= held ? { number: params[0], timestamp: h(tsOf(n)), hash: "0x" + n.toString(16).padStart(64, "0") } : null };
    }
    if (method === "eth_getLogs") {
      const f = params[0];
      if (parseInt(f.toBlock, 16) - parseInt(f.fromBlock, 16) + 1 > w.limit) return { id, error: { code: -32000, message: w.rpcError } };
      const old = parseInt(f.fromBlock, 16) < head - reach;
      if ((st === "archive" && old) || (st === "flaky" && old && (flakyRefusal ?? w.flip++ % 2 === 0))) return { id, error: { code: -32602, message: "Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode" } };
      return { id, result: logsIn(f, parseInt(f.fromBlock, 16), Math.min(parseInt(f.toBlock, 16), held)) };
    }
    if (method === "eth_getCode") return { id, result: "0x" };
    if (method === "eth_blockNumber") return { id, result: h(head) };
    return { id, error: { code: 3, message: "execution reverted" } };
  };
  w.fetchImpl = async (u, init) => {
    const st = states[+new URL(u).host.match(/e(\d)/)[1]];
    if (st === "down") return new Response("busy", { status: 503 });
    // (a fixed pseudo-random draw per endpoint: about one request in eight refused, arb1's share on 4 Dec 2026 was 11%)
    if (st.endsWith("429") && ((w.n429[st] = ((w.n429[st] ?? (st.length * 7919)) * 1103515245 + 12345) % 2147483648) / 2147483648) < 0.12) return new Response("Too Many Requests", { status: 429 });
    const body = JSON.parse(init.body);
    // The stated scenario is alternate network requests, not alternate subcalls in one batch (which would make
    // every two-filter Treasury request fail permanently).
    // Preserve the token reader's original scenario and baseline; only the newly complete Treasury batch needs this
    // request-level rule, otherwise its two filters would make the stated temporary refusal permanent.
    const treasury = [].concat(body).some(c => c.method === "eth_getLogs" && c.params[0].address === TREASURY.usdc);
    const flakyRefusal = treasury && st === "flaky" ? w.flip++ % 2 === 0 : null;
    const out = Array.isArray(body) ? body.map((x) => answer(st, x, flakyRefusal)) : answer(st, body, flakyRefusal);
    // (round 16) an answer of contract code (the ledger's lookups of new addresses) takes `codeLat` ms
    if (w.codeLat && init.body.includes("eth_getCode")) await sleepOn(w.codeLat, init.signal);
    // (round 15) an answer with logs in it takes `lat` ms, however many blocks it covers (an empty list's stays quick)
    if (w.lat && [].concat(out).some((x) => Array.isArray(x.result) && x.result.length && x.result[0].topics)) await sleepOn(w.lat, init.signal);
    if (st === "slow") {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 5000);
        init.signal.addEventListener("abort", () => { clearTimeout(t); reject(init.signal.reason); });
      });
    }
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  };
  return w;
}

const urls = ["https://e0.example", "https://e1.example", "https://e2.example"];
const names = (msg) => /e[012]\.example/.test(String(msg));

/** One reader (treasury or token) over `polls` polls on a simulated clock: what each poll did. */
async function runReader(kind, states, polls, variant = "a", reach = 6, { lat = 0, per = PER_POLL, from = null, T0 = 1000, first = START } = {}) {
  const v = VARIANTS[variant], cadence = kind === "treasury" ? 20 : 5, w = world(states, cadence, v.zero, reach, lat, { T0, first });
  let now = TS0 * 1000;
  const rpc = new Rpc(urls, { fetchImpl: w.fetchImpl, timeoutMs: TIMEOUT });
  const r = new LogReader({ rpc, filters: kind === "treasury" ? treasuryFilters() : tokenFilters({ token: TOKEN, distributor: DIST }), from: from ?? v.from,
    confirm: kind === "treasury" ? 0 : 2, span: v.span, maxRanges: 4, readMs: READ, headMs: HEAD, margin: MARGIN, stuckMs: 60000, clock: () => now });
  const seen = new Map(), out = [];
  for (let k = 0; k < polls; k++) {
    now = (TS0 + k * cadence) * 1000;
    const before = r.next, t = Date.now();
    let err = null;
    try {
      // handed over range by range, as the relay does
      await r.poll({ hand: (g) => {
        const evs = kind === "treasury" ? treasuryEvents(g.logs, TREASURY).filter(([x]) => x === "tin") : tokenEvents(g.logs, { token: TOKEN, decimals: 0 }).filter(([x]) => x === "transfer");
        for (const [, e] of evs) seen.set(e.block, (seen.get(e.block) || 0) + 1);
      } });
      err = r.trouble;
    } catch (e) { err = String(e.message || e); }
    // how far behind the chain's real head its place is, and whether it read all it could (level with its second head)
    out.push({ k, at: k * cadence, moved: r.next > before, err, ms: Date.now() - t, lag: w.T - (r.next - 1), level: Number.isFinite(r.safe) && r.next - 1 >= r.safe, next: r.next,
      span: r.span, last: r.ranges && r.ranges.length ? r.ranges.at(-1).to - r.ranges.at(-1).from + 1 : null });
    w.T += per;
  }
  return { out, seen, next: r.next, cadence };
}

/** The assertions on one reader's run. */
function check(kind, states, run, variant = "a") {
  const label = `${kind} ${variant} [${states.join(", ")}]`, { out, seen, next, cadence } = run;
  const healthy = states.filter((s) => HEALTHY.has(s)).length;
  // (1) two or more healthy endpoints: it moves every poll
  if (healthy >= 2) for (const p of out) assert.ok(p.moved, `${label}: poll ${p.k} did not move (${p.err})`);
  // (2) nothing passed over: every block from the start to its place, each once
  for (let b = START; b < next; b++) assert.equal(seen.get(b), 1, `${label}: block ${b} delivered ${seen.get(b) || 0} times`);
  // (5) how far behind the real head: once it has read all it could, within the margin and a poll's blocks, or told
  const threshold5 = kind === "treasury" ? 6 : 12, bound5 = kind === "treasury" ? 200 : 125, allowed = MARGIN + PER_POLL + (kind === "treasury" ? 0 : 2) + 3;
  const level = out.findIndex((p) => p.level), behind = level < 0 ? -1 : out.findIndex((p, i) => i >= level && p.lag > allowed);
  if (SEEN(states) && behind >= 0 && out[out.length - 1].at - out[behind].at >= bound5) {
    let fails = 0, told = null;
    for (const p of out) { fails = p.err ? fails + 1 : 0; if (fails >= threshold5 && told === null && p.k >= behind) told = p; }
    assert.ok(told && told.at - out[behind].at <= bound5, `${label}: ${out[behind].lag} blocks behind the head from poll ${behind}, told ${told ? `${told.at - out[behind].at} s later` : "never"} (${out.slice(behind).map((p) => p.err).join(" | ")})`);
    assert.ok(names(told.err), `${label}: the line names an endpoint: ${told.err}`);
  }
  assert.ok([...seen.keys()].every((b) => b < next), `${label}: a block past its place`);
  // (3) stopped: told within the bound, by a line naming an endpoint
  const threshold = kind === "treasury" ? 6 : 12, bound = kind === "treasury" ? 200 : 125;
  const last = out.findLastIndex((p) => p.moved), stall = last + 1;
  if (stall < out.length && out[out.length - 1].at - out[stall].at >= bound) {
    let fails = 0, told = null;
    for (const p of out) { fails = p.err ? fails + 1 : 0; if (fails >= threshold && told === null && p.k >= stall) told = p; }
    assert.ok(told, `${label}: stopped at poll ${stall} and nobody was told (${out.slice(stall).map((p) => p.err).join(" | ")})`);
    assert.ok(told.at - out[stall].at <= bound, `${label}: told ${told.at - out[stall].at} s after it stopped`);
    assert.ok(names(told.err) || /no endpoint/.test(told.err), `${label}: the line names what is wrong: ${told.err}`);
  }
  // (4) no poll longer than its bound (a poll's READ, and what a request in flight takes to stop)
  for (const p of out) assert.ok(p.ms <= POLL_MAX, `${label}: poll ${p.k} took ${Math.round(p.ms)} ms`);
  return { stalled: stall < out.length, told: stall < out.length };
}

for (const kind of ["treasury", "token"]) for (const variant of ["a", "b"]) {
  test(`every state of three endpoints, the ${kind} reader (${variant === "a" ? "one range a poll" : "catch-ups, zero block times"}): moves, passes nothing over, stays near the head or tells, tells when it stops, bounded polls (84 cells)`, { timeout: 600000 }, async () => {
    const polls = kind === "treasury" ? 18 : 34;
    const runs = [];
    for (let i = 0; i < cells.length; i += 21) runs.push(...(await Promise.all(cells.slice(i, i + 21).map((st) => runReader(kind, st, polls, variant)))));
    let stalled = 0;
    cells.forEach((st, i) => { if (check(kind, st, runs[i], variant).stalled) stalled++; });
    process.stdout.write(`# ${kind} ${variant}: 84 cells, ${stalled} where it stops (each told within its bound); the longest poll ${Math.max(...runs.flatMap((x) => x.out.map((p) => p.ms)))} ms\n`);
  });
}

test("every state of three endpoints, the ledger (one range a poll; catch-ups with zero block times): moves with the reader, applies every transfer once, bounded feeds (84 cells)", { timeout: 600000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const LEDGER = 300;
  async function runLedger(states, variant, codeLat = 0) {
    const w = world(states, 5, VARIANTS[variant].zero, 6, 0, { codeLat });
    const st = sqlStorage(), store = new Map();
    const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => store.set(k, JSON.parse(JSON.stringify(v))), getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {},
      sql: st.sql, transactionSync: st.transactionSync }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
    const facts = { chain: "arbitrum", token: TOKEN, distributor: DIST, decimals: 0, from_block: START, token_block: START, supply: 1e9, exclude: [], exchange: [], pools: [], vesting: {}, burn: [] };
    const r = new Relay(ctx, { TREASURY: "off", LAUNCH: JSON.stringify(facts), READ_MS: String(READ), HEAD_MS: String(HEAD), LAG_S: String(MARGIN * 0.25), LEDGER_MS: String(LEDGER), LEDGER_LAG_S: "1" });
    await r.ready;
    r.rpcs.set("arbitrum", new Rpc(urls, { fetchImpl: w.fetchImpl, timeoutMs: TIMEOUT }));
    await r.arrange(factsOf(r.operator, null), Date.now());
    if (variant === "b") { r.token.reader.span = r.token.reader.maxSpan = 25; r.token.reader.maxRanges = 4; }       // a catch-up, four ranges a poll
    let now = TS0 * 1000;
    r.token.reader.clock = () => now;                     // the stuck rule on the relay's own minutes (a 5 s poll)
    const out = [];
    for (let k = 0; k < 20; k++) {
      now = (TS0 + k * 5) * 1000;
      const before = r.ledger.cursor, t0 = Date.now();
      await r.pollChain();
      out.push({ k, moved: r.ledger.cursor !== null && (before === null || r.ledger.cursor > before), at: r.ledger.cursor, end: r.token.reader.next - 1, err: r.token.err || r.ledgerErr,
        ms: Date.now() - t0, lgMs: r.lgMs || 0 });
      w.T += PER_POLL;
    }
    return { out, transfers: r.ledger.s.transfers, cursor: r.ledger.cursor, fails: r.token.fails, err: r.token.err };
  }
  let stalled = 0, maxLg = 0, maxPoll = 0;
  for (const variant of ["a", "b"]) for (let i = 0; i < cells.length; i += 12) {
    const part = cells.slice(i, i + 12), runs = await Promise.all(part.map((st) => runLedger(st, variant)));
    part.forEach((states, j) => {
      const label = `ledger ${variant} [${states.join(", ")}]`, { out, transfers, cursor, err } = runs[j];
      const healthy = states.filter((s) => HEALTHY.has(s)).length;
      if (healthy >= 2) for (const p of out) {
        assert.ok(p.moved, `${label}: poll ${p.k}: the ledger did not move (${p.err})`);
        assert.equal(p.at, p.end, `${label}: poll ${p.k}: the ledger at the reader's place`);
      }
      // every transfer from the start to its cursor, once (one a block; the first funds the distributor)
      if (cursor !== null) assert.equal(transfers, cursor - START + 1, `${label}: transfers applied`);
      if (!out[out.length - 1].moved && !out[out.length - 2].moved) { stalled++; assert.ok(err && (names(err) || /no endpoint/.test(err)), `${label}: stopped, and the reader's line says why: ${err}`); }
      for (const p of out) { maxLg = Math.max(maxLg, p.lgMs); maxPoll = Math.max(maxPoll, p.ms); assert.ok(p.lgMs <= LEDGER + STEP, `${label}: the ledger's share took ${Math.round(p.lgMs)} ms`); assert.ok(p.ms <= READ + LEDGER + STEP, `${label}: poll ${p.k} took ${Math.round(p.ms)} ms`); }
    });
  }
  process.stdout.write(`# ledger: 168 runs (84 cells, two ways), ${stalled} where it stops (with the token reader, which tells); the longest ledger share ${maxLg} ms, poll ${maxPoll} ms\n`);
  // (round 16, C2: no cell above reaches the ledger's share, so its bound could not fail) the lookups of new addresses
  // answered only after 400 ms, longer than the share: the share is reached in every poll that looks one up, and never
  // passed by more than the clock's step
  for (const variant of ["a", "b"]) {
    const { out } = await runLedger(["healthy", "healthy", "healthy"], variant, 400), most = Math.max(...out.map((p) => p.lgMs));
    process.stdout.write(`# ledger ${variant}, lookups slower than its share: the longest share ${most} ms of ${LEDGER}\n`);
    assert.ok(most >= LEDGER, `ledger ${variant}: the share reached (${most} ms)`);
    for (const p of out) assert.ok(p.lgMs <= LEDGER + STEP, `ledger ${variant}, slow lookups: poll ${p.k}: the ledger's share took ${p.lgMs} ms`);
  }
});

test("the relay counts a reader's trouble and tells the owner with its line: a stuck second endpoint under the treasury", async (t) => {
  t.mock.method(console, "log", () => {});
  const w = world(["healthy", "stuck", "down"], 20), sent = [], store = new Map();
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => store.set(k, v), getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {} },
    blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const r = new Relay(ctx, { WATCH: { send: async (x) => { sent.push(x); return true; } }, READ_MS: String(READ), HEAD_MS: String(HEAD) });
  await r.ready;
  r.rpcs.set("arbitrum", new Rpc(urls, { fetchImpl: w.fetchImpl, timeoutMs: TIMEOUT }));
  await r.arrange(factsOf(r.operator, null), Date.now());
  assert.ok(r.treasury, "the treasury reader");
  let now = TS0 * 1000;
  r.hub.launch = { at: new Date(Date.now() + 3600e3).toISOString() };     // a launch in sight: troubles are told
  r.treasury.reader.clock = () => now;
  r.treasury.reader.next = START; r.treasury.reader.start = START;
  for (let k = 0; k < 12; k++) {
    now = (TS0 + k * 20) * 1000;
    await r.pollTreasury();
    await r.checkAlerts(now);
    w.T += PER_POLL;
  }
  const line = sent.find((x) => x.includes("Protocol Treasury reader"));
  assert.ok(line, `told: ${sent.join(" | ")} (fails ${r.treasury.fails}, ${r.treasury.err}, next ${r.treasury.reader.next})`);
  assert.match(line, /no second endpoint has passed block 1000 .* e0\.example/);
});

// Item 10 (the deployed treasury reader stood still 3 min 39 s on 4 Dec 2026, 21:10 to 21:13 UTC): a leading endpoint that
// answers its head but refuses a range starting more than `reach` blocks back ("-32602 Archive requests require a personal
// token", publicnode's free tier), a second holding its own head a block under, a third four under; with and without
// HTTP 429s on the two that serve. On 7505444 the range's end was the second head, which only the second held: the third
// was under it and the first refused, so no endpoint could confirm an empty list and nothing moved until the heads' order
// changed. Each reader must move every poll while two endpoints serve; with 429s on them it never passes a log over,
// never stops two polls running and is never reported.
const ITEM10 = [["archive", "holds", "under"], ["holds", "archive", "under"], ["under", "holds", "archive"], ["archive", "holds429", "under"],
  ["archive", "holds", "under429"], ["archive", "holds429", "under429"]];
const has429 = (st) => st.some((x) => x.endsWith("429"));

for (const kind of ["treasury", "token"]) for (const variant of ["a", "b"]) for (const reach of [6, 30]) {
  test(`item 10: an endpoint that refuses ranges starting more than ${reach} blocks back, the ${kind} reader (${variant === "a" ? "one range a poll" : "catch-ups"}): moves every poll while two serve`, { timeout: 120000 }, async () => {
    const polls = kind === "treasury" ? 18 : 34;
    const runs = await Promise.all(ITEM10.map((st) => runReader(kind, st, polls, variant, reach)));
    ITEM10.forEach((st, i) => {
      const { out, seen, next } = runs[i], label = `${kind} ${variant} reach ${reach} [${st.join(", ")}]`;
      for (let b = START; b < next; b++) assert.equal(seen.get(b), 1, `${label}: block ${b} delivered ${seen.get(b) || 0} times`);
      if (!has429(st)) for (const p of out) assert.ok(p.moved, `${label}: poll ${p.k} did not move (${p.err})`);
      let run = 0, worst = 0;
      for (const p of out) { run = p.moved ? 0 : run + 1; worst = Math.max(worst, run); }
      assert.ok(worst <= 2, `${label}: ${worst} polls in a row without moving (${out.map((p) => (p.moved ? "." : "x")).join("")})`);
      console.log(`# ${label}: ${out.map((p) => (p.moved ? "." : "x")).join("")}`);
      assert.ok(out.at(-1).lag <= MARGIN + PER_POLL + 8, `${label}: ${out.at(-1).lag} blocks behind at the end`);
      for (const p of out) assert.ok(p.ms <= POLL_MAX, `${label}: poll ${p.k} took ${Math.round(p.ms)} ms`);
    });
  });
}

test("item 10: the ledger's feed with an endpoint that refuses older ranges (one range a poll; catch-ups): moves with the reader every poll while two serve", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  for (const variant of ["a", "b"]) for (const st of ITEM10) {
    const w = world(st, 5, VARIANTS[variant].zero, 6), sq = sqlStorage(), store = new Map();
    const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => store.set(k, JSON.parse(JSON.stringify(v))), getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {},
      sql: sq.sql, transactionSync: sq.transactionSync }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
    const facts = { chain: "arbitrum", token: TOKEN, distributor: DIST, decimals: 0, from_block: START, token_block: START, supply: 1e9, exclude: [], exchange: [], pools: [], vesting: {}, burn: [] };
    const r = new Relay(ctx, { TREASURY: "off", LAUNCH: JSON.stringify(facts), READ_MS: String(READ), HEAD_MS: String(HEAD), LAG_S: String(MARGIN * 0.25), LEDGER_MS: "300", LEDGER_LAG_S: "1" });
    await r.ready;
    r.rpcs.set("arbitrum", new Rpc(urls, { fetchImpl: w.fetchImpl, timeoutMs: TIMEOUT }));
    await r.arrange(factsOf(r.operator, null), Date.now());
    if (variant === "b") { r.token.reader.span = r.token.reader.maxSpan = 25; r.token.reader.maxRanges = 4; }
    let now = TS0 * 1000;
    r.token.reader.clock = () => now;
    const label = `ledger ${variant} [${st.join(", ")}]`, marks = [];
    let run = 0, worst = 0;
    for (let k = 0; k < 20; k++) {
      now = (TS0 + k * 5) * 1000;
      const before = r.ledger.cursor;
      await r.pollChain();
      const moved = r.ledger.cursor !== null && (before === null || r.ledger.cursor > before);
      marks.push(moved ? "." : "x");
      if (!has429(st)) { assert.ok(moved, `${label}: poll ${k}: the ledger did not move (${r.token.err || r.ledgerErr})`); assert.equal(r.ledger.cursor, r.token.reader.next - 1, `${label}: poll ${k}: at the reader's place`); }
      run = moved ? 0 : run + 1; worst = Math.max(worst, run);
      w.T += PER_POLL;
    }
    assert.ok(worst <= 2, `${label}: ${worst} polls in a row without moving (${marks.join("")})`);
    process.stdout.write(`# ${label}: ${marks.join("")}\n`);
    assert.equal(r.ledger.s.transfers, r.ledger.cursor - START + 1, `${label}: every transfer once`);
    assert.ok((r.token.fails || 0) < 12, `${label}: reported`);
  }
});

// Round 3, defect 5: refusals that come and go (an endpoint that refuses ranges older than `reach` blocks on every other
// request) with every other state. No cell may leave a reader stalled longer than the deployed code (7505444) does: its
// longest run of polls without moving, counting a poll only while it is behind the deployed reader's place or level with
// it while that one does not move either (a reader that read as far one poll sooner waits for the chain, it is not
// stalled), may not exceed the deployed reader's longest run in that cell. The deployed places were measured once with this very table on that commit
// (tests/relay-endpoint-deployed.json, written with STALLS_OUT=<file> on a copy of 7505444 holding this test).
const v0 = (kind, variant) => VARIANTS[variant].from;
const ROUND3 = ["healthy", "behind", "far", "stuck", "slow", "down", "ahead", "archive", "flaky"];
const r3cells = [];
for (let a = 0; a < ROUND3.length; a++) for (let b = a; b < ROUND3.length; b++) for (let c = b; c < ROUND3.length; c++) {
  const st = [ROUND3[c], ROUND3[b], ROUND3[a]];
  if (st.some((x) => x === "archive" || x === "flaky")) r3cells.push(st);
}
test(`refusals that come and go, with every other state (${r3cells.length} cells, both readers, both ways): never stalled longer than the deployed code`, { timeout: 600000 }, async () => {
  const { readFileSync, writeFileSync, existsSync } = await import("node:fs");
  const file = new URL("./relay-endpoint-deployed.json", import.meta.url), out = {};
  const deployed = !process.env.STALLS_OUT && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  const longer = [];
  let stalled = 0, stalledDeployed = 0, behindAtEnd = 0;
  for (const kind of ["treasury", "token"]) for (const variant of ["a", "b"]) {
    const polls = kind === "treasury" ? 18 : 34, runs = [];
    for (let i = 0; i < r3cells.length; i += 27) runs.push(...(await Promise.all(r3cells.slice(i, i + 27).map((st) => runReader(kind, st, polls, variant, 6)))));
    r3cells.forEach((st, i) => {
      const key = `${kind} ${variant} ${st.join(",")}`, { out: o, seen, next } = runs[i];
      for (let b = START; b < next; b++) assert.equal(seen.get(b), 1, `${key}: block ${b} delivered ${seen.get(b) || 0} times`);
      out[key] = o.map((p) => p.next);
      if (process.env.STALLS_SHOW && key.includes(process.env.STALLS_SHOW)) process.stdout.write(`# ${key}: ${o.map((p) => (p.moved ? "." : "x")).join("")} ${o.map((p) => p.next).join(",")}\n`);
      if (!deployed) return;
      const d = deployed[key];
      let run = 0, worst = 0, drun = 0, dworst = 0;
      o.forEach((p, j) => {
        // (stalled: not moving while behind the deployed reader, or level with it while it does not move either)
        run = !p.moved && (p.next < d[j] || (p.next === d[j] && (j ? d[j - 1] === d[j] : true))) ? run + 1 : 0; worst = Math.max(worst, run);
        drun = j && d[j] === d[j - 1] ? drun + 1 : j ? 0 : (d[0] === v0(kind, variant) ? 1 : 0); dworst = Math.max(dworst, drun);
      });
      stalled += worst; stalledDeployed += dworst; if (o.at(-1).next < d.at(-1)) behindAtEnd++;
      if (worst > dworst) longer.push(`${key}: ${worst} polls without moving, the deployed code ${dworst}`);
    });
  }
  if (process.env.STALLS_OUT) { writeFileSync(process.env.STALLS_OUT, JSON.stringify(out)); return; }
  assert.ok(deployed, "the deployed code's places (tests/relay-endpoint-deployed.json)");
  assert.deepEqual(longer, []);
  process.stdout.write(`# refusals that come and go: ${r3cells.length * 4} runs; the longest stalls summed ${stalled} (the deployed code ${stalledDeployed}); ${behindAtEnd} runs end a few blocks short of the deployed reader (ranges end at the second head among endpoints that serve)\n`);
});

// Round 13: the rehearsal of 5 Dec 2026 (05:47 UTC) stood still five polls on a ten-minute backlog with two endpoints
// serving: each range of about 2,500 logs took its whole poll, and its distributor's empty list then waited for a second
// endpoint holding the range's end (the second head alternating with publicnode's, which refused such ranges). Here: a
// backlog of thousands of blocks, a log in each, three endpoints as on that morning (e0 tenderly: serves, ~12% HTTP
// 429; e1 arb1: a block under on alternate polls, serves, ~12% 429; e2 publicnode: at the head, refusing ranges starting
// more than 2,970 blocks back on one poll and more than 111 on the next), each request taking 300 ms and its logs' cost,
// times scaled by 0.1. The reader must move in its first poll, and never stand two polls in a row, while two serve
// (71a3dd3's reader: up to four polls in a row at the start).
function backlogWorld(perLog, seed = 7) {
  const w = { T: 1_000_000, flip: 0, seed };
  const rnd = () => ((w.seed = (w.seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const headOf = (i) => [w.T, w.T - (w.flip % 2), w.T - ((w.flip + 1) % 2)][i];
  const sleep = (ms, signal) => new Promise((ok, no) => { const t = setTimeout(ok, ms); if (signal) signal.addEventListener("abort", () => { clearTimeout(t); no(signal.reason); }); });
  const answer = (i, { id, method, params }) => {
    const head = headOf(i);
    if (method === "eth_getBlockByNumber") {
      if (params[0] === "latest") return [{ id, result: { number: h(head), timestamp: h(1774900000 + head), hash: "0x" + head.toString(16).padStart(64, "0") } }, 0];
      const n = parseInt(params[0], 16); return [{ id, result: n <= head ? { number: params[0], timestamp: h(1774900000 + n), hash: "0x" + n.toString(16).padStart(64, "0") } : null }, 0];
    }
    if (method === "eth_getLogs") {
      const f = params[0], from = parseInt(f.fromBlock, 16), to = Math.min(parseInt(f.toBlock, 16), head);
      if (i === 2 && head - from > (w.flip % 2 ? 2970 : 111)) return [{ id, error: { code: -32602, message: "Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode" } }, 0];
      const out = [];
      if (String(f.address).toLowerCase() === TOKEN) for (let b = from; b <= to; b++) out.push({ address: TOKEN, blockNumber: h(b), logIndex: "0x0", blockHash: "0x" + b.toString(16).padStart(64, "0"), blockTimestamp: h(1774900000 + b), removed: false,
        transactionHash: "0x" + (b * 7).toString(16).padStart(64, "0"), topics: [TRANSFER, pad(A(0x5000 + (b % 999))), pad(A(0x6000 + (b % 777)))], data: amountWord(10) });
      return [{ id, result: out }, out.length];
    }
    return [{ id, error: { code: 3, message: "execution reverted" } }, 0];
  };
  w.fetchImpl = async (u, init) => {
    const i = +new URL(u).host.match(/e(\d)/)[1];
    if (i < 2 && rnd() < 0.12) { await sleep(30, init.signal); return new Response("Too Many Requests", { status: 429 }); }
    const body = JSON.parse(init.body), list = [].concat(body).map((x) => answer(i, x));
    await sleep(30 + list.reduce((a, x) => a + x[1], 0) * perLog * 0.1, init.signal);
    const out = list.map((x) => x[0]);
    return new Response(JSON.stringify(Array.isArray(body) ? out : out[0]), { status: 200, headers: { "content-type": "application/json" } });
  };
  return w;
}
async function backlogRun(perLog, back, polls = 12) {
  const w = backlogWorld(perLog), rpc = new Rpc(urls, { fetchImpl: w.fetchImpl, timeoutMs: 800 });
  const r = new LogReader({ rpc, filters: tokenFilters({ token: TOKEN, distributor: DIST }), from: w.T - back, confirm: 0, span: 7200, maxRanges: 4, readMs: 250, headMs: 120, margin: 20, stuckMs: 60000 });
  const out = [];
  for (let k = 0; k < polls; k++) {
    const before = r.next;
    let err = null;
    try { await r.poll(); err = r.trouble; } catch (e) { err = String(e.message); }
    out.push({ moved: r.next - before, behind: r.safe - (r.next - 1), err });
    w.T += 20; w.flip++;
    if (r.next - 1 >= r.safe && k > 0) break;
  }
  return out;
}
test("round 13: a backlog of thousands of blocks and logs, two endpoints serving and a third refusing on and off (the rehearsal's start): the reader moves in its first poll and never stands two in a row", { timeout: 300000 }, async () => {
  const cells = [];
  for (const perLog of [0.3, 0.6]) for (const back of [2600, 6000, 20000]) cells.push([perLog, back]);
  const runs = await Promise.all(cells.map(([p, b]) => backlogRun(p, b)));
  runs.forEach((out, i) => {
    const [perLog, back] = cells[i], marks = out.map((p) => (p.moved > 0 ? "." : "x")).join(""), label = `${back} blocks behind, ${perLog} ms a log`;
    process.stdout.write(`# backlog ${label}: ${out.map((p) => (p.moved > 0 ? p.moved : "x")).join(" ")}\n`);
    assert.ok(out[0].moved > 0, `${label}: the first poll did not move (${out[0].err})`);
    let run = 0, worst = 0;
    for (const p of out) { run = p.moved > 0 || p.behind <= 0 ? 0 : run + 1; worst = Math.max(worst, run); }
    assert.ok(worst <= 1, `${label}: two polls in a row without moving (${marks}): ${(out.find((p) => !(p.moved > 0)) || {}).err}`);
  });
  // reads slower than half a poll for a thousand blocks (0.9 ms a log): moving within its first two polls
  const heavy = await backlogRun(0.9, 2600);
  assert.ok(heavy[0].moved > 0 || heavy[1].moved > 0, `0.9 ms a log: ${heavy.map((p) => (p.moved > 0 ? "." : "x")).join("")}`);
});

// Round 15 (the review of 8cb351a, defect A): round 13's pace model took an endpoint's latency for a cost per block. An
// answer taking more than two thirds of what was left of the poll, but less than all of it, cut every range as too slow,
// halved down to one block, and one block was cut too: the reader never moved and its span fell from 2,000 to 1 (91af126
// read the same backlog in one poll). The family: all three endpoints at the head, every answer with logs in it taking
// 10, 50, 70, 90 or 110% of the poll's read share (READ) however many blocks it covers, the heads fast; each reader (the
// treasury's, the token's, the ledger behind the token's) with a backlog of one block a poll and of 400 blocks. Each must
// move every poll whenever an answer fits the poll at all, never let its span fall below the last range it read, and
// never stand still longer than 91af126 did in the same cell nor end behind it (its places measured with this very
// table on a copy of 91af126: tests/relay-endpoint-latency-91af126.json, written with FAMILY_OUT=<file>). An answer
// with no logs (an empty list confirmed) stays quick, as the distributor's claim lists were on the rehearsal.
const LATS = [0.1, 0.5, 0.7, 0.9, 1.1];
async function familyLedger(back, lat, polls) {
  const per = back === "one" ? 1 : PER_POLL, w = world(["healthy", "healthy", "healthy"], 5, false, 6, lat), sq = sqlStorage(), store = new Map();
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => store.set(k, JSON.parse(JSON.stringify(v))), getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {},
    sql: sq.sql, transactionSync: sq.transactionSync }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const first = back === "one" ? 1000 - 2 : 600;
  const facts = { chain: "arbitrum", token: TOKEN, distributor: DIST, decimals: 0, from_block: first, token_block: first, supply: 1e9, exclude: [], exchange: [], pools: [], vesting: {}, burn: [] };
  const r = new Relay(ctx, { TREASURY: "off", LAUNCH: JSON.stringify(facts), READ_MS: String(READ), HEAD_MS: String(HEAD), LAG_S: String(MARGIN * 0.25), LEDGER_MS: "300", LEDGER_LAG_S: "1" });
  await r.ready;
  r.rpcs.set("arbitrum", new Rpc(urls, { fetchImpl: w.fetchImpl, timeoutMs: TIMEOUT }));
  await r.arrange(factsOf(r.operator, null), Date.now());
  let now = TS0 * 1000;
  r.token.reader.clock = () => now;
  const out = [];
  for (let k = 0; k < polls; k++) {
    now = (TS0 + k * 5) * 1000;
    const before = r.ledger.cursor, rd = r.token.reader;
    await r.pollChain();
    out.push({ moved: r.ledger.cursor !== null && (before === null || r.ledger.cursor > before), next: (r.ledger.cursor ?? first - 1) + 1, span: rd.span,
      last: rd.ranges && rd.ranges.length ? rd.ranges.at(-1).to - rd.ranges.at(-1).from + 1 : null });
    w.T += per;
  }
  return out;
}
async function familyRun(kind, back, p, polls = 16) {
  const lat = Math.round(p * READ);
  if (kind === "ledger") return familyLedger(back, lat, polls);
  const opts = back === "one" ? { lat, per: 1, from: 1000 - (kind === "token" ? 2 : 0) } : { lat, per: PER_POLL, from: 600 };
  const run = await runReader(kind, ["healthy", "healthy", "healthy"], polls, "a", 6, opts);
  return run.out.map((x) => ({ moved: x.moved, next: x.next, span: x.span, last: x.last }));
}
test("round 15: answers taking 10 to 110% of the poll's read share, one-block and 400-block backlogs, all three readers: moves every poll when an answer fits, never shrinks below what last worked, never worse than 91af126", { timeout: 600000 }, async () => {
  const { readFileSync, writeFileSync, existsSync } = await import("node:fs");
  const file = new URL("./relay-endpoint-latency-91af126.json", import.meta.url), cellsF = [];
  for (const kind of ["treasury", "token", "ledger"]) for (const back of ["one", "many"]) for (const p of LATS) cellsF.push([kind, back, p]);
  const runs = await Promise.all(cellsF.map(([k, b, p]) => familyRun(k, b, p)));
  if (process.env.FAMILY_OUT) { writeFileSync(process.env.FAMILY_OUT, JSON.stringify(Object.fromEntries(cellsF.map((c, i) => [c.join(" "), runs[i].map((x) => [x.moved ? 1 : 0, x.next])])))); return; }
  const deployed = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  assert.ok(deployed, "91af126's places (tests/relay-endpoint-latency-91af126.json)");
  const bad = [];
  cellsF.forEach(([kind, back, p], i) => {
    const out = runs[i], key = `${kind} ${back} ${p}`, d = deployed[key], marks = out.map((x) => (x.moved ? "." : "x")).join("");
    process.stdout.write(`# latency ${key}: ${marks} to ${out.at(-1).next - 1}, span ${out.at(-1).span} (91af126: ${d.map((x) => (x[0] ? "." : "x")).join("")} to ${d.at(-1)[1] - 1})\n`);
    if (p < 1) out.forEach((x, k) => { if (!x.moved) bad.push(`${key}: poll ${k} did not move (${marks})`); });
    // (while answers fit the poll: at 110% a range no wider than one read before fails with the whole poll, which drops
    // that floor, else a range grown heavier, logs where the last had none, would hold the reader there for good)
    let last = null;
    if (p < 1) out.forEach((x, k) => {
      if (last !== null && x.span < Math.min(last, x.last ?? last)) bad.push(`${key}: poll ${k}: span ${x.span}, below the last range read (${last} blocks)`);
      if (x.last !== null) last = x.last;
    });
    // (never worse, as the refusals test below counts it: its longest run of polls without moving, a poll counted while
    // it is behind 91af126's place or level with it while that one does not move either, no longer than 91af126's own;
    // and never ending behind it)
    let run = 0, worst = 0, drun = 0, dworst = 0;
    out.forEach((x, j) => {
      const dn = d[j][1], dmoved = d[j][0];
      run = !x.moved && (x.next < dn || (x.next === dn && !dmoved)) ? run + 1 : 0; worst = Math.max(worst, run);
      drun = dmoved ? 0 : drun + 1; dworst = Math.max(dworst, drun);
    });
    if (worst > dworst) bad.push(`${key}: ${worst} polls in a row without moving, 91af126 ${dworst} (${marks})`);
    if (out.at(-1).next < d.at(-1)[1]) bad.push(`${key}: ends at ${out.at(-1).next - 1}, 91af126 at ${d.at(-1)[1] - 1}`);
  });
  assert.deepEqual(bad, []);
});

// Round 16 (the review of 2587885, C1): a wider try got less time than one answer takes (with a 900 ms answer in a 2 s
// poll, the room kept for what last worked left it 875 ms), so it always failed and the span flipped between 2,000 and
// 1,000: a 20,000-block backlog took 13 polls, 91af126 5. The catch-up of a 20,000-block backlog (a log in every block,
// all three endpoints at the head, every answer carrying logs taking 20, 45, 70 or 90% of READ, both readers) must take
// no more polls than 91af126 did, measured with this very test on a copy of 91af126 (CATCHUP_OUT=1 prints them):
const CATCHUP_91AF126 = { "treasury 0.2": 3, "treasury 0.45": 7, "treasury 0.7": 20, "treasury 0.9": 20, "token 0.2": 3, "token 0.45": 7, "token 0.7": 20, "token 0.9": 20 };
test("round 16: the catch-up of a 20,000-block backlog at 20, 45, 70 and 90% latency takes no more polls than 91af126", { timeout: 300000 }, async () => {
  const cellsC = [];
  for (const kind of ["treasury", "token"]) for (const p of [0.2, 0.45, 0.7, 0.9]) cellsC.push([kind, p]);
  const runs = await Promise.all(cellsC.map(([kind, p]) => runReader(kind, ["healthy", "healthy", "healthy"], 60, "a", 6, { lat: Math.round(p * READ), from: 1000, T0: 21000, first: 1000 })));
  const polls = Object.fromEntries(cellsC.map(([kind, p], i) => [`${kind} ${p}`, runs[i].out.findIndex((x) => x.level) + 1 || Infinity]));
  if (process.env.CATCHUP_OUT) { process.stdout.write(`# CATCHUP ${JSON.stringify(polls)}\n`); return; }
  const worse = [];
  for (const [k, n] of Object.entries(polls)) {
    process.stdout.write(`# catch-up ${k}: ${n} polls (91af126: ${CATCHUP_91AF126[k]}); spans ${runs[cellsC.findIndex(([a, b]) => `${a} ${b}` === k)].out.slice(0, n).map((x) => x.span).join(" ")}\n`);
    if (!(n <= CATCHUP_91AF126[k])) worse.push(`${k}: ${n} polls, 91af126 ${CATCHUP_91AF126[k]}`);
  }
  assert.deepEqual(worse, []);
});

// Ordinary provider responses on the same clock, blocks and event decoders as the endpoint matrix. Each returned poll
// has already checked its time budget and the hand-over of every block through its cursor, including partial polls.
function recoveryReader(kind, { span = 7200, maxRanges = 4 } = {}) {
  const first = 1000, readMs = 250, treasury = kind === "treasury";
  const w = world(["healthy", "healthy", "healthy"], treasury ? 20 : 5, false, 6, 0, { first });
  let profile, attempts, ranges, next = first;
  const rpc = new Rpc(urls, { timeoutMs: 800, fetchImpl: async (url, init) => {
    const calls = [].concat(JSON.parse(init.body));
    const filter = calls.find((x) => x.method === "eth_getLogs")?.params[0];
    const width = filter ? parseInt(filter.toBlock, 16) - parseInt(filter.fromBlock, 16) + 1 : 0;
    const primary = filter && (treasury ? filter.topics[2] : filter.address === TOKEN);
    // Treasury now votes one complete range at several endpoints concurrently. Count the range decision once;
    // rpc.stats.requests below continues to count every network request against the unchanged cost bounds.
    const range = filter && `${filter.fromBlock}:${filter.toBlock}`;
    if (primary && (!treasury || !ranges.has(range))) attempts.push(width);
    const refused = width > w.limit;
    const latency = primary && !refused ? profile.latency : 10;
    let ms = typeof latency === "function" ? (treasury && ranges.has(range) ? ranges.get(range) : latency(width)) : latency;
    if (primary && treasury) ranges.set(range, ms);
    await sleepOn(ms, init.signal);
    if (refused && profile.status) return new Response("busy", { status: profile.status });
    return w.fetchImpl(url, init);
  } });
  const filters = treasury ? treasuryFilters() : tokenFilters({ token: TOKEN, distributor: DIST });
  const reader = new LogReader({ rpc, filters, from: first, span, maxRanges, readMs, headMs: 120 });
  return async (head, { latency = 10, limit = Infinity, status = null, rpcError = "block range limit exceeded" } = {}) => {
    w.T = head; w.limit = limit; w.rpcError = rpcError; profile = { latency, status }; attempts = []; ranges = new Map();
    const start = Date.now(), before = next, requests = rpc.stats.requests, handed = [];
    let error;
    try { await reader.poll({ hand: (range) => handed.push(range) }); } catch (e) { error = e; }
    for (const range of handed) {
      assert.equal(range.from, next, `${kind} hand-over starts at its cursor`);
      const events = treasury ? treasuryEvents(range.logs, TREASURY) : tokenEvents(range.logs, { token: TOKEN, decimals: 0 });
      const blocks = events.filter(([k]) => k === (treasury ? "tin" : "transfer")).map(([, e]) => e.block);
      assert.equal(blocks.length, range.to - range.from + 1);
      assert.ok(blocks.every((block, i) => block === next + i), `${kind} events arrive in order, each once`);
      next = range.to + 1;
    }
    assert.equal(reader.next, next);
    assert.ok(Date.now() - start <= readMs + STEP, `${kind} poll exceeded ${readMs} ms`);
    return { moved: next - before, level: next > head, requests: rpc.stats.requests - requests, attempts, error };
  };
}

for (const kind of ["token", "treasury"]) {
  const per = kind === "token" ? 20 : 80;
  test(`${kind} recovers from a single timeout as soon as the smaller range works`, {}, async () => {
    const poll = recoveryReader(kind);
    let head = 999 + per;
    const warm = await poll(head, { latency: 165 });
    assert.equal(warm.moved, per);
    head += 2000 + per;
    const outage = await poll(head, { latency: 400 });
    assert.ok(outage.error);
    assert.equal(outage.moved, 0);
    const recovery = [];
    do { head += per; recovery.push(await poll(head)); } while (!recovery.at(-1).level && recovery.length < 10);
    assert.equal(recovery[0].attempts[0], per, "return to the width that last worked");
    assert.ok(recovery[0].attempts.some((width) => width > per), "the healthy provider serves wider ranges again");
    assert.ok(recovery.at(-1).level && recovery.length <= 2, "catch up by the fourth poll, including the outage");
    const requests = [warm, outage, ...recovery].reduce((sum, row) => sum + row.requests, 0);
    assert.ok(requests <= (kind === "token" ? 52 : 44), `${requests} requests (deployed reader 52/44)`);
  });

  test(`${kind} makes progress under persistent JSON-RPC, HTTP 429 and HTTP 503 range limits`, {}, async () => {
    const cases = [10, 150].flatMap((latency) => [null, 429, 503].map((status) => ({ latency, status })));
    await Promise.all(cases.map(async ({ latency, status }) => {
      const poll = recoveryReader(kind), trace = [];
      let head = 21000;
      do {
        trace.push(await poll(head, { latency, limit: 1000, status }));
        head += per;
      } while (!trace.at(-1).level && trace.length < 40);
      const label = `${kind} ${status || "JSON-RPC range refusal"} at ${latency} ms`;
      assert.ok(trace.every((p) => p.moved > 0), `${label} advances on every poll`);
      const maxPolls = latency === 10 ? 7 : kind === "token" ? 21 : 22;
      assert.ok(trace.at(-1).level && trace.length <= maxPolls, `${label} catches up within ${maxPolls} polls`);
      const probes = trace.filter((row) => row.attempts.some((width) => width > 1000)).length;
      assert.ok(probes >= (latency === 10 ? 1 : 2) && probes <= (status ? 3 : 2), `${label} probes the refused width on ${probes} polls`);
      assert.ok(trace.every((p) => p.requests <= (latency === 10 ? 28 : 19)), `${label} has bounded retries even during a four-range poll`);
      const total = trace.reduce((sum, row) => sum + row.requests, 0);
      assert.ok(total <= (kind === "token" ? 227 : 238), `${label} sent ${total} requests`);
    }));
  });

  test(`${kind} catches up as response time varies with width and between polls`, {}, async () => {
    const profiles = [() => (n) => 10 + n * 0.16, (i) => [165, 62, 185, 85, 110, 48][i % 6]];
    await Promise.all(profiles.map(async (latency) => {
      const poll = recoveryReader(kind), trace = [];
      let head = 21000;
      do {
        trace.push(await poll(head, { latency: latency(trace.length) }));
        head += per;
      } while (!trace.at(-1).level && trace.length < 40);
      assert.ok(trace.at(-1).level && trace.length <= (kind === "token" ? 21 : 22), `caught up in ${trace.length} polls`);
      assert.ok(trace.every((p, i) => p.moved || !i || trace[i - 1].moved), "no consecutive stalls");
    }));
  });

  test(`${kind} relearns a lower range limit, waits for ten advancing polls, then grows up to its configured span`, {}, async () => {
    const poll = recoveryReader(kind, { span: 1500, maxRanges: 1 });
    assert.equal((await poll(1999)).moved, 1000);
    const cut = await poll(3499, { limit: 750 });
    assert.deepEqual(cut.attempts, [1500, 1000, 500], "the previously successful width can also be refused");
    assert.equal(cut.moved, 500);
    for (let i = 0; i < 2; i++) assert.equal((await poll(3499)).moved, 500);
    for (let i = 0; i < 12; i++) assert.deepEqual((await poll(3499)).attempts, []);
    for (let i = 0; i < 8; i++) assert.deepEqual((await poll(15000)).attempts, [500], "idle polls cannot expire the hold");
    assert.deepEqual((await poll(15000)).attempts, [1000], "retry the last refused width");
    assert.deepEqual((await poll(15000)).attempts, [1500], "respect the current configured cap when doubling");
  });

  test(`${kind} narrows a head-limited first request and reports a refused single block`, {}, async () => {
    const poll = recoveryReader(kind);
    const missing = await poll(1000, { limit: 0 });
    assert.equal(missing.moved, 0);
    assert.ok(missing.error);
    assert.deepEqual(missing.attempts, [1], "one block cannot be split");
    const recovered = await poll(1007, { limit: 3 });
    assert.deepEqual(recovered.attempts, [8, 4, 2, 2, 2, 2], "split the attempted eight blocks, even with a 7,200-block configured span");
    assert.equal(recovered.moved, 8);
  });

  test(`${kind} recovers after the provider sends a temporary JSON-RPC response`, {}, async () => {
    await Promise.all(["request timed out", "too many requests"].map(async (rpcError) => {
      const poll = recoveryReader(kind);
      assert.equal((await poll(999 + per)).moved, per);
      const head = 2999 + per;
      const outage = await poll(head, { limit: 0, rpcError });
      assert.ok(outage.error);
      assert.equal(outage.moved, 0);
      const restored = await poll(head);
      assert.ok(restored.attempts.some((width) => width > per), "a temporary response allows growth once service resumes");
      assert.ok((await poll(head)).level, "catch up by the fourth poll");
    }));
  });
}
