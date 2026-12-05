// A launch fact that arrives late (round 3; strict since round 5, when the second review showed the round-3 kit passed
// wrong figures: it compared only at the end, let any null pass once anything was told, built `lg` before ranking the
// lists, and its excluded, pool, vesting and burn addresses never sent). For every fact and list the ledger reads
// (token_block, from_block, distributor, exclude, exchange, pools, vesting, burn, supply), given at any point, alone and
// in pairs, in either order, with evictions between ranges, every figure a reader is sent is checked after every range
// and every fact: exactly the figures of a ledger that read the same log with the facts the live figures were derived
// with (the old facts while a replay runs, the new after its swap), and, once everything is derived, the truth's or
// null only where a gap the ledger tells covers it (tests/relay-late-facts-kit.mjs). Also EDGE's fortnight and the relay
// object, whose status says "replaying" meanwhile. The harder histories: tests/relay-late-facts-hard.test.mjs. Offline.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as K from "./relay-late-facts-kit.mjs";
import { Ledger, Replay } from "../relay/ledger.js";
import { sqlStorage } from "./relay-sql.mjs";
import { loadFixture, ranges as edgeRanges, edgeConfig, edgeKinds } from "./relay-ledger-fixture.mjs";
import { chain, object } from "./relay-audit-kit.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const seeds = (a, n) => Array.from({ length: n }, (_, i) => a + i);

test("late facts, alone: 9 facts at every point of 12 histories, and at 4 points of 30 more: every figure exact at every point", { timeout: 600000 }, () => {
  const every = K.sweep(seeds(1, 12), { every: true }), four = K.sweep(seeds(13, 30));
  assert.ok(every.n >= 9 * 12 * 2, `${every.n} orders`);
  assert.equal(four.n, 1080);
  assert.deepEqual([...every.bad, ...four.bad].slice(0, 5), []);
  assert.ok(every.stats.swaps > 500 && every.stats.checks > 20000, JSON.stringify(every.stats));
  process.stdout.write(`# late facts alone: ${every.n} orders at every point (${every.stats.checks} checks, ${every.stats.swaps} replays swapped), ${four.n} at four\n`);
});

test("late facts, in pairs, both orders: 9 x 8 pairs at every two of 4 points of 4 histories (2,880 orders)", { timeout: 600000 }, () => {
  const { n, bad } = K.sweep([101, 102, 103, 104], { pairs: true });
  assert.equal(n, 4 * 72 * 10);
  assert.deepEqual(bad.slice(0, 5), []);
});

test("the kit can fail: a late list taken only for what comes next, frozen figures that move, a null nobody told, a list cut short", () => {
  const h = K.history(3);
  // (1) setLists() taking the new list for what comes next only, with no replay: wrong from the next range
  const orig = Ledger.prototype.setLists;
  try {
    Ledger.prototype.setLists = function (cfg) { const r = orig.call(this, cfg); if (r.replay) { const L = { ...this.s.lists }; for (const k of ["exclude", "exchange", "pools", "burn"]) if (Array.isArray(cfg[k])) L[k] = cfg[k]; this.useLists(L); } return { replay: false }; };
    assert.ok(K.run(h, 3, [["exchange", 2]]), "lists not re-derived: caught");
  } finally { Ledger.prototype.setLists = orig; }
  // (2) a replay whose live figures keep moving with the new facts' ranges (not frozen): caught by check 1
  const apply = Ledger.prototype.apply;
  try {
    // (round 7: the ledger's own guard, a stale ledger only logs, removed with it)
    Ledger.prototype.apply = function (g) { this.stale = false; return apply.call(this, { ...g, derive: true }); };
    assert.ok(K.run(h, 3, [["exclude", 1]]), "figures not frozen during a replay: caught");
  } finally { Ledger.prototype.apply = apply; }
  // (3) a figure nulled with nothing told, and a list cut short
  const truth = { lg: { holders: { count: 3 } }, lgl: { holders: [1, 2, 3] } };
  assert.deepEqual(K.covered(truth, { lg: { holders: { count: null } }, lgl: { holders: [1, 2, 3] } }, []).unexplained, [".lg.holders.count"]);
  assert.deepEqual(K.covered(truth, { lg: { holders: { count: null } }, lgl: { holders: [1, 2, 3] } }, ["token_block"]).unexplained, []);
  assert.deepEqual(K.covered(truth, { lg: { holders: { count: 3 } }, lgl: { holders: [1] } }, []).wrong.map((w) => w[0]), [".lgl.holders.length"]);
  assert.deepEqual(K.exact(truth, { lg: { holders: { count: null } }, lgl: { holders: [1, 2, 3] } }).map((w) => w[0]), [".lg.holders.count"]);
});

test("late lists on EDGE: edgeX's spot contract named in `exchange`, in `exclude`, and every list named at the end of day one: frozen while the log is replayed between day two's ranges, then day fourteen equals the run that had them from the first block, every figure", { timeout: 600000 }, () => {
  const fx = loadFixture(path.join(HERE, "..", "relay", "fixtures", "ledger", "edge.json.gz")), I = fx.inputs, cfg = edgeConfig(I);
  const base = fx.bases[1], now = base.as_of_ts, day1 = fx.bases[0].block;
  const mk = (c) => { const st = sqlStorage(), L = new Ledger(st, { ...c }); L.setKinds(edgeKinds(I)); return { L, st, i: 0, from: fx.list[0].block }; };
  const jsonable = (x) => JSON.parse(JSON.stringify(x, (k, v) => (typeof v === "bigint" ? `${v}n` : v)));
  const view = (L, at = now) => { const l = L.lists(at); return jsonable({ lg: L.wire(at), lgl: l, lgs: L.seriesWire(at), wallets: (l.recipients || []).slice(0, 20).map((r) => L.walletRow(r.address)) }); };
  const T = mk(cfg);
  for (const g of edgeRanges(fx.list, 0, base.block, 3000, T.from)) T.L.apply(g);
  const truth = view(T.L);
  for (const [name, late] of [["exchange", { exchange: null }], ["exclude", { exclude: null }], ["every list", { exclude: null, exchange: null, pools: null, vesting: null, burn: null, supply: null }]]) {
    const R = mk({ ...cfg, ...late });
    for (const g of edgeRanges(fx.list, R.i, day1, 3000, R.from)) { R.L.apply(g); R.i = g.next; R.from = g.to + 1; }
    // (the supply is read at once: given first, so the frozen figures are the old lists' with it)
    R.L.cfg.supply = cfg.supply;
    const frozen = view(R.L, R.L.s.ts);
    assert.deepEqual(R.L.setLists({ ...cfg }), { replay: true }, name);
    let rp = new Replay(R.st, { ...cfg }), steps = 0, frozenChecked = 0;
    for (const g of edgeRanges(fx.list, R.i, base.block, 3000, R.from)) {
      R.L.apply({ ...g, derive: !rp });
      R.i = g.next; R.from = g.to + 1;
      if (rp) {
        steps++;
        if (rp.step(Infinity, 3000, 4)) { rp.swap(R.L); R.L = new Ledger(R.st, { ...cfg }); rp = null; }
        // the old facts' figures, unmoved, while the replay runs (the supply is read at once: the same supply here)
        else if (steps % 7 === 1) { assert.deepEqual(K.exact(frozen, view(R.L, R.L.s.ts)).slice(0, 3), [], `${name}: frozen`); frozenChecked++; }
      }
    }
    if (rp) { rp.step(Infinity); rp.swap(R.L); R.L = new Ledger(R.st, { ...cfg }); }
    assert.ok(steps > 1 && frozenChecked >= 1, `${name}: the replay took ${steps} ranges`);
    assert.deepEqual(K.exact(truth, view(R.L)).slice(0, 5), [], `${name}: day fourteen`);
    assert.deepEqual(R.L.covered().gaps, []);
  }
});

test("late facts through the relay object: each fact given after the ledger read everything: replaying, the old figures meanwhile, then the truth; one the log cannot serve null and told until the operator's rebuild, then the truth", { timeout: 300000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const h = K.history(7), END = 150;
  const transfers = h.list.map((x) => ({ block: x.block, index: x.index, from: x.from, to: x.to, amount: x.amount }));
  const all = { token_block: 10, from_block: h.F, distributor: K.DIST, exclude: [K.SWEEP], exchange: [K.EXC], pools: [K.POOL2], vesting: { [K.VEST]: K.WALLETS[0] }, burn: [K.SINK], supply: 10000 };
  const settled = (o) => o.r.ledger && o.r.ledger.cursor === END && o.r.lgc.status === "live";
  const run = async (launch) => {
    const o = object(chain(transfers.map((x) => ({ ...x })), { head: END }), { launch: { decimals: 18, ...launch } });
    await o.start();
    for (let i = 0; i < 40 && !settled(o); i++) await o.step();
    return o;
  };
  const view = (o) => {
    const { status, note, ...lg } = o.r.hub.lg || {};
    return JSON.parse(JSON.stringify({ lg: o.r.hub.lg ? lg : null, lgl: o.r.hub.lgl, lgs: o.r.hub.lgs, wallets: Object.fromEntries(K.ADDRS.map((a) => [a, o.r.ledger.walletRow(a)])) }));
  };
  const truth = view(await run(all));
  for (const fact of K.FACTS) {
    // (the kit's launch names a distributor of its own: withheld as null)
    const without = { ...all }; delete without[fact];
    if (fact === "distributor") without.distributor = null;
    const o = await run(without);
    const before = view(o);
    const share = o.r.cfg.LEDGER_MS;
    o.r.cfg.LEDGER_MS = 1;                                         // a short share: the replay spans ticks
    o.setFacts({ [fact]: all[fact] });
    let replaying = 0;
    for (let i = 0; i < 400 && !(settled(o) && i > 1); i++) {
      await o.step();
      if (o.r.hub.lg && o.r.hub.lg.status === "replaying") {
        replaying++;
        const d = K.exact(before, view(o));
        // the supply and token_block are read at once; everything else is the old facts' until the swap
        if (fact !== "supply" && fact !== "token_block") assert.deepEqual(d.slice(0, 3), [], `${fact}: frozen while replaying`);
      }
    }
    if (K.CLASSIFY.includes(fact)) assert.ok(replaying > 0, `${fact}: "replaying" said while the log is replayed`);
    else assert.equal(replaying, 0, `${fact}: read at once, no replay`);
    const told = o.r.status(Date.now()).ledger.uncovered;
    if (told && told.length) {
      assert.equal(fact, "token_block", "only a fact before the log's first block is told");
      assert.ok(o.sent.some((s) => /does not cover the launch facts/.test(s)), `${fact}: the operator told`);
      const c = K.covered(truth, view(o), told.map((g) => g.fact));
      assert.deepEqual([c.wrong.slice(0, 3), c.unexplained.slice(0, 3)], [[], []], `${fact} late, told`);
      o.r.cfg.LEDGER_MS = share;
      o.kv.ledger = `rebuild ${fact}`;
      await o.step();
      for (let i = 0; i < 60 && !settled(o); i++) await o.step();
      assert.equal(o.r.status(Date.now()).ledger.uncovered, null);
    }
    assert.deepEqual(K.exact(truth, view(o)).slice(0, 4), [], `${fact} late, settled`);
  }
});
