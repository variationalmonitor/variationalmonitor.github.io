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

import { load, ROOT } from './data.js';
import { fmt, fmtStamp, fmtDay } from './format.js';
import { h, icon, infoPop } from './ui.js';

// The chain reader (live-read.js, with live-core.js) loads only when the strip starts reading: once the page has
// finished showing and its charts have drawn (html.is-ready), the browser has been idle, and three quiet seconds have
// passed, so nothing of it competes with the first screen, the chart library or the cards drawn after it.
const SETTLE_MS = 3000;
let reader = null;
const loadReader = () => reader || (reader = import('./live-read.js').then(m => { m.install(LiveStrip.prototype); return m; }));
const ready = () => new Promise(resolve => {
  const root = document.documentElement;
  if (root.classList.contains('is-ready')) { resolve(); return; }
  const mo = new MutationObserver(() => { if (root.classList.contains('is-ready')) { mo.disconnect(); resolve(); } });
  mo.observe(root, { attributes: true, attributeFilter: ['class'] });
});
// The strip's style, on Overview only: set as a style element by this module (no request of its own, nothing added to
// the stylesheets every page waits for), before the strip is shown. A fixed height at each width: nothing below it moves
// while it reads the chain. A figure is one colour; a digit that changes rolls to its new value; the tape is set in the
// text face with tabular figures, so the first screen needs no second face; an address is a full 24px row tall.
const CSS = `
.card.live { height: 154px; padding: 16px var(--sp-5); overflow: hidden; }
.live-in { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)) minmax(232px, 1.35fr); gap: var(--sp-4) var(--sp-6); height: 100%; }
.live-k { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; min-width: 0; }
.live-t { display: flex; align-items: center; min-height: 18px; font: var(--fw-label) var(--fs-13)/18px var(--sans); letter-spacing: var(--tr-13); color: var(--text-2); white-space: nowrap; }
.live-v { display: block; height: 30px; margin-top: 2px; font: var(--fw-figure) var(--fs-tile)/30px var(--sans); letter-spacing: var(--tr-tile); font-variant-numeric: var(--nums); color: var(--text); white-space: nowrap; }
.live-l { display: block; min-height: 16px; font: var(--fw-text) var(--fs-12)/var(--lh-12) var(--sans); letter-spacing: var(--tr-12); font-variant-numeric: var(--nums); color: var(--text-3); white-space: nowrap; }
.card.live > .icon-btn.info { position: absolute; top: 11px; right: var(--sp-3); }
.card.live:hover > .icon-btn.info, .card.live:focus-within > .icon-btn.info { color: var(--text-2); }
.live-dot { position: relative; flex: none; width: 6px; height: 6px; margin-right: var(--sp-2); border-radius: 50%; background: var(--text-off); transition: background-color var(--t-mid) var(--ease); }
.live-dot.is-live { background: var(--up); }
.live-dot.is-live::after { content: ""; position: absolute; inset: -3px; border-radius: 50%; border: 1px solid var(--up); opacity: 0; animation: live-pulse 2.4s var(--ease) infinite; }
@keyframes live-pulse { 0% { opacity: 0.6; transform: scale(0.6); } 70%, 100% { opacity: 0; transform: scale(1.6); } }
.rd { position: relative; display: inline-block; height: 30px; overflow: hidden; vertical-align: top; }
.rd-w { visibility: hidden; }
.rd-c { position: absolute; left: 0; top: 0; display: flex; flex-direction: column; transition: transform var(--t-slow) var(--ease); }
.rd-c > span { display: block; height: 30px; }
.rd-c.is-on { transform: translateY(-30px); }
.rd-c.is-down { transform: translateY(-30px); }
.rd-c.is-down.is-on { transform: translateY(0); }
.live-rows { display: flex; flex-direction: column; margin: 2px 0 0; padding: 0; list-style: none; width: 100%; }
.live-r { display: grid; grid-template-columns: 64px minmax(0, 1fr) auto; align-items: center; column-gap: var(--sp-3); height: 24px; font: var(--fw-text) var(--fs-12)/24px var(--sans); font-variant-numeric: var(--nums); color: var(--text-2); }
.live-a { color: var(--text-3); white-space: nowrap; }
.live-r .addr { font: inherit; display: block; height: 24px; line-height: 24px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.live-x { color: var(--text); text-align: right; white-space: nowrap; }
/* The page's column is the window less the rail, so the tape takes a row of its own below 1300px (a 1024px window
   leaves 736px, where four columns ran into each other) and the figures go to two columns below 1000px (a 768px
   window leaves 480px, where a third column cut the treasury's figure). Labels wrap only on a phone. */
@media (max-width: 1300px) {
  .card.live { height: 230px; }
  .live-in { grid-template-columns: repeat(3, minmax(0, 1fr)); grid-template-rows: auto auto; row-gap: var(--sp-4); }
  .live-tape { grid-column: 1 / -1; }
  .live-r:nth-child(n+4) { display: none; }
  .live-in > .live-k:nth-child(3) { padding-right: var(--sp-6); }
}
@media (max-width: 1000px) {
  .card.live { height: 314px; }
  .live-in { grid-template-columns: repeat(2, minmax(0, 1fr)); grid-template-rows: auto auto auto; gap: 14px var(--sp-3); }
  .live-in > .live-k:first-child { grid-column: 1 / -1; padding-right: var(--sp-8); }
  .live-in > .live-k:nth-child(3) { padding-right: 0; }
  .live-l { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
}
@media (max-width: 760px) {
  .card.live { height: 330px; padding: 14px var(--sp-4); }
  .live-t { align-items: flex-start; min-height: 36px; white-space: normal; }
  .live-dot { margin-top: 6px; }
  .live-tape .live-t, .live-in > .live-k:first-child .live-t { min-height: 18px; }
  .live-v { font-size: 24px; letter-spacing: var(--tr-28); }
  .card.live > .icon-btn.info { top: 9px; right: 9px; }
  .card.live > .icon-btn.info::before { inset: -9px -9px -11px -11px; }   /* 44 px, inside the card's corner (it clips) */
}
@media (prefers-reduced-motion: reduce) { .live-dot.is-live::after { display: none; } }
`;
let styledOnce = false;
const styled = () => {
  if (!styledOnce) { styledOnce = true; document.head.append(h('style', { id: 'live-style' }, CSS)); }
  return Promise.resolve();
};
const idle = () => new Promise(resolve => (window.requestIdleCallback ? requestIdleCallback(() => resolve(), { timeout: 4000 }) : setTimeout(resolve, 300)));

// Public endpoints that answer a browser (CORS) with batched JSON-RPC, checked 30 Nov 2026. Tenderly's logs carry
// their block's time; Arbitrum's own do not, so with it the strip asks for the few block times it needs.
export const RPCS = ['https://arbitrum.gateway.tenderly.co', 'https://arb1.arbitrum.io/rpc'];
export const TAPE = 4;
// The tape lists pulls of at least this much gross revenue, in USD: on the recorded day (26 Nov 2026) about three a
// minute, against some 120 pulls a minute in all. Pulls arrive in batches, so rows of one batch share a time.
export const TAPE_MIN = 10;
// The strip's figures in whole dollars (or with cents on the tape): a live counter moves with every batch, so here the
// site's three significant digits give way to every digit
const group = s => s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const dollars = x => '$' + group(String(Math.round(x)));
const cents = x => { const c = Math.round(x * 100); return '$' + group(String(Math.floor(c / 100))) + '.' + String(c % 100).padStart(2, '0'); };
const ENTRY = { id: 'ov.live', span: 12, form: 'stat', file: 'live' };

const short = a => `${a.slice(0, 6)}…${a.slice(-4)}`;
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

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
  /** `el`: the section the shell already placed on the page (app.js), filled here; a new one when not given. */
  constructor(app, el) {
    this.app = app; this.entry = ENTRY; this.done = false;
    this.vRev = h('span', { class: 'live-v' }); this.vAcc = h('span', { class: 'live-v' }); this.vTre = h('span', { class: 'live-v' });
    this.lRev = h('span', { class: 'live-l' });
    this.dot = h('span', { class: 'live-dot', 'aria-hidden': 'true' });
    this.tape = h('ol', { class: 'live-rows' });
    this.infoBtn = h('button', { class: 'icon-btn info', type: 'button', 'aria-label': 'About: Today', 'aria-expanded': 'false', onclick: () => this.openInfo() }, icon('info'));
    const fig = (title, v, l, lead) => h('div', { class: 'live-k' }, h('h2', { class: 'live-t' }, lead, h('span', { text: title })), v, l);
    this.el = el || h('section', { class: 'card span-12 live', id: 'live', 'aria-label': 'Today' });
    this.el.append(
      h('div', { class: 'live-in' },
        fig('Implied gross revenue today', this.vRev, this.lRev, this.dot),
        fig('Accounts that traded', this.vAcc, h('span', { class: 'live-l', text: 'Last 15 minutes' })),
        fig('Protocol Treasury balance', this.vTre, h('span', { class: 'live-l', text: 'On-chain' })),
        h('div', { class: 'live-k live-tape' }, h('h2', { class: 'live-t' }, h('span', { text: 'Latest implied gross revenue' })), this.tape)),
      this.infoBtn);
    this.onVis = () => { if (!document.hidden) this.wake(); };
    document.addEventListener('visibilitychange', this.onVis);
  }

  openInfo() {
    const pct = `${Math.round(this.share * 100)}%`;
    infoPop(this.infoBtn, [
      'Live on-chain figures from Arbitrum, updated about every 12 seconds.',
      `Implied gross revenue: USDC collected by the Protocol Treasury from trading accounts during the current UTC day, divided by its ${pct} share of spreads. Deposit and withdrawal fees are excluded.`,
      'Accounts that traded: accounts charged a spread in the last 15 minutes.',
      `Latest implied gross revenue: individual charges of $${TAPE_MIN} or more.`,
    ],
      [['Source', 'Arbitrum'], ['As of', this.headTs ? fmtStamp(new Date(this.headTs * 1000).toISOString().slice(0, 19) + 'Z') : '']]);
  }

  // ---------- the base ----------
  async update() {
    if (!this.started) {
      const [base] = await Promise.all([load('live'), styled()]);
      if (!this.init(base)) { this.el.hidden = true; this.done = true; return; }
      this.render();
      // the base is on screen from the page's own file; the chain is read once the page has finished showing and the
      // browser is idle
      ready().then(idle).then(() => new Promise(r => setTimeout(r, SETTLE_MS))).then(idle).then(loadReader)
        .then(() => { this.armed = true; this.wake(); }).catch(() => { /* no reader: the base stays */ });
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
    try { const res = await fetch(`${ROOT}data/live.json`, { cache: 'no-cache' }); return res.ok ? await res.json() : null; } catch { return null; }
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
    // the figure for today, for the current period's card to draw as its tip (card.js liveTip)
    document.dispatchEvent(new CustomEvent('vm:live', { detail: { day: this.day, gross: this.spread / 1e6 / this.share } }));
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

  /** The chain's time now: the last head's time plus the time since it was read. Before the first read the head is
   *  the base's block, up to an hour old, so the clock stands in for it: a charge from the base is then dated by how
   *  long ago it really was, not by its distance from the base's last block. */
  chainNow() { return this.headAt ? this.headTs + (performance.now() - this.headAt) / 1000 : Math.max(this.headTs, Date.now() / 1000); }

  // ---------- reading the chain ----------
  wake() {
    if (this.dead || !this.armed || document.hidden) return;
    clearTimeout(this.timer);
    if (!this.running) this.loop();   // loop() and the rest of the reading come from live-read.js
  }

  live(on) { this.dot.classList.toggle('is-live', on); }

  /** What the strip has read, for QA scripts (window.__vm.live). */
  reading() { return this.last ? { ...this.last, endpoint: this.endpoint ? this.endpoint() : null } : null; }

  hold() {}
  flash() {}
  dispose() { this.dead = true; clearTimeout(this.timer); document.removeEventListener('visibilitychange', this.onVis); document.dispatchEvent(new CustomEvent('vm:live', { detail: null })); }
}
