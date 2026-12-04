// The outside audit of 5 Dec 2026 (.cache/next/codex-audit.md), the relay's findings: each scenario as the audit states
// it, through the relay object where the fault is the object's, failing on main (7505444) and passing after its fix.
// The stand-in chain and object are tests/relay-audit-kit.mjs; nothing here calls a network.
import test from "node:test";
import assert from "node:assert/strict";
import { chain, object, tr, A, ZERO, DIST, DEAD, ONE } from "./relay-audit-kit.mjs";

const quiet = (t) => t.mock.method(console, "log", () => {});
const R = (n) => A(0x7000 + n);
async function until(o, done, max = 30) { for (let i = 0; i < max && !done(); i++) await o.step(); }

// ---------- B01: what the ledger covered is saved state ----------
test("B01: a token_block given after the ledger read from a later block leaves holders null and tells the operator; a rebuild covers it (3 holders, not 1)", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, R(1), 100), tr(10, 1, ZERO, R(2), 100), tr(22, 0, ZERO, R(3), 100)]);
  const o = object(w, { launch: { from_block: 20 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  assert.equal(o.r.ledger.cursor, 100);
  assert.equal(o.r.hub.lg.holders, null, "no token_block: holders unknown");
  o.setFacts({ token_block: 10 });
  await o.step();
  assert.equal(o.r.hub.lg.holders, null, "the ledger read from block 20: the two mints at block 10 are not in its balances");
  assert.equal(o.r.hub.lg.burn, null, "nor is a burn total since the token's first block");
  const u = o.r.status(Date.now()).ledger.uncovered;
  assert.deepEqual(u.map((g) => [g.fact, g.value, g.first]), [["token_block", 10, 20]]);
  assert.equal(o.sent.filter((s) => /does not cover the launch facts/.test(s)).length, 1);
  assert.match(o.sent.at(-1), /first block is given as 10, but the ledger read from block 20/);
  await o.step();
  assert.equal(o.sent.filter((s) => /does not cover/.test(s)).length, 1, "told once");
  o.kv.ledger = "rebuild 2026-12-05T10:00Z";
  await o.step();
  await until(o, () => o.r.ledger.cursor === w.head && o.r.lgc.status === "live");
  assert.equal(o.r.ledger.s.first, 10);
  assert.equal(o.r.hub.lg.holders.count, 3);
  assert.equal(o.r.status(Date.now()).ledger.uncovered, null);
});

test("B01: a from_block given before the ledger applied anything counts the claims from it (not null for good)", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, DIST, 100), tr(30, 0, DIST, R(1), 25)]);
  const o = object(w, { launch: { token_block: 10 } });
  await o.start();
  o.setFacts({ from_block: 25 });
  await until(o, () => o.r.ledger.cursor === w.head);
  assert.ok(o.r.hub.lg.genesis, "claims shown");
  assert.equal(o.r.hub.lg.genesis.claimed, 25);
  assert.equal(o.r.ledger.s.flows, 25);
});

test("B01: a from_block given after the ledger applied blocks with no window: claims null, the operator told, a rebuild counts them", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, DIST, 100), tr(12, 0, DIST, R(9), 5), tr(30, 0, DIST, R(1), 25)]);
  const o = object(w, { launch: { token_block: 10 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  o.setFacts({ from_block: 25 });
  await o.step();
  assert.equal(o.r.hub.lg.genesis, null, "the payment at block 12 was filed as a claim before the window was known");
  assert.match(o.sent.find((s) => /does not cover/.test(s)) || "", /claims are to count from block 25, but the ledger read from block 0 and counted flows from its first block/);
  o.kv.ledger = "rebuild 2026-12-05T10:00Z";
  await o.step();
  await until(o, () => o.r.ledger.cursor === w.head && o.r.lgc.status === "live");
  assert.equal(o.r.hub.lg.genesis.claimed, 25, "the payment before the window is no claim");
  assert.equal(o.r.hub.lg.genesis.recipients, 1);
});

// ---------- B02: the distribution's size ----------
test("B02: the distributor funded before the claims window: 100 distributed, 25 claimed is 25%, not 0% of 0", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, DIST, 100), tr(30, 0, DIST, R(1), 25)]);
  const o = object(w, { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  const g = o.r.hub.lg.genesis;
  assert.equal(g.tokens, 100);
  assert.equal(g.claimed, 25);
  assert.equal(g.share, 0.25);
  assert.equal(o.r.hub.lg.bands.rows.find((b) => b.recipients === 1).share, 0.25);
  assert.equal(o.r.hub.lgs.claimed_share.at(-1), 0.25);
  assert.equal(o.r.hub.lgl.recipients[0].share, 0.25);
});

test("B02: without the balances from the token's first block the distribution's size is unknown: its shares are null, never 0", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, DIST, 100), tr(30, 0, DIST, R(1), 25)]);
  const o = object(w, { launch: { from_block: 25 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  const g = o.r.hub.lg.genesis;
  assert.equal(g.claimed, 25);
  assert.equal(g.tokens, null);
  assert.equal(g.share, null);
  assert.ok(o.r.hub.lg.bands.rows.every((b) => b.share === null));
  assert.equal(o.r.hub.lgs.claimed_share, null);
  assert.equal(o.r.hub.lgl.recipients[0].share, null);
});
