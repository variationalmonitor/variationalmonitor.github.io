// Round 11 (the review's sixth pass, scratchpad review5c/p6/): every operator key the object acts on is in force from
// the first tick after an eviction, from what was saved, not from the next read of the keys; and a wake that follows no
// token still tells the owner the ledger is not open. Offline: the audit kit's chain and Node's SQLite.
//
// The keys the object acts on (relay/worker.js readOperator()), what each puts in force, and what must hold on the first
// tick after an eviction while the keys cannot be read:
//   K1 `ledger` "off"            the switch off: nothing applied, `lg.status` "off"
//   K2 `ledger` a new value      a stop lifted (retry at once) and the day's budget lifted for the day (`rows_lift`)
//   K3 `ledger` "rebuild ..."    the rebuild's intent: it starts on the first tick
//   K4 `ledger_rows_day`         the day's budget: a ledger past it is stopped
//   K5 `reset`                   a reset once per value: not done again
//   K6 `launch`                  the operator's facts: the ledger's lists as given
//   K7 the rehearsal's secret    asleep while it is gone: no tick's work, readers' sockets closed
// 7 keys and values.
import test from "node:test";
import assert from "node:assert/strict";
import { chain, object, tr, A, DIST, ZERO } from "./relay-audit-kit.mjs";

const R = Array.from({ length: 10 }, (_, i) => A(0x7001 + i)), X = A(0xe8c);
function genesis() { const out = [tr(10, 0, ZERO, DIST, 100000)]; let b = 30; for (let i = 0; i < 10; i++) out.push(tr(b++, 0, DIST, R[i], 100 + i * 10)); for (let i = 0; i < 10; i++) out.push(tr(b++, 0, R[i], X, 9 + i)); return out; }
async function rig(t, launch = {}, env = {}) {
  t.mock.method(console, "log", () => {});
  const w = chain(genesis(), { head: 70 });
  const o = object(w, { launch: { token_block: 10, from_block: 25, supply: 200000, exchange: [], ...launch }, env: { LIST_MS: "1", ...env } });
  await o.start();
  const d = { o, w, now: Date.now() };
  d.tick = async (k = 1) => { for (let i = 0; i < k; i++) { d.now += 5000; await d.o.step(d.now); await d.o.r.checkAlerts(d.now); } };
  /** An eviction with nothing saved since the keys were read (no explicit save), then the keys unreadable. */
  d.wake = async (opts = {}) => { d.o = d.o.again(opts); await d.o.r.ready; d.o.r.env.OPS = { get: async () => { throw new Error("KV unavailable"); } }; await d.o.start(); };
  d.blocks = (n) => { for (let i = 0; i < n; i++) { d.w.head++; d.w.transfers.push(tr(d.w.head, 0, R[i % 9], R[i % 9 + 1], 1)); } };
  return d;
}
const atHead = async (d) => { for (let i = 0; i < 80 && !(d.o.r.ledger && d.o.r.ledger.s.cursor === d.w.head && d.o.r.hub.lg && d.o.r.hub.lg.status === "live"); i++) await d.tick(); assert.equal(d.o.r.hub.lg.status, "live"); };

test("round 11, defect 1: the switch off, an eviction, the keys not yet read: nothing applied and \"off\" from the first tick", { timeout: 120000 }, async (t) => {
  const d = await rig(t);
  await atHead(d);
  d.o.kv.ledger = "off"; await d.tick();
  assert.equal(d.o.r.hub.lg.status, "off");
  const at = d.o.r.ledger.cursor;
  await d.wake();
  d.blocks(5);
  for (let i = 0; i < 4; i++) { await d.tick(); assert.equal(d.o.r.hub.lg.status, "off", `tick ${i + 1}`); assert.equal(d.o.r.ledger.cursor, at, `nothing applied (tick ${i + 1})`); }
});

test("round 11, defect 2: a wake that follows no token (no decimals, the chain unreadable): the owner is told the ledger is not open", { timeout: 120000 }, async (t) => {
  const d = await rig(t, { decimals: 18, at: new Date(Date.now() + 3600e3).toISOString() }, { LEDGER_BEHIND_MS: "1" });
  await atHead(d);
  await d.o.r.save(d.now);
  d.w.down = new Set([0, 1, 2]);
  d.o = d.o.again({ launch: { token_block: 10, from_block: 25, supply: 200000, exchange: [], decimals: null, at: new Date(Date.now() + 3600e3).toISOString() } }); await d.o.start();
  await d.tick(4);
  assert.equal(d.o.r.token, null, "no token followed");
  assert.ok(d.o.sent.some((x) => /could not be opened/.test(x)), "told");
});

test("round 11, the class: every operator key the object acts on is in force from the first tick after an eviction, from what was saved (7 keys and values)", { timeout: 300000 }, async (t) => {
  const bad = [], seen = new Set();
  const check = (id, ok, what) => { seen.add(id); if (!ok) bad.push(`${id}: ${what}`); };
  // K1 the switch off
  { const d = await rig(t); await atHead(d); d.o.kv.ledger = "off"; await d.tick(); const at = d.o.r.ledger.cursor;
    await d.wake(); d.blocks(3); await d.tick(); check("K1", d.o.r.hub.lg.status === "off" && d.o.r.ledger.cursor === at, `told ${d.o.r.hub.lg.status}, cursor ${d.o.r.ledger.cursor} (was ${at})`); }
  // K2 a new value of `ledger` lifting a budget stop for the day
  { const d = await rig(t); await atHead(d); d.o.kv.ledger_rows_day = "1"; await d.tick(2); d.o.kv.ledger = "on 1"; await d.tick();
    await d.wake(); d.blocks(2); await d.tick(2); check("K2", d.o.r.lgc.status !== "stopped" && d.o.r.ledger.cursor === d.w.head, `status ${d.o.r.lgc.status}, cursor ${d.o.r.ledger.cursor} of ${d.w.head}`); }
  // K3 a rebuild's intent read, evicted before it started
  { const d = await rig(t); await atHead(d); d.o.kv.ledger = "rebuild 1"; await d.o.r.readOperator(d.now);
    await d.wake(); await d.tick(); check("K3", d.o.r.lgc.rebuild === null && /rebuild/.test(d.o.r.lgc.reason || "") || d.o.sent.some((x) => /being rebuilt/.test(x)), `rebuild ${d.o.r.lgc.rebuild}, reason ${d.o.r.lgc.reason}`); }
  // K4 the day's budget
  { const d = await rig(t); await atHead(d); d.o.kv.ledger_rows_day = "1"; await d.o.r.readOperator(d.now);
    await d.wake(); d.blocks(2); await d.tick(); check("K4", d.o.r.lgc.status === "stopped", `status ${d.o.r.lgc.status} with a budget of 1 row`); }
  // K5 a reset done once
  { const d = await rig(t); await atHead(d); d.o.kv.reset = "r11"; await d.tick(); await atHead(d); const epoch = d.o.r.hub.epoch;
    await d.wake(); d.o.r.env.OPS = { get: async (k) => d.o.kv[k] ?? null }; await d.tick(); check("K5", d.o.r.hub.epoch === epoch && d.o.r.resetDone === "r11", `epoch ${d.o.r.hub.epoch} (was ${epoch})`); }
  // K6 the operator's facts
  { const d = await rig(t); await atHead(d); d.o.kv.launch = JSON.stringify({ ...JSON.parse(d.o.kv.launch), exchange: [X] }); await d.o.r.readOperator(d.now);
    await d.wake(); await d.tick(); check("K6", (d.o.r.operator && JSON.stringify(d.o.r.operator.exchange)) === JSON.stringify([X]), `operator facts ${JSON.stringify(d.o.r.operator && d.o.r.operator.exchange)}`); }
  // K7 the rehearsal's secret gone: asleep
  { const d = await rig(t); await atHead(d); d.o.r.role = "rehearsal"; d.o.kv.rehearsal = null; await d.o.r.readOperator(d.now);
    const asleep = d.o.r.dormant; d.o = d.o.again(); await d.o.r.ready; d.o.r.env.OPS = { get: async () => { throw new Error("KV unavailable"); } };
    check("K7", asleep && d.o.r.dormant === true, `asleep before ${asleep}, after the wake ${d.o.r.dormant}`); }
  assert.deepEqual(["K1", "K2", "K3", "K4", "K5", "K6", "K7"].filter((k) => !seen.has(k)), []);
  assert.deepEqual(bad, []);
});
