// The inspector: a click on a bar, a point, a period or a stage opens the next level beside the page, as a panel on the
// right edge (a sheet from the bottom on a phone); a click inside it goes one level further: a bucket's days, a day's
// segments and markets, a market's own page with the day kept, a half-hourly reading, a period's statement and days, the
// report itself. It reads what is already on the site: the day files (data/day/<date>.json), the card's own series
// (card.js `at`), financials.json and the files a home card reads; a change is put as the cards' headlines put it
// (card.js change()). It loads on the first click, with its stylesheet, so no page's first paint changes. app.js hands it
// the clicks (`vm:pick` from chart.js, `vm:inspect` from the run-rate strip) and keeps its level in the address.

import { load, peek, frame } from './data.js';
import { fmt, fmtDate, fmtSpan, fmtMonth } from './format.js';
import { byId, PAGES } from './catalog.js';
import { change, headlineOf, figure } from './card.js';
import { markAt } from './chart.js';
import { h, icon, toast, copyText } from './ui.js';
import { stylesheet } from './route.js';
import {
  dayName, stampName, isStamp, SEGMENT_TAB, segLabel, measureOf, sameDay, blockOf, segments, markets, marketCount,
  nextIndex, bucketSpan, daysOf, periodOf, rangeFor, deltaKind, STAGES, addressOf, wanted, same,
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
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const phone = () => window.matchMedia('(max-width: 760px)').matches;
const top = () => stack[stack.length - 1] || null;
const isOpen = () => !!root && !root.hidden && stack.length > 0;
const pathOf = hash => String(hash || '').split('?')[0];
const MARKETS = PAGES.find(p => p.sub === 'market');

/** Start with the shell; resolves once the stylesheet is in, so the panel never shows unstyled. */
export function start(app) {
  A = app;
  const ctl = { pick, stage, sync, refresh, address };
  app.inspector = ctl;
  return stylesheet('css/inspect.css').then(() => ctl);
}

/** The panel's place in the address while it is open: the card it is on and its level's parameters (inspect-core). */
function address() {
  if (quiet) return null;
  const lv = top();
  if (lv && lv.page === pathOf(location.hash)) return { card: lv.card && byId(lv.card) ? lv.card : null, params: addressOf(lv) };
  // a page on its way in (a link, Back, a market from a row) that the panel has not caught up with: the address keeps
  // what it names until the page is drawn and the panel follows it (sync)
  return held();
}
function held() {
  const q = new URLSearchParams(location.hash.split('?')[1] || ''), w = wanted(q);
  if (!w) return null;
  return { card: w.card, params: w.stage ? [['stage', w.stage]] : addressOf({ key: w.at, by: w.by, seg: w.seg }) };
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

// The figure a card gives for one date (or reading, or period) of its file: the whole behind a split or a stack (or the
// plus side less the minus side), the one series, the headline's own series among several, the headline's column behind
// two mirrored sides (a market's long and short), else the first series that has a value.
function figureAt(c, m, key) {
  if (!c || !c.cfg || !m || typeof m.at !== 'function') return null;
  const got = m.at(key);
  if (!got) return null;
  const unit = c.cfg.unit, hd = c.entry.headline;
  if (got.total != null) return { value: got.total, unit };
  const has = got.parts.filter(p => p.value != null);
  if (got.parts.length === 1) return has.length ? { value: has[0].value, unit } : null;
  if (hd && hd.col) {
    const own = got.parts.find(p => p.col === hd.col);
    if (own) return own.value == null ? null : { value: own.value, unit };
    if (c.cfg.mirror) { const v = colAt(frameOf(c.file, c.cfg.shape), hd.col, key); if (v != null) return { value: v, unit: hd.unit || unit }; }
  }
  return has.length ? { value: has[0].value, unit } : null;
}

// ---------- each level: what it is about, the keys it steps through, its figure ----------
// A level is plain data (it rides in the history entry): { v, card, panel, key, from, to, by, seg, src, t, stage, page, href }.
//   bucket  a week or a month of a daily card     day      one UTC day          reading  one half-hourly reading
//   point   one value of a monthly or weekly file period   one report period    stage    one stage of the strip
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
      if (m && m.type === 'time') return figureAt(c, m, k);
      // the waterfall's first line, or gross revenue when no card asked
      const f = c && c.cfg && c.cfg.steps ? c.cfg.steps[0].field : 'spreads_paid';
      return p[f] == null ? null : { value: p[f], unit: 'usd' };
    };
    return { title: c ? titleOf(c, lv) : 'Gross revenue', keys: P.map(p => p.end), fig };
  }
  const fr = c && frameOf(c.file, c.cfg && c.cfg.shape);
  return { title: titleOf(c, lv), keys: fr ? fr.dates : [], fig: k => figureAt(c, m, k) };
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
  if (!lv || lv.v === 'stage') return null;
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
  const k = nextIndex(src.keys.length, i, dir, j => !!src.fig(src.keys[j]));
  return k < 0 ? null : { key: src.keys[k] };
}
const shiftDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const shiftMonth = (d, n) => { const t = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1 + n, 1)); return t.toISOString().slice(0, 10); };

// ---------- names ----------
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
  if (lv.v === 'stage') return STAGES[lv.stage];
  if (lv.v === 'bucket') return bucketName(lv, true);
  if (lv.v === 'period') return periodSpan(lv.key, true);
  if (lv.v === 'reading') return stampName(lv.key, true);
  if (lv.v === 'day' && lv.seg) return segLabel(lv.seg);
  if (lv.v === 'day' && lv.t && lv.first) return lv.t;
  // the same day on another card (a row of Same day): the card's name
  if (lv.v === 'day' && prev && prev.v === 'day' && prev.key === lv.key && prev.card !== lv.card && byId(lv.card)) return byId(lv.card).title;
  if (lv.v === 'day') return dayName(lv.key, true);
  return pointName(lv);
}
function pointName(lv) {
  const m = viewOf(lv, cardOf(lv.card)), x = m && m.x ? m.x.find(p => p.key === lv.key) : null;
  return x ? x.label : fmtDate(lv.key);
}
const AGO = { bucket: lv => (lv.by === 'w' ? 'week' : 'month'), day: () => 'day', reading: () => 'reading', period: () => 'period', point: () => 'value' };

// ---------- the views: what the header says and what rows lie beneath ----------
const segRow = (s, lv) => ({ k: s.k, label: s.label, value: fmt(s.value, 'usd'), share: s.share, p: fmt(s.share, 'pct'), color: s.color, on: lv.seg === s.k, go: () => narrow(s.k) });

function daySections(lv, c, m, day) {
  const out = [];
  const measure = lv.src === 'implied' ? 'revenue' : c ? measureOf(c.entry, c.cfg) : null;
  const block = blockOf(day, measure);
  const segs = segments(block);
  if (segs.length) out.push({ k: 'seg', label: 'Segments', bar: true, p: true, rows: segs.map(s => segRow(s, lv)) });
  const ms = markets(block, lv.seg, more);
  if (ms.length) {
    const n = marketCount(block, lv.seg);
    out.push({
      k: 'mk', label: 'Markets', rank: true, bar: true, p: true,
      more: n > 10 ? { on: more, toggle: () => { more = !more; show('step'); } } : null,
      rows: ms.map(r => ({ k: r.k, rank: r.rank, label: r.label, value: fmt(r.value, 'usd'), share: r.share, p: fmt(r.share, 'pct'), color: r.color, go: () => toMarket(r.k, lv.key) })),
    });
  }
  // the card's own parts, where the day file has no segments for it (a stack, two mirrored sides, several lines)
  if (!segs.length && c && m && typeof m.at === 'function') {
    const got = m.at(lv.key), parts = got ? got.parts.filter(p => p.value != null) : [];
    if (parts.length > 1) {
      const whole = got.total, bars = !!m.stacked && whole > 0 && parts.every(p => p.value >= 0);
      out.push({ k: 'parts', bar: bars, p: bars, rows: parts.map(p => ({ k: p.col, label: p.label, value: fmt(p.value, c.cfg.unit), share: bars ? p.value / whole : null, p: bars ? fmt(p.value / whole, 'pct') : '', color: p.color })) });
    }
  }
  const same = sameDay(day, measure);
  if (same.length) out.push({ k: 'same', label: 'Same day', rows: same.map(s => ({ k: s.k, label: s.label, value: fmt(s.value, s.unit), go: () => toCard(s.home, lv.key, s.q) })) });
  const tickers = (k, label) => {
    const list = day && Array.isArray(day[k]) ? day[k].map(String).filter(t => /^[A-Za-z0-9._-]{1,40}$/.test(t)) : [];
    if (list.length) out.push({ k, label, rows: list.map(t => ({ k: t, label: t, value: '', go: () => toMarket(t, lv.key) })) });
  };
  tickers('listed', 'Listed');
  tickers('removed', 'Removed');
  const ev = day && Array.isArray(day.events) ? day.events.filter(e => typeof e === 'string') : [];
  if (ev.length) out.push({ k: 'events', label: 'Events', rows: ev.map((e, i) => ({ k: `e${i}`, label: e, value: '' })) });
  return out;
}

// A market's figures for a day (its daily file) or a reading (its half-hourly block): volume, open interest and its two
// sides, funding or financing, slippage at the three sizes. The header's own figure is not repeated.
function marketSections(file, key, own) {
  const fr = frameOf(file), at = col => colAt(fr, col, key);
  if (!fr || fr.dates.indexOf(key) < 0) return [];
  const swap = file.type === 'swap' || (!at('funding_ann') && (at('fin_long_ann') != null || at('fin_short_ann') != null));
  const row = (col, label, unit) => (col === own || at(col) == null ? null : { k: col, label, value: fmt(at(col), unit) });
  const main = [row('vol24h', 'Volume, trailing 24h', 'usd'), row('oi', 'Open interest, one-sided', 'usd')]
    .concat(swap ? [row('fin_long_ann', 'Longs pay', 'rate'), row('fin_short_ann', 'Shorts receive', 'rate')] : [row('funding_ann', 'Funding, annualised', 'rate')], [row('ls_ratio', 'Long/short ratio', 'ratio')]).filter(Boolean);
  const ls = at('long_share');
  const side = (col, label, color, share) => (at(col) == null ? null : { k: col, label, value: fmt(at(col), 'usd'), share, p: share == null ? '' : fmt(share, 'pct'), color });
  const sides = [side('oi_long', 'Long', 'long', ls), side('oi_short', 'Short', 'short', ls == null ? null : 1 - ls)].filter(Boolean);
  const slip = [row('slip1k_bps', '$1K', 'bps'), row('slip100k_bps', '$100K', 'bps'), row('slip1m_bps', '$1M', 'bps')].filter(Boolean);
  return [
    main.length ? { k: 'main', rows: main } : null,
    sides.length ? { k: 'sides', label: 'Open interest', bar: ls != null, p: ls != null, rows: sides } : null,
    slip.length ? { k: 'slip', label: 'Slippage, quoted', rows: slip } : null,
  ].filter(Boolean);
}

function periodSections(lv) {
  const F = peek('financials'), P = (F && F.periods) || [], i = P.findIndex(p => p.end === lv.key), p = P[i], q = P[i - 1];
  if (!p) return [];
  const out = [];
  // the statement's lines in its own order (fin.table), each with its change against the period before
  const lines = ((byId('fin.table') || {}).lines || []).filter(l => p[l.field] != null).map(l => {
    const unit = l.unit === 'bare' ? 'bps' : l.unit;
    const d = q ? change(p[l.field], q[l.field], deltaKind(null, unit)) : null;
    const txt = d && Number.isFinite(d.v) ? fmt(d.v, d.unit || unit, { sign: true }) : '';
    return { k: l.field, label: l.label.replace(/, bps$/, ''), value: fmt(p[l.field], unit), p: txt, dir: /[1-9]/.test(txt) ? (d.v > 0 ? 'up' : 'down') : '', strong: !!l.strong };
  });
  if (lines.length) out.push({ k: 'lines', p: true, rows: lines });
  // implied gross revenue for each day of the period, each opening that day
  const S = frameOf(peek('spreads_daily'));
  if (S && p.start) {
    const days = daysOf(p.start, p.end).map(d => [d, colAt(S, 'implied', d)]).filter(x => x[1] != null);
    const most = Math.max(0, ...days.map(x => x[1]));
    if (days.length) out.push({ k: 'days', label: 'Implied gross revenue, daily', bar: most > 0, rows: days.map(([d, v]) => ({ k: d, label: dayName(d, true), value: fmt(v, 'usd'), share: most ? Math.max(0, v) / most : 0, go: () => descend({ v: 'day', card: lv.card, panel: lv.panel, key: d, by: 'd', src: 'implied' }) })) });
  }
  if (typeof p.source_url === 'string' && /^https:\/\//.test(p.source_url)) out.push({ k: 'src', rows: [{ k: 'report', label: 'Report', value: '', href: p.source_url }] });
  return out;
}

// ---------- the run-rate strip's stages (spec 01): each row is a figure a home card already prints, and opens it ----------
const cardLink = (id, ctl, q) => {
  const e = byId(id);
  if (!e) return null;
  const s = new URLSearchParams(q || {});
  s.set('range', A.G.range); s.set('card', id);
  Object.entries(ctl || {}).forEach(([k, v]) => s.set(k, v));
  return `#/${e.tab}?${s}`;
};
// what a card prints as its headline (or a tile's figure), with its controls set as given
function printed(id, ctl) {
  const e = byId(id);
  if (!e) return null;
  const file = peek(e.file);
  if (!file) return null;
  let cfg = { ...e };
  (e.controls || []).forEach(c => { const o = c.options.find(x => x.v === ((ctl || {})[c.key] || c.default || c.options[0].v)); if (o && o.set) cfg = { ...cfg, ...o.set }; });
  if (e.figure) { const v = e.figure.path.split('.').reduce((o, k) => (o == null ? o : o[k]), file); return v == null ? null : { value: v, unit: e.figure.unit, label: '' }; }
  try { return headlineOf(e, cfg, file, A); } catch { return null; }
}
const pointer = (label, id, ctl, q, sub) => {
  const f = printed(id, ctl), href = cardLink(id, ctl, q);
  return f && f.value != null ? { k: `${id}:${JSON.stringify(ctl || {})}`, label, sub: sub === undefined ? f.label : sub, value: fmt(f.value, f.unit), go: href ? () => A.go(href, null) : null } : null;
};
const fileOf = id => (byId(id) || {}).file;
const latestPeriod = () => { const P = (peek('financials') || {}).periods || []; return P[P.length - 1] || null; };
const periodRow = (label, field, unit, id) => {
  const p = latestPeriod(), href = cardLink(id);
  return p && p[field] != null ? { k: field, label, value: fmt(p[field], unit), go: href ? () => A.go(href, null) : null } : null;
};
const STAGE_VIEW = {
  accounts: {
    needs: () => [fileOf('ac.traded'), fileOf('ac.volper')],
    rows: () => [
      { k: 'traded', rows: [['1d', '1 day'], ['7d', '7 days'], ['30d', '30 days']].map(([w, l]) => pointer(l, 'ac.traded', { window: w }, null, '')) },
      { k: 'more', rows: [pointer('Accounts first funded', 'ac.new'), pointer('Volume per active account', 'ac.volper')] },
    ],
  },
  volume: {
    needs: () => ['day/index'].concat(peek('day/index') ? [`day/${peek('day/index').last}`] : []),
    rows: () => {
      const d = lastDay(), day = peek(`day/${d}`), block = day && day.volume;
      const segs = segments(block).map(s => ({ ...segRow(s, {}), go: () => { const href = cardLink('mk.volume', null, SEGMENT_TAB[s.k]); if (href) A.go(href, null); } }));
      const ms = markets(block, null, false).slice(0, 5).map(r => ({ k: r.k, rank: r.rank, label: r.label, value: fmt(r.value, 'usd'), share: r.share, p: fmt(r.share, 'pct'), color: r.color, go: () => toMarket(r.k, null) }));
      return [
        { k: 'seg', label: dayName(d), bar: true, p: true, rows: segs },
        { k: 'mk', label: 'Markets', rank: true, bar: true, p: true, rows: ms },
      ];
    },
  },
  gross_revenue: {
    needs: () => ['financials'],
    rows: () => {
      const P = (peek('financials') || {}).periods || [];
      const live = document.querySelector('#live .live-k .live-v');
      const today = live && /\d/.test(live.textContent) ? { k: 'live', label: 'Implied gross revenue today', value: live.textContent.trim(), go: () => { const el = document.getElementById('live'); if (el) el.scrollIntoView({ block: 'start', behavior: calm() ? 'auto' : 'smooth' }); } } : null;
      return [
        { k: 'now', rows: [pointer('Gross revenue', 'ov.revenue'), periodRow('Gross revenue per dollar of volume', 'spreads_bps', 'bps', 'fin.perdollar'), today] },
        { k: 'periods', label: 'Periods', rows: P.slice(-8).reverse().map(p => ({ k: p.end, label: fmtSpan(p.start || p.end, p.end), value: fmt(p.spreads_paid, 'usd'), go: () => descend({ v: 'period', key: p.end, by: 'p' }) })) },
      ];
    },
  },
  net_profit: {
    needs: () => ['financials'],
    rows: () => {
      const p = latestPeriod();
      return [{ k: 'lines', label: p ? fmtSpan(p.start || p.end, p.end) : '', rows: [
        periodRow('Market-making costs', 'mm_costs', 'usd', 'fin.waterfall'), periodRow('Net revenue', 'net_revenue', 'usd', 'fin.waterfall'),
        periodRow('Rewards', 'rewards', 'usd', 'fin.waterfall'), periodRow('Net profit', 'net_profit', 'usd', 'fin.waterfall'),
        periodRow('Net revenue margin', 'net_revenue_margin', 'pct', 'fin.margins'), periodRow('Net profit margin', 'net_profit_margin', 'pct', 'fin.margins'),
      ] }];
    },
  },
  treasury: {
    needs: () => [fileOf('tr.t_onchain'), 'financials'],
    rows: () => [{ k: 'tr', rows: [
      pointer('Holdings, on-chain', 'tr.t_onchain'), pointer('Inflow, daily average', 'tr.t_inflow'), pointer('Inflow, annualised', 'tr.t_annual'),
      periodRow('Share of gross revenue', 'treasury_share', 'pct', 'tr.share'),
    ] }],
  },
  fdv: {
    needs: () => [fileOf('var.fdv'), fileOf('var.t_fdvrev')],
    rows: () => [{ k: 'fdv', rows: [
      pointer('Implied FDV', 'var.fdv', null, null, ''), pointer('FDV to gross revenue', 'var.t_fdvrev', null, null, ''), pointer('Treasury inflow to FDV', 'var.t_inflow', null, null, ''),
      pointer('Token launch by date', 'var.launch'),
    ] }],
  },
};

// The header and the rows of the top level, from what is in memory now; `needs` names the files still to come.
function viewModel() {
  const lv = top(), c = cardOf(lv.card), m = viewOf(lv, c);
  const vm = { subject: '', title: '', fig: null, delta: null, ago: (AGO[lv.v] || (() => ''))(lv), sections: [], needs: [], mark: null };
  vm.crumbs = stack.length > 1 ? stack.map((x, k) => ({ k, label: crumbName(x, stack[k - 1]) })) : [];
  const deltaOf = (cur, prev, unit) => {
    if (!cur || !prev) return null;
    const d = change(cur.value, prev.value, deltaKind(c && c.entry.headline, unit));
    return d && Number.isFinite(d.v) ? { ...d, unit: d.unit || unit } : null;
  };
  if (lv.v === 'stage') {
    const sv = STAGE_VIEW[lv.stage];
    vm.subject = STAGES[lv.stage]; vm.title = lv.title || '';
    vm.needs = sv ? sv.needs().filter(Boolean) : [];
    vm.sections = sv ? sv.rows().map(s => ({ ...s, rows: s.rows.filter(Boolean) })).filter(s => s.rows.length) : [];
    return vm;
  }
  if (lv.v === 'bucket') {
    const f = bucketFig(lv), nb = neighbour(lv, -1), pf = nb ? bucketFig({ ...lv, ...nb }) : null;
    vm.subject = bucketName(lv); vm.title = titleOf(c, lv); vm.mark = lv.from;
    if (f) {
      vm.fig = f; vm.delta = deltaOf(f, pf, f.unit);
      // each day's bar against the bucket's largest day, so the shape of the week or month reads
      const top = Math.max(...f.days.map(x => x[1].value)), bars = top > 0 && f.days.every(x => x[1].value >= 0);
      vm.sections.push({ k: 'days', label: 'Days', bar: bars, rows: f.days.map(([d, x]) => ({ k: d, label: dayName(d, true), value: fmt(x.value, x.unit), share: bars ? x.value / top : null, go: () => descend({ v: 'day', card: lv.card, panel: lv.panel, key: d }) })) });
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
    vm.subject = periodSpan(lv.key);
    vm.needs = ['financials', 'spreads_daily'];
    vm.sections = periodSections(lv);
  } else if (lv.v === 'day') {
    vm.subject = dayName(lv.key);
    if (t) {
      vm.needs = [`market/${t}`];
      vm.sections = marketSections(peek(`market/${t}`), lv.key, c && c.entry.headline && c.entry.headline.col);
    } else {
      vm.needs = [`day/${lv.key}`, 'day/index'].concat(lv.src === 'implied' ? ['spreads_daily', 'financials'] : []);
      vm.sections = daySections(lv, c, m, peek(`day/${lv.key}`));
    }
  } else if (lv.v === 'reading') {
    vm.subject = stampName(lv.key);
    vm.sections = t && c ? marketSections(c.file, lv.key, c.entry.headline && c.entry.headline.col) : daySections(lv, c, m, null);
  } else {
    vm.subject = pointName(lv);
    vm.sections = daySections(lv, c, m, null);
  }
  return vm;
}

// ---------- the panel ----------
function iconBtn(cls, label, onclick, kid) { return h('button', { class: `icon-btn ins-${cls}`, type: 'button', 'aria-label': label, title: label, onclick }, kid); }

function build() {
  root = h('aside', { class: 'ins', role: 'dialog', 'aria-modal': 'false', 'aria-labelledby': 'ins-s', tabindex: '-1', hidden: true });
  const grip = h('div', { class: 'ins-grip', 'aria-hidden': 'true' }, h('span'));
  head.crumbs = h('nav', { class: 'ins-crumbs', 'aria-label': 'Path' });
  head.subject = h('h2', { class: 'ins-s', id: 'ins-s' });
  head.prev = iconBtn('prev', 'Previous', () => step(-1), icon('prev'));
  head.next = iconBtn('next', 'Next', () => step(1), icon('next'));
  head.link = iconBtn('link', 'Copy link', () => copyText(location.href).then(() => toast('Link copied')), glyph('link'));
  head.close = iconBtn('close', 'Close', () => close(), glyph('close'));
  head.title = h('div', { class: 'ins-t' });
  head.fig = h('div', { class: 'ins-f' });
  head.el = h('header', { class: 'ins-head' }, head.crumbs,
    h('div', { class: 'ins-top' }, head.subject, h('div', { class: 'ins-ctl' }, head.prev, head.next, head.link, head.close)), head.title, head.fig);
  body = h('div', { class: 'ins-body' });
  said = h('div', { class: 'sr', role: 'status', 'aria-live': 'polite' });
  root.append(grip, head.el, body, said);
  document.body.append(root);
  root.addEventListener('keydown', onKey);
  body.addEventListener('click', e => {
    const r = e.target.closest && e.target.closest('.ins-r');
    if (r && r.__go) { e.preventDefault(); r.__go(); }
  });
  head.crumbs.addEventListener('click', e => { const b = e.target.closest && e.target.closest('button[data-k]'); if (b) up(+b.dataset.k); });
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
    if (i) crumbs.push(h('span', { class: 'ins-sep', 'aria-hidden': 'true', text: '›' }));
    crumbs.push(i === vm.crumbs.length - 1 ? h('span', { 'aria-current': 'location', text: x.label }) : h('button', { type: 'button', 'data-k': String(x.k), text: x.label }));
  });
  head.crumbs.replaceChildren(...crumbs);
  head.crumbs.hidden = !crumbs.length;
  head.subject.textContent = vm.subject;
  head.title.textContent = vm.title;
  head.title.hidden = !vm.title;
  const f = vm.fig, kids = [];
  if (f) {
    kids.push(h('span', { class: 'ins-fv' }, figure(fmt(f.value, f.unit))));
    const d = vm.delta;
    if (d) {
      const txt = fmt(d.v, d.unit, { sign: true }), dir = /[1-9]/.test(txt) ? (d.v > 0 ? 'up' : 'down') : 'flat';
      kids.push(h('span', { class: `ins-d ${dir}`, title: `Change versus the previous ${vm.ago}` }, dir === 'flat' ? null : icon(dir), h('span', { text: txt })));
    }
  }
  head.fig.replaceChildren(...kids);
  head.fig.hidden = !kids.length;
  head.prev.disabled = !neighbour(top(), -1);
  head.next.disabled = !neighbour(top(), 1);
  head.prev.hidden = head.next.hidden = top().v === 'stage';
  rows(vm.sections, how);
}

// Sections and rows are kept by key, so a step to the next day moves each row to its new place and each bar to its new
// length (short and eased; at once under reduced motion), and focus stays on the row it was on.
function rows(sections, how) {
  const animate = how === 'step' && !calm() && !root.hidden;
  const was = animate ? new Map([...body.querySelectorAll('.ins-r')].map(r => [`${r.parentNode.parentNode.dataset.k}|${r.dataset.k}`, r.getBoundingClientRect().top])) : null;
  const focus = document.activeElement && body.contains(document.activeElement) ? document.activeElement : null;
  const fk = focus && focus.closest('.ins-r') ? `${focus.closest('.ins-sec').dataset.k}|${focus.closest('.ins-r').dataset.k}` : null;
  const old = new Map([...body.children].map(s => [s.dataset.k, s]));
  const secs = sections.map(s => {
    const shape = [s.rank, s.bar, s.p].map(Number).join('');
    let el = old.get(s.k);
    if (!el || el.dataset.shape !== shape) {
      el = h('section', { class: 'ins-sec', 'data-k': s.k, 'data-shape': shape }, h('div', { class: 'ins-h' }), h('div', { class: 'ins-rows' }));
    }
    el.classList.toggle('has-n', !!s.rank); el.classList.toggle('has-b', !!s.bar); el.classList.toggle('has-p', !!s.p);
    const hd = el.firstChild, list = el.lastChild;
    const label = s.label ? [h('h3', { class: 'ins-hl', text: s.label })] : [];
    if (s.more) {
      const b = h('button', { class: 'ins-more', type: 'button', 'aria-pressed': String(!!s.more.on), text: 'All' });
      b.addEventListener('click', s.more.toggle);
      label.push(b);
    }
    hd.replaceChildren(...label);
    hd.hidden = !label.length;
    el.classList.toggle('no-h', !label.length);
    const kept = new Map([...list.children].map(r => [r.dataset.k, r]));
    list.replaceChildren(...s.rows.map(r => {
      const kind = r.href ? 'A' : r.go ? 'BUTTON' : 'DIV';
      let e = kept.get(r.k);
      if (!e || e.tagName !== kind) e = rowEl(kind, r.k, animate && !!s.bar);
      fill(e, r, s);
      return e;
    }));
    return el;
  });
  body.replaceChildren(...secs);
  if (fk) {
    const [sk, rk] = fk.split('|'), again = body.querySelector(`.ins-sec[data-k="${CSS.escape(sk)}"] .ins-r[data-k="${CSS.escape(rk)}"]`);
    (again || root).focus({ preventScroll: true });
  }
  if (!was) return;
  const t = { duration: 180, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' };
  body.querySelectorAll('.ins-r').forEach(r => {
    const y0 = was.get(`${r.parentNode.parentNode.dataset.k}|${r.dataset.k}`);
    if (y0 == null) { r.animate([{ opacity: 0 }, { opacity: 1 }], t); return; }
    const dy = y0 - r.getBoundingClientRect().top;
    if (Math.abs(dy) > 0.5) r.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], t);
  });
}

function rowEl(kind, k, grow) {
  const e = document.createElement(kind.toLowerCase());
  e.className = 'ins-r';
  e.dataset.k = k;
  if (kind === 'BUTTON') e.type = 'button';
  if (kind === 'A') { e.target = '_blank'; e.rel = 'noopener noreferrer'; }
  const bar = h('i');
  // a new row's bar grows from nothing on a step, as the kept rows' bars ease to their new lengths
  if (grow) bar.style.transform = 'scaleX(0)';
  e.append(h('span', { class: 'ins-n' }), h('span', { class: 'ins-l' }, h('span', { class: 'ins-lt' }), h('span', { class: 'ins-lq' })),
    h('span', { class: 'ins-b', 'aria-hidden': 'true' }, bar), h('span', { class: 'ins-p' }), h('span', { class: 'ins-v' }), h('span', { class: 'ins-c', 'aria-hidden': 'true' }));
  return e;
}

function fill(e, r, s) {
  const [n, l, b, p, v, c] = e.children;
  e.__go = r.go || null;
  if (r.href) e.href = r.href;
  n.textContent = r.rank != null ? String(r.rank) : '';
  l.firstChild.textContent = r.label;
  l.lastChild.textContent = r.sub || '';
  e.classList.toggle('is-strong', !!r.strong);
  if (s.bar) {
    const k = Math.max(0, Math.min(1, r.share || 0)), i = b.firstChild;
    i.style.background = `var(--s-${r.color || 'blue'})`;
    // a bar that starts from nothing (a new row on a step) grows once its first frame is drawn; a kept one eases (CSS)
    if (i.style.transform === 'scaleX(0)' && k > 0) requestAnimationFrame(() => requestAnimationFrame(() => { i.style.transform = `scaleX(${k})`; }));
    else i.style.transform = `scaleX(${k})`;
  }
  p.textContent = r.p || '';
  p.className = 'ins-p' + (r.dir ? ` is-${r.dir}` : '');
  v.replaceChildren(...(r.value ? figure(r.value) : []));
  c.replaceChildren(r.href ? icon('ext') : r.go ? h('span', { text: '›' }) : '');
  if (r.on != null) e.setAttribute('aria-pressed', String(!!r.on)); else e.removeAttribute('aria-pressed');
  const name = [r.rank != null ? `${r.rank}.` : '', r.label, r.sub || '', r.value || '', r.p || ''].filter(Boolean).join(' ');
  if (e.tagName !== 'DIV') e.setAttribute('aria-label', name);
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
    lv.page = pathOf(location.hash);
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
  let vm = viewModel();
  paint(vm, how);
  markAt(vm.mark);
  place();
  if (opening) enter();
  else if (how === 'down' || how === 'up' || how === 'swap') slide(how === 'up' ? -1 : 1);
  // focus moves into the panel (a labelled dialog, so a screen reader names it) when it opens or changes level
  if (opening || how === 'down' || how === 'up') root.focus({ preventScroll: true });
  // the files it still needs, read again once they are in (a stage learns its latest day from the first one)
  for (let k = 0; k < 3 && vm.needs.some(n => peek(n) === undefined); k++) {
    root.classList.add('is-busy');
    await Promise.all(vm.needs.map(n => load(n)));
    if (s !== seq || !top()) return;
    root.classList.remove('is-busy');
    vm = viewModel();
    paint(vm, 'fill');
    markAt(vm.mark);
  }
  said.textContent = [vm.subject, vm.title, vm.fig ? fmt(vm.fig.value, vm.fig.unit) : ''].filter(Boolean).join(', ');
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
const placeSoon = () => { if (!placing) placing = requestAnimationFrame(() => { placing = 0; place(); }); };

function enter() {
  if (calm()) return;
  const k = phone() ? [{ transform: 'translateY(100%)' }, { transform: 'none' }] : [{ transform: 'translateX(24px)', opacity: 0 }, { transform: 'none', opacity: 1 }];
  root.animate(k, { duration: phone() ? 240 : 180, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
}
function slide(dir) {
  if (calm()) return;
  const k = [{ transform: `translateX(${8 * dir}px)`, opacity: 0 }, { transform: 'none', opacity: 1 }], t = { duration: 180, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' };
  head.el.animate(k, t); body.animate(k, t);
}

/** Close the panel: the marker goes, focus returns to where it came from, and the address drops the level (a new
 *  history entry, so Back opens it again). */
function close({ write = true, from = 0 } = {}) {
  if (!root || root.hidden) { stack = []; markAt(null); return; }
  seq++;
  stack = [];
  markAt(null);
  if (write) { quiet = true; A.write(null, true); quiet = false; }
  const done = () => { root.hidden = true; delete root.dataset.closing; root.style.transform = ''; root.classList.remove('is-busy'); };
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
  const cur = top(), here = pathOf(location.hash);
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

// a stage of the run-rate strip
function stage(name, target) {
  if (!STAGES[name]) return;
  const card = target && target.closest ? target.closest('[data-card]') : null, t = card && card.querySelector('.card-title');
  const opening = !isOpen();
  stack = [{ v: 'stage', stage: name, title: t ? t.textContent.trim() : '' }];
  show(opening ? 'open' : 'swap', true);
}

function descend(lv) { stack.push(lv); show('down', true); }

// a crumb: back to that level (on another page, back to that page)
function up(k) {
  const lv = stack[k];
  if (!lv || k >= stack.length - 1) return;
  if (lv.page && lv.page !== pathOf(location.hash)) { A.go(lv.href, { vmi: stack.slice(0, k + 1).map(x => ({ ...x })) }); return; }
  stack = stack.slice(0, k + 1);
  show('up', true);
}

// a segment: narrows the day's markets to it (a level of its own, so Back undoes it); the same segment again widens them
function narrow(seg) {
  const lv = top();
  if (lv.seg === seg) {
    const p = stack[stack.length - 2];
    if (p && p.v === 'day' && p.key === lv.key && p.card === lv.card && !p.seg) stack.pop();
    else { const w = { ...lv }; delete w.seg; stack[stack.length - 1] = w; }
    show('up', true);
  } else if (lv.seg) { stack[stack.length - 1] = { ...lv, seg }; show('step', true); }
  else descend({ ...lv, seg });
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
  const page = `#/${MARKETS.id}/${encodeURIComponent(ticker)}`, href = page + (q.toString() ? `?${q}` : '');
  const trail = day ? stack.map(x => ({ ...x })).concat([{ v: 'day', card: 'mk.market.volume', key: day, t: ticker, first: true, page, href }]) : null;
  A.go(href, trail ? { vmi: trail } : null);
}

// a measure of the same day: its home card, with the day kept (on this page, the panel moves to that card)
function toCard(id, day, q) {
  const e = byId(id);
  if (!e) return;
  const c = cardOf(id), lv = { v: 'day', card: id, key: day };
  if (c && Object.entries(q || {}).every(([k, v]) => A.G.f[k] === v)) {
    c.el.scrollIntoView({ block: 'start', behavior: calm() ? 'auto' : 'smooth' });
    c.flash();
    descend(lv);
    return;
  }
  const href = cardLink(id, null, q) + `&at=${day}`;
  A.go(href, { vmi: stack.map(x => ({ ...x })).concat([{ ...lv, page: `#/${e.tab}`, href }]) });
}

// ---------- the address ----------
/** Open, move or close the panel as the address says (a link, Back, Forward, a new page). */
function sync() {
  const q = new URLSearchParams(location.hash.split('?')[1] || '');
  const w = wanted(q);
  if (!w) { if (isOpen()) close({ write: false }); return; }
  const st = history.state && Array.isArray(history.state.vmi) ? history.state.vmi : null;
  const lastOf = st && st[st.length - 1];
  const next = st && st.length && same(lastOf, w, lastOf.card && byId(lastOf.card) ? lastOf.card : null) ? st.map(x => ({ ...x })) : derive(w);
  if (!next || !next.length) { if (isOpen()) close({ write: false }); return; }
  const here = location.hash, page = pathOf(here);
  next.forEach(x => { if (!x.page) { x.page = page; x.href = here; } });
  const opening = !isOpen(), cur = top(), nt = next[next.length - 1];
  const how = opening ? 'open' : cur && cur.v === nt.v && cur.card === nt.card && cur.seg === nt.seg && stack.length === next.length ? 'step' : stack.length > next.length ? 'up' : 'down';
  stack = next;
  show(how);
}

// the levels an address names, with the path that leads to them where the card shows it (a bucket around a day)
function derive(w) {
  if (w.stage) return [{ v: 'stage', stage: w.stage, title: '' }];
  const sub = pathOf(location.hash).split('/').length > 3 && MARKETS && pathOf(location.hash).startsWith(`#/${MARKETS.id}/`);
  if (sub) {
    const t = decodeURIComponent(pathOf(location.hash).slice(`#/${MARKETS.id}/`.length));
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
window.__vm = Object.assign(window.__vm || {}, { inspect: () => (isOpen() ? { levels: stack.map(x => ({ ...x })), subject: head.subject.textContent } : null) });
