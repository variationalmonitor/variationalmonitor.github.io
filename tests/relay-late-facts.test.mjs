// A launch fact that arrives late (round 3: the independent review found four ways it went wrong, and the deployed
// code fails it too): for every fact and list the ledger reads (token_block, from_block, distributor, exclude,
// exchange, pools, vesting, burn, supply), given at any point of the replay, alone and in pairs, in either order, with
// evictions between ranges, every figure a reader is sent (`lg`, `lgl`, `lgs`, every wallet row) ends equal to the
// ledger's that had every fact from the first block, or null while the ledger tells the operator which fact its
// coverage does not reach; and after the documented repair (the operator's rebuild) every figure is equal. Seeded,
// offline: random small histories (tests/relay-late-facts-kit.mjs), EDGE's fortnight, and the relay object itself.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as K from "./relay-late-facts-kit.mjs";
import { Ledger } from "../relay/ledger.js";
import { sqlStorage } from "./relay-sql.mjs";
import { loadFixture, ranges as edgeRanges, edgeConfig, edgeKinds } from "./relay-ledger-fixture.mjs";
import { chain, object } from "./relay-audit-kit.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const show = (c) => c.wrong.slice(0, 4).map(([p, g, w]) => `${p}: sent ${g}, the truth ${w}`).join("; ");

function sweep(seeds, pairs, every = false) {
  let n = 0;
  const bad = [];
  for (const seed of seeds) {
    const h = K.history(seed), truth = K.truthOf(h, seed), r = K.rangesOf(h, seed, h.F - 8).length;
    // every point of the replay (before each range and after the last), or four of them
    const points = every ? Array.from({ length: r + 1 }, (_, i) => i) : [0, 1, Math.floor(r / 2), r];
    for (const steps of K.orders(points, pairs)) {
      n++;
      const { got, gaps } = K.replay(h, seed, steps), c = K.compare(truth, got);
      if (c.wrong.length) bad.push(`seed ${seed} ${JSON.stringify(steps)}: ${c.wrong.length} wrong, ${show(c)}`);
      else if (c.nulls.length && !gaps.length) bad.push(`seed ${seed} ${JSON.stringify(steps)}: ${c.nulls.length} figures null and nobody told (${c.nulls.slice(0, 3).join(", ")})`);
    }
  }
  return { n, bad };
}

test("late facts, alone: 9 facts at every point of 12 histories, and at 4 points of 30 more: every figure the truth or null and told", { timeout: 300000 }, () => {
  const every = sweep(Array.from({ length: 12 }, (_, i) => i + 1), false, true), four = sweep(Array.from({ length: 30 }, (_, i) => i + 13), false);
  assert.ok(every.n >= 9 * 12 * 2, `${every.n} orders`);
  assert.equal(four.n, 1080);
  assert.deepEqual([...every.bad, ...four.bad].slice(0, 5), []);
  process.stdout.write(`# late facts alone: ${every.n} orders at every point, ${four.n} at four\n`);
});

test("late facts, in pairs, both orders: 9 x 8 pairs at every two of 4 points of 4 histories (2,916 orders and their singles)", { timeout: 300000 }, () => {
  const { n, bad } = sweep([101, 102, 103, 104], true);
  assert.equal(n, 4 * (36 + 72 * 10));
  assert.deepEqual(bad.slice(0, 5), []);
});

test("late lists on EDGE: edgeX's spot contract named in `exchange`, in `exclude`, and every list named at the end of day one: day fourteen equals the run that had them from the first block", { timeout: 300000 }, () => {
  const fx = loadFixture(path.join(HERE, "..", "relay", "fixtures", "ledger", "edge.json.gz")), I = fx.inputs, cfg = edgeConfig(I);
  const base = fx.bases[1], now = base.as_of_ts, day1 = fx.bases[0].block;
  const mk = (c) => { const st = sqlStorage(), L = new Ledger(st, { ...c }); L.setKinds(edgeKinds(I)); return { L, i: 0, from: fx.list[0].block }; };
  const to = (R, block) => { for (const g of edgeRanges(fx.list, R.i, block, 3000, R.from)) { R.L.apply(g); R.i = g.next; R.from = g.to + 1; } };
  const jsonable = (x) => JSON.parse(JSON.stringify(x, (k, v) => (typeof v === "bigint" ? `${v}n` : v)));
  const view = (L) => { const l = L.lists(now); return jsonable({ lg: L.wire(now), lgl: l, lgs: L.seriesWire(now), wallets: l.recipients.slice(0, 20).map((r) => L.walletRow(r.address)) }); };
  const T = mk(cfg); to(T, base.block);
  const truth = view(T.L);
  for (const [name, late] of [["exchange", { exchange: null }], ["exclude", { exclude: null }], ["every list", { exclude: null, exchange: null, pools: null, vesting: null, burn: null, supply: null }]]) {
    const R = mk({ ...cfg, ...late });
    to(R, day1);
    R.L.cfg.supply = cfg.supply;
    R.L.setLists({ ...cfg });
    to(R, base.block);
    const c = K.compare(truth, view(R.L));
    assert.deepEqual(c.wrong.slice(0, 5), [], `${name}: ${show(c)}`);
    assert.ok(!c.nulls.length || R.L.covered().gaps.length, `${name}: null and nobody told: ${c.nulls.slice(0, 3)}`);
  }
});

test("late facts through the relay object: each fact given after the ledger read everything, then the operator's rebuild: null-and-told or the truth, then the truth", { timeout: 300000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const h = K.history(7), END = 150;
  const transfers = h.list.map((x) => ({ block: x.block, index: x.index, from: x.from, to: x.to, amount: x.amount }));
  const all = { token_block: 10, from_block: h.F, distributor: K.DIST, exclude: [K.SWEEP], exchange: [K.EXC], pools: [K.POOL2], vesting: { [K.VEST]: K.WALLETS[0] }, burn: [K.SINK], supply: 10000 };
  const run = async (launch) => {
    const o = object(chain(transfers.map((x) => ({ ...x })), { head: END }), { launch: { decimals: 18, ...launch } });
    await o.start();
    for (let i = 0; i < 40 && !(o.r.ledger && o.r.ledger.cursor === END && o.r.lgc.status === "live"); i++) await o.step();
    return o;
  };
  const view = (o) => {
    const { status, note, ...lg } = o.r.hub.lg || {};
    return JSON.parse(JSON.stringify({ lg: o.r.hub.lg ? lg : null, lgl: o.r.hub.lgl, lgs: o.r.hub.lgs, wallets: Object.fromEntries(K.ADDRS.map((a) => [a, o.r.ledger.walletRow(a)])) }));
  };
  const truth = view(await run(all));
  for (const fact of K.FACTS) {
    const without = { ...all }; delete without[fact];
    const o = await run(without);
    o.setFacts({ [fact]: all[fact] });
    await o.step(); await o.step();
    for (let i = 0; i < 40 && !(o.r.ledger && o.r.ledger.cursor === END && o.r.lgc.status === "live"); i++) await o.step();
    const c = K.compare(truth, view(o)), told = o.r.status(Date.now()).ledger.uncovered;
    assert.deepEqual(c.wrong.slice(0, 4), [], `${fact} late: ${show(c)}`);
    assert.ok(!c.nulls.length || (told && told.length), `${fact} late: null and nobody told: ${c.nulls.slice(0, 3)}`);
    if (told && told.length) assert.ok(o.sent.some((s) => /does not cover the launch facts/.test(s)), `${fact}: the operator told`);
    // the documented repair
    o.kv.ledger = `rebuild ${fact}`;
    await o.step();
    for (let i = 0; i < 60 && !(o.r.ledger && o.r.ledger.cursor === END && o.r.lgc.status === "live"); i++) await o.step();
    const after = K.compare(truth, view(o));
    assert.deepEqual([after.wrong.length, after.nulls.length], [0, 0], `${fact} after the rebuild: ${show(after)} ${after.nulls.slice(0, 3)}`);
    assert.equal(o.r.status(Date.now()).ledger.uncovered, null);
  }
});
