// The token's ledger (spec 48, relay/ledger.js): the transitions that are easy to get wrong, each on a few transfers
// (crossing the 0.1% line both ways, a deposit address learned after it received tokens, a claim paid straight into a
// vesting contract, a burn, a transfer to oneself, the balances before the flows count, a gap, a range read twice, a
// failed batch, a restart, another token), then the agreement test: EDGE from the token's deployment to its first day's
// last block (31 Mar 2026, 24:00 UTC), applied in ranges as the chain reader hands them over, with a restart half way,
// against the rehearsal reader's own figures at that block, unrounded (relay/fixtures/ledger/, from
// relay/e2e/ledger_fixture.py). Counts agree exactly; tokens to a thousandth of a token.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger, LedgerGap, split, ZERO, DEAD } from "../relay/ledger.js";
import { sqlStorage } from "./relay-sql.mjs";
import { loadFixture, ranges } from "./relay-ledger-fixture.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ONE = 10n ** 18n;
/** "12.5" tokens -> base units */
const u = (s) => { const [w, f = ""] = String(s).split("."); return BigInt(w) * ONE + BigInt((f + "0".repeat(18)).slice(0, 18) || "0"); };
const A = (n) => "0x" + String(n).padStart(40, "0");
const DIST = A("d15"), SPOT = A("5b07"), PUB = A("b0b"), POOL = A("9001"), VEST = A("7e57"), OWNER = A("0e0e");
const CFG = { key: "t", decimals: 18, distributor: DIST, exclude: [SPOT], exchange: [SPOT], published: [PUB], pools: [POOL], vesting: { [VEST]: OWNER },
  burn: [], flows_from: 100, supply: 1e9 };

function ledger(cfg = CFG, st = sqlStorage()) { return { L: new Ledger(st, cfg), st }; }
let idx = 0;
const tr = (block, from, to, tokens, ts = 1774920000 + block * 12) => ({ block, index: idx++, ts, from, to, amount: u(tokens), tx: null });
/** one range per call, carrying on from the cursor */
function feed(L, block, ...transfers) { return L.apply({ from: L.cursor === null ? block : L.cursor + 1, to: block, ts: 1774920000 + block * 12, transfers }); }
const fig = (L, now) => L.exact(now);

test("split: the reader's contrib(), exact, and the 0.1% line compared without rounding", () => {
  const r = (claimed, inn, sent, locked = "0", ex = "0", pool = "0") => ({ claimed: u(claimed), inn: u(inn), sent: u(sent), locked: u(locked), ex: u(ex), pool: u(pool) });
  // claimed 100, got 20 from elsewhere, sent 70 (10 to its own vesting, 30 to an exchange, 15 to a pool): 50 of the claim moved
  const s = split(r("100", "20", "70", "10", "30", "15"));
  const lk = (u("50") * u("10")) / u("70"), rest = u("50") - lk;
  assert.equal(s[0], u("50"));
  assert.equal(s[1], lk);
  assert.equal(s[2], (rest * u("30")) / u("60"));
  assert.equal(s[3], (rest * u("15")) / u("60"));
  assert.equal(s.slice(0, 5).reduce((a, b) => a + b, 0n), u("100"), "the five parts sum to the claim exactly");
  assert.equal(split(r("1000", "0", "999")).at(5), false, "exactly 0.1% still held is not exited");
  assert.equal(split(r("1000", "0", "999.000000000000000001")).at(5), true, "a base unit under 0.1% is");
  assert.equal(split(r("0", "5", "5")), null);
});

test("crossing 0.1% both ways: a recipient that sold out exits, tokens coming back bring it back", () => {
  const { L } = ledger();
  const R = A(1), X = A(2);
  feed(L, 100, tr(100, ZERO, DIST, "1000"));
  feed(L, 101, tr(101, DIST, R, "100"));
  assert.equal(fig(L).genesis.exited, 0);
  feed(L, 102, tr(102, R, X, "99.95"));
  let g = fig(L).genesis;
  assert.equal(g.exited, 1, "0.05 held is under 0.1% of 100");
  assert.equal(g.recipients, 1); assert.equal(g.median, 100);
  feed(L, 103, tr(103, X, R, "0.06"));
  g = fig(L).genesis;
  assert.equal(g.exited, 0, "0.06 back: moved falls to 99.89, held 0.11");
  assert.ok(Math.abs(g.held - 0.11) < 1e-12);
  assert.equal(fig(L).bands[1].recipients, 1, "100 claimed is in 100 to 1K");
});

test("rule (b): an address learned as a deposit address after recipients sent to it moves their tokens to exchange", () => {
  const { L, st } = ledger();
  const R1 = A(11), R2 = A(12), D = A(13), W = A(14);
  feed(L, 100, tr(100, ZERO, DIST, "1000"));
  feed(L, 101, tr(101, DIST, R1, "100"), tr(101, DIST, R2, "50"));
  feed(L, 102, tr(102, R1, D, "40"), tr(102, R2, D, "50"), tr(102, W, D, "7"));
  let d = fig(L).did;
  assert.equal(d[4].tokens, 90, "elsewhere until D is known");
  assert.equal(fig(L).genesis.exited, 1);
  assert.equal(st.db.prepare("SELECT count(*) n FROM lg_pending WHERE dest = ?").get(D).n, 2, "a non-recipient's transfer is not kept");
  feed(L, 103, tr(103, D, PUB, "97"));
  d = fig(L).did;
  assert.equal(d[2].tokens, 90, "both recipients' tokens now sent to an exchange");
  assert.equal(d[4].tokens, 0);
  assert.equal(d[0].tokens, 60, "held unchanged");
  assert.equal(st.db.prepare("SELECT count(*) n FROM lg_pending").get().n, 0);
  assert.equal(st.db.prepare("SELECT kind FROM lg_addr WHERE a = ?").get(D).kind, "deposit");
  feed(L, 104, tr(104, R1, D, "10"));
  assert.equal(fig(L).did[2].tokens, 100, "and later transfers to it count as exchange at once");
  assert.ok(fig(L).genesis.to_venues_24h === 10, "the 24 hours to exchanges count only what was sent to a known exchange at the time");
  // learned within one batch: the pending transfer and the forwarding in the same range
  const { L: L2 } = ledger();
  feed(L2, 100, tr(100, ZERO, DIST, "1000"));
  feed(L2, 101, tr(101, DIST, R1, "100"), tr(101, R1, D, "40"), tr(101, D, PUB, "40"));
  assert.equal(fig(L2).did[2].tokens, 40);
});

test("a claim paid straight into a vesting contract credits the contract, as the reader does", () => {
  const { L } = ledger();
  feed(L, 100, tr(100, ZERO, DIST, "1000"));
  feed(L, 101, tr(101, DIST, VEST, "300"), tr(101, DIST, OWNER, "200"));
  let f = fig(L);
  assert.equal(f.genesis.recipients, 2);
  assert.equal(f.did[0].tokens, 500, "both held: the contract is its own recipient");
  feed(L, 102, tr(102, OWNER, VEST, "150"));
  f = fig(L);
  assert.equal(f.did[1].tokens, 150, "locked only when a recipient sends to a vesting contract it owns");
  const { L: L2 } = ledger();
  feed(L2, 100, tr(100, ZERO, DIST, "1000"));
  feed(L2, 101, tr(101, DIST, A(5), "10"));
  feed(L2, 102, tr(102, A(5), VEST, "10"));
  assert.equal(fig(L2).did[4].tokens, 10, "someone else's vesting contract is elsewhere");
});

test("a burn, a transfer to oneself, a pool, and the balances before the flows count", () => {
  const { L } = ledger({ ...CFG, burn: [A("b5")] });
  const R = A(21), H = A(22);
  feed(L, 50, tr(50, ZERO, H, "5000"), tr(50, H, R, "2"));      // before flows_from: balances only
  let f = fig(L);
  assert.equal(f.holders.count, 2);
  assert.equal(f.genesis.tokens, 0); assert.equal(f.genesis.recipients, 0);
  feed(L, 100, tr(100, H, DIST, "1000"));
  feed(L, 101, tr(101, DIST, R, "100"));
  feed(L, 102, tr(102, R, R, "60"));
  f = fig(L);
  assert.equal(f.did[0].tokens, 100, "to oneself: sent and received together, nothing moved");
  assert.equal(f.genesis.held, 100);
  feed(L, 103, tr(103, R, POOL, "30"), tr(103, R, DEAD, "10"), tr(103, H, A("b5"), "5"));
  f = fig(L, 1774920000 + 103 * 12);
  // 40 of the claim moved (100 sent, 60 of it to itself), spread over where the 100 went: 30 to a pool, 70 elsewhere
  // (the 60 to itself and the 10 burned)
  assert.ok(Math.abs(f.did[3].tokens - 12) < 1e-12); assert.ok(Math.abs(f.did[4].tokens - 28) < 1e-12);
  assert.equal(f.burn.tokens, 15); assert.equal(f.burn.transfers, 2);
  assert.deepEqual(f.burn.from, [A(21), A(22)].sort());
  assert.equal(f.genesis.to_venues_24h, 30);
  // holders: H, R, the distributor, the pool; never the burn addresses or zero
  assert.equal(f.holders.count, 4);
  assert.equal(f.holders.bands.reduce((a, b) => a + b.holders, 0), 4);
});

test("holder bands: up to and including each top; a millionth of a token is not a holder", () => {
  const { L } = ledger();
  feed(L, 100, tr(100, ZERO, A(31), "1"), tr(100, ZERO, A(32), "1.000000000000000001"), tr(100, ZERO, A(33), "0.000001"), tr(100, ZERO, A(34), "0.000001000000000001"));
  const h = fig(L).holders;
  assert.equal(h.count, 3);
  assert.deepEqual(h.bands.slice(0, 2).map((b) => b.holders), [2, 1]);
});

test("ranges: a gap throws, a range read again changes nothing, a failed batch rolls back memory and storage", () => {
  const { L, st } = ledger();
  feed(L, 100, tr(100, ZERO, DIST, "1000"));
  feed(L, 101, tr(101, DIST, A(41), "10"));
  assert.throws(() => L.apply({ from: 103, to: 104, transfers: [] }), LedgerGap);
  const before = JSON.stringify(fig(L));
  assert.equal(L.apply({ from: 100, to: 101, transfers: [tr(101, DIST, A(41), "10")] }), 0, "already applied");
  assert.equal(L.apply({ from: 101, to: 102, transfers: [tr(101, DIST, A(41), "10"), tr(102, DIST, A(42), "5")] }), 1, "only the new block");
  assert.equal(fig(L).genesis.claimed, 15);
  const flush = L.flush;
  L.flush = () => { throw new Error("evicted mid-batch"); };
  const was = JSON.stringify(fig(L));
  assert.throws(() => feed(L, 103, tr(103, DIST, A(43), "7")), /evicted/);
  L.flush = flush;
  assert.equal(L.cursor, 102);
  assert.equal(JSON.stringify(fig(L)), was, "the memory is what storage holds");
  assert.equal(st.db.prepare("SELECT count(*) n FROM lg_addr WHERE a = ?").get(A(43)).n, 0);
  feed(L, 103, tr(103, DIST, A(43), "7"));
  assert.equal(fig(L).genesis.recipients, 3);
  assert.notEqual(before, JSON.stringify(fig(L)));
});

test("a restart keeps everything (the median rebuilt from the claims' index); another token starts empty", () => {
  const st = sqlStorage();
  const { L } = ledger(CFG, st);
  feed(L, 100, tr(100, ZERO, DIST, "1000"));
  feed(L, 101, tr(101, DIST, A(51), "3"), tr(101, DIST, A(52), "8"), tr(101, DIST, A(53), "1"), tr(101, DIST, A(54), "20"));
  feed(L, 102, tr(102, A(54), SPOT, "20"));
  const f = JSON.stringify(fig(L));
  assert.equal(fig(L).genesis.median, 5.5);
  const L2 = new Ledger(st, CFG);
  assert.equal(JSON.stringify(fig(L2)), f);
  assert.equal(L2.cursor, 102);
  feed(L2, 103, tr(103, DIST, A(55), "2"));
  assert.equal(fig(L2).genesis.median, 3);
  const L3 = new Ledger(st, { ...CFG, key: "another" });
  assert.equal(L3.cursor, null);
  assert.equal(fig(L3).genesis.recipients, 0);
  assert.equal(st.db.prepare("SELECT count(*) n FROM lg_addr").get().n, 0);
});

test("to exchanges and DEXs over 24 hours: the minutes later than the as-of minute less 1,440", () => {
  const { L } = ledger();
  const t0 = 1774920000;
  feed(L, 100, tr(100, ZERO, DIST, "1000"));
  feed(L, 101, tr(101, DIST, A(61), "100", t0));
  feed(L, 102, tr(102, A(61), SPOT, "5", t0 + 60));
  feed(L, 103, tr(103, A(61), POOL, "7", t0 + 3600));
  assert.equal(fig(L, t0 + 60 + 86400).genesis.to_venues_24h, 7, "the minute exactly a day back is out");
  assert.equal(fig(L, t0 + 60 + 86399).genesis.to_venues_24h, 12);
});

test("agreement: EDGE's first day, relay against the rehearsal reader (unrounded), every figure", { timeout: 120000 }, () => {
  const fx = loadFixture(path.join(HERE, "..", "relay", "fixtures", "ledger", "edge.json.gz"));
  const I = fx.inputs, base = fx.bases.find((b) => b.as_of === "2026-04-01T00:00Z");
  const cfg = { key: "edge", decimals: I.decimals, distributor: I.distributor, exclude: I.exclude, exchange: I.exchange, published: I.published,
    pools: I.pools, vesting: I.vesting, burn: I.burn, flows_from: I.flows_from, supply: I.supply };
  const st = sqlStorage();
  let L = new Ledger(st, cfg), n = 0, restarted = false;
  const half = fx.list[Math.floor(fx.list.findIndex((t) => t.block > base.block) / 2)].block;
  for (const r of ranges(fx.list, 0, base.block, 3000, fx.list[0].block)) {
    L.apply(r); n++;
    // evicted half way: a new object on the same storage carries on from its cursor
    if (!restarted && L.cursor >= half) { L = new Ledger(st, cfg); restarted = true; }
  }
  assert.equal(L.cursor, base.block);
  const x = L.exact(base.as_of_ts), R = base, bad = [];
  const near = (a, b, what) => { if (!(Math.abs(a - b) <= 0.001 + 1e-12 * Math.abs(b))) bad.push(`${what}: relay ${a}, reader ${b}`); };
  const same = (a, b, what) => { if (a !== b) bad.push(`${what}: relay ${a}, reader ${b}`); };
  const ratio = (a, b, what) => { if (!(a === b || Math.abs(a - b) <= 1e-12)) bad.push(`${what}: relay ${a}, reader ${b}`); };
  for (const k of ["tokens", "claimed", "held", "median", "to_venues_24h"]) near(x.genesis[k], R.genesis[k], `genesis.${k}`);
  for (const k of ["recipients", "exited"]) same(x.genesis[k], R.genesis[k], `genesis.${k}`);
  for (const k of ["share", "held_share", "exited_share", "to_venues_share"]) ratio(x.genesis[k], R.genesis[k], `genesis.${k}`);
  x.did.forEach((r, j) => { same(r.key, R.did.rows[j].key, "did key"); near(r.tokens, R.did.rows[j].tokens, `did.${r.key}`); ratio(r.share, R.did.rows[j].share, `did.${r.key} share`); });
  x.bands.forEach((r, j) => {
    const b = R.bands.rows[j];
    same(r.label, b.label, "band label"); same(r.recipients, b.recipients, `${r.label} recipients`); near(r.tokens, b.tokens, `${r.label} tokens`);
    ratio(r.share, b.share, `${r.label} share`); ratio(r.held_share, b.held_share, `${r.label} still held`);
  });
  same(x.holders.count, R.holders.count, "holders");
  x.holders.bands.forEach((r, j) => {
    const b = R.holders.bands[j];
    same(r.label, b.label, "holder band label"); same(r.holders, b.holders, `${r.label} holders`); near(r.tokens, b.tokens, `${r.label} tokens`);
  });
  near(x.burn.tokens, R.burn.tokens, "burned"); same(x.burn.transfers, R.burn.transfers, "burns");
  // rule (b): the same deposit addresses learned
  const learned = st.db.prepare("SELECT a FROM lg_addr WHERE kind = 'deposit' ORDER BY a").all().map((r) => r.a);
  assert.deepEqual(learned, [...R.deposit_learned].sort());
  assert.deepEqual(bad, []);
  assert.equal(x.genesis.recipients, 92328); assert.equal(x.genesis.exited, 65094); assert.equal(x.holders.count, 28697);
  assert.ok(n > 60);
});
