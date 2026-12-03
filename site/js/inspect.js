// The inspector: a click on a bar, a point or a period opens the next level beside the page, as a panel on the
// right edge (a sheet from the bottom on a phone); a click inside it goes one level further: a bucket's days, a day's
// segments and markets, a market's own page with the day kept, a half-hourly reading, a period's statement and days, the
// report itself. It reads what is already on the site: the day files (data/day/<date>.json), the card's own series
// (card.js `at`), financials.json and the files a home card reads; a change is put as the cards' headlines put it
// (card.js change()). It loads on the first click, with its stylesheet, so no page's first paint changes. app.js hands it
// the clicks (`vm:pick` from chart.js) and keeps its level in the address.
//
// The panel is made of the dashboard's own parts, drawn by the code and classes the pages use (inspect.css only places
// them): a card for its header (the card title, the figure in the headline style with its change, the date where a card
// prints its unit label), then cards of the forms the pages draw. A section is plain data, one of:
//   bars       the horizontal-bar form (chart.js hbar, as var.fdv and dp.tiers): { rows: [{ k, label, value, color }], unit, name }
//   table      the markets table's rows (table.js, tbl-mk): { cols, rows, open(row) -> fn | null, more: { n, on } }
//   tiles      stat tiles, two to a row: { tiles: [{ k, title, value, unit, text, label, go }] }
//   chart      the time chart at the smallest card height (card.js buildTime): { model, pick(index) -> fn | null }
//   statement  the statement table's form: { head: [label], rows: [{ label, cells, strong, rule }], link: { label, href } }

import { load, peek, frame } from './data.js';
import { fmt, fmtDate, fmtSpan, fmtMonth } from './format.js';
import { byId, PAGES, CLASSES } from './catalog.js';
import { change, figure, buildTime, tick } from './card.js';
import { Chart, markAt, colorOf } from './chart.js';
import { renderTable } from './table.js';
import { h, icon, toast, copyText } from './ui.js';
import { stylesheet, pathTo, current } from './route.js';
import {
  dayName, stampName, isStamp, segLabel, measureOf, drillSections, drillNeeds, drillHead, cardLabel,
  nextIndex, bucketSpan, daysOf, periodOf, rangeFor, deltaKind, addressOf, wanted, same,
} from './inspect-core.js';

// trusted markup, as ui.js's icons: the close cross and the link
const GLYPHS = {
  close: '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 3l6 6M9 3 3 9"/></svg>',
  link: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M6.8 9.2a2.5 2.5 0 0 0 3.5 0l2.2-2.2A2.5 2.5 0 0 0 9 3.5l-.8.8"/><path d="M9.2 6.8a2.5 2.5 0 0 0-3.5 0L3.5 9A2.5 2.5 0 0 0 7 12.5l.8-.8"/></svg>',
};
const glyph = name => { const s = h('span', { class: 'ic', 'aria-hidden': 'true' }); s.innerHTML = GLYPHS[name]; return s; };

let A = null;                 // the shell (app.js)
let root = null, body = null, said = null;
const head = {};
let stack = [];               // the levels, in the order they were opened
let back = null;              // where focus goes back to when the panel closes
let seq = 0, more = false;
let roomy = null;             // the full-width card whose plot is kept clear of the panel
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const phone = () => window.matchMedia('(max-width: 760px)').matches;
const top = () => stack[stack.length - 1] || null;
const isOpen = () => !!root && !root.hidden && stack.length > 0;
const pathOf = address => String(address || '').split('?')[0];
const MARKETS = PAGES.find(p => p.sub === 'market');

/** Start with the shell; resolves once the stylesheet is in, so the panel never shows unstyled. */
export function start(app) {
  A = app;
  const ctl = { pick, sync, refresh, address };
  app.inspector = ctl;
  return stylesheet('css/inspect.css').then(() => ctl);
}

/** The panel's place in the address while it is open: the card it is on and its level's parameters (inspect-core). */
function address() {
  if (quiet) return null;
  const lv = top();
  if (lv && lv.page === pathOf(current())) return { card: lv.card && byId(lv.card) ? lv.card : null, params: addressOf(lv) };
  // a page on its way in (a link, Back, a market from a row) that the panel has not caught up with: the address keeps
  // what it names until the page is drawn and the panel follows it (sync)
  return held();
}
function held() {
  const q = new URLSearchParams(location.search), w = wanted(q);
  if (!w) return null;
  return { card: w.card, params: addressOf({ key: w.at, by: w.by, seg: w.seg }) };
}
let quiet = false;   // true while closing writes an address without the panel

// ---------- what the page holds ----------
const cardOf = id => { const e = id ? document.querySelector(`#page [data-card="${CSS.escape(id)}"]`) : null; return e && e.__card ? e.__card : null; };
// the model a level reads: the card's, or one panel's of small multiples
function viewOf(lv, c) {
  const v = c && c.view;
  if (!v) return null;
  return v.type === 'multiples' ? ((v.panels[lv.panel || 0] || {}).model || null) : v;
}
const titleOf = (c, lv) => { if (!c) return ''; const v = c.view; return v && v.type === 'multiples' && v.panels[lv.panel || 0] ? v.panels[lv.panel || 0].title : c.title(); };
const tickerOf = (c, lv) => (c && /^market\//.test(c.entry.file || '') ? c.entry.file.slice(7) : (lv && lv.t) || null);
const frames = new WeakMap();
function frameOf(file, shape) {
  if (!file) return null;
  let m = frames.get(file);
  if (!m) frames.set(file, m = new Map());
  const k = shape || 'columnar';
  if (!m.has(k)) m.set(k, frame(file, shape));
  return m.get(k);
}
const colAt = (fr, col, key) => { const a = fr && fr.col(col), i = fr ? fr.dates.indexOf(key) : -1; return a && i >= 0 ? a[i] : null; };
const lastDay = () => { const ix = peek('day/index'); return (ix && ix.last) || ((A.meta && A.meta.data_as_of) || new Date().toISOString()).slice(0, 10); };

// The figure a card gives for one date (or reading, or period) of its file: none for a card drawn as shares of a whole
// (each part is the figure there); the headline's own part where the card plots it (a stack whose headline is one of
// its parts: pools holding a balance); the whole behind a split or a stack (or the plus side less the minus side); the
// one series; the headline's own column, unplotted (the accounts paying half of the largest accounts' card); the one
// line the chart draws in a share view (Omni's share among the venues); a report period's first line, its statement
// beneath carrying the rest; else none, as several lines (venues, segments) have no one figure.
function figureAt(c, m, key, period) {
  if (!c || !c.cfg || !m || typeof m.at !== 'function' || c.cfg.shares) return null;
  const got = m.at(key);
  if (!got) return null;
  const unit = c.cfg.unit, hd = c.entry.headline;
  const mine = hd && hd.col && got.parts.length > 1 ? got.parts.find(p => p.col === hd.col) : null;
  if (mine) return mine.value == null ? null : { value: mine.value, unit };
  if (got.total != null) return { value: got.total, unit };
  const has = got.parts.filter(p => p.value != null);
  if (got.parts.length === 1) return has.length ? { value: has[0].value, unit } : null;
  if (hd && hd.col) {
    const own = got.parts.find(p => p.col === hd.col);
    if (own) return own.value == null ? null : { value: own.value, unit };
    const v = colAt(frameOf(c.file, c.cfg.shape), hd.col, key);
    if (v != null) return { value: v, unit: hd.unit || unit };
  }
  const shown = (m.series || []).filter(s => !s.hidden), j = m.x ? m.x.findIndex(x => x.key === key && x.from === x.to) : -1;
  if (shown.length === 1 && j >= 0 && shown[0].values[j] != null) return { value: shown[0].values[j], unit: m.unit || unit };
  return period && has.length ? { value: has[0].value, unit } : null;
}

// ---------- each level: what it is about, the keys it steps through, its figure ----------
// A level is plain data (it rides in the history entry): { v, card, panel, key, from, to, by, seg, src, t, page, href }.
//   bucket  a week or a month of a daily card     day      one UTC day          reading  one half-hourly reading
//   point   one value of a monthly or weekly file period   one report period
function sourceOf(lv) {
  const c = cardOf(lv.card), m = viewOf(lv, c), t = tickerOf(c, lv);
  if (lv.v === 'day' && lv.src === 'implied') {
    const f = peek('spreads_daily'), fr = frameOf(f);
    return { title: 'Implied gross revenue', keys: fr ? fr.dates : [], fig: k => { const v = colAt(fr, 'implied', k); return v == null ? null : { value: v, unit: 'usd' }; } };
  }
  if (lv.v === 'day' && t) {
    // a market's day reads its daily file, also while its page draws half-hourly readings (7D)
    const fr = frameOf(peek(`market/${t}`)), col = c && c.cfg && c.entry.headline && c.entry.headline.col;
    return { title: titleOf(c, lv), keys: fr ? fr.dates : [], fig: k => { const v = col ? colAt(fr, col, k) : null; return v == null ? null : { value: v, unit: c.cfg.unit }; } };
  }
  if (lv.v === 'period') {
    const P = (peek('financials') || {}).periods || [];
    const fig = k => {
      const p = P.find(x => x.end === k);
      if (!p) return null;
      if (m && m.type === 'time') return figureAt(c, m, k, true);
      // the waterfall's first line, or gross revenue when no card asked
      const f = c && c.cfg && c.cfg.steps ? c.cfg.steps[0].field : 'spreads_paid';
      return p[f] == null ? null : { value: p[f], unit: 'usd' };
    };
    return { title: c ? titleOf(c, lv) : 'Gross revenue', keys: P.map(p => p.end), fig };
  }
  // a drill may name the header's figure (the TradFi share's seven-day volume share) or none (a table of venues)
  const fr = c && frameOf(c.file, c.cfg && c.cfg.shape), head = c ? drillHead(c.entry) : null;
  const fig = head === 'none' ? () => null : head && head.col ? k => { const v = colAt(fr, head.col, k); return v == null ? null : { value: v, unit: head.unit }; } : k => figureAt(c, m, k);
  // a date counts for stepping when the card has any figure there, whether or not the header prints one
  const any = k => { const got = m && typeof m.at === 'function' ? m.at(k) : null; return !!got && got.parts.some(p => p.value != null); };
  return { title: titleOf(c, lv), keys: fr ? fr.dates : [], fig, has: k => !!fig(k) || any(k) };
}

// a bucket's figure is its days' figures added up (a flow) or its last day's (a level), as its bar is
function bucketFig(lv) {
  const c = cardOf(lv.card), m = viewOf(lv, c);
  if (!c) return null;
  const figs = daysOf(lv.from, lv.to).map(d => [d, figureAt(c, m, d)]).filter(x => x[1]);
  if (!figs.length) return null;
  const sum = (c.cfg.agg || 'last') === 'sum';
  return { value: sum ? figs.reduce((a, x) => a + x[1].value, 0) : figs[figs.length - 1][1].value, unit: c.cfg.unit, days: figs, sum };
}

/** The level beside this one (dir -1 or +1): its new key (and a bucket's days), or null at either end. */
function neighbour(lv, dir) {
  if (!lv) return null;
  if (lv.v === 'bucket') {
    const m = viewOf(lv, cardOf(lv.card));
    const j = m && m.x ? m.x.findIndex(x => x.key === lv.key) : -1;
    if (j >= 0 && m.grain === lv.by) {
      const k = nextIndex(m.x.length, j, dir, i => m.series.some(s => !s.hidden && s.values[i] != null));
      return k < 0 ? null : { key: m.x[k].key, from: m.x[k].from, to: m.x[k].to };
    }
    // a range that draws other buckets now: the calendar's next week or month, while the card has days in it
    const key = lv.by === 'w' ? shiftDays(lv.key, 7 * dir) : shiftMonth(lv.key, dir);
    const [from, to] = bucketSpan(key, lv.by), nb = { ...lv, key, from, to };
    return bucketFig(nb) ? { key, from, to } : null;
  }
  const src = sourceOf(lv), i = src.keys.indexOf(lv.key);
  if (i < 0) return null;
  const k = nextIndex(src.keys.length, i, dir, j => (src.has ? src.has(src.keys[j]) : !!src.fig(src.keys[j])));
  return k < 0 ? null : { key: src.keys[k] };
}
const shiftDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const shiftMonth = (d, n) => { const t = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1 + n, 1)); return t.toISOString().slice(0, 10); };

// ---------- names ----------
// the card's own label before the date, where it says what the header's figure is (inspect-core cardLabel)
const withLabel = (c, when, fig) => { const l = fig && c ? cardLabel(c.entry.headline, c.cfg) : ''; return l ? `${l}, ${when}` : when; };
function bucketName(lv, short) {
  const whole = lv.by === 'm' && lv.from.slice(8) === '01' && lv.to === bucketSpan(lv.key, 'm')[1];
  if (whole) return fmtMonth(lv.key);
  return short ? fmtSpan(lv.from, lv.to).replace(/ \d{4}$/, '') : fmtSpan(lv.from, lv.to);
}
function periodSpan(end, short) {
  const p = ((peek('financials') || {}).periods || []).find(x => x.end === end);
  const s = p ? fmtSpan(p.start || p.end, p.end) : fmtDate(end);
  return short ? s.replace(/ \d{4}$/, '') : s;
}
function crumbName(lv, prev) {
  if (lv.v === 'bucket') return bucketName(lv, true);
  if (lv.v === 'period') return periodSpan(lv.key, true);
  if (lv.v === 'reading') return stampName(lv.key, true);
  if (lv.v === 'day' && lv.seg) return segLabel(lv.seg);
  if (lv.v === 'day' && lv.t && lv.first) return lv.t;
  if (lv.v === 'day') return dayName(lv.key, true);
  return pointName(lv);
}
function pointName(lv) {
  const m = viewOf(lv, cardOf(lv.card)), x = m && m.x ? m.x.find(p => p.key === lv.key) : null;
  return x ? x.label : fmtDate(lv.key);
}
const AGO = { bucket: lv => (lv.by === 'w' ? 'week' : 'month'), day: () => 'day', reading: () => 'reading', period: () => 'period', point: () => 'value' };

// ---------- the parts a section is drawn with ----------
// a market's cell, as the Markets table draws it (its ticker; the day file carries no name)
const mkt = t => h('div', { class: 'mkt' }, h('span', { class: 'mkt-t', text: t }));
// the Markets table's long share: the figure, with its long and short split bar before it
function longCell(v) {
  if (v == null) return '\u2014';
  const k = Math.max(0, Math.min(1, v));
  return h('span', { class: 'ls' }, h('span', { class: 'ls-bar', 'aria-hidden': 'true' }, h('i', { style: { width: `calc((100% - 1px) * ${k.toFixed(4)})` } }), h('i')), h('span', { text: fmt(v, 'pct') }));
}
const CLASS_LABEL = Object.fromEntries(CLASSES.map(([k, l]) => [k, l]));
// a column of a drill's table (inspect-core) as the Markets table draws it: the market, a figure in Geist Mono, the long
// share with its bar, a class or a label in the text face
const CELL = {
  market: v => mkt(String(v)), label: v => mkt(String(v)), class: v => CLASS_LABEL[v] || String(v || '\u2014'), day: v => (v ? fmtDate(v) : '\u2014'),
  long: longCell, usd: v => fmt(v, 'usd'), pct: v => fmt(v, 'pct'), times: v => fmt(v, 'times'), count: v => fmt(v, 'count'),
};
const TEXT = { class: 'c-txt' };
// a drill's section as the panel draws it: a table's cells and what its rows open, a tile's link
function drawn(s) {
  const opener = o => (!o ? null : o.market ? () => toMarket(o.market, top() && top().v === 'day' ? top().key : null)
    : o.period ? () => descend({ v: 'period', card: top().card, panel: top().panel, key: o.period, by: 'p' }) : null);
  if (s.kind === 'tiles') return { ...s, tiles: s.tiles.map(t => ({ ...t, go: opener(t.open) })) };
  if (s.kind !== 'table') return s;
  const all = s.cap && s.rows.length > s.cap;
  return {
    ...s, rows: all && !more ? s.rows.slice(0, s.cap) : s.rows, more: all ? { n: s.rows.length, on: more } : null,
    cols: s.cols.map(c => ({ label: c.label, sub: c.sub, num: c.num, cls: TEXT[c.type] || '', cell: r => CELL[c.type](r[c.key]) })),
    open: r => opener(r.open), rowClass: r => (r.self ? 'is-self' : ''),
  };
}
const bars = (k, title, rows, unit, name) => ({ k, kind: 'bars', title, unit, name: name || title, rows: rows.filter(r => r.value != null) });
// the days of a bucket or a period as the time chart draws them, at the smallest card height; a bar opens its day
function dayChart(k, title, days, unit, open) {
  const file = { dates: days.map(d => d[0]), v: days.map(d => d[1]) };
  if (!file.dates.length) return null;
  const cfg = { id: 'ins', form: 'time', unit, agg: 'sum', mark: 'bar', thin: false, series: [{ col: 'v', label: title, color: 'blue' }] };
  // a range of 90 days draws every day of a month as its own bar (daily bars up to 90D)
  const model = buildTime(cfg, file, { share: false, cum: false, events: false, iso: null }, { G: { range: '90d', f: {} }, events: [] });
  if (!model) return null;
  model.pick = true;
  return { k, kind: 'chart', title, model, pick: i => { const x = model.x[i]; return x ? () => open(x.key) : null; } };
}

// ---------- the views: what the header says and what sections lie beneath ----------
// The figure the header prints is a card's column; the tile that would print it again is left out (inspect-core `own`).
function ownCol(c) {
  if (!c || !c.cfg) return null;
  const s = (c.cfg.series || []).filter(x => x && x.col);
  if (s.length === 1) return s[0].col;
  if (c.entry.net) return 'net';
  return (c.entry.headline && c.entry.headline.col) || null;
}
const IMPLIED = { drill: ['implied'] };   // a day of implied gross revenue (the current period's card, a period's days)
// What a card's drills read for a date (inspect-core DRILLS): the card's own file and parts at the date, the day file
// (a daily date only; a half-hourly reading or a month has none), the files they name.
function contextOf(lv, c, m, t) {
  const day = lv.v === 'day' ? lv.key : null;
  const file = t && lv.v === 'day' ? peek(`market/${t}`) : c && c.file;
  const fr = file ? frameOf(file, t ? null : c.cfg && c.cfg.shape) : null;
  const got = m && typeof m.at === 'function' && !t ? m.at(lv.key) : null;
  const i = fr ? fr.dates.indexOf(lv.key) : -1;
  return {
    key: lv.key, day: day ? peek(`day/${day}`) || null : null, parts: got ? got.parts : [], seg: lv.seg || null,
    col: name => colAt(fr, name, lv.key),
    prevCol: name => { const a = fr && fr.col(name); for (let j = i - 1; a && j >= 0; j--) if (a[j] != null) return a[j]; return null; },
    file: name => peek(name), scope: c && c.entry.scoped ? A.scopeKey() : null, own: ownCol(c),
    unit: c && c.cfg ? c.cfg.unit : 'usd', valueName: (c && c.cfg && c.cfg.valueName) || (c && measureOf(c.entry, c.cfg) === 'oi' ? 'Open interest' : 'Volume'),
    measure: c ? measureOf(c.entry, c.cfg) : null,
  };
}
function drillView(lv, c, m, t) {
  const entry = lv.src === 'implied' ? IMPLIED : c && c.entry;
  if (!entry) return { sections: [], needs: [] };
  const needs = drillNeeds(entry).flatMap(n => (n === 'day' ? (lv.v === 'day' ? [`day/${lv.key}`] : []) : [n]));
  return { needs: t && lv.v === 'day' ? needs.concat([`market/${t}`]) : needs, sections: drillSections(entry, contextOf(lv, c, m, t)).map(drawn) };
}

// a bucket's parts, as its bar's tooltip gives them (the card's own series at the bucket), named and coloured as its legend
function bucketParts(lv, c, m) {
  const j = m && m.x ? m.x.findIndex(x => x.key === lv.key && x.from === lv.from) : -1;
  if (j < 0) return null;
  const rows = m.series.filter(s => !s.hidden && s.mark !== 'marker' && s.values[j] != null).map(s => ({ k: s.id, label: s.label, value: s.values[j], color: s.color }));
  if (rows.length < 2) return null;
  const classes = rows.every(r => CLASS_LABEL[String(r.k).split('.').pop()] && String(r.k).split('.').pop() !== 'crypto');
  const measure = measureOf(c.entry, c.cfg);
  return bars('parts', classes ? 'By asset class' : measure === 'volume' || measure === 'oi' ? 'By segment' : 'By type', rows, m.unit, c.cfg.valueName);
}

function periodSections(lv) {
  const F = peek('financials'), P = (F && F.periods) || [], i = P.findIndex(p => p.end === lv.key), p = P[i], q = P[i - 1];
  if (!p) return [];
  const out = [];
  // the statement's lines in its own order (fin.table), each with its change against the period before
  const lines = ((byId('fin.table') || {}).lines || []).filter(l => p[l.field] != null).map(l => {
    const unit = l.unit === 'bare' ? 'bps' : l.unit;
    const d = q ? change(p[l.field], q[l.field], deltaKind(null, unit)) : null;
    return { label: l.label.replace(/, bps$/, ''), strong: !!l.strong, rule: !!l.rule, cells: [fmt(p[l.field], unit), d && Number.isFinite(d.v) ? fmt(d.v, d.unit || unit, { sign: true }) : '—'] };
  });
  const link = typeof p.source_url === 'string' && /^https:\/\//.test(p.source_url) ? { label: 'Biweekly update', href: p.source_url } : null;
  if (lines.length) out.push({ k: 'lines', kind: 'statement', title: 'Operating results', head: [fmtDate(p.end), 'Change'], rows: lines, link });
  // implied gross revenue for each day of the period, each opening that day
  const S = frameOf(peek('spreads_daily'));
  if (S && p.start) {
    const days = daysOf(p.start, p.end).map(d => [d, colAt(S, 'implied', d)]).filter(x => x[1] != null);
    const ch = dayChart('days', 'Implied gross revenue, daily', days, 'usd', d => descend({ v: 'day', card: lv.card, panel: lv.panel, key: d, by: 'd', src: 'implied' }));
    if (ch) out.push(ch);
  }
  return out;
}

// The header and the sections of the top level, from what is in memory now; `needs` names the files still to come.
function viewModel() {
  const lv = top(), c = cardOf(lv.card), m = viewOf(lv, c);
  const vm = { title: '', when: '', fig: null, delta: null, ago: (AGO[lv.v] || (() => ''))(lv), sections: [], needs: [], mark: null };
  vm.crumbs = stack.length > 1 ? stack.map((x, k) => ({ k, label: crumbName(x, stack[k - 1]) })) : [];
  const deltaOf = (cur, prev, unit) => {
    if (!cur || !prev) return null;
    const d = change(cur.value, prev.value, deltaKind(c && c.entry.headline, unit));
    return d && Number.isFinite(d.v) ? { ...d, unit: d.unit || unit } : null;
  };
  if (lv.v === 'bucket') {
    const f = bucketFig(lv), nb = neighbour(lv, -1), pf = nb ? bucketFig({ ...lv, ...nb }) : null;
    vm.title = titleOf(c, lv); vm.mark = lv.from;
    vm.when = withLabel(c, bucketName(lv), f);
    if (f) {
      vm.fig = f; vm.delta = deltaOf(f, pf, f.unit);
      const parts = bucketParts(lv, c, m);
      if (parts) vm.sections.push(parts);
      // each day of the bucket as the time chart draws it, so the shape of the week or month reads; a bar opens its day
      const ch = dayChart('days', 'Days', f.days.map(([d, x]) => [d, x.value]), f.unit, d => descend({ v: 'day', card: lv.card, panel: lv.panel, key: d }));
      if (ch) vm.sections.push(ch);
    }
    return vm;
  }
  const src = sourceOf(lv), t = tickerOf(c, lv);
  vm.title = src.title;
  vm.fig = src.fig(lv.key);
  const pk = neighbour(lv, -1);
  vm.delta = deltaOf(vm.fig, pk ? src.fig(pk.key) : null, vm.fig && vm.fig.unit);
  vm.mark = lv.key;
  if (lv.v === 'period') {
    vm.when = withLabel(c, periodSpan(lv.key), vm.fig);
    vm.needs = ['financials', 'spreads_daily'];
    vm.sections = periodSections(lv);
  } else {
    // a day, a half-hourly reading or a month: what the card's drills show for it (the catalog's `drill`)
    vm.when = withLabel(lv.src === 'implied' ? null : c, lv.v === 'day' ? dayName(lv.key) : lv.v === 'reading' ? stampName(lv.key) : pointName(lv), vm.fig);
    const dv = drillView(lv, c, m, t);
    vm.needs = dv.needs.concat(lv.src === 'implied' ? ['spreads_daily'] : []);
    vm.sections = dv.sections;
  }
  return vm;
}

// ---------- the panel ----------
function iconBtn(cls, label, onclick, kid) { return h('button', { class: `icon-btn ins-${cls}`, type: 'button', 'aria-label': label, title: label, onclick }, kid); }

function build() {
  root = h('aside', { class: 'ins', role: 'dialog', 'aria-modal': 'false', 'aria-labelledby': 'ins-t', tabindex: '-1', hidden: true });
  const grip = h('div', { class: 'ins-grip', 'aria-hidden': 'true' }, h('span'));
  head.crumbs = h('nav', { class: 'ins-crumbs', 'aria-label': 'Path' });
  head.title = h('h2', { class: 'card-title', id: 'ins-t' });
  head.prev = iconBtn('prev', 'Previous', () => step(-1), icon('prev'));
  head.next = iconBtn('next', 'Next', () => step(1), icon('next'));
  head.link = iconBtn('link', 'Copy link', () => copyText(location.href).then(() => toast('Link copied')), glyph('link'));
  head.close = iconBtn('close', 'Close', () => close(), glyph('close'));
  head.hl = h('div', { class: 'hl' });
  head.when = h('div', { class: 'ins-when' });
  head.card = h('section', { class: 'card ins-card' },
    h('header', { class: 'card-head' }, h('div', { class: 'card-t' }, head.title), h('div', { class: 'card-ctl ins-ctl' }, head.prev, head.next, head.link, head.close)),
    head.hl, head.when);
  head.el = h('header', { class: 'ins-head' }, head.crumbs, head.card);
  body = h('div', { class: 'ins-body' });
  said = h('div', { class: 'sr', role: 'status', 'aria-live': 'polite' });
  root.append(grip, head.el, body, said);
  document.body.append(root);
  root.addEventListener('keydown', onKey);
  head.crumbs.addEventListener('click', e => { const b = e.target.closest && e.target.closest('button[data-k]'); if (b) up(+b.dataset.k); });
  // a bar of the panel's own time chart opens its day here, not on the page (app.js never sees it)
  root.addEventListener('vm:pick', e => {
    e.stopPropagation();
    const el = e.target.closest && e.target.closest('[data-kind="chart"]'), go = el && el.__pick ? el.__pick(e.detail.index) : null;
    if (go) go();
  });
  document.addEventListener('keydown', onDocKey, true);
  document.addEventListener('pointerdown', onOutside, true);
  window.addEventListener('scroll', placeSoon, { passive: true });
  window.addEventListener('resize', placeSoon);
  drag(grip, head.el);
}

function paint(vm, how) {
  // the path, when there is more than one level: each crumb but the last goes back to its level
  const crumbs = [];
  vm.crumbs.forEach((x, i) => {
    if (i) crumbs.push(h('span', { class: 'crumb-s', 'aria-hidden': 'true', text: '›' }));
    crumbs.push(i === vm.crumbs.length - 1 ? h('span', { 'aria-current': 'location', text: x.label }) : h('button', { class: 'crumb', type: 'button', 'data-k': String(x.k), text: x.label }));
  });
  head.crumbs.replaceChildren(...crumbs);
  head.crumbs.hidden = !crumbs.length;
  head.title.textContent = vm.title;
  // the figure in the headline style, its change in the headlines' delta style; a step ticks it to its new value
  const f = vm.fig, was = head.shown;
  head.shown = f && Number.isFinite(f.value) ? { value: f.value, unit: f.unit } : null;
  const kids = [];
  if (f) {
    kids.push(h('span', { class: 'hl-v' }, figure(fmt(f.value, f.unit))));
    const d = vm.delta;
    if (d) {
      const txt = fmt(d.v, d.unit, { sign: true }), dir = /[1-9]/.test(txt) ? (d.v > 0 ? 'up' : 'down') : 'flat';
      kids.push(h('span', { class: `hl-d ${dir}`, title: `Change versus the previous ${vm.ago}` }, dir === 'flat' ? null : icon(dir), h('span', { text: txt })));
    }
  }
  head.hl.replaceChildren(...(kids.length ? [' ', ...kids] : []));
  head.hl.hidden = !kids.length;
  if (how === 'step' && was && head.shown && was.unit === head.shown.unit && was.value !== head.shown.value) tick(kids[0], was.value, head.shown.value, f.unit);
  head.when.textContent = vm.when;
  head.when.hidden = !vm.when;
  head.prev.disabled = !neighbour(top(), -1);
  head.next.disabled = !neighbour(top(), 1);
  draw(vm.sections, how);
}

// Sections are kept by key: a step to the next day redraws each card in place, so a chart's bars ease to their new
// lengths (chart.js, short and eased; at once under reduced motion) and a tile's figure ticks to its new value.
function draw(sections, how) {
  const old = new Map([...body.children].map(el => [el.dataset.k, el]));
  const focused = document.activeElement && body.contains(document.activeElement);
  const els = sections.map(s => {
    let el = old.get(s.k);
    if (!el || el.dataset.kind !== s.kind) el = make(s);
    old.delete(s.k);
    fill(el, s, how);
    return el;
  });
  old.forEach(drop);
  body.replaceChildren(...els);
  if (focused && !body.contains(document.activeElement)) root.focus({ preventScroll: true });
}
function drop(el) { if (el.__chart) { el.__chart.dispose(); el.__chart = null; } }
function clear() { [...body.children].forEach(drop); body.replaceChildren(); }

// a card of the pages: its title in the card title style, then its body
function make(s) {
  if (s.kind === 'tiles') return h('div', { class: 'ins-tiles', 'data-k': s.k, 'data-kind': s.kind });
  const el = h('section', { class: 'card is-fit' + (s.kind === 'chart' ? ' is-sm' : ''), 'data-k': s.k, 'data-kind': s.kind },
    h('header', { class: 'card-head' }, h('div', { class: 'card-t' }, h('h3', { class: 'card-title' }))), h('div', { class: 'card-body' }));
  if (s.kind === 'bars' || s.kind === 'chart') {
    const plot = h('div', { class: 'plot' });
    el.lastChild.append(plot);
    el.__chart = new Chart(plot, { label: `${s.title}. Use the arrow keys to read values.` });
    el.__chart.bare = true;   // no date marker inside the panel; the watermark follows chart.js's rule (220 px of plot)
  }
  return el;
}

function fill(el, s, how) {
  const instant = how !== 'step' || calm();
  if (s.kind === 'tiles') { fillTiles(el, s, how); return; }
  el.querySelector('.card-title').textContent = s.title;
  const bodyEl = el.lastChild;
  if (s.kind === 'bars') {
    // the horizontal-bar form, its rows in the clicked chart's own colours, its plot as tall as its rows (card.js buildHbar)
    const n = s.rows.length, plotH = n * (n > 7 ? 30 : 40) + 12, st = bodyEl.firstChild.style;
    st.minHeight = st.height = `${plotH}px`; st.flex = '0 0 auto';
    el.__chart.render({
      type: 'hbar', cats: s.rows.map(r => r.label), values: s.rows.map(r => r.value), colors: s.rows.map(r => colorOf(r.color || 'blue')),
      unit: s.unit, name: s.name, extra: [], legend: [], plotH, fit: true,
    }, instant);
  } else if (s.kind === 'chart') {
    el.__pick = s.pick;
    el.__chart.render(s.model, instant);
  } else if (s.kind === 'table') {
    const cols = s.cols.map(c => ({ ...c }));
    const opens = s.open && s.rows.some(r => s.open(r));
    const t = renderTable({ cols, rows: s.rows, caption: s.title, rowClass: s.rowClass || null, onRow: opens ? r => { const go = s.open(r); if (go) go(); } : null });
    t.classList.add('tbl-mk');
    const kids = [h('div', { class: 'tscroll' }, t)];
    if (s.more) kids.push(h('div', { class: 'pager' }, h('button', { class: 'ctl', type: 'button', 'aria-expanded': String(!!s.more.on), text: s.more.on ? 'Show fewer' : 'Show all', onclick: () => { more = !more; show('fill'); } })));
    bodyEl.replaceChildren(...kids);
  } else if (s.kind === 'statement') {
    const headRow = h('tr', null, h('th', { scope: 'col', class: 'st-l' }), s.head.map(c => h('th', { scope: 'col', class: 'num', text: c })));
    const rows = s.rows.map(r => h('tr', { class: (r.strong ? 'is-strong' : '') + (r.rule ? ' is-rule' : '') },
      h('th', { scope: 'row', class: 'st-l', text: r.label }), r.cells.map(v => h('td', { class: 'num', text: v }))));
    if (s.link) {
      const a = h('a', { href: s.link.href, target: '_blank', rel: 'noopener noreferrer' }, h('span', { text: s.link.label }), icon('ext'));
      const tr = h('tr', { class: 'is-link is-rule' }, h('th', { scope: 'row', class: 'st-l' }, a), h('td', { class: 'num', colspan: String(s.head.length) }));
      tr.addEventListener('click', e => { if (e.target !== a && !a.contains(e.target)) a.click(); });
      rows.push(tr);
    }
    bodyEl.replaceChildren(h('div', { class: 'tscroll hscroll' }, h('table', { class: 'tbl st' }, h('caption', { class: 'sr', text: s.title }), h('thead', null, headRow), h('tbody', null, rows))));
  }
}

// stat tiles at the pages' tile size: the title, the figure, then its basis on one line; a tile that names a card opens it
function fillTiles(el, s, how) {
  const was = new Map([...el.children].map(t => [t.dataset.k, t.__shown]));
  el.replaceChildren(...s.tiles.map(t => {
    const v = h('span', { class: 'hl-v' }, figure(t.text || fmt(t.value, t.unit)));
    const e = h('section', { class: 'card is-stat' + (t.go ? ' is-pointer' : ''), 'data-k': t.k },
      h('header', { class: 'card-head' }, h('div', { class: 'card-t' }, h('h3', { class: 'card-title', text: t.title }))),
      h('div', { class: 'hl' }, ' ', v, h('span', { class: 'hl-sub' }, h('span', { class: 'hl-l', text: t.label || '' }))));
    e.__shown = Number.isFinite(t.value) ? t.value : null;
    if (t.go) {
      e.tabIndex = 0;
      e.setAttribute('role', 'link');
      e.addEventListener('click', t.go);
      e.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); t.go(); } });
    }
    const w = was.get(t.k);
    if (how === 'step' && w != null && e.__shown != null && w !== e.__shown) requestAnimationFrame(() => tick(v, w, e.__shown, t.unit));
    return e;
  }));
}

// ---------- showing a level ----------
/** Paint the top level. `how`: 'open', 'down' or 'up' (a new level), 'step' (the next bar), 'swap' (another subject).
 *  `push`: true writes a new history entry, false replaces the current one, undefined leaves the address alone (it was
 *  read from it). */
async function show(how, push) {
  const s = ++seq;
  if (!root) build();
  // closed, or still sliding out: it opens afresh
  const opening = root.hidden || root.dataset.closing === '1';
  if (push !== undefined) {
    const lv = top();
    lv.page = pathOf(current());
    lv.href = A.here();
    A.write({ vmi: stack.map(x => ({ ...x })) }, push);
  }
  if (opening) {
    if (root.hidden) back = document.activeElement;
    root.getAnimations().forEach(a => a.cancel());
    delete root.dataset.closing;
    root.style.transform = '';
    root.classList.remove('is-tall');
    root.hidden = false;
  }
  place();
  let vm = viewModel();
  paint(vm, how);
  markAt(vm.mark);
  room();
  if (opening) enter();
  else if (how === 'down' || how === 'up' || how === 'swap') slide(how === 'up' ? -1 : 1);
  // focus moves into the panel (a labelled dialog, so a screen reader names it) when it opens or changes level
  if (opening || how === 'down' || how === 'up') root.focus({ preventScroll: true });
  // the files it still needs, read again once they are in
  for (let k = 0; k < 2 && vm.needs.some(n => peek(n) === undefined); k++) {
    root.classList.add('is-busy');
    await Promise.all(vm.needs.map(n => load(n)));
    if (s !== seq || !top()) return;
    root.classList.remove('is-busy');
    vm = viewModel();
    paint(vm, 'fill');
    markAt(vm.mark);
  }
  said.textContent = [vm.title, vm.when, vm.fig ? fmt(vm.fig.value, vm.fig.unit) : ''].filter(Boolean).join(', ');
  // the days either side, so a step lands at once
  const lv = top();
  if (lv.v === 'day' && !tickerOf(cardOf(lv.card), lv)) [-1, 1].forEach(d => { const nb = neighbour(lv, d); if (nb) load(`day/${nb.key}`); });
}

// On a wide screen the panel hangs under the page's stuck header (title, as-of time, Range, tabs), so the page's own
// controls stay in reach; its top follows the header as the header tucks away on scroll. A phone's sheet sits at the bottom.
let placing = 0;
function place() {
  if (!root || root.hidden) return;
  if (phone()) { root.style.top = ''; return; }
  const sub = document.getElementById('subhead'), hd = document.getElementById('head'), el = sub && !sub.hidden ? sub : hd;
  root.style.top = `${Math.max(0, Math.round(el ? el.getBoundingClientRect().bottom : 0))}px`;
}
const placeSoon = () => { if (!placing) placing = requestAnimationFrame(() => { placing = 0; place(); room(); }); };

// A full-width chart the panel is open on keeps its plot clear of the panel, so the clicked bar and every bar beside it
// stay in view: the card's body (its plot) ends 16 px before the panel's edge and the chart draws again at that width.
// The card keeps its place and its height; nothing else on the page changes. On a phone the sheet is below the chart.
function room() {
  const lv = top(), c = isOpen() && lv && lv.page === pathOf(current()) ? cardOf(lv.card) : null;
  const el = c && !phone() && (c.chart || (c.charts && c.charts.length)) ? c.el : null;
  let px = 0;
  if (el) {
    const r = el.getBoundingClientRect(), edge = window.innerWidth - root.offsetWidth;
    // only a card the panel would cut into across most of its width: a full-width one
    if (r.right > edge && edge - r.left >= 480) px = Math.ceil(r.right - edge + 16);
  }
  if (roomy && (roomy !== el || !px)) { roomy.classList.remove('ins-room'); roomy.style.removeProperty('--ins-room'); roomy = null; }
  if (el && px) { el.style.setProperty('--ins-room', `${px}px`); el.classList.add('ins-room'); roomy = el; }
}

function enter() {
  if (calm()) return;
  const k = phone() ? [{ transform: 'translateY(100%)' }, { transform: 'none' }] : [{ transform: 'translateX(24px)', opacity: 0 }, { transform: 'none', opacity: 1 }];
  root.animate(k, { duration: phone() ? 240 : 180, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
}
function slide(dir) {
  if (calm()) return;
  const k = [{ transform: `translateX(${8 * dir}px)`, opacity: 0 }, { transform: 'none', opacity: 1 }], t = { duration: 180, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' };
  head.card.animate(k, t); body.animate(k, t);
}

/** Close the panel: the marker goes, focus returns to where it came from, and the address drops the level (a new
 *  history entry, so Back opens it again). */
function close({ write = true, from = 0 } = {}) {
  if (!root || root.hidden) { stack = []; markAt(null); room(); return; }
  seq++;
  stack = [];
  markAt(null);
  room();
  if (write) { quiet = true; A.write(null, true); quiet = false; }
  const done = () => { root.hidden = true; delete root.dataset.closing; root.style.transform = ''; root.classList.remove('is-busy'); clear(); };
  if (calm()) done();
  else {
    root.dataset.closing = '1';
    const k = phone() ? [{ transform: `translateY(${from}px)` }, { transform: 'translateY(100%)' }] : [{ transform: 'none', opacity: 1 }, { transform: 'translateX(24px)', opacity: 0 }];
    root.animate(k, { duration: 160, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', fill: 'forwards' }).onfinish = () => { if (!stack.length) done(); };
  }
  if (back && back.isConnected && back !== document.body) back.focus({ preventScroll: true });
  back = null;
}

// ---------- moving through levels ----------
// a click on a chart: the level it opens, inside the one on screen (a day of the bucket, a reading of the day) or a new path
function pick(d, target) {
  const chart = d && d.chart, m = chart && chart.model, el = target && target.closest && target.closest('[data-card]'), c = el && el.__card;
  if (!m || !c) return;
  const id = el.dataset.card, k = c.charts && c.charts.length ? c.charts.indexOf(chart) : -1, panel = k >= 0 ? k : null;
  let lv;
  if (m.type === 'waterfall') lv = { v: 'period', card: id, key: m.period, by: 'p' };
  else {
    const x = m.x && m.x[d.index];
    if (!x) return;
    const g = (frameOf(c.file, c.cfg && c.cfg.shape) || {}).grain || m.grain;
    if (g === 'p') lv = { v: 'period', card: id, panel, key: x.key };
    else if (g === 'i' || isStamp(x.key)) lv = { v: 'reading', card: id, panel, key: x.key };
    else if (g === 'd' && x.from !== x.to && !m.cat) lv = { v: 'bucket', card: id, panel, key: x.key, from: x.from, to: x.to, by: m.grain === 'm' ? 'm' : 'w' };
    else if (g === 'd') lv = { v: 'day', card: id, panel, key: x.key };
    else lv = { v: 'point', card: id, panel, key: x.key };
  }
  const t = tickerOf(c, null);
  if (t) lv.t = t;
  const cur = top(), here = pathOf(current());
  if (isOpen() && cur.page === here && inside(cur, lv)) { stack.push(lv); show('down', true); reveal(target.closest('.plot')); return; }
  if (isOpen() && cur.v === lv.v && cur.card === lv.card && cur.key === lv.key && !cur.seg && stack.length === 1) return;
  const opening = !isOpen();
  stack = [lv];
  more = false;
  show(opening ? 'open' : 'swap', true);
  reveal(target.closest('.plot'));
}
function inside(a, b) {
  const day = String(b.key).slice(0, 10);
  if (a.v === 'bucket') return (b.v === 'day' || b.v === 'point') && a.from <= day && day <= a.to;
  if (a.v === 'day') return b.v === 'reading' && day === a.key;
  if (a.v === 'period') {
    if (b.v !== 'day') return false;
    const p = ((peek('financials') || {}).periods || []).find(x => x.end === a.key);
    return !!p && (p.start || p.end) <= day && day <= p.end;
  }
  return false;
}

function descend(lv) { stack.push(lv); show('down', true); }

// a crumb: back to that level (on another page, back to that page)
function up(k) {
  const lv = stack[k];
  if (!lv || k >= stack.length - 1) return;
  if (lv.page && lv.page !== pathOf(current())) { A.go(lv.href, { vmi: stack.slice(0, k + 1).map(x => ({ ...x })) }); return; }
  stack = stack.slice(0, k + 1);
  show('up', true);
}

function step(dir) {
  const lv = top(), nb = neighbour(lv, dir);
  if (!nb) return;
  Object.assign(lv, nb);
  // the levels beneath it that hold its day follow it: the day behind a segment, the bucket or the period around a day
  const day = String(lv.key).slice(0, 10);
  for (let k = stack.length - 2; k >= 0; k--) {
    const p = stack[k];
    if (p.page !== lv.page) break;
    if (p.v === 'day' && (p.card === lv.card || lv.v === 'reading')) p.key = day;
    else if (p.v === 'bucket' && !(p.from <= day && day <= p.to)) {
      const m = viewOf(p, cardOf(p.card)), x = m && m.x ? m.x.find(q => q.from <= day && day <= q.to) : null;
      const [from, to] = x ? [x.from, x.to] : bucketSpan(p.by === 'w' ? weekOf(day) : day.slice(0, 8) + '01', p.by);
      Object.assign(p, { key: x ? x.key : p.by === 'w' ? weekOf(day) : day.slice(0, 8) + '01', from, to });
    } else if (p.v === 'period') {
      const P = (peek('financials') || {}).periods || [], i = periodOf(P, day);
      if (i >= 0) p.key = P[i].end;
    }
  }
  show('step', false);
}
const weekOf = d => { const n = Date.parse(d + 'T00:00:00Z') / 864e5; return new Date((n - ((new Date(n * 864e5).getUTCDay() + 6) % 7)) * 864e5).toISOString().slice(0, 10); };

// a market from a row: its page, with the day kept and a range that shows it
function toMarket(ticker, day) {
  if (!MARKETS) return;
  const q = new URLSearchParams();
  if (day) { const r = rangeFor(day, (A.meta && A.meta.data_as_of ? A.meta.data_as_of : lastDay()).slice(0, 10)); if (r !== (MARKETS.subRange || '7d')) q.set('range', r); q.set('at', day); }
  const page = pathTo(`${MARKETS.id}/${encodeURIComponent(ticker)}`), href = page + (q.toString() ? `?${q}` : '');
  const trail = day ? stack.map(x => ({ ...x })).concat([{ v: 'day', card: 'mk.market.volume', key: day, t: ticker, first: true, page, href }]) : null;
  A.go(href, trail ? { vmi: trail } : null);
}

// ---------- the address ----------
/** Open, move or close the panel as the address says (a link, Back, Forward, a new page). */
function sync() {
  const q = new URLSearchParams(location.search);
  const w = wanted(q);
  if (!w) { if (isOpen()) close({ write: false }); return; }
  const st = history.state && Array.isArray(history.state.vmi) ? history.state.vmi : null;
  const lastOf = st && st[st.length - 1];
  const next = st && st.length && same(lastOf, w, lastOf.card && byId(lastOf.card) ? lastOf.card : null) ? st.map(x => ({ ...x })) : derive(w);
  if (!next || !next.length) { if (isOpen()) close({ write: false }); return; }
  const here = current(), page = pathOf(here);
  next.forEach(x => { if (!x.page) { x.page = page; x.href = here; } });
  const opening = !isOpen(), cur = top(), nt = next[next.length - 1];
  const how = opening ? 'open' : cur && cur.v === nt.v && cur.card === nt.card && cur.seg === nt.seg && stack.length === next.length ? 'step' : stack.length > next.length ? 'up' : 'down';
  stack = next;
  show(how);
}

// the levels an address names, with the path that leads to them where the card shows it (a bucket around a day)
function derive(w) {
  const at = pathOf(current()), pre = MARKETS ? pathTo(`${MARKETS.id}/`) : null;
  if (pre && at.startsWith(pre) && at.length > pre.length) {
    const t = decodeURIComponent(at.slice(pre.length));
    return isStamp(w.at) ? [{ v: 'reading', card: 'mk.market.volume', key: w.at, t }] : [{ v: 'day', card: 'mk.market.volume', key: w.at, t }];
  }
  const c = w.card ? cardOf(w.card) : null, m = c ? viewOf({}, c) : null;
  const g = c ? ((frameOf(c.file, c.cfg && c.cfg.shape) || {}).grain || (m && m.grain)) : null;
  const periodAround = (card, day) => { const P = (peek('financials') || {}).periods || [], i = periodOf(P, day); return i >= 0 ? { v: 'period', card, key: P[i].end, by: card && g === 'p' ? undefined : 'p' } : null; };
  if (w.by === 'p') return [{ v: 'period', card: w.card && c ? w.card : null, key: w.at, by: c && g === 'p' ? undefined : 'p' }];
  if (w.by === 'd') return [periodAround(c ? w.card : null, w.at), { v: 'day', card: c ? w.card : null, key: w.at, by: 'd', src: 'implied' }].filter(Boolean);
  if (!c) return null;
  if (w.by === 'w' || w.by === 'm') {
    const x = m && m.x ? m.x.find(p => p.key === w.at) : null, [from, to] = x ? [x.from, x.to] : bucketSpan(w.at, w.by);
    return [{ v: 'bucket', card: w.card, key: w.at, from, to, by: w.by }];
  }
  if (g === 'p') return [{ v: 'period', card: w.card, key: w.at }];
  if (isStamp(w.at)) return [{ v: 'reading', card: w.card, key: w.at }];
  if (g === 'm' || g === 'wk') return [{ v: 'point', card: w.card, key: w.at }];
  const day = { v: 'day', card: w.card, key: w.at };
  const x = m && m.x && (m.grain === 'w' || m.grain === 'm') ? m.x.find(p => p.from <= w.at && w.at <= p.to && p.from !== p.to) : null;
  const base = x ? [{ v: 'bucket', card: w.card, key: x.key, from: x.from, to: x.to, by: m.grain }, day] : [day];
  return w.seg ? base.concat([{ ...day, seg: w.seg }]) : base;
}

/** The cards were drawn again (another range or tab): read them again, in place. */
function refresh() {
  if (!isOpen()) return;
  if (top().card && !cardOf(top().card) && !top().t) { close(); return; }
  show('fill');
}

// ---------- keys, a tap outside, the sheet's handle ----------
function onKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
  // a chart in the panel that has focus moves its own crosshair with the arrows
  if (e.defaultPrevented) return;
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) { e.preventDefault(); step(e.key === 'ArrowLeft' ? -1 : 1); }
}
function onDocKey(e) {
  if (!isOpen() || root.contains(e.target)) return;
  const html = document.documentElement;
  if (e.key === 'Escape' && !document.querySelector('#layer .pop') && !html.classList.contains('qs-open') && !html.classList.contains('rail-open')) { close(); return; }
  // the arrows step from anywhere that has none of its own
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && (e.target === document.body || e.target === html)) { e.preventDefault(); step(e.key === 'ArrowLeft' ? -1 : 1); }
}
// on a phone a tap outside the sheet closes it, except on a chart, whose tap opens its own level
function onOutside(e) {
  if (!isOpen() || !phone() || root.contains(e.target)) return;
  if (e.target.closest && e.target.closest('.plot, #layer, .qs, .toast')) return;
  close();
}
// The sheet opens at about half the height, so the chart it came from stays in view above it; dragged up by its handle
// or header it takes up to 80%, dragged down it goes back to half, and from half it closes (past a short distance or a
// flick). It follows the finger downward only.
function drag(...els) {
  let y0 = null, t0 = 0, dy = 0, id = null;
  const settle = () => { root.style.transform = ''; if (dy > 0 && !calm()) root.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 160, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }); };
  const end = () => {
    if (y0 == null) return;
    const v = dy / Math.max(1, performance.now() - t0), tall = root.classList.contains('is-tall');
    y0 = null;
    if (dy < -24) { root.classList.add('is-tall'); settle(); }
    else if (tall && dy > 64) { root.classList.remove('is-tall'); settle(); }
    else if (!tall && (dy > 96 || v > 0.6)) close({ from: dy });
    else settle();
    dy = 0;
  };
  els.forEach(el => {
    el.addEventListener('pointerdown', e => {
      if (!phone() || e.button > 0 || (e.target.closest && e.target.closest('button, a'))) return;
      y0 = e.clientY; t0 = performance.now(); dy = 0; id = e.pointerId;
      el.setPointerCapture(id);
    });
    el.addEventListener('pointermove', e => {
      if (y0 == null || e.pointerId !== id) return;
      dy = e.clientY - y0;
      root.style.transform = dy > 0 ? `translateY(${dy}px)` : '';
    });
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  });
}

// On a phone, the plot a tap came from is brought into the room above the sheet (between the stuck bars and the sheet),
// so its marker stays in sight while the reader steps.
function reveal(plot) {
  if (!plot || !plot.isConnected || !phone()) return;
  const cs = getComputedStyle(document.documentElement), r = plot.getBoundingClientRect();
  const above = (parseFloat(cs.getPropertyValue('--fx-h')) || 0) + (parseFloat(cs.getPropertyValue('--head-h')) || 0) + 8;
  // the sheet's height once its rows are in (they may still be on their way): its own limit
  const below = window.innerHeight - Math.max(root.offsetHeight, parseFloat(getComputedStyle(root).maxHeight) || 0) - 8;
  if (r.top >= above && r.bottom <= below) return;
  const dy = r.bottom > below && r.top - (r.bottom - below) >= above ? r.bottom - below : r.top - above;
  window.scrollBy({ top: dy, behavior: calm() ? 'auto' : 'smooth' });
}

// for QA scripts: what the panel shows
window.__vm = Object.assign(window.__vm || {}, { inspect: () => (isOpen() ? { levels: stack.map(x => ({ ...x })), title: head.title.textContent, when: head.when.textContent, sections: [...body.children].map(e => e.dataset.k) } : null) });
