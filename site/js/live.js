// The live strip above Overview's tiles: today's gross revenue, the accounts that traded in the last 15 minutes, the
// Protocol Treasury's balance and the latest pulls, read from Arbitrum in the visitor's browser.
//
// The hourly build writes the base (data/live.json): every pull of the UTC day up to a block, already classified. The
// strip shows it at once, then reads what has happened since, newest blocks first in steps, and about every 12 seconds
// after that: the head block, the USDC transfers to the fee receivers since the last block read, and the treasury's
// balance. A source is counted only once the chain says it is a registered settlement pool (live-core.js VERIFIER),
// and a pull of a whole number of $0.10 only once the fees due on that pool say it is not a fee sweep
// (data/live_state.json, then the pool's own events). It pauses while the tab is hidden, tries the next public
// endpoint when one fails, and when none answers keeps what it shows, with the dot at rest. It never reports an error.

import { load } from './data.js';
import { fmt, fmtStamp, fmtDay } from './format.js';
import { h, icon, infoPop } from './ui.js';
import {
  TREASURY, Pulls, readTransfer, transferFilter, poolEventFilter, balanceData, chargesOf, verifierCall, readVerified, VERIFY_MAX, USDC,
} from './live-core.js';

// Public endpoints that answer a browser (CORS) with batched JSON-RPC, checked 30 Nov 2026. Tenderly's logs carry
// their block's time; Arbitrum's own do not, so with it the strip asks for the few block times it needs.
export const RPCS = ['https://arbitrum.gateway.tenderly.co', 'https://arb1.arbitrum.io/rpc'];
const POLL_MS = 12000;
const STEP = 3000;          // blocks per request while catching up (about 12 minutes, at most a few thousand logs)
const CATCH_UP_S = 3 * 3600; // a base older than this is shown as it is: the strip does not read hours of blocks
const TAPE = 4;
// The tape lists pulls of at least this much gross revenue, in USD: on the recorded day (26 Nov 2026) about three a
// minute, against some 120 pulls a minute in all. Pulls arrive in batches, so rows of one batch share a time.
const TAPE_MIN = 10;
// The strip's figures in whole dollars (or with cents on the tape): a live counter moves with every batch, so here the
// site's three significant digits give way to every digit
const group = s => s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const dollars = x => '$' + group(String(Math.round(x)));
const cents = x => { const c = Math.round(x * 100); return '$' + group(String(Math.floor(c / 100))) + '.' + String(c % 100).padStart(2, '0'); };
const ENTRY = { id: 'ov.live', span: 12, form: 'stat', file: 'live' };

const hexOf = n => '0x' + n.toString(16);
const short = a => `${a.slice(0, 6)}…${a.slice(-4)}`;
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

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

// ---------- digits that roll ----------
/** Set a figure's text; a digit that changed rolls to its new value (up when the figure grows). */
function roll(el, text, up) {
  const old = el.dataset.v || '';
  el.dataset.v = text;
  el.setAttribute('aria-label', text);
  if (!old || old.length !== text.length || calm()) { el.textContent = text; return; }
  el.replaceChildren(...[...text].map((ch, i) => {
    if (ch === old[i] || !/\d/.test(ch) || !/\d/.test(old[i])) return document.createTextNode(ch);
    const col = h('span', { class: 'rd-c' + (up ? '' : ' is-down') }, h('span', { text: up ? old[i] : ch }), h('span', { text: up ? ch : old[i] }));
    requestAnimationFrame(() => requestAnimationFrame(() => col.classList.add('is-on')));
    return h('span', { class: 'rd', 'aria-hidden': 'true' }, col, h('span', { class: 'rd-w', text: ch }));
  }));
  clearTimeout(el._t);
  el._t = setTimeout(() => { if (el.dataset.v === text) el.textContent = text; }, 700);
}

export class LiveStrip {
  constructor(app) {
    this.app = app; this.entry = ENTRY; this.done = false;
    this.vRev = h('span', { class: 'live-v' }); this.vAcc = h('span', { class: 'live-v' }); this.vTre = h('span', { class: 'live-v' });
    this.lRev = h('span', { class: 'live-l' });
    this.dot = h('span', { class: 'live-dot', 'aria-hidden': 'true' });
    this.tape = h('ol', { class: 'live-rows' });
    this.infoBtn = h('button', { class: 'icon-btn info', type: 'button', 'aria-label': 'About: Today', 'aria-expanded': 'false', onclick: () => this.openInfo() }, icon('info'));
    const fig = (title, v, l, lead) => h('div', { class: 'live-k' }, h('h2', { class: 'live-t' }, lead, h('span', { text: title })), v, l);
    this.el = h('section', { class: 'card span-12 live', id: 'live', 'aria-label': 'Today' },
      h('div', { class: 'live-in' },
        fig('Gross revenue today', this.vRev, this.lRev, this.dot),
        fig('Accounts that traded', this.vAcc, h('span', { class: 'live-l', text: 'Last 15 minutes' })),
        fig('Protocol Treasury balance', this.vTre, h('span', { class: 'live-l', text: 'On-chain' })),
        h('div', { class: 'live-k live-tape' }, h('h2', { class: 'live-t' }, h('span', { text: 'Latest gross revenue' })), this.tape)),
      this.infoBtn);
    this.onVis = () => { if (!document.hidden) this.wake(); };
    document.addEventListener('visibilitychange', this.onVis);
  }

  openInfo() {
    infoPop(this.infoBtn, ['Read from Arbitrum in your browser, about every 12 seconds. Gross revenue is each Protocol Treasury pull from an account\'s settlement pool divided by the treasury\'s share, fee sweeps excluded, over the UTC day. Accounts that traded had such a pull in the last 15 minutes. The latest pulls listed are those of $10 or more.'],
      [['Source', 'Arbitrum'], ['As of', this.headTs ? fmtStamp(new Date(this.headTs * 1000).toISOString().slice(0, 19) + 'Z') : '']]);
  }

  // ---------- the base ----------
  async update() {
    if (!this.started) {
      const base = await load('live');
      if (!this.init(base)) { this.el.hidden = true; this.done = true; return; }
      this.render();
      // the reading starts once the page is up
      setTimeout(() => this.wake(), 600);
    }
    this.done = true;
  }

  /** Start from a base: false when it is not one. */
  init(base) {
    if (!base || typeof base.block !== 'number' || !Array.isArray(base.tape) || !(base.share > 0)) return false;
    this.started = true;
    this.share = base.share; this.day = base.day; this.block = base.block; this.base = base.block;
    this.spread = base.spread_pulls; this.headTs = base.block_ts; this.headAt = 0; this.baseTs = base.block_ts;
    this.treasury = base.treasury; this.count = base.traded;
    this.tapeRows = base.tape.map(([block, ts, pool, amount]) => ({ block, ts, pool: '0x' + pool, amount }));
    this.times = new Map(this.tapeRows.map(r => [r.block, r.ts]));
    this.state = null; this.due = null; this._pulls = null; this._pools = null; this._last = null; this.midnight = null;
    return true;
  }

  /** A newer base than the one in use, read past the page's cache (a tab left hidden across builds). */
  async fresh() {
    try { const res = await fetch('data/live.json', { cache: 'no-cache' }); return res.ok ? await res.json() : null; } catch { return null; }
  }

  render() {
    // what is on screen now, read whole at the end of a step (reading())
    this.last = { day: this.day, base: this.base, block: this.block, spread: this.spread, count: this.count, treasury: this.treasury, head_ts: this.headTs };
    roll(this.vRev, dollars(this.spread / 1e6 / this.share), true);
    roll(this.vAcc, fmt(this.count, 'count'), this.count >= (this.shownCount ?? 0));
    this.shownCount = this.count;
    roll(this.vTre, dollars(this.treasury / 1e6), this.treasury >= (this.shownTre ?? 0));
    this.shownTre = this.treasury;
    this.lRev.textContent = `So far, ${fmtDay(this.day)} UTC`;
    this.drawTape();
  }

  drawTape() {
    const now = this.chainNow();
    const rows = this.tapeRows.slice(0, TAPE).map(r => {
      const ago = Math.max(0, Math.round(now - r.ts));
      return h('li', { class: 'live-r' },
        h('span', { class: 'live-a', text: ago < 60 ? `${ago}s ago` : `${Math.floor(ago / 60)}m ago` }),
        h('a', { class: 'addr', href: `https://arbiscan.io/address/${r.pool}`, target: '_blank', rel: 'noopener noreferrer', title: r.pool, text: short(r.pool) }),
        h('span', { class: 'live-x', text: cents(r.amount / 1e6 / this.share) }));
    });
    this.tape.replaceChildren(...rows);
  }

  /** The chain's time now: the last head's time plus the time since it was read. */
  chainNow() { return this.headTs + (this.headAt ? (performance.now() - this.headAt) / 1000 : 0); }

  // ---------- reading the chain ----------
  wake() {
    if (this.dead || !this.started || document.hidden) return;
    clearTimeout(this.timer);
    if (!this.running) this.loop();
  }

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
  }

  live(on) { this.dot.classList.toggle('is-live', on); }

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
  }

  get pulls() {
    if (!this._pulls) {
      this._pulls = new Pulls({
        due: this.due || new Map(), base: this.base, isPool: p => this.pools.has(p),
        charges: async (pool, from, to) => chargesOf((await rpc([['eth_getLogs', [poolEventFilter(pool, from, to)]]]))[0]),
      });
    }
    return this._pulls;
  }

  get pools() { if (!this._pools) this._pools = new Set(this.tapeRows.map(r => r.pool)); return this._pools; }
  get notPools() { if (!this._not) this._not = new Set(); return this._not; }
  get lastPull() { if (!this._last) this._last = new Map(); return this._last; }
  isPool(p) { return this.pools.has(p); }

  /** Ask the chain which of these sources are registered pools (those not yet known either way). */
  async verify(srcs) {
    const ask = [...new Set(srcs)].filter(p => !this.pools.has(p) && !this.notPools.has(p));
    for (let i = 0; i < ask.length; i += VERIFY_MAX) {
      const part = ask.slice(i, i + VERIFY_MAX);
      const [out] = await rpc([['eth_call', [verifierCall(part), 'latest']]]);
      const yes = new Set(readVerified(part, out));
      part.forEach(p => (yes.has(p) ? this.pools : this.notPools).add(p));
    }
  }

  /** The fees due and the window's accounts at the base block (live_state.json): once, before they are needed. */
  async loadState() {
    if (this.state) return;
    let st = null;
    try { const res = await fetch('data/live_state.json', { cache: 'no-cache' }); st = res.ok ? await res.json() : null; } catch { st = null; }
    if (!st || st.block !== this.base || !st.fee_due || !Array.isArray(st.window)) throw new Error('no base state');
    this.state = st;
    this.due = new Map(Object.entries(st.fee_due).map(([p, n]) => ['0x' + p, n]));
    this.pools; Object.keys(st.fee_due).forEach(p => this._pools.add('0x' + p));
    st.window.forEach(([p, t]) => { this._pools.add('0x' + p); if (!this.lastPull.has('0x' + p)) this.lastPull.set('0x' + p, -t); });
    if (this._pulls) this._pulls.due = this.due;
  }

  // ---------- block times ----------
  async timeOf(block) {
    if (!this.times.has(block)) {
      const [b] = await rpc([['eth_getBlockByNumber', [hexOf(block), false]]]);
      this.times.set(block, Number(BigInt(b.timestamp)));
    }
    return this.times.get(block);
  }

  async stamp(blocks) {
    const need = [...new Set(blocks)].filter(b => !this.times.has(b));
    if (!need.length) return;
    const got = await rpc(need.map(b => ['eth_getBlockByNumber', [hexOf(b), false]]));
    need.forEach((b, i) => this.times.set(b, Number(BigInt(got[i].timestamp))));
  }

  /** The first block of a UTC day in [lo, hi], by halving (the day starts somewhere in the range). */
  async firstBlockOf(day, lo, hi) {
    const at = Date.parse(day + 'T00:00:00Z') / 1000;
    if (await this.timeOf(lo) >= at) return lo;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (await this.timeOf(mid) >= at) hi = mid; else lo = mid;
    }
    return hi;
  }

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
  }

  /** What the strip has read, for QA scripts (window.__vm.live). */
  reading() { return this.last ? { ...this.last, endpoint: RPCS[sticky] } : null; }

  hold() {}
  flash() {}
  dispose() { this.dead = true; clearTimeout(this.timer); document.removeEventListener('visibilitychange', this.onVis); }
}
