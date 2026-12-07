// The token's ledger (spec 48, relay/LEDGER.md): every transfer the relay reads, applied once and in order to tables in
// the object's own SQLite, so readers are sent finished figures instead of replaying the chain in the browser. Amounts are
// integer base units (BigInt here, TEXT in SQLite), so a threshold is exact and a sum does not drift with the order it was
// added in. Each figure means what the rehearsal reader (preview/rehearsal.py, build()) means by it; the agreement test
// (tests/relay-ledger.test.mjs) holds the two to the same figures on EDGE's day one.
//
// Per address (`lg_addr`): its balance, and from the block the flows count from (`flows_from`, the reader's window) the
// reader's flows: claimed (from the distributor), received from elsewhere (`inn`), sent, and of what it sent what went to
// a vesting contract it owns (`locked`), to an exchange (`ex`) and into a DEX pool (`pool`). A recipient's claim is split
// as the reader's contrib() splits it: tokens received from elsewhere leave first; of what left the claim, the share sent
// to its own vesting is locked, the rest goes by where the rest was sent. Every counter is the sum over addresses of
// that split, kept by applying each transfer's difference (both rows' split before and after), never by scanning.
//
// History for the lists' changes (`lg_hist`): at the first change of an address in an hour, its balance, claim and what
// of its claim it still holds (held plus locked) as they were when the hour began; the value at any hour's start is then
// the first record at or after it, else the current one. The hourly series (`lg_series`): claimed, still held, holders
// at each hour's end, and the holders that joined and left in it.
//
// Each movement once (`lg_xfer`): a claim under its recipient, any other transfer under its sender, with the class it was
// filed under; the wallet lookup reads an address's latest.
//
// The lists (spec 48 amendment of 4 Dec 2026): `exclude`, `exchange`, `pools`, `vesting` and `burn` come from the launch
// facts; a figure that depends on one that is absent is null, never 0 (wire(), lists(), seriesWire(), walletRow() say which
// depend on which), and holders need the balances from the token's first block (`holders`).
//
// Two inputs, one code path (round 5): the log of every transfer accepted (`lg_log`, never rewritten) and the facts (the
// launch's, and what the chain said each address is, `lg_kind`). Every table above is derived from them by derive() and
// nothing else, in a generation named by its prefix (`lg_` or `lgr_`, `lg_gen` naming the live one). When a fact that
// classifies a transfer changes, setLists() answers {replay: true} and a Replay derives the other generation from the log
// while the live figures stay as they were, then swaps it in: the figures always equal a run that had the facts from the
// log's first block.
//
// Pure apart from the storage it is handed: `sql` (ctx.storage.sql's exec) and `transactionSync`. No network, no clock.

import { burnSet } from "./chain.js";
import { GenesisLedger, GENESIS_CATS, GENESIS_KINDS, GENESIS_TABLES, genesisSchema, genesisState, normalizeGenesisWaves, readGenesisAddr, writeGenesisAddr } from "./genesis.js";

export const ZERO = "0x0000000000000000000000000000000000000000";
export const DEAD = "0x000000000000000000000000000000000000dead";
export const BANDS = [0, 100, 1000, 10000, 100000, 1000000];              // allocation size bands, tokens claimed
export const HOLDER_BANDS = [0, 1, 100, 1000, 10000, 100000, 1000000];    // balance bands (each up to and including its top)
export const CATS = ["held", "locked", "exchange", "pool", "elsewhere"];
export const CAT_LABEL = { held: "Held by recipient", locked: "Locked in vesting", exchange: "Sent to an exchange", pool: "Into DEX pools",
  elsewhere: "Moved elsewhere" };
const MINUTES = 1440;
const PAD = 40;                     // digits a balance or a claim is padded to, so the text order of the index is the number order
const ZPAD = "0".repeat(PAD);
const lc = (a) => String(a || "").toLowerCase();
const r2 = (x) => (x === null || x === undefined ? null : Math.round(x * 100) / 100);
const r6 = (x) => (x === null || x === undefined ? null : Math.round(x * 1e6) / 1e6);
const isoS = (sec) => (Number.isFinite(sec) ? new Date(sec * 1000).toISOString().slice(0, 19) + "Z" : null);
const isoH = (h) => new Date(h * 3600e3).toISOString().slice(0, 13) + ":00Z";
export const BURN_LIST = 100;       // the latest burns `lg.burn.list` carries (all of them are counted)
export const TOP = 100;             // rows in each of the two lists
export const MOVES = 20;            // the latest movements a wallet lookup returns
export const LATEST = 5;            // the latest claims `lgl.claims` carries (the page's Latest claims rows: B17)
const LATEST_KEPT = 20;             // the latest claims kept in the state
export const KINDS = ["claim", "exchange", "pool", "wallet", "contract", "locked"];   // a movement's kind (the reader's KIND_CODE)
const CLS = { elsewhere: 0, exchange: 1, locked: 2, pool: 3 }, CLAIM = -1;
const VENUE = (c) => c === CLS.exchange || c === CLS.pool;

/** A non-negative amount as index-ordered text (a negative one sorts below every positive one, and is never listed). */
export const enc = (x) => (x < 0n ? "-" + (-x).toString().padStart(PAD, "0") : x.toString().padStart(PAD, "0"));
export const dec = (s) => (s === null || s === undefined || s === "" ? 0n : s[0] === "-" ? -BigInt(s.slice(1)) : BigInt(s));

const fmt = (v) => (v < 1000 ? v.toLocaleString("en-US") : v < 1e6 ? `${Math.floor(v / 1000)}K` : `${Math.floor(v / 1e6)}M`);
const bandLabels = (edges, under, over, upTo) => edges.map((lo, i) => {
  const hi = edges[i + 1];
  if (lo === 0) return `${upTo ? "Up to" : "Under"} ${fmt(hi)}`;
  return hi === undefined ? (over ? `Over ${fmt(lo)}` : `${fmt(lo)} and over`) : `${fmt(lo)} to ${fmt(hi)}`;
});
export const BAND_LABELS = bandLabels(BANDS, true, false, false);
export const HOLDER_LABELS = bandLabels(HOLDER_BANDS, true, true, true);

/** The reader's split of one address's claim, exactly: [held, locked, exchange, pool, elsewhere] in base units (each
 *  rounded down but the last, so the five sum to the claim) and whether it exited (held plus locked under 0.1% of the
 *  claim, compared without rounding). null for an address that claimed nothing. */
export function split(r) {
  const C = r.claimed;
  if (C <= 0n) return null;
  const S = r.sent, L = r.locked;
  let M = S - r.inn;
  if (M < 0n) M = 0n;
  if (M > C) M = C;
  const H = C - M, lk = S > 0n ? (M * L) / S : 0n, rest = M - lk, out = S - L;
  const ex = out > 0n ? (rest * r.ex) / out : 0n, pool = out > 0n ? (rest * r.pool) / out : 0n;
  // held + M*L/S < C/1000, multiplied out (S > 0; with nothing sent all of the claim is held)
  const exited = S > 0n ? 1000n * (H * S + M * L) < C * S : false;
  return [H, lk, ex, pool, rest - ex - pool, exited];
}

const schema = (P) => `
CREATE TABLE IF NOT EXISTS ${P}meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ${P}addr (a TEXT PRIMARY KEY, bal TEXT NOT NULL, claimed TEXT NOT NULL, inn TEXT NOT NULL, sent TEXT NOT NULL,
  locked TEXT NOT NULL, ex TEXT NOT NULL, pool TEXT NOT NULL, kind TEXT, owner TEXT, until INTEGER, lk_in TEXT, h INTEGER, dep INTEGER,
  n INTEGER, pub INTEGER, g TEXT) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ${P}addr_bal ON ${P}addr (bal) WHERE bal > '${ZPAD}';
CREATE INDEX IF NOT EXISTS ${P}addr_claim ON ${P}addr (claimed, a DESC) WHERE claimed > '${ZPAD}';
CREATE TABLE IF NOT EXISTS ${P}pending (dest TEXT NOT NULL, sender TEXT NOT NULL, amount TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ${P}pending_dest ON ${P}pending (dest);
CREATE TABLE IF NOT EXISTS ${P}vmin (m INTEGER PRIMARY KEY, amount TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ${P}burn (block INTEGER NOT NULL, idx INTEGER NOT NULL, ts INTEGER NOT NULL, amount TEXT NOT NULL,
  sender TEXT NOT NULL, tx TEXT, PRIMARY KEY (block, idx)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ${P}hist (a TEXT NOT NULL, h INTEGER NOT NULL, bal TEXT NOT NULL, claimed TEXT NOT NULL, kept TEXT NOT NULL,
  inn TEXT, sent TEXT, locked TEXT, PRIMARY KEY (a, h)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ${P}xfer (a TEXT NOT NULL, block INTEGER NOT NULL, idx INTEGER NOT NULL, other TEXT NOT NULL, amount TEXT NOT NULL,
  kind INTEGER NOT NULL, c INTEGER NOT NULL, rc INTEGER NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (a, block, idx)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ${P}xfer_other ON ${P}xfer (other);
CREATE INDEX IF NOT EXISTS ${P}xfer_claim_time ON ${P}xfer (ts, block, idx, a) WHERE c = ${CLAIM};
CREATE TABLE IF NOT EXISTS ${P}series (h INTEGER PRIMARY KEY, claimed TEXT NOT NULL, kept TEXT NOT NULL, holders INTEGER NOT NULL,
  joined INTEGER NOT NULL, left INTEGER NOT NULL, wallets TEXT);
` + genesisSchema(P);
// The inputs (round 5): the log, every Transfer the ledger accepted, one row each, written with its cursor and never
// rewritten (`lg_log`, with where it starts, its cursor, the time of its last block and that block's hash in
// `lg_logmeta`); what the chain said each address is (`lg_kind`); which generation of the derived tables is live
// (`lg_gen`). Everything else is derived from them by apply() and by nothing else, in a generation of tables named by
// its prefix: `lg_` and `lgr_` take turns, a replay deriving the other while readers keep the live one.
const INPUTS = `
CREATE TABLE IF NOT EXISTS lg_log (block INTEGER NOT NULL, idx INTEGER NOT NULL, frm TEXT NOT NULL, too TEXT NOT NULL, amount TEXT NOT NULL,
  ts INTEGER NOT NULL, tx TEXT, PRIMARY KEY (block, idx)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS lg_logmeta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lg_kind (a TEXT PRIMARY KEY, kind TEXT NOT NULL, owner TEXT, until INTEGER) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS lg_gen (k TEXT PRIMARY KEY, v TEXT NOT NULL);
DROP INDEX IF EXISTS lg_addr_claimed;
`;
const GENS = ["lg_", "lgr_"];
const tables = (P) => ["meta", "addr", "pending", "vmin", "burn", "hist", "series", "xfer", ...GENESIS_TABLES].map((t) => P + t);
/** A generation's tables by its prefix. */
export const GEN_TABLES = tables;
/** The live generation's prefix (lg_ until a replay has swapped). */
/** The one record of the generations (round 6): `live`, the generation in force (the only one readers are given), and
 *  `build`, the one a replay is deriving ({P, facts}: its prefix and the digest of the facts it is for; its cursor is
 *  in its own state), or null. It is written only in the transaction that makes it true (a replay begun, a swap, a
 *  replay given up). A generation it does not name is garbage: never opened, never resumed, dropped a table a tick. */
export function genRecord(sql) {
  sql.exec(INPUTS);
  const r = sql.exec("SELECT v FROM lg_gen WHERE k = 'gen'").toArray()[0], g = r ? JSON.parse(r.v) : {};
  const live = GENS.includes(g.live) ? g.live : "lg_";
  const build = g.build && GENS.includes(g.build.P) && g.build.P !== live && typeof g.build.facts === "string" ? g.build : null;
  return { live, build };
}
function putGen(sql, g) { sql.exec("INSERT INTO lg_gen (k, v) VALUES ('gen', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", JSON.stringify(g)); }
/** The live generation's prefix (lg_ until a replay has swapped). */
export function liveGen(sql) { return genRecord(sql).live; }
const hasTable = (sql, t) => sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t).toArray().length > 0;

/** The published addresses as the digest keeps them (how many, and a hash of them). */
function pubOf(set) {
  let h = 0x811c9dc5;
  for (const a of [...set].sort()) for (let i = 2; i < a.length; i++) h = Math.imul(h ^ a.charCodeAt(i), 0x01000193) >>> 0;
  return { n: set.size, h: h.toString(16) };
}
/** Everything that classifies a transfer, as one value: the distributor, the block flows count from, the lists and
 *  whether each was given, the published addresses. A derivation keeps the one it was made with (`s.facts`). */
function digestOf(L, flows, dist, pub) {
  const sorted = (x) => [...x].sort();
  return JSON.stringify({ d: dist, f: Number.isFinite(flows) ? flows : 0, e: sorted(L.exclude), x: sorted(L.exchange), p: sorted(L.pools), b: sorted(L.burn),
    v: Object.entries(L.vesting).sort(), k: LISTS.concat(["vesting"]).map((n) => !!L.known[n]), pub });
}
/** The digest of the facts a ledger configuration `cfg` gives (what a derivation from it carries in `s.facts`). */
export function factsDigest(cfg) {
  return digestOf(listsOf(cfg), Number.isFinite(cfg.flows_from) ? cfg.flows_from : null, lc(cfg.distributor), pubOf(new Set((cfg.published || []).map(lc))));
}


export class LedgerGap extends Error {}

/** Amounts in order, as sorted blocks of at most 2 x B (E02): an insert or a removal moves at most one block's entries
 *  (a sorted array moved its whole tail: 1,000 smaller claims into 500,000 shifted 500 million references), the k-th
 *  and a rank walk the blocks' lengths. */
export class Ordered {
  constructor(sorted = [], B = 512) { this.B = B; this.load(sorted); }
  load(sorted) { this.blocks = []; for (let i = 0; i < sorted.length; i += this.B) this.blocks.push(sorted.slice(i, i + this.B)); this.n = sorted.length; }
  get length() { return this.n; }
  /** The first block whose last entry is at least x (the last block when none is), -1 when empty. */
  block(x) {
    let lo = 0, hi = this.blocks.length - 1;
    if (hi < 0) return -1;
    while (lo < hi) { const m = (lo + hi) >> 1, b = this.blocks[m]; if (b[b.length - 1] < x) lo = m + 1; else hi = m; }
    return lo;
  }
  static low(b, x) { let lo = 0, hi = b.length; while (lo < hi) { const m = (lo + hi) >> 1; if (b[m] < x) lo = m + 1; else hi = m; } return lo; }
  insert(x) {
    const k = this.block(x);
    if (k < 0) { this.blocks.push([x]); this.n = 1; return; }
    const b = this.blocks[k];
    b.splice(Ordered.low(b, x), 0, x); this.n++;
    if (b.length > 2 * this.B) this.blocks.splice(k, 1, b.slice(0, this.B), b.slice(this.B));
  }
  /** One entry equal to x taken out; false when there is none. */
  remove(x) {
    const k = this.block(x);
    if (k < 0) return false;
    const b = this.blocks[k], i = Ordered.low(b, x);
    if (b[i] !== x) return false;
    b.splice(i, 1); this.n--;
    if (!b.length) this.blocks.splice(k, 1);
    return true;
  }
  /** The i-th smallest (from 0). */
  at(i) { for (const b of this.blocks) { if (i < b.length) return b[i]; i -= b.length; } return undefined; }
  /** How many entries are at most x. */
  atMost(x) {
    let c = 0;
    for (const b of this.blocks) {
      if (b[b.length - 1] <= x) { c += b.length; continue; }
      let lo = 0, hi = b.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (b[m] <= x) lo = m + 1; else hi = m; }
      return c + lo;
    }
    return c;
  }
}

function fresh(key) {
  const z = () => 0n;
  // `first`: the first block the ledger applied (what it covers runs from there to the cursor), `flows`: the block its
  // flows and claims counted from when it applied them (both saved with the cursor: B01), `dist_pre`: the distributor's
  // net receipts before `flows` (its balance as the claims window opened: B02), `hash`: the hash of the cursor's block
  // as applied, committed with it (B03)
  return { v: 1, key, cursor: null, ts: null, first: null, flows: null, hash: null, transfers: 0, funded: 0n, dist_pre: 0n, claimed: 0n, recipients: 0,
    claims: 0, did: CATS.map(z), exited: 0,
    bands: BANDS.map(() => ({ n: 0, tokens: 0n, held: 0n })), holders: 0, hbands: HOLDER_BANDS.map(() => ({ n: 0, tokens: 0n })),
    burned: 0n, burns: 0, first_claim: null, hour: null, joined: 0, left: 0, vesting: {}, lists: noLists(), genesis: genesisState() };
}
const LISTS = ["exclude", "exchange", "pools", "burn"];
function noLists() {
  return { exclude: [], exchange: [], pools: [], burn: [], vesting: {}, known: { exclude: false, exchange: false, pools: false, vesting: false, burn: false, holders: false } };
}
/** The lists a configuration names: each array (or the vesting map) lowercased, and whether it was given at all. */
function listsOf(cfg) {
  const out = noLists();
  for (const k of LISTS) if (Array.isArray(cfg[k])) { out[k] = [...new Set(cfg[k].map(lc))]; out.known[k] = true; }
  if (cfg.vesting && typeof cfg.vesting === "object") { out.vesting = Object.fromEntries(Object.entries(cfg.vesting).map(([c, o]) => [lc(c), lc(o)])); out.known.vesting = true; }
  out.known.holders = cfg.holders === undefined ? true : !!cfg.holders;
  return out;
}
// the state as stored (BigInts as text) and back
const toText = (s) => JSON.stringify(s, (k, v) => (typeof v === "bigint" ? `${v}n` : v));
const fromText = (t) => JSON.parse(t, (k, v) => (typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v));

export class Ledger {
  /** storage: {sql, transactionSync} (the object's ctx.storage). cfg: {key (what the ledger is of: chain, token,
   *  distributor), decimals, distributor, exclude (addresses the distributor pays that are not claims), exchange (an
   *  exchange's own contracts), published (the addresses exchanges publish: rule (a)), pools, vesting ({contract: owner}),
   *  burn (addresses tokens are burned to, besides 0x…dead), flows_from (the first block whose transfers count in the
   *  flows; before it only balances), supply (whole tokens)}. */
  constructor(storage, cfg, { prefix = null, shadow = false } = {}) {
    this.storage = storage; this.sql = storage.sql;
    this.cfg = { ...cfg };
    this.one = 10n ** BigInt(cfg.decimals);
    this.scale = 10 ** cfg.decimals;
    this.dist = lc(cfg.distributor);
    this.published = new Set((cfg.published || []).map(lc));
    this.names = new Map(Object.entries(cfg.names || {}).map(([a, n]) => [lc(a), String(n)]));
    this.bandEdges = BANDS.map((x) => BigInt(x) * this.one);
    this.holderEdges = HOLDER_BANDS.map((x) => BigInt(x) * this.one);
    this.stats = { rows_read: 0, rows_written: 0, statements: 0, rt_read: 0, rt_written: 0, schema: null };
    // which generation of the derived tables this ledger is (round 5): the live one, or (`shadow`) the other, which a
    // replay derives from the log while readers keep the live one
    this.shadow = shadow;
    this.P = prefix || liveGen(this.sql);
    // the schema on every wake: what it costs, counted by the runtime
    const sc = this.sql.exec(INPUTS + schema(this.P));
    // (a table made before round 7 has no `pub` column: added, its rows read as unknown, taken from the bundle)
    const cols = this.sql.exec(`PRAGMA table_info(${this.P}addr)`).toArray();
    if (!cols.some((c) => c.name === "pub")) this.sql.exec(`ALTER TABLE ${this.P}addr ADD COLUMN pub INTEGER`);
    if (!cols.some((c) => c.name === "g")) this.sql.exec(`ALTER TABLE ${this.P}addr ADD COLUMN g TEXT`);
    this.stats.schema = { read: Number.isFinite(sc.rowsRead) ? sc.rowsRead : null, written: Number.isFinite(sc.rowsWritten) ? sc.rowsWritten : null };
    this.tally(sc);
    this.genesis = new GenesisLedger(this);
    this.load();
    this.notePublished();
    this.setLists(cfg);
  }

  /** The log's own bounds (round 5): its first block, its cursor (the last block accepted from the chain), the time of
   *  that block and its hash (committed with the cursor: B03). */
  get log() {
    if (this.shadow || !this.logm) this.logm = readLog(this);
    return this.logm;
  }

  /** The block the ledger has read to: the log's cursor (a live ledger keeps logging while a replay derives the other
   *  generation, its own figures frozen at `s.cursor`). */
  get cursor() { return this.shadow ? this.s.cursor : this.log.cursor ?? this.s.cursor; }

  /** The origins the derivation uses: `flows_from` (where claims and flows count from, the derivation's own fact) and
   *  `token_block` (read at once); the facts say whether the log covers them (`covered()`). */
  origins() {
    this.flowsFrom = this.applied() ? this.s.flows || 0 : Number.isFinite(this.cfg.flows_from) ? this.cfg.flows_from : 0;
    // claims need the distributor and the block they count from (before the distributor's first payment): without either
    // a claim figure would be a confident part of the truth
    this.claimsFrom = !!this.dist && Number.isFinite(this.cfg.flows_from) && this.cfg.flows_from > 0;
  }

  applied() { return this.s.first !== null && this.s.first !== undefined; }

  /** A verified reorg withdraws this history until a rebuild replaces the raw log. */
  withdrawPayoutHistory() {
    const record = { ...this.log, payoutInvalid: true };
    this.run("UPDATE lg_logmeta SET v = ? WHERE k = 'log'", JSON.stringify(record));
    this.logm = record;
  }

  /** Covered payouts only, in chain order, using the claim-only index. */
  payoutPage(after, until, limit) {
    return this.rows(`SELECT ts, block, idx, a FROM ${this.P}xfer
      WHERE c = ${CLAIM} AND (ts, block, idx) > (?, ?, ?) AND ts <= ?
      ORDER BY ts, block, idx LIMIT ?`, ...after, until, limit);
  }

  /** What the log covers (B01, round 5): `holders`, the balances read from the token's first block (no `token_block`
   *  given: the caller vouches, as a direct use of the ledger does); `claims`, every block from the facts' `flows_from`
   *  read. A fact naming a block before the log's first is the one case a replay cannot serve: its figures null and the
   *  operator told (`gaps`), until the operator's rebuild reads the chain from there. */
  covered(c = this.cfg) {
    // (`c`: the facts to judge, the derivation's own by default; the relay tells the operator of the facts just given)
    const gaps = [], first = this.log.first;
    if (this.cursor === null || first === null || first === undefined) return { holders: true, claims: true, gaps };
    let holders = true, claims = true;
    if (Number.isFinite(c.token_block) && first > c.token_block) {
      holders = false;
      gaps.push({ fact: "token_block", value: c.token_block, first, figures: "holders, their bands and change, the largest holders and wallets, the burn, the genesis total and every share of it" });
    }
    if (Number.isFinite(c.flows_from) && c.flows_from > 0 && first > c.flows_from) {
      claims = false;
      gaps.push({ fact: "from_block", value: c.flows_from, first, figures: "every claim figure (genesis, where claimed tokens are, the bands, the largest recipients, the series and the largest wallets, a wallet's claim)" });
    }
    return { holders, claims, gaps };
  }

  /** The distribution's size, the denominator of every share of it (B02): what the distributor held as the claims window
   *  opened (its net receipts before `flows_from`, known only while the balances run from the token's first block) and
   *  what it received after. null while unknown; an observed zero is 0, and a share of it is null like a share of an
   *  unknown total (no share of nothing). */
  distribution() {
    if (!this.parts.holders) return null;
    const pre = this.s.dist_pre || 0n, D = this.s.funded + (pre > 0n ? pre : 0n);
    // (round 13: more paid out as claims than it ever held is no total: a distributor holding tokens from before the log's
    // first block, so `token_block` is not the token's first block; every share of it would read above 100%)
    this.overpaid = this.s.claimed > D ? { claimed: this.s.claimed, total: D } : null;
    return this.overpaid ? null : D;
  }

  /** The exchanges' published addresses are bundled, so they change only with a deploy (a new archive snapshot). The
   *  derivation keeps a digest of those it filed with; a deploy that changes them makes the facts in force differ from
   *  the derivation's, so the relay replays the log (round 5) and tells the owner once (`pubChanged`). */
  notePublished() {
    const now = pubOf(this.published);
    const was = this.s.pub;
    this.pubChanged = this.s.cursor !== null && !!was && (was.n !== now.n || was.h !== now.h) ? { was: was.n, now: now.n } : null;
    this.pubNow = now;
    if (this.s.cursor === null) this.s.pub = now;
  }

  /** The lists in force (those the derivation used), as sets for classify(). */
  useLists(L) {
    this.exclude = new Set(L.exclude); this.exchange = new Set(L.exchange); this.pools = new Set(L.pools);
    this.vesting = new Map(Object.entries(L.vesting));
    // the zero address, 0x…dead and the facts' list: the events' own rule (B05: a burn to the zero address counted)
    this.burnTo = burnSet(L.burn);
    this.skip = new Set([ZERO, ...this.burnTo]);              // never holders
    this.known = L.known;
  }

  digest(L, flows, dist, pub = this.pubNow) { return digestOf(L, flows, dist, pub); }

  /** The facts as the launch gives them now (cfg-shaped: the lists, each array or the vesting map, null while absent;
   *  `holders`, whether the balances run from the token's first block; the origins; `names`). Round 5: a change in what
   *  classifies a transfer (the distributor, `from_block`, a list, the published addresses) is never filed into the
   *  derived state after the fact: it answers {replay: true}, leaves this ledger's facts and figures as they were (frozen,
   *  the old facts' figures), and the relay derives the other generation from the log with the facts now in force,
   *  swapping when it has caught up. What only says what may be read is taken at once: `token_block` (whether the log
   *  covers the token's first block: nothing derived depends on it), `names`, and the supply (the caller's cfg).
   *  Before anything is derived, the facts simply take effect. */
  setLists(cfg) {
    if (cfg.names && typeof cfg.names === "object") this.names = new Map(Object.entries(cfg.names).map(([a, n]) => [lc(a), String(n)]));
    if ("token_block" in cfg) this.cfg.token_block = Number.isFinite(cfg.token_block) ? cfg.token_block : null;
    // (a configuration that does not name one leaves it as it was: the lists alone, say)
    const next = listsOf(cfg), cur = this.s.lists || noLists();
    const flows = "flows_from" in cfg ? (Number.isFinite(cfg.flows_from) ? cfg.flows_from : null) : this.cfg.flows_from;
    const dist = "distributor" in cfg ? lc(cfg.distributor) : this.dist;
    const waveChanged = "genesis_waves" in cfg && this.genesis.configure(normalizeGenesisWaves(cfg.genesis_waves));
    if (this.s.cursor === null) {
      this.dist = dist; this.cfg.flows_from = flows; this.origins();
      this.s.lists = next; this.s.pub = this.pubNow; this.s.dist = dist; this.s.flows_cfg = flows; this.useLists(next);
      this.s.facts = this.digest(next, flows, dist);
      this.stale = false;
      if (waveChanged || JSON.stringify(cur) !== JSON.stringify(next)) this.saveState();
      return { replay: false };
    }
    if (waveChanged) this.saveState();
    // (round 7: a ledger whose facts or bundle are not the ones in force is stale: it only logs, never applies a
    // transfer under facts it was not built for, until a replay has swapped in a generation that was)
    this.stale = !this.genesis.current || this.digest(next, flows, dist) !== this.s.facts;
    if (this.stale) { this.origins(); return { replay: true }; }
    this.origins();
    // the same classification: only whether the balances run from the token's first block may differ
    if (cur.known.holders !== next.known.holders) { this.s.lists = { ...cur, known: { ...cur.known, holders: next.known.holders } }; this.useLists(this.s.lists); this.saveState(); }
    return { replay: false };
  }

  saveState() { this.foldDay(); this.run(`INSERT INTO ${this.P}meta (k, v) VALUES ('state', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, toText(this.s)); }

  exec(q, ...b) {
    const c = this.sql.exec(q, ...b);
    this.stats.statements++;
    return c;
  }

  /** The runtime's own count of what a statement read and wrote (a cursor's rowsRead and rowsWritten, which is what
   *  Cloudflare bills, index entries included), kept beside the ledger's own. */
  tally(c) {
    if (Number.isFinite(c.rowsRead)) this.stats.rt_read += c.rowsRead;
    if (Number.isFinite(c.rowsWritten)) { this.stats.rt_written += c.rowsWritten; this.dayRows = (this.dayRows || 0) + c.rowsWritten; }
  }

  /** The rows written in the UTC day `day` (YYYY-MM-DD), as the runtime counts them: kept in the ledger's state with its
   *  day, saved with each range (so a restart keeps the day's count: item 3), plus those not saved yet. */
  rowsToday(day) {
    const d = this.s.rows_day;
    return (d && d.day === day ? d.written : 0) + (this.dayRows || 0);
  }

  /** The rows written since the last save, folded into the state's day before the state is written. */
  foldDay() {
    const day = new Date().toISOString().slice(0, 10), d = this.s.rows_day;
    this.s.rows_day = { day, written: (d && d.day === day ? d.written : 0) + (this.dayRows || 0) };
    this.dayRows = 0;
  }

  /** A statement whose rows are not read, run to its end and counted. */
  run(q, ...b) {
    const c = this.exec(q, ...b);
    c.toArray();
    this.tally(c);
    return c;
  }

  rows(q, ...b) {
    const c = this.exec(q, ...b), r = c.toArray();
    this.stats.rows_read += r.length;
    this.tally(c);
    return r;
  }

  /** The counters and the cursor from `lg_meta`, the claims in order from the claim index (the median), the minutes to
   *  exchanges and DEXs and the burns; a ledger of another token (or none) starts empty. */
  load() {
    this.genesis.sealed = [];
    const m = this.rows(`SELECT v FROM ${this.P}meta WHERE k = 'state'`)[0];
    const s = m ? fromText(m.v) : null;
    if (!s || s.key !== this.cfg.key || s.v !== 1) {
      if (s) this.wipe();
      else {
        // A previous release can erase its own tables and leave the newer attribution tables behind.
        // Only this generation is disposable. A shadow replay still needs the shared transfer log.
        this.storage.transactionSync(() => {
          for (const table of GENESIS_TABLES) this.run(`DELETE FROM ${this.P}${table}`);
        });
      }
      this.s = fresh(this.cfg.key);
    } else this.s = s;
    if (!this.s.lists) this.s.lists = noLists();
    this.useLists(this.s.lists);
    // the facts the derivation was made with are its own (round 5): a ledger opened with others (they changed, an
    // eviction during a replay) reads and derives with these, and setLists() answers that a replay is needed
    if (this.s.cursor !== null) {
      if (this.s.dist === undefined) this.s.dist = this.dist;
      if (this.s.flows_cfg === undefined) this.s.flows_cfg = Number.isFinite(this.s.flows) && this.s.flows > 0 ? this.s.flows : null;
      this.dist = this.s.dist; this.cfg.flows_from = this.s.flows_cfg;
      if (this.s.facts === undefined) this.s.facts = this.digest(this.s.lists, this.s.flows_cfg, this.s.dist, this.s.pub);
    }
    this.origins();
    this.logm = this.shadow ? null : readLog(this);
    this.sizes = new Ordered(this.rows(`SELECT claimed FROM ${this.P}addr WHERE claimed > '${ZPAD}' ORDER BY claimed`).map((r) => dec(r.claimed)));
    this.vmin = new Map(this.rows(`SELECT m, amount FROM ${this.P}vmin`).map((r) => [r.m, dec(r.amount)]));
    this.burnList = this.rows(`SELECT block, idx, ts, amount, sender, tx FROM ${this.P}burn ORDER BY block, idx`)
      .map((r) => ({ block: r.block, index: r.idx, ts: r.ts, amount: dec(r.amount), from: r.sender, tx: r.tx }));
    this.reburn();
    this.series = new Map(this.rows(`SELECT h, claimed, kept, holders, joined, left, wallets FROM ${this.P}series ORDER BY h`)
      .map((r) => [r.h, { claimed: dec(r.claimed), kept: dec(r.kept), holders: r.holders, joined: r.joined, left: r.left, wallets: r.wallets === null ? null : dec(r.wallets) }]));
    this.walletsNow = null; this.nextEnd = undefined;
  }

  /** Every table of its generation emptied (another token), and for the live ledger the log and what the chain said
   *  of its addresses with them. */
  wipe() {
    for (const t of tables(this.P)) this.run(`DELETE FROM ${t}`);
    if (!this.shadow) for (const t of ["lg_log", "lg_logmeta", "lg_kind"]) this.run(`DELETE FROM ${t}`);
    this.logm = null;
    this.s = fresh(this.cfg.key);
    this.sizes = new Ordered(); this.vmin = new Map(); this.burnList = []; this.series = new Map();
    this.reburn();
    this.useLists(this.s.lists);
  }

  /** The hourly check (spec 48): every address scanned against the counters. The numbers that disagree, in plain words;
   *  it corrects nothing. Every transfer moves tokens from one address to another, so all balances (the zero address's,
   *  which mints make negative, included) sum to nothing. */
  audit() {
    let sum = 0n, claimed = 0n, recipients = 0, holders = 0, rows = 0, dist = 0n, genesisMismatch = 0;
    const genesisTotals = [0n, 0n, 0n, 0n];
    const checkGenesis = this.genesis.available;
    const scan = this.exec(`SELECT a, bal, claimed, g FROM ${this.P}addr`);
    for (const r of scan) {
      rows++;
      const b = dec(r.bal), c = dec(r.claimed);
      sum += b;
      if (c > 0n) { recipients++; claimed += c; }
      if (checkGenesis && c > 0n) {
        const g = readGenesisAddr(r.g);
        if (!g || (this.parts.holders && g.where[0] > b) || g.where.reduce((a, x) => a + x, 0n) !== c || g.lots.reduce((a, x) => a + x, 0n) !== g.where[0]) genesisMismatch++;
        if (g) g.where.forEach((amount, i) => { genesisTotals[i] += amount; });
      }
      if (!this.skip.has(r.a) && this.isHolder(b)) holders++;
      if (r.a === this.dist) dist = b;
    }
    this.stats.rows_read += rows;
    this.tally(scan);
    const s = this.s, t = (x) => this.tokens(x).toLocaleString("en-US", { maximumFractionDigits: 6 }), bad = [];
    const parts = s.did.reduce((a, x) => a + x, 0n);
    if (sum !== 0n) bad.push(`balances sum to ${t(sum)}, not 0`);
    if (claimed !== s.claimed) bad.push(`claims sum to ${t(claimed)} over the addresses and ${t(s.claimed)} in the counter`);
    if (recipients !== s.recipients || this.sizes.length !== s.recipients) bad.push(`recipients: ${recipients} addresses, ${s.recipients} counted, ${this.sizes.length} in the median's list`);
    if (holders !== s.holders) bad.push(`holders: ${holders} addresses, ${s.holders} counted`);
    if (parts !== s.claimed) bad.push(`where claimed tokens are sums to ${t(parts)}, not the ${t(s.claimed)} claimed`);
    if (checkGenesis && (genesisMismatch || genesisTotals.some((v, i) => v !== s.genesis.where[i]) ||
        s.genesis.waves.reduce((a, w) => a + w.held, 0n) !== genesisTotals[0] ||
        s.genesis.waves.reduce((a, w) => a + w.released, 0n) !== s.claimed))
      bad.push(`Genesis recipient destinations or payout waves do not reconcile (${genesisMismatch} inconsistent recipients)`);
    return { rows, bad, distributor: dist };
  }

  /** The ledger's tables emptied without opening it (the operator's reset): the next ledger opened starts empty. */
  static erase(storage) {
    storage.sql.exec(INPUTS + GENS.map(schema).join(""));
    // all of it or none (round 3: a refused write half way left the state row gone and the tables full): both
    // generations, the log, what the chain said of its addresses, which generation was live
    const go = () => { for (const t of [...GENS.flatMap(tables), "lg_log", "lg_logmeta", "lg_kind", "lg_gen"]) storage.sql.exec(`DELETE FROM ${t}`); };
    if (typeof storage.transactionSync === "function") storage.transactionSync(go); else go();
  }

  // ---------- applying ----------
  /** One range the chain reader read: blocks `from` to `to` (whole blocks), `ts` the time of block `to` (seconds), and
   *  its transfers in order: [{block, index, ts (seconds), from, to, amount (BigInt, base units), tx}]. Blocks at or
   *  before the cursor are skipped (a reader restarted from an older saved block reads some again); a range that starts
   *  after the block following the cursor throws LedgerGap (blocks would be missing). The range, the counters and the
   *  cursor commit together or not at all. (No price: the burns are counted in tokens only, finding 4: no card draws
   *  their dollars, the buyback card's money is the treasury's own daily inflow.) */
  apply({ from, to, ts = null, transfers = [], kinds = null, hash = null, derive = true }) {
    if (this.shadow) throw new Error("a replay derives from the log (catchUp), it applies no range");
    const c = this.cursor;
    if (c !== null && from > c + 1) throw new LedgerGap(`the ledger is at block ${c} and the range starts at ${from}`);
    if (c !== null && to <= c) return 0;
    const todo = c === null ? transfers : transfers.filter((t) => t.block > c);
    // the figures move with the log only while they stand at its cursor (a replay deriving the other generation: frozen,
    // round 5); behind it, catchUp() derives them from the log
    const moving = derive && !this.stale && this.s.cursor === c;
    const saved = toText(this.s), savedLog = this.logm;
    try {
      this.storage.transactionSync(() => {
        // the log first (round 5): each transfer once, its cursor, the time of its last block and that block's hash, in
        // the same transaction (B03); what the chain said of its addresses with it
        for (const t of todo) {
          this.run("INSERT INTO lg_log (block, idx, frm, too, amount, ts, tx) VALUES (?,?,?,?,?,?,?) ON CONFLICT (block, idx) DO NOTHING",
            t.block, t.index, lc(t.from), lc(t.to), String(t.amount), t.ts, t.tx || null);
        }
        const was = this.log, first = was.first === null || was.first === undefined;
        // (`first_ts`: the time the first range gave its derivation, kept so a replay starts its days where the live
        // figures did, round 6; `n`: the log's rows)
        this.logm = { first: first ? from : was.first, first_ts: first ? (todo.length ? todo[0].ts : ts) : was.first_ts ?? null, cursor: to,
          ts: ts !== null ? ts : was.ts, hash: typeof hash === "string" && hash ? { block: to, hash } : null,
          n: (was.n || 0) + todo.length, generation: was.generation || crypto.randomUUID(), ...(was.payoutInvalid ? { payoutInvalid: true } : {}) };
        this.run("INSERT INTO lg_logmeta (k, v) VALUES ('log', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", JSON.stringify(this.logm));
        if (kinds) for (const [a, k] of Object.entries(kinds)) this.storeKind(lc(a), k);
        if (moving) this.derive(from, to, ts, todo);
        else this.saveState();
      });
    } catch (e) {
      // the transaction rolled back: the memory follows it
      this.s = fromText(saved); this.logm = savedLog;
      this.load();
      throw e;
    }
    return todo.length;
  }

  /** The one code path every figure comes from (round 5): a range of the log, in order, into this generation's derived
   *  tables, its cursor and counters committed with them. Inside the caller's transaction. */
  derive(from, to, ts, todo, exact = false) {
    try {
      this.batch = { rows: new Map(), pend: [], learned: [], vmin: new Set(), burns: [], hist: [], hours: new Set(), xfer: [], genesis: this.genesis.batch() };
      // the first range: where the derivation starts and the block its flows count from, kept with its cursor (B01)
      if (this.s.cursor === null) {
        const lf = this.log.first_ts;
        this.s.first = from; this.s.flows = this.flowsFrom; this.s.first_ts = lf !== undefined && lf !== null ? lf : todo.length ? todo[0].ts : ts;
      }
      // (the range's kinds are in lg_kind already: prefetch() gives them to its destinations, as in a replay)
      this.prefetch(todo);
      for (const t of todo) { this.expire(t.ts); this.transfer(t); }
      if (ts !== null) this.expire(ts);
      this.s.cursor = to;
      this.s.genesis.cursor = to;
      const anchor = this.log.hash;
      this.s.genesis.hash = anchor?.block === to ? anchor.hash : null;
      // (`exact`: the log's own time with its cursor, null included, so the figures' time is the live ledger's)
      if (ts !== null || exact) this.s.ts = ts;
      this.flush();
    } finally {
      this.batch = null;
    }
  }



  /** The derived figures brought up to the log's cursor from the log itself, at most `max` transfers a range (whole
   *  blocks), until `deadline` (ms since the epoch): true once there. A replay's generation does this from the log's
   *  first block; the live one after a replay was given up (it froze while the replay ran). Reads no chain. */
  catchUp(deadline, max = 3000, chunks = Infinity) {
    // (a live generation built for facts no longer in force derives nothing more: round 7)
    if (!this.shadow && this.stale) return false;
    for (let n = 0; ; n++) {
      const log = readLog(this);
      if (log.cursor === null) return true;
      const from = this.s.cursor === null ? log.first : this.s.cursor + 1;
      if (from > log.cursor) return true;
      if (Date.now() >= deadline || n >= chunks) return false;
      // no more transfers than fit in what is left before the deadline at about 0.3 ms each (applying a range is one
      // synchronous step that cannot be cut short: the live ranges' rule, round 2 item 4)
      const m = Number.isFinite(deadline) ? Math.max(1, Math.min(max, Math.floor((deadline - Date.now()) / 0.3))) : max;
      const rows = this.rows(`SELECT block, idx, frm, too, amount, ts, tx FROM lg_log WHERE block >= ? AND block <= ? ORDER BY block, idx LIMIT ${m + 1}`, from, log.cursor);
      let take = rows, to = log.cursor, ts = log.ts;
      if (rows.length > m) {
        // whole blocks: the last block read may be cut, so it waits; a block with more transfers than a range holds is
        // read whole on its own (a block is never split: its transfers apply together)
        const last = rows[rows.length - 1].block;
        take = rows.filter((r) => r.block < last);
        if (!take.length) take = this.rows("SELECT block, idx, frm, too, amount, ts, tx FROM lg_log WHERE block = ? ORDER BY idx", rows[0].block);
        // (a cut range's end is its last transfer's block, dated by it, round 6: the figures between ranges are dated as
        // the block they stand at; the log's own time with its last range)
        to = take[take.length - 1].block; ts = to === log.cursor ? log.ts : take[take.length - 1].ts;
      }
      const todo = take.map((r) => ({ block: r.block, index: r.idx, ts: r.ts, from: r.frm, to: r.too, amount: BigInt(r.amount), tx: r.tx }));
      const saved = toText(this.s);
      try {
        this.storage.transactionSync(() => this.derive(from, to, ts, todo, to === log.cursor));
      } catch (e) {
        this.s = fromText(saved); this.load();
        throw e;
      }
    }
  }

  /** What the chain said an address is, kept as an input (round 5: a replay derives with it, no chain read). */
  storeKind(a, k) {
    if (!k || !k.kind) return;
    this.run("INSERT INTO lg_kind (a, kind, owner, until) VALUES (?,?,?,?) ON CONFLICT (a) DO UPDATE SET kind = excluded.kind, owner = excluded.owner, until = excluded.until",
      a, k.kind, k.owner ? lc(k.owner) : null, Number.isFinite(k.until) ? k.until : null);
  }

  prefetch(todo) {
    const want = new Set();
    for (const t of todo) { want.add(lc(t.from)); want.add(lc(t.to)); }
    const list = [...want];
    for (let i = 0; i < list.length; i += 90) {
      const part = list.slice(i, i + 90);
      for (const r of this.rows(`SELECT * FROM ${this.P}addr WHERE a IN (${part.map(() => "?").join(",")})`, ...part)) this.batch.rows.set(r.a, this.row(r));
    }
    for (const a of list) if (!this.batch.rows.has(a)) this.batch.rows.set(a, this.blank(a));
    // a destination whose kind this derivation does not have yet takes what the chain said of it (round 5: kinds are an
    // input, looked up for destinations only, so a live range and a replay give a row its kind at the same transfer);
    // never the zero address or 0x…dead, which are not looked up
    const dests = new Set(todo.map((t) => lc(t.to)));
    const fresh = [...dests].filter((a) => this.batch.rows.get(a).kind === null && a !== ZERO && a !== DEAD);
    for (let i = 0; i < fresh.length; i += 90) {
      const part = fresh.slice(i, i + 90);
      for (const k of this.rows(`SELECT a, kind, owner, until FROM lg_kind WHERE a IN (${part.map(() => "?").join(",")})`, ...part)) this.know(this.batch.rows.get(k.a), { kind: k.kind, owner: k.owner, until: k.until ?? undefined });
    }
  }

  row(r) {
    return { a: r.a, bal: dec(r.bal), claimed: dec(r.claimed), inn: dec(r.inn), sent: dec(r.sent), locked: dec(r.locked), ex: dec(r.ex),
      pool: dec(r.pool), kind: r.kind, owner: r.owner, until: r.until, lkIn: dec(r.lk_in), h: r.h, dep: r.dep || 0, n: r.n || 0, g: readGenesisAddr(r.g),
      pub: r.pub === null || r.pub === undefined ? this.published.has(r.a) : !!r.pub, isNew: false, dirty: false, claimedDirty: false };
  }

  blank(a) {
    // (`pub`: whether the bundle this generation is derived with publishes the address, kept on its row so a generation
    // read while stale, after a deploy changed the bundle, ranks with its own bundle and not the new one: round 7)
    return { a, bal: 0n, claimed: 0n, inn: 0n, sent: 0n, locked: 0n, ex: 0n, pool: 0n, kind: null, owner: null, until: null, lkIn: 0n, h: null,
      dep: 0, n: 0, g: null, pub: this.published.has(a), isNew: true, dirty: false, claimedDirty: false };
  }

  /** What the chain says an address is (relay/classify.js kindsOf()), onto its row. */
  know(r, k) {
    if (!k) return;
    r.kind = k.kind; r.owner = k.owner ? lc(k.owner) : null; r.until = Number.isFinite(k.until) ? k.until : null; r.dirty = true;
    // the next end to watch for: lowered by a new contract only once it is known for all of them (after a wake it is
    // not, and expire() works it out from every vesting contract kept: item 6)
    if (k.kind === "vesting" && r.until !== null) { this.s.vesting[r.a] = r.until; if (this.nextEnd !== undefined) this.nextEnd = Math.min(this.nextEnd, r.until); }
  }

  /** The destinations among `transfers` whose kind the ledger does not know yet (the zero address and 0x…dead aside):
   *  what the caller looks up on the chain before applying them. */
  needKinds(transfers) {
    // every destination but the zero address and 0x…dead (round 6: one in the facts' `burn` list was not looked up, and
    // taken off the list later it had no kind for a replay)
    const want = [...new Set(transfers.map((t) => lc(t.to)).filter((a) => a !== ZERO && a !== DEAD))];
    const known = new Set();
    for (let i = 0; i < want.length; i += 90) {
      const part = want.slice(i, i + 90);
      for (const r of this.rows(`SELECT a FROM lg_kind WHERE a IN (${part.map(() => "?").join(",")})`, ...part)) known.add(r.a);
    }
    return want.filter((a) => !known.has(a));
  }

  /** Kinds written outside a range (the hourly re-reading of the largest wallets' code; a test's own classification). */
  setKinds(kinds) {
    this.storage.transactionSync(() => {
      this.batch = { rows: new Map(), hist: [], xfer: [] };
      // kept as an input; onto an address's row only where it has one (round 5: a row comes from a transfer and nothing
      // else, so a derivation from the log has the same rows whenever the kinds were learned)
      const list = Object.entries(kinds).map(([a, k]) => [lc(a), k]);
      if (!this.shadow) for (const [a, k] of list) this.storeKind(a, k);
      // (frozen while a replay derives the other generation: the rows keep their kinds, the replay takes the new ones)
      if (!this.shadow && this.s.cursor !== this.cursor) { list.length = 0; }
      for (let i = 0; i < list.length; i += 90) {
        const part = list.slice(i, i + 90);
        for (const r of this.rows(`SELECT * FROM ${this.P}addr WHERE a IN (${part.map(() => "?").join(",")})`, ...part.map(([a]) => a))) this.batch.rows.set(r.a, this.row(r));
      }
      for (const [a, k] of list) if (this.batch.rows.has(a)) this.know(this.batch.rows.get(a), k);
      this.flushRows();
      this.foldDay();
      this.run(`INSERT INTO ${this.P}meta (k, v) VALUES ('state', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, toText(this.s));
    });
    this.batch = null;
  }

  /** A vesting contract whose end has passed locks nothing: what its owner sent it is no longer locked (the reader
   *  counts a contract as vesting only while its end is after the as-of time), and it is a plain contract from then. */
  expire(now) {
    const v = this.s.vesting;
    if (this.nextEnd === undefined) this.nextEnd = Math.min(Infinity, ...Object.values(v));
    if (!(now >= this.nextEnd)) return;
    this.nextEnd = undefined;
    for (const a of Object.keys(v)) {
      if (v[a] > now) continue;
      delete v[a];
      const c = this.get(a);
      if (c.kind !== "vesting") continue;
      c.kind = "contract"; c.dirty = true;
      if (c.owner && c.lkIn > 0n) {
        const o = this.get(c.owner), b = split(o);
        o.locked -= c.lkIn; c.lkIn = 0n;
        this.moved(o.claimed, b, o);
      }
    }
  }

  get(a) {
    let r = this.batch.rows.get(a);
    if (!r) {
      const got = this.rows(`SELECT * FROM ${this.P}addr WHERE a = ?`, a)[0];
      r = got ? this.row(got) : this.blank(a);
      this.batch.rows.set(a, r);
    }
    return r;
  }

  /** Where tokens sent from `from` to the row `t` went, as the reader's cat_of() says. */
  classify(from, t) {
    const a = t.a;
    // (a learned deposit address is dep 1; dep 2 is an address that forwarded into a published one before any recipient's
    // tokens were pending at it: not an exchange's until a recipient's transfer to it would be filed elsewhere, round 3)
    if (this.exchange.has(a) || this.published.has(a) || t.dep === 1) return "exchange";
    const owner = this.vesting.has(a) ? this.vesting.get(a) : t.kind === "vesting" ? t.owner : undefined;
    if (owner !== undefined) return owner === from ? "locked" : "elsewhere";
    if (this.pools.has(a) || t.kind === "pool") return "pool";
    return "elsewhere";
  }

  isExchange(r) { return this.exchange.has(r.a) || (r.pub ?? this.published.has(r.a)) || r.dep === 1; }

  /** A movement's kind, as the reader's dest_kind() names where a recipient's tokens went: the exchange's own contract,
   *  a vesting contract it owns (else a contract), a DEX pool, a wallet (no code) or a contract. */
  moveKind(from, t) {
    if (this.exchange.has(t.a)) return 1;
    const owner = this.vesting.has(t.a) ? this.vesting.get(t.a) : t.kind === "vesting" ? t.owner : undefined;
    if (owner !== undefined) return owner === from ? 5 : 4;
    if (this.pools.has(t.a) || t.kind === "pool") return 2;
    return t.kind === "wallet" ? 3 : 4;
  }

  transfer(e) {
    const from = lc(e.from), to = lc(e.to), N = e.amount;
    if (typeof N !== "bigint" || N <= 0n) return;
    const s = this.s, F = this.get(from), T = this.get(to), hr = Math.floor(e.ts / 3600);
    s.transfers++;
    this.hour(hr);
    this.remember(F, hr); if (T !== F) this.remember(T, hr);
    if (e.block < this.flowsFrom) {
      // before the window: balances (and so holders) only, and what the distributor held as the window opened (B02)
      if (to === this.dist) s.dist_pre = (s.dist_pre || 0n) + N;
      if (from === this.dist) s.dist_pre = (s.dist_pre || 0n) - N;
      this.move(F, T, N);
      this.burn(e, from, to, N);
      return;
    }
    const isClaim = from === this.dist && !this.exclude.has(to);
    // rule (b): `from` forwards to an exchange's own published address, so it is that exchange's deposit address from
    // now on, and what recipients sent it so far counts as sent to an exchange (never the zero address: a mint is no
    // forwarding, and recipients' burns to it are no deposits)
    // Round 3 (the review of B18): an address that forwards with recipients' tokens pending at it is learned at once (the
    // reader's rule); one with none pending is marked (dep 2) and learned only when a recipient's transfer to it would be
    // filed elsewhere, so a wallet, a pool or a contract that pays an exchange once is not an exchange's for that alone
    // (never the distributor: a claim paid to an exchange's address is a claim, not a forwarding)
    if (this.published.has(to) && F.dep !== 1 && from !== this.dist && !this.exchange.has(from) && !this.published.has(from) && !this.skip.has(from)) {
      if (!this.learn(F) && F.dep !== 2) { F.dep = 2; F.dirty = true; }
    }
    const rows = F === T ? [F] : [F, T];
    const before = rows.map((r) => [r.claimed, split(r)]);
    let cls = null;
    if (isClaim) {
      T.claimed += N; T.claimedDirty = true; T.n++;
      s.claims++;
      if (s.first_claim === null) s.first_claim = { block: e.block, ts: e.ts };
      this.batch.xfer.push([to, e.block, e.index, from, N, 0, CLAIM, 0, e.ts]);
      // the latest claims as the ledger files them (B17), saved with the cursor
      s.latest = (s.latest || []).concat([{ a: to, block: e.block, index: e.index, amount: N, ts: e.ts, tx: e.tx || null }]).slice(-LATEST_KEPT);
    } else {
      F.sent += N; F.n++;
      const rc = F.claimed > 0n ? 1 : 0;
      cls = this.classify(from, T);
      // a recipient's tokens to an address that forwarded to an exchange: learned now, and this transfer is the exchange's
      if (rc && cls === "elsewhere" && T.dep === 2 && this.published.size) { this.learn(T, true); cls = "exchange"; }
      if (cls === "locked") { F.locked += N; T.lkIn += N; } else if (cls === "exchange") F.ex += N; else if (cls === "pool") F.pool += N;
      if (rc) {
        if (cls === "exchange" || cls === "pool") this.venues(e.ts, N);
        else if (cls === "elsewhere" && this.published.size) this.batch.pend.push([to, from, N]);
      }
      if (from !== this.dist) T.inn += N;
      this.batch.xfer.push([from, e.block, e.index, to, N, this.moveKind(from, T), CLS[cls], rc, e.ts]);
    }
    if (to === this.dist) s.funded += N;
    const genesisMoved = this.genesis.transfer(e, F, T, isClaim, cls);
    this.move(F, T, N);
    rows.forEach((r, j) => this.moved(before[j][0], before[j][1], r));
    if (genesisMoved) this.genesis.point(e.ts);
    this.burn(e, from, to, N);
  }

  /** A transfer to where tokens are burned (burnSet: the events' rule), counted whether or not it is inside the claims
   *  window: the burn is a total since the token's first block (B05). */
  burn(e, from, to, N) {
    if (!this.burnTo.has(to)) return;
    const s = this.s;
    s.burned += N; s.burns++;
    const b = { block: e.block, index: e.index, ts: e.ts, amount: N, from, tx: e.tx || null };
    this.burnList.push(b); this.batch.burns.push(b);
    this.burnAdd(b);
  }

  /** The burns kept for the figures without a scan of every burn (E08): the running sums in order (the windows are a
   *  binary search), the senders, and each UTC day's total (B20: a day's figure from every burn, not from the latest
   *  100 the list carries). Rebuilt on a load. */
  reburn() {
    this.burnSum = [0n]; this.burners = new Set(); this.burnDays = new Map(); this.burnOrdered = true;
    for (const b of this.burnList) this.burnAdd(b);
  }

  /** The next burn in `burnList` (the one at index burnSum.length - 1) into the sums. */
  burnAdd(b) {
    const k = this.burnSum.length - 1, prev = k > 0 ? this.burnList[k - 1] : null;
    if (prev && b.ts < prev.ts) this.burnOrdered = false;
    this.burnSum.push(this.burnSum[k] + b.amount);
    this.burners.add(b.from);
    const d = Math.floor(b.ts / 86400);
    this.burnDays.set(d, (this.burnDays.get(d) || 0n) + b.amount);
  }

  /** Tokens burned at or after `t` (seconds): the reader's `now - ts <= window`, by binary search while the burns' times
   *  run in order (a chain's blocks do), else by a scan. */
  burnedSince(t) {
    const z = this.burnList;
    if (!this.burnOrdered) return z.filter((b) => b.ts >= t).reduce((a, b) => a + b.amount, 0n);
    let lo = 0, hi = z.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (z[m].ts < t) lo = m + 1; else hi = m; }
    return this.burnSum[z.length] - this.burnSum[lo];
  }

  /** Each UTC day's burned tokens (B20), from the first day the ledger covers (its first transfer's) to the day `now`
   *  falls in: {from: "YYYY-MM-DD", tokens: [...]} (a day without a burn is an observed 0). null before anything. */
  burnDaily(now) {
    const first = Number.isFinite(this.s.first_ts) ? this.s.first_ts : this.burnList.length ? this.burnList[0].ts : null;
    if (first === null || !Number.isFinite(now)) return null;
    const d0 = Math.floor(first / 86400), d1 = Math.max(d0, Math.floor(now / 86400)), tokens = [];
    for (let d = d0; d <= d1; d++) tokens.push(this.tokens(this.burnDays.get(d) || 0n));
    return { from: new Date(d0 * 86400e3).toISOString().slice(0, 10), tokens };
  }

  /** The hourly series moves to hour `hr`: the hour it leaves is closed with its end's figures. */
  hour(hr) {
    const s = this.s;
    if (s.hour === hr) return;
    if (s.hour !== null && hr < s.hour) return;               // a block a little older than the last one's hour: kept in it
    if (s.hour !== null) this.close(s.hour);
    s.hour = hr; s.joined = 0; s.left = 0;
  }

  close(h, final = true) {
    const s = this.s;
    // the largest wallets' holding at an hour's end (their share seven days back): ranked from the balance index, so the
    // rows this batch changed are written first
    let wallets = null;
    if (final) { this.flushRows(); wallets = this.walletTop(); } else { const x = this.series.get(h); wallets = x ? x.wallets : null; }
    this.series.set(h, { claimed: s.claimed, kept: s.did[0] + s.did[1], holders: s.holders, joined: s.joined, left: s.left, wallets });
    this.batch.hours.add(h);
  }

  /** What the 100 largest wallets hold (base units): of the 400 largest holders that are not an exchange's (its own
   *  contracts, its published addresses, the deposit addresses learned), those with no code or only a delegation, as
   *  the reader's largest_wallets() ranks them (an address whose code is not known counts as a wallet there too). */
  walletTop(candidates = false) {
    const cand = [];
    let off = 0;
    while (cand.length < TOP * 4) {
      // (with the learned deposit flag: B19, a deposit address learned is an exchange's and no wallet)
      const rows = this.rows(`SELECT a, bal, kind, dep, pub FROM ${this.P}addr WHERE bal > '${ZPAD}' ORDER BY bal DESC LIMIT 500 OFFSET ${off}`);
      for (const r of rows) {
        const x = { a: r.a, bal: dec(r.bal), kind: r.kind, dep: r.dep || 0, pub: r.pub === null || r.pub === undefined ? this.published.has(r.a) : !!r.pub };
        if (this.skip.has(x.a) || !this.isHolder(x.bal) || this.isExchange(x)) continue;
        if (cand.length < TOP * 4) cand.push(x);
      }
      if (rows.length < 500) break;
      off += 500;
    }
    if (candidates) return cand.filter((r) => r.kind === "wallet" || r.kind === null).map((r) => r.a);
    return cand.filter((r) => r.kind === "wallet" || r.kind === null).slice(0, TOP).reduce((a, r) => a + r.bal, 0n);
  }

  /** An address's first change in an hour: how it stood when the hour began. */
  remember(r, hr) {
    if (r.h !== null && r.h >= hr) return;
    const sp = split(r);
    this.batch.hist.push([r.a, hr, r.bal, r.claimed, sp ? sp[0] + sp[1] : 0n, r.inn, r.sent, r.locked]);
    r.h = hr; r.dirty = true;
  }

  isHolder(b) { return b * 1000000n > this.one; }             // more than a millionth of a token

  /** N tokens from F to T: a transfer to oneself moves no balance, so it is no leave and no join (B37: the only holder
   *  sending all it holds to itself counted one of each). */
  move(F, T, N) {
    if (F === T) return;
    this.balance(F, -N); this.balance(T, N);
  }

  /** A balance change and what it does to the holders, their bands and the hour's joined and left. */
  balance(r, d) {
    const was = r.bal;
    r.bal = was + d; r.dirty = true;
    if (this.skip.has(r.a)) return;
    this.hold(was, -1);
    this.hold(r.bal, 1);
    const a = this.isHolder(was), b = this.isHolder(r.bal);
    if (!a && b) this.s.joined++; else if (a && !b) this.s.left++;
  }

  hold(b, k) {
    if (!this.isHolder(b)) return;
    const e = this.holderEdges, s = this.s;
    let i = 0;
    while (i + 1 < e.length && b > e[i + 1]) i++;
    s.holders += k; s.hbands[i].n += k; s.hbands[i].tokens += k > 0 ? b : -b;
  }

  /** One recipient's claim split before and after a transfer: the differences into every counter. */
  moved(c0, b, r) {
    r.dirty = true;
    const a = split(r), s = this.s;
    if (!b && !a) return;
    if (b) {
      for (let i = 0; i < 5; i++) s.did[i] -= b[i];
      const band = s.bands[this.band(c0)];
      band.held -= b[0] + b[1];
      if (b[5]) s.exited--;
    }
    if (a) {
      for (let i = 0; i < 5; i++) s.did[i] += a[i];
      const band = s.bands[this.band(r.claimed)];
      band.held += a[0] + a[1];
      if (a[5]) s.exited++;
    }
    if (c0 !== r.claimed) {
      // the claim's size: its band, the recipients and the claims in order
      if (c0 > 0n) { const o = s.bands[this.band(c0)]; o.n--; o.tokens -= c0; this.unsize(c0); } else s.recipients++;
      if (r.claimed > 0n) { const n = s.bands[this.band(r.claimed)]; n.n++; n.tokens += r.claimed; this.size(r.claimed); } else s.recipients--;
      s.claimed += r.claimed - c0;
    }
  }

  band(c) {
    const e = this.bandEdges;
    let i = 0;
    while (i + 1 < e.length && c >= e[i + 1]) i++;
    return i;
  }

  size(x) { this.sizes.insert(x); }

  unsize(x) { this.sizes.remove(x); }

  /** Rule (b), learned: `F` is an exchange's deposit address from now on and every pending row for it (recipients'
   *  tokens sent to it, filed elsewhere) moves to exchange. Without `always`, only when such rows exist (false when not):
   *  a forwarder with none pending is marked (dep 2) and learned when a recipient's transfer to it comes (B18, round 3). */
  learn(F, always = false) {
    const own = this.batch.pend.filter((p) => p[0] === F.a);
    const stored = this.rows(`SELECT sender, amount FROM ${this.P}pending WHERE dest = ?`, F.a);
    if (!always && !own.length && !stored.length) return false;
    F.dep = 1; F.dirty = true;
    this.batch.pend = this.batch.pend.filter((p) => p[0] !== F.a);
    this.batch.learned.push(F.a);
    for (const [sender, x] of stored.map((r) => [r.sender, dec(r.amount)]).concat(own.map((p) => [p[1], p[2]]))) {
      const r = this.get(sender), b = split(r);
      r.ex += x;
      this.moved(r.claimed, b, r);
      this.genesis.learned(r, F.a);
    }
    return true;
  }

  venues(ts, N) {
    const m = Math.floor(ts / 60) * 60;
    this.vmin.set(m, (this.vmin.get(m) || 0n) + N);
    this.batch.vmin.add(m);
  }

  /** The batch's rows, pending transfers, minutes and burns written, the counters and the cursor with them. */
  /** The batch's changed address rows written (and their first-change-in-the-hour records). */
  flushRows() {
    const b = this.batch;
    let w = 0;
    for (const r of b.rows.values()) {
      if (!r.dirty) continue;
      const v = [enc(r.bal), enc(r.claimed), String(r.inn), String(r.sent), String(r.locked), String(r.ex), String(r.pool), r.kind, r.owner, r.until, String(r.lkIn), r.h, r.dep, r.n, writeGenesisAddr(r.g)];
      if (r.isNew) this.run(`INSERT INTO ${this.P}addr (a, bal, claimed, inn, sent, locked, ex, pool, kind, owner, until, lk_in, h, dep, n, g, pub) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, r.a, ...v, r.pub ? 1 : 0);
      else if (r.claimedDirty) this.run(`UPDATE ${this.P}addr SET bal = ?, claimed = ?, inn = ?, sent = ?, locked = ?, ex = ?, pool = ?, kind = ?, owner = ?, until = ?, lk_in = ?, h = ?, dep = ?, n = ?, g = ? WHERE a = ?`, ...v, r.a);
      else this.run(`UPDATE ${this.P}addr SET bal = ?, inn = ?, sent = ?, locked = ?, ex = ?, pool = ?, kind = ?, owner = ?, until = ?, lk_in = ?, h = ?, dep = ?, n = ?, g = ? WHERE a = ?`, v[0], ...v.slice(2), r.a);
      r.isNew = false; r.dirty = false; r.claimedDirty = false;
      w++;
    }
    for (const [a, h, bal, claimed, kept, inn, sent, locked] of b.hist) {
      this.run(`INSERT INTO ${this.P}hist (a, h, bal, claimed, kept, inn, sent, locked) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (a, h) DO NOTHING`, a, h, String(bal), String(claimed),
        String(kept), String(inn), String(sent), String(locked)); w++;
    }
    b.hist = [];
    for (const [a, block, idx, other, amount, kind, c, rc, ts] of b.xfer || []) {
      this.run(`INSERT INTO ${this.P}xfer (a, block, idx, other, amount, kind, c, rc, ts) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT (a, block, idx) DO NOTHING`,
        a, block, idx, other, String(amount), kind, c, rc, ts); w += 2;
    }
    if (b.xfer) b.xfer = [];
    this.stats.rows_written += w;
  }

  flush(closeHour = true) {
    const b = this.batch;
    this.flushRows();
    let w = this.genesis.flush();
    for (const d of b.learned) { this.run(`DELETE FROM ${this.P}pending WHERE dest = ?`, d); w++; }
    for (const [dest, sender, x] of b.pend) { this.run(`INSERT INTO ${this.P}pending (dest, sender, amount) VALUES (?,?,?)`, dest, sender, String(x)); w++; }
    // the minutes to exchanges and DEXs: a day's, the older ones dropped
    const last = Math.max(0, ...this.vmin.keys()), edge = last - MINUTES * 60;
    for (const m of b.vmin) {
      if (this.vmin.has(m)) this.run(`INSERT INTO ${this.P}vmin (m, amount) VALUES (?, ?) ON CONFLICT (m) DO UPDATE SET amount = excluded.amount`, m, String(this.vmin.get(m)));
      else this.run(`DELETE FROM ${this.P}vmin WHERE m = ?`, m);
      w++;
    }
    if ([...this.vmin.keys()].some((m) => m <= edge)) {
      for (const m of [...this.vmin.keys()]) if (m <= edge) this.vmin.delete(m);
      this.run(`DELETE FROM ${this.P}vmin WHERE m <= ?`, edge); w++;
    }
    for (const x of b.burns) { this.run(`INSERT INTO ${this.P}burn (block, idx, ts, amount, sender, tx) VALUES (?,?,?,?,?,?) ON CONFLICT (block, idx) DO NOTHING`, x.block, x.index, x.ts, String(x.amount), x.from, x.tx); w++; }
    // the hour in progress, as it stands (its wallets' holding is taken when it closes), with the hours closed in this batch
    if (closeHour && this.s.hour !== null) this.close(this.s.hour, false);
    for (const h of b.hours) {
      const x = this.series.get(h);
      this.run(`INSERT INTO ${this.P}series (h, claimed, kept, holders, joined, left, wallets) VALUES (?,?,?,?,?,?,?) ON CONFLICT (h) DO UPDATE SET claimed = excluded.claimed, ` +
        "kept = excluded.kept, holders = excluded.holders, joined = excluded.joined, left = excluded.left, wallets = excluded.wallets",
        h, String(x.claimed), String(x.kept), x.holders, x.joined, x.left, x.wallets === null || x.wallets === undefined ? null : String(x.wallets));
      w++;
    }
    this.foldDay();
    this.run(`INSERT INTO ${this.P}meta (k, v) VALUES ('state', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, toText(this.s)); w++;
    this.stats.rows_written += w;
  }

  // ---------- figures ----------
  tokens(x) { return Number(x) / this.scale; }

  /** The median claim, in tokens. */
  median() {
    const z = this.sizes, n = z.length;
    if (!n) return null;
    return n % 2 ? this.tokens(z.at((n - 1) / 2)) : this.tokens(z.at(n / 2 - 1) + z.at(n / 2)) / 2;
  }

  /** Tokens recipients sent to an exchange or a DEX pool in the minutes after `now` less 24 hours (the reader's: the
   *  minutes later than the as-of minute less 1,440). */
  venues24(now) {
    const edge = Math.floor(now / 60) * 60 - MINUTES * 60;
    let sum = 0n;
    for (const [m, v] of this.vmin) if (m > edge && m <= now) sum += v;
    return sum;
  }

  /** The figures as numbers, nothing rounded: what the agreement test compares and what `lg` is built from. `now`: the
   *  as-of time (seconds), by default the cursor block's. */
  exact(now = this.s.ts) {
    const s = this.s, t = (x) => this.tokens(x), claimed = t(s.claimed), D = this.distribution(), funded = D === null ? null : t(D);
    const did = s.did.map(t), held = t(s.did[0] + s.did[1]), venues = t(this.venues24(now || 0));
    const supply = this.cfg.supply || null;
    // the burn's windows from the running sums, the day's once (E08: no scan of every burn per snapshot)
    const since = (days) => this.burnedSince(now - days * 86400), day = t(since(1));
    const burners = [...this.burners].sort();
    return {
      block: s.cursor, ts: s.ts, transfers: s.transfers,
      // the distribution's size and every share of it null while it is unknown (B02): never 0% of nothing
      genesis: { tokens: funded, claimed, share: funded ? claimed / funded : null, recipients: s.recipients, held, held_share: claimed ? held / claimed : null,
        median: this.median(), exited: s.exited, exited_share: s.recipients ? s.exited / s.recipients : 0, to_venues_24h: venues,
        to_venues_share: claimed ? venues / claimed : 0 },
      did: CATS.map((k, i) => ({ key: k, label: CAT_LABEL[k], tokens: did[i], share: claimed ? did[i] / claimed : 0 })),
      bands: s.bands.map((b, i) => ({ label: BAND_LABELS[i], recipients: b.n, tokens: t(b.tokens), share: funded ? t(b.tokens) / funded : null,
        held_share: b.tokens > 0n ? t(b.held) / t(b.tokens) : null })),
      holders: { count: s.holders, ...this.holderChange(now), wallets_top: this.walletsNow, bands: s.hbands.map((b, i) => ({ label: HOLDER_LABELS[i], holders: b.n, tokens: t(b.tokens), share: supply ? t(b.tokens) / supply : null })) },
      burn: { tokens: t(s.burned), share: supply ? t(s.burned) / supply : null, transfers: s.burns, last_24h: day,
        per_hour: day / 24, per_day: t(since(7)) / 7, from: burners, treasury: burners[0] || null, days: this.burnDaily(now) },
    };
  }

  /** Which lists each part of the figures needs (an absent one makes that part null, never 0):
   *  - `exclude` (and the distributor, and the block claims count from): everything about claims (genesis, did, bands, the
   *    largest recipients, the series' claimed and held shares, a wallet's claim): without it any payment from the
   *    distributor would count as a claim.
   *  - `vesting`: what is still held (held plus locked: genesis held, held_share, exited; did's locked, exchange, pool and
   *    elsewhere; the bands' still held; the largest recipients' held, 24-hour change, exited and where; the series' held
   *    share; a wallet's held and where): a vesting contract the chain cannot tell would be read as moved elsewhere.
   *  - `exchange` and `pools`: where moved tokens went (did's exchange, pool and elsewhere; to exchanges and DEXs over 24
   *    hours; the largest recipients' where; a wallet's where) and, `exchange`, the largest wallets (exchanges are left
   *    out of them); `pools` and `vesting`, the largest holders' `what`.
   *  - `burn`: the burn. `holders` (the balances from the token's first block): holders, their bands, the largest holders,
   *    the largest wallets, the series' holders, joined and left, a wallet's balance. `supply`: every share of supply. */
  get parts() {
    const k = this.known, cov = this.covered();
    // and each only as far as the ledger's own coverage reaches (B01): holders (and the burn, a total since the token's
    // first block) need the balances read from that block, claims every block from the facts' `flows_from`
    const c = k.exclude && this.claimsFrom && cov.claims, h = k.holders && cov.holders;
    return { claims: c, held: c && k.vesting, where: c && k.vesting && k.exchange && k.pools, venues: c && k.exchange && k.pools,
      holders: h, what: k.pools && k.vesting, wallets: h && k.exchange && !!this.cfg.supply, burn: k.burn && h && cov.burn !== false };
  }

  /** `lg`, what readers are sent: the figures in the shapes of the page's base file (genesis, did, bands, holders, burn,
   *  tokens to the cent and shares to six places, as preview/rehearsal.py writes them), as of the cursor's block, each
   *  part null while a list it needs is absent (`parts`). null before anything is applied. */
  wire(now = this.s.ts) {
    if (this.s.cursor === null) return null;
    const x = this.exact(now), g = x.genesis, at = isoS(x.ts), P = this.parts;
    const keep = (ok, v) => (ok ? v : null);
    const wire = {
      block: x.block, ts: at,
      genesis: P.claims ? { tokens: r2(g.tokens), claimed: r2(g.claimed), share: r6(g.share), recipients: g.recipients, held: keep(P.held, r2(g.held)),
        held_share: keep(P.held, r6(g.held_share)), median: r2(g.median), exited: keep(P.held, g.exited), exited_share: keep(P.held, r6(g.exited_share)),
        to_venues_24h: keep(P.venues, r2(g.to_venues_24h)), to_venues_share: keep(P.venues, r6(g.to_venues_share)) } : null,
      did: P.claims ? { at, rows: x.did.map((r, i) => { const ok = i === 0 || (i === 1 ? P.held : P.where); return { key: r.key, label: r.label, tokens: keep(ok, r2(r.tokens)), share: keep(ok, r6(r.share)) }; }) } : null,
      bands: P.claims ? { rows: x.bands.map((b) => ({ label: b.label, recipients: b.recipients, tokens: r2(b.tokens), share: r6(b.share), held_share: keep(P.held, r6(b.held_share)) })),
        median: r2(g.median), edges: BANDS } : null,
      holders: P.holders ? { count: x.holders.count, change_24h: x.holders.change_24h, since_launch: x.holders.since_launch, at_launch: x.holders.at_launch,
        wallets_top: P.wallets && x.holders.wallets_top ? { share: r6(x.holders.wallets_top.share), change_7d: r6(x.holders.wallets_top.change_7d) } : null,
        bands: x.holders.bands.map((b) => ({ label: b.label, holders: b.holders, tokens: r2(b.tokens), share: r6(b.share) })) } : null,
      // (no dollars: no card draws them, the buyback card's money is the treasury's daily inflow; finding 4, 5 Dec 2026)
      burn: P.burn ? { tokens: r2(x.burn.tokens), share: r6(x.burn.share), last_24h: r2(x.burn.last_24h), per_hour: r2(x.burn.per_hour),
        per_day: r2(x.burn.per_day), spent_24h: null, transfers: x.burn.transfers, from: x.burn.from, treasury: x.burn.treasury,
        // every UTC day's burned tokens from the first day covered (B20)
        days: x.burn.days && { from: x.burn.days.from, tokens: x.burn.days.tokens.map(r2) },
        list: this.burnList.slice(-BURN_LIST).reverse().map((b) => ({ ts: isoS(b.ts), tokens: r2(this.tokens(b.amount)), tx: b.tx })) } : null,
    };
    return { ...wire, genesis_distribution: this.genesis.figures(wire.genesis, wire.bands, now) };
  }

  /** The wallet lookup's row for `a`, in the shape of the reader's wallet files (preview/rehearsal.py write_wallets()):
   *  [rank, received, held (in the address or a vesting contract it owns), where its claim is in thousandths (held,
   *  locked, exchange, pool, elsewhere), its movements in all, its latest MOVES movements [unix time, tokens, kind code,
   *  to], its balance]; an address that claimed nothing [null, 0, 0, null, 0, [], balance]. Ties in claim share a rank
   *  (the reader breaks them by address). Two reads by key and the latest MOVES movements: nothing scans. null when the
   *  ledger has no such recipient or holder. */
  walletRow(addr, view = null) {
    const a = lc(addr), P = this.parts, t = (x) => this.tokens(x);
    if (this.s.cursor === null || !/^0x[0-9a-f]{40}$/.test(a)) return null;
    const got = this.rows(`SELECT * FROM ${this.P}addr WHERE a = ?`, a)[0];
    if (!got) return null;
    const r = this.row(got), bal = P.holders ? r2(t(r.bal)) : null;
    // the zero and the burn addresses are never holders, whatever is known (round 3): no row unless they claimed
    if (this.skip.has(a) && !(r.claimed > 0n)) return null;
    if (P.holders && !this.isHolder(r.bal) && !(r.claimed > 0n)) return null;
    const rank = P.claims && r.claimed > 0n ? this.sizes.length - this.sizes.atMost(r.claimed) + 1 : null;
    const meta = { address: a, block: this.s.cursor, as_of: isoS(this.s.ts), recipients: P.claims ? this.s.recipients : null };
    if (view === "genesis") {
      const original = rank === null ? null : this.genesis.wallet(r, rank, bal, MOVES);
      const received = !P.claims ? null : t(r.claimed);
      return { ...meta, view, cats: GENESIS_CATS, kinds: GENESIS_KINDS, transfers_kept: MOVES,
        ...(original || { row: [rank, received, null, null, null, [], bal], genesis: null }) };
    }
    let row;
    if (rank !== null) {
      const sp = split(r);
      const moves = this.rows(`SELECT block, idx, ts, amount, kind, other FROM ${this.P}xfer WHERE a = ? ORDER BY block DESC, idx DESC LIMIT ${MOVES}`, a);
      row = [rank, r2(t(r.claimed)), P.held ? r2(t(sp[0] + sp[1])) : null,
        P.where ? sp.slice(0, 5).map((x) => Math.round((1000 * t(x)) / t(r.claimed))) : null, r.n,
        moves.map((m) => [m.ts, r2(t(dec(m.amount))), m.kind, m.other.slice(2)]), bal];
    } else {
      const amount = P.claims ? 0 : null;
      row = [null, amount, amount, null, amount, [], bal];
    }
    return { ...meta, cats: CATS, kinds: KINDS, transfers_kept: MOVES, row };
  }

  // ---------- the hourly series and the two lists ----------
  /** Every hour from the first claim's to the one `now` falls in, at its end (the hour in progress as it stands): a
   *  level carries on through an hour without a transfer, its joined and left are zero. [] before the first claim. */
  hours(now = this.s.ts) {
    const s = this.s;
    if (!s.first_claim || s.hour === null) return [];
    const h0 = Math.floor(s.first_claim.ts / 3600), h1 = Math.max(s.hour, Number.isFinite(now) ? Math.floor((now - 1) / 3600) : s.hour);
    const out = [];
    let last = null;
    for (const [h, x] of this.series) if (h < h0) last = x; else break;
    for (let h = h0; h <= h1; h++) {
      const x = this.series.get(h);
      if (x) last = x;
      out.push(x ? { h, ...x } : { h, claimed: last ? last.claimed : 0n, kept: last ? last.kept : 0n, holders: last ? last.holders : 0, joined: 0, left: 0,
        wallets: last ? last.wallets : null });
    }
    return out;
  }

  /** The holders' count 24 hours back and at the first claim's hour's end, from the series (the reader's change_24h,
   *  since_launch and at_launch). */
  holderChange(now) {
    // anchored at the first claim's hour: unknown while the claims are (round 3, defect 4: a `from_block` given late left
    // them anchored at a payment filed as a claim under no window)
    if (!this.parts.claims) return { change_24h: null, since_launch: null, at_launch: null };
    const c = this.hours(now).map((x) => x.holders), n = c.length;
    if (!n) return { change_24h: null, since_launch: null, at_launch: null };
    return { change_24h: n > 24 ? c[n - 1] - c[n - 25] : null, since_launch: c[n - 1] - c[0], at_launch: c[0] };
  }

  /** `lgs`: the hourly series in the shape of the base's `hourly` (its market part aside). null before the first claim. */
  seriesWire(now = this.s.ts) {
    const hs = this.hours(now), P = this.parts;
    // every hour from the first claim's: the whole series is unknown while the claims are (round 3, defect 4)
    if (!hs.length || !P.claims) return null;
    // shares of the distribution: null while its size is unknown (B02)
    const D = this.distribution(), f = D === null ? null : this.tokens(D), sh = (x) => r6(this.tokens(x) / f);
    return { ts: hs.map((x) => isoH(x.h)), claimed_share: P.claims && f ? hs.map((x) => sh(x.claimed)) : null, held_share: P.held && f ? hs.map((x) => sh(x.kept)) : null,
      holders: P.holders ? hs.map((x) => x.holders) : null, joined: P.holders ? hs.map((x) => x.joined) : null, left: P.holders ? hs.map((x) => x.left) : null,
      ...this.genesis.series(now) };
  }

  /** How an address stood when hour `h` began: its first record at or after that hour, else as it stands now. */
  pastOf(r, h) {
    const x = this.rows(`SELECT bal, claimed, kept FROM ${this.P}hist WHERE a = ? AND h >= ? ORDER BY h LIMIT 1`, r.a, h)[0];
    if (x) return { bal: dec(x.bal), claimed: dec(x.claimed), kept: dec(x.kept) };
    const sp = split(r);
    return { bal: r.bal, claimed: r.claimed, kept: sp ? sp[0] + sp[1] : 0n };
  }

  /** What a top holder is, where the ledger knows: a name the facts give, a DEX pool, a vesting contract, a contract. */
  what(r) {
    if (this.names.has(r.a)) return this.names.get(r.a);
    if (this.pools.has(r.a) || r.kind === "pool") return "DEX pool";
    if (this.vesting.has(r.a) || r.kind === "vesting") return "Vesting contract";
    if (r.kind === "contract") return "Contract";
    return null;
  }

  /** The largest wallets' share of supply now (from the balance index) and its change since the hour seven days back
   *  began, in points, once the series is more than seven days long (the reader's wallets_top); kept for `lg`. */
  walletsShare(now = this.s.ts) {
    const supply = this.cfg.supply;
    if (!supply) return (this.walletsNow = { share: null, change_7d: null });
    const share = this.tokens(this.walletTop()) / supply, hs = this.hours(now);
    let change = null;
    if (hs.length > 7 * 24) {
      const b7 = Math.floor((now - 7 * 86400) / 3600), then = hs.find((x) => x.h === b7 - 1);
      if (then && then.wallets !== null && then.wallets !== undefined) change = share - this.tokens(then.wallets) / supply;
    }
    return (this.walletsNow = { share, change_7d: change });
  }

  /** The two lists, exact, as of `now` (seconds): the largest recipients by claim with what they hold and its change
   *  since the hour 24 hours back began (the claim left out: a claim and nothing else reads 0), and the largest holders
   *  (never zero or a burn address) with their change since the hour seven days back began. Each change is exact at a
   *  whole hour (the reader's as-of times); between, it reaches back to that hour's start. */
  recipientRows() {
    return this.rows(`SELECT * FROM ${this.P}addr WHERE claimed > '${ZPAD}' ORDER BY claimed DESC, a ASC LIMIT ${TOP}`).map((r) => this.row(r));
  }

  listsExact(now = this.s.ts, recipientRows = this.recipientRows()) {
    const t = (x) => this.tokens(x), D = this.distribution(), funded = D === null ? null : t(D), supply = this.cfg.supply || null;
    const h24 = Math.floor((now - 86400) / 3600), h7 = Math.floor((now - 7 * 86400) / 3600);
    // the documented tie-break (equal claims by address, ascending) in SQL before the limit (B38: 160 equal claims kept the
    // wrong 120 of them when the order was finished in JS)
    const recipients = recipientRows.map((r) => {
        const sp = split(r), still = sp[0] + sp[1], p = this.pastOf(r, h24), got = t(r.claimed);
        return { address: r.a, tokens: got, held: t(still), share: funded ? got / funded : null, held_24h: t(p.kept), claimed_24h: t(p.claimed),
          change_24h: t(still - p.kept - (r.claimed - p.claimed)), exited: sp[5],
          where: Object.fromEntries(CATS.map((k, i) => [k, got ? t(sp[i]) / got : 0])) };
      });
    const holders = this.rows(`SELECT * FROM ${this.P}addr WHERE bal > '${ZPAD}' ORDER BY bal DESC LIMIT ${TOP + this.skip.size}`).map((r) => this.row(r))
      .filter((r) => !this.skip.has(r.a) && this.isHolder(r.bal)).slice(0, TOP).map((r) => {
        const p = this.pastOf(r, h7);
        return { address: r.a, balance: t(r.bal), share: supply ? t(r.bal) / supply : null, change_7d: t(r.bal - p.bal), what: this.what(r) };
      });
    this.walletsShare(now);
    return { recipients, holders };
  }

  /** The latest LATEST claims, newest first, as the ledger files them (B17: a payment to an address in `exclude` is none,
   *  and one named late leaves; a distributor named late is a new ledger, which files every claim from the start):
   *  [{ts, address, tokens, tx}], the shape of the page's Latest claims rows. null while claims are unknown. */
  latestClaims() {
    if (!this.parts.claims) return null;
    return (this.s.latest || []).slice(-LATEST).reverse().map((c) => ({ ts: isoS(c.ts), address: c.a, tokens: r2(this.tokens(c.amount)), tx: c.tx }));
  }

  /** `lgl`: the two lists in the base's shapes (its `top` and `holders.top`), tokens to the cent. */
  lists(now = this.s.ts) {
    if (this.s.cursor === null) return null;
    const recipientRows = this.recipientRows();
    const x = this.listsExact(now, recipientRows), P = this.parts, keep = (ok, v) => (ok ? v : null);
    return { at: isoS(now), claims: this.latestClaims(),
      recipients: P.claims ? x.recipients.map((r) => ({ address: r.address, tokens: r2(r.tokens), held: keep(P.held, r2(r.held)), share: r6(r.share),
        held_24h: keep(P.held, r2(r.held_24h)), claimed_24h: r2(r.claimed_24h), change_24h: keep(P.held, r2(r.change_24h)), exited: keep(P.held, r.exited),
        where: P.where ? Object.fromEntries(CATS.map((k) => [k, Math.round(r.where[k] * 1e4) / 1e4])) : null })) : null,
      holders: P.holders ? x.holders.map((r) => ({ address: r.address, balance: r2(r.balance), share: r6(r.share), change_7d: r2(r.change_7d), what: keep(P.what, r.what) })) : null,
      genesis_recipients: this.genesis.recipients(recipientRows, now) };
  }
}

/** The log's bounds as kept with its cursor (round 5). */
function readLog(L) {
  const r = L.rows("SELECT v FROM lg_logmeta WHERE k = 'log'")[0];
  return r ? JSON.parse(r.v) : { first: null, cursor: null, ts: null, hash: null };
}

/** A replay (round 5): the other generation of the derived tables derived from the log by the same derive() with the
 *  facts now in force, a bounded number of transfers at a time (whole blocks), resumable across an eviction, then swapped
 *  in. Round 6: what is resumed is decided by the generation record alone (genRecord()): the build it names, for these
 *  same facts, whose own state agrees (absent with its tables empty, or this ledger and these facts). Anything else is
 *  begun again: the other prefix's tables dropped and the record naming the new build, in one transaction. Nothing reads
 *  the chain: what the chain said of addresses is the input table lg_kind. */
export class Replay {
  constructor(storage, cfg) {
    this.storage = storage;
    const sql = storage.sql, g = genRecord(sql);
    this.P = g.live === "lg_" ? "lgr_" : "lg_";
    this.facts = factsDigest(cfg);
    this.resumed = !!(g.build && g.build.P === this.P && g.build.facts === this.facts && this.intact(cfg));
    if (!this.resumed) {
      storage.transactionSync(() => {
        for (const t of tables(this.P)) sql.exec(`DROP TABLE IF EXISTS ${t}`);
        putGen(sql, { live: g.live, build: { P: this.P, facts: this.facts } });
      });
    }
    this.L = new Ledger(storage, { ...cfg }, { prefix: this.P, shadow: true });
  }

  /** Whether the build generation's own tables are what the record says: its state for this ledger and these facts, or
   *  no state and nothing in its tables (begun, nothing derived yet). */
  intact(cfg) {
    const sql = this.storage.sql, P = this.P;
    const empty = () => tables(P).every((t) => !hasTable(sql, t) || !sql.exec(`SELECT 1 FROM ${t} LIMIT 1`).toArray().length);
    const m = hasTable(sql, P + "meta") ? sql.exec(`SELECT v FROM ${P}meta WHERE k = 'state'`).toArray()[0] : null;
    if (!m) return empty();
    // (and every one of its tables there: a generation missing one is no generation, round 7)
    const st = fromText(m.v);
    const waves = st.genesis?.waves.slice(1).map(({ from_block, label }) => ({ from_block, label }));
    return st.v === 1 && st.key === cfg.key && !!waves && JSON.stringify(waves) === JSON.stringify(normalizeGenesisWaves(cfg.genesis_waves) || []) &&
      st.facts === this.facts && tables(P).every((t) => hasTable(sql, t));
  }

  /** Derive until `deadline` (ms since the epoch), at most `max` transfers a range: true once at the log's cursor. */
  step(deadline, max = 3000, chunks = Infinity) { return this.L.catchUp(deadline, max, chunks); }

  /** The replayed generation made the live one, in one transaction with the record (the old one garbage from then);
   *  the day's rows written so far (the live ledger's and the replay's) carried into it. `live`: the ledger that was
   *  live. */
  swap(live) {
    const day = new Date().toISOString().slice(0, 10), L = this.L, sql = this.storage.sql;
    this.storage.transactionSync(() => {
      L.foldDay();
      L.s.rows_day = { day, written: L.rowsToday(day) + (live ? live.rowsToday(day) : 0) };
      L.run(`INSERT INTO ${L.P}meta (k, v) VALUES ('state', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, toText(L.s));
      putGen(sql, { live: this.P, build: null });
    });
    this.old = live ? live.P : null;
  }
}

/** A replay given up (the facts it was for are no longer wanted): the record names no build, so its tables are garbage. */
export function abandonBuild(storage) {
  const g = genRecord(storage.sql);
  if (!g.build) return false;
  storage.transactionSync(() => putGen(storage.sql, { live: g.live, build: null }));
  return true;
}

/** One table of a generation the record does not name dropped (garbage: after a swap or a replay given up): how many
 *  are left. Never the live generation or the one being built. */
export function dropGarbage(storage) {
  const sql = storage.sql, g = genRecord(sql);
  const left = GENS.filter((P) => P !== g.live && !(g.build && g.build.P === P)).flatMap(tables).filter((t) => hasTable(sql, t));
  if (left.length) sql.exec(`DROP TABLE IF EXISTS ${left[0]}`);
  return Math.max(0, left.length - 1);
}
