// The third review's defects 2 to 6 (round 6; scratchpad review5c/) and the day's row budget for a replay (item 8). Each
// failed on 8fce7ad. Offline: the audit kit's chain and Node's SQLite.
import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../relay/ledger.js";
import { sqlStorage } from "./relay-sql.mjs";
import { chain, object, tr, A, DIST, ZERO } from "./relay-audit-kit.mjs";

const { Ledger, Replay } = M;
const ONE = 10n ** 18n, DEAD = "0x000000000000000000000000000000000000dead";
const settled = (head = 100) => (r) => r.ledger && r.ledger.cursor === head && r.ledger.s.cursor === head && !r.replay && r.hub.lg && r.hub.lg.status === "live";
async function until(o, cond, max = 80) { for (let i = 0; i < max && !cond(o.r); i++) await o.step(); assert.ok(cond(o.r), "settled"); }

test("review 3, defect 2: an address taken off `burn` was looked up when it received, so the replay gives it the chain's kind: as the facts without it from the first block", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const SINK = A(0x5b1), H = A(0x7001), R1 = A(0x7002), R2 = A(0x7003);
  const list = [tr(10, 0, ZERO, DIST, 1000), tr(10, 1, ZERO, H, 400), tr(30, 0, DIST, R1, 100), tr(31, 0, DIST, R2, 50), tr(40, 0, H, SINK, 300), tr(45, 0, R1, SINK, 20)];
  const world = () => chain(list, { lie: (i, method, params) => (method === "eth_getCode" && String(params[0]).toLowerCase() === SINK ? "0x6080604052" : undefined) });
  const run = async (launch, then) => {
    const o = object(world(), { launch: { token_block: 10, from_block: 25, supply: 2000, ...launch } }); await o.start();
    await until(o, settled());
    if (then) { o.setFacts(then); await o.step(); await until(o, settled()); for (let i = 0; i < 3; i++) await o.step(); }
    const r = o.r, hold = (r.hub.lgl.holders || []).find((h) => h.address === SINK);
    return { burn: r.hub.lg.burn && r.hub.lg.burn.tokens, holder: hold ? { balance: hold.balance, what: hold.what } : null, wallets_top: r.hub.lg.holders.wallets_top, r1: r.ledger.walletRow(R1).row[5] };
  };
  const late = await run({ burn: [SINK] }, { burn: [] }), early = await run({ burn: [] });
  assert.deepEqual(late, early);
  assert.equal(early.holder.what, "Contract");
});

test("review 3, defect 3: a message the watch delivers after the relay stopped waiting counts as gone: one line per cooldown, the hour's count counting it; a refused one is not", async (t) => {
  t.mock.method(console, "log", () => {});
  const o = object(chain([]), {});
  await o.r.ready;
  const delivered = [];
  o.r.env.WATCH = { send: (x) => new Promise((ok) => setTimeout(() => { delivered.push(x); ok(true); }, 700)) };
  const now = Date.now();
  for (let i = 0; i < 4; i++) {
    o.r.tickEnd = Date.now() - 1; o.r.sendStuck = false;                 // each tick out of time: the send waits its 500 ms
    await o.r.trouble("chain", true, now + i * 5000, 0, () => "the reader has not read cleanly", () => "back");
    o.r.tickEnd = undefined;
  }
  await new Promise((ok) => setTimeout(ok, 900));
  assert.equal(delivered.length, 1, "one line, not one a tick");
  assert.equal(o.r.alerts.open.chain.told, true);
  assert.equal(o.r.alerts.win.n, 1, "the hour's count counts it");
  // a watch that refuses: not gone, tried again
  o.r.env.WATCH = { send: () => Promise.reject(new Error("refused")) };
  assert.equal(await o.r.alert("other", "a line", now), false);
  assert.equal(o.r.alerts.sent.other, undefined, "no cooldown for a message that did not go");
});

test("review 3, defect 4: a first range with no transfer and the first transfer a UTC day later: the burn's days start where the live figures started, after any replay", () => {
  const H = A(0x7001), X = A(0xe8c);
  const D = Date.UTC(2026, 2, 30, 23, 50) / 1000;
  const cfg = (exchange) => ({ key: "t", decimals: 18, distributor: DIST, flows_from: 20, token_block: 10, holders: true, supply: 1000, published: [], exclude: [], exchange, pools: [], vesting: {}, burn: [] });
  const T = (b, i, f, to, n, ts) => ({ block: b, index: i, ts, from: f, to, amount: BigInt(n) * ONE, tx: "0x" + b.toString(16) });
  const ranges = [{ from: 10, to: 12, ts: D, transfers: [] },
    { from: 13, to: 30, ts: D + 3600, transfers: [T(15, 0, ZERO, DIST, 500, D + 1800), T(25, 0, DIST, H, 10, D + 3000), T(26, 0, H, DEAD, 1, D + 3100)] }];
  const days = (L) => JSON.stringify(L.wire().burn.days);
  const st = sqlStorage(); let L = new Ledger(st, cfg([]));
  for (const g of ranges) L.apply(g);
  const ref = new Ledger(sqlStorage(), cfg([X])); for (const g of ranges) ref.apply(g);
  assert.equal(L.setLists(cfg([X])).replay, true);
  const rp = new Replay(st, cfg([X])); rp.step(Infinity); rp.swap(L); L = new Ledger(st, cfg([X]));
  assert.equal(days(L), days(ref));
  assert.equal(JSON.parse(days(ref)).from, "2026-03-30");
});

test("review 3, defect 5: the live figures catching up after a replay was given up are dated as the block they stand at between ranges", () => {
  const X = A(0xe8c), R = [A(0x7001), A(0x7002), A(0x7003)];
  const T0 = Date.UTC(2026, 2, 31, 0, 0) / 1000, at = (b) => T0 + b * 3600;
  const T = (b, i, f, to, n) => ({ block: b, index: i, ts: at(b), from: f, to, amount: BigInt(n) * ONE, tx: "0x" + b.toString(16) });
  const cfg = (exchange) => ({ key: "t", decimals: 18, distributor: DIST, flows_from: 5, token_block: 1, holders: true, supply: 1000, published: [], exclude: [], exchange, pools: [], vesting: {}, burn: [] });
  const list = [T(1, 0, ZERO, DIST, 900), T(10, 0, DIST, R[0], 100), T(11, 0, DIST, R[1], 100), T(12, 0, R[0], X, 30), T(13, 0, R[0], DEAD, 5),
    T(40, 0, R[1], X, 20), T(41, 0, R[1], DEAD, 7), T(42, 0, DIST, R[2], 50), T(60, 0, R[2], X, 9), T(61, 0, R[2], DEAD, 2)];
  const range = (from, to) => ({ from, to, ts: at(to), transfers: list.filter((x) => x.block >= from && x.block <= to) });
  const fig = (L) => { const w = L.wire(); return { block: w.block, ts: w.ts, to_venues_24h: w.genesis.to_venues_24h, burn_last_24h: w.burn.last_24h, holders_change_24h: w.holders.change_24h }; };
  const st = sqlStorage(), L = new Ledger(st, cfg([X]));
  L.apply(range(1, 20));
  assert.equal(L.setLists(cfg([])).replay, true);
  new Replay(st, cfg([])).step(Infinity, 2, 1);
  L.apply({ ...range(21, 45), derive: false }); L.apply({ ...range(46, 70), derive: false });
  assert.equal(L.setLists(cfg([X])).replay, false);                   // taken back: the replay given up
  for (let n = 0; n < 10 && L.s.cursor !== L.cursor; n++) {
    L.catchUp(Infinity, 3, 1);
    const ref = new Ledger(sqlStorage(), cfg([X])); ref.apply(range(1, 20));
    ref.apply({ from: 21, to: L.s.cursor, ts: L.s.cursor === 70 ? at(70) : at(L.s.cursor), transfers: list.filter((x) => x.block > 20 && x.block <= L.s.cursor) });
    assert.deepEqual(fig(L), fig(ref), `between ranges, at block ${L.s.cursor}`);
  }
  assert.equal(L.s.cursor, 70);
});

test("review 3, defect 6: while the chain cannot be read the replay carries on (it reads no chain) and swaps", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const step0 = Replay.prototype.step;
  Replay.prototype.step = function (deadline) { return step0.call(this, deadline, 5, 1); };
  t.after(() => { Replay.prototype.step = step0; });
  const R = Array.from({ length: 12 }, (_, i) => A(0x7001 + i)), X = A(0xe8c);
  const list = [tr(10, 0, ZERO, DIST, 100000)];
  let b = 30;
  for (let i = 0; i < 12; i++) list.push(tr(b++, 0, DIST, R[i], 100 + i * 10));
  for (let i = 0; i < 12; i++) { list.push(tr(b, 0, R[i], X, 20 + i)); list.push(tr(b++, 1, R[i], R[(i + 1) % 12], 5)); }
  const w = chain(list), o = object(w, { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  await until(o, settled());
  o.setFacts({ exchange: [X] });
  await o.step();
  assert.ok(o.r.replay, "replaying");
  w.down = new Set([0, 1, 2]);
  const at0 = o.r.replay.L.s.cursor;
  await o.step(); await o.step();
  assert.ok(!o.r.replay || o.r.replay.L.s.cursor > at0, `the replay moved (${at0} -> ${o.r.replay && o.r.replay.L.s.cursor})`);
  for (let i = 0; i < 40 && o.r.replay; i++) await o.step();
  assert.equal(o.r.replay, null, "swapped with the chain down");
  assert.equal(o.r.ledger.s.cursor, 100);
});

test("the day's row budget and a replay (item 8): one that would not fit does not begin, the old facts' figures stay live, the operator is told the rows and the key; raised, it begins; begun, the budget never cuts it", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const step0 = Replay.prototype.step;
  Replay.prototype.step = function (deadline) { return step0.call(this, deadline, 5, 1); };
  t.after(() => { Replay.prototype.step = step0; });
  const R = Array.from({ length: 12 }, (_, i) => A(0x7001 + i)), X = A(0xe8c);
  const list = [tr(10, 0, ZERO, DIST, 100000)];
  let b = 30;
  for (let i = 0; i < 12; i++) list.push(tr(b++, 0, DIST, R[i], 100 + i * 10));
  for (let i = 0; i < 12; i++) { list.push(tr(b, 0, R[i], X, 20 + i)); list.push(tr(b++, 1, R[i], R[(i + 1) % 12], 5)); }
  const o = object(chain(list), { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  await until(o, settled());
  const day = new Date().toISOString().slice(0, 10), spent = o.r.rowsSpent(o.r.ledger, day), need = o.r.ledger.replayRows();
  assert.ok(need > 0);
  o.kv.ledger_rows_day = String(spent + Math.floor(need / 2));            // half of what it needs is left
  const before = JSON.stringify(o.r.hub.lg.genesis);
  o.setFacts({ exchange: [X] });
  await o.step(); await o.step();
  assert.equal(o.r.replay, null, "not begun");
  assert.equal(o.r.hub.lg.status, "live", "the old facts' figures, live");
  assert.equal(JSON.stringify(o.r.hub.lg.genesis), before);
  const told = o.sent.find((s) => /deriving the token's figures again from its log needs about/.test(s));
  assert.ok(told, "the operator told");
  assert.match(told, new RegExp(`needs about ${need.toLocaleString("en-US")} rows`));
  assert.match(told, /`ledger_rows_day` to at least/);
  assert.deepEqual(Object.keys(o.r.status(Date.now()).ledger.replay).sort(), ["budget", "left", "need", "waiting"]);
  await o.step();
  assert.equal(o.sent.filter((s) => /needs about/.test(s)).length, 1, "told once");
  // raised: it begins; then the budget is set under what was written: the replay is not cut, it swaps
  o.kv.ledger_rows_day = "400000000";
  await o.step();
  assert.ok(o.r.replay, "begun");
  o.kv.ledger_rows_day = "1";
  for (let i = 0; i < 60 && o.r.replay; i++) { await o.step(); assert.notEqual(o.r.hub.lg.status, "stopped", "never stopped half way"); }
  assert.equal(o.r.replay, null, "swapped");
  assert.equal(o.r.ledger.s.cursor, 100);
  await o.step();
  assert.equal(o.r.lgc.status, "stopped", "and then the budget stops the ledger");
});
