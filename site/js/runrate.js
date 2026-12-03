// The run-rate strip that opens Overview: the business as one line. Five stages left to right, each a figure from
// runrate.json with its change against 12 weeks earlier and its own series, joined by a thin line that carries, between
// two stages, the rate at which one becomes the next. The text comes from runrate-model.js; nothing here computes a figure.
//
// A stage is a button. It dispatches a bubbling, cancelable `vm:inspect` event on the card ({ kind: 'stage', stage });
// unless a listener cancels it, the stage opens its home card as an Overview tile does. The Range control does not
// change the strip. Its height is fixed at each width before its file arrives, so nothing beneath it moves.

import { load } from './data.js';
import { fmtSpan, fmtStamp } from './format.js';
import { h, icon, infoPop } from './ui.js';
import { tick } from './card.js';
import { byId } from './catalog.js';
import { stagesOf } from './runrate-model.js';

// The strip's style, on Overview only, set by this module as a style element (no request of its own, nothing added to
// the stylesheets every page waits for), before the strip is drawn. One grid holds the line and the stages, so a rate
// always sits on the boundary between its two stages:
//   wide (from 1280 px): one row of five; the title, its unit and the line share the rail above the stages, and each rate
//        sits on the line over the gap before the stage it leads to, its figure above the line and its caption below
//   middle (761 to 1279 px): the title on its own row, then two rails, a row of three and a row of two; the rate between
//        the rows opens the second rail
//   phone: a stage per row, label left and figure right, the line running unbroken down the left; a rate has a row of
//        its own between its two stages, as far from either, and leaves the line on a short tick, so it reads as the
//        step from one to the next, never as a caption of the stage above
const CSS = `
.card.rr { --rr-g: 16px; height: 208px; padding: 16px var(--sp-5); overflow: hidden; }
.rr-grid { display: grid; grid-template-columns: repeat(5, minmax(max-content, 1fr)); grid-template-rows: 28px 134px; column-gap: var(--rr-g); row-gap: 14px; }
.rr-hd { grid-row: 1; grid-column: 1 / -1; display: flex; align-items: center; min-width: 0; }
.rr-hd .card-title { white-space: nowrap; }
.rr-hd .icon-btn.info { margin-left: 2px; }
.rr-u { flex: none; margin-left: var(--sp-3); font: var(--fw-text) var(--fs-11)/var(--lh-11) var(--sans); letter-spacing: var(--tr-11); color: var(--text-3); white-space: nowrap; }
.rr-line { flex: 1 1 auto; height: 1px; margin-left: var(--sp-3); background: var(--line-strong); }
.rr-ln { display: none; background: var(--line-strong); }
.rr-rate { grid-row: 1; justify-self: start; display: flex; flex-direction: column; align-items: center; justify-content: space-between; height: 28px; transform: translateX(calc(-50% - var(--rr-g) / 2)); white-space: nowrap; pointer-events: none; }
.rr-rate b { font: var(--fw-label) var(--fs-12)/13px var(--sans); letter-spacing: var(--tr-12); font-variant-numeric: var(--nums); color: var(--text-2); }
.rr-rate span { font: var(--fw-text) var(--fs-11)/13px var(--sans); letter-spacing: var(--tr-11); color: var(--text-3); }
.rr-rate[data-to="gross_revenue"] { grid-column: 3; }
.rr-rate[data-to="net_profit"] { grid-column: 4; }
.rr-rate[data-to="treasury"] { grid-column: 5; }
.rr-st { position: relative; grid-row: 2; min-width: 0; }
.rr-st[data-i="0"] { grid-column: 1; } .rr-st[data-i="1"] { grid-column: 2; } .rr-st[data-i="2"] { grid-column: 3; }
.rr-st[data-i="3"] { grid-column: 4; } .rr-st[data-i="4"] { grid-column: 5; }
/* a stage: label, figure, change, series, small line; the rows carry the space above each, so every stage aligns */
.rr-b { position: relative; display: grid; grid-template-columns: minmax(0, 1fr); grid-template-areas: "l" "v" "d" "sp" "n"; grid-template-rows: 18px 36px 20px 38px 22px;
  width: 100%; height: 100%; text-align: left; color: inherit; cursor: pointer; }
.rr-b::before { content: ""; position: absolute; inset: -6px -8px; border-radius: var(--r-ctl); pointer-events: none; transition: background-color var(--t-fast) var(--ease); }
.rr-b:hover::before { background: var(--fill); }
.rr-b:active::before { background: var(--fill-hover); }
.rr-b:focus-visible { outline: none; }
.rr-b:focus-visible::before { outline: var(--ring); }
.rr-l { grid-area: l; font: var(--fw-label) var(--fs-13)/18px var(--sans); letter-spacing: var(--tr-13); color: var(--text-2); white-space: nowrap; transition: color var(--t-fast) var(--ease); }
.rr-b:hover .rr-l, .rr-b:focus-visible .rr-l { color: var(--text); }
.rr-v { grid-area: v; align-self: end; justify-self: start; font: var(--fw-figure) var(--fs-tile)/30px var(--sans); letter-spacing: var(--tr-tile); font-variant-numeric: var(--nums); color: var(--text); white-space: nowrap; }
.rr-d { grid-area: d; align-self: end; display: flex; align-items: center; gap: var(--sp-2); font: var(--fw-text) var(--fs-12)/16px var(--sans); letter-spacing: var(--tr-12); font-variant-numeric: var(--nums); color: var(--text-3); white-space: nowrap; }
.rr-sp { grid-area: sp; align-self: end; position: relative; width: calc(100% - 24px); height: 28px; }
.rr-sp svg { display: block; width: 100%; height: 100%; overflow: visible; }
.rr-sp path { vector-effect: non-scaling-stroke; }
.rr-sp .ln { fill: none; stroke: var(--s-blue); stroke-opacity: 0.9; stroke-width: 1.5; stroke-linejoin: round; stroke-linecap: round; }
.rr-dot { position: absolute; right: -3px; width: 6px; height: 6px; margin-top: -3px; border-radius: 50%; background: var(--s-blue); box-shadow: 0 0 0 2px var(--card-solid); }
.rr-n { grid-area: n; align-self: end; font: var(--fw-text) var(--fs-12)/16px var(--sans); letter-spacing: var(--tr-12); font-variant-numeric: var(--nums); color: var(--text-3); white-space: nowrap; }
.rr-n .stat-v { color: var(--text-2); }
.page > .card.rr:not(.is-held):not(.is-drawn) .rr-line, .page > .card.rr:not(.is-held):not(.is-drawn) .rr-ln { animation: rr-draw var(--t-slow) var(--ease) both; }
.page > .card.rr:not(.is-held):not(.is-drawn) .rr-sp { animation: rr-draw var(--t-slow) var(--ease) 120ms both; }
.page > .card.rr:not(.is-held):not(.is-drawn) .rr-st::before { animation: rr-down var(--t-fast) linear calc(var(--i) * 100ms) both; }
@keyframes rr-draw { from { clip-path: inset(0 100% 0 0); } to { clip-path: inset(0 0 0 0); } }
@keyframes rr-down { from { clip-path: inset(0 0 100% 0); } to { clip-path: inset(0 0 0 0); } }
@media (max-width: 1279px) {
  .card.rr { height: 434px; }
  .rr-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); grid-template-rows: 20px 28px 134px 8px 28px 134px; row-gap: 10px; }
  .rr-hd .rr-line { display: none; }
  .rr-ln { display: block; grid-column: 1 / -1; align-self: center; height: 1px; }
  .rr-ln.a { grid-row: 2; }
  .rr-ln.b { grid-row: 5; }
  .rr-rate[data-to="gross_revenue"] { grid-row: 2; grid-column: 3; }
  .rr-rate[data-to="net_profit"] { grid-row: 5; grid-column: 1; transform: none; align-items: flex-start; }
  .rr-rate[data-to="treasury"] { grid-row: 5; grid-column: 2; }
  .rr-st[data-i="0"], .rr-st[data-i="1"], .rr-st[data-i="2"] { grid-row: 3; }
  .rr-st[data-i="3"], .rr-st[data-i="4"] { grid-row: 6; }
  .rr-st[data-i="3"] { grid-column: 1; } .rr-st[data-i="4"] { grid-column: 2; }
}
@media (max-width: 760px) {
  .card.rr { height: 435px; padding: 14px var(--sp-4); }
  .rr-grid { grid-template-columns: 14px minmax(0, 1fr); grid-template-rows: 20px 13px 52px 12px 52px 34px 52px 34px 52px 34px 52px; column-gap: 0; row-gap: 0; }
  /* the ⓘ takes a 44 px tap between the card's top edge (the card clips) and the first stage */
  .rr-hd .icon-btn.info::before { inset: -12px 0 -8px -20px; }
  .rr-hd .rr-u { margin-left: auto; }
  .rr-ln { display: none; }
  /* the line runs unbroken down the gutter from the first stage's middle to the last's, through the rates' rows */
  .rr-st::before { content: ""; position: absolute; left: -12px; top: -12px; bottom: 0; width: 1px; background: var(--line-strong); }
  .rr-st[data-i="0"]::before { top: 50%; }
  .rr-st[data-i="4"]::before { bottom: 50%; }
  .rr-st[data-i="2"]::before, .rr-st[data-i="3"]::before, .rr-st[data-i="4"]::before { top: -34px; }
  /* a rate: its own row between its two stages, off the line on a tick, its figure and caption quieter than a stage's */
  /* 4 px down: a stage's figure stands taller than its label, so the rate sits as far from the change above it as from
     the label below */
  .rr-rate[data-to] { position: relative; top: 4px; grid-column: 2; align-self: center; flex-direction: row; align-items: center; justify-content: flex-start; gap: 6px; height: 20px; transform: none; }
  .rr-rate[data-to]::before { content: ""; position: absolute; left: -12px; top: 50%; width: 9px; height: 1px; background: var(--line-strong); }
  .rr-rate b, .rr-rate span { font-size: var(--fs-11); line-height: 20px; }
  .rr-rate[data-to="gross_revenue"] { grid-row: 6; }
  .rr-rate[data-to="net_profit"] { grid-row: 8; }
  .rr-rate[data-to="treasury"] { grid-row: 10; }
  .rr-st[data-i] { grid-column: 2; align-self: stretch; display: flex; align-items: center; }
  .rr-st[data-i="0"] { grid-row: 3; } .rr-st[data-i="1"] { grid-row: 5; } .rr-st[data-i="2"] { grid-row: 7; }
  .rr-st[data-i="3"] { grid-row: 9; } .rr-st[data-i="4"] { grid-row: 11; }
  .rr-b { grid-template-columns: minmax(0, 1fr) 48px 92px; grid-template-areas: "l sp v" "d n n"; grid-template-rows: 28px 16px; column-gap: var(--sp-2); row-gap: 2px; height: auto; }
  .rr-b::before { inset: -3px -6px; }
  .rr-l { align-self: baseline; }
  .rr-v { align-self: baseline; justify-self: end; font-size: 24px; line-height: 28px; letter-spacing: var(--tr-28); }
  .rr-d { align-self: center; }
  .rr-sp { align-self: center; width: 48px; }
  .rr-n { align-self: center; justify-self: end; }
}
@media (prefers-reduced-motion: reduce) { .card.rr .rr-line, .card.rr .rr-ln, .card.rr .rr-st::before, .card.rr .rr-sp { animation: none !important; } }
`;
let styledOnce = false;
const styled = () => { if (!styledOnce) { styledOnce = true; document.head.append(h('style', { id: 'runrate-style' }, CSS)); } };

const SVG = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs) => { const e = document.createElementNS(SVG, tag); Object.entries(attrs || {}).forEach(([k, v]) => e.setAttribute(k, v)); return e; };

/** A stage's own series: scaled to its own lowest and highest value, a faint wash beneath, a dot at its latest value. */
function spark(vals, id) {
  const box = h('span', { class: 'rr-sp', 'aria-hidden': 'true' });
  if (vals.length < 2) return box;
  const W = 100, H = 28, pad = 3, lo = Math.min(...vals), hi = Math.max(...vals);
  const y = v => (hi === lo ? H / 2 : pad + (1 - (v - lo) / (hi - lo)) * (H - 2 * pad));
  const xy = vals.map((v, i) => [(i / (vals.length - 1)) * W, y(v)]);
  const d = xy.map(([x, yy], i) => `${i ? 'L' : 'M'}${x.toFixed(2)} ${yy.toFixed(2)}`).join('');
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', focusable: 'false' });
  const grad = svg('linearGradient', { id, x1: '0', y1: '0', x2: '0', y2: '1' });
  grad.append(svg('stop', { offset: '0', style: 'stop-color: var(--s-blue); stop-opacity: 0.16' }), svg('stop', { offset: '1', style: 'stop-color: var(--s-blue); stop-opacity: 0' }));
  const defs = svg('defs'); defs.append(grad);
  root.append(defs, svg('path', { d: `${d}L${W} ${H}L0 ${H}Z`, fill: `url(#${id})`, stroke: 'none' }), svg('path', { class: 'ln', d }));
  box.append(root, h('span', { class: 'rr-dot', style: { top: `${(xy[xy.length - 1][1] / H) * 100}%` } }));
  return box;
}

const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export class RunRate {
  /** `el`: the card's section, placed on the page by the shell (app.js). */
  constructor(entry, app, el) {
    this.entry = entry; this.app = app; this.el = el; this.file = null; this.shown = new Map();
    styled();
    this.infoBtn = h('button', { class: 'icon-btn info', type: 'button', 'aria-label': `About: ${entry.title}`, 'aria-expanded': 'false', onclick: () => this.openInfo() }, icon('info'));
    this.grid = h('div', { class: 'rr-grid' });
    el.replaceChildren(this.grid);
  }

  openInfo() {
    const f = this.file, p = f && f.period;
    infoPop(this.infoBtn, [this.entry.info], [['Source', this.entry.source], ['Period', p ? fmtSpan(p.start, p.end) : ''], ['As of', f ? fmtStamp(f.as_of) : '']]);
  }

  async update() {
    const file = await load(this.entry.file);
    if (this.dead || !file || file === this.file) return;     // the Range control does not change the strip
    const first = !this.file;
    this.file = file;
    this.el.classList.remove('is-loading');
    this.render(first);
  }

  render(first) {
    const e = this.entry, model = stagesOf(e, this.file);
    const was = this.shown;
    this.shown = new Map(model.map(s => [s.key, s.value]));
    const title = h('h2', { class: 'card-title', id: `t-${e.id}`, text: e.title });
    const kids = [h('div', { class: 'rr-hd' }, title, this.infoBtn, h('span', { class: 'rr-u', text: e.unitLabel }), h('span', { class: 'rr-line', 'aria-hidden': 'true' })),
      h('span', { class: 'rr-ln a', 'aria-hidden': 'true' }), h('span', { class: 'rr-ln b', 'aria-hidden': 'true' })];
    const figs = [];
    model.forEach((s, i) => {
      if (s.rate) kids.push(h('span', { class: 'rr-rate', 'data-to': s.key }, h('b', { class: 'stat-v', text: s.rate.text }), h('span', { text: s.rate.caption })));
      const v = h('span', { class: 'rr-v stat-v', text: s.text });
      figs.push([v, s]);
      const home = byId(s.home), page = home && this.app.pageOf(home.tab);
      const b = h('button', { class: 'rr-b', type: 'button', title: page ? `Open on ${page.label}` : null, onclick: () => this.inspect(s) },
        h('span', { class: 'rr-l', text: s.label }), v,
        h('span', { class: 'rr-d' }, s.change ? h('span', { class: `hl-d ${s.change.dir}` }, s.change.dir === 'flat' ? null : icon(s.change.dir), h('span', { text: s.change.text })) : null,
          h('span', { text: s.changeLabel || '' })),
        spark(s.spark, `rr-sp-${s.key}`),
        h('span', { class: 'rr-n' }, s.note ? [s.note.pre, s.note.fig ? h('span', { class: 'stat-v', text: s.note.fig }) : null, s.note.post].filter(Boolean) : []));
      const st = h('div', { class: 'rr-st', 'data-i': String(i), 'data-stage': s.key }, b);
      st.style.setProperty('--i', String(i));
      kids.push(st);
    });
    this.grid.replaceChildren(...kids);
    if (first) this.countUp(figs);
    else figs.forEach(([v, s]) => { const old = was.get(s.key); if (old != null && s.value != null && old !== s.value) tick(v, old, s.value, s.unit); });
  }

  /** The figures tick up once, as the strip is first shown; the line and the series draw in with it. */
  countUp(figs) {
    const go = () => {
      figs.forEach(([v, s]) => { if (s.value != null && s.value > 0) tick(v, 0, s.value, s.unit); });
      setTimeout(() => this.el.classList.add('is-drawn'), 1000);
    };
    if (calm()) { this.el.classList.add('is-drawn'); return; }
    if (!this.el.classList.contains('is-held')) { go(); return; }
    const mo = new MutationObserver(() => { if (!this.el.classList.contains('is-held')) { mo.disconnect(); go(); } });
    mo.observe(this.el, { attributes: true, attributeFilter: ['class'] });
    this.mo = mo;
  }

  /** A stage asks first whether anything on the page wants to open it (a panel); if nothing does, it opens its home card. */
  inspect(s) {
    const ev = new CustomEvent('vm:inspect', { bubbles: true, cancelable: true, detail: { kind: 'stage', stage: s.key } });
    if (this.el.dispatchEvent(ev)) this.app.openCard(s.home);
  }

  hold() { this.el.classList.add('is-loading'); }
  dispose() { this.dead = true; if (this.mo) this.mo.disconnect(); }
}
