// Facts that arrive late (round 3, made strict in round 5 after the second review showed the round-3 kit passed wrong
// figures): seeded histories that exercise every launch fact and list, replayed as the relay drives the ledger with one
// or two facts withheld and given at chosen points, in chosen orders, with evictions between ranges, and checked after
// every range and every fact (not only at the end):
//   1. exactly, every figure a reader is sent (`lg`, `lgl` ranked first as the relay does, `lgs`, every address's wallet
//      row), against a ledger that read the same log from its first block with the facts the live figures were derived
//      with: the old facts while a replay runs (the frozen figures), the new ones after its swap. No null is excused.
//   2. once every fact has arrived and is derived, against the truth (every fact from the token's first block): a figure
//      is the truth's or null, and a null only where a gap the ledger tells covers that figure (COVERS); a list of
//      another length is wrong.
// The histories: the round-3 ones (history()) and the reviewer's harder ones (historyHard(): the excluded address, the
// pool, the vesting contract and the burn address send too; self-transfers; a wallet used as a deposit address by many;
// the exchange's contract sweeping late). Runs on a ledger with or without replays (the round-4 tree re-filed in place:
// tests/relay-late-facts.test.mjs ran on it fails). Not a test file itself.
import * as M from "../relay/ledger.js";
import { sqlStorage } from "./relay-sql.mjs";

const { Ledger } = M;

export const A = (n) => "0x" + n.toString(16).padStart(40, "0");
export const ONE = 10n ** 18n, ZERO = A(0), DEAD = "0x000000000000000000000000000000000000dead";
export const DIST = A(0xd1), PUB = A(0xb1), EXC = A(0xec1), POOL1 = A(0x901), POOL2 = A(0x902), VEST = A(0x7e5), SINK = A(0x5b1), SWEEP = A(0x5ee);
export const WALLETS = Array.from({ length: 10 }, (_, i) => A(0x7000 + i));
const TS0 = 1774900000, TOKEN_BLOCK = 10, END = 150;
export const FACTS = ["token_block", "from_block", "distributor", "exclude", "exchange", "pools", "vesting", "burn", "supply"];
function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }

/** A history: transfers from the token's first block to END, every kind of destination a fact names. */
export function history(seed) {
  const r = rng(seed), pick = (a) => a[Math.floor(r() * a.length)], out = [], bal = new Map();
  const F = 30 + Math.floor(r() * 30);
  let idx = 0;
  const push = (b, f, t, n) => {
    const v = (BigInt(n) * ONE) / 4n;
    if (f !== ZERO) { if ((bal.get(f) || 0n) < v) return; bal.set(f, bal.get(f) - v); }
    bal.set(t, (bal.get(t) || 0n) + v);
    out.push({ block: b, index: idx++, ts: TS0 + b * 1800, from: f, to: t, amount: v, tx: "0x" + (b * 1000 + idx).toString(16) });
  };
  push(TOKEN_BLOCK, ZERO, WALLETS[0], 3000); push(TOKEN_BLOCK, ZERO, WALLETS[1], 2000); push(TOKEN_BLOCK, ZERO, POOL1, 500);
  const dests = [...WALLETS, ...WALLETS, PUB, PUB, EXC, POOL1, POOL2, VEST, SINK, DEAD, ZERO];
  for (let b = TOKEN_BLOCK + 1; b <= END; b++) {
    idx = 0;
    if (b === F - 8 && r() < 0.8) push(b, WALLETS[0], DIST, 1600 + Math.floor(r() * 800));      // funded before the window
    if (b === F + 3 && r() < 0.5) push(b, WALLETS[1], DIST, 400 + Math.floor(r() * 800));       // and inside it
    if (b === F - 4 && r() < 0.3) push(b, DIST, WALLETS[2], 20);                                // a payment before the window
    if (b === F - 6 && r() < 0.5) push(b, WALLETS[1], SINK, 7);                                 // a burn before the window
    if (b === F - 5 && r() < 0.4) push(b, WALLETS[1], PUB, 3);                                  // a whale forwards to an exchange
    const n = Math.floor(r() * 4);
    for (let k = 0; k < n; k++) {
      const x = r(), amt = 1 + Math.floor(r() * 50);
      if (x < 0.3 && b >= F) push(b, DIST, pick([...WALLETS, ...WALLETS, ...WALLETS, SWEEP, VEST]), amt);   // claims, a sweep, a claim into a vesting contract
      else if (x < 0.36) push(b, pick(WALLETS), pick(WALLETS.slice(0, 3)) === WALLETS[0] ? VEST : PUB, amt);  // into vesting (W0 owns it), to an exchange
      else if (x < 0.42) { const w = pick(WALLETS); push(b, w, w, amt); }                       // to oneself
      else if (x < 0.47) push(b, POOL1, pick([...WALLETS, PUB]), amt);                          // a pool pays out (a swap, or to an exchange)
      else if (x < 0.52) push(b, pick(WALLETS), EXC, amt);                                      // into an exchange's own contract
      else if (x < 0.56) push(b, EXC, PUB, amt);                                                // which sweeps to its published address
      else push(b, pick(WALLETS), pick(dests), amt);
    }
  }
  return { list: out, F };
}

/** What the chain tells the ledger each address is (relay/classify.js), whatever the facts say. */
export const KINDS = Object.fromEntries([...WALLETS.map((a) => [a, { kind: "wallet" }]), [PUB, { kind: "wallet" }], [SWEEP, { kind: "wallet" }], [EXC, { kind: "contract" }],
  [POOL1, { kind: "pool" }], [POOL2, { kind: "contract" }], [VEST, { kind: "contract" }], [SINK, { kind: "contract" }], [DIST, { kind: "contract" }]]);

/** The facts, all of them, for history `h`; `have` the names given so far (an absent list is null, as the relay hands it).
 *  The ledger is the token's (round 5: a distributor given late is a fact like the others, not another ledger). */
export function facts(h, have = new Set(FACTS)) {
  const g = (k, v, none = null) => (have.has(k) ? v : none);
  return { decimals: 18, published: [PUB], key: "t", distributor: g("distributor", DIST), supply: g("supply", 10000),
    flows_from: g("from_block", h.F), token_block: g("token_block", TOKEN_BLOCK), holders: have.has("token_block"),
    exclude: g("exclude", [SWEEP]), exchange: g("exchange", [EXC]), pools: g("pools", [POOL2]), vesting: g("vesting", { [VEST]: WALLETS[0] }), burn: g("burn", [SINK]) };
}
/** The facts that classify a transfer (a change replays the log); the others (token_block, supply) are read at once. */
export const CLASSIFY = ["from_block", "distributor", "exclude", "exchange", "pools", "vesting", "burn"];
const READ = FACTS.filter((f) => !CLASSIFY.includes(f));

/** The relay's startOf(): the ledger's first block from the facts, else `fallback` (the chain reader's first range). */
const startOf = (f, fallback) => (Number.isInteger(f.token_block) ? Math.min(f.token_block, f.flows_from ?? Infinity) : Number.isInteger(f.flows_from) ? f.flows_from : fallback);

/** Ranges of whole blocks from `first` to END (sizes from `r`). */
function ranges(list, r, first) {
  const out = [];
  let from = first, i = list.findIndex((t) => t.block >= first);
  if (i < 0) i = list.length;
  while (from <= END) {
    const to = Math.min(END, from + Math.floor(r() * 25));
    let j = i;
    while (j < list.length && list[j].block <= to) j++;
    out.push({ from, to, ts: TS0 + to * 1800, transfers: list.slice(i, j) });
    i = j; from = to + 1;
  }
  return out;
}

const jsonable = (x) => JSON.parse(JSON.stringify(x, (k, v) => (typeof v === "bigint" ? `${v}n` : v)));
export const ADDRS = [...WALLETS, DIST, PUB, EXC, POOL1, POOL2, VEST, SINK, SWEEP];
export function walletViews(L) {
  return {
    wallets: Object.fromEntries(ADDRS.map(a => [a, L.walletRow(a)])),
    genesisWallets: Object.fromEntries(ADDRS.map(a => [a, L.walletRow(a, "genesis")])),
  };
}
/** Everything a reader is sent from this ledger, as the relay sends it: the lists ranked first (they rank the largest
 *  wallets, whose share `lg` carries), then `lg`, `lgs`, and every address's wallet row. */
export function view(L) {
  const now = L.s.ts, lgl = L.lists(now);
  return jsonable({ lg: L.wire(now), lgl, lgs: L.seriesWire(now), ...walletViews(L) });
}

/** Check 1: every leaf equal, nulls included ([path, got, expected]). */
export function exact(want, got) {
  const out = [];
  const walk = (a, c, p) => {
    if (c === null || c === undefined || a === null || a === undefined || typeof c !== "object" || typeof a !== "object") {
      if (JSON.stringify(a ?? null) !== JSON.stringify(c ?? null)) out.push([p, JSON.stringify(c ?? null).slice(0, 80), JSON.stringify(a ?? null).slice(0, 80)]);
      return;
    }
    if (Array.isArray(c) !== Array.isArray(a) || (Array.isArray(c) && c.length !== a.length)) { out.push([`${p}.length`, c.length, a.length]); return; }
    for (const k of new Set([...Object.keys(c), ...Object.keys(a)])) walk(a[k], c[k], `${p}.${k}`);
  };
  walk(want, got, "");
  return out;
}

/** Which figures each gap the ledger tells may leave null (check 2). */
export const COVERS = {
  token_block: [/^\.lg\.holders/, /^\.lg\.burn/, /^\.lg\.genesis\.(tokens|share)$/, /^\.lg\.bands\.rows\.\d+\.share$/, /^\.lgl\.holders/, /^\.lgl\.recipients\.\d+\.share$/, /^\.lgs\.(holders|joined|left|wallets|claimed_share|held_share)/, /^\.wallets\.[^.]+(\.row\.6)?$/],
  from_block: [/^\.lg\.(genesis|did|bands)/, /^\.lgl\.(recipients|claims)/, /^\.lgs/, /^\.lg\.holders\.(change_24h|since_launch|at_launch|wallets_top)/, /^\.lgl\.wallets/, /^\.wallets\.[^.]+(\.(row\.[0-5]|recipients|moves))?/],
  "first block": [/./],
};
// These new Genesis fields require balances from the token's first block. Payout counts, amounts,
// ranks, and amount bands still have to match the reference exactly when that earlier block is missing.
const GENESIS_BALANCE_FIELDS = [
  /^\.lg\.genesis_distribution\.genesis\.(tokens|share|held|held_share|exited|exited_share|to_venues_24h|to_venues_share)$/,
  /^\.lg\.genesis_distribution\.(did|bands\.rows\.\d+\.held_share)$/,
  /^\.lgl\.genesis_recipients\.rows\.\d+\.(held|held_share|change_24h|exited|where)$/,
  /^\.lgs\.genesis_(hours|held|released)(_[1-3])?$/,
];
const GENESIS_WALLET = /^\.genesisWallets\.0x[a-f0-9]{40}$/;
const GENESIS_WALLET_LINEAGE = /^\.genesisWallets\.0x[a-f0-9]{40}\.(?:genesis|row\.[234])$/;
const GENESIS_WALLET_RECEIPT = /^\.genesisWallets\.0x[a-f0-9]{40}\.(?:recipients|row\.[01])$/;
const GENESIS_WALLET_MOVES = /^\.genesisWallets\.0x[a-f0-9]{40}\.row\.5$/;
const GENESIS_WALLET_BALANCE = /^\.genesisWallets\.0x[a-f0-9]{40}\.row\.6$/;
/** Check 2: against the truth, a figure equal or null, a null only where a told gap covers it; a list of another length
 *  is wrong unless it is empty where a told gap covers it. {wrong, unexplained}. */
export function covered(truth, got, gaps) {
  const wrong = [], unexplained = [], allowed = gaps.flatMap((g) => COVERS[g] || []);
  // a row that says "claimed nothing, balance unknown" where the truth has none is no figure (the round-3 reviewer's rule)
  for (const key of ["wallets", "genesisWallets"]) {
    for (const [a, w] of Object.entries(got?.[key] || {})) {
      if (w && truth[key]?.[a] === null && w.row[0] === null && w.row[6] === null && !(w.row[1] > 0)) got[key][a] = null;
    }
  }
  const walk = (a, c, p) => {
    const tokenGap = gaps.includes("token_block"), payoutGap = gaps.includes("from_block");
    const missingBalance = tokenGap && (GENESIS_BALANCE_FIELDS.some(re => re.test(p)) || GENESIS_WALLET_BALANCE.test(p));
    const missingPayout = payoutGap && (p === ".lg.genesis_distribution" || p === ".lgl.genesis_recipients" || GENESIS_WALLET_RECEIPT.test(p));
    if ((tokenGap || payoutGap) && GENESIS_WALLET_MOVES.test(p)) {
      if (!Array.isArray(c) || c.length) wrong.push([p, c, []]);
      return;
    }
    if ((tokenGap || payoutGap) && GENESIS_WALLET.test(p) && c == null && a?.row[0] == null) return;
    if (missingBalance || missingPayout || ((tokenGap || payoutGap) && GENESIS_WALLET_LINEAGE.test(p))) {
      if (c !== null && c !== undefined) wrong.push([p, c, null]);
      return;
    }
    if (c === null || c === undefined) { if (a !== null && a !== undefined && !allowed.some((re) => re.test(p))) unexplained.push(p); return; }
    if (typeof c !== "object") { if (a !== c) wrong.push([p, c, a]); return; }
    if (a === null || typeof a !== "object") { wrong.push([p, JSON.stringify(c).slice(0, 60), a]); return; }
    if (Array.isArray(c) && Array.isArray(a) && c.length !== a.length) { if (!(c.length === 0 && allowed.some((re) => re.test(p)))) wrong.push([`${p}.length`, c.length, a.length]); return; }
    for (const k of new Set([...Object.keys(c), ...Object.keys(a)])) walk(a[k], c[k], `${p}.${k}`);
  };
  walk(truth, got, "");
  return { wrong, unexplained };
}

/** A ledger that reads `list` from block `first` with the facts `cfg` from the start, brought forward on demand. */
class Reference {
  constructor(list, first, cfg) { this.list = list; this.first = first; this.L = new Ledger(sqlStorage(), { ...cfg }); this.L.setKinds(KINDS); }
  /** Its view at `block` (never behind where it stands), with the read-at-once facts of `cfg`. */
  at(block, cfg) {
    const L = this.L, from = L.cursor === null ? this.first : L.cursor + 1;
    if (block >= from) L.apply({ from, to: block, ts: TS0 + block * 1800, transfers: this.list.filter((t) => t.block >= from && t.block <= block) });
    if (L.cursor !== block) throw new Error(`the reference stands at ${L.cursor}, asked for ${block}`);
    L.setLists({ ...cfg }); L.cfg.supply = cfg.supply;
    return view(L);
  }
}

/** One order: `steps` [[fact, point], ...] (points are range indexes: 0 before the first, n after the last), the rest
 *  given from the start, driven as the relay drives it (relay/worker.js ledgerFacts(), feedLedger(), deriveFromLog()):
 *  a fact reaches the ledger through setLists() (the supply through its configuration); one that classifies answers
 *  {replay: true} and a Replay derives the other generation from the log a few transfers at a time between ranges,
 *  while the live ledger logs each range with its figures frozen, then swaps; an eviction now and then reopens the
 *  ledger and resumes the replay on the same storage. Checked after every range and every fact. Returns the first
 *  failure ({at, check, wrong, unexplained, gaps, step}) or null; `stats` counts the checks and the replays. */
export function run(h, seed, steps, stats = {}) {
  const r = rng(seed * 31 + steps.length * 7 + steps.map(([f, p]) => FACTS.indexOf(f) * 13 + p).reduce((a, b) => a + b, 0));
  const have = new Set(FACTS.filter((f) => !steps.some(([s]) => s === f)));
  const st = sqlStorage();
  let cfg = facts(h, have), L = new Ledger(st, cfg);
  L.setKinds(KINDS);
  // the facts the live figures were derived with, and the replay running (with the facts it derives with)
  let derived = new Set(CLASSIFY.filter((f) => have.has(f))), rp = null, rpHave = null;
  const lookback = h.F - 3 - Math.floor(r() * 10);
  let plan = ranges(h.list, rng(seed * 7 + 2), startOf(cfg, lookback)), k = 0, first = null;
  const refs = new Map();
  const ref = (cls) => {
    const key = [...cls].sort().join(",");
    if (!refs.has(key)) refs.set(key, new Reference(h.list, first, facts(h, new Set([...cls, ...READ]))));
    return refs.get(key);
  };
  let truth = null;
  const check = (step) => {
    stats.checks = (stats.checks || 0) + 1;
    if (L.s.cursor === null) {
      // nothing derived yet: nothing to send
      const w = L.wire();
      return w === null ? null : { at: null, check: 1, wrong: [["lg", "a figure", "null"]], unexplained: [], gaps: [], step };
    }
    // frozen while a replay runs: the figures stay at the block they stood at when it began
    if (rp && L.s.cursor !== rp.frozen) return { at: L.s.cursor, check: 1, wrong: [["the frozen block", L.s.cursor, rp.frozen]], unexplained: [], gaps: [], step };
    if (!rp && L.s.cursor !== L.cursor) return { at: L.s.cursor, check: 1, wrong: [["the figures' block", L.s.cursor, L.cursor]], unexplained: [], gaps: [], step };
    const now = new Set([...derived, ...READ.filter((f) => have.has(f))]);
    const want = ref(derived).at(L.s.cursor, facts(h, now)), got = view(L);
    const w = exact(want, got);
    if (w.length) return { at: L.s.cursor, check: 1, wrong: w, unexplained: [], gaps: L.covered().gaps.map((g) => g.fact), step };
    if (have.size === FACTS.length && derived.size === CLASSIFY.length && !rp) {
      if (!truth) { truth = new Reference(h.list, TOKEN_BLOCK, facts(h)); }
      const gaps = L.covered().gaps.map((g) => g.fact), c = covered(truth.at(L.s.cursor, facts(h)), view(L), gaps);
      if (c.wrong.length || c.unexplained.length) return { at: L.s.cursor, check: 2, ...c, gaps, step };
    }
    return null;
  };
  const arrive = (point, last = false) => {
    for (const [f, p0] of steps) {
      const p = Math.min(p0, plan.length);
      if (p !== point || (last && have.has(f))) continue;
      have.add(f);
      cfg = facts(h, have); L.cfg.supply = cfg.supply;
      const res = L.setLists({ ...cfg }) || {};
      if (res.replay) {
        // the facts it derives with: a running replay for the same ones carries on, else it begins again
        const want = CLASSIFY.filter((x) => have.has(x)).join();
        if (!rp || rp.want !== want) { const frozen = rp ? rp.frozen : L.s.cursor; rp = new M.Replay(st, cfg); rp.want = want; rp.frozen = frozen; rpHave = new Set(have); stats.replays = (stats.replays || 0) + 1; }
      } else {
        derived = new Set(CLASSIFY.filter((x) => have.has(x)));
        if (rp) rp = null;
      }
      const bad = check(`${f} arrived`);
      if (bad) return bad;
    }
    return null;
  };
  const tick = () => {
    if (rp) {
      if (rp.step(Infinity, 1 + Math.floor(r() * 8), 1 + Math.floor(r() * 2))) {
        rp.swap(L); L = new Ledger(st, cfg); derived = new Set(CLASSIFY.filter((x) => rpHave.has(x))); rp = null;
        stats.swaps = (stats.swaps || 0) + 1;
      }
    } else if (L.s.cursor !== L.cursor && L.catchUp) L.catchUp(Infinity);
  };
  let bad = arrive(0);
  if (bad) return bad;
  // before anything is applied the facts move the ledger's start (the relay's ledgerFacts() does)
  if (L.cursor === null) plan = ranges(h.list, rng(seed * 7 + 2), startOf(cfg, lookback));
  first = plan.length ? plan[0].from : null;
  for (k = 0; k < plan.length; k++) {
    if (k > 0 && (bad = arrive(k))) return bad;
    L.apply({ ...plan[k], derive: !rp });
    tick();
    if ((bad = check(`range ${k}`))) return bad;
    if (r() < 0.15) {
      // an eviction: the ledger opened with the facts as they stand, a replay resumed from its own saved state
      L = new Ledger(st, cfg);
      if (rp) {
        // (round 6: the generation record decides; a replay for the same facts must resume, not begin again)
        const { want, frozen } = rp; rp = new M.Replay(st, cfg); rp.want = want; rp.frozen = frozen;
        if (M.genRecord && !rp.resumed) return { at: L.s.cursor, check: 0, wrong: [["the replay after an eviction", "begun again", "resumed"]], unexplained: [], gaps: [], step: `eviction after range ${k}` };
      }
      if ((bad = check(`eviction after range ${k}`))) return bad;
    }
  }
  k = plan.length;
  if ((bad = arrive(plan.length, true))) return bad;
  // the chain quiet, the ticks carry on until a replay has swapped
  for (let i = 0; rp && i < 10000; i++) { tick(); if ((bad = check("a quiet tick"))) return bad; }
  return rp ? { at: L.s.cursor, check: 0, wrong: [["replay", "never swapped", ""]], unexplained: [], gaps: [], step: "end" } : null;
}

/** The orders to try for a history with `n` ranges: each fact alone at each of `points`, and each pair at each two of
 *  them, both orders. */
export function orders(points, pairs = true) {
  const out = [];
  for (const f of FACTS) for (const p of points) out.push([[f, p]]);
  if (!pairs) return out;
  for (let i = 0; i < FACTS.length; i++) for (let j = 0; j < FACTS.length; j++) {
    if (i === j) continue;
    for (const p of points) for (const q of points) if (p <= q) out.push([[FACTS[i], p], [FACTS[j], q]]);
  }
  return out;
}
export const rangesOf = (h, seed, first) => ranges(h.list, rng(seed * 7 + 2), first);

/** The reviewer's harder histories (round 5, second review: scratchpad review5/p2/hard_histories.mjs history2(), kept
 *  as written): the excluded address sends on and takes the distributor's first payment or its last twenty; the named
 *  pool and the vesting contract pay out; the burn address sends, and in some histories receives and passes on the same
 *  amount before the window; the exchange's contract sweeps late in half of them; the distributor pays a published
 *  address, the exchange's contract, a pool, the burn address; recipients send back; withdrawals; transfers of nothing;
 *  one wallet used as a deposit address by many. */
export function historyHard(seed) {
  const r = rng(seed * 2654435761 % 4294967296), pick = (a) => a[Math.floor(r() * a.length)], out = [], bal = new Map();
  const F = 30 + Math.floor(r() * 25);
  const flavour = { sweepFirst: r() < 0.4, sweepLast: r() < 0.3, excLate: r() < 0.5, sinkNetZero: r() < 0.4, depositWallet: r() < 0.6 };
  let idx = 0;
  const push = (b, f, t, quarters) => {
    const v = (BigInt(quarters) * ONE) / 4n;
    if (f !== ZERO) { if ((bal.get(f) || 0n) < v) return false; bal.set(f, (bal.get(f) || 0n) - v); }
    bal.set(t, (bal.get(t) || 0n) + v);
    out.push({ block: b, index: idx++, ts: TS0 + b * 1800, from: f, to: t, amount: v, tx: "0x" + (b * 1000 + idx).toString(16) });
    return true;
  };
  const W = WALLETS, Wd = W[9];
  push(TOKEN_BLOCK, ZERO, W[0], 12000); push(TOKEN_BLOCK, ZERO, W[1], 8000); push(TOKEN_BLOCK, ZERO, POOL1, 2000); push(TOKEN_BLOCK, ZERO, POOL2, 1200);
  const anyDest = [...W, ...W, PUB, PUB, EXC, POOL1, POOL2, VEST, SINK, DEAD, ZERO, DIST, SWEEP];
  for (let b = TOKEN_BLOCK + 1; b <= END; b++) {
    idx = 0;
    if (b === F - 8) push(b, W[0], DIST, 7000 + Math.floor(r() * 2000));
    if (b === F + 3 && r() < 0.5) push(b, W[1], DIST, 1500 + Math.floor(r() * 1500));
    if (b === F - 4 && r() < 0.4) push(b, DIST, W[2], 80);
    if (b === F - 6 && r() < 0.6) push(b, W[1], SINK, 28);
    if (b === F - 5 && flavour.sinkNetZero) push(b, SINK, DEAD, 28);
    if (b === F - 5 && r() < 0.5) push(b, W[1], PUB, 12);
    if (b === F && flavour.sweepFirst) push(b, DIST, SWEEP, 40);
    if (b >= END - 10 && flavour.sweepLast) for (let k = 0; k < 2; k++) push(b, DIST, SWEEP, 4);
    const n = Math.floor(r() * 5);
    for (let k = 0; k < n; k++) {
      const x = r(), amt = Math.floor(r() * 200);
      if (x < 0.26 && b >= F) push(b, DIST, pick([...W, ...W, ...W, SWEEP, VEST, PUB, EXC, POOL2, SINK]), 4 + amt);
      else if (x < 0.31) push(b, pick(W), pick(W.slice(0, 3)) === W[0] ? VEST : PUB, amt);
      else if (x < 0.36) { const w = pick([...W, SWEEP]); push(b, w, w, amt); }
      else if (x < 0.41) push(b, pick([POOL1, POOL2]), pick([...W, PUB]), amt);
      else if (x < 0.47) push(b, pick(W), EXC, amt);
      else if (x < 0.51) { if (!flavour.excLate || b > END - 40) push(b, EXC, PUB, amt); }
      else if (x < 0.56) push(b, SWEEP, pick([...W, PUB, POOL1, POOL2, EXC, VEST, SINK]), amt);
      else if (x < 0.59) push(b, VEST, pick([W[0], W[0], PUB, W[4]]), amt);
      else if (x < 0.61) push(b, SINK, pick([W[3], DEAD]), amt);
      else if (x < 0.64) push(b, PUB, pick(W), amt);
      else if (x < 0.70 && flavour.depositWallet) { if (r() < 0.6) push(b, pick(W.slice(0, 9)), Wd, amt); else push(b, Wd, PUB, amt); }
      else push(b, pick(W), pick(anyDest), amt);
    }
  }
  return { list: out, F, flavour };
}

/** Every order of `orders` for each seed's history: the failures, one line each. */
export function sweep(seeds, { hard = false, pairs = false, every = false } = {}) {
  let n = 0;
  const bad = [], stats = {};
  for (const seed of seeds) {
    const h = hard ? historyHard(seed) : history(seed), r = rangesOf(h, seed, h.F - 8).length;
    const points = every ? Array.from({ length: r + 1 }, (_, i) => i) : [0, 1, Math.floor(r / 2), r];
    for (const steps of orders(points, pairs)) {
      if (pairs && steps.length < 2) continue;
      n++;
      let b;
      try { b = run(h, seed, steps, stats); } catch (e) { b = { at: null, check: 0, wrong: [["threw", String(e && e.stack).slice(0, 300), ""]], unexplained: [], gaps: [], step: "?" }; }
      if (b) bad.push(`seed ${seed} ${JSON.stringify(steps)} at block ${b.at} (${b.step}), check ${b.check}: ${b.wrong.slice(0, 3).map(([p, g, w]) => `${p}: sent ${g}, expected ${w}`).join("; ") || `null, not covered by ${b.gaps.join("+") || "nothing told"}: ${b.unexplained.slice(0, 3).join(", ")}`}`);
    }
  }
  return { n, bad, stats };
}
