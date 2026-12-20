import {retentionMoves,execution,executionKeys,executionLevel,addMethod} from './inspect-depth.js';
// The inspector: a click on a bar, a point or a period opens a panel beside the page (a sheet from the bottom on a
// phone) that answers what the chart cannot: what moved the point, and what is inside it. It never prints a figure the
// card, its tooltip or its headline already gives for the point; only its header repeats the point's own figure, to
// say what was clicked. A point with nothing inside it that we publish has no panel (inspect-core.js DRILLS).
//
// It is made of the dashboard's own parts, drawn by the code and classes the pages use (inspect.css only places them):
// a card for its header (the card title, the figure with its change and, beside it, what the point is put against by
// its date, the card's one comparison; the date, the day's listings), then cards of the forms the pages draw. A section
// is plain data, one of:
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

import {weeklyObserved,isolatedWeek,detailAt,findLevel,moveLevel,detailPanel,missedHistory,mixHistory,recovery,retentionChange,activityBridge,payerReturns,revenuePerTrader} from './depth.js';
import { buildTrend, segmentOptions } from './retention.js';
import { analysisPanels, analysisSpec } from './investor.js';
import { insights, basketBaseline } from './insights.js';
import { load, peek, frame, retryMissing } from './data.js';
import { fmt, fmtDate, fmtDay, fmtSpan, fmtMonth, dayNum, isoDay } from './format.js';
import { byId, PAGES, CLASSES } from './catalog.js';
import { change, figure, buildTime, tick } from './card.js';
import { Chart, markAt, colorOf } from './chart.js';
import { renderTable } from './table.js';
import { h, icon, toast, copyText, infoPop } from './ui.js';
import { stylesheet, pathTo, current } from './route.js';
import {
  dayName, cardLabel, drillSections, drillNeeds, drillHead, drillsOf, drillSegs, drillDays, drillDayOnly, listingsOf, nextIndex, bucketSpan, matchedBucket, daysOf, periodOf,
  rangeFor, deltaKind, addressOf, wanted, same, dayMarkets, monthMarkets, pointMarkets, comparisonOf, versusDay,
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
const phone = () => window.matchMedia('(max-width: 760px)').matches || (root?.classList.contains('has-depth')&&window.innerWidth<=960);
const top = () => stack[stack.length - 1] || null;
const isOpen = () => !!root && !root.hidden && stack.length > 0;
const pathOf = address => String(address || '').split('?')[0];
const MARKETS = PAGES.find(p => p.sub === 'market');

/** Start with the shell; resolves once the stylesheet is in, so the panel never shows unstyled. */
export function start(app) {
  A = app;
  const ctl = { pick, sync, refresh, address, selected: id => isOpen() && top()?.card === id };
  app.inspector = ctl;
  return stylesheet('css/inspect.css').then(() => ctl);
}

/** The panel's place in the address while it is open: the card it is on and its level's parameters (inspect-core). */
function address() {
  if (quiet) return null;
  const lv = top();
  if (lv && lv.page === pathOf(current())) return { card: lv.card && byId(lv.card) ? lv.card : null, params: [...addressOf(lv), ...(lv.analysis ? [['analysis','1']] : [])] };
  // a page on its way in (a link, Back) that the panel has not caught up with: the address keeps what it names until
  // the page is drawn and the panel follows it (sync)
  return held();
}
function held() {
  const w = wanted(new URLSearchParams(location.search));
  return w ? { card: w.card, params: addressOf({ v: w.by ? 'bucket' : 'day', key: w.at, by: w.by,detail:w.detail }) } : null;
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
const vsOf = lv => (lv && lv.v === 'day' ? comparisonOf(byId(lv.card)) : null);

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
// A level is plain data (it rides in the history entry): { v, card, panel, key, from, to, by, page, href }.
//   day     one UTC day of a daily card        bucket  a week or a month of a daily card
//   period  one report period                  point   one value of a monthly or weekly file
function sourceOf(lv) {
  const c = cardOf(lv.card), m = viewOf(lv, c);
  if(c?.coverageActive && c.st.coverageView === 'four-venue') {
    const keys = m?.x?.map(x=>x.key) || [];
    return {title:c.title(), keys, fig:()=>null, has:key=>Number.isFinite(m?.series[0].values[keys.indexOf(key)])};
  }
  if(weekly(c))return {title:c.title(),keys:(m?.x||[]).map(x=>x.key),fig:()=>null,has:key=>weeklyObserved(m,key)};
  if (lv.v === 'period') {
    const P = (peek('financials') || {}).periods || [];
    const fig = k => {
      const p = P.find(x => x.end === k);
      if (!p) return null;
      if (c?.cfg?.unit === 'bps') {
        const value = olpRate(p);
        return value == null ? null : { value, unit: 'bps', precise: true };
      }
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
  if (!figs.length || (aggOf(c) === 'sum' && figs.length !== daysOf(lv.from, lv.to).length)) return null;
  return aggOf(c) === 'sum' ? { value: figs.reduce((a, x) => a + x.value, 0), unit: figs[0].unit } : figs[figs.length - 1];
}

/** The level beside this one (dir -1 or +1): its new key (and a bucket's days), or null at either end. */
function neighbour(lv, dir) {
  if(lv?.v==='execution'){
    const c=cardOf(lv.card),keys=executionKeys(c),k=keys.indexOf(lv.detail);
    return k>=0&&keys[k+dir]?executionLevel(c,keys[k+dir]):null;
  }
  if(lv?.detail)return moveLevel(cardOf(lv.card),lv,dir);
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

// What a level is put against, the card's one comparison: a day, the same weekday a week earlier or the day before
// (inspect-core comparisonOf); a week or a month, the one before it; a period or a month of a monthly file, the one
// before it in the file.
function compareOf(lv) {
  const card = cardOf(lv.card);
  if (card?.coverageActive && card.st.coverageView === 'four-venue') {
    const key = basketBaseline(card.view, lv.key);
    return key ? { ...lv, key } : null;
  }
  if (lv.v === 'day') return { ...lv, key: versusDay(lv.key, vsOf(lv)) };
  if (lv.v === 'bucket') {
    const span = matchedBucket(lv);
    return span && { ...lv, ...span };
  }
  const src = sourceOf(lv), i = src.keys.indexOf(lv.key);
  if (lv.v === 'point' && i > 0 && src.keys[i-1] !== shiftMonth(lv.key,-1)) return null;
  if (lv.v === 'period' && !priorReport(peek('financials')?.periods || [], i)) return null;
  return i > 0 ? { ...lv, key: src.keys[i - 1] } : null;
}
const figOf = lv => (!lv ? null : lv.v === 'bucket' ? bucketFig(lv) : sourceOf(lv).fig(lv.key));

// A column of the card's file at a level: a bucket's days added up (a flow) or its last day's (a level).
function colOf(lv, name) {
  if (!lv) return null;
  const c = cardOf(lv.card), fr = c && frameOf(c.file, c.cfg && c.cfg.shape);
  if (lv.v !== 'bucket') return colAt(fr, name, lv.key);
  const vs = daysOf(lv.from, lv.to).map(d => colAt(fr, name, d)).filter(v => v != null);
  return !vs.length || (aggOf(c) === 'sum' && vs.length !== daysOf(lv.from, lv.to).length) ? null : aggOf(c) === 'sum' ? vs.reduce((a, v) => a + v, 0) : vs[vs.length - 1];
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
// The span a point's prices cover: its first day, and how the Price column names it (24h on a day, 7d over seven days or
// a whole week, the month in the header's words, another span by its dates)
function priceSpanOf(lv, c) {
  const days = c ? drillDays(c.entry) : null;
  if (lv.v === 'day') return days ? { from: isoDay(dayNum(lv.key) - days + 1), name: `${days}d` } : { from: lv.key, name: '24h' };
  if (lv.v !== 'bucket') return { from: null, name: null };
  const end = lv.to < lastDay() ? lv.to : lastDay(), n = dayNum(end) - dayNum(lv.from) + 1;
  if (lv.by === 'w' && n === 7) return { from: lv.from, name: '7d' };
  if (lv.by === 'm' && lv.from === lv.key && end === bucketSpan(lv.key, 'm')[1]) return { from: lv.from, name: fmtMonth(lv.key) };
  return { from: lv.from, name: noYear(fmtSpan(lv.from, end)) };
}

// What a point is put against, by its date: in the header beside the change (`Mon 23 Nov`, `7 days to 23 Nov`,
// `16–22 Nov`, `Oct 2026`, `30 Oct – 13 Nov`) and, shorter, as the Change column's sub-label (`23 Nov`)
const noYear = t => t.replace(/ \d{4}$/, '');
function cmpNames(lv, cmp, c) {
  if (!cmp) return { name: null, short: null };
  const days = c ? drillDays(c.entry) : null;
  // a seven-day figure: the header says the whole of it; the column says the day its span ends, as a day's column does
  // (the long form widened the table past its card once the Price column joined it)
  if (lv.v === 'day' && days) return { name: `${days} days to ${fmtDay(cmp.key)}`, short: fmtDay(cmp.key) };
  if (lv.v === 'day') return { name: dayName(cmp.key, true), short: fmtDay(cmp.key) };
  if (lv.v === 'bucket') { const t = noYear(bucketName(cmp)); return { name: t, short: t }; }
  if (lv.v === 'period') { const t = noYear(periodSpan(cmp.key)); return { name: t, short: t }; }
  const t = pointName(cmp);
  return { name: t, short: t };
}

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
function mini(values, cap, color, v,unit='pct') {
  const canvas=h('canvas',{width:'192',height:'52',class:'mini-history','aria-label':values.map(n=>fmt(n,unit)).join(', ')});
  const ctx=canvas.getContext('2d');ctx.scale(2,2);ctx.lineWidth=1.75;ctx.lineCap=ctx.lineJoin='round';
  ctx.strokeStyle=ctx.fillStyle=colorOf(color);ctx.beginPath();
  let last=false;
  values.forEach((n,i)=>{
    if(!Number.isFinite(n)){last=false;return;}
    const x=3+90*(values.length===1?1:i/(values.length-1)),y=23-20*n/cap;
    if(last)ctx.lineTo(x,y);else ctx.moveTo(x,y);
    last=true;
    if(i===values.length-1 || (!Number.isFinite(values[i-1])&&!Number.isFinite(values[i+1]))){ctx.stroke();ctx.beginPath();ctx.arc(x,y,2.2,0,2*Math.PI);ctx.fill();ctx.beginPath();}
  });ctx.stroke();
  return h('div',{class:'mini-wrap'},canvas,h('span',{text:fmt(v,unit)}));
}
const CELL = {
  mult: v => fmt(v,'mult'),
  reportMetric: (v,r) => fmt(v,r.metric,{axis:r.metric==='bps'}),
  venueShare: v => fmt(v, 'pct', {axis:true}),
  venueVolume: (v,r) => h('div',{class:'mkt px'},h('span',{text:fmt(v,'usd')}),h('span',{class:'mkt-n',text:fmt(r.average,'usd')})),
  pp: v => fmt(v, 'pp', {sign:true, smallPP:true}),
  trail:(v,r)=>mini(r.samples,r.cap,'blue',v,r.metric),
  daysAvg:v=>fmt(v,'daysAvg'),
  spark:(v,r)=>mini(r.trail,1,'blue',v),income:(v,r)=>mini(r.income,r.high,'teal',v),
  signed: v=>fmt(v,'count',{sign:true}),
  market: (v, r) => mkt(String(v), r.sub), label: (v, r) => mkt(String(v), r.sub), class: v => CLASS_LABEL[v] || String(v || '—'), day: v => (v ? fmtDate(v) : '—'),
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
    return { ...s, tiles: s.tiles.map(t => ({ ...t, delta: t.chg ? deltaOf(t.chg[0], t.chg[1], deltaKind(null, t.unit), t.unit) : null })) };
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

// A report's start is the previous report's close. Do not bridge missing reports.
export function priorReport(periods, i) {
  const p = periods[i], q = periods[i - 1];
  return p?.start && q?.end === p.start && q.start < q.end && p.start < p.end ? q : null;
}

function olpRate(p) {
  if (!Number.isFinite(p?.olp_pnl) || !Number.isFinite(p.volume) || p.volume <= 0) return null;
  const rate = p.olp_pnl / p.volume * 1e4;
  return Number.isFinite(rate) ? rate : null;
}

// Express the change in the selected measure. Costs and Treasury receipts reduce the
// residual, so increases carry a minus sign even when the tile above shows growth.
export function periodEffects(p, q, profit, perDollar) {
  if (!q || !p?.start || q.end !== p.start) return null;
  if (perDollar) {
    const current = olpRate(p), prior = olpRate(q);
    if (current == null || prior == null) return null;
    // Change PnL first, then change the volume denominator. Never subtract rounded rates.
    const intermediate = p.olp_pnl / q.volume * 1e4;
    if (!Number.isFinite(intermediate)) return null;
    // Keep an extra decimal on the two components so small effects stay visible.
    const effect = (k, title, label, amount) => {
      const digits = Math.abs(amount).toFixed(3);
      const sign = digits === '0.000' ? '' : amount < 0 ? '−' : '+';
      return { k, title, label, text: sign + digits + '\u00a0bps' };
    };
    return { k: 'rateEffects', kind: 'tiles', tiles: [
      effect('pnl', 'PnL effect', 'At prior volume', intermediate - prior),
      effect('volume', 'Volume effect', 'At current PnL', current - intermediate),
    ] };
  }
  const terms = profit
    ? [['spreads_paid', 'Gross revenue', 1], ['mm_costs', 'MM costs', -1], ['rewards', 'Rewards', -1]]
    : [['net_profit', 'Net profit', 1], ['treasury_inflow', 'Treasury inflow', -1]];
  const total = profit ? 'net_profit' : 'olp_pnl';
  const reconciles = r => Number.isFinite(r[total]) && terms.every(([field]) => Number.isFinite(r[field]))
    && Math.abs(terms.reduce((sum, [field, , sign]) => sum + sign * r[field], 0) - r[total]) < 0.005;
  if (!reconciles(p) || !reconciles(q)) return null;
  const rows = terms.map(([field, label, sign]) => {
    const value = sign * (p[field] - q[field]);
    return { label, value, color: value < 0 ? 'coral' : 'blue' };
  });
  const span = p.days && q.days && p.days !== q.days ? `, ${p.days} vs ${q.days} days` : '';
  return { k: 'effects', kind: 'bars', title: profit ? 'Change in net profit' : 'Change in OLP PnL',
    name: 'Contribution', unit: 'usd', sign: true, rows,
    unitLabel: fmt(p[total] - q[total], 'usd', { whole: true, sign: true }) + ' vs prior report' + span };
}

// A period: what its figure is made of (the card's `parts`, or a view's: OLP PnL per dollar of volume), each with its
// change on the period before, after its days of implied gross revenue where the card asks (`chart`). Its report is
// linked under the date (paint).
function periodSections(lv, c) {
  const F = peek('financials'), P = (F && F.periods) || [], i = P.findIndex(p => p.end === lv.key), p = P[i], q = priorReport(P, i);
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
  const parts = (view || a.parts || []).filter(([f]) => Number.isFinite(p[f]))
    .map(([f, title, unit]) => ({ k: f, title, value: p[f], unit, chg: Number.isFinite(q?.[f]) ? [p[f], q[f]] : null }));
  if (parts.length) out.push({ k: 'parts', kind: 'tiles', tiles: parts });
  const effects = periodEffects(p, q, lv.card === 'ov.profit', c?.cfg?.unit === 'bps');
  if (effects) out.push(effects);
  return out;
}
const reportOf = end => { const p = ((peek('financials') || {}).periods || []).find(x => x.end === end); return p && typeof p.source_url === 'string' && /^https:\/\//.test(p.source_url) ? p.source_url : null; };

// The header and the sections of the level on screen, from what is in memory now; `needs` names the files still to come.
const weekly = c => c?.entry?.drill?.includes('retentionWeek');
function retentionPanel(vm,c,m,key) {
  const id=c.entry.id, file=c.file, cfg=c.cfg;
  const sections=[];
  vm.when=fmtSpan(shiftDays(key,-6),key);
  const before=shiftDays(key,-7);
  function head(title,value,prev,unit) {
    vm.title=title;
    if(!Number.isFinite(value))return;
    vm.fig={value,unit};
    vm.delta=deltaOf(value,prev,unit==='pct'?'pp':'pct',unit);
    vm.vs=fmtSpan(shiftDays(key,-13),before);
  }
  const col=(key,label,type='count')=>({key,label,type,num:type!=='label',sortable:true});
  const table=(k,title,cols,rows)=>{if(rows.length)sections.push({k,kind:'table',title,cols,rows,sort:{key:'rank',dir:1}})};
  const tiles=(...tiles)=>sections.push({kind:'tiles',k:'counts',tiles:tiles.map(([title,value,unit='count'],i)=>({k:'v'+i,title,value,unit}))});
  const label=r=>r.label.replace('–<','–').replace(/^≥(.+)$/, '$1+');
  const groups=(doc,tier,date)=>doc?.weeks?.find(w=>w.end===shiftDays(date,-7))?.[tier]||[];
  const fmtRow=(r,i)=>({k:r.label,rank:i,label:label(r),count:r.n,miss:r.active[0]==null?null:r.n-r.active[0],back:r.active[0],ret:r.n&&r.active[0]!=null?r.active[0]/r.n:null,
      rev:r.base>0&&r.revenue[0]!=null?r.revenue[0]/r.base:null,base:r.base,earned:r.revenue[0]});
  if(id==='ac.weekly_retention'){
    const r=file.rows.find(a=>a.through===key),p=file.rows.find(a=>a.through===before);
    if(!r)return vm;
    head('Weekly trader retention',r.share,p?.share,'pct');
    const lost=r.prior-r.returned;
    tiles(['Returned',r.returned],['Did not return',lost]);
    vm.needs=['size-cohorts'];
    const rows=groups(peek('size-cohorts'),'balance',key).map(fmtRow);
    if(rows.length && rows.every(row=>Number.isFinite(row.back)) && rows.reduce((a,r)=>a+r.count,0)===r.prior && rows.reduce((a,r)=>a+r.back,0)===r.returned) {
      sections.push(retentionChange(r,p,rows,groups(peek('size-cohorts'),'balance',before).map(fmtRow)));
      const history=missedHistory(peek('size-cohorts'),key,rows);
      if(history)sections.push(history);
      table('bands','Traders by prior collateral',[col('label','Collateral','label'),col('count','Prior'),col('back','Returned'),col('ret','Retention','pct')],rows);
    }
  } else if(id==='rt.trend'){
    const rows=groups(file,cfg.tier,key).map(fmtRow).filter(r=>r.count);
    const field={balance:'Collateral',spend:'Payer tier',frequency:'Days traded'}[cfg.tier];
    // The leftmost point can have a valid comparison just outside the visible date range.
    const history = buildTrend(cfg, file, {iso:m.iso}, {G:{range:'all'}});
    const name = segmentOptions({},cfg).options.find(o=>o.v===cfg.segment)?.label;
    const selected = isolatedWeek(history,key);
    const measure = selected || {
      label:'Trader retention',
      value:history.series[0].values[history.x.findIndex(x=>x.key===key)],
      prior:history.series[0].values[history.x.findIndex(x=>x.key===before)],
    };
    head(measure.label+(name?' ('+name+')':''),measure.value,measure.prior,'pct');
    sections.push(...retentionMoves(vm,file,cfg,key,name));
    const past=Array.from({length:8},(_,j)=>groups(file,cfg.tier,shiftDays(key,7*(j-7))).map(fmtRow));
    const high=Math.max(1,...past.flat().map(r=>r.rev??0));
    for(const r of rows) {
      const series=past.map(a=>a.find(p=>p.k===r.k));
      r.trail=series.map(p=>p?.ret??null);r.income=series.map(p=>p?.rev??null);
      r.high=high;r.self=r.label===name;
    }
    const nWeeks=past.filter(x=>x.length).length;
    table('paths','Retention by '+field.toLowerCase()+', '+nWeeks+(nWeeks===1?' week':' weeks'),[col('label',field,'label'),col('ret','Traders','spark'),col('rev','Implied revenue','income')],rows);
    table('returns','Traders by '+field.toLowerCase(),[col('label',field,'label'),col('count','Prior'),col('back','Returned'),col('ret','Retained','pct')],rows);
    table('revenue','Implied gross revenue',[col('label',field,'label'),col('base','Prior','usd'),col('earned','Now','usd'),col('rev','Retained','pct')],rows);
    sections.push(revenuePerTrader(rows,field));
  } else {
    const i=file.dates.indexOf(key),j=file.dates.indexOf(before);
    if(i<0)return vm;
    const payer=id==='rt.tiers', follow=!payer&&cfg.view==='follow';
    const fields=payer?['pay0','pay1','pay2','pay3','pay4','pay5']:['continued','fresh','recent','reactivated'];
    const names=payer?['<$10','$10–$100','$100–$1K','$1K–$10K','$10K–$100K','$100K+']:['Retained','New','Short break','Reactivated'];
    const rows=fields.map((k,rank)=>({k,rank,label:names[rank],now:file[k][i],prior:file[k][j],delta:j<0?null:file[k][i]-file[k][j]}));
    if(follow) {
      head('Reactivated trader retention',file.follow[i],file.follow[j],'pct');
      tiles(['Reactivated',file.reactivated[i]],['Back next week',file.again[i]]);
      sections.push(...recovery(file,i));
      table('cohorts','Reactivated traders by week',[col('label','Week ended','label'),col('n','Traders'),col('back','Returned'),col('rate','Retained','pct')],
       file.dates.slice(0,i+1).map((d,l)=>({k:d,rank:-l,label:fmtDay(d),n:file.reactivated[l],back:file.again[l],rate:file.follow[l]})).reverse().slice(0,6));
    } else {
      const selected=m.iso || (payer ? cfg.band : null), focus=rows.find(r=>r.k===selected);
      const isolated=isolatedWeek(m,key);
      if (isolated?.unit==='pct') {
        const prior = j>=0 && file.payAll[j]>0 && focus ? focus.prior/file.payAll[j] : null;
        head(isolated.label+' share',isolated.value,prior,'pct');
      } else if(focus)head(payer?'Traders in '+focus.label+' tier':focus.label+' traders',focus.now,focus.prior,'count');
      else head('Weekly traders',file.payAll[i],file.payAll[j],'count');
      sections.push(mixHistory(rows,file,i,payer,selected));
      if(payer){
        vm.needs=['size-cohorts'];
        sections.push(payerReturns(file,i,peek('size-cohorts'),selected));
      } else sections.push(activityBridge(file,i));
      if(j>=0)sections.push({k:'change',kind:'bars',title:payer?'Weekly change by payer tier':'Weekly change by activity',unit:'count',name:'Change',sign:true,
        rows:rows.map(r=>({label:r.label,value:r.delta,color:r.delta<0?'coral':'blue'}))});
      table('comp',payer?'Payer tiers versus last week':'Activity versus last week',[col('label',payer?'Tier':'Activity','label'),col('prior','Prior'),col('now','Now'),col('delta','Change','signed')],rows);
    }
  }
  vm.sections=sections.filter(Boolean).map(s=>drawn(s,c));
  return vm;
}

function viewModel() {
  const vm=basicView(), lv=top(), c=cardOf(lv.card);
  vm.spec=c&&analysisSpec(lv.card);
  if(!vm.spec||!lv.analysis)return vm;
  const read=n=>{if(!vm.needs.includes(n))vm.needs.push(n);return peek(n)};
  const scope=c.entry.scoped?A.scopeKey():'all.all';
  const baseline=c.entry.drill?.[0]?.k==='venues'?compareOf(lv)?.key:null;
  vm.sections=analysisPanels(lv,c,scope,read,baseline,lastDay()).filter(Boolean).map(s=>drawn(s,c));
  return vm;
}

function basicView() {
  const lv = top(), c = cardOf(lv.card), m = viewOf(lv, c);
  const vm = { title: titleOf(c, lv), when: '', fig: null, delta: null, vs: null, listed: null, sections: [], needs: [], mark: lv.v === 'bucket' ? lv.from : lv.key };
  // the card's own headline as it prints it: its figure and its change
  const hl = c && c.el && c.el.querySelector('.hl');
  vm.own = hl ? { v: ((hl.querySelector('.hl-v') || {}).textContent || '').replace(/\s/g, ''), d: ((hl.querySelector('.hl-d') || {}).textContent || '').replace(/\s/g, '') } : null;
  if(lv.v==='execution')return execution(vm,lv,c);
  if(lv.detail){vm.own=null;vm.sections=detailPanel(vm,c,lv).map(s=>drawn(s,c));return vm;}
  if(weekly(c)){vm.own=null;return retentionPanel(vm,c,m,lv.key);}
  const cmp = compareOf(lv), names = cmpNames(lv, cmp, c);
  vm.vs = names.name;
  vm.fig = figOf(lv);
  vm.delta = vm.fig ? deltaOf(vm.fig.value, (figOf(cmp) || {}).value, deltaKind(c && c.entry.headline, vm.fig.unit), vm.fig.unit) : null;
  const name = lv.v === 'day' ? dayName(lv.key) : lv.v === 'bucket' ? bucketName(lv) : lv.v === 'period' ? periodSpan(lv.key) : pointName(lv);
  vm.when = withLabel(c, name, vm.fig);
  if (lv.v === 'period') {
    vm.needs = ['financials', 'spreads_daily'];
    vm.sections = unshown(periodSections(lv, c), lv, m).map(x => drawn(x, c));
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
  if (lv.card === 'dp.flows') vm.needs.push('flows-daily');
  const ctx = {
    kind: lv.v, key: lv.key, cmpKey: cmp && cmp.key, cur: mk.cur, cmp: mk.cmp, scope, days: drillDays(c.entry),
    // what the point is put against, by its date: under a change chart's title and as the Change column's sub-label
    cmpName: names.name, cmpShort: names.short, spanFrom: priceSpanOf(lv, c).from, priceSpan: priceSpanOf(lv, c).name,
    col: n => colOf(lv, n), cmpCol: n => colOf(cmp, n), file: n => peek(n), colors, view: c.st || {},
  };
  if (lv.card === 'tf.share' && !vm.fig && Number.isFinite(ctx.col('share_oi_7d'))) {
    vm.fig = { value:ctx.col('share_oi_7d'),unit:'pct' };
    vm.delta = deltaOf(vm.fig.value,ctx.cmpCol('share_oi_7d'),'pp','pct');
  }
  const sections = unshown(drillSections(c.entry, ctx), lv, m);
  vm.sections = insights(vm, c.entry, ctx, sections).map(s => drawn(s, c));
  return vm;
}
// a figure the card prints for the point is left out of the tiles (the header keeps its own)
function unshown(sections, lv, m) {
  const shown = shownOf(lv, m);
  return sections.map(s => (s.kind === 'tiles' ? { ...s, tiles: s.tiles.filter(t => t.value == null || !among(t.value, shown)) } : s))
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
  const choose=analysis=>{
    if(!!top().analysis===analysis)return;
    top().analysis=analysis;
    body.scrollTop=0;
    show('fill',false);
  };
  head.summary=h('button',{type:'button',text:'Breakdown',onclick:()=>choose(false)});
  head.analysis=h('button',{type:'button',class:'ins-analysis',onclick:()=>choose(true)});
  head.info=iconBtn('method','Method and sources',()=>{
    const spec=analysisSpec(top().card);
    infoPop(head.info,spec[1],[['Source',spec[2]]]);
  },icon('info'));
  head.tabs=h('div',{class:'ins-views'},h('div',{class:'seg',role:'group','aria-label':'Detail view'},head.summary,head.analysis),head.info);
  head.card = h('section', { class: 'card ins-card' },
    h('header', { class: 'card-head' }, h('div', { class: 'card-t' }, head.title), h('div', { class: 'card-ctl ins-ctl' }, head.prev, head.next, head.link, head.close)),
    head.hl, head.when, head.listed, head.tabs);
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

function paint(vm, how) {
  head.title.textContent = vm.title;
  const expanded=!!(vm.spec&&top().analysis);
  head.tabs.hidden=!vm.spec;
  head.analysis.textContent=vm.spec?.[0]||'';
  head.info.hidden=!expanded;
  head.summary.setAttribute('aria-pressed',String(!expanded));
  head.analysis.setAttribute('aria-pressed',String(expanded));
  root.classList.toggle('is-analysis',expanded);
  // the figure in the headline style, its change in the headlines' delta style; a step ticks it to its new value
  const f = vm.fig, was = head.shown;
  head.shown = f && Number.isFinite(f.value) ? { value: f.value, unit: f.unit } : null;
  const kids = [];
  if (f) {
    const formatted = fmt(f.value, f.unit, { axis: f.precise });
    kids.push(h('span', { class: 'hl-v' }, figure(formatted)));
    // the change, unless the card's own headline prints this figure and this change already (its latest period)
    const d = vm.delta, own = vm.own;
    const bare = t => String(t).replace(/\s/g, '');
    const txt = d && fmt(d.v, d.unit, { sign: true, axis: f.precise, smallPP:true });
    if (d && !(own && own.v === bare(formatted) && own.d === bare(txt))) {
      const dir = /[1-9]/.test(txt) ? (d.v > 0 ? 'up' : 'down') : 'flat';
      kids.push(h('span', { class: `hl-d ${dir}` }, dir === 'flat' ? null : icon(dir), h('span', { text: txt })));
      // what it is put against, by its date, in the label style, as a card's headline names its range
      if (vm.vs) kids.push(h('span', { class: 'hl-l', text: `vs ${vm.vs}` }));
    }
  }
  head.hl.replaceChildren(...(kids.length ? [' ', ...kids] : []));
  head.hl.hidden = !kids.length;
  if (how === 'step' && was && head.shown && was.unit === head.shown.unit && was.value !== head.shown.value) tick(kids[0], was.value, head.shown.value, f.unit);
  head.when.textContent = vm.when;
  head.when.hidden = !vm.when;
  // the day's listings and removals, tickers only, each opening its market's page
  const l = vm.listed, line = [];
  // a period's report, as Variational published it, in the same label style
  if (vm.report) line.push(h('a', { class: 'ins-tk', href: vm.report, target: '_blank', rel: 'noopener noreferrer' }, h('span', { text: 'Biweekly update' }), icon('ext')));
  if (l) {
    [['Listed', l.listed], ['Removed', l.removed]].forEach(([word, ts]) => {
      if (!ts.length) return;
      if (line.length) line.push(h('span', { class: 'ins-sep', 'aria-hidden': 'true', text: '/' }));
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
    s.kind === 'map'||s.model?.legend?.length ? h('div', { class: 'legend' }) : null);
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
  el.querySelector('.card-title').textContent = s.title;addMethod(el,s);
  const bodyEl = el.querySelector(':scope > .card-body');
  if(s.kind==='migration'){bodyEl.replaceChildren(s.render());return;}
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
    el.querySelector('.legend')?.replaceChildren(...s.model.legend.map(l=>h('span',{class:'lg'},h('span',{class:'lg-key line',style:{background:colorOf(l.color)}}),l.label)));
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
 *  sort). `push`: true writes a new history entry, false replaces the current one, undefined leaves the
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
  root.classList.toggle('has-depth',top()?.v==='execution'||top()?.card==='rt.trend');
  if(opening&&phone()&&(top()?.v==='execution'||top()?.card==='rt.trend'))root.classList.add('is-tall');
  place();
  highlightPoint();
  let vm = viewModel();
  if (how === 'open' || how === 'swap'||(how==='fill'&&push===false)) vm.needs.forEach(retryMissing);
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
  if (!vm.sections.length) {
    const failed = vm.needs.some(n => peek(n) === null);
    body.append(h('div',{class:'ins-when',text:failed ? 'Breakdown unavailable' : top().analysis ? 'Insufficient history for this comparison' : 'No breakdown for this period'}));
  }
  said.textContent = [vm.title, vm.when, vm.fig ? fmt(vm.fig.value, vm.fig.unit, { axis: vm.fig.precise }) : ''].filter(Boolean).join(', ');
  // the days either side, so a step lands at once
  const lv = top();
  if (lv.v === 'day' && dayIndex() && drillNeeds(byId(lv.card) || {}).includes('day')) {
    for (const d of [-1, 1]) {
      const nb = neighbour(lv, d);
      if (nb) for (const key of [nb.key, versusDay(nb.key, vsOf(lv))]) {
        if (key >= dayIndex().markets_from && key <= lastDay()) load('day/' + key);
      }
    }
  }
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
  const el = c && !phone() && (lv?.v==='firstAge'||lv?.v==='fixedAge'||lv?.v==='execution'||c.chart || (c.charts && c.charts.length)) ? c.el : null;
  let px = 0;
  if (el) {
    const r = el.getBoundingClientRect(), edge = window.innerWidth - root.offsetWidth;
    // only a card the panel would cut into across most of its width: a full-width one
    const special = lv?.v === 'execution'||lv?.card==='rt.trend';
    const full=r.right+(special ? parseFloat(el.style.getPropertyValue('--ins-room'))||0 : 0);
    if (full > edge && edge - r.left >= (special ? 298 : 480)) px = Math.ceil(full - edge + 16);
  }
  if (roomy && (roomy !== el || !px)) { roomy.parentElement?.style.removeProperty('--rd-offset');roomy.classList.remove('ins-room'); roomy.style.removeProperty('--ins-room'); roomy = null; }
  if (el && px) { if(lv?.v==='execution'||lv?.card==='rt.trend')el.parentElement.style.setProperty('--rd-offset',px+'px');el.style.setProperty('--ins-room', `${px}px`); el.classList.add('ins-room'); roomy = el; }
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
function highlightPoint(clear=false){
  document.querySelectorAll('[data-quote-focus]').forEach(n=>n.removeAttribute('data-quote-focus'));
  document.querySelectorAll('[data-retention-focus]').forEach(el=>el.removeAttribute('data-retention-focus'));
  const lv=top();
  document.documentElement.classList.toggle('rd-sheet',!clear&&!!lv?.detail);
  if(clear||!lv?.detail)return;
  if(lv.v==='execution'){
    cardOf(lv.card)?.el.querySelectorAll('.q-dot').forEach(n=>{if(n.dataset.market===lv.detail)n.setAttribute('data-quote-focus','')});
    return;
  }
  const c=cardOf(lv.card);if(!c)return;
  const m=c.view;
  let selected;
  if(lv.v==='groupWeek'){
    if(lv.key!==isoDay(dayNum(c.cfg.baseline.replace(/^(....)(..)(..)$/, '$1-$2-$3'))+7))return;
    selected=[...c.el.querySelectorAll('tr[data-tier]')].find(el=>detailAt(c,+el.dataset.tier,0)?.detail===lv.detail);
  }else{
    const age=lv.v==='firstAge'?+lv.detail.slice(1)-1:
      (dayNum(lv.key)-dayNum(c.cfg.baseline.replace(/^(....)(..)(..)$/, '$1-$2-$3')))/7-1;
    selected=[...c.el.querySelectorAll('td[data-week="'+age+'"]')].find(el=>{
      const a=detailAt(c,+el.dataset.row,age);return a&&a.detail===lv.detail&&a.key===lv.key;});
  }
  if(!selected)return;
  selected.setAttribute('data-retention-focus','');
  const scroll=selected.closest('.tscroll');
  if(scroll){
    const r=selected.getBoundingClientRect(),box=scroll.getBoundingClientRect();
    const edge=phone()?box.right:Math.min(box.right,window.innerWidth-root.offsetWidth-8);
    const left=box.left+scroll.querySelector('th').getBoundingClientRect().width;
    if(r.right>edge||r.left<left)scroll.scrollLeft+=r.left-(left+edge-r.width)/2;
  }
  if(phone())requestAnimationFrame(()=>reveal(selected));
}
function close({ write = true, from = 0 } = {}) {
  highlightPoint(true);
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
  if(c?.entry.id==='ex.venue' && (d?.quote || m?.execution)){
    const level=executionLevel(c,d.quote||m.cats[d.index]);if(!level)return;
    const opening=!isOpen();stack=[level];more=false;sorts.clear();
    show(opening?'open':'swap',true);return;
  }
  if(d?.point&&weekly(c)){
    const level=detailAt(c,d.row,d.age);
    if(!level)return;
    const opening=!isOpen();stack=[level];more=false;sorts.clear();
    show(opening?'open':'swap',true);return;
  }
  if (!m || !c || !drillsOf(c.entry).length) return;
  const id = el.dataset.card, k = c.charts && c.charts.length ? c.charts.indexOf(chart) : -1, panel = k >= 0 ? k : null;
  // a panel of days only (Deposits) opens on no week or month
  if (drillDayOnly(c.entry) && m.x && m.x[d.index] && m.x[d.index].from !== m.x[d.index].to) return;
  let lv;
  if (m.type === 'waterfall') lv = { v: 'period', card: id, key: m.period };
  else {
    const x = m.x && m.x[d.index];
    if (!x || (c.coverageActive && !Number.isFinite(m.series[0].values[d.index])) || /T/.test(x.key) || (weekly(c) && !weeklyObserved(m, x.key))) return;
    const g = weekly(c) ? 'wk' : (frameOf(c.file, c.cfg && c.cfg.shape) || {}).grain || m.grain;
    if (g === 'p') lv = { v: 'period', card: id, panel, key: x.key };
    else if (g === 'd' && ['w','m'].includes(m.grain) && !m.cat) lv = { v: 'bucket', card: id, panel, key: x.key, from: x.from, to: x.to, by: m.grain === 'm' ? 'm' : 'w' };
    else if (g === 'd') lv = { v: 'day', card: id, panel, key: x.key };
    else lv = { v: 'point', card: id, panel, key: x.key };
  }
  const cur = top();
  if (isOpen() && cur.v === lv.v && cur.card === lv.card && cur.key === lv.key && cur.panel === lv.panel) {
    if (weekly(c)) show('fill');
    return;
  }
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
  const next = !w.detail && lastOf && same(lastOf, w, lastOf.card && byId(lastOf.card) ? lastOf.card : null) ? [{ ...lastOf }] : derive(w);
  // a link to a card that has no panel (any more), or to a market's page: the page, at the card, without a panel
  if (!next) { if (isOpen()) close({ write: false }); clean(); return; }
  const here = current(), page = pathOf(here);
  next.forEach(x => { if (!x.page) { x.page = page; x.href = here; } delete x.vs; });
  const opening = !isOpen(), cur = top(), nt = next[0];
  const how = opening ? 'open' : cur && cur.v === nt.v && cur.card === nt.card ? 'step' : 'swap';
  nt.analysis = q.get('analysis') === '1' && !!analysisSpec(nt.card || '');
  stack = next;
  // an old link's Versus or segment is ignored, and the address drops it so a copied link no longer carries it
  show(how, q.has('vs') || q.has('seg') ? false : undefined);
}
// the address without a level the panel does not open (a card without a drill, a half-hourly reading, a market's day)
function clean() { quiet = true; A.write(history.state, false); quiet = false; }

// the level an address names, read from the card's catalog entry (its drawing may still be on its way)
function derive(w) {
  const at = pathOf(current()), pre = MARKETS ? pathTo(`${MARKETS.id}/`) : null;
  if (pre && at.startsWith(pre)) return null;
  if(w.card==='ex.venue'){
    const level=executionLevel(cardOf(w.card),w.detail);return level&&level.key===w.at?[level]:null;
  }
  const e = w.card ? byId(w.card) : null;
  if (!e || !drillsOf(e).length || !cardOf(w.card)) return null;
  const c = cardOf(w.card), m = viewOf({}, c), shape = e.shape || '';
  if(weekly(c)&&w.detail){const cell=findLevel(c,w);return cell?[cell]:null;}
  if (weekly(c)) return weeklyObserved(m,w.at) ? [{v:'point',card:w.card,key:w.at}] : null;
  if (shape === 'periods' || shape.startsWith('ends:') || e.form === 'waterfall') {
    const P = (peek('financials') || {}).periods || [], i = P.some(p => p.end === w.at) ? P.findIndex(p => p.end === w.at) : periodOf(P, w.at);
    return P.length && i < 0 ? null : [{ v: 'period', card: w.card, key: i >= 0 ? P[i].end : w.at }];
  }
  if (shape === 'monthly' || e.file === 'flow') return !w.by && sourceOf({card:w.card}).has(w.at) ? [{ v: 'point', card: w.card, key: w.at }] : null;
  if (c.coverageActive && c.st.coverageView !== 'four-venue') return null;
  if (w.by === 'w' || w.by === 'm') {
    if (drillDayOnly(e)) return null;
    const x = m?.x?.find(p => p.key === w.at);
    if (!x || m.grain !== w.by) return null;
    const {from, to} = x;
    return [{ v: 'bucket', card: w.card, key: w.at, from, to, by: w.by }];
  }
  if (w.by || !sourceOf({card:w.card}).has(w.at)) return null;
  return [{ v: 'day', card: w.card, key: w.at }];
}

/** The cards were drawn again (another range, tab or control): read them again, in place. A card that is gone, or whose
 *  chart answers no click now (half-hourly readings at 7D), closes the panel. */
function refresh() {
  if (!isOpen()) return;
  const lv = top(), c = cardOf(lv.card), m = viewOf(lv, c);
  if (lv.v === 'execution') {
    const current = executionLevel(c, lv.detail);
    if (!current) { close(); return; }
    // The snapshot rolls over at midnight. Replace the selected date without a history entry.
    const rolled = lv.key !== current.key;
    lv.key = current.key;
    return show('fill', rolled ? false : undefined);
  }
  if (!c || (lv.v === 'bucket' && m && m.grain !== lv.by) || (m && m.pick === false) || (weekly(c)&&(lv.detail?!findLevel(c,lv):!weeklyObserved(m,lv.key)))) { close(); return; }
  show('fill');
}

// ---------- keys, a tap outside, the sheet's handle ----------
function onKey(e) {
  if (e.key === 'Escape' && document.querySelector('#layer .pop')) return;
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
  if (e.target.closest && e.target.closest('.plot,.q-plot, #layer, .qs, .toast')) return;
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
    levels: stack.map(x => ({ ...x })), title: head.title.textContent, when: head.when.textContent, listed: head.listed.hidden ? '' : head.listed.textContent,
    versus: head.hl.querySelector('.hl-l') ? head.hl.querySelector('.hl-l').textContent : null, sections: [...body.children].map(e => e.dataset.k),
  } : null),
});
