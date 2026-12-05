// Round 7 (the third review's second pass, scratchpad review5c/p2/hBud.mjs s1 to s4, and the coordinator's rule): a
// replay always runs, whatever the day's row budget (its rows count in the day's total; past the budget the ledger stops
// once it has swapped, as it always did); while a wanted replay has not swapped the live generation only logs, never
// applying a transfer under facts or a bundle it was not built for; never "live" on facts not in force; never
// "replaying" with nothing to do. Each scenario checks at every tick what readers are told against what is so.
import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../relay/ledger.js";
import { chain, object, tr, A, DIST, ZERO } from "./relay-audit-kit.mjs";
import EXCHANGES from "../pipeline/config/exchange_addresses.json" with { type: "json" };

const R = Array.from({ length: 10 }, (_, i) => A(0x7001 + i)), X = A(0xe8c), PUBX = A(0xabc777);
function genesis() {
  const out = [tr(10, 0, ZERO, DIST, 100000)];
  let b = 30;
  for (let i = 0; i < 10; i++) out.push(tr(b++, 0, DIST, R[i], 100 + i * 10));
  for (let i = 0; i < 10; i++) out.push(tr(b++, 0, R[i], i % 2 ? X : PUBX, 20 + i));
  return out;
}
const LAUNCH = { token_block: 10, from_block: 25, supply: 200000, exchange: [] };
const cu0 = M.Ledger.prototype.catchUp;
function paced(t, n = 3) { M.Ledger.prototype.catchUp = function (deadline, max, chunks) { return cu0.call(this, deadline, n, 1); }; t.after(() => { M.Ledger.prototype.catchUp = cu0; }); }

/** What readers are told, against what is so: "live" only on the facts in force, complete and at the log's cursor;
 *  "replaying" only with a replay running or figures still to derive. */
function honest(o, where) {
  const r = o.r, L = r.ledger, st = r.hub.lg && r.hub.lg.status;
  if (!L || !st) return;
  const inForce = M.factsDigest(r.ledgerCfg(o.facts(), r.token.key, r.token.decimals));
  if (st === "live") assert.ok(L.s.facts === inForce && !r.replay && L.s.cursor === L.cursor, `${where}: "live" on facts not in force or not complete`);
  if (st === "replaying") assert.ok(r.replay || L.stale || L.s.cursor !== L.cursor, `${where}: "replaying" with nothing to do`);
  assert.ok(!(L.s.facts !== inForce && L.s.cursor === L.cursor && L.cursor > 60 && L.s.cursor > 60 && !r.replay && st === "live"), `${where}: a transfer applied under facts not in force`);
}
async function rig(t, launch = {}, t0 = Date.UTC(2027, 0, 15, 12, 0, 0)) {
  const w = chain(genesis(), { head: 60 });
  let o = object(w, { launch: { ...LAUNCH, ...launch }, env: { LIST_MS: "1" } });
  await o.start();
  const d = { w, now: t0, sent: [] };
  Object.defineProperty(d, "o", { get: () => o });
  d.tick = async (k = 1, where = "a tick") => {
    for (let i = 0; i < k; i++) {
      d.now += 5000; await o.step(d.now);
      if (d.now - o.r.lastSave >= o.r.cfg.SAVE_MS) await o.r.save(d.now);
      for (const x of o.sent) if (!d.sent.includes(x)) d.sent.push(x);
      honest(o, where);
    }
  };
  d.evict = async () => { o = o.again(); await o.start(); };
  for (let i = 0; i < 40 && !(o.r.ledger && o.r.ledger.s.cursor === w.head); i++) await d.tick();
  d.spent = () => o.r.rowsSpent(o.r.ledger, new Date(d.now).toISOString().slice(0, 10));
  d.exch = () => { const x = o.r.hub.lg.did.rows.find((r) => r.key === "exchange"); return x && x.tokens; };
  return d;
}

test("round 7, defect 1: a deploy with a new bundle while the day's budget is spent: the replay runs anyway; no transfer is filed under the new bundle on the old bundle's figures; raised, the figures are the new bundle's from the first block", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const truthOf = async (bundle) => {
    if (bundle) EXCHANGES.exchanges.__r7 = { addresses: [{ chain: "arbitrum", address: PUBX, source: "https://example.org/x" }] };
    try { const d = await rig(t); d.w.transfers.push(tr(61, 0, R[1], PUBX, 7), tr(62, 0, R[3], PUBX, 9)); d.w.head = 62; await d.tick(4); return d.exch(); }
    finally { delete EXCHANGES.exchanges.__r7; }
  };
  const oldBundle = await truthOf(false), newBundle = await truthOf(true);
  assert.notEqual(oldBundle, newBundle);
  const d = await rig(t);
  d.o.kv.ledger_rows_day = String(d.spent() + 5);                    // the day's budget nearly spent
  await d.tick(2);
  EXCHANGES.exchanges.__r7 = { addresses: [{ chain: "arbitrum", address: PUBX, source: "https://example.org/x" }] };
  try {
    await d.evict(); await d.tick(2, "after the deploy");
    d.w.transfers.push(tr(61, 0, R[1], PUBX, 7), tr(62, 0, R[3], PUBX, 9)); d.w.head = 62;
    await d.tick(10, "new transfers");
    assert.ok(!d.sent.some((x) => /needs about/.test(x)), "no refusal");
    assert.ok([oldBundle, newBundle].includes(d.exch()) || d.o.r.ledger.s.cursor <= 60, `never a mix (sent ${d.exch()})`);
    d.o.kv.ledger_rows_day = "400000000";
    await d.tick(20, "the budget raised");
    assert.equal(d.o.r.hub.lg.status, "live");
    assert.equal(d.exch(), newBundle);
  } finally { delete EXCHANGES.exchanges.__r7; }
});

test("round 7, defects 2 and 3: a replay costing more than the whole day's budget runs and swaps; then the budget stops the ledger as it always did, told with its key; no message promises a replay after midnight or a new value of `ledger`", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {}); paced(t);
  const d = await rig(t);
  d.o.kv.ledger_rows_day = String(d.spent() + 10);
  await d.tick(1);
  d.o.setFacts({ exchange: [X] });
  await d.tick(1, "the change");
  assert.ok(d.o.r.replay, "the replay began");
  for (let i = 0; i < 80 && d.o.r.replay; i++) await d.tick(1, "replaying");
  assert.equal(d.o.r.replay, null, "swapped");
  assert.equal(d.o.r.ledger.s.facts, M.factsDigest(d.o.r.ledgerCfg(d.o.facts(), d.o.r.token.key, 18)), "the figures are the new facts'");
  await d.tick(2, "after the swap");
  assert.equal(d.o.r.lgc.status, "stopped", "past the budget: stopped once it has swapped");
  assert.ok(d.sent.some((x) => /rows written today is spent/.test(x) && /`ledger_rows_day`/.test(x)), "told, with the key");
  assert.ok(!d.sent.some((x) => /needs about|begins after 00:00|lifts the budget for today\)/.test(x)), "no refusal message");
});

test("round 7, defect 4: a replay given up while the chain cannot be read: never \"replaying\" with nothing running; the figures caught up are the facts' own", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {}); paced(t);
  const d = await rig(t);
  d.o.setFacts({ exchange: [X] });
  await d.tick(2, "replaying");
  assert.ok(d.o.r.replay);
  d.w.down = new Set([0, 1, 2]);
  d.o.setFacts({ exchange: [] });
  const seen = {};
  for (let i = 0; i < 30; i++) { await d.tick(1, "given up, the chain down"); const s = d.o.r.hub.lg.status; seen[s] = (seen[s] || 0) + 1; }
  assert.ok(!seen.replaying || seen.replaying <= 2, JSON.stringify(seen));
  assert.equal(d.o.r.replay, null);
});

test("round 7: the facts changed while the budget stopped the ledger, and the stop lifted in the same tick: never one tick \"live\" on the old facts", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {}); paced(t);
  const d = await rig(t);
  d.o.kv.ledger_rows_day = "1";
  await d.tick(2);
  assert.equal(d.o.r.lgc.status, "stopped");
  d.o.setFacts({ exchange: [X] });
  d.o.kv.ledger_rows_day = "400000000";
  await d.tick(1, "the stop lifted with the change");
  for (let i = 0; i < 80 && !(d.o.r.hub.lg.status === "live"); i++) await d.tick(1, "replaying");
  assert.equal(d.o.r.hub.lg.status, "live");
  assert.equal(d.o.r.ledger.s.facts, M.factsDigest(d.o.r.ledgerCfg(d.o.facts(), d.o.r.token.key, 18)));
});
