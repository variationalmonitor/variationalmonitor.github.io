// Round 5: the ledger is a function of two inputs, the log of every Transfer and the facts. A fact that classifies a
// transfer, given or changed late, is never filed into the figures after the fact: the log is replayed with it (the
// other generation of the derived tables, a bounded number of transfers a tick, resumable, swapped in one statement),
// the figures frozen meanwhile. These are the second review's six defects of the round-3 re-filing (each failed on
// 7655265, scratchpad review5/p2/), each settled as the relay settles it (settle(): setLists(), then the replay to its
// swap when one is asked for), against the ledger that had the fact from the first block; and the replay's own rules.
import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../relay/ledger.js";
import { sqlStorage } from "./relay-sql.mjs";
import { exact } from "./relay-late-facts-kit.mjs";
import { chain, object, tr, A as AA, ZERO as Z0, DIST as D0 } from "./relay-audit-kit.mjs";

const { Ledger } = M;
const A = (n) => "0x" + n.toString(16).padStart(40, "0"), ONE = 10n ** 18n;
const ZERO = A(0), DEAD = "0x000000000000000000000000000000000000dead", DIST = A(0xd1), PUB = A(0xbbb);
const T0 = 1774900000;
const T = (b, i, f, to, n, slot = 600) => ({ block: b, index: i, ts: T0 + b * slot, from: f, to, amount: BigInt(n) * ONE, tx: "0x" + (b * 100 + i).toString(16) });
const jsonable = (x) => JSON.parse(JSON.stringify(x, (k, v) => (typeof v === "bigint" ? `${v}n` : v)));
/** What readers are sent, the lists ranked first (as the relay does), and the wallet rows of `addrs`. */
const view = (L, addrs) => { const now = L.s.ts, lgl = L.lists(now); return jsonable({ lg: L.wire(now), lgl, lgs: L.seriesWire(now), wallets: addrs.map((a) => L.walletRow(a)) }); };

/** A fact given late, settled as the relay does (relay/worker.js ledgerFacts() and deriveFromLog()): setLists(), and when
 *  it answers that the log must be replayed, the replay to its swap; the live ledger opened again. (A ledger that
 *  re-files in place answers no replay: the ledger is the same one.) */
export function settle(L, st, cfg) {
  const r = L.setLists({ ...cfg }) || {};
  if (!r.replay) return L;
  const rp = new M.Replay(st, { ...cfg });
  assert.equal(rp.step(Infinity), true);
  rp.swap(L);
  return new Ledger(st, { ...cfg });
}
/** The same history with the facts from the first block, and with `late` given after it: every figure equal. */
function lateEqualsEarly(early, before, steps, kinds, addrs, what) {
  const a = new Ledger(sqlStorage(), early); a.setKinds(kinds);
  for (const s of steps) a.apply(s);
  const st = sqlStorage();
  let b = new Ledger(st, before); b.setKinds(kinds);
  for (const s of steps) b.apply(s);
  b = settle(b, st, early);
  const d = exact(view(a, addrs), view(b, addrs));
  assert.deepEqual(d.slice(0, 4), [], `${what}: ${d.length} figures differ from the run that had it from the first block`);
  return { a, b };
}

test("review 2, defect 1: an exchange's contract rule (b) learned, named in `exchange` late: its minutes to the venues counted as from the first block", () => {
  const X = A(0xe8c), R1 = A(0x7001), R2 = A(0x7002);
  const cfg = (exchange) => ({ key: "t", decimals: 18, distributor: DIST, flows_from: 5, token_block: 1, supply: 1000, published: [PUB], exclude: [], exchange, pools: [], vesting: {}, burn: [] });
  const steps = [
    { from: 1, to: 9, ts: T0 + 9 * 600, transfers: [T(1, 0, ZERO, DIST, 500)] },
    { from: 10, to: 20, ts: T0 + 20 * 600, transfers: [T(10, 0, DIST, R1, 100), T(11, 0, DIST, R2, 100), T(12, 0, R1, X, 30), T(14, 0, X, PUB, 5)] },
    { from: 21, to: 30, ts: T0 + 30 * 600, transfers: [T(25, 0, R2, X, 20)] },
  ];
  const KINDS = { [X]: { kind: "contract" }, [PUB]: { kind: "wallet" }, [R1]: { kind: "wallet" }, [R2]: { kind: "wallet" }, [DIST]: { kind: "contract" } };
  const { b } = lateEqualsEarly(cfg([X]), cfg([]), steps, KINDS, [X, R1, R2], "the contract named late");
  assert.equal(b.wire().genesis.to_venues_24h, 50);
});

test("review 2, defect 2: a pool rule (b) learned before the facts named it in `pools` is a pool's, as from the first block", () => {
  const P = A(0x9002), R1 = A(0x7001);
  const cfg = (pools) => ({ key: "t", decimals: 18, distributor: DIST, flows_from: 5, token_block: 1, holders: true, supply: 1000, published: [PUB], exclude: [], exchange: [], pools, vesting: {}, burn: [] });
  const steps = [
    { from: 1, to: 9, ts: T0 + 9 * 600, transfers: [T(1, 0, ZERO, DIST, 500), T(1, 1, ZERO, P, 200)] },
    { from: 10, to: 20, ts: T0 + 20 * 600, transfers: [T(10, 0, DIST, R1, 100), T(12, 0, R1, P, 60), T(14, 0, P, PUB, 5), T(16, 0, R1, P, 10)] },
  ];
  const KINDS = { [P]: { kind: "contract" }, [PUB]: { kind: "wallet" }, [R1]: { kind: "wallet" }, [DIST]: { kind: "contract" } };
  const { b } = lateEqualsEarly(cfg([P]), cfg([]), steps, KINDS, [P, R1], "the pool named late");
  const d = Object.fromEntries(b.wire().did.rows.map((r) => [r.key, r.tokens]));
  assert.deepEqual([d.pool, d.exchange], [70, 0]);
});

test("review 2, defect 3: `from_block` given after blocks were read with no window: the largest wallets ranked as from the first block", () => {
  const W = A(0x7001), R1 = A(0x7002);
  const cfg = (from_block) => ({ key: "t", decimals: 18, distributor: DIST, flows_from: from_block, token_block: 10, holders: true, supply: 1000, published: [PUB], exclude: [], exchange: [], pools: [], vesting: {}, burn: [] });
  const steps = [
    { from: 10, to: 20, ts: T0 + 20 * 600, transfers: [T(10, 0, ZERO, DIST, 500), T(10, 1, ZERO, W, 300), T(12, 0, W, PUB, 1)] },
    { from: 21, to: 40, ts: T0 + 40 * 600, transfers: [T(30, 0, DIST, R1, 100), T(35, 0, R1, W, 40)] },
  ];
  const KINDS = { [PUB]: { kind: "wallet" }, [W]: { kind: "wallet" }, [R1]: { kind: "wallet" }, [DIST]: { kind: "contract" } };
  const { b } = lateEqualsEarly(cfg(25), cfg(null), steps, KINDS, [W, R1], "from_block given late");
  b.lists();
  assert.equal(b.wire().holders.wallets_top.share, 0.399);
  assert.deepEqual(b.covered().gaps, [], "the log covers the window: nothing to tell");
});

test("review 2, defect 4: `exclude` named late, its address had sent to a bare forwarder: the forwarder as from the first block", () => {
  const POOL = A(0x9001), W = A(0x7001), R1 = A(0x7002), SWEEP = A(0x5ee), N = A(0x7009);
  const cfg = (more = {}) => ({ key: "t", decimals: 18, distributor: DIST, flows_from: 5, token_block: 1, holders: true, supply: 1000, published: [PUB], exclude: [], exchange: [], pools: [POOL], vesting: {}, burn: [], ...more });
  const KINDS = { [POOL]: { kind: "pool" }, [PUB]: { kind: "wallet" }, [W]: { kind: "wallet" }, [R1]: { kind: "wallet" }, [SWEEP]: { kind: "wallet" }, [N]: { kind: "wallet" }, [DIST]: { kind: "contract" } };
  const steps = [{ from: 1, to: 9, ts: T0 + 9 * 600, transfers: [T(1, 0, ZERO, DIST, 500), T(1, 1, ZERO, W, 300), T(1, 2, ZERO, N, 50)] },
    { from: 10, to: 20, ts: T0 + 20 * 600, transfers: [T(10, 0, DIST, R1, 100), T(11, 0, DIST, SWEEP, 80), T(14, 0, W, PUB, 1), T(16, 0, SWEEP, W, 30)] }];
  const { b } = lateEqualsEarly(cfg({ exclude: [SWEEP] }), cfg(), steps, KINDS, [W, R1, SWEEP, N], "exclude named late");
  b.lists();
  assert.equal(b.wire().holders.wallets_top.share, 0.529);
});

test("review 2, defect 5: a burn address named late that received and passed tokens on before the window: the burn as from the first block", () => {
  const SINK = A(0xb0b), H = A(0x7001), R1 = A(0x7002);
  const cfg = (burn) => ({ key: "t", decimals: 18, distributor: DIST, flows_from: 25, token_block: 10, holders: true, supply: 1000, published: [], exclude: [], exchange: [], pools: [], vesting: {}, burn });
  for (const passOn of [0, 5, 7]) {
    const steps = [
      { from: 10, to: 20, ts: T0 + 20 * 12, transfers: [T(10, 0, ZERO, DIST, 500, 12), T(10, 1, ZERO, H, 300, 12), T(12, 0, H, SINK, 7, 12), ...(passOn ? [T(13, 0, SINK, DEAD, passOn, 12)] : [])] },
      { from: 21, to: 40, ts: T0 + 40 * 12, transfers: [T(30, 0, DIST, R1, 100, 12), T(35, 0, H, SINK, 3, 12)] },
    ];
    const { b } = lateEqualsEarly(cfg([SINK]), cfg([]), steps, {}, [SINK, H, R1], `the burn address that passed ${passOn} of 7 on`);
    assert.equal(b.wire().burn.tokens, 10 + passOn, `passed ${passOn} on`);
  }
});

test("review 2, defect 6: `names` given late reaches the largest holders at once, through the relay object, no eviction", async (t) => {
  t.mock.method(console, "log", () => {});
  const transfers = [tr(10, 0, Z0, D0, 1000), tr(30, 0, D0, AA(0x7001), 25)];
  const what = (o) => JSON.stringify((o.r.hub.lgl.holders || []).map((h) => [h.address.slice(-4), h.what]));
  const run = async (launch) => { const o = object(chain(transfers), { launch: { token_block: 10, from_block: 25, ...launch } }); await o.start(); for (let i = 0; i < 30 && o.r.ledger.cursor !== 100; i++) await o.step(); return o; };
  const a = await run({ names: { [D0]: "Airdrop Contract" } });
  const b = await run({});
  assert.notEqual(what(b), what(a));
  b.setFacts({ names: { [D0]: "Airdrop Contract" } });
  await b.step(); await b.step();
  assert.equal(what(b), what(a));
  assert.match(what(b), /Airdrop Contract/);
});

test("the replay: a fact given late leaves the figures frozen (the old facts' figures) while the log keeps every range; the swap gives the new facts' figures; an eviction resumes it", () => {
  const X = A(0xe8c), R1 = A(0x7001), R2 = A(0x7002);
  const cfg = (exchange) => ({ key: "t", decimals: 18, distributor: DIST, flows_from: 5, token_block: 1, supply: 1000, published: [PUB], exclude: [], exchange, pools: [], vesting: {}, burn: [] });
  const list = [T(1, 0, ZERO, DIST, 500), T(10, 0, DIST, R1, 100), T(11, 0, DIST, R2, 100), T(12, 0, R1, X, 30), T(14, 0, X, PUB, 5), T(25, 0, R2, X, 20), T(31, 0, R1, X, 7), T(36, 0, R2, PUB, 3)];
  const KINDS = { [X]: { kind: "contract" }, [PUB]: { kind: "wallet" }, [R1]: { kind: "wallet" }, [R2]: { kind: "wallet" }, [DIST]: { kind: "contract" } };
  const range = (from, to) => ({ from, to, ts: T0 + to * 600, transfers: list.filter((x) => x.block >= from && x.block <= to) });
  const ref = (c, to) => { const L = new Ledger(sqlStorage(), c); L.setKinds(KINDS); L.apply(range(1, to)); return view(L, [X, R1, R2]); };
  const st = sqlStorage();
  let L = new Ledger(st, cfg([])); L.setKinds(KINDS);
  L.apply(range(1, 20));
  assert.deepEqual(L.setLists(cfg([X])), { replay: true });
  // frozen: the old facts' figures at block 20, while the log takes blocks 21 to 40
  let rp = new M.Replay(st, cfg([X]));
  assert.equal(rp.step(Infinity, 1, 1), false);
  L.apply({ ...range(21, 30), derive: false });
  assert.deepEqual(exact(ref(cfg([]), 20), view(L, [X, R1, R2])), []);
  assert.equal(L.cursor, 30); assert.equal(L.s.cursor, 20);
  // an eviction: both opened again on the same storage; the replay resumes from its own saved state
  L = new Ledger(st, cfg([X]));
  assert.deepEqual(exact(ref(cfg([]), 20), view(L, [X, R1, R2])), [], "frozen after the eviction, though opened with the new facts");
  rp = new M.Replay(st, cfg([X]));
  assert.equal(rp.resumed, true, "the record names this build for these facts: resumed");
  const before = rp.L.s.cursor;
  assert.ok(before !== null, "the replay kept its progress");
  assert.equal(rp.step(Infinity, 1, 1), false);
  assert.ok(rp.L.s.cursor > before);
  L.apply({ ...range(31, 40), derive: false });
  assert.equal(rp.step(Infinity), true);
  rp.swap(L);
  L = new Ledger(st, cfg([X]));
  assert.deepEqual(exact(ref(cfg([X]), 40), view(L, [X, R1, R2])), []);
  assert.equal(L.s.cursor, 40); assert.equal(L.cursor, 40);
  assert.deepEqual(L.setLists(cfg([X])), { replay: false });
  // the generation left behind dropped a table at a time
  let left = 8, n = 0;
  while (left && n++ < 20) left = M.dropGarbage(st);
  assert.equal(left, 0);
  const names = ["meta", "addr", "pending", "vmin", "burn", "hist", "series", "xfer"].map((x) => rp.old + x);
  assert.deepEqual(st.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${names.map(() => "?").join(",")})`, ...names).toArray(), []);
  // and the live generation, the log and the kinds untouched
  assert.deepEqual(exact(ref(cfg([X]), 40), view(new Ledger(st, cfg([X])), [X, R1, R2])), []);
});

test("the replay: a token_block before the log's first block is null and told until the operator's rebuild; one inside the log is read at once, no replay", () => {
  const R1 = A(0x7001);
  const cfg = (token_block) => ({ key: "t", decimals: 18, distributor: DIST, flows_from: 20, token_block, holders: Number.isInteger(token_block), supply: 1000, published: [], exclude: [], exchange: [], pools: [], vesting: {}, burn: [] });
  const st = sqlStorage(), L = new Ledger(st, cfg(null));
  L.apply({ from: 20, to: 30, ts: T0 + 30 * 600, transfers: [T(20, 0, ZERO, DIST, 500), T(25, 0, DIST, R1, 10)] });
  assert.deepEqual(L.setLists(cfg(10)), { replay: false });
  assert.equal(L.wire().holders, null);
  assert.deepEqual(L.covered().gaps.map((g) => [g.fact, g.value, g.first]), [["token_block", 10, 20]]);
  assert.deepEqual(L.setLists(cfg(20)), { replay: false });
  assert.equal(L.wire().holders.count, 2);
  assert.deepEqual(L.covered().gaps, []);
});

test("the replay: a block with more transfers than a replay range holds is applied whole; the replay's ranges never change a figure", () => {
  const W = Array.from({ length: 12 }, (_, i) => A(0x7000 + i));
  const cfg = (exclude) => ({ key: "t", decimals: 18, distributor: DIST, flows_from: 5, token_block: 1, holders: true, supply: 1000, published: [PUB], exclude, exchange: [], pools: [], vesting: {}, burn: [] });
  const list = [T(1, 0, ZERO, DIST, 900), ...W.map((w, i) => T(10, i, DIST, w, 10 + i)), ...W.map((w, i) => T(11, i, w, W[(i + 1) % 12], 3)), T(12, 0, W[3], PUB, 2)];
  const st = sqlStorage();
  let L = new Ledger(st, cfg([]));
  L.apply({ from: 1, to: 20, ts: T0 + 20 * 600, transfers: list });
  const want = (() => { const R = new Ledger(sqlStorage(), cfg([W[5]])); R.apply({ from: 1, to: 20, ts: T0 + 20 * 600, transfers: list }); return view(R, W); })();
  for (const max of [1, 2, 5, 3000]) {
    assert.deepEqual(L.setLists(cfg([W[5]])), { replay: true });
    const rp = new M.Replay(st, cfg([W[5]]));
    let n = 0;
    while (!rp.step(Infinity, max, 1)) n++;
    rp.swap(L);
    const L2 = new Ledger(st, cfg([W[5]]));
    assert.deepEqual(exact(want, view(L2, W)), [], `ranges of ${max}`);
    // back to the first facts for the next size (a replay again)
    assert.deepEqual(L2.setLists(cfg([])), { replay: true });
    const back = new M.Replay(st, cfg([])); back.step(Infinity); back.swap(L2);
    L = new Ledger(st, cfg([]));
  }
});
