// The relay: one Worker routed at varmonitor.xyz/live/*, with one Durable Object (`Relay`, one instance named "live")
// that reads the venues' public streams, an EVM chain and the Protocol Treasury, and fans the events out to every open
// page over one WebSocket each, so every reader sees the same numbers. AGENTS.md, "The relay", says why and how.
//
//   GET /live/stream       WebSocket (Hibernation API): a snapshot or a resume, then frames (relay/hub.js has the format)
//   GET /live/state.json   the same snapshot with the last 100 events, cacheable for two seconds
//   anything else          404
//
// The object runs on its alarm: every tick it reads the operator's launch facts (KV namespace OPS, key `launch`, written
// from the owner's Mac with wrangler; there is no public write path), Variational's docs (every ten minutes; every
// minute from 24 hours before `at` until a token is accepted and for an hour after the sections it reads change), the treasury
// every 5 s (it is paid about once a minute, a few transactions at a time), the token's chain every 5 s once there is a
// token, and it keeps the venues' sockets open from ten minutes before `at`. Venue messages arrive between ticks and go
// out at most every FRAME_MS. Before the venues open (no outbound socket, no timer) the object may hibernate between
// alarms; its state is saved before each frame is sent, so a reader's place survives that.
//
// A second object, `rehearsal`, runs the same code for a dress rehearsal on Cloudflare: its own launch facts and reset (OPS
// keys `rehearsal_launch`, `rehearsal_reset`) and its own memory, reached only by a signed session at /live/rehearsal/stream and
// /live/rehearsal/state.json. The operator logs in with the OPS key `rehearsal` (absent: the path does not exist, and the object
// stops its clock within a minute). Its messages to the owner start "(rehearsal)".
//
// Alerts: once the venues are open the object tells the owner, through the watch's Notify entrypoint, when a venue's
// feed is down for five minutes (and when it is back), when the price's reference exchange changes because the larger
// one stopped, when the treasury or the token's chain reader fails repeatedly, and when the docs have gone unread for an
// hour; each kind at most once in 30 minutes, at most ten messages an hour in all (alert()).
//
// The operator's reset: a new value in the KV key `reset` (any text, once per value) makes the object drop its ticker,
// bars, events and venue state, close every reader's socket and start a new epoch, so a rehearsal never needs the Worker
// deleted. Only the KV namespace can set it; nothing reachable from varmonitor.xyz writes there.
//
// Local runs only (wrangler dev --var ...): VENUE_URLS {"bybit": "ws://..."}, VENUE_REST {"kucoin": "http://.../bullet-
// public", "coinbase": "http://..."} (a venue's REST address: KuCoin's connect token, Coinbase's stats), CHAIN_RPC
// {"arbitrum": ["http://..."]}, DOCS_URL, LAUNCH (launch facts, as the operator's KV value), TREASURY=off, and the
// cadences TICK_MS, IDLE_TICK_MS, CHAIN_MS, TREASURY_MS, DOCS_MS, DOCS_SLOW_MS, FRAME_MS, LOOKBACK (blocks). The deployed
// Worker sets none of them.

import { Hub } from "./hub.js";
import { login as rehearsalLogin, readSession } from "./rehearsal.js";
import { Opening } from "./opening.js";
import { Market, VenueLink, ADAPTERS, own, SYMBOL, plausibleMarketTime } from "./venues.js";
import { CHAINS, TREASURY, TRANSFER, Rpc, burnSet, amountOf, LogReader, tokenFilters, tokenEvents, treasuryFilters, treasuryEvents, erc20, ledgerTransfers, agreedRange, agreedClaimRange, checkLedgerRange, stampLedgerLogs, RangeRefused, pad } from "./chain.js";
import { Ledger, Replay, abandonBuild, dropGarbage, factsDigest, genRecord } from "./ledger.js";
import { normalizeGenesisWaves } from "./genesis.js";
import { kindsOf, kindsMemo, publishedOn, POOL_MANAGER } from "./classify.js";
import EXCHANGES from "../pipeline/config/exchange_addresses.json" with { type: "json" };
import { DOCS_URL, SECTIONS, sectionOf, candidates, order, isVar, decide } from "./docs.js";
import { TREASURY_MIRROR_PATH, treasurySlice, validateTreasurySlice } from "./treasury-mirror.js";
import { RehearsalAdmission } from "./rehearsal-admission.js";
import { PAYOUTS_PATH, payoutQuery, payoutSlice, payoutHistory } from "./genesis-payouts.js";
import { verifyPayoutPublisher } from "./payout-publisher.js";

const UA = "variational-monitor-relay (+https://varmonitor.xyz)";
const DEFAULTS = { TICK_MS: 5000, IDLE_TICK_MS: 20000, CHAIN_MS: 5000, TREASURY_MS: 5000, DOCS_MS: 60000, DOCS_SLOW_MS: 600000,
  DOCS_LEAD_MS: 86400000, DOCS_HOT_MS: 3600000, OPS_MS: 60000, FRAME_MS: 500,
  HB_MS: 30000, SAVE_MS: 30000, STATUS_MS: 10000, VENUE_LEAD_MS: 600000, LIST_MS: 30000, CODE_MS: 3600000, LEDGER_QUEUE: 360,
  // the ledger: transfers applied a tick at most; a stopped ledger tries again this often; told when behind this long
  LEDGER_CAP: 3000, LEDGER_RETRY_MS: 60000, LEDGER_BEHIND_MS: 600000, AUDIT_MS: 3600000,
  // the ledger's own reads (what the queue lost, the blocks before the facts' first): at most this many a tick, each up
  // to LEDGER_SPAN chain spans long (a range refused is halved), so catching up from the token's first block is not a burst
  LEDGER_READS: 8, LEDGER_SPAN: 20,
  // and at most LEDGER_MS of a tick's wall time: what is left waits for the next tick, so the ticker is never late for it
  LEDGER_MS: 1500,
  // and at most LEDGER_KINDS new addresses looked up for one range (five batched requests): a range with more is cut
  LEDGER_KINDS: 500,
  // (round 13) addresses in one lookup request, the lookups of a range split across this many endpoints at once, and the
  // ledger's share of a tick while it is behind the reader (0: LEDGER_MS)
  LEDGER_KINDS_BATCH: 100, LEDGER_LOOKUP_PAR: 3, LEDGER_MS_BEHIND: 0,
  // the ledger's rows written in a UTC day, as the runtime counts them (0: no budget). Set in wrangler.toml at deploy,
  // far below the plan's daily rows: at it the ledger stops itself until the next day (or the operator's word), so the
  // object's own writes (its alarm, its saved state) are never at risk
  LEDGER_ROWS_DAY: 0,
  // a chain reader's poll (the review's third round): at most READ_MS in all, its heads' step at most HEAD_MS (on as soon
  // as two endpoints agree); trouble when the second head trails the leader by more than LAG_S of blocks, or the range's
  // end stands for STUCK_MS while the leader's head moves
  READ_MS: 2500, HEAD_MS: 1200, LAG_S: 60, STUCK_MS: 60000,
  // the wallet lookup (item 7): an object answers at most this many a second; past it, 429
  WALLET_RPS: 50,
  // readers (spec 49): frames come every FRAME_MS up to FRAME_READERS sockets, then FRAME_MS more for each FRAME_READERS
  // more, never slower than FRAME_MAX_MS; past MAX_READERS a new socket is refused (503, Retry-After) and its page reads
  // the snapshot from the edge every 30 s instead, saying `As of`. The ledger counts as live while within LEDGER_LAG_S of
  // the chain reader's block.
  FRAME_READERS: 2000, FRAME_MAX_MS: 5000, MAX_READERS: 20000, LEDGER_LAG_S: 36,
  // alerts: a venue down this long; this many failed reads in a row (the public treasury and token chain every 5 s); the
  // docs unread this long; one message of a kind per cooldown; at most ALERT_CAP messages an hour
  ALERT_VENUE_MS: 300000, ALERT_TREASURY_FAILS: 6, ALERT_CHAIN_FAILS: 12, ALERT_DOCS_MS: 3600000, ALERT_COOLDOWN_MS: 1800000, ALERT_CAP: 10,
  // a tick ends TICK_SPARE_MS before the next is due (round 2, item 4): every call it awaits waits no longer than what is
  // left of that, and each kind no longer than its own bound: the OPS keys (read together), the docs, the ERC-20 checks,
  // a message to the owner (at least 500 ms however late), each venue's upkeep (VENUE_EACH_MS), the largest wallets'
  // code, the distributor's balance; the readers and the ledger take their READ_MS and LEDGER_MS out of what is left
  TICK_SPARE_MS: 1500, OPS_WAIT_MS: 1000, DOCS_WAIT_MS: 4000, ERC20_WAIT_MS: 1500, SEND_WAIT_MS: 2000, VENUE_EACH_MS: 150, CODE_WAIT_MS: 1500, CHECK_WAIT_MS: 1500 };
// the two objects: the launch's own, and the dress rehearsal's (its facts, reset and secret under their own OPS keys)
export { SYMBOL };
export const ROLES = {
  live: { launch: "launch", reset: "reset", ledger: "ledger", rows: "ledger_rows_day", tag: "" },
  rehearsal: { launch: "rehearsal_launch", reset: "rehearsal_reset", ledger: "rehearsal_ledger", rows: "rehearsal_ledger_rows_day", secret: "rehearsal", tag: "(rehearsal) " },
};
const VENUE_NAME = { bybit: "Bybit", binance: "Binance", okx: "OKX", upbit: "Upbit", bithumb: "Bithumb", coinbase: "Coinbase", kucoin: "KuCoin",
  gate: "Gate", bitget: "Bitget", mexc: "MEXC", hyperliquid: "Hyperliquid" };
const nameOf = (key) => own(VENUE_NAME, String(key).split(":")[0]) || key;
const iso = (ms) => new Date(ms).toISOString().slice(0, 19) + "Z";
const lc = (a) => String(a || "").toLowerCase();
const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const short = (e) => String((e && e.message) || e).slice(0, 160);
/** `p`, waited for at most `ms` (round 2, item 4): what it does carries on, the tick does not wait for it. */
async function within(p, ms, what) {
  let t;
  try { return await Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(`${what} took longer than ${Math.round(ms)} ms`)), Math.max(0, ms)); })]); }
  finally { clearTimeout(t); }
}
async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The relay's settings: the constants, and in a local run the overrides wrangler dev passes. */
export function settings(env = {}) {
  const s = {};
  for (const [k, v] of Object.entries(DEFAULTS)) s[k] = Number.isFinite(+env[k]) && +env[k] > 0 ? +env[k] : v;
  const rpc = parse(env.CHAIN_RPC) || {};
  // CHAIN_KEYED (a secret the owner types with `wrangler secret put CHAIN_KEYED`, never in the repository): {"chain":
  // "https://<a keyed endpoint>"}, asked first on its chain; the public endpoints stay behind it, and without it nothing
  // changes. Only its host is ever shown (`src.endpoints`).
  const keyed = parse(env.CHAIN_KEYED) || {};
  s.keyed = Object.keys(keyed).filter((k) => own(CHAINS, k) && /^https:\/\//.test(keyed[k]));
  s.chains = Object.fromEntries(Object.entries(CHAINS).map(([k, c]) => [k, { ...c, rpc: [...(s.keyed.includes(k) ? [keyed[k]] : []), ...(rpc[k] || c.rpc)],
    lookback: Number.isFinite(+env.LOOKBACK) && env.LOOKBACK !== undefined ? +env.LOOKBACK : c.lookback }]));
  s.venueUrls = parse(env.VENUE_URLS) || {};
  s.venueRest = parse(env.VENUE_REST) || {};
  s.docsUrl = env.DOCS_URL || DOCS_URL;
  s.treasury = env.TREASURY === "off" ? null : TREASURY;
  s.treasuryArchive = s.treasury && !rpc[TREASURY.chain] ? "https://arb-one.api.pocket.network" : null;
  s.publicArmRequired = env.PUBLIC_VAR_AUTH_REQUIRED === "on";
  s.launchVar = parse(env.LAUNCH);
  return s;
}

// Unscheduled listings are intentional. Never coerce a malformed OPS value into an unscheduled listing.
// Match the page's UTC calendar check, including rollover on 29 February and 24:00.
function validSchedule(at) {
  return at == null || at === "" || (typeof at === "string" && /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/.test(at)
    && Number.isFinite(Date.parse(at)) && new Date(at).toISOString().slice(0, 10) === at.slice(0, 10));
}

const authorizedLaunch = op => op?.public_armed === true && validSchedule(op.at);

/** The launch facts readers are sent: the operator's (KV) over what the docs watcher found. */
export function factsOf(operator, found, extra = {}) {
  const op = operator || {}, f = found || {};
  const token = op.token ? lc(op.token) : f.token || null;
  const out = {
    at: op.at === "" ? null : op.at ?? null,
    // a venue the relay has an adapter for (its own entry: round 2, item 3) and a symbol of the shape SYMBOL allows
    venues: validSchedule(op.at) && Array.isArray(op.venues) ? op.venues.filter((v) => v && own(ADAPTERS, v.venue) && typeof v.symbol === "string" && SYMBOL.test(v.symbol)).map((v) => ({ venue: v.venue, symbol: v.symbol })) : [],
    chain: op.chain || (op.token ? null : f.chain) || null,
    token,
    distributor: op.distributor ? lc(op.distributor) : null,
    burn: op.burn ? [].concat(op.burn).map(lc) : [],
    decimals: Number.isInteger(op.decimals) ? op.decimals : (!op.token && Number.isInteger(f.decimals) ? f.decimals : null),
    from_block: Number.isInteger(op.from_block) ? op.from_block : null,
    claim_topics: Array.isArray(op.claim_topics) ? op.claim_topics.map(lc) : null,
    // for the ledger (AGENTS.md, "The relay", lists every launch fact it reads): the block the token was created in (its
    // balances, so the holders, run from there), the supply in whole tokens, names for the largest holders' `what`, and
    // the lists, each null while the operator has not given it (the figures that need it stay null; an empty list is a
    // list): `exclude` (addresses the distributor pays that are not claims), `exchange` (an exchange's own contracts,
    // like edgeX's spot contract), `pools` (DEX pools that answer no token0(), another chain's Uniswap v4 pool contract),
    // `vesting` ({contract: beneficiary}, vesting contracts of another shape than OpenZeppelin's), `burn` (where tokens
    // are burned, besides 0x…dead)
    token_block: Number.isInteger(op.token_block) ? op.token_block : null,
    genesis_waves: normalizeGenesisWaves(op.genesis_waves, op.from_block),
    supply: Number.isFinite(op.supply) && op.supply > 0 ? op.supply : null,
    names: op.names && typeof op.names === "object" ? Object.fromEntries(Object.entries(op.names).map(([a, n]) => [lc(a), String(n).slice(0, 60)])) : {},
    lists: {
      exclude: Array.isArray(op.exclude) ? op.exclude.map(lc) : null,
      exchange: Array.isArray(op.exchange) ? op.exchange.map(lc) : null,
      pools: Array.isArray(op.pools) ? op.pools.map(lc) : null,
      vesting: op.vesting && typeof op.vesting === "object" && !Array.isArray(op.vesting) ? Object.fromEntries(Object.entries(op.vesting).map(([c, o]) => [lc(c), lc(o)])) : null,
      burn: op.burn !== undefined && op.burn !== null ? [].concat(op.burn).map(lc) : null,
    },
    source: { token: op.token ? "operator" : f.token ? "docs" : null },
    found: f.token ? f : null,
    ...extra,
  };
  if (!out.chain && token && f.token === token) out.chain = f.chain;
  return out;
}

/** Every part of the operator's launch facts (`launch`, `rehearsal_launch`) the relay drops or cannot use, with the part
 *  and the reason (round 12: the operator types them under time pressure, and a part dropped said nothing): not JSON, not
 *  an object, a chain that is not one of CHAINS' keys, a venue with no adapter, a symbol that fails SYMBOL, an address that
 *  is not 0x and 40 hex, a block or decimals that is not a whole number, a list that is not a list, a fact the relay does
 *  not read; each with the nearest name where one is near. An accepted value says nothing. [{part, value, reason}]. */
export function launchProblems(op, raw) {
  const out = [], show = (v) => JSON.stringify(v === undefined ? null : v).slice(0, 60);
  const add = (part, value, reason) => out.push({ part, value: value === undefined ? null : value, reason });
  if (op === null || op === undefined) {
    if (typeof raw === "string" && raw.trim()) { let why = "not JSON"; try { JSON.parse(raw); } catch (e) { why = `not JSON (${String(e.message).slice(0, 80)})`; } add("launch", raw.slice(0, 60), why); }
    return out;
  }
  if (typeof op !== "object" || Array.isArray(op)) { add("launch", show(op), "not an object of facts"); return out; }
  const near = (x, keys) => {
    const d = (a, b) => { const m = Array.from({ length: a.length + 1 }, (_, i) => [i]); for (let j = 1; j <= b.length; j++) m[0][j] = j;
      for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return m[a.length][b.length]; };
    const lx = String(x).toLowerCase(); let best = null, bd = Infinity;
    for (const k of keys) { const v = d(lx, k.toLowerCase()); if (v < bd) { bd = v; best = k; } }
    return best !== null && bd <= Math.max(2, Math.floor(lx.length / 3)) ? `; nearest: "${best}"` : "";
  };
  const isAddr = (a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
  const addr = (part, v) => { if (!isAddr(v)) add(part, v, `${show(v)} is not an address (0x and 40 hex)`); };
  const whole = (part, v) => { if (!(Number.isInteger(v) && v >= 0)) add(part, v, `${show(v)} is not a whole number`); };
  const list = (part, v) => { if (!Array.isArray(v)) { add(part, show(v), "not a list"); return false; } return true; };
  const KNOWN = ["at", "venues", "chain", "token", "distributor", "burn", "decimals", "from_block", "claim_topics", "token_block", "genesis_waves", "supply", "names", "exclude", "exchange", "pools", "vesting", "public_armed"];
  for (const [k, v] of Object.entries(op)) {
    if (!KNOWN.includes(k)) { add(k, show(v), `not a fact the relay reads${near(k, KNOWN)}`); continue; }
    if (v === null || v === undefined) continue;
    if (k === "public_armed") { if (typeof v !== "boolean") add(k, v, "must be a Boolean"); }
    else if (k === "at") { if (!validSchedule(v)) add(k, v, `${show(v)} is not a time (ISO 8601, e.g. 2026-12-10T13:00:00Z)`); }
    else if (k === "chain") { if (!own(CHAINS, v)) add(k, v, `${show(v)} is not one of the relay's chains (${Object.keys(CHAINS).join(", ")})${near(v, Object.keys(CHAINS))}`); }
    else if (k === "token" || k === "distributor") addr(k, v);
    else if (k === "decimals" || k === "from_block" || k === "token_block") whole(k, v);
    else if (k === "genesis_waves") { if (!normalizeGenesisWaves(v, op.from_block)) add(k, show(v), "needs up to three confirmed and increasing from_block values after the distribution start, each with a label"); }
    else if (k === "supply") { if (!(Number.isFinite(v) && v > 0)) add(k, v, `${show(v)} is not a positive number`); }
    else if (k === "venues") {
      if (!list(k, v)) continue;
      v.forEach((x, i) => {
        if (!x || typeof x !== "object") { add(`venues[${i}]`, show(x), "not a venue ({venue, symbol})"); return; }
        if (!own(ADAPTERS, x.venue)) add(`venues[${i}].venue`, x.venue, `${show(x.venue)} has no adapter (${Object.keys(ADAPTERS).join(", ")})${near(x.venue, Object.keys(ADAPTERS))}`);
        if (!(typeof x.symbol === "string" && SYMBOL.test(x.symbol))) add(`venues[${i}].symbol`, x.symbol, `${show(x.symbol)} does not fit the symbol pattern (letters, digits and - _ / . : @, 1 to 40)`);
      });
    }
    else if (k === "exclude" || k === "exchange" || k === "pools") { if (list(k, v)) v.forEach((a, i) => addr(`${k}[${i}]`, a)); }
    else if (k === "burn") { if (typeof v === "string") addr(k, v); else if (list(k, v)) v.forEach((a, i) => addr(`burn[${i}]`, a)); }
    else if (k === "claim_topics") { if (list(k, v)) v.forEach((x, i) => { if (!(typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x))) add(`claim_topics[${i}]`, x, `${show(x)} is not a topic (0x and 64 hex)`); }); }
    else if (k === "vesting" || k === "names") {
      if (typeof v !== "object" || Array.isArray(v)) { add(k, show(v), k === "vesting" ? "not an object ({contract: beneficiary})" : "not an object ({address: name})"); continue; }
      for (const [a, b] of Object.entries(v)) { addr(`${k} key ${a.slice(0, 12)}`, a); if (k === "vesting") addr(`vesting[${a.slice(0, 12)}]`, b); }
    }
  }
  return out;
}

/** A WebSocket to a venue from inside the Worker: fetch with Upgrade (the runtime's outbound socket). */
export async function openSocket(url, waitMs = 10000) {
  // (a socket that does not open in 10 s is a failed attempt, tried again later: never a request left pending, so a
  // venue's leg cannot stay "connecting" for good; round 2, item 4.) Round 14: the bound ends with the handshake. On
  // Cloudflare the request's signal stays tied to the upgraded connection: with AbortSignal.timeout(10000) every venue
  // socket was torn down ten seconds after it was asked for (the rehearsal of 5 Dec: ~72 connects a venue in 19 minutes,
  // every bar with `sides` 0). So a controller whose timer is cleared once the fetch settles, never aborted after; a
  // socket that arrives after the bound was given up is closed, not handed on.
  const c = new AbortController(), host = new URL(url).host;
  const timer = setTimeout(() => c.abort(new Error(`${host} did not open the WebSocket in ${Math.round(waitMs / 1e3)} s`)), waitMs);
  let res;
  try {
    res = await fetch(url.replace(/^ws(s?):\/\//, "http$1://"), { headers: { Upgrade: "websocket", "User-Agent": UA }, signal: c.signal });
  } finally {
    clearTimeout(timer);
  }
  const ws = res.webSocket;
  if (c.signal.aborted) {
    if (ws) { try { ws.accept(); ws.close(1000, "too late"); } catch { /* gone */ } }
    throw c.signal.reason;
  }
  if (!ws) throw new Error(`${host} refused the WebSocket: HTTP ${res.status}`);
  ws.accept();
  return ws;
}

export class Relay {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.cfg = settings(env);
    // which object this is: its name where the runtime gives it, else what the Worker said when it first asked
    const nm = ctx.id && typeof ctx.id.name === "string" ? ctx.id.name : null;
    this.role = own(ROLES, nm) ? nm : null; this.dormant = false;
    this.alerts = { open: {}, sent: {}, win: { start: 0, n: 0, capped: false }, ref: null };
    this.market = new Market();
    this.links = new Map();
    this.rpcs = new Map();
    this.next = {};
    this.timer = 0; this.lastSent = 0; this.lastSave = 0; this.lastStatus = 0;
    this.operator = this.cfg.launchVar; this.found = null; this.conflicts = []; this.seen = []; this.notified = {}; this.checked = {};
    this.docs = { at: null, status: null };
    this.resetDone = null; this.resetAt = null;
    // the last copy of the docs: its validators, if the host sends any, and a hash of the sections watched
    this.docsMeta = { read_at: 0, etag: null, last_modified: null, hash: null, changed_at: 0 };
    this.ticks = { n: 0, last_ms: 0, max_ms: 0, total_ms: 0, last_at: 0 };    // wall time per tick: what an object that hibernates between alarms is billed for
    this.token = null; this.treasury = null; this.ledger = null; this.lgQueue = []; this.lgSwitch = null;
    // the ledger's state for readers and the operator: live, behind (reading or looking up failed, or catching up),
    // stopped (applying failed, or a block it applied was replaced), off (the operator's switch); the hash of its last block
    // (the hash of its last block is the ledger's own, committed with its cursor: B03)
    this.lgc = { status: "live", since: 0, reason: null, retry_at: 0, told: false, behind_since: 0, switch: null };
    this.ready = ctx.blockConcurrencyWhile(() => this.load());
  }

  // ---------- storage ----------
  async load() {
    const saved = (await this.ctx.storage.get("state")) || null;
    if (!this.role && own(ROLES, saved?.role)) this.role = saved.role;
    // the epoch goes on across a restart (a deploy, an eviction): readers that were live resume (round 2 of the review);
    // a state not saved after every event has its seqs and versions skipped past (relay/hub.js)
    this.hub = Hub.restore(saved && saved.hub, {}, true, { skip: !(saved && saved.clean) });
    // The opening evidence is authoritative across evictions. `first` is the previous release's record (also kept as
    // a compatibility copy); an upgrade validates it against the actual saved/configured launch facts before sending.
    const legacyFirst = await this.ctx.storage.get("first");
    this.firstCompat = !!legacyFirst;
    this.opening = new Opening(await this.ctx.storage.get("opening"), legacyFirst);
    this.first = this.opening.s.first;
    if (saved) {
      this.market.restore(saved.market);
      const f = saved.facts || {};
      if (!this.cfg.launchVar) this.operator = f.operator || null;
      this.found = f.found || null; this.conflicts = f.conflicts || []; this.seen = f.seen || []; this.notified = f.notified || {};
      this.cursors = saved.cursors || {};
      // an object that hibernated between alarms keeps its cadences: the docs once a minute, not on every wake
      this.next = saved.next || {}; this.checked = saved.checked || {}; if (saved.ticks) this.ticks = saved.ticks;
      if (saved.docsMeta) this.docsMeta = saved.docsMeta;
      // the docs' last read, so src.docs carries its time and status across a wake (it read null after each hibernation)
      if (saved.docs) this.docs = saved.docs;
      this.resetDone = saved.reset || null; this.resetAt = saved.reset_at || null;
      if (saved.alerts) this.alerts = saved.alerts;
      if (saved.ledger) this.lgc = { ...this.lgc, ...saved.ledger };
      // the operator's keys in force from the first tick, from what was saved, not from the next read of the keys (round
      // 11: the switch "off" applied nothing only after the keys were read again, up to a minute): the ledger's switch and
      // the day's budget (the facts, the reset done and the rehearsal's sleep are restored above and below)
      if (this.lgc.seen) this.lgSwitch = this.lgc.switch ?? null;
      if (this.lgc.rows_ops !== undefined) this.rowsDayOps = this.lgc.rows_ops;
      // the endpoints' counters, kept across wakes (they used to start again at every alarm)
      if (saved.endpoints) {
        this.endpointsSince = saved.endpoints.since;
        this.savedBy = saved.endpoints.by || {};
        const now = Date.now(), held = saved.endpoints.pauses || {};
        const codeLimits = saved.endpoints.code_limits || {};
        this.savedCodeLimits = {};
        this.savedPauses = Object.fromEntries(Object.entries(this.cfg.chains).flatMap(([chain, cfg]) => {
          const hosts = cfg.rpc.flatMap(url => { try { return [new URL(url).hostname.replace(/\.$/, "")]; } catch { return []; } });
          if (chain === this.cfg.treasury?.chain && this.cfg.treasuryArchive && this.keys === ROLES.live)
            hosts.push(new URL(this.cfg.treasuryArchive).hostname);
          const codes = Object.fromEntries(Object.entries(codeLimits[chain] || {}).filter(([host, max]) =>
            hosts.includes(host) && Number.isSafeInteger(max) && max > 0));
          if (Object.keys(codes).length) this.savedCodeLimits[chain] = codes;
          const pauses = Object.fromEntries(Object.entries(held[chain] || {}).filter(([host, until]) =>
            hosts.includes(host) && Number.isSafeInteger(until) && until > now));
          return Object.keys(pauses).length ? [[chain, pauses]] : [];
        }));
      }
      this.dormant = !!saved.dormant;
      this.secretGen = saved.secret_gen || null;
      // when it last read its secret, kept across a hibernation (round 4: in memory only, an object asleep between alarms
      // never reached a minute unread and never slept on an unreadable secret)
      this.secretOkAt = saved.secret_ok_at || null;
      this.savedAdmission = saved.rehearsal_admission || null;
    } else this.cursors = {};
    const treasuryHead = this.hub.heads.treasury, treasuryNext = this.cursors.treasury?.next;
    if (treasuryHead && (!treasuryHead.processed || treasuryHead.n !== treasuryNext - 1)) {
      this.hub.set("heads", { ...this.hub.heads, treasury: null });
    }
    if (this.requiresPublicArm()) {
      this.publicArmed = false;
      try {
        const raw = await within(this.env.OPS.get(ROLES.live.launch), this.cfg.OPS_WAIT_MS, "public launch authorization");
        this.operator = parse(raw);
        this.publicArmed = authorizedLaunch(this.operator);
      } catch { this.next.ops = 0; }
    }
    const launch = this.effectiveFacts();
    if (!this.publicVarHeld() && !saved && !this.operator && this.opening.s.at) launch.at = this.opening.s.at;
    this.publishLaunch(launch);
    this.reconcileFirst([], Date.now());
    await this.firstSaved;
    if (!this.dormant && (await this.ctx.storage.getAlarm()) === null) await this.arm(Date.now() + 1000);
  }

  /** The OPS keys and the tag of this object (`live` when nothing says otherwise: the object deployed first). */
  get keys() { return own(ROLES, this.role) || ROLES.live; }

  requiresPublicArm() { return this.cfg.publicArmRequired && this.keys === ROLES.live; }
  publicVarHeld() { return this.requiresPublicArm() && this.publicArmed !== true; }
  effectiveFacts(extra = {}) { return this.publicVarHeld() ? factsOf(null, null) : factsOf(this.operator, this.found, extra); }

  /** A save at once for an operator's key that changed (round 11: in force after an eviction), and the tick's own save
   *  still made at its end (the tick may change more after the keys are read). */
  async saveKeys(now) {
    try { await this.save(now); } catch (e) { console.log(`state not saved: ${short(e)}`); }
    this.saveDue = true;
  }

  async save(now) {
    this.saveDue = false;
    // clean: saved after every tick (nothing followed but the treasury, no venues), so a restore loses nothing
    const clean = this.links.size === 0 && !this.token;
    if (!this.endpointsSince) this.endpointsSince = iso(now);
    const cursors = {
      chain: this.token ? { key: this.token.key, next: this.token.reader.next } : this.cursors.chain || null,
      treasury: this.treasury ? this.treasuryCursor() : this.cursors.treasury || null,
    };
    await this.ctx.storage.put("state", {
      v: 1, clean, saved_at: iso(now), hub: this.hub.save(clean ? 600 : 1000), market: this.market.toJSON(), cursors,
      facts: { operator: this.cfg.launchVar ? null : this.operator, found: this.found, conflicts: this.conflicts, seen: this.seen.slice(-20), notified: this.notified },
      next: this.next, ticks: this.ticks, docsMeta: this.docsMeta, docs: this.docs, reset: this.resetDone, reset_at: this.resetAt,
      role: this.role, alerts: this.alerts, dormant: this.dormant, ledger: this.lgc, secret_gen: this.secretGen || null, secret_ok_at: this.secretOkAt || null,
      ...(this.keys === ROLES.rehearsal ? { rehearsal_admission: this.rehearsalUpstream().snapshot() } : {}),
      endpoints: { since: this.endpointsSince || iso(now), by: Object.fromEntries([...this.rpcs].map(([k, r]) => [k, r.stats.by])),
        pauses: { ...this.savedPauses, ...Object.fromEntries([...this.rpcs].map(([k, r]) => [k, r.explicitPauses?.(now) || {}])) },
        code_limits: { ...this.savedCodeLimits, ...Object.fromEntries([...this.rpcs].filter(([, r]) => r.codeLimits &&
          Object.keys(r.codeLimits).length).map(([k, r]) => [k, r.codeLimits])) } },
      checked: Object.fromEntries(Object.entries(this.checked).filter(([, v]) => v.var || v.done || now - v.at < 3600e3).slice(-50)),
    });
    this.lastSave = now;
  }

  /** The generated key never leaves this object except for the verified publisher's no-store response. */
  async retentionCacheKey() {
    this.retentionCacheKeyRead ||= this.ctx.storage.get("genesis-retention-cache-v1").then(async saved => {
      if (typeof saved === "string" && /^[a-f0-9]{64}$/.test(saved)) return saved;
      const key = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
      await this.ctx.storage.put("genesis-retention-cache-v1", key);
      return key;
    });
    try { return await this.retentionCacheKeyRead; }
    catch (error) { this.retentionCacheKeyRead = null; throw error; }
  }

  // ---------- requests ----------
  async fetch(request) {
    const url = new URL(request.url);
    // Only a role binding can reach this fixed route. The public Worker does not forward this path.
    if (url.pathname === TREASURY_MIRROR_PATH) {
      if (request.method !== "GET" || this.keys !== ROLES.live) return notFound();
      const after = url.searchParams.get("after"), body = treasurySlice(this.hub,
        this.treasury ? this.treasuryCursor() : this.cursors.treasury, this.cfg.treasury,
        this.treasury?.ok ?? this.hub.src?.treasury?.up, url.searchParams.get("epoch"), after === null ? null : Number(after),
        url.searchParams.get("hash"), this.next.treasury);
      return body ? Response.json(body) : new Response(null, { status: 503 });
    }
    // the Worker names the object it asks; a rehearsal object woken by a request starts its clock again
    const said = request.headers.get("X-Relay-Role");
    if (!this.role && own(ROLES, said)) { this.role = said; await this.save(Date.now()); }
    const privateRead = this.keys === ROLES.rehearsal, waking = privateRead && this.dormant;
    const gen = request.headers.get("X-Relay-Key"), expires = Number(request.headers.get("X-Relay-Until"));
    if (privateRead) {
      const now = Date.now();
      if (!gen || !(expires > now)) return notFound();
      if (gen !== this.secretGen || !this.secretOkAt || now - this.secretOkAt >= 60e3) {
        const order = this.nextKeyRead();
        try {
          const v = await within(this.env.OPS.get(this.keys.secret), this.cfg.OPS_WAIT_MS, "the rehearsal key");
          await this.updateRehearsalKey(v, now, order);
        } catch {
          await this.expireRehearsalKey(Date.now(), order);
          return notFound();
        }
      }
      if (this.dormant || gen !== this.secretGen) return notFound();
    }
    // any request brings a stopped clock back (item 3a: before the venues open there is no venue timer)
    await this.ensureClock(Date.now(), waking);
    if (this.publicVarHeld()) this.publishLaunch(this.effectiveFacts());
    if (url.pathname === "/var-arm" && request.method === "GET" && !privateRead)
      return Response.json({ public_armed: this.requiresPublicArm() && !this.publicVarHeld() }, {
        headers: { "Cache-Control": "no-store", "Cloudflare-CDN-Cache-Control": "no-store" },
      });
    if (url.pathname === PAYOUTS_PATH) {
      if (request.method !== "GET" || privateRead || said !== "live" || request.headers.get("X-Verified-Publisher") !== "1" ||
          !this.requiresPublicArm() || this.publicVarHeld()) return notFound();
      const cacheKey = url.search === "?cache=retention-v1";
      const query = cacheKey ? null : payoutQuery(url.searchParams);
      if (!cacheKey && !query) return notFound();
      const sec = Math.floor(Date.now() / 1000);
      if (!this.payoutSec || this.payoutSec.at !== sec) this.payoutSec = { at: sec, n: 0 };
      if (++this.payoutSec.n > 4) return tooMany(1);
      const allowed = () => !this.publicVarHeld() && this.token && !this.replay && !this.lgc.rebuild &&
        !["off", "stopped"].includes(this.lgc.status) && this.lgc.payout_reorg !== this.ledger?.log.generation;
      let body = null;
      if (allowed()) {
        if (cacheKey && payoutHistory(this.ledger, this.effectiveFacts())) {
          const key = await this.retentionCacheKey();
          const history = allowed() ? payoutHistory(this.ledger, this.effectiveFacts()) : null;
          if (history) body = { key, payout_history: history };
        } else if (query) body = payoutSlice(this.ledger, this.effectiveFacts(), this.hub.epoch, query);
      }
      return body ? Response.json(body, { headers: { "Cache-Control": "no-store", "Cloudflare-CDN-Cache-Control": "no-store" } }) : payoutsUnavailable();
    }
    // (and what a reader is about to be sent says what is so: a wake before its first tick held the saved "live"; round 10)
    this.refreshLg();
    if (privateRead) {
      const now = Date.now();
      if (this.dormant || gen !== this.secretGen || expires <= now || !this.secretOkAt || now - this.secretOkAt >= 60e3) return notFound();
    }
    if (url.pathname === "/live/stream" && request.headers.get("Upgrade") === "websocket") {
      if (this.readerCount() >= this.cfg.MAX_READERS) {
        this.refused = (this.refused || 0) + 1;
        return new Response("Too many readers: read /live/state.json", { status: 503, headers: { "Retry-After": "30" } });
      }
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      if (privateRead) server.serializeAttachment({ gen, expires });
      this.greetSocket(server, Object.fromEntries(url.searchParams));
      return new Response(null, { status: 101, webSocket: client });
    }
    // a local run's look at the ledger's own figures, unrounded (LEDGER_DEBUG=on, a var only `wrangler dev` is given)
    if (url.pathname === "/debug/ledger" && this.env.LEDGER_DEBUG === "on" && this.ledger) {
      const l = this.ledger, now = +url.searchParams.get("now") || l.s.ts, lists = l.listsExact(now);
      const body = { cursor: l.cursor, exact: l.exact(now), lists, series: l.seriesWire(now), learned: l.rows(`SELECT a FROM ${l.P}addr WHERE dep = 1`).map((r) => r.a),
        stats: l.stats, size: this.ctx.storage.sql.databaseSize, ticks: this.ticks, transfers: l.s.transfers };
      return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    }
    const w = url.pathname.match(/^\/wallet\/(0x[0-9a-f]{40})$/);
    if (w) {
      const query = walletQuery(url);
      if (query === null || this.publicVarHeld()) return notFound();
      const sec = Math.floor(Date.now() / 1000);
      if (!this.walletSec || this.walletSec.at !== sec) this.walletSec = { at: sec, n: 0 };
      if (++this.walletSec.n > this.cfg.WALLET_RPS) return new Response("Too many lookups", { status: 429, headers: { "Retry-After": "2" } });
      // 404 only for a lookup made that found no such recipient or holder (B25): a ledger off, not open, with nothing
      // applied yet, or a lookup that failed is unavailable (503), which nobody caches
      const l = this.ledger, gone = () => new Response("The ledger is not available", { status: 503, headers: { "Retry-After": "30" } });
      if (!l || this.lgc.status === "off" || l.cursor === null) return gone();
      let row;
      try { row = l.walletRow(w[1], query ? "genesis" : null); } catch (e) { console.log(`wallet lookup failed: ${short(e)}`); return gone(); }
      // (no record while the figures are not "live", a replay, a stop, a rebuild part way, is no answer: unavailable, never
      // "not a recipient or a holder", which the edge would keep a minute; round 12)
      if (!row && this.lgStatus(l).status !== "live") return gone();
      return row ? new Response(JSON.stringify(row), { headers: { "Content-Type": "application/json; charset=utf-8" } }) : new Response("Not found", { status: 404 });
    }
    if (url.pathname === "/state") {
      if (this.hub.launch?.payout_history) this.publishLaunch(this.effectiveFacts());
      return new Response(this.hub.state(), { headers: { "Content-Type": "application/json; charset=utf-8" } });
    }
    return new Response("Not found", { status: 404 });
  }

  /** A reader's new socket: counted in, greeted (a resume, a snapshot, or `stale`). Told `stale`, its page reads the
   *  edge's snapshot and comes back: the socket is closed here and counted out at once (item 8). */
  greetSocket(server, q) {
    // (accepted already: a first count from the runtime includes it)
    this.readers = this.readers === undefined ? this.ctx.getWebSockets().length : this.readers + 1;
    const frames = this.hub.greet(q);
    for (const f of frames) server.send(f);
    if (frames.length === 1 && frames[0].startsWith('{"t":"stale"')) { try { server.close(4000, "stale"); } catch { /* gone */ } this.gone(server); }
  }

  /** How many readers are connected: counted from the runtime once per wake and each tick, kept between. */
  readerCount() {
    if (this.readers === undefined) this.readers = this.ctx.getWebSockets().length;
    return this.readers;
  }

  /** The interval between frames for the readers connected now (spec 49): FRAME_MS up to FRAME_READERS sockets, FRAME_MS
   *  more for each FRAME_READERS more, at most FRAME_MAX_MS. */
  frameMs() {
    const c = this.cfg;
    // and never so often that sending takes more than a quarter of the object's time: four times the last broadcast's
    const rule = c.FRAME_MS * Math.max(1, Math.ceil(this.readerCount() / c.FRAME_READERS));
    return Math.min(c.FRAME_MAX_MS, Math.max(rule, 4 * (this.sendMs || 0)));
  }

  // readers send nothing: an application message closes the socket (S07: kept open, each one would be billed as an
  // incoming message; protocol pings are the runtime's and never reach here)
  webSocketMessage(ws) { try { ws.close(1003, "readers send nothing"); } catch { /* gone */ } this.gone(ws); }
  webSocketClose(ws, code) { this.gone(ws); try { ws.close(code === 1005 ? 1000 : code, "closed"); } catch { /* gone */ } }
  webSocketError(ws) { this.gone(ws); }

  /** A reader's socket ended: counted out once (a close and an error may both come), so a reconnect storm, where each
   *  page connects, may be told `stale`, closes and connects again, never counts a reader twice. */
  gone(ws) {
    this.closed = this.closed || new WeakSet();
    if (!ws || this.closed.has(ws)) return;
    this.closed.add(ws);
    if (this.readers !== undefined) this.readers = Math.max(0, this.readers - 1);
  }

  broadcast(frames) {
    if (!frames.length) return;
    const t = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      if (this.keys === ROLES.rehearsal) {
        const session = ws.deserializeAttachment?.();
        if (!session || session.gen !== this.secretGen || !(session.expires > t) || !this.secretOkAt || t - this.secretOkAt >= 60e3) {
          this.retireReader(ws);
          continue;
        }
      }
      for (const f of frames) { try { ws.send(f); } catch { break; } }
    }
    this.lastSent = Date.now();
    this.sendMs = this.lastSent - t;
    this.sendMax = Math.max(this.sendMax || 0, this.sendMs);
  }

  // ---------- the clock ----------
  async alarm() {
    const now = Date.now();
    const next = now + this.period();
    let armed = await this.arm(next);                          // first, so a failed tick never stops the clock
    try {
      await this.tick(now);
    } catch (e) {
      console.log(`tick failed: ${short(e)}`);
    }
    // A Treasury retry may come before an idle relay's normal alarm. Keep the already armed alarm as fallback.
    const retry = this.treasury?.retryAt;
    if (!this.dormant && retry > Date.now() && retry < next && !this.treasury.rpc.urls.some((_, i) => this.treasury.rpc.paused(i, retry)))
      armed = await this.arm(retry, { optional: armed }) || armed;
    // the next alarm could not be set: thrown, so the runtime runs the alarm again (after 2 s, then 4, 8 ... six times),
    // and with it the arming, with or without venue sockets (item 3a); the in-memory retry below and any request carry on
    if (!armed && !this.dormant) throw new Error(`the next alarm could not be set (${this.clockErr ? this.clockErr.error : "?"}); the runtime retries`);
  }

  /** The next alarm (the reviewer's item 3). setAlarm is a row written: when storage refuses writes (the Free plan's
   *  daily rows spent, or a lasting storage error) it throws, and an alarm handler that throws is retried by the runtime
   *  the same way, so nothing would set the clock again. Here a refusal is caught: the venues' timer (`watchClock`)
   *  tries again while the object is awake, and the owner is told once (an in-memory limit: storage cannot keep it). */
  async arm(at, { optional = false } = {}) {
    try {
      await this.ctx.storage.setAlarm(at);
      if (this.clockErr) { console.log("clock: the alarm is set again"); this.clockErr = null; }
      return true;
    } catch (e) {
      if (optional) { console.log(`clock: the earlier Treasury retry was not armed: ${short(e)}`); return false; }
      const first = !this.clockErr;
      this.clockErr = { at: Date.now(), error: short(e) };
      console.log(`clock: the alarm could not be set: ${short(e)}`);
      // tried again in 30 s while this instance lives, venues or none (a request, the runtime's alarm retry and a new
      // instance try too)
      if (!this.clockRetry) {
        this.clockRetry = setTimeout(() => { this.clockRetry = 0; this.ensureClock(Date.now(), true); }, 30e3);
        if (this.clockRetry && this.clockRetry.unref) this.clockRetry.unref();     // (Node's timers, in tests)
      }
      if (first && (!this.clockToldAt || Date.now() - this.clockToldAt > this.cfg.ALERT_COOLDOWN_MS)) {
        this.clockToldAt = Date.now();
        try { await this.send(`${this.keys.tag}The relay could not set its next alarm (${short(e)}): storage refuses writes. It keeps time from its venue sockets while they are open; with none open it stops until a request wakes it. https://varmonitor.xyz/live/state.json`); } catch { /* the watch's own check sees a stopped relay */ }
      }
      return false;
    }
  }

  /** An alarm missing or long overdue is set again: from the venues' timer while sockets keep the object awake, on any
   *  request the object answers, and 30 s after a refused arming (every 30 s at most unless `force`; a getAlarm is a
   *  read, not a write). Never for a rehearsal object asleep on purpose. */
  watchClock(now) { return this.ensureClock(now); }

  async ensureClock(now, force = false) {
    if (this.dormant) return;
    if (!force && this.clockAt && now - this.clockAt < 30e3) return;
    this.clockAt = now;
    try {
      const a = await this.ctx.storage.getAlarm();
      if (a === null || a < now - 3 * this.period()) await this.arm(now + 1000);
    } catch (e) {
      console.log(`clock: the alarm could not be read: ${short(e)}`);
    }
  }

  period() {
    const cadence = this.token ? this.cfg.CHAIN_MS : this.links.size ? this.cfg.TICK_MS : this.cfg.IDLE_TICK_MS;
    // The public Treasury reader runs before token launch, including while no exchange socket is open.
    return this.keys === ROLES.live && this.cfg.treasury ? Math.min(cadence, this.cfg.TREASURY_MS) : cadence;
  }

  /** What is left of this tick (round 2, item 4), or without a tick (a request, a test) no limit. */
  left() {
    const end = Math.min(Number.isFinite(this.tickEnd) ? this.tickEnd : Infinity, Number.isFinite(this.dutyEnd) ? this.dutyEnd : Infinity);
    return Number.isFinite(end) ? Math.max(0, end - Date.now()) : Infinity;
  }
  /** A bound of `ms`, never past the tick's end. */
  waitFor(ms) { return Math.min(ms, this.left()); }
  /** A message to the owner through the watch, waited for at most SEND_WAIT_MS (at least 500 ms, however late the tick). */
  async send(text) {
    if (!this.env.WATCH) return false;
    // one message that did not go in time: the rest of this tick's are not sent (they are tried again as each kind
    // allows), so several never add up past the tick
    if (this.sendStuck && Number.isFinite(this.tickEnd)) throw new Error("the watch did not answer this tick");
    // (at least 500 ms however late, or 30% of a short period: round 4, a preview's 1 s cadence)
    const least = Math.min(500, this.spare(this.period())), wait = Math.min(this.cfg.SEND_WAIT_MS, Math.max(least, this.left()));
    // handed over to the watch from here: one that outlasts the wait is not taken back (round 6: the watch delivered
    // every one the relay stopped waiting for, and counted as not gone it was sent again every tick, the hour's cap never
    // counting it); a refusal or an error is no message
    const handed = this.env.WATCH.send(text);
    let late = false, t;
    try {
      return !!(await Promise.race([handed, new Promise((_, no) => { t = setTimeout(() => { late = true; no(new Error(`the message to the owner took longer than ${Math.round(wait)} ms`)); }, Math.max(0, wait)); })]));
    } catch (e) {
      if (Number.isFinite(this.tickEnd)) this.sendStuck = true;
      if (late) { Promise.resolve(handed).catch(() => {}); return "handed"; }
      throw e;
    } finally { clearTimeout(t); }
  }

  due(name, ms, now) {
    if (this.next[name] !== undefined && now < this.next[name]) return false;
    this.next[name] = now + ms - 1000;      // a tick that comes a little early still counts
    return true;
  }

  async tick(now) {
    // (on the wall clock: `now` is the tick's own time, which a test may set)
    const p = this.period();
    this.tickEnd = Date.now() + p - this.spare(p); this.sendStuck = false;
    this.tickHeads = new Map();
    try { await this.tickSteps(now); } finally { this.tickEnd = undefined; this.sendStuck = false; this.tickHeads = null; }
  }

  /** What a tick leaves of its period: TICK_SPARE_MS, or 30% of a short period (round 4: at a preview's 1 s cadence a
   *  fixed 1.5 s left nothing, and the docs and the chain were never read). */
  spare(p) { return Math.min(this.cfg.TICK_SPARE_MS, Math.round(p * 0.3)); }

  /** The tick's duties after the operator's keys and the facts, in the order they are served: what had no turn last tick
   *  first (round 4, the class of a deadline that starved a duty: the token's slow endpoints left the venues no turn for
   *  ten ticks). The rule, for every bounded step: one that runs out of time leaves nothing saying it happened (nothing
   *  marked told, recorded, rejected or opened), keeps what it finished and resumes there, and cannot starve another
   *  duty: a duty that finds too little of the tick left for it (`min`) keeps its turn (and stays due) for the next tick,
   *  where it comes first, so every duty runs within two ticks whatever another costs. The venues' upkeep runs every
   *  tick (each link's own requests go on in the background), and so do the alerts. */
  duties(now) {
    const B = Math.max(1, this.period() - this.spare(this.period())), lgOn = this.token && this.ledger && this.ledger.cursor !== null && this.lgSwitch !== "off" &&
      this.lgc.status !== "off" && this.lgc.status !== "stopped";
    const readerWindow = Math.min(this.cfg.READ_MS, Math.round(B * 0.4));
    const treasuryWindow = Math.min(this.treasuryReadMs(), Math.round(B * 0.4));
    const ledgerWindow = Math.min(Math.max(this.cfg.LEDGER_MS, this.cfg.LEDGER_MS_BEHIND), Math.round(B * 0.4));
    const allowed = this.tokenAdmission();
    const usingSegments = this.useColdSegments(now);
    const chain = { name: "chain", ready: !!this.token && allowed && (!this.sharedColdRange() || this.token.rawClaims?.length) && this.isDue("chain", now), min: readerWindow,
      run: () => { this.mark("chain", this.cfg.CHAIN_MS, now); return this.pollChain({ feed: false }); } };
    const ledger = { name: "ledger", ready: this.ledgerDue(now), min: ledgerWindow, run: () => this.serviceLedger() };
    // A raw reader already well ahead of the financial cursor has yielded candidate ranges. Give the ledger
    // the next turn before extending the backlog, while leaving Treasury and starved duties in front.
    const t = this.token, rawEnd = t?.reader.next - 1, cursor = this.ledger?.cursor ?? this.ledger?.start - 1;
    const figureAge = now / 1000 - this.ledger?.log.ts;
    const nearExpiry = this.ledger?.log.ts > 0 && figureAge >= this.cfg.LEDGER_LAG_S - this.period() / 1000 - readerWindow / 1000;
    const knownTarget = nearExpiry && t ? this.ledgerTarget(t, true) : null;
    const ledgerFirst = ledger.ready && ((rawEnd - cursor) * t?.slot > this.cfg.LEDGER_LAG_S ||
      (knownTarget !== null && knownTarget > cursor));
    const optional = lgOn && allowed && !(usingSegments && this.hasProtectedToken() && nearExpiry && this.rehearsalUpstream().pressured(now));
    return [
      { name: "venues", ready: this.links.size > 0, min: 0, run: () => this.serveVenues() },
      { name: "treasury", ready: !!this.treasury && (this.keys !== ROLES.rehearsal || this.mirrorUrgent(now)) && this.isDue("treasury", now),
        min: this.keys === ROLES.rehearsal ? Math.min(500, readerWindow) : treasuryWindow, run: () => this.serviceTreasury(now) },
      ...(ledgerFirst ? [ledger, chain] : [chain, ledger]),
      { name: "docs", ready: now - this.docsMeta.read_at >= this.docsEvery(now, factsOf(this.operator, this.found)) - 1000, min: Math.min(1500, B / 2), run: () => this.watchDocs(now) },
      { name: "code", ready: optional && this.isDue("code", now), min: Math.min(300, B / 4), run: () => this.recheckWallets(now) },
      { name: "audit", ready: optional && this.isDue("audit", now), min: Math.min(300, B / 4), run: () => { if (!this.isDue("audit", now)) return; delete this.next.auditDeferred; this.mark("audit", this.cfg.AUDIT_MS, now); return this.auditLedger(now); } },
    ];
  }

  ledgerDue(now) {
    const l = this.ledger, c = this.lgc;
    if (!this.token || !l) return false;
    if (this.lgSwitch === "off") return c.status !== "off";
    if (this.replay || c.status === "off") return true;
    if (c.status === "stopped") return now >= c.retry_at || !c.told;
    if (this.lgGarbage || (l.cursor !== null && l.s.cursor !== l.cursor)) return true;
    if (!this.tokenAdmission()) return false;
    const next = l.cursor === null ? l.start : l.cursor + 1, target = this.ledgerTarget(this.token, true);
    return this.lgQueue.length > 0 || (Number.isInteger(next) && target !== null && next <= target);
  }

  async serviceLedger() {
    const priorBlock = this.hub.lg?.block, priorTime = Date.parse(this.hub.lg?.ts), wasLive = this.hub.lg?.status === "live";
    const urgent = wasLive && Date.now() - priorTime >= this.cfg.LEDGER_LAG_S * 1000 - 2 * this.period();
    await this.feedLedger(Date.now(), { scanHead: true, urgent });
    this.refreshLg();
    // A historical audit may have completed during catch-up. Verify the first current generation promptly,
    // giving an aging initial financial reading one scheduled turn to keep catching up first.
    if (!wasLive && this.hub.lg?.status === "live") {
      const expires = Date.parse(this.hub.lg.ts) + this.cfg.LEDGER_LAG_S * 1000;
      if (!this.next.auditDeferred && expires - Date.now() <= 2 * this.period()) {
        this.next.auditDeferred = true;
        this.next.audit = Date.now() + this.period();
        this.saveDue = true;
      } else if (!this.next.auditDeferred) this.next.audit = 0;
    }
    // Readers holding an aging verified figure need its replacement as soon as the financial duty commits it.
    // Keep the normal batching cadence when the previous figure has ample time left.
    if (wasLive && this.hub.lg?.status === "live" && this.hub.lg.block > priorBlock &&
        Date.now() - priorTime >= this.cfg.LEDGER_LAG_S * 1000 - 1.5 * this.period() &&
        this.ctx.getWebSockets().length) this.flush();
  }

  // Prefer the raw reader's retained ranges while they are ahead. Once the ledger has reached that frontier, a
  // successful historical poll must not pin it there. The observed safe head bounds an independent attempt,
  // and only matching range votes can advance the ledger.
  ledgerTarget(t, scanHead) {
    const end = Number.isInteger(t.reader.next) ? t.reader.next - 1 : null;
    if (!scanHead) return end;
    const treasury = this.treasuryBound(), observed = t.reader.safe, cursor = this.ledger?.cursor;
    if (this.sharedColdRange() || (treasury && (end === null || (Number.isInteger(cursor) && cursor >= end))))
      return Math.max(treasury?.n ?? -1, Number.isSafeInteger(observed) ? observed : -1);
    if (!Number.isInteger(observed)) return end;
    if (t.ok !== false && !(Number.isInteger(cursor) && (end === null || cursor >= end))) return end;
    return Math.max(end ?? -1, observed);
  }

  segmentPressure(host, now, calls = []) {
    const token = this.token;
    if (!token || !this.hasProtectedToken() || token.segmentsFinished || calls.length > 8) return;
    const history = calls.some(([method, args]) => method === "eth_getBlockByNumber" && args[0] !== "latest" ||
      method === "eth_getLogs" && Number(args[0]?.toBlock) - Number(args[0]?.fromBlock) < 1000);
    if (!history) return;
    const pressure = token.segmentPressure ||= [];
    pressure.push({ host, at: now, turn: this.ticks.n });
    if (pressure.length > 24) pressure.shift();
  }

  useColdSegments(now, t = this.token, ledger = this.ledger) {
    if (!t || !ledger || !this.hasProtectedToken() || t.segmentsFinished || this.replay) return false;
    const age = (now / 1000) - ledger.log.ts;
    const current = ledger.log.ts > 0 && age <= 1.5 * this.cfg.LEDGER_LAG_S;
    if (!t.segments && current) { t.segmentsFinished = true; return false; }
    if (t.segments) {
      const last = t.reader.processed?.ts, healthyRaw = last > 0 && now / 1000 - last <= 1.5 * this.cfg.LEDGER_LAG_S &&
        !t.rawClaims?.length && (t.segmentPressure?.at(-1)?.at ?? 0) <= now - 20000;
      if (current && healthyRaw) {
        t.segments.currentSince ??= now;
        if (now - t.segments.currentSince >= 20000) {
          t.segmentsFinished = true;
          return false;
        }
      } else t.segments.currentSince = null;
    }
    if (!t.segments) {
      const pressure = t.segmentPressure?.filter(x => now - x.at < 30000);
      if (pressure && new Set(pressure.map(x => x.host)).size >= 2 && new Set(pressure.map(x => x.turn)).size >= 3)
        t.segments = { width: 64 };
    }
    return !!t.segments;
  }

  learnSegmentWidth(token, pending) {
    const mode = token.segments, width = pending.to - pending.from + 1;
    const dated = new Set(pending.batch.map(x => Number(x.log.blockNumber))).size;
    const group = Math.max(3, Math.min(24, pending.reader.usefulGroup || 3));
    // Target four successfully dated groups at the previous segment's density, preserving safe chain bounds.
    mode.width = Math.max(24, Math.min(512, Math.floor(4 * group * width / Math.max(1, dated))));
  }

  reservePublicTurn(now) {
    const t = this.token, treasury = this.treasury, at = treasury?.publicCheckDue;
    if (!t?.segments || t.segmentsFinished || now / 1000 - this.ledger?.log.ts <= 2 * this.cfg.LEDGER_LAG_S ||
        treasury?.ok !== true || !Number.isSafeInteger(at)) return false;
    const pressure = t.segmentPressure?.filter(x => now - x.at < 10000);
    return at >= now - 1500 && at - now <= 3500 && pressure?.length >= 2 &&
      new Set(pressure.map(x => x.host)).size >= 2;
  }

  treasuryBound() {
    const treasury = this.treasury, head = treasury?.reader.processed;
    return (this.token?.segments || this.token?.sharedHistory) && this.hasProtectedToken() && treasury?.ok === true && head?.n >= 0 &&
      Date.now() / 1000 - head.ts <= this.cfg.LEDGER_LAG_S ? head : null;
  }

  sharedColdRange() {
    const t = this.token, l = this.ledger, treasury = this.treasury;
    if (!t || !l || (!t.sharedHistory && !this.useColdSegments(Date.now(), t, l)) || !this.hasProtectedToken() || this.lgSwitch === "off" || this.lgc.status === "stopped" ||
        this.replay || treasury?.ok !== true || (!t.sharedHistory && Date.now() / 1000 - l.log.ts <= 2 * this.cfg.LEDGER_LAG_S)) return null;
    const next = l.cursor === null ? l.start : l.cursor + 1;
    const raw = t.rawClaims?.length ? t.rawClaims.at(-1).to + 1 : t.reader.next;
    const head = treasury.reader.processed;
    return Number.isSafeInteger(next) && raw === next && head?.n >= next ? head : null;
  }

  deliverSharedRaw(t, work, range, afterTs) {
    if (!t.sharedHistory) return;
    const queue = t.rawClaims ||= [];
    const scope = JSON.stringify(t.reader.filters);
    const from = range.from, to = range.to, next = queue.length ? queue.at(-1).to + 1 : t.reader.next;
    if (next !== from || (queue.length && queue[0].scope !== scope)) return;
    const inside = ({ log }) => Number(log.blockNumber) >= from && Number(log.blockNumber) <= to;
    const token = t.key.split(":")[1];
    let raw = work?.filters === scope ? work.raw : null;
    if (!raw && work?.filters === scope && work.batch && work.claims) raw = stagedRawRows(work, range, token);
    const rows = raw?.filter(inside);
    if (!queue.length && rows && rawClaimsFit(rows, token, afterTs)) {
      const events = tokenEvents(rows, { token, decimals: t.decimals,
        burn: this.burnsTo(t), claim: t.reader.filters[1], range });
      this.publishRawRange(t, events, to, range.ts);
      return;
    }
    if (queue.length >= 6 || queue.reduce((sum, part) => sum + part.transfers.length, 0) + range.transfers.length > 2 * this.cfg.LEDGER_CAP)
      return;
    // Keep only a short gap's already booked transfers. A claim read can fill this range without downloading its
    // ERC-20 data a second time. It still has to match the exact financial endpoint and source time.
    queue.push({ from, to, toHash: range.toHash, ts: range.ts, afterTs, scope, transfers: range.transfers, misses: 0 });
  }

  publishRawRange(t, events, to, ts) {
    this.hub.begin("chain", t.reader.start);
    this.hub.events(events);
    t.reader.next = to + 1;
    t.reader.processed = { n: to, ts };
  }

  async recoverRawClaims(t) {
    const queue = t.rawClaims, part = queue?.[0];
    if (!part) return false;
    if (part.from !== t.reader.next || part.scope !== JSON.stringify(t.reader.filters)) { queue.length = 0; return false; }
    const ledger = this.ledger, claim = t.reader.filters[1], token = t.key.split(":")[1], burn = this.burnsTo(t);
    const stillCurrent = () => this.token === t && this.ledger === ledger && queue[0] === part &&
      t.reader.next === part.from && part.scope === JSON.stringify(t.reader.filters);
    let claims = [];
    if (claim) {
      const deadline = Date.now() + t.reader.readMs;
      const afterTs = Math.max(part.afterTs || 0, t.reader.processed?.ts || 0) || null;
      let batch;
      try { batch = await agreedClaimRange(t.rpc, claim, { ...part, afterTs }, deadline); }
      catch (e) {
        if (!stillCurrent()) return true;
        if (++part.misses < 2) throw e;
        // A short retry protects useful voted work without fencing the ordinary raw reader forever after a fork
        // or provider outage. Its actual cursor has not moved; it can reopen the exact gap on its normal path.
        queue.length = 0;
        return false;
      }
      if (!stillCurrent()) return true;
      if (!claimsFitTransfers(batch, part.transfers, token, afterTs)) {
        queue.length = 0;
        throw new Error("the distributor events conflict with the booked transfer history");
      }
      claims = tokenEvents(batch, { token, decimals: t.decimals, burn, claim, range: part });
    }
    const ashes = burnSet(burn);
    const transfers = part.transfers.map(({ block, index, ts, from, to, tx, amount }) => ["transfer", {
      block, index, ts: iso(ts * 1000).replace(".000Z", "Z"), from, to, tx, tokens: amountOf(amount, t.decimals),
      ...(ashes.has(to) ? { burn: true } : {})
    }]);
    this.publishRawRange(t, [...transfers, ...claims].sort((a, b) => a[1].block - b[1].block || a[1].index - b[1].index), part.to, part.ts);
    queue.shift();
    t.reader.trouble = null;
    return true;
  }

  /** Whether a duty with its own cadence is due (nothing marked: a duty that does not get its turn stays due). */
  isDue(name, now) { return this.next[name] === undefined || now >= this.next[name]; }
  mark(name, ms, now) { this.next[name] = now + ms - 1000; }

  async tickSteps(now) {
    // the operator's keys: at most a third of the tick, and due again next tick when the read was cut (round 4: a cut read
    // counted as read for a minute, and a slow one took the whole of a short tick)
    if (this.isDue("ops", now)) {
      const B = Math.max(1, this.period() - this.spare(this.period()));
      this.dutyEnd = Date.now() + B / 3;
      const read = await this.readOperator(now);
      this.dutyEnd = undefined;
      if (read !== false) this.mark("ops", this.keys === ROLES.rehearsal ? Math.min(30e3, this.cfg.OPS_MS) : this.cfg.OPS_MS, now);
    }
    if (this.dormant) { await this.sleep(now); return; }
    const facts = this.effectiveFacts({ conflicts: this.conflicts.slice(-10), seen: this.seen.slice(-10) });
    if (this.keys === ROLES.rehearsal) {
      this.arrangeTreasury();
      // Collect the public recovery evidence before assembling the upstream duties. This also lets a cold token
      // without known decimals use the same bounded recovery turn instead of losing it to the idle cadence.
      if (this.treasury && (!facts.chain || facts.chain === this.cfg.treasury.chain) && this.left() >= 100) {
        const policy = this.rehearsalUpstream(), current = Date.now(), due = this.isDue("treasury", now);
        const age = current / 1000 - this.ledger?.log.ts;
        const nearExpiry = age >= this.cfg.LEDGER_LAG_S - this.period() / 1000 && age <= 2 * this.cfg.LEDGER_LAG_S;
        if (policy.refreshFirst(current, this.ticks.n)) {
          if (due) await this.serviceTreasury(now);
          else if (this.token?.sharedHistory && nearExpiry && policy.mode === "open" && current - (this.treasury.lastMirrorRead || 0) >= this.period() / 2)
            // A missed check can age a valid socket figure while the public role already recovered.
            // Recheck the internal mirror once without moving either role's scheduled source poll.
            await this.pollTreasuryMirror();
        }
      }
    }
    this.publishLaunch(facts);
    await this.arrange(facts, now);
    if (this.lgc.rebuild) await this.rebuildLedger(facts, now);
    await this.ledgerFacts(facts, now);
    // the duties, what had no turn last tick first (duties())
    // each ready duty gets a share of what is left (what is left over the duties still to come, at least its own `min`),
    // so a slow one is cut at its share and resumes next tick instead of leaving the others nothing; those that found too
    // little left go first next tick, the longest waiting first
    const since = this.starved || {}, duties = this.duties(now);
    const queue = duties.filter(d => d.ready).sort((a, b) => (since[a.name] ?? Infinity) - (since[b.name] ?? Infinity));
    const starved = {};
    this.turns = this.turns || {};
    for (let i = 0; i < queue.length; i++) {
      const d = queue[i];
      if (this.left() < d.min) { starved[d.name] = since[d.name] ?? this.ticks.n; continue; }
      const left = this.left();
      let share = Math.max(d.min, left / (queue.length - i));
      const figureAge = now / 1000 - this.ledger?.log.ts;
      if (d.name === "ledger" && figureAge > this.cfg.LEDGER_LAG_S &&
          (figureAge <= 2 * this.cfg.LEDGER_LAG_S || this.sharedColdRange())) {
        // Near first current coverage, use the time left after preserving every other ready duty's minimum.
        // Treasury, raw-chain and starved duties still keep their priority and their reserved turn.
        const reserved = queue.slice(i + 1).reduce((total, next) => total + next.min, 0);
        share = Math.max(share, left - reserved);
      }
      this.dutyEnd = Date.now() + share;
      this.turns[d.name] = (this.turns[d.name] || 0) + 1;
      try { await d.run(); } catch (e) { console.log(`${d.name}: ${short(e)}`); } finally { this.dutyEnd = undefined; }
    }
    const ledgerDuty = duties.find(d => d.name === "ledger");
    if (!ledgerDuty.ready && this.ledgerDue(now) && this.left() >= ledgerDuty.min) {
      this.turns.ledger = (this.turns.ledger || 0) + 1;
      try { await this.serviceLedger(); } catch (e) { console.log(`ledger: ${short(e)}`); }
    }
    if (this.keys === ROLES.rehearsal && this.treasury && this.isDue("treasury", now) && this.left() >= 100)
      await this.serviceTreasury(now);
    this.starved = starved;
    // the docs may have found the token in this tick: the facts again, and the token followed at once
    const found = this.effectiveFacts({ conflicts: this.conflicts.slice(-10), seen: this.seen.slice(-10) });
    this.publishLaunch(found);
    if (found.token !== facts.token || found.chain !== facts.chain) { await this.arrange(found, now); await this.ledgerFacts(found, now); }
    await this.checkAlerts(now);
    this.readers = this.ctx.getWebSockets().length;
    const ms = Date.now() - now, t = this.ticks;
    t.n++; t.last_ms = ms; t.max_ms = Math.max(t.max_ms, ms); t.total_ms += ms; t.last_at = now;
    if (this.rehearsalAdmission) this.refreshLg();
    this.toHub(Date.now(), true);
    const clean = this.links.size === 0;
    // each tick while nothing is followed (a 20 s tick); with a token, every SAVE_MS: at a 5 s tick, a save each tick was
    // 17,280 rows written a day before the venues open (item 3's daily rows)
    if ((clean && !this.token) || this.saveDue || now - this.lastSave >= this.cfg.SAVE_MS) await this.save(now);
    this.flush();
  }

  /** The venues' upkeep (round 4): every link every tick, each waited for at most VENUE_EACH_MS (its upkeep that needs no
   *  request comes first in ensure(); a request it starts goes on in the background with its own timeout, at most
   *  OPENING sockets opening at once), in turn from the one after the last served. */
  async serveVenues() {
    const links = [...this.links.values()], start = this.venueTurn || 0;
    for (let j = 0; j < links.length; j++) {
      const link = links[(start + j) % links.length];
      try { await within(link.ensure(Date.now()), Math.min(this.cfg.VENUE_EACH_MS, this.left()), "a venue"); } catch { /* it carries on in the background */ }
    }
    this.venueTurn = links.length ? (start + 1) % links.length : 0;
  }

  flush() {
    clearTimeout(this.timer); this.timer = 0;
    const frames = this.hub.frames();
    if (frames.length) this.broadcast(frames);
    else if (Date.now() - this.lastSent >= this.cfg.HB_MS) this.broadcast([this.hub.heartbeat()]);
  }

  // the market's figures into the hub: ticker, forming bar, closed minutes; status at most every STATUS_MS
  /** The first minute that counts (spec 49, one rule for the relay and the page): a minute starting a minute before the
   *  launch time or later. Minutes before it (a stand-in that trades already, a market that opens early) are neither sent
   *  as bars nor counted in the 24-hour buys and sells; the exchanges' own 24-hour volume and the price are theirs. */
  firstMinute() {
    const at = Date.parse((this.hub.launch && this.hub.launch.at) || "");
    // Rolling bar/net coverage is unchanged without `at`. Opening eligibility alone additionally requires activation
    // evidence (Opening.from), so an archived minute can be useful history without becoming a fictitious launch.
    return Number.isFinite(at) ? at - 60e3 : -Infinity;
  }

  toHub(now, withStatus = false) {
    const from = this.firstMinute();
    const closed = this.market.close(this.market.clock(now), now);
    this.reconcileFirst(closed, now);
    for (const b of closed) if (b.start >= from) this.hub.event("bar", b);
    const f = this.market.forming(now), forming = f && f.start >= from ? f : null, tk = this.market.ticker(now);
    this.hub.set("tk", tk && { ...tk, ...this.net24(now, forming) });
    this.hub.set("bar", forming);
    if (withStatus || now - this.lastStatus >= this.cfg.STATUS_MS) {
      this.lastStatus = now;
      const s = this.market.summary(now);
      this.hub.set("market", this.links.size || s.counted ? s : null);
      this.hub.set("src", this.status(now));
    }
  }

  /** Recheck opening facts on facts changes, restores and closed bars. Recent historical evidence is Hub's own saved
   *  window; only the selected five-minute bucket is pinned separately. No ticker or later bucket fills a missing
   *  launch close. The unchanged public shape is sent as a correction (including null) to existing and new readers. */
  reconcileFirst(bars = [], now = Date.now()) {
    if (this.publicVarHeld()) { this.hub.set("first", null); return false; }
    const at = this.hub.launch && this.hub.launch.at;
    const from = this.opening.from(at);
    if (this.firstChecked && !bars.length && this.firstCheckedAt === at && this.firstCheckedFrom === from) return false;
    const changed = this.opening.update(at, this.hub.bars, bars, now);
    this.firstChecked = true; this.firstCheckedAt = at; this.firstCheckedFrom = from;
    this.first = this.opening.s.first;
    if (changed) this.saveOpening();
    this.hub.set("first", this.firstWire());
    return changed;
  }

  noteFirst(b) { return this.reconcileFirst(b ? [b] : []); }

  saveOpening() {
    const record = structuredClone(this.opening.s), first = record.first;
    // One small record only when evidence changes, never a copy of the rolling history on every tick. Writes are
    // started synchronously: Durable Object output gates hold outgoing corrections until their storage is durable.
    const writes = [this.ctx.storage.put("opening", record)];
    if (first) writes.push(this.ctx.storage.put("first", first));
    else if (this.firstCompat) writes.push(this.ctx.storage.delete("first"));
    this.firstCompat = !!first;
    this.firstSaved = Promise.all(writes);
    this.firstSaved.catch(e => console.log(`opening evidence not saved: ${short(e)}`));
  }

  /** `first` as readers are sent it: {trade: the first trade's minute (ISO), launch_price, launch_price_at (ISO)}, null
   *  before the first trade; launch_price null until the first five-minute bucket has closed. */
  firstWire() {
    const f = this.first;
    return f ? { trade: iso(f.trade), launch_price: f.price, launch_price_at: f.price_at ? iso(f.price_at) : null } : null;
  }

  /** The rolling 24 hours of taker buys and sells, from the closed bars held (saved with them, so a restart keeps them)
   *  and the forming one: {net_24h, buy_24h, sell_24h, net_from (the first minute counted, ms), sides (the venues
   *  reporting sides now), side_gaps_24h (venue-minutes that lost trades)}, or {} when no venue reports sides. */
  net24(now, forming) {
    const live = [...this.market.venues.entries()].filter(([, v]) => v.reportsSides).map(([k]) => k);
    if (!live.length) return {};
    const cut = Math.max(this.market.clock(now) - 1440 * 60e3, this.firstMinute());
    let buy = 0, sell = 0, from = null, gaps = 0;
    const bars = this.hub.bars.filter((b) => b.start >= cut && Number.isFinite(b.buy));
    for (const b of forming && Number.isFinite(forming.buy) && forming.start >= cut ? bars.concat([forming]) : bars) {
      buy += b.buy; sell += b.sell; gaps += b.gaps || 0;
      if (from === null || b.start < from) from = b.start;
    }
    // no minute counted yet: unobserved, so null (B21: never a measured 0); a counted minute with no taker volume is 0
    const r = (v) => (from === null ? null : Math.round(v * 100) / 100);
    return { net_24h: r(buy - sell), buy_24h: r(buy), sell_24h: r(sell), net_from: from, sides: live.filter((k) => !this.market.down.has(k)), side_gaps_24h: gaps };
  }

  status(now) {
    const venues = {};
    for (const [k, l] of this.links) venues[k] = l.status(now);
    // `fails`: polls in a row that failed or reported trouble, `trouble` its line (counted and shown here whether or not
    // it is told: before a launch is in sight nobody is told)
    const rs = (r) => r && { up: r.ok, endpoint: r.rpc.stats.endpoint, requests: r.rpc.stats.requests, failures: r.rpc.stats.failures, last_error: r.rpc.stats.last_error, next: r.reader.next,
      fails: r.fails || 0, trouble: r.fails ? r.err || null : null, note: r.reader.note || null,
      // how far back each endpoint was found to serve eth_getLogs (item 10): its host and the depth it refused, while remembered
      reach: Object.fromEntries(Object.keys(r.rpc.reach || {}).map((i) => [r.rpc.host(+i), r.rpc.refusedAt(+i)]).filter(([, d]) => d !== null)) };
    const lg = this.ledger && { block: this.ledger.cursor, at: this.ledger.s.ts ? iso(this.ledger.s.ts * 1000) : null, transfers: this.ledger.s.transfers,
      status: this.lgStatus().status, since: this.lgc.since ? iso(this.lgc.since) : null, queue: this.lgQueue.length, switch: this.lgSwitch,
      tick_ms: this.lgMs || 0, tick_max_ms: this.lgMaxMs || 0, rows: { written: this.ledger.stats.rt_written, read: this.ledger.stats.rt_read },
      uncovered: this.lgUncovered || null,
      // the figures' own block (frozen while a replay runs), the log's first block, and a replay's progress (round 5)
      figures_block: this.ledger.s.cursor, log_first: this.ledger.log.first ?? null,
      // what the ledger's share went on, the last tick and since the object woke (round 13)
      step: this.lgStep || null, steps: this.lgSteps || null,
      overpaid: this.overpaidLine() ? { claimed: this.ledger.tokens(this.ledger.overpaid.claimed), total: this.ledger.tokens(this.ledger.overpaid.total), check: "token_block (the distributor held tokens before the ledger's first block), then from_block" } : null,
      replay: this.replay ? { at: this.replay.L.s.cursor, to: this.ledger.cursor, rows_today: this.replay.L.rowsToday(new Date(now).toISOString().slice(0, 10)) }
        : null,
      first: this.ledger.s.first ?? null,
      rows_written: this.ledger.stats.rows_written, rows_read: this.ledger.stats.rows_read, audit: this.lgAudit || null, error: this.ledgerErr || null };
    // a token followed whose ledger has not opened (B09): said, with the error
    const unopened = !lg && this.token && this.ctx.storage.sql ? { status: this.lgSwitch === "off" ? "off" : "unopened", error: this.ledgerErr || null } : null;
    const policy = this.keys === ROLES.rehearsal && this.cfg.treasury ? this.rehearsalUpstream() : null;
    const admission = policy?.mode === "open" && policy.softYield(now) ? "yielding" : policy?.mode;
    return this.publicSourceStatus({ venues, chain: rs(this.token), treasury: rs(this.treasury), ledger: lg || unopened,
      launch_problems: this.launchProblems || [], docs: this.docs, reset: this.resetAt ? { at: this.resetAt } : null,
      ...(admission ? { arbitrum_admission: admission } : {}),
      readers: { connected: this.readerCount(), frame_ms: this.frameMs(), refused: this.refused || 0, send_ms: this.sendMs || 0, send_max_ms: this.sendMax || 0 }, keyed: this.cfg.keyed,
      endpoints: { since: this.endpointsSince || null, by: Object.fromEntries([...this.rpcs].map(([k, r]) => [k, r.stats.by])) },
      role: this.keys === ROLES.rehearsal ? "rehearsal" : "live",
      alerts: { open: Object.keys(this.alerts.open).filter((k) => this.alerts.open[k].told), last_hour: this.alerts.win.n, recent: this.alerts.recent || [] },
      ticks: { n: this.ticks.n, last_ms: this.ticks.last_ms, max_ms: this.ticks.max_ms, mean_ms: this.ticks.n ? Math.round(this.ticks.total_ms / this.ticks.n) : null,
        last_at: this.ticks.last_at ? iso(this.ticks.last_at) : null } });
  }

  /** A held public snapshot still reports Treasury and relay health. Operator, docs and token diagnostics stay private,
   * including saved and newly sent notifications that can quote an invalid launch field. */
  publicSourceStatus(src) {
    if (!src || !this.publicVarHeld()) return src;
    const chain = this.cfg.treasury?.chain, by = src.endpoints?.by;
    return { venues: {}, chain: null, treasury: src.treasury ?? null, ledger: null, launch_problems: [], docs: null,
      reset: src.reset ?? null, readers: src.readers ?? null, keyed: (src.keyed || []).filter(name => name === chain),
      endpoints: { since: src.endpoints?.since ?? null, by: chain && by?.[chain] ? { [chain]: by[chain] } : {} },
      role: "live", alerts: { open: (src.alerts?.open || []).filter(key => key === "treasury"),
        last_hour: src.alerts?.last_hour || 0, recent: (src.alerts?.recent || []).filter(entry => entry.kind === "treasury") },
      ticks: src.ticks ?? null };
  }

  // ---------- facts ----------
  nextKeyRead() { this.keySequence = (this.keySequence || 0) + 1; return this.keySequence; }

  retireReader(ws, code = 4001, reason = "rehearsal session expired") {
    try { ws.close(code, reason); } catch { /* already closed */ }
    this.gone(ws);
  }

  // Both the request and the alarm use this transition. Close the old generation before admitting a new reader.
  // An older KV operation that returns after a later read must never reinstate the retired generation.
  async updateRehearsalKey(value, now, order) {
    const gen = value ? await keyGen(value) : null;
    if (order < (this.appliedKeyRead || 0)) return;
    this.appliedKeyRead = order;
    const was = this.dormant, old = this.secretGen;
    this.secretGen = gen;
    this.secretOkAt = now;
    this.dormant = !gen;
    if (old !== gen || was !== this.dormant) {
      for (const ws of this.ctx.getWebSockets()) {
        this.retireReader(ws, gen ? 4001 : 1001, gen ? "rehearsal key changed" : "rehearsal over");
      }
      await this.saveKeys(now);
    }
  }

  async expireRehearsalKey(now, order) {
    if (!this.secretOkAt || now - this.secretOkAt >= 60e3) await this.updateRehearsalKey(null, now, order);
  }

  async readOperator(now = Date.now()) {
    if (!this.env.OPS) { if (this.requiresPublicArm()) this.publicArmed = false; return; }
    const k = this.keys;
    const order = k.secret ? this.nextKeyRead() : 0;
    // every key this object reads, at once, waited for at most OPS_WAIT_MS (round 2, item 4: five reads one after another
    // could each hang); a key not answered in time reads as failed, and what was read before stands
    const names = [k.secret, k.reset, k.ledger, k.rows, this.cfg.launchVar && !this.requiresPublicArm() ? null : k.launch].filter(Boolean);
    let got;
    let cut = false;
    try { got = await within(Promise.allSettled(names.map((n) => this.env.OPS.get(n))), this.waitFor(this.cfg.OPS_WAIT_MS), "the OPS keys"); }
    catch (e) { got = names.map(() => ({ status: "rejected", reason: e })); cut = true; }
    // cut by the tick's bound: nothing read, nothing changed, and the keys are due again next tick (round 4)
    if (cut) {
      if (this.requiresPublicArm()) this.publicArmed = false;
      if (k.secret) await this.expireRehearsalKey(now, order);
      console.log("the OPS keys took longer than their share of the tick: read again next tick");
      return false;
    }
    const kv = Object.fromEntries(names.map((n, i) => [n, got[i]]));
    const ops = { get: async (n) => { const r = kv[n]; if (!r) return null; if (r.status === "rejected") throw r.reason; return r.value; } };
    if (k.secret) {
      try { await this.updateRehearsalKey(await ops.get(k.secret), now, order); }
      catch { await this.expireRehearsalKey(now, order); }
      if (this.dormant) return;
    }
    try {
      const r = await ops.get(k.reset);
      if (r !== null && r !== this.resetDone) await this.reset(r, now);
    } catch (e) {
      console.log(`operator reset could not be read: ${short(e)}`);
    }
    try {
      // the operator's switch for the ledger: "off" pauses it; any other value runs it, and a new value tells a stopped
      // ledger to try again at once
      const v = await ops.get(k.ledger);
      if (v !== this.lgc.switch) {
        if (v !== "off" && this.lgc.status === "stopped") this.lgc.retry_at = 0;
        // and, while a budget stop is in force today, lifts it for the rest of the UTC day (the stop message says so);
        // never on "rebuild", never without a stop: the day's amount is the OPS key `ledger_rows_day` and nothing else
        const today = iso(now).slice(0, 10), rebuild = typeof v === "string" && v.startsWith("rebuild");
        if (v !== "off" && v !== null && !rebuild && this.lgc.seen && this.lgc.status === "stopped" && this.lgc.rows_stop === today) this.lgc.rows_lift = today;
        // "rebuild ..." (a new value): the ledger emptied and read again from its first block (a removal from a list, a
        // replaced block). The intent is kept with the switch in the same save (B15): an eviction between reading it and
        // starting it does not lose it; it is cleared once the rebuild has started (rebuildLedger())
        if (this.lgc.seen && typeof v === "string" && v.startsWith("rebuild")) this.lgc.rebuild = v;
        this.lgc.switch = v;
        // kept at once: an eviction right after a "rebuild" must not start it over, nor lose it
        if (this.lgc.seen) await this.saveKeys(now);
      }
      this.lgc.seen = true;
      this.lgSwitch = v;
    } catch (e) {
      console.log(`operator's ledger switch could not be read: ${short(e)}`);
    }
    try {
      // the day's budget of the ledger's rows written, set by the operator without a deploy (item 3): a whole number
      // overrides LEDGER_ROWS_DAY (0: no budget); absent or not a number, LEDGER_ROWS_DAY stands
      const v = await ops.get(k.rows);
      const n = v !== null && /^\s*\d+\s*$/.test(v) ? parseInt(v, 10) : null;
      if (n !== this.rowsDayOps) {
        if (v !== null && n === null) console.log(`the OPS key \`${k.rows}\` is not a whole number; LEDGER_ROWS_DAY stands`);
        this.rowsDayOps = n; this.lgc.rows_ops = n;
        if (this.lgc.status === "stopped" && this.lgc.rows_stop) this.lgc.retry_at = 0;
        // kept at once, so it is in force after an eviction (round 11)
        await this.saveKeys(now);
      }
    } catch (e) {
      console.log(`the ledger's day budget could not be read: ${short(e)}`);
    }
    if (this.cfg.launchVar && !this.requiresPublicArm()) return;
    try {
      const v = await ops.get(k.launch);
      const op = parse(v);
      // Revoke before diagnostics can yield. Grant only alongside the newly checked facts.
      const authorized = authorizedLaunch(op);
      if (this.requiresPublicArm() && !authorized) this.publicArmed = false;
      // every part the relay drops or cannot use, said once and listed in src.launch_problems (round 12)
      await this.noteLaunch(v === null ? null : op, v, now);
      if (v !== null && !op) { console.log("operator facts: the KV value `launch` is not JSON; ignored"); return; }
      const changed = JSON.stringify(op) !== JSON.stringify(this.operator);
      if (changed) console.log(`operator facts changed: ${v === null ? "none" : v.slice(0, 300)}`);
      this.operator = op;
      if (this.requiresPublicArm()) this.publicArmed = authorized;
      // kept at once, so they are in force after an eviction (round 11)
      if (changed) await this.saveKeys(now);
    } catch (e) {
      if (this.requiresPublicArm()) this.publicArmed = false;
      console.log(`operator facts could not be read: ${short(e)}`);
    }
  }

  /** The launch facts' problems (launchProblems()), kept for src.launch_problems and told to the owner once for each set
   *  of problems (a corrected set says nothing). */
  async noteLaunch(op, raw, now) {
    const list = launchProblems(op, raw);
    this.launchProblems = list;
    if (!list.length) return;
    const text = `The ${this.keys.launch === "launch" ? "" : "rehearsal's "}launch facts have parts the relay drops or cannot use: ${list.map((p) => `${p.part}: ${p.reason}`).join("; ")}. ${validSchedule(op?.at) ? "Everything else in them is in force." : "Venue opening is held until the launch time is corrected."}`;
    let h = 0x811c9dc5; for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    await this.notify(`launch:${h.toString(16)}`, text, iso(now));
  }

  /** A rehearsal object whose secret was removed: venues closed, readers' sockets closed, no further alarm. It wakes
   *  only when the Worker brings it a request, which needs the secret again. */
  async sleep(now) {
    for (const l of this.links.values()) l.stop();
    this.links.clear();
    for (const ws of this.ctx.getWebSockets()) { try { ws.close(1001, "rehearsal over"); } catch { /* gone */ } }
    await this.save(now);
    await this.ctx.storage.deleteAlarm();
    console.log("rehearsal: no secret in OPS, the object sleeps");
  }

  /** The operator's reset (KV key `reset`, once per value): the ticker, bars, events and venue state dropped, every
   *  reader's socket closed (it reconnects to a snapshot of the new epoch), the venues opened afresh. The treasury reader
   *  carries on from its block (so nothing old is sent again); the token's is started again from the facts. */
  async reset(value, now = Date.now()) {
    console.log(`operator reset (${String(value).slice(0, 60)}): a new epoch`);
    clearTimeout(this.timer); this.timer = 0;
    for (const l of this.links.values()) l.stop();
    this.links.clear();
    this.market = new Market();
    this.hub = new Hub();
    if (this.treasury) this.cursors.treasury = this.treasuryCursor();
    this.treasury = null; this.token = null; this.cursors.chain = null;
    // the ledger starts again from the facts' block with the chain reader
    // (the day's rows carried only once the erase went through: round 3, defect 6)
    if (this.ctx.storage.sql) { const carry = this.carryOf(now); try { Ledger.erase(this.ctx.storage); this.lgc.rows_carry = carry; } catch (e) { console.log(`ledger not erased: ${short(e)}`); } }
    this.ledger = null; this.lgQueue = []; this.lgStamp = null; this.lgProof = null; this.lgSpan = null;
    this.lgc = { ...this.lgc, status: "live", since: now, reason: null, retry_at: 0, told: false, behind_since: 0, overpaid_told: false };
    delete this.alerts.sent["ledger:overpaid"];
    // the first trade and launch price start again (a rehearsal over): the next first trade is the new epoch's
    this.first = null;
    this.firstCompat = false;
    this.firstChecked = false;
    this.opening = new Opening();
    try { await this.ctx.storage.delete("opening"); } catch (e) { console.log(`opening evidence not cleared: ${short(e)}`); }
    try { await this.ctx.storage.delete("first"); } catch (e) { console.log(`first trade not cleared: ${short(e)}`); }
    this.resetDone = value; this.resetAt = iso(now);
    for (const ws of this.ctx.getWebSockets()) { try { ws.close(1012, "reset"); } catch { /* gone */ } }
    await this.save(now);
  }

  rpcFor(chain) {
    if (!this.rpcs.has(chain)) {
      const r = new Rpc(this.cfg.chains[chain].rpc, { ua: UA, retryWindowMs: Math.min(1500, this.period() / 3) });
      if (this.savedBy && this.savedBy[chain]) r.stats.by = this.savedBy[chain];
      this.rpcs.set(chain, r);
    }
    const r = this.rpcs.get(chain);
    if (this.keys === ROLES.rehearsal && chain === this.cfg.treasury?.chain) {
      r.admit = () => {
        const now = Date.now();
        return !this.reservePublicTurn(now) && this.rehearsalUpstream().allowed(now, this.ticks.n, true);
      };
      r.onThrottle = (host, now, calls) => {
        this.rehearsalUpstream().throttle(host, now);
        this.segmentPressure(host, now, calls);
      };
    }
    r.onPause = (until) => {
      // A short cooldown expires by the next turn. Persist longer advertised pauses through the usual
      // coalesced tick save so a replacement object cannot immediately ask the same host again.
      if (until > Date.now() + this.period()) this.saveDue = true;
    };
    r.onCodeLimit = () => { this.saveDue = true; };
    if (this.savedCodeLimits?.[chain]) {
      Object.assign(r.codeLimits, this.savedCodeLimits[chain]);
      delete this.savedCodeLimits[chain];
    }
    if (this.savedPauses?.[chain]) {
      r.restorePauses?.(this.savedPauses[chain]);
      delete this.savedPauses[chain];
    }
    return r;
  }

  rpcForTreasury(chain, sharedWork) {
    const shared = this.rpcFor(chain);
    if (sharedWork || !this.cfg.treasuryArchive || this.keys !== ROLES.live || shared.urls !== this.cfg.chains[chain].rpc) return shared;
    if (!this.treasuryRpc) {
      const rpc = new Rpc([...shared.urls, this.cfg.treasuryArchive], { ua: shared.ua, retryWindowMs: shared.retryWindowMs });
      rpc.stats.by = shared.stats.by;
      rpc.throttled = shared.throttled;
      rpc.onPause = shared.onPause;
      this.treasuryRpc = rpc;
    }
    return this.treasuryRpc;
  }

  rehearsalUpstream() {
    return this.rehearsalAdmission ||= new RehearsalAdmission(this.savedAdmission, () => { this.saveDue = true; });
  }

  tokenAdmission() {
    return !this.hasProtectedToken() || this.rehearsalUpstream().allowed(Date.now(), this.ticks.n);
  }

  hasProtectedToken() {
    return this.keys === ROLES.rehearsal && !!this.cfg.treasury && this.token?.key?.split(":")[0] === this.cfg.treasury.chain;
  }

  /** How often the docs are read: every DOCS_SLOW_MS (ten minutes); every DOCS_MS (a minute) from DOCS_LEAD_MS (24 hours)
   *  before `at` until a token is accepted, and for DOCS_HOT_MS (an hour) after the sections watched change. */
  docsEvery(now, facts) {
    const at = Date.parse(facts.at || "");
    const soon = Number.isFinite(at) && now >= at - this.cfg.DOCS_LEAD_MS && !facts.token;
    const changed = this.docsMeta.changed_at > 0 && now - this.docsMeta.changed_at < this.cfg.DOCS_HOT_MS;
    return soon || changed ? this.cfg.DOCS_MS : this.cfg.DOCS_SLOW_MS;
  }

  async watchDocs(now) {
    const at = iso(now), m = this.docsMeta, readBefore = m.read_at;
    m.read_at = now;
    const every = Math.round(this.docsEvery(now, factsOf(this.operator, this.found)) / 1000);
    // asked conditionally: a 304 costs nothing and changes nothing. Variational's host (GitBook) sent neither an ETag
    // nor a Last-Modified for llms-full.txt and answered If-Modified-Since with a full 200 (4 Dec 2026), so there the
    // copy is read whole and only a hash of the watched sections tells a change.
    const headers = { "User-Agent": UA };
    if (m.etag) headers["If-None-Match"] = m.etag;
    if (m.last_modified) headers["If-Modified-Since"] = m.last_modified;
    let text, res;
    try {
      // (at most DOCS_WAIT_MS of the tick, the body included: round 2, item 4)
      const wait = this.waitFor(this.cfg.DOCS_WAIT_MS);
      res = await within(fetch(this.cfg.docsUrl, { headers, signal: AbortSignal.timeout(Math.max(1, wait)) }), wait, "the docs");
      if (res.status === 304) {
        m.ok_at = now;
        this.docs = { ...this.docs, at, status: "not modified", every_s: every };
        await this.retryNotices(new Set(), at);
        return;
      }
      if (!res.ok) { this.docs = { at, status: `HTTP ${res.status}`, every_s: every }; return; }
      text = await within(res.text(), Math.max(1, this.left() === Infinity ? this.cfg.DOCS_WAIT_MS : this.left()), "the docs' text");
    } catch (e) {
      this.docs = { at, status: short(e), every_s: every };
      // a read the tick's own deadline cut (or the request's, the same bound) is no read: the next tick tries again (round 4)
      if (/took longer than|aborted|timeout/i.test(String((e && e.message) || e) + String(e && e.name))) m.read_at = readBefore;
      return;
    }
    m.etag = res.headers.get("etag") || null;
    m.last_modified = res.headers.get("last-modified") || null;
    m.ok_at = now;
    const validators = [m.etag && "etag", m.last_modified && "last-modified"].filter(Boolean).join(", ") || "none";
    const sections = {};
    for (const h of SECTIONS) { const t = sectionOf(text, h); if (t !== null) sections[h] = t; }
    if (!("$VAR" in sections)) { this.docs = { at, status: "no $VAR section", validators, every_s: every }; return; }
    const hash = await sha256(JSON.stringify(sections));
    if (m.hash && m.hash !== hash) { m.changed_at = now; console.log("docs: the watched sections changed"); }
    m.hash = hash;
    const cands = candidates(sections, this.cfg.chains), found = [];
    let asked = 0;
    // the ERC-20 checks of addresses new to it: at most ERC20_WAIT_MS of the tick in all (round 2, item 4: an endpoint
    // timing out held a docs round for 8 s an endpoint); one not reached waits for the next round
    const checksEnd = Date.now() + this.waitFor(this.cfg.ERC20_WAIT_MS);
    for (const c of cands) {
      const prev = this.checked[c.address];
      if (prev && prev.var) { found.push({ ...prev.var, section: c.section, line: c.line }); continue; }
      if (prev && !prev.done && now - prev.at < 60 * 60e3) continue;   // not a VAR ERC-20 within the hour
      if (asked >= 3 || Date.now() >= checksEnd) break;          // at most three new addresses a minute, within the bound
      asked++;
      // the chains that answered "not VAR" before are kept (round 4: a check the bound cut was recorded as "not a VAR
      // ERC-20 on any configured chain" and skipped for an hour; now an address is judged only once every chain answered,
      // and a cut check resumes with the chains it did not finish)
      const done = new Set(prev && prev.done ? prev.done : []);
      let hit = null, all = true;
      for (const chain of order(c, this.cfg.chains)) {
        if (done.has(chain)) continue;
        try {
          if (Date.now() >= checksEnd) throw new Error("out of time");
          const f = await erc20(this.rpcFor(chain), c.address, { deadline: checksEnd, share: true });
          if (isVar(f)) { hit = { address: c.address, chain, decimals: f.decimals, name: f.name }; break; }
          done.add(chain);
        } catch { all = false; /* that chain did not answer: the next, and this one again next round */ }
      }
      if (hit) { this.checked[c.address] = { at: now, var: hit }; found.push({ ...hit, section: c.section, line: c.line }); }
      else if (all) {
        this.checked[c.address] = { at: now, var: null };
        if (!this.seen.some((s) => s.address === c.address)) this.seen.push({ address: c.address, seen_at: at, section: c.section, why: "not a VAR ERC-20 on any configured chain" });
      } else this.checked[c.address] = { at: now, var: null, done: [...done] };
    }
    const facts = factsOf(this.operator, this.found);
    const d = decide({ token: facts.token, chain: facts.chain, conflicts: this.conflicts }, found, at, this.cfg.docsUrl);
    if (d.accept) { this.found = d.accept; console.log(`docs: found ${d.accept.token} on ${d.accept.chain}`); }
    if (d.conflicts.length) { this.conflicts.push(...d.conflicts); console.log(`docs: second address ${d.conflicts.map((c) => c.address).join(", ")}`); }
    for (const n of d.notes) await this.notify(n.key, n.text, at);
    await this.retryNotices(new Set(d.notes.map((n) => n.key)), at);
    this.docs = { at, status: "read", validators, every_s: Math.round(this.docsEvery(now, factsOf(this.operator, this.found)) / 1000),
      changed_at: m.changed_at ? iso(m.changed_at) : null, addresses: cands.length, found: this.found ? this.found.token : null, conflicts: this.conflicts.length };
  }

  // a message the owner could not be sent is tried again on the next docs rounds, at most five times in all
  async retryNotices(skip, at) {
    for (const [key, v] of Object.entries(this.notified)) if (!skip.has(key) && !v.ok && v.tries < 5 && v.text) await this.notify(key, v.text, at);
  }

  /** The owner is told through the watch Worker's Telegram path (service binding WATCH, entrypoint Notify). Once per
   *  key; a failed send is tried again on the next few docs rounds. */
  async notify(key, text, at) {
    const prev = this.notified[key];
    if (prev && (prev.ok || prev.tries >= 5)) return;
    let ok = false, cut = false;
    try {
      ok = await this.send(this.keys.tag + text);
      if (ok) this.noteSent(key, text, Date.parse(at) || Date.now());
    } catch (e) {
      // (a send the tick's own deadline cut is no try: round 4)
      cut = /took longer than|did not answer this tick/.test(String(e && e.message));
      console.log(`notify failed: ${short(e)}`);
    }
    this.notified[key] = { at, ok: !!ok, tries: (prev ? prev.tries : 0) + (cut ? 0 : 1), text: ok ? undefined : text };
    console.log(`${ok ? "told the owner" : "could not tell the owner"}: ${text}`);
  }

  // ---------- alerts ----------
  /** One alert through the watch's Notify entrypoint. `open`: a trouble starts (at most once per kind and subject per
   *  ALERT_COOLDOWN_MS); `back`: it ended, sent only when its start was. At most ALERT_CAP messages an hour in all; the
   *  first one past it says the rest are held. */
  async alert(key, text, now, back = false) {
    const a = this.alerts, w = a.win, was = { open: a.open[key], sent: a.sent[key], win: { ...w } };
    if (back) { if (!a.open[key] || !a.open[key].told) { delete a.open[key]; return false; } delete a.open[key]; }
    else {
      if (a.sent[key] && now - a.sent[key] < this.cfg.ALERT_COOLDOWN_MS) return false;
      a.sent[key] = now;
    }
    if (now - w.start >= 3600e3) { w.start = now; w.n = 0; w.capped = false; }
    let own = true;
    if (w.n >= this.cfg.ALERT_CAP) {
      if (w.capped) return false;
      w.capped = true; own = false;
      text = `More than ${this.cfg.ALERT_CAP} relay alerts within the hour; the rest are held until ${iso(w.start + 3600e3).slice(11, 16)} UTC. Live state: https://varmonitor.xyz/live/state.json`;
    } else w.n++;
    let ok = false;
    try { ok = await this.send(this.keys.tag + text); } catch (e) { console.log(`alert not sent: ${short(e)}`); }
    if (ok) this.noteSent(key, text, now);
    console.log(`alert${ok === "handed" ? " (handed to the watch, no answer in time)" : ok ? "" : " (not sent)"}: ${text}`);
    // a message that did not go leaves nothing saying it did (round 4: two of three alerts due in a tick out of time were
    // marked told and never sent): its cooldown, the hour's count and a "back" line's open trouble as they were, so the
    // next tick tries again. One handed to the watch went (round 6). Without the watch binding (a local run) there is
    // nobody to tell: as told.
    if (!ok && this.env.WATCH) {
      if (back) a.open[key] = was.open; else if (was.sent === undefined) delete a.sent[key]; else a.sent[key] = was.sent;
      a.win.start = was.win.start; a.win.n = was.win.n; a.win.capped = was.win.capped;
      return false;
    }
    return own;
  }

  /** The last ten lines that went to the owner, for src.alerts.recent (round 13): when, its kind, its first 120
   *  characters. (The lines carry no secret: S03.) */
  noteSent(kind, text, now = Date.now()) {
    const a = this.alerts;
    a.recent = (a.recent || []).concat([{ at: iso(now), kind, text: String(text).slice(0, 120) }]).slice(-10);
  }

  /** The distributor paid out more than its counted total (round 13): told once, with the two numbers and what to check. */
  overpaidLine() { const l = this.ledger; try { return l && l.s.cursor !== null && (l.distribution(), l.overpaid) ? l.overpaid : null; } catch { return null; } }
  async tellOverpaid(now) {
    const o = this.overpaidLine(), l = this.ledger;
    // (round 15: the flag clears with the overpay, and at a reset or a rebuild, so it is told again when it comes back)
    if (!o) { this.lgc.overpaid_told = false; return; }
    if (this.lgc.overpaid_told) return;
    const t = (x) => l.tokens(x).toLocaleString("en-US", { maximumFractionDigits: 2 });
    if (await this.alert("ledger:overpaid", `The token's ledger counts ${t(o.claimed)} tokens paid out as claims, more than the ${t(o.total)} it counts as the distributor's total (what it held as the claims window opened and every receipt after): a share above 100% is never right, so the genesis total and every share of it are sent null. Check \`token_block\`: the distributor held tokens before the ledger's first block, so it is not the token's first block (then \`from_block\`); a rebuild reads from a corrected one.`, now)) this.lgc.overpaid_told = true;
  }

  /** A trouble that lasts: opened once it has lasted `after`, told once (alert's cooldown), and closed with a line. */
  async trouble(key, bad, now, after, openText, backText) {
    const a = this.alerts;
    if (bad) {
      const o = a.open[key] || (a.open[key] = { since: now, told: false });
      // told only when its own line went out: a start held back by the cooldown (a flapping feed) gets no "back" either
      if (!o.told && now - o.since >= after) o.told = await this.alert(key, openText(now - o.since), now);
      return;
    }
    const o = a.open[key];
    if (o) await this.alert(key, backText(now - o.since), now, true);
  }

  /** What is checked on every tick: the chain readers once a launch is in sight (the launch facts carry `at` and it is
   *  within 24 hours, or the venues are open: before that nothing a reader sees is on a page that depends on it, and a
   *  line the owner cannot act on at night teaches him to ignore the channel; the trouble is counted and shown in `src`,
   *  told to nobody), the venues, the price's exchange and the docs once the venues open. */
  launchInSight(now) {
    const at = Date.parse((this.hub.launch && this.hub.launch.at) || (factsOf(this.operator, this.found).at || ""));
    return this.links.size > 0 || (Number.isFinite(at) && now >= at - 24 * 3600e3);
  }

  async checkAlerts(now) {
    const a = this.alerts, c = this.cfg;
    await this.tellStop(now);
    await this.tellOverpaid(now);
    const sight = this.launchInSight(now);
    if (this.treasury && sight) {
      const t = this.treasury;
      // The live object's Treasury reader owns its upstream alerts. A private bridge outage has the old elapsed
      // alert threshold even though its same-service requests run more often than chain polls.
      const bad = this.keys === ROLES.rehearsal ? t.mirrorFailureSince > 0 && now - t.mirrorFailureSince >= 20000 * c.ALERT_TREASURY_FAILS :
        (t.fails || 0) >= c.ALERT_TREASURY_FAILS;
      await this.trouble("treasury", bad, now, 0,
        () => `The Protocol Treasury reader has not read cleanly ${t.fails} times in a row: ${t.err || "no answer"}. Buyback and burn figures lag or pause until it does.`,
        () => "The Protocol Treasury reader is reading again.");
    }
    if (this.token && sight) {
      const t = this.token;
      await this.trouble("chain", (t.fails || 0) >= c.ALERT_CHAIN_FAILS, now, 0,
        () => `The token's ${t.key.split(":")[0]} reader has not read cleanly ${t.fails} times in a row: ${t.err || "no answer"}. Transfers, claims and the ledger lag or pause until it does.`,
        () => "The token's chain reader is reading again.");
    }
    // a ledger that does not open (B09): told once it has failed for LEDGER_BEHIND_MS, and when it opens
    // (also when the facts name a token that is not followed yet, its decimals unknown and the chain unreadable: round 11)
    const fl = factsOf(this.operator, this.found), named = !!(fl.token && fl.chain && own(this.cfg.chains, fl.chain));
    if ((this.token || named) && this.ctx.storage.sql && (!this.ledger || this.lgStatus(this.ledger).status === "live" || !a.open["ledger:open"])) {
      await this.trouble("ledger:open", !this.ledger, now, c.LEDGER_BEHIND_MS,
        (ms) => `The token's ledger could not be opened for ${Math.max(1, Math.round(ms / 60e3))} minutes (${this.ledgerErr || (this.token ? "no error kept" : "no token is followed yet: its decimals are not known")}); none of its figures are sent until it opens. It is tried again every tick.`,
        () => "The token's ledger is open again.");
    }
    if (!this.links.size) {
      for (const k of Object.keys(a.open)) if (k.startsWith("venue:") || k === "docs") delete a.open[k];
      a.ref = null; this.venuesAt = null;
      return;
    }
    if (this.venuesAt == null) this.venuesAt = now;
    const min = (ms) => Math.max(1, Math.round(ms / 60e3));
    const age = (ms) => (ms < 3600e3 ? `${min(ms)} minutes` : `${Math.floor(ms / 3600e3)} h ${Math.round((ms % 3600e3) / 60e3)} min`);
    for (const [k, l] of this.links) {
      const st = l.status(now), err = st.last_error ? ` (last error: ${st.last_error})` : "";
      await this.trouble(`venue:${k}`, !st.up, now, c.ALERT_VENUE_MS,
        (ms) => `${nameOf(k)}'s feed has been down for ${min(ms)} minutes${err}; the 24h volume leaves it out from 10 minutes, and buys and sells skip it.`,
        (ms) => `${nameOf(k)}'s feed is back after ${min(ms)} minutes.`);
    }
    // the price's exchange changed because the one it followed stopped (not because another grew larger). Round 13: the
    // rehearsal's "Binance stopped sending" 44 s after the venues opened: Hyperliquid, the largest, joined last and took
    // the reference by its volume while Binance's socket was being replaced (a link is not `up` between a close and the
    // next open). Now: nothing about the reference while the venues are joining (until each has been heard since they
    // opened, or ALERT_VENUE_MS); told only when the venue that held it has sent nothing past the market's bound
    // (`freshMs`, the summary leaving it out) and its last volume was still the largest; "the next largest" only when no
    // other venue's last volume is larger than the one it now follows.
    const s = this.market.summary(now), ref = s.ref;
    const joined = now - this.venuesAt >= c.ALERT_VENUE_MS || [...this.links.keys()].every((k) => { const v = this.market.venues.get(k); return v && v.seen >= this.venuesAt; });
    if (!joined) a.ref = null;
    else {
      const was = a.ref && ref && ref !== a.ref ? s.venues[a.ref] : null, vol = (v) => (v && Number.isFinite(v.volume_24h_usd) ? v.volume_24h_usd : -1);
      if (was && !was.fresh && vol(was) >= vol(s.venues[ref])) {
        const next = Object.entries(s.venues).every(([k, v]) => k === a.ref || k === ref || vol(v) <= vol(s.venues[ref]));
        await this.alert(`ref:${a.ref}`, `${nameOf(a.ref)} stopped sending, so the price now follows ${nameOf(ref)}, ${next ? "the next largest exchange" : "the largest exchange still sending"}.`, now);
      }
      if (ref) a.ref = ref;
    }
    const okAt = this.docsMeta.ok_at || 0;
    await this.trouble("docs", okAt > 0 && now - okAt >= c.ALERT_DOCS_MS, now, 0,
      (ms) => `Variational's docs have not been read for ${age(now - okAt)} (last try: ${this.docs.status || "none"}); a token address published there would not be picked up.`,
      () => "Variational's docs are being read again.");
  }

  // ---------- sources ----------
  publishLaunch(facts) {
    // The current wire draws claims only from the verified ledger, including while SQLite is unavailable.
    if (this.publicVarHeld()) {
      if (this.hub.retireToken()) {
        this.market = new Market();
        this.saveDue = true;
        for (const ws of this.ctx.getWebSockets()) this.retireReader(ws, 1012, "Public launch authorization withdrawn");
      }
      if (this.hub.src) this.hub.set("src", this.publicSourceStatus(this.hub.src));
      facts = factsOf(null, null);
    }
    if (this.requiresPublicArm()) facts = { ...facts, public_armed: !this.publicVarHeld() };
    const payout_history = this.requiresPublicArm() && !this.publicVarHeld() && !this.replay && !this.lgc.rebuild &&
      !["off", "stopped"].includes(this.lgc.status) && this.lgc.payout_reorg !== this.ledger?.log.generation ?
      payoutHistory(this.ledger, facts) : null;
    this.hub.set("launch", { ...facts, claims_source: "ledger", ...(this.requiresPublicArm() && !this.publicVarHeld() ? { payout_history } : {}) });
  }

  arrangeTreasury(sharedWork = false) {
    if (this.cfg.treasury) {
      const t = this.cfg.treasury, c = this.cfg.chains[t.chain];
      const rpc = this.rpcForTreasury(t.chain, sharedWork);
      if (this.treasury) {
        if (this.treasury.rpc !== rpc) {
          const reader = this.treasury.reader;
          this.treasury.rpc = reader.rpc = rpc;
          reader.cachedHeads = reader.headObservations = reader.treasuryRead = null;
        }
        return;
      }
      const from = this.cursors.treasury && Number.isFinite(this.cursors.treasury.next) ? this.cursors.treasury.next : null;
      this.treasury = { rpc, ok: null, sourceEpoch: this.cursors.treasury?.sourceEpoch || null,
        anchors: Array.isArray(this.cursors.treasury?.anchors) ? this.cursors.treasury.anchors : [],
        mirrorFloor: this.cursors.treasury?.mirrorFloor ?? null,
        reader: new LogReader({ rpc, filters: treasuryFilters(t), from, confirm: c.confirm, span: c.span, lookback: 0, ...this.readTimes(c) }) };
      const health = this.cursors.treasury?.health;
      if (Number.isSafeInteger(health?.at) && Number.isSafeInteger(health.fails) && health.fails >= 0 &&
          health.up === (health.fails === 0)) {
        this.treasury.health = health;
        if (this.keys === ROLES.live) this.treasury.fails = health.fails;
      }
      if (this.treasury.sourceEpoch && Number.isSafeInteger(this.treasury.mirrorFloor))
        this.treasury.refill = this.hub.cover.treasury > this.treasury.mirrorFloor;
      // Older versions saved the provider tip here. It is reusable only when it is the saved completed cursor.
      const held = this.hub.heads.treasury;
      const anchor = this.cursors.treasury?.anchor;
      if (Number.isInteger(from) && anchor?.block === from - 1 && /^0x[0-9a-f]{64}$/i.test(anchor.hash || "")) this.treasury.reader.anchor = anchor;
      if (held && held.processed && from !== null && held.n === from - 1 && Number.isFinite(held.ts)) this.treasury.reader.processed = { n: held.n, ts: held.ts };
      else if (held) this.hub.set("heads", { ...this.hub.heads, treasury: null });
    }
  }

  async arrange(facts, now) {
    if (this.publicVarHeld()) facts = factsOf(null, null);
    // Facts may have been saved just before an eviction; repair a previously invalid opening before another snapshot.
    this.publishLaunch(facts);
    this.reconcileFirst([], now);
    this.arrangeTreasury(!!facts.token || facts.venues.length > 0);
    // the token: once it and its chain are known
    const key = facts.token && facts.chain && own(this.cfg.chains, facts.chain) ? `${facts.chain}:${facts.token}:${facts.distributor || ""}` : null;
    // Public launch facts normalize malformed values to null. The raw operator value
    // distinguishes an invalid restriction from the intentional unfiltered mode.
    const topics = this.operator && Object.hasOwn(this.operator, "claim_topics") ? this.operator.claim_topics : facts.claim_topics;
    const filters = key ? tokenFilters({ token: facts.token, distributor: facts.distributor, claim_topics: topics }) : null;
    this.factsBurn = facts.burn;
    if ((this.token && this.token.key) !== key) {
      if (this.token) console.log(`chain reader for ${this.token.key} stopped`);
      // (a replay is for the ledger it derives: one for the same token and facts resumes from its own saved state)
      this.token = null; this.ledger = null; this.lgQueue = []; this.lgStamp = null; this.lgProof = null; this.lgSpan = null; this.replay = null;
      if (key) {
        const c = this.cfg.chains[facts.chain], rpc = this.rpcFor(facts.chain);
        const saved = this.cursors.chain && this.cursors.chain.key === key ? this.cursors.chain.next : null;
        const from = Number.isFinite(saved) ? saved : facts.from_block;
        let decimals = facts.decimals;
        if (!Number.isInteger(decimals)) { try { decimals = (await erc20(rpc, facts.token, { deadline: Date.now() + this.waitFor(this.cfg.ERC20_WAIT_MS) })).decimals; } catch { decimals = null; } }
        if (!Number.isInteger(decimals)) { console.log(`chain reader for ${key}: decimals unknown yet`); return; }
        this.token = { key, rpc, ok: null, decimals, burn: facts.burn, slot: c.slot || 0, reader: new LogReader({ rpc, filters, from, confirm: c.confirm, span: c.span, lookback: c.lookback, ...this.readTimes(c) }) };
        this.hub.cover.chain = null;
        this.ledger = this.openLedger(facts, key, decimals);
        console.log(`chain reader for ${key} from ${from === null || from === undefined ? `the head less ${c.lookback} blocks` : `block ${from}`}`);
      }
    } else if (this.token && !this.ledger && this.ctx.storage.sql) {
      // a ledger that could not be opened (a passing SQLite error) is tried again every tick until it opens (B09): the
      // token followed is not a ledger started
      this.ledger = this.openLedger(facts, key, this.token.decimals);
      if (this.ledger) console.log(`ledger for ${key} opened on a later tick`);
    }
    // The distributor's verified event signatures can arrive or change after trading starts.
    // Updating this filter leaves the transfer reader's position and financial ledger intact.
    if (this.token) this.token.reader.filters = filters;
    // the venues: from VENUE_LEAD_MS before `at` (or at once when there is no `at`)
    const at = Date.parse(facts.at || "");
    const want = !validSchedule(facts.at) || (Number.isFinite(at) && now < at - this.cfg.VENUE_LEAD_MS) ? [] : facts.venues;
    const keys = new Set();
    for (const v of want) {
      let k = v.venue;
      if (keys.has(k)) k = `${v.venue}:${v.symbol}`;
      keys.add(k);
      if (this.links.has(k)) continue;
      const a = own(ADAPTERS, v.venue);
      if (!a) continue;
      this.market.add(k, v.venue, v.symbol, v.quote || a.quote(v.symbol), { sides: !!a.sides, now });
      // a local run's stub address in place of the venue's own (a venue with two sockets takes one per socket, in order)
      const override = own(this.cfg.venueUrls, v.venue);
      const pick = (url) => {
        const list = [].concat(override), i = a.legs ? a.legs(v.symbol).findIndex((l) => l.url === url) : 0;
        return list[Math.max(0, i)] || list[0];
      };
      const open = override ? (url) => openSocket(pick(url)) : openSocket;
      this.links.set(k, new VenueLink({ key: k, venue: v.venue, symbol: v.symbol, open, fetchImpl: (...x) => fetch(...x), rest: own(this.cfg.venueRest, v.venue) || null,
        onUpdates: (kk, ups, t, session) => this.onVenue(kk, ups, t, session), onState: (kk, up, t) => this.market.setUp(kk, up, t), log: (s) => console.log(s) }));
      console.log(`venue ${k} ${v.symbol} on`);
    }
    for (const [k, l] of this.links) if (!keys.has(k)) { l.stop(); this.links.delete(k); this.market.remove(k); console.log(`venue ${k} off`); }
    // a venue restored from storage that is no longer configured is not counted (its sides would be)
    for (const k of [...this.market.venues.keys()]) if (!keys.has(k)) this.market.remove(k);
  }

  onVenue(key, ups, now, session = null) {
    this.watchClock(now);
    // Late exchange confirmations can update the opening before Market sees them.
    ups = ups.filter(u => plausibleMarketTime(u, now));
    if (!ups.length) return;
    let changed = false;
    const late = [], v = this.market.venues.get(key);
    const upgrade = b => {
      if (!b) return;
      // Native evidence cannot pick its own reference ahead of the grouped USD bar. Pending minutes still go
      // through Market.barOf; a published minute permits only upgrades from its already-selected reference.
      if (b.start > this.market.closedUpTo) return;
      const selected = this.hub.bars.find(x => x.start === b.start)?.ref ??
        this.opening.s.minutes.find(x => x[0] === b.start)?.[3];
      if (selected ? selected === key : this.market.venues.size === 1) late.push({ ...b, closed: true, ref: key, late: true });
    };
    const feed = session && Number.isInteger(session.feed) ? `${key}:${session.feed}` : null;
    if (v && Number.isFinite(session && session.session_at) && ups.some(u => u.k === 'kline' || u.k === 'trade') &&
      this.opening.activate(session.session_at, feed)) {
      if (!this.reconcileFirst([], now)) this.saveOpening();
      changed = true;
    }
    // A confirmed candle can arrive after Market has moved on (reconnects and out-of-order venue messages). It may
    // correct opening evidence, but it does not rewind current prices, fabricate a whole minute from one trade, or
    // replace an already selected reference candle with another venue's close.
    for (const u of ups) {
      u.activation_at = (feed && this.opening.s.feeds[feed]) ?? (v && v.bar && v.bar.activation_at);
      u.session_at = session && session.session_at;
      const fx = v && v.usd();
      if (v && this.opening.confirmActivationTrade(u, key, now)) {
        if (!this.reconcileFirst([], now)) this.saveOpening();
        changed = true;
      }
      if (fx && u.k === "kline" && u.closed && (u.start <= this.market.closedUpTo || (v.bar && u.start < v.bar.start))) {
        const b = { start: u.start, o: u.o * fx, h: u.h * fx, l: u.l * fx, c: u.c * fx, v: Number.isFinite(u.vq) ? u.vq * fx : 0,
          closed: true, close_kind: 'exchange', source_ts: Number.isFinite(u.ts) ? Math.min(u.ts, now) : now, activation_at: u.activation_at,
          volume_evidence: Number.isFinite(u.vq) && u.vq > 0 ? 'positive' : u.vq === 0 ? 'zero' : 'unknown' };
        if ([b.start, b.o, b.h, b.l, b.c, b.v].every(Number.isFinite) && b.c > 0 && b.v >= 0) {
          if (b.start > this.market.closedUpTo) {
            if (!this.market.minutes.has(b.start)) this.market.minutes.set(b.start, new Map());
            this.market.minutes.get(b.start).set(key, b); changed = true;
          } else upgrade({ ...b, volume_evidence: b.volume_evidence === 'zero' && this.market.venues.size > 1 ? 'unknown' : b.volume_evidence });
        }
      }
      changed = this.market.apply(key, u, now) || changed;
      if (v && v.rollover) {
        const b = v.barUsd(v.rollover);
        if (b) upgrade({ ...b, volume_evidence: b.volume_evidence === 'zero' && this.market.venues.size > 1 ? 'unknown' : b.volume_evidence });
      }
    }
    if (late.length) changed = this.reconcileFirst(late, now) || changed;
    if (!changed || this.timer) return;
    this.timer = setTimeout(() => { this.timer = 0; this.toHub(Date.now()); this.flush(); }, this.frameMs());
  }

  /** A chain reader's bounds: its poll's time, its heads' time, the margin in blocks (LAG_S of the chain's blocks), the
   *  stuck time. */
  readTimes(c) {
    const k = this.cfg;
    return { readMs: k.READ_MS, headMs: k.HEAD_MS, headReuseMs: 30000, margin: Math.max(2, Math.ceil(k.LAG_S / (c.slot || 1))), stuckMs: k.STUCK_MS };
  }

  /** A poll that read but reports trouble (the heads far apart, the range's end stuck) counts as a failure: the owner is
   *  told after the same number in a row, with the reader's own line. */
  readOk(t, kind) {
    if (t.reader.trouble) { t.ok = false; t.fails = (t.fails || 0) + 1; t.err = t.reader.trouble; console.log(`${kind}: ${t.reader.trouble}`); }
    else { t.ok = true; t.fails = 0; t.err = null; }
  }

  treasuryCursor() {
    const { next, anchor } = this.treasury.reader;
    const { sourceEpoch, anchors, mirrorFloor, health } = this.treasury;
    return { next, ...(anchor ? { anchor } : {}), ...(sourceEpoch ? { sourceEpoch, mirrorFloor } : {}),
      ...(anchors?.length ? { anchors } : {}), ...(health ? { health } : {}) };
  }

  mirrorUrgent(now) {
    const ts = this.treasury.reader.processed?.ts;
    return !(ts > 0) || now - ts * 1000 >= 25e3;
  }

  async serviceTreasury(now) {
    const cadence = this.keys !== ROLES.rehearsal ? this.cfg.TREASURY_MS : this.mirrorUrgent(now) ? 5000 : 10000;
    this.mark("treasury", cadence, now);
    return this.pollTreasury();
  }

  async pollTreasury() {
    if (this.keys === ROLES.rehearsal) return this.pollTreasuryMirror();
    const t = this.treasury;
    // its READ_MS out of what is left of the tick; too little left, and it is polled next tick instead (round 2, item 4)
    const allowance = this.treasuryReadMs();
    if (!this.pollTime(t.reader, "treasury", allowance)) return;
    // An idle public relay has no token ledger or market feed to contend with. After a failed read,
    // let its scheduled poll finish the existing two-source recovery check, even across the next
    // five-second alarm. Durable Object alarms run one at a time. Healthy polls keep their turn's limit.
    if (this.treasuryRpc && t.rpc === this.treasuryRpc && this.keys === ROLES.live && !this.token && !this.links.size &&
        (t.ok === false || (t.ok == null && t.health?.up === false))) t.reader.readMs = allowance;
    const wasHealthy = t.ok === true;
    t.retryAt = null;
    try {
      // each range handed over whole before the reader's place moves past it (relay/chain.js LogReader.poll)
      const { processed } = await t.reader.poll({ observations: this.headPoll(t.rpc), hand: (g) => {
        this.hub.begin("treasury", t.reader.start);
        this.hub.events(treasuryEvents(g.logs, this.cfg.treasury));
        (t.anchors ||= []).push([g.to, g.toHash]);
        if (t.anchors.length > 128) t.anchors.shift();
      } });
      this.hub.begin("treasury", t.reader.start);
      if (processed) this.hub.set("heads", { ...this.hub.heads, treasury: { chain: this.cfg.treasury.chain, ...processed, processed: true } });
      this.readOk(t, "treasury");
    } catch (e) {
      t.ok = false; t.fails = (t.fails || 0) + 1; t.err = short(e);
      console.log(`treasury: ${short(e)}`);
    }
    const health = { at: Date.now(), up: t.ok === true, fails: t.fails || 0 };
    if (t.health?.up !== health.up || (!health.up && health.fails <= 2)) this.saveDue = true;
    t.health = health;
    if (this.tickEnd && wasHealthy && t.ok === false && t.reader.processed) {
      // One short retry after an otherwise healthy poll missed. Sustained failures resume the normal cadence,
      // and Rpc still honors each endpoint's own cooldown.
      const retryAt = Date.now() + Math.min(7000, this.cfg.TREASURY_MS / 2);
      if (retryAt < this.next.treasury && !t.rpc.urls.some((_, i) => t.rpc.paused(i, retryAt)))
        this.next.treasury = t.retryAt = retryAt;
    }
  }

  async pollTreasuryMirror() {
    const t = this.treasury, hub = this.hub, epoch = hub.epoch, generation = this.secretGen;
    t.lastMirrorRead = Date.now();
    const read = t.mirrorRead = (t.mirrorRead || 0) + 1;
    const stillCurrent = () => t === this.treasury && t.mirrorRead === read && hub === this.hub && hub.epoch === epoch &&
      generation === this.secretGen && !this.dormant;
    const url = new URL(TREASURY_MIRROR_PATH, "https://varmonitor.xyz");
    if (t.sourceEpoch && !t.refill && Number.isSafeInteger(hub.cover.treasury) && Number.isSafeInteger(t.reader.next) && t.reader.anchor?.hash) {
      url.searchParams.set("epoch", t.sourceEpoch);
      url.searchParams.set("after", String(t.reader.next - 1));
      url.searchParams.set("hash", t.reader.anchor.hash);
    }
    let packet;
    try {
      if (!this.env.RELAY || this.dormant) throw new Error("the public Treasury is unavailable");
      const get = async () => {
        const reply = await relayOf(this.env).fetch(new Request(url));
        return reply.ok ? reply.json() : null;
      };
      packet = await within(get(), this.waitFor(700), "the public Treasury read");
      if (!stillCurrent()) return;
      if (!validateTreasurySlice(packet, this.cfg.treasury, Date.now())) throw new Error("no complete public Treasury range");
      const same = t.sourceEpoch === packet.epoch, next = t.reader.next, head = packet.head;
      const check = packet.check;
      if (same && t.health && (!check || check.at < t.health.at || (check.at === t.health.at &&
          (check.up !== t.health.up || check.fails !== t.health.fails))))
        throw new Error("the public Treasury health check regressed");
      const retained = hub.heads.treasury;
      if (same && retained && (head.n < retained.n || head.ts < retained.ts))
        throw new Error("the public Treasury cursor regressed");
      const previous = packet.previous;
      const joined = same && previous && previous.block === next - 1 && previous.hash === t.reader.anchor?.hash &&
        (head.n !== previous.block || (head.ts === retained?.ts && packet.hash === previous.hash));
      if (previous && !joined) throw new Error("the public Treasury predecessor changed");
      if (packet.from !== (joined ? Math.max(next, packet.floor) : packet.floor))
        throw new Error("the public Treasury receipt range has a gap");
      const replace = !joined || packet.floor > next;
      if (replace && Number.isSafeInteger(hub.cover.treasury)) {
        // The source changed or its ring no longer bridges this reader's cursor. Preserve the token and market
        // state; a fresh private epoch makes existing clients discard the superseded Treasury history as well.
        hub.retireTreasury();
        this.saveDue = true;
        for (const ws of this.ctx.getWebSockets()) this.retireReader(ws, 1012, "Treasury coverage replaced");
      }
      this.hub.begin("treasury", packet.from);
      this.hub.events(packet.rows);
      this.hub.set("heads", { ...this.hub.heads, treasury: head });
      t.reader.next = head.n + 1;
      t.reader.start = this.hub.cover.treasury;
      t.reader.anchor = { block: head.n, hash: packet.hash };
      t.reader.head = t.reader.processed = { n: head.n, ts: head.ts };
      t.reader.safe = head.n;
      const admission = this.rehearsalUpstream();
      if (!same) admission.resetCheck();
      if (replace && retained && (!t.refill || !same)) admission.hold();
      t.sourceEpoch = packet.epoch;
      if (replace || t.mirrorFloor === null) t.mirrorFloor = packet.from;
      t.refill = false;
      t.mirrorFailureSince = null;
      if (t.health?.up !== check?.up || t.health?.fails !== check?.fails) this.saveDue = true;
      t.health = check || null;
      const wall = Date.now(), due = packet.nextCheck;
      t.publicCheckDue = Number.isSafeInteger(due) && due >= wall - this.period() && due <= wall + 60000 ? due : null;
      admission.observe(wall, head, packet.healthy, check);
      t.reader.trouble = packet.healthy ? null : "the public Treasury is serving dated coverage";
      this.readOk(t, "treasury");
    } catch (e) {
      if (!stillCurrent()) return;
      t.ok = false; t.fails = (t.fails || 0) + 1; t.err = short(e);
      t.mirrorFailureSince ||= Date.now();
      this.rehearsalUpstream().observe(Date.now());
      console.log(`treasury: ${t.err}`);
    }
  }

  async pollChain({ feed = true } = {}) {
    const t = this.token;
    if (!this.tokenAdmission()) { this.refreshLg(); return; }
    if (!this.pollTime(t.reader, "chain")) { this.refreshLg(); return; }
    try {
      const recovering = !!t.rawClaims?.length;
      if (await this.recoverRawClaims(t)) {
        this.readOk(t, "chain");
        if (feed && this.ledger) await this.feedLedger();
        this.refreshLg();
        return;
      }
      if (recovering && !this.pollTime(t.reader, "chain")) return;
      const from0 = t.reader.next;
      // A historical raw poll can reuse an older head, but the ledger at that frontier needs time left for
      // another vote before the clock expires. Keep the ordinary reuse interval throughout cold catch-up.
      const cursor = this.ledger?.cursor;
      const headAfter = Number.isInteger(cursor) && cursor >= Math.max((from0 ?? Infinity) - 1, t.reader.safe ?? Infinity) && this.lgSwitch !== "off" ?
        Date.now() / 1000 - this.cfg.LEDGER_LAG_S / 2 : null;
      // Leave upstream room to confirm financial history already queued. A head-only turn keeps the independent
      // ceiling current and writes no event cursor; at most two such turns may precede another actual raw read.
      const unused = Number.isInteger(cursor) && this.lgQueue.filter(g => g.to > cursor).length;
      const last = this.lgStep;
      const waitingForSources = last?.ranges === 0 && last.share > 0 && last.read_ms + last.stamp_ms >= last.share * 0.75;
      const headOnly = t.ok === true && this.lgSwitch !== "off" && this.lgc.status !== "stopped" &&
        waitingForSources && (from0 - 1 - cursor) * t.slot > 4 * this.cfg.LEDGER_LAG_S && unused >= 2 * this.cfg.LEDGER_READS && (t.headOnlyTurns || 0) < 2;
      t.headOnlyTurns = headOnly ? (t.headOnlyTurns || 0) + 1 : 0;
      // each range handed over whole before the reader's place moves past it (relay/chain.js LogReader.poll)
      // A nonempty claim list needs no eager empty-list check. On the shared public relay this avoids competing
      // with Treasury and the financial vote for the same endpoints on every active distributor range.
      const deferEmptyConfirmation = this.keys === ROLES.live && this.treasury?.rpc === t.rpc;
      const { head, logs, to } = await t.reader.poll({ headAfter, observations: this.headPoll(t.rpc), headOnly, deferEmptyConfirmation, hand: (g) => {
        const token = t.key.split(":")[1];
        if (t.sharedHistory && (this.token !== t || !this.hasProtectedToken() ||
            !rawClaimsFit(g.logs, token, t.reader.processed?.ts)))
          throw new Error("the private transfer and distributor history could not be joined");
        this.hub.begin("chain", t.reader.start);
        const claim = t.reader.filters.find(f => f.kind === "claim");
        this.hub.events(tokenEvents(g.logs, { token, decimals: t.decimals, burn: this.burnsTo(t), claim, range: g }));
      } });
      this.hub.begin("chain", t.reader.start);
      this.hub.set("heads", { ...this.hub.heads, chain: { chain: t.key.split(":")[0], n: head.n, ts: head.ts } });
      if (!headOnly || t.reader.trouble) this.readOk(t, "chain");
      // a new range for the ledger's queue; with none (the reader at the head), the ledger still catches up on its own
      if (this.ledger && to >= (from0 ?? t.reader.start)) await this.toLedger(from0 ?? t.reader.start, to, head, logs, { feed: false });
    } catch (e) {
      t.ok = false; t.fails = (t.fails || 0) + 1; t.err = short(e);
      console.log(`chain: ${short(e)}`);
    }
    if (feed && this.ledger) await this.feedLedger();
    this.refreshLg();
  }

  /** Where the token's events mark a burn: the ledger's own list in force (B05: the same rule as its totals; an address
   *  the facts named stays until a rebuild, as in the ledger), else the facts' as they stand now. */
  burnsTo(t) { return this.ledger && this.ledger.burnTo ? [...this.ledger.burnTo] : this.factsBurn || t.burn; }

  headPoll(rpc) {
    if (!this.tickHeads) return null;
    if (!this.tickHeads.has(rpc)) this.tickHeads.set(rpc, new Map());
    return this.tickHeads.get(rpc);
  }

  /** A reader's bounds for this poll from what is left of the tick: READ_MS and HEAD_MS at most; false (and due again
   *  next tick) when less than 300 ms is left. */
  treasuryReadMs() {
    return this.treasuryRpc && this.treasury?.rpc === this.treasuryRpc && this.keys === ROLES.live && !this.token && !this.links.size
      ? Math.max(this.cfg.READ_MS, 6000) : this.cfg.READ_MS;
  }

  pollTime(reader, name, readMs = this.cfg.READ_MS) {
    const ms = this.left(), B = Math.max(1, this.period() - this.spare(this.period()));
    if (ms < Math.min(300, B / 4)) { this.next[name] = 0; return false; }
    reader.readMs = Math.min(readMs, ms);
    reader.headMs = Math.min(this.cfg.HEAD_MS, reader.readMs);
    // the block times' grace past the poll's end: 500 ms, or what the tick's spare allows at a short cadence (round 4)
    reader.stampMs = Math.min(500, this.spare(this.period()));
    return true;
  }

  // ---------- the ledger ----------
  /** The token's ledger in the object's SQLite (relay/ledger.js), for the token the chain reader follows. None where the
   *  storage has no SQL (a test's stand-in). */
  openLedger(facts, key, decimals) {
    if (!this.ctx.storage.sql) return null;
    try {
      const l = new Ledger(this.ctx.storage, this.ledgerCfg(facts, key, decimals));
      l.start = startOf(facts);
      this.ledgerErr = null;
      this.lgGarbage = true;
      // figures saved by a version before the log (round 5): nothing to derive them again from, so read again from the
      // chain once (the rebuild's path), the owner told
      if (l.s.cursor !== null && l.log.cursor === null && !this.lgc.rebuild) this.lgc.rebuild = "log";
      this.toHubLedger(l, true);
      return l;
    } catch (e) {
      this.ledgerErr = short(e);
      console.log(`ledger not opened: ${this.ledgerErr}`);
      return null;
    }
  }

  /** The ledger's configuration from the facts: its identity is the chain and the token (round 5: the log is the
   *  token's; a distributor given or changed is a fact the log is replayed with, not another ledger; the chain reader,
   *  whose claim events are the distributor's, still starts again). */
  ledgerCfg(facts, key, decimals) {
    const [chain, token] = key.split(":");
    return { key: `${chain}:${token}`, decimals, distributor: facts.distributor, supply: facts.supply, published: publishedOn(EXCHANGES, chain),
      names: facts.names, ...this.ledgerLists(facts, chain) };
  }

  /** A replay (round 5): the facts that classify a transfer changed (an operator's edit, or a deploy with a new bundle of
   *  published addresses), so the other generation is derived from the log with them; the live figures stay as they
   *  were, frozen, `lg.status` "replaying", until the swap. Which generation is in force and which is being built is the
   *  ledger's own record (genRecord(), round 6). Round 7: a replay always runs, whatever the day's row budget (its rows
   *  count in the day's total, which the 80% notice and the stop see; the stop holds only live applying), and while it
   *  has not swapped the live generation, stale, only logs. */
  startReplay(facts) {
    const cfg = this.ledgerCfg(facts, this.token.key, this.token.decimals), want = factsDigest(cfg);
    if (this.ledger.s.genesis) cfg.genesis_waves = this.ledger.genesis.definitions;
    if (this.replay && this.replay.facts === want) {
      if (this.replay.L.genesis.configure(cfg.genesis_waves, null)) this.replay.L.saveState();
      return;
    }
    this.replay = new Replay(this.ctx.storage, cfg);
    console.log(`ledger: the facts that classify a transfer changed; deriving the figures again from the log${this.replay.resumed ? " (resumed)" : ""}`);
  }

  /** What is left of the ledger's share, spent deriving from the log (round 5): the replay's generation until it reaches
   *  the log's cursor, then swapped (with the record, in one transaction) and opened as the live ledger; or, with no
   *  replay, the live generation brought up to the log after a replay was given up; or one table of a generation the
   *  record does not name dropped (round 6: at most two generations exist, the live one and one other). Reads no chain. */
  deriveFromLog(l, deadline) {
    const rp = this.replay;
    if (rp) {
      if (!rp.step(deadline)) return;
      rp.swap(l);
      this.replay = null;
      this.ledger = this.openLedger(this.lgFacts || {}, this.token.key, this.token.decimals);
      console.log("ledger: the figures derived again from the log are live");
      return;
    }
    if (l.s.cursor !== l.cursor) { if (l.catchUp(deadline)) this.toHubLedger(l, true); return; }
    if (Date.now() < deadline && this.lgGarbage) this.lgGarbage = dropGarbage(this.ctx.storage) > 0;
  }

  /** The replay's step and the live figures' catch-up when the chain cannot be read (round 6: neither reads the chain,
   *  so a failing poll no longer holds them), within the ledger's share. */
  fromLog(now) {
    const l = this.ledger, c = this.lgc;
    if (!l || this.lgSwitch === "off") return;
    // (stopped: a replay still runs, round 7; the live figures' catch-up is live applying, which the stop holds)
    if (c.status === "stopped" && !this.replay) return;
    try { this.deriveFromLog(l, Date.now() + this.waitFor(this.cfg.LEDGER_MS)); } catch (e) { this.ledgerErr = short(e); console.log(`ledger: ${this.ledgerErr}`); return; }
    if (this.ledger !== l) this.toHubLedger(this.ledger, true);
    // the state from what is so now (round 7: a replay given up while the chain was down read "replaying" with nothing
    // running); only a state that was "live" or "replaying" is replaced (round 8: one failed poll while behind the reader
    // read "live" until the next good poll; "off", "stopped" and "behind" stay what they are)
    if (c.status === "live" || c.status === "replaying") { const st = this.settledState(); this.lgState(st, now, st === "live" ? null : st === "replaying" ? this.replayNote(this.ledger) : c.reason || "catching up"); }
  }

  /** From what is so (round 8): "replaying" while the figures are not the facts in force or not at the log's cursor (a
   *  replay running, the facts changed, a catch-up to do); "behind" while the log is short of the chain reader's last
   *  good block (the reader's lag rule, LEDGER_LAG_S, as feedLedger() judges it); else "live". */
  settledState(l = this.ledger) {
    if (!l || this.replay || l.stale || l.s.cursor !== l.cursor) return "replaying";
    // (the reader's last good block is the highest it could read at its last poll, `safe`, not only the place it has
    // reached: a reader still walking up to the head, its first read from `from_block` or after a reset, is behind too;
    // round 12)
    const t = this.token, target = !t || t.reader.next === null || t.reader.next === undefined ? null : Math.max(t.reader.next - 1, Number.isFinite(t.reader.safe) ? t.reader.safe : -Infinity);
    if (target === null) return "live";
    const lag = l.cursor === null ? Infinity : target - l.cursor;
    return lag <= 0 || (t.slot > 0 && lag * t.slot <= this.cfg.LEDGER_LAG_S) ? "live" : "behind";
  }

  /** The hub's `lg.status` and `lg.note` brought to what is so without recomputing the figures (every tick: a tick whose
   *  poll was cut or failed, or whose operator keys changed, leaves no stale word; round 8). */
  refreshLg() {
    const l = this.ledger, lg = this.hub.lg;
    if (!lg) return;
    // (no ledger open: a wake where SQLite refuses it, or where no token is followed yet, the facts without decimals and
    // the chain unreadable, or the token dropped from the facts: the figures readers hold are "unopened" with the reason,
    // or "off"; rounds 9 and 10: they kept the last "live". Without SQL there is never a ledger, nor an `lg` to correct)
    if (!l && !this.ctx.storage.sql) return;
    const st = this.lgStatus(l);
    if (lg.status !== st.status || lg.note !== st.note) this.hub.set("lg", { ...lg, status: st.status, note: st.note });
  }

  replayNote(l) {
    return this.replay ? `deriving the figures again from the log with the launch facts now in force (${this.replay.L.s.cursor ?? "nothing"} of ${l.cursor})`
      : l.stale ? "the launch facts changed: the figures wait for them to be derived from the log" : "bringing the figures up to the log";
  }

  /** The operator's rebuild (OPS key `ledger` set to a new value starting "rebuild"), or once for figures saved before
   *  the log: every ledger table, the log included, emptied and the ledger opened again, reading from its first block
   *  (the token's, else the facts') on the chain; resumable, since its cursor commits with each range, and the chain
   *  reader's queued ranges are applied once it reaches them. Its figures read as of the block it has reached (`lg.ts`,
   *  `lg.status` "behind") until it catches up. One line to the owner. A change of the facts needs no rebuild (round 5:
   *  the log is replayed); it is for what the log cannot serve: a `token_block` or `from_block` before its first block,
   *  and a block replaced after it was applied (the log keeps the hash of its last block only, so how deep the chain
   *  changed is unknown and the log is read again whole). */
  async rebuildLedger(facts, now) {
    // (the intent stays until the rebuild has started: no token followed yet, or storage refusing the erase, leaves it
    // for a later tick: B15)
    if (!this.token || !this.ctx.storage.sql) return;
    // the day's rows carried over once the erase has gone through, not on each try (round 3, defect 6: four refused
    // erases counted the day five times and stopped the ledger on a budget it had not spent)
    const carry = this.carryOf(now);
    try { Ledger.erase(this.ctx.storage); } catch (e) { console.log(`ledger not erased for the rebuild: ${short(e)}`); return; }
    this.ledger = null;
    this.publishLaunch(facts);   // retire the old raw history immediately, before storage or other requests can interleave
    // (a replay running is spent with the tables it derived: the erase empties the record too)
    this.replay = null;
    this.lgc.rows_carry = carry;
    const why = this.lgc.rebuild === "log" ? "because its figures were saved before it kept a log of its transfers" : "on the operator's word";
    this.lgc = { ...this.lgc, status: "behind", since: now, reason: `rebuilding ${why}`, retry_at: 0, told: false, behind_since: now, stopped_at: null, rebuild: null, overpaid_told: false };
    // (an overpay still there after the rebuild is told again at once, round 15)
    delete this.alerts.sent["ledger:overpaid"];
    // started: the tables are empty, so the intent is spent; saved at once (an eviction before this save erases again,
    // which is harmless: nothing was read since)
    try { await this.save(now); } catch (e) { console.log(`state not saved: ${short(e)}`); }
    this.ledger = this.openLedger(facts, this.token.key, this.token.decimals);
    this.lgStamp = null; this.lgProof = null; this.lgSpan = null;
    const from = this.ledger && Number.isInteger(this.ledger.start) ? this.ledger.start : "the chain reader's next range";
    console.log(`ledger: rebuilding from block ${from}`);
    await this.alert("ledger:rebuild", `The token's ledger is being rebuilt from block ${from} ${why}; its figures read as of the block it has reached, and the page says so, until it catches up.`, now);
  }

  /** The lists the ledger runs under, from the launch facts (each null while absent) and the bundled published addresses:
   *  Uniswap v4's pool contract joins `pools` on its chain once the operator gives `pools`. */
  ledgerLists(facts, chain) {
    const L = facts.lists || {};
    return { exclude: L.exclude, exchange: L.exchange, vesting: L.vesting, burn: L.burn,
      pools: L.pools ? [...(own(POOL_MANAGER, chain) ? [POOL_MANAGER[chain]] : []), ...L.pools] : null, holders: Number.isInteger(facts.token_block),
      // the origins as the facts give them now: the ledger compares them with what it covered (B01)
      flows_from: Number.isInteger(facts.from_block) ? facts.from_block : null, token_block: Number.isInteger(facts.token_block) ? facts.token_block : null,
      genesis_waves: facts.genesis_waves };
  }

  /** The launch facts, read every tick: a change in what classifies a transfer starts a replay of the log (round 5),
   *  `names`, the supply and `token_block` are read at once (a failure stops the ledger, nothing else). */
  async ledgerFacts(facts, now) {
    // (also while stopped, round 7: a replay always runs, so a change of the facts is taken whatever stops live applying)
    if (!this.ledger || !this.token || this.lgSwitch === "off") { this.refreshLg(); return; }
    this.lgFacts = facts;
    // told once for each change (kept in the saved state: the ledger is opened again by an eviction or the swap)
    const pc = this.ledger.pubChanged, pk = pc ? `${pc.was}>${pc.now}` : null;
    if (pc && this.lgc.pub_told !== pk) {
      const msg = `The exchanges' published addresses changed with this deploy (${pc.was} on the token's chain before, ${pc.now} now). The ledger derives its figures again from its log with the new list; until it has caught up they stay as they were and the page says "replaying".`;
      console.log(`ledger: ${msg}`);
      if (await this.alert("ledger:published", msg, now)) this.lgc.pub_told = pk;
    }
    try {
      const r = this.ledger.setLists({ ...this.ledgerLists(facts, this.token.key.split(":")[0]), distributor: facts.distributor, supply: facts.supply, names: facts.names });
      // the facts that classify a transfer changed (a list, the distributor, from_block, the published addresses): the
      // log replayed with them (round 5); else, if a replay was running for facts since taken back, it stops
      if (r.replay) this.startReplay(facts);
      else {
        // a build the record names for facts no longer wanted (given up now, or before an eviction): garbage from here
        if (this.replay || genRecord(this.ctx.storage.sql).build) { this.lgGarbage = abandonBuild(this.ctx.storage) || this.lgGarbage; this.replay = null; this.toHubLedger(this.ledger, true); }
      }
      // a supply given or changed: every share of it, the lists' included, at once (round 3: the lists kept the old
      // supply's shares until their next ranking, up to LIST_MS)
      if (this.ledger.cfg.supply !== facts.supply) { this.ledger.cfg.supply = facts.supply; this.toHubLedger(this.ledger, true); }
      // `names` or `token_block` given or changed: read at once by the ledger, and sent at once (round 5, second review:
      // names given late reached the lists only after an eviction)
      const read = JSON.stringify([facts.names || null, facts.token_block ?? null]);
      if (this.lgRead !== undefined && this.lgRead !== read && this.ledger.s && this.ledger.s.cursor !== null) this.toHubLedger(this.ledger, true);
      this.lgRead = read;
      // before it has applied anything the facts say where it starts; after, they can only find it short (B01)
      if (this.ledger.cursor === null) this.ledger.start = startOf(facts);
    } catch (e) {
      await this.stopLedger(now, `taking the launch facts failed: ${short(e)}`);
    }
    await this.tellUncovered(now);
    this.refreshLg();
  }

  /** A launch fact the ledger's coverage does not reach (B01: a `token_block` or `from_block` given late, or earlier than
   *  the first block it read): the figures that rest on it are null (`Ledger.parts`) until a rebuild reads from it, and
   *  the operator is told once per fact and value which figures and why (`src.ledger.uncovered` lists them). */
  async tellUncovered(now) {
    const l = this.ledger;
    if (!l || typeof l.covered !== "function") return;
    // the facts as given now (round 5: a replay may still be deriving with them; what the log does not reach is known
    // at once)
    const f = this.lgFacts;
    const gaps = l.covered(f ? { flows_from: Number.isInteger(f.from_block) ? f.from_block : null, token_block: Number.isInteger(f.token_block) ? f.token_block : null } : undefined).gaps, key = gaps.map((g) => `${g.fact}=${g.value}`).join(",");
    this.lgUncovered = gaps.length ? gaps : null;
    if (!gaps.length || key === this.lgc.uncovered_told) { if (!gaps.length) this.lgc.uncovered_told = null; return; }
    const say = (g) => g.fact === "token_block"
      ? `the token's first block is given as ${g.value}, but the ledger read from block ${g.first}, so the balances before it are missing: ${g.figures} stay null`
      : `the claims are to count from block ${g.value}, but the ledger read from block ${g.first}: ${g.figures} stay null`;
    if (await this.alert(`ledger:uncovered:${key}`, `The token's ledger does not cover the launch facts: ${gaps.map(say).join("; ")}, until a rebuild reads from there (the OPS key \`${this.keys.ledger}\` set to "rebuild" and the time, AGENTS.md).`, now)) this.lgc.uncovered_told = key;
  }

  /** Queue the token reader's range as one source's claim. Raw transfers are never applied from this queue. */
  async toLedger(from, to, _head, logs, { feed = true } = {}) {
    const ranges = this.token.reader.ranges?.length ? this.token.reader.ranges : [{ from, to, toHash: null, at: this.token.reader.lastAt }];
    for (const g of ranges) {
      const raw = [], headerTimes = new Map();
      for (const x of logs) {
        const b = Number(x.log.blockNumber);
        if (x.kind !== "transfer" || b < g.from || b > g.to) continue;
        raw.push(x.log);
        if (Number.isInteger(x.headerTimeSource)) headerTimes.set(`${b}:${lc(x.log.blockHash)}`, { ts: x.ts, provider: x.headerTimeSource });
      }
      this.lgQueue.push({ from: g.from, to: g.to, raw, headerTimes, toHash: g.toHash, toTs: g.toTs,
        turn: this.ticks.n, i: Number.isInteger(g.at) ? g.at : this.token.rpc.at });
    }
    while (this.lgQueue.length > this.cfg.LEDGER_QUEUE) this.lgQueue.shift();
    if (feed) await this.feedLedger();
  }

  /** The ledger's step of the tick, kept apart from everything else (amendment 1): whatever it meets, the ticker, the
   *  venues, the treasury, the frames and the alarm carry on.
   *  - A range is applied only once two endpoints agree on its transfers, block hashes included (agreedRange; the chain
   *    reader's own answer counts as one). Ranges the queue lost (a restart) or no two endpoints agreed on, the ledger
   *    reads itself from its cursor, halving a range that will not agree.
   *  - Each poll the hash of the last block it applied is read again with the next range: a different hash (a block
   *    replaced deeper than the blocks held back) stops it.
   *  - At most LEDGER_CAP transfers a tick, the rest of a range waiting (cut at a block boundary).
   *  - A read or a lookup that fails leaves it behind, to try again next poll; applying that fails stops it at its last
   *    good block (the transaction rolled back), tried again every LEDGER_RETRY_MS or at once on a new value of the
   *    operator's OPS key `ledger` ("off" pauses it). Readers see `lg.status` and the figures' own time `lg.ts`; the
   *    owner is told once when it stops and once when it is back. */
  async feedLedger(now = Date.now(), { scanHead = false, urgent = false } = {}) {
    const l = this.ledger, c = this.lgc;
    if (!l) return;
    if (this.lgSwitch === "off") { this.lgState("off", now, "turned off by the operator"); this.toHubLedger(l); return; }
    if (c.status === "off") this.lgState("live", now);
    if (!this.tokenAdmission()) { this.fromLog(now); this.refreshLg(); return; }
    // stopped: live applying waits; a replay still runs (round 7); the stop's line tried again if it did not go (round 12)
    if (c.status === "stopped" && now < c.retry_at) { this.fromLog(now); await this.tellStop(now); this.toHubLedger(this.ledger || l); return; }
    const t = this.token, filter = tokenFilters({ token: t.key.split(":")[1] })[0], q = this.lgQueue;
    let target = this.ledgerTarget(t, scanHead);
    // Shorter timestamp groups reduce the peak request cost when the already delivered reading is aging.
    // Historical catch-up keeps the full permitted group and every time still needs its original proof.
    const widthLimit = urgent ? 32 : 100;
    const segmented = scanHead && this.useColdSegments(now, t, l);
    const parallelHistory = segmented;
    const deliverPrefix = urgent && this.ctx.getWebSockets().length > 0;
    let budget = this.cfg.LEDGER_CAP, reads = this.cfg.LEDGER_READS, err = null, stopped = false;
    // its share: LEDGER_MS at most, never past the tick's end (round 2, item 4)
    // its share: LEDGER_MS, or LEDGER_MS_BEHIND while the ledger is behind the reader (round 13: catching up took the
    // whole share every tick), never past the tick's end
    const cursor = l.cursor ?? (Number.isInteger(l.start) ? l.start - 1 : null);
    const behindNow = cursor !== null && target !== null && target - cursor > Math.max(1, (t.slot > 0 ? this.cfg.LEDGER_LAG_S / t.slot : 4));
    const normal = behindNow ? Math.max(this.cfg.LEDGER_MS, this.cfg.LEDGER_MS_BEHIND || 0) : this.cfg.LEDGER_MS;
    const age = l.s.ts > 0 ? now / 1000 - l.s.ts : Infinity;
    // The scheduled duty can use time its own turn already has. Keep the same tick reserve, other duties' turns,
    // range and row limits. A steady current ledger and direct callers keep their usual shorter allowance.
    const needsTime = scanHead && cursor !== null && target !== null && target > cursor && (behindNow || age >= this.cfg.LEDGER_LAG_S / 2);
    const allowance = needsTime ? Math.max(normal, Math.min(behindNow ? 3100 : 2700, this.period() * 0.62)) : normal;
    const share = this.waitFor(allowance), began = Date.now(), deadline = began + share;
    // what the share goes on (round 13: src.ledger.step for the next rehearsal): the agreement's reads, the blocks'
    // times, the lookups of new addresses (how many, in how many requests), applying, and the transfers applied
    const step = { ms: 0, share, ranges: 0, transfers: 0, read_ms: 0, read_req: 0, stamp_ms: 0, lookup_ms: 0, lookup_req: 0, addresses: 0, apply_ms: 0, behind: behindNow };
    const reqs = () => t.rpc.stats.requests, timed = async (k, rk, fn) => { const a = Date.now(), q = reqs(); try { return await fn(); } finally { step[k] += Date.now() - a; if (rk) step[rk] += reqs() - q; } };
    this.lgStep = step;
    // the day's budget of rows written (item 3): counted by the ledger in its own saved state with the UTC day (a restart
    // keeps it; a rebuild or reset carries it over), the budget from the OPS key `ledger_rows_day` else LEDGER_ROWS_DAY.
    // Spent: the ledger stops itself until 00:00 UTC, a higher budget in OPS, or a new value of the OPS key `ledger`
    // (which lifts the budget for the rest of the day); then it carries on, and the owner hears it is back
    const day = new Date(now).toISOString().slice(0, 10), cap = this.rowsBudget();
    const spent = this.rowsSpent(l, day);
    // one notice a day at 80% of the day's budget, so a budget too small for the day is raised before the figures stop
    if (cap > 0 && c.rows_lift !== day && spent >= 0.8 * cap && spent < cap && c.rows_warn !== day) {
      const big = (n) => (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
      if (await this.alert("ledger:budget80", `The token figures have used 80% of today's write budget (${big(spent)} of ${big(cap)}); they stop at 100% until 00:00 UTC unless the budget is raised.`, now)) c.rows_warn = day;
    }
    // (the budget neither refuses nor cuts a replay, round 7: its rows count in `spent`, and past the budget the ledger
    // stops once it has swapped; meanwhile the live generation only logs)
    if (cap > 0 && c.rows_lift !== day && spent >= cap && !this.replay) {
      c.rows_stop = day;
      if (c.status === "stopped") await this.tellStop(now);
      else {
        await this.stopLedger(now, `its budget of ${cap.toLocaleString("en-US")} rows written today is spent (${spent.toLocaleString("en-US")})`,
          `It carries on at 00:00 UTC, when the OPS key \`${this.keys.rows}\` is set above ${spent.toLocaleString("en-US")}, or at once for the rest of the day on a new value of the OPS key \`${this.keys.ledger}\`.`);
      }
      c.retry_at = Date.parse(`${day}T00:00:00Z`) + 86400e3;
      this.toHubLedger(l);
      return;
    }
    c.rows_stop = null;
    const spanMax = t.reader.maxSpan * this.cfg.LEDGER_SPAN;
    this.lgSpan = this.lgSpan || Math.min(t.reader.maxSpan, 1000);
    let work = null, pendingWork = null;
    try {
      while (budget > 0 && this.ledger === l && Date.now() - began < share) {
        work = this.stampContext(l, t);
        let evidenceAdvanced = false;
        // the block it needs next: after its cursor, or its first block (the token's, else the facts') before it has applied anything
        const next = l.cursor !== null ? l.cursor + 1 : Number.isInteger(l.start) ? l.start : null;
        while (q.length && next !== null && q[0].to < next) q.shift();
        // One agreed range can be between timestamp batches. Keep that completed work, but never carry it into a
        // new ledger, source, cursor, anchor or set of facts. It is deliberately not saved across an eviction.
        let pending = this.lgStamp;
        if (pending && !this.sameStamp(pending, l, t)) { this.discardStamp(pending); pending = null; }
        const fallback = this.lgWideFallback?.ledger === l && this.lgWideFallback.token === t &&
          this.lgWideFallback.rpc === t.rpc && next !== null && next <= this.lgWideFallback.through;
        // On fallback a committed prefix can end inside an original range. Keep that evidence until a fresh
        // read proves its suffix, since its whole original list does not certify a smaller interval.
        const overlap = fallback && q.length && q[0].from < next;
        if (!pending?.detached && !overlap) {
          while (q.length && next !== null && q[0].from < next && q[0] !== pending?.queued) q.shift();
        }
        let r = pending ? pending.queued : q.length && (next === null || q[0].from === next) ? q[0] : null;
        let ownRange = !!(pending && !pending.queued);
        // Several small reader ranges cost several independent confirmations. Far behind, obtain two fresh
        // full votes over one adjacent older prefix, while leaving the original queue in place.
        const prior = !pending && this.lgProof && this.sameStamp(this.lgProof, l, t) ? this.lgProof : null;
        const reserve = Math.ceil(t.slot > 0 ? this.cfg.LEDGER_LAG_S / t.slot : 4);
        const wideTo = prior?.wide && prior.to <= target ? prior.to :
          !prior && !pending && r && !r.agreed && !fallback && next !== null && target !== null ?
            queuedPrefixEnd(q, next, Math.min(target - reserve, next + (segmented ? t.segments.width : this.lgSpan) - 1)) : null;
        if (wideTo !== null) r = null;
        if (!pending && r && r.agreed) {
          pending = this.keepStamp(work, r.from, r.to, { logs: [], toHash: r.toHash }, r);
          pending.ready = true; // Retained, already-stamped work still needs current agreement.
        }
        pendingWork = pending;
        if (!pending && r && !r.agreed) {
          const context = this.stampContext(l, t);
          const progress = this.agreementProgress(context, r.from, r.to, r);
          let g;
          try { g = await timed("read_ms", "read_req", () => agreedRange(t.rpc, filter, r.from, r.to,
            { prev: this.hashPrev(l), have: { i: r.i, logs: r.raw, toHash: r.toHash, toTs: r.toTs, older: r.turn !== undefined && r.turn !== this.ticks.n }, deadline, progress })); } catch (e) {
            if (!this.sameStamp(progress, l, t)) return;
            if (!(e instanceof RangeRefused)) throw e;
            this.lgProof = null; q.shift(); r = null; continue;
          }
          if (!this.sameStamp(progress, l, t)) return;
          if (!g) {
            err = `no two endpoints agree on blocks ${r.from} to ${r.to}; read again`;
            if (!progress.split) break;
            this.lgProof = null; q.shift(); r = null;
          }
          else {
            // A queued reader vote did not read the preceding block. A lone contradictory predecessor header is
            // not a reorg: confirm both boundary hashes independently before allowing it to stop the ledger.
            this.lgProof = null;
            if (!g.retained && !g.prevAgreed && l.log.hash && g.prevHash && g.prevHash !== l.log.hash.hash) {
              const current = await timed("read_ms", "read_req", () => checkLedgerRange(t.rpc,
                { to: r.to, prev: l.log.hash, probe: {} }, { deadline }));
              if (!this.sameStamp(context, l, t)) return;
              if (current.hash !== g.toHash) throw new Error("the queued ledger range no longer has current agreement");
              g.prevHash = current.prevHash;
            }
            if (!g.retained) this.checkHash(l, g.prevHash);
            pending = this.keepStamp(context, r.from, r.to, g, r);
            if (!g.retained) pending.step = step;
          }
        }
        if (!pending && !r) {
          if (next === null || target === null || next > target || reads-- <= 0) break;
          ownRange = true;
          const shared = !!this.sharedColdRange();
          if (shared) t.sharedHistory = true;
          const widthLimit = segmented ? Math.min(this.lgSpan, t.reader.maxSpan, t.segments.width) : this.lgSpan;
          // A moving head does not let an incomplete exact vote change its terminal block between turns.
          const retainedEnd = segmented && prior && !prior.queued && prior.to <= target ? prior.to : null;
          const from = next, to = wideTo ?? retainedEnd ?? Math.min(target, from + widthLimit - 1,
            q.length ? (overlap ? q[0].to : q[0].from - 1) : Infinity);
          const context = this.stampContext(l, t);
          const progress = this.agreementProgress(context, from, to);
          if (wideTo !== null) {
            progress.wide = true;
            progress.wideAttempts = (progress.wideAttempts || 0) + 1;
          }
          const direct = this.treasuryBound()?.n >= to;
          const claim = shared ? t.reader.filters[1] : null;
          const filters = shared ? JSON.stringify(t.reader.filters) : null;
          let g;
          try { g = await timed("read_ms", "read_req", () => agreedRange(t.rpc, filter, from, to, { prev: this.hashPrev(l), deadline, progress, claim, direct })); } catch (e) {
            if (!this.sameStamp(progress, l, t)) return;
            if (progress.wide) { this.fallbackWide(progress); throw e; }
            if (e instanceof RangeRefused && to > from) { this.lgProof = null; this.lgSpan = Math.max(1, Math.floor((to - from + 1) / 2)); continue; }
            throw e;
          }
          if (!this.sameStamp(progress, l, t)) return;
          if (!g) {
            if (progress.wide) {
              if (progress.split || progress.overloaded >= 2 || !progress.votes.length || progress.wideAttempts >= 2) this.fallbackWide(progress);
              err = `no two endpoints agree on blocks ${from} to ${to}; read again`;
              break;
            }
            const width = to - from + 1, previous = t.lgVotedWidth || Math.min(1000, t.reader.maxSpan);
            if (segmented && progress.quotaMisses >= 2 && width > previous) {
              // Do not keep repeating a newly expanded range that floods two hosts, or narrow a width that
              // has already worked merely because the shared service is momentarily busy.
              this.lgProof = null;
              this.lgSpan = Math.max(previous, Math.floor(width / 2));
              break;
            }
            if (to > from && (progress.split || progress.overloaded >= 2)) {
              this.lgProof = null; this.lgSpan = Math.max(1, Math.floor(width / 2)); continue;
            }
            err = `no two endpoints agree on blocks ${from} to ${to}; read again`;
            break;
          }
          this.lgProof = null;
          if (!g.retained) this.checkHash(l, g.prevHash);
          if (wideTo === null) t.lgVotedWidth = to - from + 1;
          pending = this.keepStamp(context, from, to, g);
          pending.segment = segmented && to - from + 1 <= t.segments.width;
          pending.shared = shared;
          pending.filters = filters;
          pending.claims = claim ? g.claims : [];
          pending.claimTimes = g.claimTimes;
          pending.wide = wideTo !== null;
          pending.detached = pending.wide || overlap;
          if (!g.retained) pending.step = step;
        }
        let earlyPrefix = false;
        if (pending) {
          pendingWork = pending;
          r = pending.range || pending.queued;
          const skipPrefix = pending.skipPrefix;
          pending.skipPrefix = false;
          if (segmented && !pending.segment && !skipPrefix && !pending.ready && scanHead && pending.stampWaits >= 2 && pending.prefixStep !== step) {
            const prefix = datedLedgerPrefix(pending, 1);
            if (prefix && pending.sources.length >= 2) {
              r = prefix;
              earlyPrefix = true;
              pending.prefixStep = step;
            }
          }
          if (!pending.ready && !earlyPrefix) {
            const stamped = pending.times.size;
            let ts;
            try {
              ts = await timed("stamp_ms", "read_req", () => stampLedgerLogs(t.rpc, pending.batch, { ...pending, financial: true, deadline, widthLimit, parallelHistory }));
            } catch (e) {
              if (!e?.stampInvalid && !e?.reorg) {
                pending.stampWaits = (pending.stampWaits || 0) + 1;
                // Let a recovering supplemental source reach its first narrower attempt even when its two
                // intervening cooldown feeds cannot reach the original header sources.
                const maxWait = pending.reader.corroborationRetry && !pending.reader.corroborationFailed ? 4 : 2;
                this.stalledWide(pending, maxWait, pending.times.size > stamped);
                // If the historical header source has yielded early, spend only that unused share on
                // classifications from the same two-voted list. This is a memo, never financial coverage.
                if (parallelHistory && pending.stampWaits >= 2 && deadline - Date.now() >= 450 &&
                    this.lgStamp === pending && this.sameStamp(pending, l, t)) {
                  const memo = this.ledgerKinds(l), max = Math.min(this.cfg.LEDGER_KINDS, 2 * this.cfg.LEDGER_KINDS_BATCH);
                  const ahead = ledgerTransfers(pending.batch.slice(0, max));
                  const addresses = l.needKinds(ahead).filter(a => !memo.kind.has(a));
                  try {
                    await timed("lookup_ms", "lookup_req", () => kindsOf(t.rpc, t.key.split(":")[1], addresses, this.cfg.LEDGER_KINDS_BATCH,
                      { deadline, memo, par: this.cfg.LEDGER_LOOKUP_PAR, adaptCode: !pending.wide }));
                  } catch { /* successfully answered address types stay in this ledger's memo */ }
                }
              }
              throw e;
            }
            if (!this.sameStamp(pending, l, t)) { this.discardStamp(pending); return; }
            const transfers = ledgerTransfers(pending.batch);
            if (pending.segment) this.learnSegmentWidth(t, pending);
            if (pending.shared && pending.claims) pending.raw = stagedRawRows(pending, { from: pending.from, to: pending.to, ts }, t.key.split(":")[1]);
            r = pending.queued || { from: pending.from, to: pending.to };
            Object.assign(r, { ts, transfers, agreed: true, toHash: pending.toHash, raw: null });
            if (pending.detached) pending.range = r;
            else {
              if (!pending.queued) q.unshift(r);
              pending.queued = r;
            }
            pending.ready = true; pending.endTime = ts; pending.batch = null; pending.wideStalls = 0; pending.times.clear();
            pending.native = null;
            evidenceAdvanced = true;
          }
        }
        if (ownRange && !earlyPrefix && r.transfers.length < 1000) this.lgSpan = Math.min(spanMax, this.lgSpan * 2);
        // what was looked up in an earlier feed and not applied yet (finding B): kept, so a lookup cut short by the
        // ledger's share of the tick is not asked again
        const memo = this.ledgerKinds(l);
        // (no more transfers than fit in what is left of its share at about 0.3 ms each: applying a part is one synchronous
        // step that cannot be cut short; 3,000 took 0.73 s on workerd; round 2, item 4)
        const fit = Math.max(1, Math.floor((deadline - Date.now()) / 0.3));
        let part = cut(r, Math.min(budget, fit)), need = l.needKinds(part.transfers);
        // a range that brings more new addresses than a tick should look up: cut it at a block boundary, the rest waits
        while (need.filter((a) => !memo.kind.has(a)).length > this.cfg.LEDGER_KINDS && part.transfers.length > 1) {
          const smaller = cut(part, Math.floor(part.transfers.length / 2));
          if (smaller === part) break;
          // the first answer narrowed to the smaller part's destinations (no second read of the same rows)
          part = smaller; need = kindsIn(part, need);
        }
        if (pendingWork && !pendingWork.segment && pendingWork.step !== step) {
          const ready = knownPart(part, new Set(need.filter((a) => !memo.kind.has(a))));
          // Spend this feed on the completed prefix before another suffix lookup can consume the recheck's time.
          if (ready && ready !== part) { part = ready; need = kindsIn(part, need); }
        }
        let lookupIncomplete = false;
        if (need.some((a) => !memo.kind.has(a))) {
          const knownBefore = memo.kind.size + memo.code.size;
          try {
            step.addresses += need.length;
            const recent = t.reader.ranges?.at(-1), age = Date.now() / 1000 - recent?.toTs;
            const blockHash = age >= 0 && age <= this.cfg.LEDGER_LAG_S ? recent.toHash : null;
            // Speculative wider work already has the original queue as its bounded fallback.
            const classify = () => kindsOf(t.rpc, t.key.split(":")[1], need, this.cfg.LEDGER_KINDS_BATCH,
              { deadline, memo, par: this.cfg.LEDGER_LOOKUP_PAR, blockHash, adaptCode: !pendingWork?.wide });
            await timed("lookup_ms", "lookup_req", async () => {
              try { await classify(); }
              catch (e) {
                // A proven public burst block may take several small code batches. If the first pass found
                // additional evidence but no complete block, spend the remaining financial turn on one more pass.
                if (this.keys !== ROLES.live || this.treasury?.rpc !== t.rpc || pendingWork?.wide ||
                    !this.sameStamp(work, l, t) || deadline - Date.now() < 300 || memo.kind.size + memo.code.size <= knownBefore ||
                    knownPart(part, new Set(need.filter(a => !memo.kind.has(a))))) throw e;
                await classify();
              }
            });
          } catch (e) {
            // Keep complete blocks and the lookups made. A prefix can be applied only if its recheck still fits.
            const unknown = new Set(need.filter((a) => !memo.kind.has(a)));
            const known = pendingWork?.segment ? null : knownPart(part, unknown);
            if (this.ledger !== l) return;
            if (!known) {
              this.stalledWide(pendingWork, 2, evidenceAdvanced || memo.kind.size + memo.code.size > knownBefore);
              throw e;
            }
            lookupIncomplete = true;
            err = short(e);
            part = known;
            need = kindsIn(part, need);
          }
          evidenceAdvanced ||= memo.kind.size + memo.code.size > knownBefore;
          if (evidenceAdvanced && pendingWork?.wide) pendingWork.wideStalls = 0;
        }
        if (!this.sameStamp(work, l, t)) { this.discardStamp(pendingWork); return; }
        if (Date.now() >= deadline) { this.stalledWide(pendingWork, 2, evidenceAdvanced); break; }
        // Timestamp and classification work may span ticks. It is provisional until a CURRENT two-source vote
        // confirms both boundaries. Checking only after that work is complete avoids starving every tick on two
        // serial network round trips. The same guard covers an already-stamped suffix left by the transfer cap.
        if (pendingWork && (earlyPrefix || pendingWork.step !== step)) {
          const checking = earlyPrefix ? { to: part.to, prev: pendingWork.prev, probe: pendingWork.prefixProbe ||= {},
            toHash: part.toHash, endTime: part.ts } : pendingWork;
          let current;
          try { current = await timed("read_ms", "read_req", () => checkLedgerRange(t.rpc, checking, { deadline })); }
          catch (e) {
            if (earlyPrefix) pendingWork.skipPrefix = true;
            this.stalledWide(pendingWork, 2, evidenceAdvanced);
            throw e;
          }
          if (!this.sameStamp(pendingWork, l, t)) { this.discardStamp(pendingWork); return; }
          this.checkHash(l, current.prevHash);
          if (current.hash !== checking.toHash || (earlyPrefix ? current.ts !== checking.endTime :
              current.ts !== null && checking.endTime !== null && current.ts !== checking.endTime)) {
            const e = new Error(current.hash !== checking.toHash ? "the pending ledger range changed before it was applied" :
              "the timestamp changed for the same block hash"); e.stampInvalid = true; throw e;
          }
          if (!earlyPrefix) { pendingWork.sources = current.endpoints; pendingWork.step = step; }
        }
        if (Date.now() >= deadline) { this.stalledWide(pendingWork, 2, evidenceAdvanced); break; }
        const fitting = cut(part, Math.max(1, Math.floor((deadline - Date.now()) / 0.3)));
        if (fitting !== part) {
          if (earlyPrefix) break;
          part = fitting; need = kindsIn(part, need);
        }
        const kinds = need.length ? Object.fromEntries(need.map((a) => [a, memo.kind.get(a)])) : null;
        const afterTs = l.log.ts;
        try {
          // the hash of the part's last block goes in with its cursor, in the same transaction (B03): a restart verifies
          // the next range against it, and a part cut short of its range carries its own last transfer's block hash
          // (logged only while a replay derives the other generation: the live figures stay frozen, round 5)
          const a0 = Date.now();
          l.apply({ ...part, kinds, hash: part.toHash || null, derive: !this.replay });
          if (segmented) t.lastSegmentBlock = l.cursor;
          if (this.hasProtectedToken()) this.rehearsalUpstream().verified();
          step.apply_ms += Date.now() - a0; step.ranges++; step.transfers += part.transfers.length;
        } catch (e) {
          await this.stopLedger(now, `applying blocks ${part.from} to ${part.to} failed: ${short(e)}`);
          stopped = true;
          break;
        }
        this.deliverSharedRaw(t, pendingWork, part, afterTs);
        for (const a of need) memo.kind.delete(a), memo.code.delete(a);
        budget -= Math.max(1, part.transfers.length);
        if (earlyPrefix) {
          // The original two log lists still cover the suffix, but its own boundary must be rechecked
          // against the newly committed predecessor before any of it can be applied.
          const rest = pendingWork.batch.filter(x => Number(x.log.blockNumber) > part.to);
          for (const key of pendingWork.times.keys()) if (Number(key.slice(0, key.indexOf(":"))) <= part.to) pendingWork.times.delete(key);
          for (const key of pendingWork.native?.keys() || []) if (Number(key.slice(0, key.indexOf(":"))) <= part.to) pendingWork.native.delete(key);
          Object.assign(pendingWork, this.stampContext(l, t), { from: part.to + 1, prev: { ...l.log.hash }, afterTs: part.ts,
            batch: rest, queued: null, detached: true, step: null, wideStalls: 0 });
        } else if (part.to === r.to) {
          if (!pendingWork?.detached) q.shift();
          if (this.lgStamp === pendingWork) this.lgStamp = null;
        }
        else {
          r.from = part.to + 1; r.transfers = r.transfers.slice(part.transfers.length);
          if (pendingWork && this.lgStamp === pendingWork) Object.assign(pendingWork, this.stampContext(l, t),
            { from: r.from, prev: l.log.hash ? { ...l.log.hash } : null, wideStalls: 0 });
        }
        // A committed whole block can bring the ledger to the raw frontier. Use any remaining slice to try the
        // independently observed head instead of sending an almost-expired reading and waiting another tick.
        target = this.ledgerTarget(t, scanHead);
        // When the current socket reading is about to expire, publish an already applied current prefix
        // before spending another round trip. The same feed may still apply its remaining verified suffix.
        if (deliverPrefix) {
          const sentAt = Date.parse(this.hub.lg?.ts);
          const expires = sentAt + this.cfg.LEDGER_LAG_S * 1000;
          if (l.s.ts * 1000 > sentAt && expires - Date.now() <= this.period() && this.lgStatus(l).status === "live") {
            this.toHubLedger(l);
            this.flush();
          }
        }
        // A whole-block prefix was safe to commit. Retry its still-unknown suffix on the next feed.
        if (lookupIncomplete) break;
      }
    } catch (e) {
      // A rejected await is just as stale as a successful one after reset/replacement. It must neither discard a
      // newer generation's pending work nor stop that generation on an old source's error.
      if (work && !this.sameStamp(work, l, t)) { this.discardStamp(pendingWork); return; }
      if (e && (e.stampInvalid || e.reorg)) {
        if (e.stampInvalid && pendingWork?.detached) this.fallbackWide(pendingWork);
        this.discardStamp(pendingWork);
      }
      if (e?.reorg) {
        c.payout_reorg = l.log.generation;
        try { l.withdrawPayoutHistory(); } catch { /* the in-memory invalidation also blocks the publisher */ }
        await this.stopLedger(now, e.message);
        stopped = true;
      } else err = short(e);
    }
    // what is left of its share derives figures from the log (round 5): the replay's generation, or the live one brought
    // back to the log's cursor after a replay was given up; also when reading a range failed (round 6)
    if (this.ledger === l && !stopped) { try { this.deriveFromLog(l, deadline); } catch (e) { err = err || short(e); } }
    if (!stopped && this.ledger !== l) {
      // swapped: the generation the replay derived is in force, at the log's cursor (live, or behind the reader)
      if (this.ledger && this.ledger.s.cursor === this.ledger.cursor) { const st = this.settledState(); this.lgState(st, now, st === "behind" ? "catching up" : null); this.toHubLedger(this.ledger, true); }
      await this.ledgerBehind(now); await this.backLines(now);
      this.lgMs = Date.now() - began; this.lgMaxMs = Math.max(this.lgMaxMs || 0, this.lgMs);
      return;
    }
    if (!stopped) {
      const lag = l.cursor !== null && target !== null ? target - l.cursor : Infinity;
      const caught = lag <= 0 || (t.slot > 0 && lag * t.slot <= this.cfg.LEDGER_LAG_S);
      if (c.status === "stopped") await this.ledgerBack(now);
      // the state settledState() answers (round 9: "behind" was filed as "replaying", so the owner was never told of a
      // ledger behind the reader and the note lost its reason): replaying while the figures are frozen at their own
      // block, behind while the log is short of the reader, else live
      const st = this.settledState();
      this.lgState(st, now, st === "live" ? null : st === "replaying" ? this.replayNote(l) : err || "catching up");
    }
    if (err) { this.ledgerErr = err; console.log(`ledger: ${err}`); } else if (c.status !== "stopped") this.ledgerErr = null;
    // the ledger's share of the tick (amendment 1: bounded by LEDGER_MS between ranges, and by the caps within one)
    this.lgMs = Date.now() - began; this.lgMaxMs = Math.max(this.lgMaxMs || 0, this.lgMs);
    step.ms = this.lgMs;
    { const T = this.lgSteps || (this.lgSteps = { ticks: 0, ms: 0, transfers: 0, read_ms: 0, read_req: 0, stamp_ms: 0, lookup_ms: 0, lookup_req: 0, addresses: 0, apply_ms: 0 });
      T.ticks++; for (const k of Object.keys(T)) if (k !== "ticks") T[k] += step[k] || 0; }
    await this.ledgerBehind(now);
    await this.backLines(now);
    await this.tellOverpaid(now);
    if (this.ledger === l) this.toHubLedger(l);
  }

  ledgerKinds(ledger) {
    const current = this.lgKinds;
    if (current?.l === ledger && current.m.kind.size < 10 * this.cfg.LEDGER_KINDS) return current.m;
    const memo = kindsMemo();
    this.lgKinds = { l: ledger, m: memo };
    return memo;
  }

  agreementProgress(context, from, to, queued = null) {
    const cached = this.lgProof;
    if (cached && cached.from === from && cached.to === to && cached.queued === queued &&
      this.sameStamp(cached, context.ledger, context.token)) return cached;
    return this.lgProof = { ...context, from, to, queued, votes: [] };
  }

  fallbackWide(work) {
    this.lgProof = null;
    const old = this.lgWideFallback;
    const through = old?.ledger === work.ledger && old.token === work.token && old.rpc === work.rpc ?
      Math.max(old.through, work.to) : work.to;
    this.lgWideFallback = { ledger: work.ledger, token: work.token, rpc: work.rpc, through };
  }

  stalledWide(work, limit, advanced = false) {
    if (!work?.wide || this.lgStamp !== work || !this.sameStamp(work, work.ledger, work.token)) return;
    work.wideStalls = advanced ? 0 : (work.wideStalls || 0) + 1;
    if (work.wideStalls >= limit) {
      this.fallbackWide(work);
      this.discardStamp(work);
    }
  }

  // A pending timestamp read is private, bounded to one agreed range, and can be thrown away without losing any
  // committed history. The complete source/facts identity is compared before and after each awaited stage.
  stampContext(l, t) {
    return { ledger: l, token: t, rpc: t.rpc, identity: JSON.stringify([t.key, t.rpc.urls, t.decimals, l.cfg.key,
      l.cfg.decimals, l.cursor, l.start, l.log.hash, l.s.facts, factsOf(this.operator, this.found), this.lgFacts || null]) };
  }
  sameStamp(p, l, t) {
    return this.ledger === l && this.token === t && p.ledger === l && p.token === t && p.rpc === t.rpc &&
      p.identity === this.stampContext(l, t).identity && (!p.queued || (this.lgQueue.includes(p.queued) &&
        p.queued.from === p.from && p.queued.to === p.to));
  }
  keepStamp(context, from, to, g, queued = null) {
    const h = context.ledger.log.hash, times = new Map(g.times || []);
    const corroborator = context.token.key.startsWith("arbitrum:") ?
      context.rpc.urls.findIndex((_, i) => context.rpc.source(i) === "arbitrum-one-rpc.publicnode.com") : -1;
    if (g.same && queued?.headerTimes) {
      for (const [k, proof] of queued.headerTimes) {
        if (!times.has(k) && g.endpoints.includes(proof.provider)) times.set(k, proof.ts);
      }
    }
    this.lgStamp = { ...context, from, to, toHash: g.toHash, queued, ready: false, endTime: g.toTs ?? null, probe: {}, reader: {}, sources: g.endpoints,
      prev: h && h.block === context.ledger.cursor ? { ...h } : null, afterTs: context.ledger.log.ts ?? null,
      batch: g.logs.map((log) => ({ kind: "transfer", log })), times, native: g.native, corroborator };
    return this.lgStamp;
  }
  discardStamp(p) {
    if (!p || this.lgStamp !== p) return;
    const i = p.queued ? this.lgQueue.indexOf(p.queued) : -1;
    if (i >= 0) this.lgQueue.splice(i, 1);
    this.lgStamp = null;
  }

  /** The block whose hash is read again with the next range: the ledger's last, when its hash is known (kept with its
   *  cursor in the ledger's own storage, so a restart has it: B03). */
  hashPrev(l) { const h = l.log.hash; return h && h.hash && h.block === l.cursor ? l.cursor : null; }

  checkHash(l, prevHash) {
    const h = l.log.hash;
    if (!h || !h.hash || !prevHash || h.block !== l.cursor || prevHash === h.hash) return;
    const e = new Error(`block ${h.block} was replaced after the ledger applied it (its hash was ${h.hash.slice(0, 10)}, now ${prevHash.slice(0, 10)}): a reorganisation deeper than the blocks held back; a rebuild repairs it`);
    e.reorg = true;
    throw e;
  }

  lgState(status, now, reason = null) {
    const c = this.lgc;
    if (c.status !== status) { c.status = status; c.since = now; }
    c.reason = reason;
    if (status !== "behind") c.behind_since = 0; else if (!c.behind_since) c.behind_since = now;
  }

  async stopLedger(now, reason, how = null) {
    const c = this.lgc, l = this.ledger;
    this.lgState("stopped", now, reason);
    if (this.hub.launch?.payout_history) this.publishLaunch(this.effectiveFacts());
    c.stopped_at = l ? l.cursor : null; c.retry_at = now + this.cfg.LEDGER_RETRY_MS;
    this.ledgerErr = reason;
    console.log(`ledger stopped: ${reason}`);
    c.stop_how = how || null;
    await this.tellStop(now);
  }

  /** The stop's one line to the owner, tried again on later ticks while it has not gone (round 12: refused once by the
   *  watch, it was never said). */
  async tellStop(now) {
    const c = this.lgc, l = this.ledger;
    if (c.told || c.status !== "stopped") return;
    const at = l && l.s.ts ? iso(l.s.ts * 1000).slice(11, 16) + " UTC" : "its last block";
    c.told = await this.alert("ledger:stop", `The token's ledger stopped at block ${c.stopped_at} (${c.reason}). Its figures stay as of ${at} and the page says so; the price, volume, treasury and everything else carry on. ${c.stop_how || `It tries again every minute; a new value in the OPS key \`${this.keys.ledger}\` tries at once.`}`, now);
  }

  /** The day's budget of the ledger's rows written: the OPS key's, else LEDGER_ROWS_DAY (0: none). */
  rowsBudget() { return Number.isInteger(this.rowsDayOps) ? this.rowsDayOps : this.cfg.LEDGER_ROWS_DAY; }

  /** The rows the ledger wrote today: its own count, and what ledgers erased today had written (a rebuild, a reset). */
  rowsSpent(l, day) {
    const k = this.lgc.rows_carry;
    // a replay's rows count with the live ledger's (round 5): one budget, which a replay too large for the day stops
    return (l ? l.rowsToday(day) : 0) + (this.replay ? this.replay.L.rowsToday(day) : 0) + (k && k.day === day ? k.written : 0);
  }

  /** The rows the ledger wrote today, to carry over once its tables are emptied (a rebuild, a reset). */
  carryOf(now) {
    const day = new Date(now).toISOString().slice(0, 10);
    return { day, written: this.rowsSpent(this.ledger, day) };
  }

  /** The stop lifted: told the owner once the figures are "live" on the facts in force (round 10: a "back" line only
   *  then), `back_due` meanwhile. */
  async ledgerBack(now) {
    const c = this.lgc;
    if (c.told) c.back_due = c.stopped_at ?? true;
    c.told = false; c.stopped_at = null;
    await this.backLines(now);
  }

  /** The owner's "back" lines about the ledger, each sent only when its status is "live" on the facts in force (round
   *  10: "caught up with the chain" went out while replaying 109 blocks behind). */
  async backLines(now) {
    const c = this.lgc;
    if (!this.ledger || this.lgStatus(this.ledger).status !== "live") return;
    if (c.back_due !== undefined && c.back_due !== null) {
      const from = c.back_due === true ? "" : `, from block ${c.back_due}`;
      if (await this.alert("ledger:back", `The token's ledger is applying again${from}.`, now)) c.back_due = null;
    }
  }

  /** Told once when the ledger has been behind the chain reader for LEDGER_BEHIND_MS (and once when it caught up). */
  async ledgerBehind(now) {
    const c = this.lgc, l = this.ledger, bad = c.status === "behind" && c.behind_since > 0;
    // (neither behind nor "live": replaying, stopped; the trouble stays open and its "caught up" waits, round 10)
    if (!bad && !(l && this.lgStatus(l).status === "live")) return;
    await this.trouble("ledger:behind", bad, now, this.cfg.LEDGER_BEHIND_MS,
      (ms) => `The token's ledger has been behind the chain for ${Math.round(ms / 60e3)} minutes (${c.reason || "catching up"}); its figures are as of block ${l ? l.cursor : "?"} and the page says so.`,
      () => "The token's ledger has caught up with the chain.");
  }

  /** The hourly check (spec 48): the ledger's counters against a scan of every address, and the distributor's balance
   *  against the chain's at the ledger's block. One plain line with the numbers to the owner when they differ; nothing
   *  is corrected. */
  async auditLedger(now) {
    const l = this.ledger, t = this.token, dist = l.dist;
    let a;
    try { a = l.audit(); } catch (e) { console.log(`ledger check failed: ${short(e)}`); return; }
    const bad = [...a.bad];
    // each check's own result (B34): the scan of every address, and the distributor's balance on the chain, which can be
    // unavailable (an endpoint without the block's state); a check that could not run is no pass
    const checks = { scan: a.bad.length ? "fail" : "ok", distributor: "skipped: no distributor" };
    // (at the block its figures stand at: the log's cursor, or the frozen block while a replay runs)
    const at = l.s.cursor;
    let dl = Infinity;
    if (dist && at !== null) {
      try {
        const v = await t.rpc.call("eth_call", [{ to: t.key.split(":")[1], data: "0x70a08231" + pad(dist).slice(2) }, "0x" + at.toString(16)],
          { deadline: (dl = Date.now() + this.waitFor(this.cfg.CHECK_WAIT_MS)) });
        const chain = BigInt(v);
        if (chain !== a.distributor) { bad.push(`the distributor holds ${l.tokens(chain).toLocaleString("en-US")} on the chain and ${l.tokens(a.distributor).toLocaleString("en-US")} in the ledger`); checks.distributor = "fail"; }
        else checks.distributor = "ok";
      } catch (e) {
        checks.distributor = `unavailable: ${short(e)}`; console.log(`ledger check: the distributor's balance could not be read: ${short(e)}`);
        // cut by the tick's deadline: no try, the check comes again next tick (round 4); also when the deadline has
        // passed whatever the message (a first endpoint's timer firing a few ms early left the second a sliver of time,
        // and its own timeout's text said nothing of the deadline: seen once under a loaded machine, round 5)
        if (/took longer than|time left|no time/i.test(String(e && e.message)) || Date.now() >= dl - 20) { this.next.audit = 0; checks.cut = true; }
      }
    }
    const complete = !Object.values(checks).some((v) => v.startsWith("unavailable"));
    // ok: true only when every check ran and agreed; false when one disagreed; null when nothing disagreed but one could not run
    this.lgAudit = { at: iso(now), block: at, rows: a.rows, ok: bad.length ? false : complete ? true : null, complete, checks };
    const cut = !!checks.cut;
    delete checks.cut;
    if (cut) this.lgAudit.next = "the next tick: the balance read was cut";
    else this.lgc.unverified = complete ? 0 : (this.lgc.unverified || 0) + 1;
    if (bad.length) await this.alert("ledger:check", `The token's ledger fails its hourly check at block ${at}: ${bad.join("; ")}. Nothing was corrected; its figures carry on.`, now);
    else if (!cut && this.lgc.unverified === 3) await this.alert("ledger:unverified", `The token's ledger could not verify the distributor's balance against the chain for three hourly checks in a row (${checks.distributor}); the scan of its own counters passes. Nothing was corrected.`, now);
  }

  /** Once an hour, the code of the largest wallets read again: an address that had none when it first received tokens
   *  (a smart wallet deployed later) is a contract from then on, as the reader, which reads code at the latest block,
   *  counts it. */
  async recheckWallets(now = Date.now()) {
    const l = this.ledger, token = this.token.key.split(":")[1];
    // the candidates and what was looked up kept until the check is whole (round 4: 400 candidates at 420 ms a batch were
    // cut every hour and begun again the next); a cut check resumes next tick, and only a whole one waits the hour
    const memo = this.codeMemo && this.codeMemo.l === l ? this.codeMemo : (this.codeMemo = { l, m: kindsMemo(), cand: l.walletTop(true) });
    try {
      const kinds = await kindsOf(this.token.rpc, token, memo.cand, 100, {
        deadline: Date.now() + this.waitFor(this.cfg.CODE_WAIT_MS), memo: memo.m, pinInitialCode: true, adaptCode: true
      }), changed = {};
      for (const [a, k] of Object.entries(kinds)) if (k && k.kind !== "wallet") changed[a] = k;
      if (Object.keys(changed).length && this.ledger === l) {
        // (the input table and the live rows; a replay running takes it onto the rows it has derived so far, so the
        // generation it swaps in has every address's kind as the chain says it now)
        l.setKinds(changed);
        if (this.replay) this.replay.L.setKinds(changed);
        console.log(`ledger: ${Object.keys(changed).length} of the largest wallets now have code`);
      }
      this.codeMemo = null;
      this.mark("code", this.cfg.CODE_MS, now);
    } catch (e) {
      if (this.token?.segments && !this.token?.segmentsFinished && now / 1000 - l.log.ts > 2 * this.cfg.LEDGER_LAG_S && /HTTP 429/.test(String(e?.message)))
        this.mark("code", this.cfg.TREASURY_MS, now);
      console.log(`ledger: the largest wallets' code could not be read whole (${memo.m.kind.size} of ${memo.cand.length} kept): ${short(e)}`);
    }
  }

  /** What readers are told of the ledger's figures (B08: live means read just now): its own state, except that once the
   *  token's chain reader has failed ALERT_CHAIN_FAILS polls in a row (a minute at 5 s: when the owner is told) a ledger
   *  that is otherwise live is "behind", with the reader's line, until a poll reads cleanly again. */
  lgStatus(l = this.ledger) {
    const c = this.lgc, t = this.token;
    // from what is so, not from the last tick's word (rounds 7 and 8): the operator's switch first, then a stop, then the
    // figures themselves; never "live" unless they are the facts in force read to the reader's last good block
    if (this.lgSwitch === "off") return { status: "off", note: "turned off by the operator" };
    if (c.status === "stopped") return { status: "stopped", note: c.reason };
    if (!l) return { status: "unopened", note: this.ledgerErr || (this.token ? null : "no token is followed yet") };
    const status = this.settledState(l);
    if (status === "live" && this.hasProtectedToken()) {
      const policy = this.rehearsalUpstream();
      policy.update(Date.now());
      if (policy.awaitingBlock) return { status: "behind", note: "the rehearsal ledger is waiting for a new verified block" };
    }
    const mirrorTime = t?.sharedHistory && this.treasury?.ok === true ? this.treasury.reader.processed?.ts : null;
    const headTime = Math.max(t?.reader.head?.ts || 0, mirrorTime || 0) || null, figureTime = l.s.ts;
    if (status === "live" && (this.tickEnd || this.ticks.last_at) &&
        (!(figureTime > 0) || Date.now() / 1000 - Math.min(Number.isFinite(headTime) ? headTime : figureTime, figureTime) > this.cfg.LEDGER_LAG_S))
      return { status: "behind", note: "the verified ledger coverage is older than the live window" };
    // (behind or caught up, a reader past its failures' threshold is the reason readers are given)
    const independentlyCurrent = status === "live" && this.treasuryBound() && t?.lastSegmentBlock === l.s.cursor;
    if (!independentlyCurrent && (status === "live" || status === "behind") && t && (t.fails || 0) >= this.cfg.ALERT_CHAIN_FAILS)
      return { status: "behind", note: `the chain reader has not read cleanly ${t.fails} times in a row (${t.err || "no answer"}): these figures are as of their own time` };
    const rd = t && Number.isFinite(t.reader.safe) && t.reader.next !== null ? t.reader.safe - (t.reader.next - 1) : 0;
    const behindNote = rd > 0 && t.slot > 0 && rd * t.slot > this.cfg.LEDGER_LAG_S ? `the chain reader is reading up to the chain's head (block ${t.reader.next - 1} of ${t.reader.safe})` : (c.status === "behind" && c.reason) || "catching up";
    return { status, note: status === "live" ? null : status === "replaying" ? this.replayNote(l) : behindNote };
  }

  /** The ledger's figures and hourly series into the hub on every range; its two lists at most every LIST_MS (each is a
   *  hundred rows, re-ranked from the indexes, about 400 rows read). */
  toHubLedger(l, lists = false) {
    const now = Date.now();
    // the lists first: they rank the largest wallets, whose share `lg` carries (round 3: taken after, `lg` sent the share
    // of the ranking before, null on the first range)
    if (lists || !this.hub.lgl || !this.listsAt || now - this.listsAt >= this.cfg.LIST_MS) { this.hub.set("lgl", l.lists()); this.listsAt = now; }
    // the latest claims with every range, not every LIST_MS (B17): a part of its own, sent when it changes
    else if (this.hub.lgl) this.hub.set("lgl", { ...this.hub.lgl, claims: l.latestClaims() });
    const w = l.wire();
    if (w) { const st = this.lgStatus(l); w.status = st.status; w.note = st.note; }
    this.hub.set("lg", w);
    this.hub.set("lgs", l.seriesWire());
  }
}

/** The part of a range the ledger applies this tick: at most `budget` transfers, cut at a block boundary (a block
 *  alone larger than the budget is taken whole). */
function claimsFitTransfers(claims, transfers, token, afterTs) {
  const blocks = new Map(), transferSlots = new Map(), claimSlots = new Set();
  const fitsBlock = (block, hash, ts) => {
    if (!Number.isSafeInteger(block) || !Number.isSafeInteger(ts) || ts <= 0 || !hash) return false;
    const known = blocks.get(block);
    if (known && (known.hash !== hash || known.ts !== ts)) return false;
    if (!known) blocks.set(block, { hash, ts });
    return true;
  };
  for (const original of transfers) {
    const { block, index, hash, ts } = original, slot = `${block}:${index}`;
    if (transferSlots.has(slot) || !fitsBlock(block, hash, ts)) return false;
    transferSlots.set(slot, original);
  }
  for (const { log, ts } of claims) {
    const block = Number(log.blockNumber), slot = `${block}:${Number(log.logIndex)}`;
    if (claimSlots.has(slot) || !fitsBlock(block, log.blockHash, ts)) return false;
    claimSlots.add(slot);
    const original = transferSlots.get(slot);
    if (original && !(log.address === token && log.transactionHash === original.tx && log.topics.length === 3 &&
        log.topics[0] === TRANSFER && log.topics[1] === pad(original.from) && log.topics[2] === pad(original.to) &&
        BigInt(log.data) === original.amount)) return false;
  }
  let time = afterTs || 0;
  for (const [, { ts }] of [...blocks].sort((a, b) => a[0] - b[0])) {
    if (ts < time) return false;
    time = ts;
  }
  return true;
}

function rawClaimsFit(batch, token, afterTs) {
  return claimsFitTransfers(batch.filter(row => row.kind === "claim"), ledgerTransfers(batch), token, afterTs);
}

function stagedRawRows(work, range, token) {
  const within = log => { const b = Number(log.blockNumber); return b >= range.from && b <= range.to; };
  const transfers = work.batch.filter(({ log }) => within(log));
  const claims = [];
  for (const log of work.claims) {
    if (!within(log)) continue;
    const key = `${Number(log.blockNumber)}:${log.blockHash}`;
    const ts = work.times.get(key) ?? work.claimTimes.get(key);
    if (!Number.isSafeInteger(ts) || ts <= 0 || ts < (work.afterTs || 0) || ts > range.ts) return null;
    claims.push({ kind: "claim", log, ts });
  }
  for (const entry of transfers) entry.ts = work.times.get(`${Number(entry.log.blockNumber)}:${entry.log.blockHash}`);
  const rows = [...transfers, ...claims];
  if (!rawClaimsFit(rows, token, work.afterTs)) return null;
  return rows.sort((a, b) => Number(a.log.blockNumber) - Number(b.log.blockNumber) || Number(a.log.logIndex) - Number(b.log.logIndex));
}

function datedLedgerPrefix(work, minimum) {
  const marked = [];
  const endTime = work.times.get(`${work.to}:${work.toHash}`);
  let ts = work.afterTs ?? 0, to = null, toHash = null, blocks = 0;
  for (const entry of work.batch) {
    const block = Number(entry.log.blockNumber), hash = entry.log.blockHash;
    const stamp = work.times.get(`${block}:${hash}`);
    if (stamp === undefined) break;
    if (!Number.isSafeInteger(stamp) || stamp <= 0 || stamp < ts || stamp * 1000 > Date.now() ||
        (endTime > 0 && stamp > endTime)) return null;
    marked.push({ ...entry, ts: stamp });
    if (to !== block) blocks++;
    to = block; toHash = hash; ts = stamp;
  }
  if (blocks < minimum || to >= work.to || marked.length === work.batch.length) return null;
  return { from: work.from, to, toHash, ts, transfers: ledgerTransfers(marked) };
}

function queuedPrefixEnd(queue, next, limit) {
  let to = next - 1, count = 0;
  for (const range of queue) {
    if (range.agreed || range.from !== to + 1 || range.to > limit) break;
    to = range.to; count++;
  }
  return count >= 4 ? to : null;
}

function cut(r, budget) {
  const tr = r.transfers;
  if (tr.length <= budget) return r;
  let j = budget;
  if (tr[j].block === tr[0].block) { while (j < tr.length && tr[j].block === tr[0].block) j++; }
  else while (j > 0 && tr[j - 1].block === tr[j].block) j--;
  if (j >= tr.length) return r;
  // it ends at its last transfer's block, whose hash that transfer's log carries (B03: committed with the cursor)
  return { from: r.from, to: tr[j - 1].block, ts: tr[j - 1].ts, transfers: tr.slice(0, j), agreed: true, toHash: tr[j - 1].hash || null };
}

/** The part of a range up to the first transfer to an address in `unknown`, backed off to a whole block; null when the
 *  first block already has one. */
function knownPart(r, unknown) {
  const tr = r.transfers;
  let j = tr.findIndex((x) => unknown.has(String(x.to).toLowerCase()));
  if (j < 0) return r;
  while (j > 0 && tr[j - 1].block === tr[j].block) j--;
  if (j === 0) return null;
  return { from: r.from, to: tr[j - 1].block, ts: tr[j - 1].ts, transfers: tr.slice(0, j), agreed: true, toHash: tr[j - 1].hash || null };
}

function kindsIn(range, addresses) {
  const destinations = new Set(range.transfers.map((t) => lc(t.to)));
  return addresses.filter((a) => destinations.has(a));
}

/** The first block the ledger reads: the token's own first block (its balances from there: the holders), else the
 *  facts' `from_block` (else the chain reader's first range). */
function startOf(facts) {
  return Number.isInteger(facts.token_block) ? Math.min(facts.token_block, facts.from_block ?? Infinity) : Number.isInteger(facts.from_block) ? facts.from_block : null;
}

function relayOf(env, name = "live") {
  const id = env.RELAY.idFromName(name);
  return env.LOCATION_HINT ? env.RELAY.get(id, { locationHint: env.LOCATION_HINT }) : env.RELAY.get(id);
}

/** A request for the object named `role`, at its own path, saying which object it is for. */
function asked(request, path, role, verifiedPublisher = false) {
  const h = new Headers(request.headers);
  for (const name of ["Cookie", "Authorization", "X-Relay-Key", "X-Relay-Until", "X-Verified-Publisher"]) h.delete(name);
  if (verifiedPublisher) h.set("X-Verified-Publisher", "1");
  h.set("X-Relay-Role", role);
  const url = new URL(request.url);
  return new Request(`${url.origin}${path}${path === "/live/stream" ? url.search : ""}`, { method: request.method === "HEAD" ? "GET" : request.method, headers: h });
}

// Private reads always use fixed paths. Only the same-origin, signed rehearsal cookie authorizes them.
export const REHEARSAL_PATH = /^\/live\/rehearsal\/(stream|state\.json|wallet\/0x[0-9a-fA-F]{40})$/;
// The wallet lookup (spec 48 amendment 5): only a well-formed address reaches the object (anything else is the same 404
// as any unknown path, from the Worker); an answer is cached at the edge for 10 s and an unknown address's 404 for a
// minute, under the address in lower case; the object reads two rows by key and the latest movements, so nothing a caller
// sends makes it scan.
export const WALLET_PATH = /^\/live\/wallet\/(0x[0-9a-fA-F]{40})$/;
function walletQuery(url) {
  const v = url.searchParams.getAll("view");
  if (!v.length) return "";
  return v.length === 1 && v[0] === "genesis" ? "?view=genesis" : null;
}
// Lookups that miss the edge cache, limited in the Worker before the object (the reviewer's item 7): each caller at most
// its allowance in WALLET_WINDOW_S seconds, checked first, then each Worker isolate at most WALLET_FORWARD a second
// forwarded to the object; beyond either, 429 with Retry-After and nothing reaches the object. The caller
// (CF-Connecting-IP) is an IPv6 address's /64, the block one subscriber or one device is given (a caller rotating
// addresses inside its own /64 stays one caller and cannot use up the isolate's ceiling), else the IPv4 address. An IPv4
// address is often a carrier's or an office's, shared by many people (carrier-grade NAT), so it is allowed three times
// as many (WALLET_PER_V4): one person looks up a few wallets, and the ceilings, not the per-caller allowance, are what
// protect the object. An isolate keeps its own counts (Cloudflare runs many), so the object holds its own ceiling too
// (WALLET_RPS). (one exported object, not exported numbers: workerd refuses a module export that is not a function or
// an object)
const WALLET_PER_IP = 10, WALLET_PER_V4 = 30, WALLET_WINDOW_S = 10, WALLET_FORWARD = 20, WALLET_CALLERS = 5000;
export const WALLET_LIMITS = { per_ip: WALLET_PER_IP, per_v4: WALLET_PER_V4, window_s: WALLET_WINDOW_S, forward_per_s: WALLET_FORWARD, callers_max: WALLET_CALLERS };
const walletEdge = { seen: new Map(), sec: { at: 0, n: 0 } };
const payoutEdge = { seen: new Map(), sec: { at: 0, n: 0 } };

/** The caller a limit counts: [key, allowance]. An IPv6 address by its first 64 bits (written out in full, so every
 *  spelling of one /64 is one key); an IPv4-mapped IPv6 address as its IPv4 address. */
export function callerOf(ip) {
  const v = String(ip || "unknown").trim().toLowerCase();
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return [mapped[1], WALLET_PER_V4];
  if (!v.includes(":")) return [v, WALLET_PER_V4];
  const [head, tail = ""] = v.split("::");
  const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const groups = v.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return [groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(":") + "::/64", WALLET_PER_IP];
}

export function walletLimit(ip, now = Date.now(), budget = walletEdge) {
  const walletSeen = budget.seen;
  const [key, allow] = callerOf(ip), span = WALLET_WINDOW_S * 1000;
  let w = walletSeen.get(key);
  if (w && now - w.start >= span) { walletSeen.delete(key); w = null; }
  // the caller first: one over its own allowance is told its own wait and takes nothing from the isolate's ceiling
  if (w && w.n >= allow) return Math.max(1, Math.ceil((w.start + span - now) / 1000));
  // then the ceiling, before any entry is made (S06: a caller the ceiling refuses leaves nothing behind)
  const sec = Math.floor(now / 1000);
  if (budget.sec.at !== sec) budget.sec = { at: sec, n: 0 };
  if (budget.sec.n >= WALLET_FORWARD) return 1;
  if (!w) {
    // a bounded table: the expired leave when it is full, and while it is still full a new caller waits
    if (walletSeen.size >= WALLET_CALLERS) for (const [k, x] of walletSeen) if (now - x.start >= span) walletSeen.delete(k);
    if (walletSeen.size >= WALLET_CALLERS) return 1;
    w = { start: now, n: 0 };
    walletSeen.set(key, w);
  }
  w.n++; budget.sec.n++;
  return 0;
}
export function forgetWalletLimits() { walletEdge.seen.clear(); walletEdge.sec = { at: 0, n: 0 }; }
/** How many callers the isolate's table holds (S06's bound, for the tests). */
export function walletCallers() { return walletEdge.seen.size; }
const tooMany = (after) => new Response("Too many lookups: try again shortly", { status: 429, headers: { "Retry-After": String(after), "Cache-Control": "no-store",
  "Content-Type": "text/plain; charset=utf-8" } });
// the wallet lookup unavailable (B25): the object answered neither a row nor a 404, or could not be reached; never
// cached, never a 404 (a 404 says the address has no record, and is cached for a minute)
const unavailable = (after, more = {}) => new Response("The wallet lookup is not available right now: try again shortly", { status: 503, headers: { "Retry-After": String(after || 30),
  "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8", ...more } });
const payoutsUnavailable = () => new Response("Genesis payout coverage is unavailable", { status: 503,
  headers: { "Retry-After": "30", "Cache-Control": "no-store" } });
/** The object's answer to a wallet lookup, or null when it could not be reached. */
async function askWallet(stub, req) { try { return await stub.fetch(req); } catch { return null; } }
// `ok`: when it was last read; `tried`: when KV was last asked. The value stands a minute from its last successful read
// and no longer (S03: a failed read used to renew it, so a revoked secret lived on while KV failed); a failed read is
// tried again after 10 s, not on every request
let secretSeen = { ok: 0, tried: 0, value: null, reading: null };
export function forgetSecret() { secretSeen = { ok: 0, tried: 0, value: null, reading: null }; }
async function rehearsalSecret(env) {
  const now = Date.now();
  if (now - secretSeen.ok < 60e3) return secretSeen.value;
  // requests that come while it is being read wait for that read (round 4: they were answered 404 with the right secret)
  if (secretSeen.reading) return secretSeen.reading;
  if (now - secretSeen.tried >= 10e3) {
    secretSeen.tried = now;
    secretSeen.reading = (async () => {
      try { const value = env.OPS ? await env.OPS.get(ROLES.rehearsal.secret) : null; secretSeen = { ok: Date.now(), tried: now, value, reading: null }; return value; }
      catch { secretSeen.reading = null; return null; }
    })();
    return secretSeen.reading;
  }
  return null;
}
/** The digest a rehearsal request carries to the object (round 4): of the secret the Worker let it through with. */
const keyGen = async (secret) => (await sha256(`rehearsal:${secret}`)).slice(0, 16);
const notFound = () => new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/live/stream") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
      return relayOf(env).fetch(asked(request, "/live/stream", "live"));
    }
    if (url.pathname === "/live/var-arm" && request.method === "GET")
      return relayOf(env).fetch(asked(request, "/var-arm", "live"));
    if (url.pathname === PAYOUTS_PATH) {
      if (env.PUBLIC_VAR_AUTH_REQUIRED !== "on" || request.method !== "GET") return notFound();
      if ((url.search !== "?cache=retention-v1" && !payoutQuery(url.searchParams)) ||
          !await verifyPayoutPublisher(request)) return notFound();
      const wait = walletLimit(request.headers.get("CF-Connecting-IP") || "unknown", Date.now(), payoutEdge);
      if (wait) return tooMany(wait);
      try { return await relayOf(env).fetch(asked(request, PAYOUTS_PATH + url.search, "live", true)); }
      catch { return payoutsUnavailable(); }
    }
    if (url.pathname === "/live/state.json" && (request.method === "GET" || request.method === "HEAD")) {
      const key = new Request(`${url.origin}/live/state.json${env.PUBLIC_VAR_AUTH_REQUIRED === "on" ? "?arm-contract=1" : ""}`);
      const cache = typeof caches !== "undefined" ? caches.default : null;
      const hit = cache && (await cache.match(key));
      if (hit) return hit;
      const res = await relayOf(env).fetch(asked(request, "/state", "live"));
      const out = new Response(res.body, { status: res.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=2" } });
      if (cache && res.ok) ctx.waitUntil(cache.put(key, out.clone()));
      return out;
    }
    if (url.pathname === "/live/debug/ledger" && env.LEDGER_DEBUG === "on") return relayOf(env).fetch(asked(request, `/debug/ledger${url.search}`, "live"));
    const wm = url.pathname.match(WALLET_PATH);
    if (wm) {
      const query = walletQuery(url);
      if (query === null || (request.method !== "GET" && request.method !== "HEAD")) return notFound();
      const a = wm[1].toLowerCase(), key = new Request(`${url.origin}/live/wallet/${a}${query}`);
      const cache = env.PUBLIC_VAR_AUTH_REQUIRED !== "on" && typeof caches !== "undefined" ? caches.default : null;
      const hit = cache && (await cache.match(key));
      if (hit) return hit;
      const wait = walletLimit(request.headers.get("CF-Connecting-IP") || "unknown");
      if (wait) return tooMany(wait);
      const res = await askWallet(relayOf(env), asked(request, `/wallet/${a}${query}`, "live"));
      if (res && res.status === 429) return tooMany(res.headers.get("Retry-After") || "2");
      if (!res || (res.status !== 200 && res.status !== 404)) return unavailable(res && res.headers.get("Retry-After"));
      const ok = res.status === 200;
      const out = new Response(ok ? res.body : "Not found", { status: ok ? 200 : 404, headers: { "Content-Type": ok ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
        "Cache-Control": env.PUBLIC_VAR_AUTH_REQUIRED === "on" ? "no-store" : `public, max-age=${ok ? 10 : 60}` } });
      if (cache && (ok || res.status === 404)) ctx.waitUntil(cache.put(key, out.clone()));
      return out;
    }
    if (url.pathname === "/live/rehearsal/session") return rehearsalLogin(request, () => rehearsalSecret(env));
    const m = url.pathname.match(REHEARSAL_PATH);
    if (m) {
      if (request.method !== "GET" && request.method !== "HEAD") return notFound();
      const session = await readSession(request, () => rehearsalSecret(env));
      if (!session) return notFound();
      const stub = relayOf(env, "rehearsal"), gen = await keyGen(session.secret);
      const ask = path => {
        const q = asked(request, path, "rehearsal");
        q.headers.set("X-Relay-Key", gen);
        q.headers.set("X-Relay-Until", String(session.expires));
        return q;
      };
      if (m[1] === "stream") {
        if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
        return stub.fetch(ask("/live/stream"));
      }
      if (request.method !== "GET" && request.method !== "HEAD") return notFound();
      if (m[1].startsWith("wallet/")) {
        const query = walletQuery(url);
        if (query === null) return notFound();
        const wait = walletLimit(request.headers.get("CF-Connecting-IP") || "unknown");
        if (wait) return tooMany(wait);
        const res = await askWallet(stub, ask(`/${m[1].toLowerCase()}${query}`));
        if (res && res.status === 429) return tooMany(res.headers.get("Retry-After") || "2");
        if (!res || (res.status !== 200 && res.status !== 404)) return unavailable(res && res.headers.get("Retry-After"), { "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" });
        return new Response(res.status === 200 ? res.body : "Not found", { status: res.status === 200 ? 200 : 404, headers: { "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" } });
      }
      const res = await stub.fetch(ask("/state"));
      return new Response(res.body, { status: res.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" } });
    }
    return notFound();
  },
};
