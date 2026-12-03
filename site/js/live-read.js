// The live strip's reading of Arbitrum (live.js draws the strip; this module is loaded once the page has shown, its
// charts have drawn and the browser is idle). Every read is: the head block, then the USDC transfers to the fee
// receivers since the last block read and the treasury's balance, in steps of at most STEP blocks; then the few block
// times the tape and the window need. live-core.js says which transfers are spread pulls.

import { RPCS, TAPE, TAPE_MIN } from './live.js';
import { ROOT } from './data.js';
import {
  TREASURY, USDC, Pulls, readTransfer, transferFilter, poolEventFilter, balanceData, chargesOf, verifierCall, readVerified, VERIFY_MAX,
} from './live-core.js';

const POLL_MS = 12000;
const STEP = 3000;           // blocks per request while catching up (about 12 minutes, at most a few thousand logs)
const CATCH_UP_S = 3 * 3600; // a base older than this is shown as it is: the strip does not read hours of blocks
const hexOf = n => '0x' + n.toString(16);

// ---------- JSON-RPC over the public endpoints ----------
let sticky = 0;
async function rpc(calls) {
  const body = JSON.stringify(calls.map(([method, params], i) => ({ jsonrpc: '2.0', id: i + 1, method, params })));
  let last = null;
  for (let k = 0; k < RPCS.length; k++) {
    const at = (sticky + k) % RPCS.length;
    try {
      const res = await fetch(RPCS[at], { method: 'POST', headers: { 'content-type': 'application/json' }, body, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const out = await res.json();
      const list = Array.isArray(out) ? out : [out];
      const byId = new Map(list.map(r => [r.id, r]));
      const results = calls.map((_, i) => { const r = byId.get(i + 1); if (!r || r.error || !('result' in r)) throw new Error((r && r.error && r.error.message) || 'no answer'); return r.result; });
      sticky = at;
      return results;
    } catch (e) { last = e; }
  }
  throw last || new Error('no endpoint');
}

const methods = {
  async loop() {
    this.running = true;
    let wait = POLL_MS;
    try {
      const more = await this.step();
      this.live(true);
      wait = more ? 50 : POLL_MS;
      this.fails = 0;
    } catch {
      this.fails = (this.fails || 0) + 1;
      this.live(false);
      wait = Math.min(120000, POLL_MS * 2 ** Math.min(this.fails, 4));
    }
    this.running = false;
    if (this.dead) return;
    this.drawTape();
    if (!document.hidden) this.timer = setTimeout(() => this.loop(), wait);
  },

  /** One read: the head, then the next blocks up to it (STEP at most). True when more blocks are waiting. */
  async step() {
    const [head] = await rpc([['eth_getBlockByNumber', ['latest', false]]]);
    const n = Number(BigInt(head.number)), ts = Number(BigInt(head.timestamp));
    if (ts - this.headTs > CATCH_UP_S) {
      const next = await this.fresh();
      if (!(next && next.block > this.block && ts - next.block_ts <= CATCH_UP_S && this.init(next))) throw new Error('too far behind');
    }
    if (n <= this.block) { this.headTs = Math.max(this.headTs, ts); this.headAt = performance.now(); return false; }
    const from = this.block + 1;
    let to = Math.min(n, from + STEP - 1);
    // a UTC day starts inside the range: read to the block before it first
    const day = new Date(ts * 1000).toISOString().slice(0, 10);
    if (day !== this.day && !this.midnight) this.midnight = await this.firstBlockOf(day, from, n);
    if (this.midnight && from < this.midnight && to >= this.midnight) to = this.midnight - 1;
    const [logs, bal] = await rpc([['eth_getLogs', [transferFilter(from, to)]], ['eth_call', [{ to: USDC, data: balanceData(TREASURY) }, hexOf(to)]]]);
    const xs = logs.map(readTransfer).filter(Boolean).sort((a, b) => a.block - b.block || a.lidx - b.lidx);
    await this.verify(xs.map(x => x.src));
    // the base's state: when a pull could be a fee sweep, or while the window still reaches back before the base
    if (xs.some(x => x.amount > 0 && x.amount % 100000 === 0 && this.isPool(x.src)) || ts - 900 < this.baseTs) await this.loadState();
    if (this.midnight && from >= this.midnight && this.day !== day) { this.day = day; this.spread = 0; this.midnight = null; }
    const pulls = this.pulls;
    const spreads = [];
    for (const x of xs) if (await pulls.classify(x) === 'spread') spreads.push(x);
    for (const x of spreads) { this.spread += x.amount; if (x.ts) this.times.set(x.block, x.ts); }
    const big = spreads.filter(x => x.amount / 1e6 / this.share >= TAPE_MIN);
    if (big.length) {
      this.tapeRows = big.slice(-TAPE).reverse().map(x => ({ block: x.block, ts: null, pool: x.src, amount: x.amount })).concat(this.tapeRows).slice(0, TAPE);
    }
    for (const x of spreads) this.lastPull.set(x.src, x.block);
    this.block = to;
    this.treasury = Number(BigInt(bal));
    // block times: the tape's, and the window's edge
    const blockTs = to === n ? ts : null;
    if (blockTs) { this.headTs = ts; this.headAt = performance.now(); }
    await this.stamp(this.tapeRows.filter(r => r.ts == null).map(r => r.block));
    this.tapeRows.forEach(r => { if (r.ts == null) r.ts = this.times.get(r.block); });
    if (!blockTs) { const t = await this.timeOf(to); this.headTs = t; this.headAt = performance.now(); }
    await this.countWindow();
    this.render();
    return to < n;
  },

  get pulls() {
    if (!this._pulls) {
      this._pulls = new Pulls({
        due: this.due || new Map(), base: this.base, isPool: p => this.pools.has(p),
        charges: async (pool, from, to) => chargesOf((await rpc([['eth_getLogs', [poolEventFilter(pool, from, to)]]]))[0]),
      });
    }
    return this._pulls;
  },

  get pools() { if (!this._pools) this._pools = new Set(this.tapeRows.map(r => r.pool)); return this._pools; },
  get notPools() { if (!this._not) this._not = new Set(); return this._not; },
  get lastPull() { if (!this._last) this._last = new Map(); return this._last; },
  isPool(p) { return this.pools.has(p); },

  /** Ask the chain which of these sources are registered pools (those not yet known either way). */
  async verify(srcs) {
    const ask = [...new Set(srcs)].filter(p => !this.pools.has(p) && !this.notPools.has(p));
    for (let i = 0; i < ask.length; i += VERIFY_MAX) {
      const part = ask.slice(i, i + VERIFY_MAX);
      const [out] = await rpc([['eth_call', [verifierCall(part), 'latest']]]);
      const yes = new Set(readVerified(part, out));
      part.forEach(p => (yes.has(p) ? this.pools : this.notPools).add(p));
    }
  },

  /** The fees due and the window's accounts at the base block (live_state.json): once, before they are needed. */
  async loadState() {
    if (this.state) return;
    let st = null;
    try { const res = await fetch(`${ROOT}data/live_state.json`, { cache: 'no-cache' }); st = res.ok ? await res.json() : null; } catch { st = null; }
    if (!st || st.block !== this.base || !st.fee_due || !Array.isArray(st.window)) throw new Error('no base state');
    this.state = st;
    this.due = new Map(Object.entries(st.fee_due).map(([p, n]) => ['0x' + p, n]));
    this.pools; Object.keys(st.fee_due).forEach(p => this._pools.add('0x' + p));
    st.window.forEach(([p, t]) => { this._pools.add('0x' + p); if (!this.lastPull.has('0x' + p)) this.lastPull.set('0x' + p, -t); });
    if (this._pulls) this._pulls.due = this.due;
  },

  // ---------- block times ----------
  async timeOf(block) {
    if (!this.times.has(block)) {
      const [b] = await rpc([['eth_getBlockByNumber', [hexOf(block), false]]]);
      this.times.set(block, Number(BigInt(b.timestamp)));
    }
    return this.times.get(block);
  },

  async stamp(blocks) {
    const need = [...new Set(blocks)].filter(b => !this.times.has(b));
    if (!need.length) return;
    const got = await rpc(need.map(b => ['eth_getBlockByNumber', [hexOf(b), false]]));
    need.forEach((b, i) => this.times.set(b, Number(BigInt(got[i].timestamp))));
  },

  /** The first block of a UTC day in [lo, hi], by halving (the day starts somewhere in the range). */
  async firstBlockOf(day, lo, hi) {
    const at = Date.parse(day + 'T00:00:00Z') / 1000;
    if (await this.timeOf(lo) >= at) return lo;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (await this.timeOf(mid) >= at) hi = mid; else lo = mid;
    }
    return hi;
  },

  /** Accounts whose last spread pull is within 15 minutes of the newest block read. A pool from the base's window
   *  holds its pull time negated; one read here holds its block, timed when the window's edge reaches it. */
  async countWindow() {
    const edge = this.headTs - 900;
    const blocks = [...new Set([...this.lastPull.values()].filter(v => v > 0))].sort((a, b) => a - b);
    // blocks only grow with time: find the first one inside the window, timing as few as needed
    let lo = 0, hi = blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (await this.timeOf(blocks[mid]) >= edge) hi = mid; else lo = mid + 1;
    }
    const first = lo < blocks.length ? blocks[lo] : Infinity;
    let n = 0;
    for (const [p, v] of this.lastPull) {
      if (v < 0 ? -v >= edge : v >= first) n++;
      else if (v < 0 || v < first) this.lastPull.delete(p);
    }
    this.count = n;
  },
  endpoint() { return RPCS[sticky]; },
};

/** Give the strip its reading methods (getters stay getters). */
export function install(proto) {
  Object.defineProperties(proto, Object.getOwnPropertyDescriptors(methods));
}
