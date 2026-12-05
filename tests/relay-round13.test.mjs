// Round 13 (the token-side rehearsal of 5 Dec 2026, deployed 91af126): a share of the distribution above 1 (the stand-in
// paid out more than its counted total: it held tokens before the log's first block) is never sent; the owner is told
// once with the two numbers and what to check; a distributor funded again in tranches after the window opens reads at
// most 100%; and the last ten lines to the owner are in src.alerts. Offline.
import test from "node:test";
import assert from "node:assert/strict";
import { Ledger } from "../relay/ledger.js";
import { sqlStorage } from "./relay-sql.mjs";
import { chain, object, tr, A, DIST, ZERO } from "./relay-audit-kit.mjs";

const ONE = 10n ** 18n, R = Array.from({ length: 6 }, (_, i) => A(0x7001 + i));
const T = (b, i, f, to, n) => ({ block: b, index: i, ts: 1774900000 + b * 12, from: f, to, amount: BigInt(n) * ONE, tx: "0x" + b.toString(16) });
const cfg = { key: "t", decimals: 18, distributor: DIST, flows_from: 20, token_block: 10, holders: true, supply: 1e6, published: [], exclude: [], exchange: [], pools: [], vesting: {}, burn: [] };

test("round 13, item 3: the distributor funded again in tranches after the window opens: its total counts every tranche, the share never above 1", () => {
  const L = new Ledger(sqlStorage(), cfg);
  L.apply({ from: 10, to: 60, ts: 1774900000 + 60 * 12, transfers: [T(10, 0, ZERO, A(0x99), 10000), T(15, 0, A(0x99), DIST, 100), T(25, 0, DIST, R[0], 80),
    T(30, 0, A(0x99), DIST, 300), T(31, 0, DIST, R[1], 250), T(40, 0, A(0x99), DIST, 500), T(41, 0, DIST, R[2], 560)] });
  const g = L.wire().genesis;
  assert.equal(g.tokens, 900, "what it held as the window opened (100) and every tranche after (300, 500)");
  assert.equal(g.claimed, 890);
  assert.ok(g.share <= 1);
});

test("round 13, item 3: a distributor that pays out more than its counted total (it held tokens before the log's first block): the share and the total null, the owner told once with the two numbers and what to check", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  // the log starts at block 30 (token_block and from_block 30): the distributor's 1,000 from block 12 are before it
  const list = [tr(12, 0, ZERO, DIST, 1000), tr(31, 0, ZERO, DIST, 50), tr(32, 0, DIST, R[0], 300), tr(33, 0, DIST, R[1], 200)];
  const o = object(chain(list), { launch: { token_block: 30, from_block: 30, supply: 1e6 } });
  await o.start();
  for (let i = 0; i < 20 && !(o.r.ledger && o.r.ledger.s.cursor === 100); i++) await o.step();
  await o.step(); await o.step();
  const g = o.r.hub.lg.genesis;
  assert.equal(g.claimed, 500);
  assert.equal(g.share, null, "never above 1");
  assert.equal(g.tokens, null, "a total it paid out more than is no total");
  const lines = o.sent.filter((x) => /paid out/.test(x));
  assert.equal(lines.length, 1, "told once");
  assert.match(lines[0], /500/); assert.match(lines[0], /50\b/); assert.match(lines[0], /token_block|first block/);
  assert.ok(o.r.status(Date.now()).ledger.overpaid, "in src.ledger");
});

test("round 13, item 5: the last ten lines to the owner in src.alerts.recent (time, kind, the first 120 characters), nothing secret", async (t) => {
  t.mock.method(console, "log", () => {});
  const o = object(chain([]), {});
  await o.r.ready;
  o.r.cfg.ALERT_CAP = 100;
  for (let i = 0; i < 12; i++) await o.r.alert(`k${i}`, `line ${i} ` + "x".repeat(200), Date.now() + i);
  const rec = o.r.status(Date.now()).alerts.recent;
  assert.equal(rec.length, 10);
  assert.deepEqual(rec.map((x) => x.kind), ["k2", "k3", "k4", "k5", "k6", "k7", "k8", "k9", "k10", "k11"]);
  assert.ok(rec.every((x) => x.text.length <= 120 && typeof x.at === "string"));
});

test("round 13, item 2: lookups split across endpoints give the same kinds, and src.ledger.step says what the ledger's share went on", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const { kindsOf } = await import("../relay/classify.js");
  const contract = (a) => parseInt(a.slice(-2), 16) % 3 === 0;
  const w = chain([], { lie: (i, method, params) => (method === "eth_getCode" && contract(String(params[0])) ? "0x6080604052" : undefined) });
  const addrs = Array.from({ length: 250 }, (_, i) => A(0x30000 + i));
  const one = await kindsOf(w.rpc(), A(0xe0), addrs, 100, { par: 1 }), three = await kindsOf(w.rpc(), A(0xe0), addrs, 100, { par: 3 });
  assert.deepEqual(three, one);
  assert.ok(Object.values(one).some((k) => k.kind === "contract") && Object.values(one).some((k) => k.kind === "wallet"));
  const list = [tr(10, 0, ZERO, DIST, 1e6), ...Array.from({ length: 40 }, (_, i) => tr(30 + i, 0, DIST, A(0x40000 + i), 1))];
  const o = object(chain(list), { launch: { token_block: 10, from_block: 20, supply: 1e6 } });
  await o.start();
  for (let i = 0; i < 10 && !(o.r.ledger && o.r.ledger.s.cursor === 100); i++) await o.step();
  const st = o.r.status(Date.now()).ledger;
  assert.ok(st.step && st.steps, "src.ledger.step and steps");
  for (const k of ["ms", "share", "transfers", "read_ms", "read_req", "lookup_ms", "lookup_req", "addresses", "apply_ms"]) assert.ok(k in st.step, k);
  assert.ok(st.steps.addresses >= 40 && st.steps.lookup_req >= 1, JSON.stringify(st.steps));
});
