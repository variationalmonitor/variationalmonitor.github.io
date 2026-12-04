// The lists the ledger's figures depend on (the coordinator's rule of 4 Dec 2026): while one is absent, the parts that
// need it are null, never 0; when one arrives or grows late (the operator edits the launch facts), the ledger re-files what
// already went to its new addresses and every figure, list, hourly point, wallet row, movement and minute equals a run
// that had it from the first block: a DEX pool named an hour and more after tokens reached it, an exchange's contract, a
// vesting contract, a distributor payment that was no claim, a burn address. Through the ledger and through the relay
// object, whose launch facts are edited in OPS. No live endpoint is called.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Ledger, ZERO, DEAD } from "../relay/ledger.js";
import { Rpc } from "../relay/chain.js";
import { Relay, factsOf } from "../relay/worker.js";
import { sqlStorage } from "./relay-sql.mjs";
import { recordedChain } from "./relay-stub.mjs";

const ONE = 10n ** 18n, A = (n) => "0x" + String(n).padStart(40, "0");
const DIST = A("d15"), PUB = A("b0b"), P = A("9001"), V = A("7e57"), E = A("e8c"), D = A("de9"), X = A("5eee9"), B = A("b0e"), R = (i) => A(100 + i), W = (i) => A(200 + i);
const H0 = 493033;                                                       // 2026-03-31 01:00 UTC, in hours
const FULL = { exclude: [X], exchange: [E], pools: [P], vesting: { [V]: R(3) }, burn: [B] };
const EMPTY = { exclude: [], exchange: [], pools: [], vesting: {}, burn: [] };
const cfg = (lists) => ({ key: "t", decimals: 18, distributor: DIST, published: [PUB], flows_from: 10, supply: 1e9, ...lists });
const KINDS = Object.fromEntries([P, V, E, DIST].map((a) => [a, { kind: "contract" }]));

/** Thirty hours of a launch: funding, claims (one to X, a sweep target), recipients selling into P, locking in V (its
 *  owner R3) and others sending to it, an exchange contract, a deposit address that forwards to a published address, an
 *  address that sends into P before it claims, burns to B, a transfer to oneself, buys out of P. */
function timeline() {
  const out = [];
  let block = 10;
  const at = (h, m, from, to, tokens) => out.push({ block: block++, index: 0, ts: (H0 + h) * 3600 + m * 60, from, to, amount: BigInt(Math.round(tokens * 100)) * ONE / 100n, tx: null });
  at(-1, 5, ZERO, W(1), 500);
  at(0, 1, ZERO, DIST, 10000);
  for (let i = 1; i <= 12; i++) at(0, 2 + i, DIST, R(i), 40 + i * 17.5);
  at(0, 20, DIST, X, 300);
  at(1, 1, R(1), P, 30); at(1, 2, R(2), P, 50); at(1, 3, R(3), V, 40); at(1, 4, R(4), V, 10); at(1, 5, R(5), E, 20); at(1, 6, R(6), D, 25);
  at(1, 7, W(1), P, 100); at(1, 8, R(7), B, 5); at(1, 9, X, P, 50); at(1, 10, R(8), W(2), 10); at(1, 50, X, B, 1);
  at(2, 1, D, PUB, 25); at(2, 2, P, R(9), 20); at(2, 3, DIST, W(1), 70); at(2, 4, R(10), R(10), 5); at(2, 5, B, W(3), 2);
  for (let h = 3; h <= 29; h += 2) { at(h, 1, R(1), P, 1.5); at(h, 2, P, W(3), 0.7); at(h, 3, R(3), V, 0.4); at(h, 4, R(11), B, 0.3); at(h, 5, R(2), E, 0.9); }
  at(6, 7, X, W(4), 100); at(7, 8, W(1), P, 10); at(9, 9, R(12), V, 2); at(12, 10, R(6), D, 3); at(13, 11, D, PUB, 3);
  at(29, 59, R(4), P, 1);
  return out;
}

function run(lists, { late = null, lateAt = null } = {}) {
  const st = sqlStorage(), L = new Ledger(st, cfg(lists));
  L.setKinds(KINDS);
  for (const t of timeline()) {
    if (late && lateAt !== null && t.ts >= lateAt && !run.done) { L.setLists(late); run.done = true; }
    L.apply({ from: L.cursor === null ? t.block : L.cursor + 1, to: t.block, ts: t.ts, transfers: [t] });
  }
  run.done = false;
  return { L, st };
}

function same(a, b, now) {
  const pick = (L, st) => ({
    exact: L.exact(now), lists: L.listsExact(now), wire: L.wire(now), lists_wire: L.lists(now), series: L.seriesWire(now),
    hours: L.hours(now).map(({ wallets, ...x }) => x),
    wallets: [...Array.from({ length: 13 }, (_, i) => R(i)), W(1), W(2), W(3), W(4), X, D, B, P, V, E].map((x) => L.walletRow(x)),
    vmin: [...L.vmin.entries()].sort((x, y) => x[0] - y[0]),
    pending: st.db.prepare("SELECT dest, sender, amount FROM lg_pending ORDER BY dest, sender, amount").all().map((r) => ({ ...r })),
    xfer: st.db.prepare("SELECT a, block, idx, other, amount, kind, c, rc, ts FROM lg_xfer ORDER BY a, block, idx").all().map((r) => ({ ...r })),
    hist: st.db.prepare("SELECT a, h, bal, claimed, kept FROM lg_hist ORDER BY a, h").all().map((r) => ({ ...r })),
    burns: L.burnList.map(({ usd, ...x }) => x),
  });
  const x = pick(a.L, a.st), y = pick(b.L, b.st);
  for (const k of Object.keys(x)) assert.deepEqual(y[k], x[k], k);
}

const END = (H0 + 31) * 3600;

test("while a list is absent the parts that need it are null, never 0; given empty, they are figures", () => {
  const { L } = run({ ...EMPTY, exclude: undefined, vesting: undefined });
  const w = L.wire(END);
  assert.equal(w.genesis, null); assert.equal(w.did, null); assert.equal(w.bands, null);
  assert.equal(L.lists(END).recipients, null);
  // (the series runs from the first claim's hour: without `exclude` the whole series is unknown, round 3)
  assert.equal(L.seriesWire(END), null);
  assert.equal(w.holders.at_launch, null); assert.equal(w.holders.since_launch, null);
  assert.equal(L.walletRow(R(1)).row[1], null, "received is unknown without exclude, not 0 (the reviewer's item 5)");
  assert.ok(w.holders.count > 0, "holders need neither");
  assert.equal(w.burn.tokens, 0, "the burn needs neither (given empty: nothing went to 0x…dead)");
  const v = run({ ...EMPTY, vesting: undefined }).L.wire(END);
  assert.ok(v.genesis.claimed > 0);
  for (const k of ["held", "held_share", "exited", "exited_share"]) assert.equal(v.genesis[k], null, k);
  assert.ok(v.did.rows[0].tokens > 0, "held in the wallet needs no list");
  assert.deepEqual(v.did.rows.slice(1).map((r) => r.tokens), [null, null, null, null]);
  assert.ok(v.bands.rows.every((b) => b.held_share === null));
  const p = run({ ...EMPTY, pools: undefined }), pw = p.L.wire(END);
  assert.equal(pw.genesis.to_venues_24h, null); assert.ok(pw.genesis.held !== null);
  assert.deepEqual(pw.did.rows.map((r) => r.tokens === null), [false, false, true, true, true]);
  assert.ok(p.L.lists(END).recipients.every((r) => r.where === null));
  assert.ok(p.L.lists(END).holders.every((r) => r.what === null));
  const nb = run({ ...EMPTY, burn: undefined }).L.wire(END);
  assert.equal(nb.burn, null);
  const nh = run({ ...EMPTY, holders: false }).L;
  assert.equal(nh.wire(END).holders, null); assert.equal(nh.lists(END).holders, null); assert.equal(nh.seriesWire(END).holders, null);
  assert.equal(nh.walletRow(R(1)).row[6], null, "a balance needs the token's first block");
  const ok = run(EMPTY).L.wire(END);
  assert.ok(ok.genesis.held > 0 && ok.genesis.to_venues_24h >= 0 && ok.did.rows.every((r) => r.tokens !== null));
});

for (const [name, key] of [["a DEX pool", "pools"], ["an exchange's contract", "exchange"], ["a vesting contract", "vesting"], ["a payment that was no claim (exclude)", "exclude"], ["a burn address", "burn"]]) {
  test(`${name} named late, after tokens reached it: re-filed, every figure equal to a run that had it from the first block`, () => {
    const full = run(FULL), lists = { ...FULL, [key]: EMPTY[key] };
    const late = run(lists, { late: FULL, lateAt: (H0 + 5) * 3600 });
    same(full, late, END);
  });
}

test("all five named late together, an hour in, and named again (nothing more to do)", () => {
  const full = run(FULL), late = run(EMPTY, { late: FULL, lateAt: (H0 + 1) * 3600 + 30 * 60 });
  same(full, late, END);
  assert.equal(late.L.setLists(FULL).added, 0);
  const off = late.L.setLists({ ...FULL, pools: [] });
  assert.deepEqual(off.dropped, [`pools ${P}`], "taken off a list: still in force, said, until a rebuild");
  same(full, late, END);
});

test("the relay object: a pool the chain cannot tell named in the launch facts after its range was applied, equal to facts that had it", async (t) => {
  t.mock.method(console, "log", () => {});
  const d = JSON.parse(readFileSync(new URL("../relay/fixtures/chain/ethereum-edge.json", import.meta.url), "utf8"));
  const [transfers, dist] = d.calls[0].res.map((x) => x.result);
  const times = Object.fromEntries(d.calls[1].res.map((x) => [x.result.number, x.result.timestamp]));
  const strip = (l) => { const { blockTimestamp, ...rest } = l; return rest; };
  const addr = (topic) => "0x" + topic.slice(-40);
  // the pool: where a recipient's tokens went in the first two blocks, a contract that answers no token0()
  const claimed = new Set();
  let sale = null;
  for (const l of transfers) {
    if (addr(l.topics[1]) === d.distributor) claimed.add(addr(l.topics[2]));
    else if (!sale && claimed.has(addr(l.topics[1]))) sale = l;
  }
  sale = sale || transfers.find((l) => addr(l.topics[1]) !== d.distributor);
  const pool = addr(sale.topics[2]), saleBlock = parseInt(sale.blockNumber, 16);
  const base = { chain: "ethereum", token: d.token, distributor: d.distributor, decimals: 18, from_block: d.from, token_block: d.from, supply: 1e9,
    exclude: [], exchange: [], vesting: {}, burn: [] };
  async function object(pools) {
    const kv = { launch: JSON.stringify({ ...base, pools }) }, store = new Map(), st = sqlStorage();
    const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => 1,
      setAlarm: async () => {}, deleteAlarm: async () => {}, sql: st.sql, transactionSync: st.transactionSync }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
    const r = new Relay(ctx, { TREASURY: "off", OPS: { get: async (k) => (k in kv ? kv[k] : null) } });
    await r.ready;
    r.rpcs.set("ethereum", new Rpc(["https://e.example"], { fetchImpl: recordedChain({ logs: [...transfers, ...dist].map(strip), head: d.to + 2, headTs: 1774960000, times, code: { [pool]: {} }, hashes: {} }) }));
    await r.readOperator(Date.now());
    return { r, kv, st, async tick() { const f = factsOf(r.operator, null); await r.arrange(f, Date.now()); await r.ledgerFacts(f, Date.now()); if (r.token) { r.token.reader.span = r.token.reader.maxSpan = 2; r.token.reader.maxRanges = 1; } await r.pollChain(); } };
  }
  const a = await object([pool]), b = await object([]);
  for (let i = 0; i < 3; i++) await a.tick();
  while (!(b.r.ledger && b.r.ledger.cursor >= saleBlock)) await b.tick();
  assert.ok(b.r.ledger.cursor < d.to, "named before the last block");
  assert.ok(b.r.ledger.exact().did[3].tokens === 0, "until named, nothing went into a pool");
  b.kv.launch = JSON.stringify({ ...base, pools: [pool] });               // the operator names it
  await b.r.readOperator(Date.now());
  while (b.r.ledger.cursor < d.to) await b.tick();
  const now = a.r.ledger.s.ts;
  assert.deepEqual(b.r.ledger.listsExact(now), a.r.ledger.listsExact(now));
  assert.deepEqual(b.r.ledger.exact(now), a.r.ledger.exact(now), "the largest wallets ranked with the lists, then every figure");
  assert.deepEqual(b.r.ledger.seriesWire(now), a.r.ledger.seriesWire(now));
  assert.equal(b.r.ledger.walletRow(addr(sale.topics[1])).row[5].find((m) => m[3] === pool.slice(2))[2], 2, "its movement now reads `pool`");
});

test("an exchange named late: the largest wallets' 7-day change waits until its starting hour is after the re-filing", () => {
  const big = A("b19"), mk = (lists) => {
    const st = sqlStorage(), L = new Ledger(st, cfg(lists));
    L.setKinds({ ...KINDS, [big]: { kind: "wallet" } });
    let block = 10;
    const at = (h, to, tokens, from = ZERO) => { const t = { block: block++, index: 0, ts: (H0 + h) * 3600 + 60, from, to, amount: BigInt(tokens) * ONE, tx: null };
      L.apply({ from: L.cursor === null ? t.block : L.cursor + 1, to: t.block, ts: t.ts, transfers: [t] }); };
    at(0, DIST, 1000); at(0, R(1), 10, DIST);
    for (let h = 1; h <= 200; h++) at(h, h === 3 ? big : W(h % 7), h === 3 ? 500000 : 1);
    return { L, at };
  };
  const late = mk(EMPTY), now = (H0 + 201) * 3600;
  assert.ok(late.L.walletsShare(now).change_7d > 0, "the big wallet arrived nine days back: counted then and now");
  late.L.setLists({ ...EMPTY, exchange: [big] });
  assert.equal(late.L.walletsShare(now).change_7d, null, "named an exchange's: no change given that would show a drop that never happened");
  for (let h = 202; h <= 202 + 7 * 24; h++) late.at(h, W(1), 1);
  assert.ok(late.L.walletsShare((H0 + 203 + 7 * 24) * 3600).change_7d !== null, "a week on, counted the new way at both ends");
});
