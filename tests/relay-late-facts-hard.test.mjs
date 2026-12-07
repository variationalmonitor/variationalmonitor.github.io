// Late facts on the second review's harder histories (round 5; tests/relay-late-facts-kit.mjs historyHard(): the
// excluded address, the named pool, the vesting contract and the burn address send too, self-transfers, a wallet used as
// a deposit address by many, the exchange's contract sweeping late). Each fact alone at every point of histories 1 to 24
// is the review's own set of 2,484 orders: on 7655265 its end-of-history check found 126 wrong and this kit, checking
// after every range and every fact with no excused null, 802; every one must pass. Then pairs. Offline, seeded.
import test from "node:test";
import assert from "node:assert/strict";
import * as K from "./relay-late-facts-kit.mjs";

test("the review's 2,484 orders: each fact alone at every point of harder histories 1 to 24, every figure exact after every range and fact", { timeout: 900000 }, () => {
  const { n, bad, stats } = K.sweep(Array.from({ length: 24 }, (_, i) => i + 1), { hard: true, every: true });
  assert.equal(n, 2484);
  assert.deepEqual(bad.slice(0, 5), [], `${bad.length} of ${n} wrong`);
  process.stdout.write(`# harder histories: ${n} orders, ${stats.checks} checks, ${stats.swaps} replays swapped\n`);
});

test("harder histories in pairs, both orders: 9 x 8 pairs at every two of 4 points of 3 histories", { timeout: 900000 }, () => {
  const { n, bad } = K.sweep([101, 102, 103], { hard: true, pairs: true });
  assert.equal(n, 3 * 72 * 10);
  assert.deepEqual(bad.slice(0, 5), [], `${bad.length} of ${n} wrong`);
});

test("a missing opening balance forbids Genesis holdings and still requires verified payout amounts", () => {
  const ledger = (held, claimed) => ({ lg: { genesis_distribution: { genesis: { held, claimed } } } });
  const truth = ledger(40, 100);
  assert.deepEqual(K.covered(truth, ledger(null, 100), ["token_block"]), { wrong: [], unexplained: [] });
  assert.equal(K.covered(truth, ledger(40, 100), ["token_block"]).wrong.length, 1);
  assert.deepEqual(K.covered(truth, ledger(null, null), ["token_block"]).unexplained, [".lg.genesis_distribution.genesis.claimed"]);
  assert.deepEqual(K.covered(truth, ledger(null, 100), []).unexplained, [".lg.genesis_distribution.genesis.held"]);
});
