// Round 10 (the review's fifth pass, scratchpad review5c/p5/): what `lg.status` a reader is left holding, closed by
// reading the code, not by cases; and every line the relay sends the owner about the ledger, with the state that must
// hold when it is sent. Offline: the audit kit's chain and Node's SQLite.
//
// (a) Every path that sets or leaves `lg.status` (relay/worker.js), and the status a reader is left holding:
//   P1  refreshLg(): no `lg` was ever sent (nothing applied yet; a reset's new hub)          nothing (lg null)
//   P2  refreshLg(): no ledger and no SQL (a storage without SQLite)                          nothing: lg is never set
//   P3  refreshLg(): SQL, no ledger, no token followed (a wake with no decimals and the       "unopened", "no token is
//       chain unreadable; the token dropped from the facts)                                    followed yet"
//   P4  refreshLg(): SQL, no ledger, a token followed (SQLite refusing the ledger)            "unopened", the error
//   P5  lgStatus(): the operator's switch off (also with the chain unreadable, no ledger)     "off"
//   P6  lgStatus(): stopped (the day's budget, an error, a replaced block)                     "stopped", its reason
//   P7  lgStatus(): a replay running, the facts changed, a catch-up to do                     "replaying"
//   P8  lgStatus(): the reader past its failures' threshold (caught up or behind)             "behind", the reader's line
//   P9  lgStatus(): the log short of the reader's last good block                             "behind", its reason
//   P10 lgStatus(): the facts in force, complete, read to the reader's last good block        "live"
//   P11 fromLog(): no ledger, or switched off: returns; refreshLg() after it                  P3 to P5
//   P12 fromLog(): stopped, no replay: returns                                                 "stopped"
//   P13 fromLog(): stopped, a replay running: it steps and swaps                              "stopped"
//   P14 fromLog(): deriving from the log throws: returns, the error kept                      lgStatus() (P6 to P10)
//   P15 fromLog(): a swap with the chain unreadable                                           lgStatus() of the new one
//   P16 pollChain(): no time left this tick (a cut poll)                                       lgStatus()
//   P17 pollChain(): the poll failed                                                           lgStatus()
//   P18 feedLedger(): switched off                                                             "off"
//   P19 feedLedger(): stopped, its retry not due: a replay still steps                         "stopped"
//   P20 feedLedger(): the day's budget spent, no replay                                        "stopped"
//   P21 feedLedger(): a swap                                                                   "live" or "behind"
//   P22 feedLedger(): its end                                                                  lgStatus()
//   P23 ledgerFacts(): no ledger or token, or switched off: returns, refreshLg() first          P3 to P5
//   P24 the rehearsal asleep (its secret gone): every reader's socket closed 1001              nothing
//   P25 a request to an object woken before its first tick (the saved snapshot)               lgStatus() now ("unopened")
//   P26 the operator's reset: a new epoch, a new hub                                           nothing until sent again
//   P27 load(): a wake with the switch off, the keys not read yet (round 11: it applied and    "off"
//       read "live" until they were; the switch and the day's budget come from what was saved)
//   The reader, not the ledger, behind (round 12: "live" up to 26 hours behind the head; settledState() measures
//   against the reader's `safe`, the highest block it could read at its last poll):
//   P28 its first read from a `from_block` far back                                            "behind", the reader's line
//   P29 the operator's reset: the reader started again from the facts' block                   "behind" until at the head
//   P30 a long outage: the chain unreadable while the head moved on, then readable             "behind" until at the head
// 30 paths. (Every operator key in force after a wake: tests/relay-keys-wake.test.mjs.)
//
// (b) Every line to the owner about the ledger (and its chain reader), and what must hold when it is sent:
//   L1  ledger:open       "could not be opened for N minutes"     no ledger open
//   L2  ledger:open back  "is open again"                          a ledger open, "live" on the facts in force
//   L3  ledger:rebuild    "is being rebuilt from block"            emptied (no block applied), reason "rebuilding"
//   L4  ledger:published  "published addresses changed"            the figures' bundle is not the deployed one
//   L5  ledger:uncovered  "does not cover the launch facts"        a fact names a block before the log's first
//   L6  ledger:budget80   "used 80% of today's write budget"      80% of the budget spent, not all
//   L7  ledger:stop       "stopped at block"                        stopped
//   L8  ledger:back       "is applying again"                       "live" on the facts in force
//   L9  ledger:behind     "has been behind the chain"              behind the reader (the relay's own word too)
//   L10 ledger:behind back "has caught up with the chain"          "live" on the facts in force
//   L11 ledger:check      "fails its hourly check"                 the scan disagrees
//   L12 ledger:unverified "could not verify the distributor's"     three checks unverified in a row
//   L13 chain             "reader has not read cleanly"            the reader past its failures' threshold
//   L14 chain back        "chain reader is reading again"          the reader under it
// 14 lines.
import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../relay/ledger.js";
import { chain, object, tr, A, DIST, ZERO } from "./relay-audit-kit.mjs";
import EXCHANGES from "../pipeline/config/exchange_addresses.json" with { type: "json" };

const R = Array.from({ length: 10 }, (_, i) => A(0x7001 + i)), X = A(0xe8c);
function genesis() { const out = [tr(10, 0, ZERO, DIST, 100000)]; let b = 30; for (let i = 0; i < 10; i++) out.push(tr(b++, 0, DIST, R[i], 100 + i * 10)); for (let i = 0; i < 10; i++) out.push(tr(b++, 0, R[i], X, 9 + i)); return out; }
const ENV = { LIST_MS: "1", LEDGER_BEHIND_MS: "1", ALERT_CHAIN_FAILS: "2" };
const told = (o) => (o.r.hub.lg ? o.r.hub.lg.status : null);
const note = (o) => (o.r.hub.lg ? o.r.hub.lg.note : null);
const inForce = (o) => { const r = o.r; return !!r.ledger && r.ledger.s.facts === M.factsDigest(r.ledgerCfg(o.facts(), r.token.key, r.token.decimals)); };
const liveOnFacts = (o) => { const r = o.r, L = r.ledger; return !!L && inForce(o) && !r.replay && L.s.cursor === L.cursor && r.lgStatus(L).status === "live"; };

/** Every line about the ledger checked at the moment it is sent (b); `seen` collects which went out. */
function watchLines(d, seen) {
  const wrap = () => {
    const o = d.o, r = o.r, orig = r.alert.bind(r);
    r.alert = async (key, text, now, back = false) => {
      const L = r.ledger, t = r.token, why = (ok, line) => { if (!ok) d.badLines.push(`${line} sent when its state did not hold: ${text.slice(0, 70)}`); seen.add(line); };
      if (key === "ledger:open") why(back ? liveOnFacts(o) : !L, back ? "L2" : "L1");
      else if (key === "ledger:rebuild") why(!!L && L.cursor === null && /rebuilding/.test(r.lgc.reason || ""), "L3");
      else if (key === "ledger:published") why(!!L && !!L.pubChanged, "L4");
      else if (key.startsWith("ledger:uncovered")) why(!!L && L.covered({ flows_from: o.facts().from_block ?? null, token_block: o.facts().token_block ?? null }).gaps.length > 0, "L5");
      else if (key === "ledger:budget80") { const day = new Date(now).toISOString().slice(0, 10), sp = r.rowsSpent(L, day), cap = r.rowsBudget(); why(sp >= 0.8 * cap && sp < cap, "L6"); }
      else if (key === "ledger:stop") why(r.lgc.status === "stopped", "L7");
      else if (key === "ledger:back") why(liveOnFacts(o), "L8");
      else if (key === "ledger:behind") why(back ? liveOnFacts(o) : r.lgc.status === "behind" && r.settledState(L) === "behind", back ? "L10" : "L9");
      else if (key === "ledger:check") why(!!L && L.audit().bad.length > 0, "L11");
      else if (key === "ledger:unverified") why(r.lgc.unverified === 3, "L12");
      else if (key === "chain") why(back ? (t.fails || 0) < r.cfg.ALERT_CHAIN_FAILS : (t.fails || 0) >= r.cfg.ALERT_CHAIN_FAILS, back ? "L14" : "L13");
      return orig(key, text, now, back);
    };
  };
  wrap();
  return wrap;
}
async function rig(t, { cap = null, launch = {}, sql = null, st = undefined, seen = null, env = {} } = {}) {
  t.mock.method(console, "log", () => {});
  const w = chain(genesis(), { head: 70 });
  const o = object(w, { launch: { token_block: 10, from_block: 25, supply: 200000, exchange: [], at: new Date(Date.now() + 3600e3).toISOString(), ...launch },
    env: { ...ENV, ...(cap ? { LEDGER_CAP: String(cap) } : {}), ...env }, ...(sql ? { sql, st } : {}) });
  const d = { o, w, now: Date.now(), badLines: [] };
  d.rewatch = seen ? watchLines(d, seen) : () => {};
  await o.start();
  d.tick = async (k = 1) => { for (let i = 0; i < k; i++) { d.now += 5000; await d.o.step(d.now); await d.o.r.checkAlerts(d.now); } };
  d.evict = async (opts = {}) => { d.o = d.o.again(opts); d.rewatch(); await d.o.start(); };
  return d;
}
const atHead = async (d) => { for (let i = 0; i < 80 && !(d.o.r.ledger && d.o.r.ledger.s.cursor === d.w.head && told(d.o) === "live"); i++) await d.tick(); assert.equal(told(d.o), "live"); };
const paced = (t, n = 2) => { const cu0 = M.Ledger.prototype.catchUp; M.Ledger.prototype.catchUp = function (dl, max, ch) { return cu0.call(this, dl, n, 1); }; t.after(() => { M.Ledger.prototype.catchUp = cu0; }); };

test("round 10, defect 1: a wake with no decimals in the facts and the chain unreadable (no token followed, no ledger): readers are told \"unopened\", not the saved \"live\"", { timeout: 120000 }, async (t) => {
  const d = await rig(t, { launch: { decimals: 18 } });
  await atHead(d);
  await d.o.r.save(d.now);
  d.w.down = new Set([0, 1, 2]);
  await d.evict({ launch: { token_block: 10, from_block: 25, supply: 200000, exchange: [], decimals: null } });
  for (let i = 0; i < 4; i++) await d.tick();
  assert.equal(d.o.r.token, null, "no token followed");
  assert.equal(told(d.o), "unopened");
  assert.match(note(d.o) || "", /no token is followed/);
});

test("round 10, defect 2: behind the reader, the owner told; a fact changes: no \"caught up\" while replaying; it is said once \"live\"", { timeout: 120000 }, async (t) => {
  const seen = new Set();
  const d = await rig(t, { cap: 1, seen, env: { ALERT_COOLDOWN_MS: "1" } });
  await atHead(d);
  const n0 = d.o.sent.length, since = () => d.o.sent.slice(n0);
  for (let b = 71; b <= 130; b++) d.w.transfers.push(tr(b, 0, R[b % 10], R[(b + 1) % 10], 1)); d.w.head = 130;
  await d.tick(4);
  assert.ok(since().some((x) => /has been behind the chain/.test(x)), "told it is behind");
  paced(t, 4);
  d.o.setFacts({ exchange: [X] });
  await d.tick(6);
  assert.ok(d.o.r.replay || d.o.r.ledger.stale, "replaying");
  assert.ok(!since().some((x) => /caught up/.test(x)), "no \"caught up\" while replaying");
  d.o.r.cfg.LEDGER_CAP = 3000;
  for (let i = 0; i < 120 && !liveOnFacts(d.o); i++) await d.tick();
  await d.tick(2);
  assert.ok(since().some((x) => /caught up/.test(x)), "said once live");
  assert.deepEqual(d.badLines, []);
});

test("round 10 (a): every path that sets or leaves lg.status, the status a reader is left holding (30 paths)", { timeout: 300000 }, async (t) => {
  const got = {};
  const want = (id, cond, what) => { got[id] = got[id] || []; got[id].push(cond ? null : what); };
  // P1, P26: nothing sent yet; a reset
  { const d = await rig(t, { launch: { token_block: 10, from_block: 25 } }); want("P1", told(d.o) === null || d.o.r.ledger.cursor !== null, `nothing applied, told ${told(d.o)}`);
    await atHead(d); d.o.kv.reset = "r10 reset"; await d.o.r.readOperator(d.now); want("P26", d.o.r.hub.lg === null || d.o.r.hub.lg === undefined, `a reset leaves ${told(d.o)}`); }
  // P2: no SQL
  { const d = await rig(t); d.o.r.ctx.storage.sql = undefined; d.o.r.ledger = null; d.o.r.hub.set("lg", null); d.o.r.token = null; await d.o.r.arrange(d.o.facts(), d.now); for (let i = 0; i < 3; i++) await d.tick();
    want("P2", !d.o.r.ledger && !d.o.r.hub.lg, `without SQL told ${told(d.o)}`); }
  // P3: no token followed: the review's wake (defect 1 above), and the token dropped from the facts
  { const d = await rig(t); await atHead(d); d.o.setFacts({ token: null }); await d.tick(2);
    want("P3", d.o.r.token === null && told(d.o) === "unopened" && /no token/.test(note(d.o) || ""), `the token dropped: told ${told(d.o)} (${note(d.o)})`);
    want("P23", told(d.o) === "unopened", `ledgerFacts with no token: told ${told(d.o)}`); }
  // P4: SQLite refusing the ledger after a wake
  { const d = await rig(t); await atHead(d); await d.o.r.save(d.now);
    await d.evict({ sql: { exec() { throw new Error("SQLITE_IOERR: disk I/O error"); }, get databaseSize() { return 0; } } }); await d.tick(2);
    want("P4", told(d.o) === "unopened" && /SQLITE_IOERR/.test(note(d.o) || ""), `SQLite refusing: told ${told(d.o)}`); }
  // P5, P11, P18, P23: switched off, with the chain readable and not
  { const d = await rig(t); await atHead(d); d.o.kv.ledger = "off"; await d.tick(); want("P18", told(d.o) === "off", `off: ${told(d.o)}`);
    d.w.down = new Set([0, 1, 2]); await d.tick(2); want("P5", told(d.o) === "off", `off, the chain down: ${told(d.o)}`); want("P11", told(d.o) === "off", "fromLog switched off"); }
  // P6, P12, P20: stopped for the budget, then the chain down
  { const d = await rig(t); await atHead(d); d.o.kv.ledger_rows_day = "1"; await d.tick(2); want("P20", told(d.o) === "stopped", `budget: ${told(d.o)}`);
    want("P6", told(d.o) === "stopped" && note(d.o) === d.o.r.lgc.reason, `stopped, note ${note(d.o)}`);
    d.w.down = new Set([0, 1, 2]); await d.tick(2); want("P12", told(d.o) === "stopped", `stopped, the chain down: ${told(d.o)}`);
    // P13, P19: a replay while stopped (the chain down, then up): it swaps, still stopped
    paced(t, 3); d.o.setFacts({ exchange: [X] }); await d.tick(1); const was = d.o.r.replay && d.o.r.replay.L.s.cursor; await d.tick(2);
    want("P13", told(d.o) === "stopped" && (!d.o.r.replay || d.o.r.replay.L.s.cursor > was), `stopped, replaying with the chain down: ${told(d.o)}`);
    d.w.down = new Set(); for (let i = 0; i < 60 && d.o.r.replay; i++) await d.tick();
    want("P19", told(d.o) === "stopped" && !d.o.r.replay && inForce(d.o), `stopped, swapped: ${told(d.o)}`); }
  // P7, P10, P21, P22: replaying, then the swap, then live
  { const d = await rig(t); await atHead(d); want("P10", told(d.o) === "live" && note(d.o) === null, `live: ${told(d.o)}`);
    paced(t, 3); d.o.setFacts({ exchange: [X] }); await d.tick(); want("P7", told(d.o) === "replaying" && /deriving/.test(note(d.o) || ""), `replaying: ${told(d.o)}`);
    for (let i = 0; i < 60 && d.o.r.replay; i++) await d.tick();
    want("P21", ["live", "behind"].includes(told(d.o)) && inForce(d.o), `the swap: ${told(d.o)}`); await d.tick(); want("P22", told(d.o) === d.o.r.lgStatus().status, "the end of feedLedger"); }
  // P21 again: a swap while behind the reader: told and filed "behind" (round 11: a swap filed "live" whatever the reader)
  { const d = await rig(t, { cap: 1 }); await atHead(d); paced(t, 2); d.o.setFacts({ exchange: [X] }); await d.tick();
    for (let b = 71; b <= 160; b++) d.w.transfers.push(tr(b, 0, R[b % 10], R[(b + 1) % 10], 1)); d.w.head = 160;
    for (let i = 0; i < 80 && d.o.r.replay; i++) await d.tick();
    want("P21", !d.o.r.replay && d.o.r.settledState() === "behind" && told(d.o) === "behind" && d.o.r.lgc.status === "behind", `a swap while behind: told ${told(d.o)}, filed ${d.o.r.lgc.status}, settled ${d.o.r.settledState()}`); }
  // P8, P17, P16: the reader failing; a cut poll
  { const d = await rig(t); await atHead(d); d.w.down = new Set([0, 1, 2]); await d.tick(); want("P17", told(d.o) === d.o.r.lgStatus().status, `a failed poll: ${told(d.o)}`);
    await d.tick(2); want("P8", told(d.o) === "behind" && /has not read cleanly/.test(note(d.o) || ""), `the reader failing: ${told(d.o)} ${note(d.o)}`);
    // (round 11: each path on its own, so a missing refresh there fails: the state changed since the facts were read
    // this tick, then the poll cut or failed)
    d.w.down = new Set(); await d.tick(); d.o.r.lgSwitch = "off"; d.o.r.tickEnd = Date.now() + 50; await d.o.r.pollChain(); d.o.r.tickEnd = undefined;
    want("P16", told(d.o) === "off", `a cut poll after the switch went off: ${told(d.o)}`); }
  { const d = await rig(t); await atHead(d); d.o.r.ledger = null; d.o.r.ledgerErr = "SQLITE_BUSY: locked"; d.w.down = new Set([0, 1, 2]); await d.o.r.pollChain();
    want("P17", told(d.o) === "unopened", `a failed poll with no ledger open: ${told(d.o)}`); }
  { const d = await rig(t, { cap: 1 }); await atHead(d); for (let b = 71; b <= 100; b++) d.w.transfers.push(tr(b, 0, R[b % 10], R[(b + 1) % 10], 1)); d.w.head = 100; await d.tick(3);
    d.w.down = new Set([0, 1, 2]); await d.tick();
    want("P17", told(d.o) === "behind" && d.o.r.lgc.status === "behind", `a failed poll while behind: told ${told(d.o)}, filed ${d.o.r.lgc.status}`); }
  // P9: behind the reader
  { const d = await rig(t, { cap: 1 }); await atHead(d); for (let b = 71; b <= 100; b++) d.w.transfers.push(tr(b, 0, R[b % 10], R[(b + 1) % 10], 1)); d.w.head = 100; await d.tick(3);
    want("P9", told(d.o) === "behind" && /catching up/.test(note(d.o) || ""), `behind: ${told(d.o)} ${note(d.o)}`); }
  // P14, P15: deriving from the log throws once with the chain down; then the swap with the chain down
  { const d = await rig(t); await atHead(d); paced(t, 3); d.o.setFacts({ exchange: [X] }); await d.tick();
    const step0 = M.Replay.prototype.step; let once = true;
    M.Replay.prototype.step = function (...a) { if (once) { once = false; throw new Error("SQLITE_BUSY: busy"); } return step0.apply(this, a); };
    try { d.w.down = new Set([0, 1, 2]); await d.tick(); want("P14", told(d.o) === d.o.r.lgStatus().status && told(d.o) === "replaying", `a throw in fromLog: ${told(d.o)}`); }
    finally { M.Replay.prototype.step = step0; }
    for (let i = 0; i < 60 && d.o.r.replay; i++) await d.tick();
    want("P15", !d.o.r.replay && told(d.o) === d.o.r.lgStatus().status && told(d.o) !== "replaying", `the swap, the chain down: ${told(d.o)}`); }
  // P24: the rehearsal asleep
  { const d = await rig(t); await atHead(d); const sock = { closed: null, send() {}, close(c, w) { this.closed = [c, w]; } };
    d.o.r.ctx.getWebSockets = () => (sock.closed ? [] : [sock]); d.o.r.role = "rehearsal"; d.o.r.next = {};
    await d.o.r.tick(d.now + 5000); want("P24", d.o.r.dormant && sock.closed && sock.closed[0] === 1001, `asleep: ${JSON.stringify(sock.closed)}`); }
  // P25: a request to an object woken before its first tick
  { const d = await rig(t); await atHead(d); await d.o.r.save(d.now); d.o = d.o.again(); await d.o.r.ready;
    const res = await d.o.r.fetch(new Request("https://relay.example/state")), lg = JSON.parse(await res.text()).lg;
    want("P25", lg && lg.status === d.o.r.lgStatus().status && lg.status !== "live", `woken, before a tick: ${lg && lg.status}`); }
  // P27: a wake with the switch off, the keys unreadable
  { const d = await rig(t); await atHead(d); d.o.kv.ledger = "off"; await d.tick(); d.o = d.o.again(); await d.o.r.ready; d.o.r.env.OPS = { get: async () => { throw new Error("KV unavailable"); } }; await d.o.start(); await d.tick();
    want("P27", told(d.o) === "off", `a wake with the switch off: ${told(d.o)}`); }
  // P28, P29, P30: the reader behind the head (a quiet token, the head 400,000 blocks on)
  { const list = [tr(10, 0, ZERO, DIST, 100000)]; for (let i = 0; i < 6; i++) list.push(tr(30 + i, 0, DIST, R[i], 100 + i)); for (let b = 20000; b <= 400000; b += 20000) list.push(tr(b, 0, R[(b / 20000) % 5], R[(b / 20000) % 5 + 1], 1));
    const w = chain(list, { head: 400000 }); t.mock.method(console, "log", () => {});
    const o = object(w, { launch: { token_block: 10, from_block: 25, supply: 200000 }, env: ENV }); await o.start();
    const d = { o, w, now: Date.now() }; d.tick = async () => { d.now += 5000; await d.o.step(d.now); };
    const behindTicks = () => { const r = d.o.r, lg = r.hub.lg, safe = r.token && r.token.reader.safe; return lg && Number.isFinite(safe) && lg.block < safe - 4; };
    let bad = 0, seen = 0;
    for (let i = 0; i < 40 && !(d.o.r.hub.lg && d.o.r.hub.lg.block >= 400000); i++) { await d.tick(); if (behindTicks()) { seen++; if (told(d.o) !== "behind" || !/reading up to the chain's head/.test(note(d.o) || "")) bad++; } }
    want("P28", seen > 0 && bad === 0, `first read from far back: ${bad} of ${seen} behind ticks not told "behind" with the reader's line`);
    // P30: an outage while the head moves 300,000 blocks on
    w.down = new Set([0, 1, 2]); for (let b = 420000; b <= 700000; b += 20000) list.push(tr(b, 0, R[1], R[2], 1)); w.head = 700000; await d.tick(); await d.tick(); w.down = new Set();
    bad = 0; seen = 0;
    for (let i = 0; i < 40 && !(d.o.r.hub.lg.block >= 700000); i++) { await d.tick(); if (behindTicks()) { seen++; if (told(d.o) !== "behind") bad++; } }
    want("P30", seen > 0 && bad === 0, `after an outage: ${bad} of ${seen} behind ticks not "behind"`);
    // P29: the operator's reset
    d.o.kv.reset = "r12"; bad = 0; seen = 0;
    for (let i = 0; i < 60 && (i === 0 || !(d.o.r.hub.lg && d.o.r.hub.lg.block >= 700000)); i++) { await d.tick(); if (behindTicks()) { seen++; if (told(d.o) !== "behind") bad++; } }
    want("P29", seen > 0 && bad === 0, `after a reset: ${bad} of ${seen} behind ticks not "behind"`); }
  const ids = Array.from({ length: 30 }, (_, i) => `P${i + 1}`);
  assert.deepEqual(ids.filter((id) => !got[id]), [], "every path asserted");
  assert.deepEqual(Object.entries(got).flatMap(([id, xs]) => xs.filter(Boolean).map((x) => `${id}: ${x}`)), []);
});

test("round 10 (b): every line to the owner about the ledger, checked at the moment it is sent against the state that must hold (14 lines)", { timeout: 300000 }, async (t) => {
  const seen = new Set(), bad = [];
  const run = async (opts, body) => { const d = await rig(t, { ...opts, seen }); await body(d); bad.push(...d.badLines); };
  // L1, L2: a ledger that does not open, then opens
  // (round 11: the ledger opens behind the reader, a backlog taken a transfer a tick, so "open again" must wait for "live")
  await run({ cap: 1 }, async (d) => { await atHead(d); await d.o.r.save(d.now); let fail = true; const st = d.o.st;
    await d.evict({ sql: { exec: (...a) => { if (fail) throw new Error("SQLITE_BUSY: locked"); return st.sql.exec(...a); }, get databaseSize() { return 0; } } });
    for (let b = 71; b <= 90; b++) d.w.transfers.push(tr(b, 0, R[b % 10], R[(b + 1) % 10], 1)); d.w.head = 90;
    await d.tick(3); fail = false; for (let i = 0; i < 60 && !liveOnFacts(d.o); i++) await d.tick(); await d.tick(2); });
  // L3: a rebuild
  await run({}, async (d) => { await atHead(d); d.o.kv.ledger = "rebuild 1"; await d.tick(4); });
  // L4: a deploy with a new bundle
  await run({}, async (d) => { await atHead(d); EXCHANGES.exchanges.__r10 = { addresses: [{ chain: "arbitrum", address: A(0xabc777), source: "https://example.org/x" }] };
    try { await d.evict(); await d.tick(3); } finally { delete EXCHANGES.exchanges.__r10; } });
  // L5: from_block before the log's first block
  await run({ launch: { token_block: null, from_block: 25 } }, async (d) => { await atHead(d); d.o.setFacts({ from_block: 11 }); await d.tick(3); });
  // L6, L7, L8: 80% of the budget, the stop, and back once live
  await run({}, async (d) => { await atHead(d); const day = new Date(d.now).toISOString().slice(0, 10), sp = d.o.r.rowsSpent(d.o.r.ledger, day);
    // (round 11: first at 60% of the budget, where no notice is due, then at 85%)
    d.o.kv.ledger_rows_day = String(Math.ceil(sp / 0.6)); d.w.transfers.push(tr(71, 0, R[0], R[1], 1)); d.w.head = 71; await d.tick(2);
    const sp2 = d.o.r.rowsSpent(d.o.r.ledger, day); d.o.kv.ledger_rows_day = String(Math.ceil(sp2 / 0.85)); d.w.transfers.push(tr(72, 0, R[0], R[1], 1)); d.w.head = 72; await d.tick(2);
    d.o.kv.ledger_rows_day = "1"; await d.tick(2); d.o.kv.ledger_rows_day = "400000000"; for (let i = 0; i < 6; i++) await d.tick(); });
  // L9, L10: behind, a replay while behind (no "caught up" then), caught up once live
  await run({ cap: 1 }, async (d) => { await atHead(d); for (let b = 71; b <= 110; b++) d.w.transfers.push(tr(b, 0, R[b % 10], R[(b + 1) % 10], 1)); d.w.head = 110;
    await d.tick(4); d.o.setFacts({ exchange: [X] }); await d.tick(4); d.o.r.cfg.LEDGER_CAP = 3000; for (let i = 0; i < 80 && !liveOnFacts(d.o); i++) await d.tick(); await d.tick(2); });
  // L11, L12: the hourly check fails; three checks unverified (the stand-in chain cannot answer the balance)
  await run({}, async (d) => { await atHead(d); await d.o.r.auditLedger(d.now); await d.o.r.auditLedger(d.now + 3600e3); await d.o.r.auditLedger(d.now + 7200e3);
    const P = d.o.r.ledger.P, row = d.o.st.db.prepare(`SELECT a, bal FROM ${P}addr WHERE bal > '0' ORDER BY bal DESC LIMIT 1`).get();
    d.o.st.db.prepare(`UPDATE ${P}addr SET bal = ? WHERE a = ?`).run("0".repeat(30) + "1" + "0".repeat(9), row.a); await d.o.r.auditLedger(d.now + 10800e3); });
  // L13, L14: the reader failing past its threshold, and back
  await run({}, async (d) => { await atHead(d); d.w.down = new Set([0, 1, 2]); await d.tick(4); d.w.down = new Set(); await d.tick(3); });
  const lines = Array.from({ length: 14 }, (_, i) => `L${i + 1}`);
  assert.deepEqual(lines.filter((x) => !seen.has(x)), [], "every line sent at least once");
  assert.deepEqual(bad, []);
});
