// Facts that arrive late (round 3): small seeded histories that exercise every launch fact and list, a ledger that had
// every fact from the first block (the truth), and the same history replayed with one or two facts withheld and given
// at chosen points, in chosen orders, with evictions between ranges. At the end every figure a reader is sent (`lg`,
// `lgl`, `lgs`, every wallet row) must equal the truth's, or be null while the ledger tells the operator which fact its
// coverage does not reach (`covered().gaps`). Not a test file itself (tests/relay-late-facts.test.mjs runs it).
import { Ledger } from "../relay/ledger.js";
import { sqlStorage } from "./relay-sql.mjs";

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

/** The facts, all of them, for history `h`; `have` the names given so far (an absent list is null, as the relay hands it). */
export function facts(h, have = new Set(FACTS)) {
  const g = (k, v, none = null) => (have.has(k) ? v : none);
  return { decimals: 18, published: [PUB], key: `t:${g("distributor", DIST, "")}`, distributor: g("distributor", DIST), supply: g("supply", 10000),
    flows_from: g("from_block", h.F), token_block: g("token_block", TOKEN_BLOCK), holders: have.has("token_block"),
    exclude: g("exclude", [SWEEP]), exchange: g("exchange", [EXC]), pools: g("pools", [POOL2]), vesting: g("vesting", { [VEST]: WALLETS[0] }), burn: g("burn", [SINK]) };
}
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
/** Everything a reader is sent from this ledger: `lg`, `lgl`, `lgs`, and every address's wallet row. */
export function view(L) {
  const now = L.s.ts;
  return jsonable({ lg: L.wire(now), lgl: L.lists(now), lgs: L.seriesWire(now), wallets: Object.fromEntries(ADDRS.map((a) => [a, L.walletRow(a)])) });
}
/** The leaves of `got` that are neither null nor the truth's ([path, got, truth]); and those null where the truth is not. */
export function compare(truth, got) {
  const wrong = [], nulls = [];
  // a row that says "claimed nothing, balance unknown" where the truth has none is no figure (the reviewer's rule)
  if (got && got.wallets) for (const [a, w] of Object.entries(got.wallets)) if (w && truth.wallets[a] === null && w.row[0] === null && w.row[6] === null && !(w.row[1] > 0)) got.wallets[a] = null;
  const walk = (a, c, p) => {
    if (/^\.lg\.(block|ts)$|\.at$|\.as_of$|^\.wallets\.[^.]+\.block$|wallets_top\.change_7d$/.test(p)) return;
    if (c === null || c === undefined) { if (a !== null && a !== undefined) nulls.push(p); return; }
    if (typeof c !== "object") { if (a !== c) wrong.push([p, c, a]); return; }
    if (a === null || typeof a !== "object") { wrong.push([p, JSON.stringify(c).slice(0, 80), a]); return; }
    for (const k of new Set([...Object.keys(c), ...Object.keys(a)])) walk(a[k], c[k], `${p}.${k}`);
  };
  walk(truth, got, "");
  return { wrong, nulls };
}

/** The truth for history `h`: every fact from the first block, read from the token's first block. */
export function truthOf(h, seed) {
  const L = new Ledger(sqlStorage(), facts(h)); L.setKinds(KINDS);
  for (const g of ranges(h.list, rng(seed * 7 + 1), TOKEN_BLOCK)) L.apply(g);
  return view(L);
}

/** One order: `steps` [[fact, point], ...] (points are range indexes: 0 before the first, n after the last), the rest
 *  given from the start. The ledger is replayed as the relay drives it: a distributor that arrives opens a new ledger
 *  (its key changes), which reads again from its first block; every other fact reaches it through setLists() (the lists,
 *  the origins) or its configuration (the supply); an eviction now and then reopens it on the same storage with the
 *  facts as they stand. Returns {got, gaps}. */
export function replay(h, seed, steps) {
  const r = rng(seed * 31 + steps.length * 7 + steps.map(([f, p]) => FACTS.indexOf(f) * 13 + p).reduce((a, b) => a + b, 0));
  const have = new Set(FACTS.filter((f) => !steps.some(([s]) => s === f)));
  const st = sqlStorage();
  let cfg = facts(h, have), L = new Ledger(st, cfg);
  L.setKinds(KINDS);
  const lookback = h.F - 3 - Math.floor(r() * 10);
  let plan = ranges(h.list, rng(seed * 7 + 2), startOf(cfg, lookback)), k = 0;
  const arrive = (point, last = false) => {
    for (const [f, p0] of steps) {
      // (a point past this order's last range is its end)
      const p = Math.min(p0, plan.length);
      if (p !== point || (last && have.has(f))) continue;
      have.add(f);
      const next = facts(h, have);
      if (next.key !== cfg.key) {
        // the distributor arrives: the relay opens the ledger of the new key, which reads again from its first block
        // (the facts' block, else the chain reader's next range) up to the reader's place
        cfg = next; L = new Ledger(st, cfg); L.setKinds(KINDS);
        const done = k ? plan[k - 1].to : null;
        if (done === null) continue;                                    // nothing read yet: it starts with the plan
        const again = ranges(h.list, rng(seed * 7 + 3), startOf(cfg, done + 1));
        for (const g of again) { if (g.from > done) break; L.apply(g.to > done ? { ...g, to: done, transfers: g.transfers.filter((t) => t.block <= done) } : g); }
        continue;
      }
      cfg = next; L.cfg.supply = cfg.supply;
      L.setLists(cfg);
    }
  };
  arrive(0);
  // before anything is applied the facts move the ledger's start (the relay's ledgerFacts() does)
  if (L.cursor === null) plan = ranges(h.list, rng(seed * 7 + 2), startOf(cfg, lookback));
  for (k = 0; k < plan.length; k++) {
    if (k > 0) arrive(k);
    L.apply(plan[k]);
    if (r() < 0.15) { L = new Ledger(st, cfg); }                     // an eviction: opened with the facts as they stand
  }
  k = plan.length; arrive(plan.length, true);
  return { got: view(L), gaps: L.covered().gaps.map((g) => g.fact) };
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
