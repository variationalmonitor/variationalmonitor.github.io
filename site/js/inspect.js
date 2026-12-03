// The inspector: a click on a bar, a point or a period opens a panel beside the page (a sheet from the bottom on a
// phone) that answers what the chart cannot: what moved the point, and what is inside it. It never prints a figure the
// card, its tooltip or its headline already gives for the point; only its header repeats the point's own figure, to
// say what was clicked. A point with nothing inside it that we publish has no panel (inspect-core.js DRILLS).
//
// It is made of the dashboard's own parts, drawn by the code and classes the pages use (inspect.css only places them):
// a card for its header (the card title, the figure with its change against what the point is put against, the
// Versus control for a day, the date, the day's listings), then cards of the forms the pages draw. A section is plain
// data, one of:
//   bars       the horizontal-bar form (chart.js hbar), diverging from zero for a change: { rows, unit, name, sign }
//   table      the markets table's rows (table.js, tbl-mk), sortable: { cols, rows, sort, open(row), more }
//   tiles      stat tiles, two to a row: { tiles: [{ k, title, value, unit, text, label, delta }] }
//   chart      the time chart at the smallest card height (card.js buildTime): { model }
//   map        the Markets page's market map of the point (treemap.js, as mk.map): { rows, size, span }
// It reads what is already on the site: the day files (data/day/<date>.json, every market of the day) and the month
// files (data/month/<YYYY-MM>.json, a whole month's markets added up), the card's own
// file and model (card.js `at`), financials.json and the files a drill names. It loads on the first click, with its
// stylesheet, so no page's first paint changes; app.js hands it the clicks (`vm:pick`, chart.js) and keeps its level in
// the address.

import { load, peek, frame } from './data.js';
import { fmt, fmtDate, fmtSpan, fmtMonth, dayNum, isoDay } from './format.js';
import { byId, PAGES, CLASSES } from './catalog.js';
import { change, figure, buildTime, tick } from './card.js';
import { Chart, markAt, colorOf } from './chart.js';
import { renderTable } from './table.js';
import { h, icon, toast, copyText, menu } from './ui.js';
import { stylesheet, pathTo, current } from './route.js';
import {
  dayName, cardLabel, drillSections, drillNeeds, drillHead, drillsOf, drillSegs, drillDays, listingsOf, nextIndex, bucketSpan, bucketBefore, daysOf, periodOf,
  rangeFor, deltaKind, addressOf, wanted, same, dayMarkets, monthMarkets, pointMarkets, historyTiles, buckets, weekOf, versusDefault,
  versusOptions, versusDay, VERSUS,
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
let stack = [];               // the level on screen (one: a panel opens nothing beneath it), as the history entry keeps it
let back = null;              // where focus goes back to when the panel closes
let seq = 0, more = false;
const sorts = new Map();      // each table's sort while the panel is open on its card
let roomy = null;             // the full-width card whose plot is kept clear of the panel
let TREE = null;              // treemap.js's model builder (the market map), loaded with the first map a panel draws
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
  if (lv && lv.page === pathOf(current())) return { card: lv.card && byId(lv.card) ? lv.card : null, params: addressOf({ ...lv, vs: vsOf(lv) }) };
  // a page on its way in (a link, Back) that the panel has not caught up with: the address keeps what it names until
  // the page is drawn and the panel follows it (sync)
  return held();
}
function held() {
  const w = wanted(new URLSearchParams(location.search));
  return w ? { card: w.card, params: addressOf({ v: w.by ? 'bucket' : 'day', key: w.at, by: w.by, vs: w.vs }) } : null;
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
const dayIndex = () => peek('day/index') || null;
const lastDay = () => { const ix = dayIndex(); return (ix && ix.last) || ((A.meta && A.meta.data_as_of) || new Date().toISOString()).slice(0, 10); };
const aggOf = c => (c && c.cfg && c.cfg.agg) || 'last';
const vsOf = lv => (lv && lv.v === 'day' ? lv.vs || versusDefault(byId(lv.card)) : null);

// The figure a card gives for one date (or period) of its file: none for a card drawn as shares of a whole (each part is
// the figure there); the headline's own part where the card plots it (a stack whose headline is one of its parts); the
// whole behind a split or a stack (or the plus side less the minus side); the one series; the headline's own column,
// unplotted; the one line the chart draws in a share view (Omni's share among the venues); a report period's first
// line; else none, as several lines (venues, segments) have no one figure.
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
    const v = colAt(frameOf(c.file, c.cfg.shape), hd.col, key);
    if (v != null) return { value: v, unit: hd.unit || unit };
  }
  const shown = (m.series || []).filter(s => !s.hidden), j = m.x ? m.x.findIndex(x => x.key === key && x.from === x.to) : -1;
  if (shown.length === 1 && j >= 0 && shown[0].values[j] != null) return { value: shown[0].values[j], unit: m.unit || unit };
  return period && has.length ? { value: has[0].value, unit } : null;
}

// ---------- each level: what it is about, the keys it steps through, its figure ----------
// A level is plain data (it rides in the history entry): { v, card, panel, key, from, to, by, vs, page, href }.
//   day     one UTC day of a daily card        bucket  a week or a month of a daily card
//   period  one report period                  point   one value of a monthly or weekly file
function sourceOf(lv) {
  const c = cardOf(lv.card), m = viewOf(lv, c);
  if (lv.v === 'period') {
    const P = (peek('financials') || {}).periods || [];
    const fig = k => {
      const p = P.find(x => x.end === k);
      if (!p) return null;
      if (m && m.type === 'time') return figureAt(c, m, k, true);
      // the waterfall's first line
      const f = c && c.cfg && c.cfg.steps ? c.cfg.steps[0].field : 'spreads_paid';
      return p[f] == null ? null : { value: p[f], unit: 'usd' };
    };
    return { title: titleOf(c, lv), keys: P.map(p => p.end), fig };
  }
  // a drill may name the header's figure (the TradFi share's seven-day volume share, TradFi volume behind its classes)
  // or none (several venues' lines, two counts of markets)
  const fr = c && frameOf(c.file, c.cfg && c.cfg.shape), hd = c ? drillHead(c.entry) : null;
  const fig = hd === 'none' ? () => null
    : hd === 'parts' ? k => { const got = m && typeof m.at === 'function' ? m.at(k) : null, vs = got ? got.parts.map(p => p.value).filter(v => v != null) : []; return vs.length ? { value: vs.reduce((a, v) => a + v, 0), unit: 'usd' } : null; }
    : hd && hd.col ? k => { const v = colAt(fr, hd.col, k); return v == null ? null : { value: v, unit: hd.unit }; }
    : k => figureAt(c, m, k);
  // a date counts for stepping when the card has any figure there, whether or not the header prints one
  const any = k => { const got = m && typeof m.at === 'function' ? m.at(k) : null; return !!got && got.parts.some(p => p.value != null); };
  return { title: titleOf(c, lv), keys: fr ? fr.dates : [], fig, has: k => !!fig(k) || any(k) };
}

// a bucket's figure is its days' figures added up (a flow) or its last day's (a level), as its bar is
function bucketFig(lv) {
  const c = cardOf(lv.card);
  if (!c) return null;
  const src = sourceOf({ ...lv, v: 'day' });
  const figs = daysOf(lv.from, lv.to).map(d => src.fig(d)).filter(Boolean);
  if (!figs.length) return null;
  return aggOf(c) === 'sum' ? { value: figs.reduce((a, x) => a + x.value, 0), unit: figs[0].unit } : figs[figs.length - 1];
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
    const [from, to] = bucketSpan(key, lv.by);
    return bucketFig({ ...lv, key, from, to }) ? { key, from, to } : null;
  }
  const src = sourceOf(lv), i = src.keys.indexOf(lv.key);
  if (i < 0) return null;
  const k = nextIndex(src.keys.length, i, dir, j => (src.has ? src.has(src.keys[j]) : !!src.fig(src.keys[j])));
  return k < 0 ? null : { key: src.keys[k] };
}
const shiftDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const shiftMonth = (d, n) => { const t = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1 + n, 1)); return t.toISOString().slice(0, 10); };

// What a level is put against: a day, the day its Versus names (a week earlier, or the day before); a week or a month,
// the one before it; a period or a month of a monthly file, the one before it in the file.
function compareOf(lv) {
  if (lv.v === 'day') return { ...lv, key: versusDay(lv.key, vsOf(lv)) };
  if (lv.v === 'bucket') return { ...lv, ...bucketBefore(lv.key, lv.by) };
  const src = sourceOf(lv), i = src.keys.indexOf(lv.key);
  return i > 0 ? { ...lv, key: src.keys[i - 1] } : null;
}
const figOf = lv => (!lv ? null : lv.v === 'bucket' ? bucketFig(lv) : sourceOf(lv).fig(lv.key));

// A column of the card's file at a level: a bucket's days added up (a flow) or its last day's (a level).
function colOf(lv, name) {
  if (!lv) return null;
  const c = cardOf(lv.card), fr = c && frameOf(c.file, c.cfg && c.cfg.shape);
  if (lv.v !== 'bucket') return colAt(fr, name, lv.key);
  const vs = daysOf(lv.from, lv.to).map(d => colAt(fr, name, d)).filter(v => v != null);
  return !vs.length ? null : aggOf(c) === 'sum' ? vs.reduce((a, v) => a + v, 0) : vs[vs.length - 1];
}

// The point in its own history (inspect-core historyTiles): every day's figure, or every week's, month's or period's,
// read once per card model.
const histories = new WeakMap();
function historyOf(lv, c, m, fig) {
  if (!fig || !m) return null;
  let memo = histories.get(m);
  if (!memo) histories.set(m, memo = new Map());
  const grain = lv.v === 'day' ? 'd' : lv.v === 'bucket' ? lv.by : lv.v === 'period' ? 'p' : (frameOf(c.file, c.cfg && c.cfg.shape) || {}).grain === 'wk' ? 'w' : 'm';
  const k = `${lv.v}:${grain}`;
  if (!memo.has(k)) {
    const src = sourceOf(lv.v === 'bucket' ? { ...lv, v: 'day' } : lv), vals = src.keys.map(x => { const f = src.fig(x); return f ? f.value : null; });
    memo.set(k, lv.v === 'bucket' ? buckets(src.keys, vals, lv.by, aggOf(c) === 'sum') : { keys: src.keys, values: vals });
  }
  const s = memo.get(k), key = lv.v === 'bucket' ? (lv.by === 'w' ? weekOf(lv.key) : lv.key.slice(0, 8) + '01') : lv.key;
  return historyTiles(s.values, s.keys.indexOf(key), grain, fig.unit);
}

// The markets of a level and of what it is put against (inspect-core pointMarkets), and the files they need: a day's
// file; a whole month of a flow, its month file (data/month, its days added up by the build); another week or month of
// a flow, its days; a level's last day; for a card of a trailing span (TradFi share's seven days), the days of that
// span ending on the point. Only days that have markets are asked for.
function marketsOf(lv, cmp, c) {
  const ix = dayIndex();
  if (!ix) return { files: ['day/index'], cur: null, cmp: null };
  const sum = aggOf(c) === 'sum', from = ix.markets_from || ix.first, span = drillDays(c.entry);
  const ok = d => d >= from && d <= ix.last;
  const one = l => {
    if (!l) return { files: [], rows: null };
    if (span) {
      const end = l.v === 'day' ? l.key : (l.to < ix.last ? l.to : ix.last), use = daysOf(isoDay(dayNum(end) - span + 1), end);
      return use.every(ok) ? { files: use.map(d => `day/${d}`), rows: pointMarkets(use.map(d => peek(`day/${d}`)), true) } : { files: [], rows: null };
    }
    if (l.v === 'day') return ok(l.key) ? { files: [`day/${l.key}`], rows: dayMarkets(peek(`day/${l.key}`)) } : { files: [], rows: null };
    const ds = daysOf(l.from, l.to < ix.last ? l.to : ix.last), use = sum ? ds : ds.slice(-1);
    if (!use.length || !use.every(ok)) return { files: [], rows: null };
    const whole = sum && l.by === 'm' && l.from === l.key && l.to === bucketSpan(l.key, 'm')[1] && l.to <= ix.last, mf = whole ? peek(`month/${l.key.slice(0, 7)}`) : null;
    if (whole && mf !== null) return { files: [`month/${l.key.slice(0, 7)}`], rows: monthMarkets(mf) };
    return { files: use.map(d => `day/${d}`), rows: pointMarkets(use.map(d => peek(`day/${d}`)), sum) };
  };
  const a = one(lv), b = one(cmp);
  return { files: a.files.concat(b.files), cur: a.rows, cmp: b.rows };
}

// ---------- names ----------
// the card's own label before the date, where it says what the header's figure is (inspect-core cardLabel)
const withLabel = (c, when, fig) => { const l = fig && c ? cardLabel(c.entry.headline, c.cfg) : ''; return l ? `${l}, ${when}` : when; };
function bucketName(lv) {
  const whole = lv.by === 'm' && lv.from.slice(8) === '01' && lv.to === bucketSpan(lv.key, 'm')[1];
  return whole ? fmtMonth(lv.key) : fmtSpan(lv.from, lv.to);
}
function periodSpan(end) {
  const p = ((peek('financials') || {}).periods || []).find(x => x.end === end);
  return p ? fmtSpan(p.start || p.end, p.end) : fmtDate(end);
}
function pointName(lv) {
  const m = viewOf(lv, cardOf(lv.card)), x = m && m.x ? m.x.find(p => p.key === lv.key) : null;
  return x ? x.label : fmtDate(lv.key);
}
const AGO = { bucket: lv => (lv.by === 'w' ? 'the week before' : 'the month before'), period: () => 'the period before', point: () => 'the one before',
  day: lv => (vsOf(lv) === 'd' ? 'the day before' : 'the same day a week earlier') };

// ---------- the parts a section is drawn with ----------
// a market's cell, as the Markets table draws it: its ticker, and the class beneath it on a TradFi card
const mkt = (t, sub) => h('div', { class: 'mkt' }, h('span', { class: 'mkt-t', text: t }), sub ? h('span', { class: 'mkt-n', text: sub }) : null);
// the Markets table's long share: the figure, with its long and short split bar before it
function longCell(v) {
  if (v == null) return '—';
  const k = Math.max(0, Math.min(1, v));
  return h('span', { class: 'ls' }, h('span', { class: 'ls-bar', 'aria-hidden': 'true' }, h('i', { style: { width: `calc((100% - 1px) * ${k.toFixed(4)})` } }), h('i')), h('span', { text: fmt(v, 'pct') }));
}
const CLASS_LABEL = Object.fromEntries(CLASSES.map(([k, l]) => [k, l]));
// a column of a drill's table (inspect-core) as the Markets table draws it: the market, a figure in Geist Mono, the long
// share with its bar, a class or a label in the text face, a change with its sign
const CELL = {
  market: (v, r) => mkt(String(v), r.sub), label: v => mkt(String(v)), class: v => CLASS_LABEL[v] || String(v || '—'), day: v => (v ? fmtDate(v) : '—'),
  long: longCell, usd: v => fmt(v, 'usd'), pct: v => fmt(v, 'pct'), times: v => fmt(v, 'times'), count: v => fmt(v, 'count'),
  chg: v => (v == null ? '—' : fmt(v, 'usd', { sign: true })),
  // a day's price: the close, and beneath it in the class line's muted style the day's change in percent
  price: (v, r) => (r.pxClose == null ? '—' : h('div', { class: 'mkt px' }, h('span', { text: fmt(r.pxClose, 'mark') }), r.pxChg == null ? null : h('span', { class: 'mkt-n', text: fmt(r.pxChg, 'pct', { sign: true }) }))),
  mark: v => (v == null ? '—' : fmt(v, 'mark')), pctchg: v => (v == null ? '—' : fmt(v, 'pct', { sign: true })),
};
const TEXT = { class: 'c-txt' };
// the change a tile carries ([its figure, the figure it is put against]), put as the headlines put it
function deltaOf(cur, prev, kind, unit) {
  if (cur == null || prev == null) return null;
  const d = change(cur, prev, kind);
  return d && Number.isFinite(d.v) ? { ...d, unit: d.unit || unit } : null;
}
// a drill's section as the panel draws it: a table's sorted rows, its cells and what its rows open; a tile's change
function drawn(s, c) {
  if (s.kind === 'tiles') {
    const hd = s.k === 'hist' && c ? c.entry.headline : null;
    return {
      ...s, tiles: s.tiles.map(t => {
        // the point against an average: the difference is the figure (as the headlines put a change), the average beneath
        if (t.vs) { const d = deltaOf(t.vs[0], t.vs[1], deltaKind(hd, t.unit), t.unit); return { ...t, text: d ? fmt(d.v, d.unit, { sign: true }) : '\u2014', label: fmt(t.vs[1], t.unit), delta: null }; }
        return { ...t, delta: t.chg ? deltaOf(t.chg[0], t.chg[1], deltaKind(hd, t.unit), t.unit) : null };
      }).filter(t => !t.vs || t.text !== '\u2014'),
    };
  }
  if (s.kind !== 'table') return s;
  const id = `${top().card}:${s.k}`, so = sorts.get(id) || s.sort;
  let rows = s.rows;
  if (so) {
    const col = s.cols.find(x => x.key === so.key);
    const val = r => (col && col.type === 'class' ? CLASS_LABEL[r[so.key]] || r[so.key] : so.abs && r[so.key] != null ? Math.abs(r[so.key]) : r[so.key]);
    rows = [...rows].sort((a, b) => {
      const x = val(a), y = val(b);
      if (x == null && y == null) return String(a.k).localeCompare(String(b.k));
      if (x == null) return 1;
      if (y == null) return -1;
      return (typeof x === 'string' ? x.localeCompare(y) : x - y) * so.dir || String(a.k).localeCompare(String(b.k));
    });
  }
  const all = s.cap && rows.length > s.cap;
  return {
    ...s, rows: all && !more ? rows.slice(0, s.cap) : rows, more: all ? { n: rows.length, on: more } : null, sort: so,
    onSort: so ? key => { const cur = sorts.get(id) || s.sort; sorts.set(id, cur.key === key ? { key, dir: -cur.dir } : { key, dir: (s.cols.find(x => x.key === key) || {}).type === 'class' ? 1 : -1 }); show('fill'); } : null,
    cols: s.cols.map(x => ({ key: x.key, label: x.label, sub: x.sub, num: x.num, sortable: !!x.sortable, cls: TEXT[x.type] || '', cell: r => CELL[x.type](r[x.key], r) })),
    open: r => (r.open && r.open.market ? () => toMarket(r.open.market) : null), rowClass: r => (r.self ? 'is-self' : ''),
  };
}
// the days of a period as the time chart draws them, at the smallest card height; a day holds nothing more to open
function dayChart(k, title, days, unit) {
  const file = { dates: days.map(d => d[0]), v: days.map(d => d[1]) };
  if (!file.dates.length) return null;
  const cfg = { id: 'ins', form: 'time', unit, agg: 'sum', mark: 'bar', thin: false, series: [{ col: 'v', label: title, color: 'blue' }] };
  // a range of 90 days draws every day of a period as its own bar (daily bars up to 90D)
  const model = buildTime(cfg, file, { share: false, cum: false, events: false, iso: null }, { G: { range: '90d', f: {} }, events: [] });
  if (!model) return null;
  model.pick = false;
  return { k, kind: 'chart', title, model };
}

// ---------- the views: what the header says and what sections lie beneath ----------
// The figures the card itself prints for a point: its tooltip's lines there (each series, the whole, the extra lines).
// The panel leaves out a tile that would repeat one.
function shownOf(lv, m) {
  const out = [];
  const j = m && m.x ? m.x.findIndex(x => x.key === lv.key) : -1;
  if (j >= 0) {
    (m.series || []).forEach(s => { if (!s.hidden) out.push(s.values[j]); });
    if (m.total && m.total.values) out.push(m.total.values[j]);
    (m.extra || []).forEach(x => out.push(x.values && x.values[j]));
  }
  return out.filter(v => v != null && Number.isFinite(v));
}
const among = (v, xs) => xs.some(x => Math.abs(x - v) <= Math.max(1e-9, Math.abs(v) * 1e-7));

// A period: what its figure is made of (the card's `parts`, or a view's: OLP PnL per dollar of volume), each with its
// change on the period before, after its days of implied gross revenue where the card asks (`chart`), then the period
// in its history. Its report is linked under the date (paint).
function periodSections(lv, c, history) {
  const F = peek('financials'), P = (F && F.periods) || [], i = P.findIndex(p => p.end === lv.key), p = P[i], q = P[i - 1];
  if (!p) return [];
  const [, a] = drillsOf(c && c.entry).find(([k]) => k === 'period') || [null, {}];
  const out = [];
  const S = frameOf(peek('spreads_daily'));
  if (a.chart && S && p.start) {
    const days = daysOf(p.start, p.end).filter(d => d > p.start).map(d => [d, colAt(S, 'implied', d)]).filter(x => x[1] != null);
    const ch = dayChart('days', 'Implied gross revenue, daily', days, 'usd');
    if (ch) out.push(ch);
  }
  const view = Object.entries(a.views || {}).map(([key, by]) => by[(c.st || {})[key]]).find(Boolean);
  const parts = (view || a.parts || []).filter(([f]) => p[f] != null)
    .map(([f, title, unit]) => ({ k: f, title, value: p[f], unit, chg: q && q[f] != null ? [p[f], q[f]] : null }));
  if (parts.length) out.push({ k: 'parts', kind: 'tiles', tiles: parts });
  if (history) out.push(history);
  return out;
}
const reportOf = end => { const p = ((peek('financials') || {}).periods || []).find(x => x.end === end); return p && typeof p.source_url === 'string' && /^https:\/\//.test(p.source_url) ? p.source_url : null; };

// The header and the sections of the level on screen, from what is in memory now; `needs` names the files still to come.
function viewModel() {
  const lv = top(), c = cardOf(lv.card), m = viewOf(lv, c);
  const vm = { title: titleOf(c, lv), when: '', fig: null, delta: null, ago: AGO[lv.v](lv), vs: null, listed: null, sections: [], needs: [], mark: lv.v === 'bucket' ? lv.from : lv.key };
  // the card's own headline as it prints it: its figure and its change
  const hl = c && c.el && c.el.querySelector('.hl');
  vm.own = hl ? { v: ((hl.querySelector('.hl-v') || {}).textContent || '').replace(/\s/g, ''), d: ((hl.querySelector('.hl-d') || {}).textContent || '').replace(/\s/g, '') } : null;
  const cmp = compareOf(lv);
  vm.fig = figOf(lv);
  vm.delta = vm.fig ? deltaOf(vm.fig.value, (figOf(cmp) || {}).value, deltaKind(c && c.entry.headline, vm.fig.unit), vm.fig.unit) : null;
  const name = lv.v === 'day' ? dayName(lv.key) : lv.v === 'bucket' ? bucketName(lv) : lv.v === 'period' ? periodSpan(lv.key) : pointName(lv);
  vm.when = withLabel(c, name, vm.fig);
  // the Versus control, on a day
  if (lv.v === 'day' && c) vm.vs = { cur: vsOf(lv), options: versusOptions(c.entry) };
  const history = historyOf(lv, c, m, vm.fig);
  if (lv.v === 'period') {
    vm.needs = ['financials', 'spreads_daily'];
    vm.sections = unshown(periodSections(lv, c, history), lv, m).map(x => drawn(x, c));
    vm.report = reportOf(lv.key);
    return vm;
  }
  if (!c) return vm;
  const needs = drillNeeds(c.entry), mk = needs.includes('day') ? marketsOf(lv, cmp, c) : { files: [], cur: null, cmp: null };
  vm.needs = needs.filter(n => n !== 'day').concat(mk.files, needs.includes('day') ? ['day/index'] : []);
  // a day's listings and removals within the card's scope, under its date, where the panel is about markets
  const scope = c.entry.scoped ? A.scopeKey() : null;
  if (lv.v === 'day' && needs.includes('day') && dayIndex() && lv.key >= dayIndex().first && lv.key <= dayIndex().last) vm.needs.push(`day/${lv.key}`);
  if (lv.v === 'day' && needs.includes('day')) vm.listed = listingsOf(peek(`day/${lv.key}`), scope, drillSegs(c.entry));
  const colors = Object.fromEntries(((c.cfg && c.cfg.series) || []).map(s => [String(s.col).split('.').pop(), s.color]));
  const ctx = {
    kind: lv.v, key: lv.key, cmpKey: cmp && cmp.key, cur: mk.cur, cmp: mk.cmp, history, scope, days: drillDays(c.entry),
    // what the point is put against, by name, for a change chart to say under its title
    cmpName: !cmp ? null : lv.v === 'day' ? dayName(cmp.key) : lv.v === 'bucket' ? bucketName(cmp) : null,
    col: n => colOf(lv, n), cmpCol: n => colOf(cmp, n), file: n => peek(n), colors, view: c.st || {},
  };
  vm.sections = unshown(drillSections(c.entry, ctx), lv, m).map(s => drawn(s, c));
  return vm;
}
// a figure the card prints for the point is left out of the tiles (the header keeps its own)
function unshown(sections, lv, m) {
  const shown = shownOf(lv, m);
  return sections.map(s => (s.kind === 'tiles' && s.k !== 'hist' ? { ...s, tiles: s.tiles.filter(t => t.value == null || !among(t.value, shown)) } : s))
    .filter(s => s.kind !== 'tiles' || s.tiles.length);
}

// ---------- the panel ----------
function iconBtn(cls, label, onclick, kid) { return h('button', { class: `icon-btn ins-${cls}`, type: 'button', 'aria-label': label, title: label, onclick }, kid); }

function build() {
  root = h('aside', { class: 'ins', role: 'dialog', 'aria-modal': 'false', 'aria-labelledby': 'ins-t', tabindex: '-1', hidden: true });
  const grip = h('div', { class: 'ins-grip', 'aria-hidden': 'true' }, h('span'));
  head.title = h('h2', { class: 'card-title', id: 'ins-t' });
  head.prev = iconBtn('prev', 'Previous', () => step(-1), icon('prev'));
  head.next = iconBtn('next', 'Next', () => step(1), icon('next'));
  head.link = iconBtn('link', 'Copy link', () => copyText(location.href).then(() => toast('Link copied')), glyph('link'));
  head.close = iconBtn('close', 'Close', () => close(), glyph('close'));
  head.hl = h('div', { class: 'hl' });
  head.when = h('div', { class: 'ins-when' });
  head.listed = h('div', { class: 'ins-when ins-listed' });
  head.card = h('section', { class: 'card ins-card' },
    h('header', { class: 'card-head' }, h('div', { class: 'card-t' }, head.title), h('div', { class: 'card-ctl ins-ctl' }, head.prev, head.next, head.link, head.close)),
    head.hl, head.when, head.listed);
  head.el = h('header', { class: 'ins-head' }, head.card);
  body = h('div', { class: 'ins-body' });
  said = h('div', { class: 'sr', role: 'status', 'aria-live': 'polite' });
  root.append(grip, head.el, body, said);
  document.body.append(root);
  root.addEventListener('keydown', onKey);
  // the panel's own time chart answers no click (a day of a period holds nothing more), and the page never sees one
  root.addEventListener('vm:pick', e => e.stopPropagation());
  document.addEventListener('keydown', onDocKey, true);
  document.addEventListener('pointerdown', onOutside, true);
  window.addEventListener('scroll', placeSoon, { passive: true });
  window.addEventListener('resize', placeSoon);
  drag(grip, head.el);
}

// the Versus control, in the cards' control style: what a day is put against
function versusCtl(vs) {
  const cur = VERSUS.find(v => v[0] === vs.cur);
  const b = h('button', { class: 'ctl ins-vs', type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': `Versus: ${cur[1]}` },
    h('span', { class: 'ctl-k', text: 'Versus' }), ' ', h('span', { class: 'ctl-v', text: cur[1] }), icon('chev'));
  b.addEventListener('click', () => menu(b, vs.options.map(([v, label]) => ({ label, value: v, kind: 'radio', checked: v === vs.cur })), it => {
    const lv = top();
    if (!lv || it.value === vsOf(lv)) return;
    lv.vs = it.value;
    show('fill', false);
  }, { align: 'right' }));
  return b;
}

function paint(vm, how) {
  head.title.textContent = vm.title;
  // the figure in the headline style, its change in the headlines' delta style; a step ticks it to its new value
  const f = vm.fig, was = head.shown;
  head.shown = f && Number.isFinite(f.value) ? { value: f.value, unit: f.unit } : null;
  const kids = [];
  if (f) {
    kids.push(h('span', { class: 'hl-v' }, figure(fmt(f.value, f.unit))));
    // the change, unless the card's own headline prints this figure and this change already (its latest period)
    const d = vm.delta, own = vm.own;
    const bare = t => String(t).replace(/\s/g, '');
    if (d && !(own && own.v === bare(fmt(f.value, f.unit)) && own.d === bare(fmt(d.v, d.unit, { sign: true })))) {
      const txt = fmt(d.v, d.unit, { sign: true }), dir = /[1-9]/.test(txt) ? (d.v > 0 ? 'up' : 'down') : 'flat';
      kids.push(h('span', { class: `hl-d ${dir}`, title: `Change against ${vm.ago}` }, dir === 'flat' ? null : icon(dir), h('span', { text: txt })));
    }
  }
  // the Versus control ends the figure's line; a header without a figure keeps it on the date's line, with no empty
  // band between its title and its date
  const vs = vm.vs ? versusCtl(vm.vs) : null;
  head.hl.replaceChildren(...(kids.length ? [' ', ...kids] : []), ...(vs && kids.length ? [vs] : []));
  head.hl.hidden = !kids.length;
  if (how === 'step' && was && head.shown && was.unit === head.shown.unit && was.value !== head.shown.value) tick(kids[0], was.value, head.shown.value, f.unit);
  head.when.replaceChildren(h('span', { text: vm.when }), ...(vs && !kids.length ? [vs] : []));
  head.when.classList.toggle('has-ctl', !!(vs && !kids.length));
  head.when.hidden = !vm.when;
  // the day's listings and removals, tickers only, each opening its market's page
  const l = vm.listed, line = [];
  // a period's report, as Variational published it, in the same label style
  if (vm.report) line.push(h('a', { class: 'ins-tk', href: vm.report, target: '_blank', rel: 'noopener noreferrer' }, h('span', { text: 'Biweekly update' }), icon('ext')));
  if (l) {
    [['Listed', l.listed], ['Removed', l.removed]].forEach(([word, ts]) => {
      if (!ts.length) return;
      if (line.length) line.push(h('span', { class: 'ins-sep', 'aria-hidden': 'true', text: '·' }));
      line.push(h('span', { text: word + ' ' }));
      ts.forEach((t, i) => line.push(h('button', { class: 'ins-tk', type: 'button', text: t, onclick: () => toMarket(t) }), i < ts.length - 1 ? ', ' : ''));
    });
  }
  head.listed.replaceChildren(...line);
  head.listed.hidden = !line.length;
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
    h('header', { class: 'card-head' }, h('div', { class: 'card-t' }, h('h3', { class: 'card-title' }))), h('div', { class: 'card-body' }),
    s.kind === 'map' ? h('div', { class: 'legend' }) : null);
  if (s.kind === 'bars' || s.kind === 'chart' || s.kind === 'map') {
    const plot = h('div', { class: 'plot' });
    el.querySelector('.card-body').append(plot);
    el.__chart = new Chart(plot, { label: `${s.title}. Use the arrow keys to read values.` });
    el.__chart.bare = true;   // no date marker inside the panel; the watermark follows chart.js's rule (220 px of plot)
  }
  return el;
}

function fill(el, s, how) {
  const instant = how !== 'step' || calm();
  if (s.kind === 'tiles') { fillTiles(el, s, how); return; }
  el.querySelector('.card-title').textContent = s.title;
  const bodyEl = el.querySelector(':scope > .card-body');
  if (s.kind === 'bars') {
    // the horizontal-bar form, its plot as tall as its rows (card.js buildHbar); a change diverges from a zero line
    const n = s.rows.length, plotH = n * (n > 7 ? 30 : 40) + 12, st = bodyEl.firstChild.style, hh = plotH + (s.unitLabel ? 14 : 0);
    st.minHeight = st.height = `${hh}px`; st.flex = '0 0 auto';
    el.__chart.render({
      type: 'hbar', cats: s.rows.map(r => r.label), values: s.rows.map(r => r.value), colors: s.rows.map(r => colorOf(r.color || 'blue')),
      unit: s.unit, name: s.name, sign: !!s.sign, unitLabel: s.unitLabel || null, extra: [], legend: [], plotH: plotH + (s.unitLabel ? 14 : 0), fit: true,
    }, instant);
  } else if (s.kind === 'chart') {
    el.__chart.render(s.model, instant);
  } else if (s.kind === 'map') {
    // the Markets page's map of the point (treemap.js, loaded with the first map): its colours, labels, tooltip,
    // watermark and legend; its box is held at its height while the code comes, so nothing moves when it arrives
    const plotH = phone() ? 260 : 300, st = bodyEl.firstChild.style;
    st.minHeight = st.height = `${plotH}px`; st.flex = '0 0 auto';
    if (!TREE) { import('./treemap.js').then(m => { TREE = m.buildTreemap; if (el.isConnected) fill(el, s, 'fill'); }); return; }
    const model = TREE({ size: s.size }, { rows: s.rows }, {}, A);
    if (!model) return;
    const vol = s.span ? `Volume, ${s.span}` : 'Volume';
    Object.assign(model, { plotH, onPick: it => toMarket(it.ticker), tip: it => [[fmt(it.vol, 'usd'), vol], [fmt(it.oi, 'usd'), 'Open interest'], [fmt(it.long, 'pct'), 'Long share']] });
    el.__chart.render(model, instant);
    el.querySelector('.legend').replaceChildren(...model.legend.map(l => { const key = h('span', { class: `lg-key ${l.key}` }); key.style.background = colorOf(l.color); return h('span', { class: 'lg' }, key, h('span', { text: l.label })); }));
  } else if (s.kind === 'table') {
    const opens = s.open && s.rows.some(r => s.open(r));
    const t = renderTable({ cols: s.cols, rows: s.rows, sort: s.sort, onSort: s.onSort, caption: s.title, rowClass: s.rowClass || null, onRow: opens ? r => { const go = s.open(r); if (go) go(); } : null });
    t.classList.add('tbl-mk');
    const kids = [h('div', { class: 'tscroll' }, t)];
    if (s.more) kids.push(h('div', { class: 'pager' }, h('button', { class: 'ctl', type: 'button', 'aria-expanded': String(!!s.more.on), text: s.more.on ? 'Show fewer' : 'Show all', onclick: () => { more = !more; show('fill'); } })));
    bodyEl.replaceChildren(...kids);
  }
}

// stat tiles at the pages' tile size: the title, the figure with its change in the headlines' delta style, its basis
function fillTiles(el, s, how) {
  const was = new Map([...el.children].map(t => [t.dataset.k, t.__shown]));
  el.replaceChildren(...s.tiles.map(t => {
    const v = h('span', { class: 'hl-v' }, figure(t.text || fmt(t.value, t.unit)));
    const d = t.delta, txt = d ? fmt(d.v, d.unit, { sign: true }) : '', dir = d ? (/[1-9]/.test(txt) ? (d.v > 0 ? 'up' : 'down') : 'flat') : null;
    const e = h('section', { class: 'card is-stat', 'data-k': t.k },
      h('header', { class: 'card-head' }, h('div', { class: 'card-t' }, h('h3', { class: 'card-title', text: t.title }))),
      // as a page's stat tile: the figure, then its change and its basis on one line beneath
      h('div', { class: 'hl' }, ' ', v, h('span', { class: 'hl-sub' },
        d ? h('span', { class: `hl-d ${dir}` }, dir === 'flat' ? null : icon(dir), h('span', { text: txt })) : null,
        h('span', { class: 'hl-l', text: t.label || '' }))));
    e.__shown = !t.text && Number.isFinite(t.value) ? t.value : null;
    const w = was.get(t.k);
    if (how === 'step' && w != null && e.__shown != null && w !== e.__shown) requestAnimationFrame(() => tick(v, w, e.__shown, t.unit));
    return e;
  }));
}

// ---------- showing a level ----------
/** Paint the level on screen. `how`: 'open', 'swap' (another point), 'step' (the next bar), 'fill' (more files, another
 *  sort or Versus). `push`: true writes a new history entry, false replaces the current one, undefined leaves the
 *  address alone (it was read from it). */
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
  else if (how === 'swap') slide(1);
  // focus moves into the panel (a labelled dialog, so a screen reader names it) when it opens
  if (opening) root.focus({ preventScroll: true });
  // the files it still needs, read again once they are in (the day index first names the day files)
  for (let k = 0; k < 3 && vm.needs.some(n => peek(n) === undefined); k++) {
    root.classList.add('is-busy');
    await Promise.all(vm.needs.map(n => load(n)));
    if (s !== seq || !top()) return;
    root.classList.remove('is-busy');
    vm = viewModel();
    paint(vm, 'fill');
    markAt(vm.mark);
  }
  root.classList.remove('is-busy');
  said.textContent = [vm.title, vm.when, vm.fig ? fmt(vm.fig.value, vm.fig.unit) : ''].filter(Boolean).join(', ');
  // the days either side, so a step lands at once
  const lv = top();
  if (lv.v === 'day' && drillNeeds(byId(lv.card) || {}).includes('day')) [-1, 1].forEach(d => { const nb = neighbour(lv, d); if (nb && nb.key <= lastDay()) { load(`day/${nb.key}`); load(`day/${versusDay(nb.key, vsOf(lv))}`); } });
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
  sorts.clear();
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

// ---------- moving between points ----------
// a click on a chart: the point it opens (a day, a week or a month of a daily card, a period, a month of a monthly file)
function pick(d, target) {
  const chart = d && d.chart, m = chart && chart.model, el = target && target.closest && target.closest('[data-card]'), c = el && el.__card;
  if (!m || !c || !drillsOf(c.entry).length) return;
  const id = el.dataset.card, k = c.charts && c.charts.length ? c.charts.indexOf(chart) : -1, panel = k >= 0 ? k : null;
  let lv;
  if (m.type === 'waterfall') lv = { v: 'period', card: id, key: m.period };
  else {
    const x = m.x && m.x[d.index];
    if (!x || /T/.test(x.key)) return;
    const g = (frameOf(c.file, c.cfg && c.cfg.shape) || {}).grain || m.grain;
    if (g === 'p') lv = { v: 'period', card: id, panel, key: x.key };
    else if (g === 'd' && x.from !== x.to && !m.cat) lv = { v: 'bucket', card: id, panel, key: x.key, from: x.from, to: x.to, by: m.grain === 'm' ? 'm' : 'w' };
    else if (g === 'd') lv = { v: 'day', card: id, panel, key: x.key };
    else lv = { v: 'point', card: id, panel, key: x.key };
  }
  const cur = top();
  // a day keeps the Versus it was read against while the panel moves along the same card
  if (lv.v === 'day' && cur && cur.card === lv.card && cur.vs) lv.vs = cur.vs;
  if (isOpen() && cur.v === lv.v && cur.card === lv.card && cur.key === lv.key && cur.panel === lv.panel) return;
  const opening = !isOpen();
  stack = [lv];
  more = false;
  if (!cur || cur.card !== lv.card) sorts.clear();
  show(opening ? 'open' : 'swap', true);
  reveal(target.closest('.plot'));
}

function step(dir) {
  const lv = top(), nb = neighbour(lv, dir);
  if (!nb) return;
  Object.assign(lv, nb);
  show('step', false);
}

// a market from a row or a listing: its page, at the shortest range that shows the day; a market's page has no panel
function toMarket(ticker) {
  if (!MARKETS) return;
  const lv = top(), day = lv ? (lv.v === 'bucket' ? lv.from : lv.v === 'day' ? lv.key : null) : null, q = new URLSearchParams();
  if (day) { const r = rangeFor(day, (A.meta && A.meta.data_as_of ? A.meta.data_as_of : lastDay()).slice(0, 10)); if (r !== (MARKETS.subRange || '7d')) q.set('range', r); }
  A.go(pathTo(`${MARKETS.id}/${encodeURIComponent(ticker)}`) + (q.toString() ? `?${q}` : ''), null);
}

// ---------- the address ----------
/** Open, move or close the panel as the address says (a link, Back, Forward, a new page). */
function sync() {
  const q = new URLSearchParams(location.search);
  const w = wanted(q);
  if (!w) {
    if (isOpen()) close({ write: false });
    else if (['at', 'by', 'vs', 'seg'].some(k => q.has(k))) clean();
    return;
  }
  const st = history.state && Array.isArray(history.state.vmi) ? history.state.vmi : null;
  const lastOf = st && st[st.length - 1];
  const next = lastOf && same(lastOf, w, lastOf.card && byId(lastOf.card) ? lastOf.card : null) ? [{ ...lastOf }] : derive(w);
  // a link to a card that has no panel (any more), or to a market's page: the page, at the card, without a panel
  if (!next) { if (isOpen()) close({ write: false }); clean(); return; }
  const here = current(), page = pathOf(here);
  next.forEach(x => { if (!x.page) { x.page = page; x.href = here; } if (x.v === 'day' && w.vs) x.vs = w.vs; });
  const opening = !isOpen(), cur = top(), nt = next[0];
  const how = opening ? 'open' : cur && cur.v === nt.v && cur.card === nt.card ? 'step' : 'swap';
  stack = next;
  show(how);
}
// the address without a level the panel does not open (a card without a drill, a half-hourly reading, a market's day)
function clean() { quiet = true; A.write(history.state, false); quiet = false; }

// the level an address names, read from the card's catalog entry (its drawing may still be on its way)
function derive(w) {
  const at = pathOf(current()), pre = MARKETS ? pathTo(`${MARKETS.id}/`) : null;
  if (pre && at.startsWith(pre)) return null;
  const e = w.card ? byId(w.card) : null;
  if (!e || !drillsOf(e).length || !cardOf(w.card)) return null;
  const c = cardOf(w.card), m = viewOf({}, c), shape = e.shape || '';
  if (shape === 'periods' || shape.startsWith('ends:') || e.form === 'waterfall') {
    const P = (peek('financials') || {}).periods || [], i = P.some(p => p.end === w.at) ? P.findIndex(p => p.end === w.at) : periodOf(P, w.at);
    return P.length && i < 0 ? null : [{ v: 'period', card: w.card, key: i >= 0 ? P[i].end : w.at }];
  }
  if (shape === 'monthly' || e.file === 'flow') return [{ v: 'point', card: w.card, key: w.at }];
  if (w.by === 'w' || w.by === 'm') {
    const x = m && m.x ? m.x.find(p => p.key === w.at) : null, [from, to] = x ? [x.from, x.to] : bucketSpan(w.at, w.by);
    return [{ v: 'bucket', card: w.card, key: w.at, from, to, by: w.by }];
  }
  return [{ v: 'day', card: w.card, key: w.at }];
}

/** The cards were drawn again (another range, tab or control): read them again, in place. A card that is gone, or whose
 *  chart answers no click now (half-hourly readings at 7D), closes the panel. */
function refresh() {
  if (!isOpen()) return;
  const lv = top(), c = cardOf(lv.card), m = viewOf(lv, c);
  if (!c || (m && m.pick === false)) { close(); return; }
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
// on a phone a tap outside the sheet closes it, except on a chart, whose tap opens its own level, and a menu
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
window.__vm = Object.assign(window.__vm || {}, {
  inspect: () => (isOpen() ? {
    levels: stack.map(x => ({ ...x })), title: head.title.textContent, when: (head.when.firstChild || head.when).textContent, listed: head.listed.hidden ? '' : head.listed.textContent,
    versus: top().v === 'day' ? vsOf(top()) : null, sections: [...body.children].map(e => e.dataset.k),
  } : null),
});
