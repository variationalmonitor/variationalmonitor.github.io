// What the inspector (inspect.js) reads for a clicked date and where each of its rows leads, without the page: kept apart
// so tests/inspect.test.mjs runs it in node. Nothing here makes a figure the pipeline could have written: it picks the
// day file's and the card's own figures, and divides a market's figure by the pipeline's total for its share.

import { fmtDate, fmtDay, fmtSpan, dayNum, isoDay, rangeDays } from './format.js';
import { CLASSES } from './catalog.js';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY = /^\d{4}-\d{2}-\d{2}$/, STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;
export const isDay = s => DAY.test(String(s || ''));
export const isStamp = s => STAMP.test(String(s || ''));

/** A day as the panel names it: `Mon 23 Nov 2026`; short, `Mon 23 Nov`. */
export const dayName = (d, short) => `${WEEKDAYS[new Date(dayNum(d) * 864e5).getUTCDay()]} ${short ? fmtDay(d) : fmtDate(d)}`;
/** A half-hourly reading: `Wed 2 Dec 2026, 14:30 UTC`; short, `14:30 UTC`. */
export const stampName = (k, short) => (short ? `${k.slice(11, 16)} UTC` : `${dayName(k.slice(0, 10))}, ${k.slice(11, 16)} UTC`);

/** A card's own headline label where it says what its figure is beyond the range ("net", "one-sided", "Within 1 day",
 *  "Holding a balance"), for the panel to print before the date: the range, the date and the words that only say over
 *  what span the card adds up or reads ("total", "Latest", "daily average") are left out, so most cards give ''. */
const SPAN_WORDS = /^(latest( two weeks| month)?|total|daily average|average|all time|lifetime)$/i;
export function cardLabel(headline, cfg) {
  if (!headline || !headline.label) return '';
  const c = cfg || {};
  const text = headline.label.replace('{range}', '').replace('{date}', '').replace('{n}', '')
    .replace('{basis}', c.basisLabel || '').replace('{window}', c.windowLabel || '');
  const out = text.split(',').map(x => x.trim()).filter(x => x && !SPAN_WORDS.test(x)).join(', ');
  return out ? out[0].toUpperCase() + out.slice(1) : '';
}

// ---------- the day file (data/day/<date>.json, spec 02) ----------
// the three segments of the Markets page, in its colours (cool for crypto, warm for TradFi)
export const SEGMENTS = [['crypto', 'Crypto perpetuals', 'blue'], ['tradfi_perp', 'TradFi perpetuals', 'coral'], ['swap', 'Swaps', 'amber']];
export const segLabel = k => (SEGMENTS.find(s => s[0] === k) || [])[1] || k;

/** Which of the day's measures a card draws (by the file it reads and its series), or null. */
export function measureOf(entry, cfg) {
  const e = entry || {}, cols = ((cfg && cfg.series) || e.series || []).map(s => String(s.col));
  if (e.file === 'volume_daily' || e.bands === 'volume') return 'volume';
  if (e.file === 'oi_daily' || e.bands === 'oi') return 'oi';
  if (e.file === 'spreads_daily') return 'revenue';
  if (e.file === 'tvl') return 'tvl';
  if (e.file === 'accounts' && cols.some(c => c.startsWith('traded_'))) return 'traded';
  if (e.file === 'accounts' && cols.some(c => /^(deposits|withdrawals|net_)/.test(c))) return 'flows';
  if (e.file === 'treasury' && cols.includes('inflow')) return 'inflow';
  return null;
}

/** The block of the day file a card's segments and markets come from: open interest for an open-interest card. */
export const blockOf = (day, measure) => (day ? (measure === 'oi' ? day.oi : measure === 'volume' ? day.volume : null) : null) || null;

/** The three segments with their figures and shares of the day's total, in the Markets page's order. */
export function segments(block) {
  const s = block && block.segments;
  if (!s) return [];
  return SEGMENTS.filter(([k]) => s[k] != null).map(([k, label, color]) => ({ k, label, color, value: s[k], share: block.total ? s[k] / block.total : null }));
}

// ---------- the markets of a day, within the Markets page's scope ----------
// a scope of the Markets page (its two filter rows, `<asset>.<inst>`) and the segments its markets fall in; a card that
// is not scoped (Overview) is the whole of Omni
export const SCOPE_SEGMENTS = {
  'all.all': null, 'all.perp': ['crypto', 'tradfi_perp'], 'all.swap': ['swap'], 'crypto.all': ['crypto'], 'crypto.perp': ['crypto'],
  'tradfi.all': ['tradfi_perp', 'swap'], 'tradfi.perp': ['tradfi_perp'], 'tradfi.swap': ['swap'],
};
const segsOf = scope => (scope && SCOPE_SEGMENTS[scope] !== undefined ? SCOPE_SEGMENTS[scope] : null);
const whole = scope => !segsOf(scope);
/** The day's largest markets in a scope (and a segment, from an address), largest first: [{ k, value, seg, cls, long }]. */
export function marketRows(block, scope, seg) {
  const segs = segsOf(scope);
  return (block && Array.isArray(block.markets) ? block.markets : [])
    .filter(m => Array.isArray(m) && m[1] != null && (!segs || segs.includes(m[2])) && (!seg || m[2] === seg))
    .map(m => ({ k: String(m[0]), value: m[1], seg: m[2], cls: m[3], long: m.length > 4 ? m[4] : null }));
}
/** What a market's share is of: the volume of every market with a row that day in the scope's segments (the day file's
 *  `market_total`, the pipeline's sums; the segments added, as a Share view adds its parts), or null. */
export function marketTotal(block, scope) {
  const t = block && block.market_total, segs = segsOf(scope) || SEGMENTS.map(s => s[0]);
  if (!t || segs.some(k => t[k] == null)) return null;
  return segs.reduce((a, k) => a + t[k], 0);
}

// ---------- the drills: what a click on a card's chart opens (the catalog's `drill`) ----------
// Each card names, in its catalog entry, the drills its panel shows for the clicked day, week, month or report period
// (`drill: ['segments', 'markets']`, or `{ k: 'parts', title: 'By state' }`); a card with none is not clickable. A drill
// reads the card's own file at the date (`col`), the card model's own parts at the date (`parts`, card.js `at`), the
// day file and the few files it names (`needs`), and returns sections as plain data for inspect.js to draw with the
// site's own parts:
//   bars    { k, kind: 'bars', title, unit, name, rows: [{ k, label, value, color }] }
//   table   { k, kind: 'table', title, cols: [{ label, sub, num, type, key }], rows: [{ k, ...cells, open }], cap }
//   tiles   { k, kind: 'tiles', tiles: [{ k, title, value, unit, label, open }] }
// `open` names what a row or a tile opens: { market }, { period }, nothing else. A drill may name the header's figure
// (`head`: a column of the card's file) where the card's own figure for the date is not one number (two shares, several
// lines). Nothing here adds up what the pipeline could have written: a share divides by the pipeline's total, and a net
// figure is the plus side less the minus side, as the cards' Share views and tooltips do.
const CLASS_KEYS = new Set(CLASSES.map(c => c[0]));
const classOf = k => CLASSES.find(c => c[0] === k) || [k, k, 'grey'];
const leaf = col => String(col || '').split('.').pop();
const has = v => v != null && Number.isFinite(v);
const bars = (k, title, rows, unit, name) => { const r = rows.filter(x => has(x.value)); return r.length ? { k, kind: 'bars', title, unit, name: name || title, rows: r } : null; };
const tiles = (k, list) => { const t = list.filter(x => x && has(x.value)); return t.length ? { k, kind: 'tiles', tiles: t } : null; };
const table = (k, title, cols, rows, cap) => (rows.length ? { k, kind: 'table', title, cols, rows, cap: cap || null } : null);
const live = parts => (parts || []).filter(p => has(p.value));
// asset classes from a day's block, largest first, none at zero (FX has no listing)
const classBars = (cls, keep) => Object.entries(cls || {}).filter(([k, v]) => has(v) && v > 0 && keep(k))
  .sort((a, b) => b[1] - a[1]).map(([k, v]) => { const [, label, color] = classOf(k); return { k, label, value: v, color }; });
const MARKET = { label: 'Market', type: 'market', key: 'k' };
// a day's largest markets in the card's scope (or in the segments `segs`), each with its share of the volume of every
// market in them; `long` puts the Markets table's long share in place of the share, `cls` the class before the figure
const marketTable = (k, title, block, c, valueName, opt = {}) => {
  const scope = opt.segs ? null : c.scope, den = marketTotal(block, scope);
  const rows = marketRows(block, scope, c.seg).filter(r => !opt.segs || opt.segs.includes(r.seg));
  // the figure's header as the Markets table puts it: the metric, its qualifier beneath
  const sub = valueName === 'Volume' ? '24h' : 'one-sided';
  const cols = [MARKET].concat(opt.cls ? [{ label: 'Class', type: 'class', key: 'cls' }] : [], [{ label: valueName, sub, num: true, type: 'usd', key: 'value' }],
    opt.long ? [{ label: 'Long share', num: true, type: 'long', key: 'long' }] : opt.share === false ? [] : [{ label: 'Share', num: true, type: 'pct', key: 'share' }]);
  return table(k, title, cols, rows.map(r => ({ ...r, share: den ? r.value / den : null, open: { market: r.k } })), 10);
};
// a tile of the card's own file at the date, unless it is the figure the header already prints
const own = (c, col, title, unit, label) => (col === c.own ? null : { k: col, title, value: c.col(col), unit, label });

export const DRILLS = {
  // volume and open interest: the card's own parts at the date in its own colours (Overview's Crypto and TradFi, the
  // Markets page's bands); a card with one series (Overview's open interest) takes the day's three segments
  segments: {
    needs: ['day'],
    build: c => {
      const parts = live(c.parts);
      if (parts.length > 1) {
        const classes = parts.every(p => CLASS_KEYS.has(leaf(p.col)) && leaf(p.col) !== 'crypto');
        return bars('seg', classes ? 'By asset class' : 'By segment', parts.map(p => ({ k: p.col, label: p.label, value: p.value, color: p.color })), c.unit, c.valueName);
      }
      if (!whole(c.scope)) return null;
      return bars('seg', 'By segment', segments(blockOf(c.day, c.measure)).map(s => ({ k: s.k, label: s.label, value: s.value, color: s.color })), 'usd', c.valueName);
    },
  },
  // asset classes, as the market map colours them, for a card that is the whole of Omni
  classes: { needs: ['day'], build: c => (whole(c.scope) ? bars('cls', 'By asset class', classBars((blockOf(c.day, c.measure) || {}).classes, () => true), 'usd', c.valueName) : null) },
  markets: { needs: ['day'], build: c => marketTable('mk', 'Largest markets', blockOf(c.day, 'volume'), c, 'Volume') },
  markets_oi: { needs: ['day'], build: c => marketTable('mk', 'Largest markets', blockOf(c.day, 'oi'), c, 'Open interest', { long: true }) },
  // TradFi share: the seven-day volumes the share divides (tradfi.json), the day's TradFi classes and markets
  tradfi_basis: {
    head: { col: 'share_volume_7d', unit: 'pct' },
    build: c => tiles('basis', [{ k: 'tradfi', title: 'TradFi volume', value: c.col('volume_7d.tradfi'), unit: 'usd', label: '7 days' },
      { k: 'all', title: 'All volume', value: c.col('volume_7d.all'), unit: 'usd', label: '7 days' }]),
  },
  tradfi_classes: { needs: ['day'], build: c => bars('cls', 'TradFi volume by asset class', classBars((c.day && c.day.volume || {}).classes, k => k !== 'crypto'), 'usd', 'Volume') },
  tradfi_markets: { needs: ['day'], build: c => marketTable('mk', 'Largest TradFi markets', blockOf(c.day, 'volume'), c, 'Volume', { segs: ['tradfi_perp', 'swap'] }) },
  // TradFi volume by asset class: the classes that day in USD, as the file holds them, and the TradFi markets with theirs
  class_parts: { head: 'none', build: c => bars('cls', 'By asset class', live(c.parts).sort((a, b) => b.value - a.value).map(p => ({ k: p.col, label: p.label, value: p.value, color: p.color })), 'usd', 'Volume') },
  tradfi_markets_class: { needs: ['day'], build: c => marketTable('mk', 'Largest TradFi markets', blockOf(c.day, 'volume'), c, 'Volume', { cls: true, share: false, segs: ['tradfi_perp', 'swap'] }) },
  // the ten largest markets of the scope that day, each with its share of the scope's market volume
  top10: {
    needs: ['day'],
    build: c => { const t = marketTable('mk', 'Ten largest markets', blockOf(c.day, 'volume'), c, 'Volume'); return t ? { ...t, rows: t.rows.slice(0, 10), cap: null } : null; },
  },
  // long/short ratio: its two sides (the card's file, the half-hourly block at 7D)
  sides: {
    build: c => tiles('sides', [{ k: 'long', title: 'Long open interest', value: c.col('long'), unit: 'usd' }, { k: 'short', title: 'Short open interest', value: c.col('short'), unit: 'usd' }]),
  },
  // volume to open interest: per line of the card, the seven-day averages its ratio divides (the day file's `turnover`)
  turnover: {
    head: 'none', needs: ['day'],
    build: c => {
      const t = ((c.day && c.day.turnover) || {})[c.scope || 'all.all'] || {};
      const rows = live(c.parts).map(p => ({ k: p.col, label: p.label, ratio: p.value, volume: (t[leaf(p.col)] || {}).volume, oi: (t[leaf(p.col)] || {}).oi }));
      return table('turn', 'By segment', [{ label: 'Segment', type: 'label', key: 'label' }, { label: 'Volume', sub: '7-day average', num: true, type: 'usd', key: 'volume' },
        { label: 'Open interest', sub: '7-day average', num: true, type: 'usd', key: 'oi' }, { label: 'Ratio', num: true, type: 'times', key: 'ratio' }], rows);
    },
  },
  // markets listed and removed: the month's markets (flow.json), each opening its page
  flow: {
    head: 'none',
    build: c => {
      const mo = (c.file('flow') || {}).monthly || {}, i = (mo.months || []).indexOf(String(c.key).slice(0, 7));
      if (i < 0) return null;
      const list = (k, title, label) => table(k, title, [MARKET, { label, num: true, type: 'day', key: 'day' }],
        ((mo[`${k}_markets`] || [])[i] || []).map(([t, d]) => ({ k: String(t), day: d, open: { market: String(t) } })), 10);
      return [list('listed', 'Listed', 'First day'), list('removed', 'Removed', 'Last day')];
    },
  },
  // implied gross revenue for a day: the treasury inflow it is implied from, and the period to date (day file)
  implied: {
    needs: ['day', 'financials'],
    build: c => {
      const d = c.day || {}, rev = d.revenue || {}, p = periodSpan(c);
      return tiles('implied', [{ k: 'inflow', title: 'Protocol Treasury inflow', value: (d.treasury || {}).inflow, unit: 'usd' },
        { k: 'to_date', title: 'Period to date', value: rev.period_to_date, unit: 'usd', label: p ? p.label : '', open: p && p.reported ? { period: p.end } : null }]);
    },
  },
  // the day's money in and out of settlement pools (day file): deposits, withdrawals and the difference
  flows: {
    needs: ['day'],
    build: c => {
      const f = (c.day && c.day.flows) || {};
      return tiles('flows', [{ k: 'deposits', title: 'Deposits', value: f.deposits, unit: 'usd' }, { k: 'withdrawals', title: 'Withdrawals', value: f.withdrawals, unit: 'usd' },
        c.own === 'net' ? null : { k: 'net', title: 'Net deposits', value: has(f.deposits) && has(f.withdrawals) ? f.deposits - f.withdrawals : null, unit: 'usd' }]);
    },
  },
  // net deposits from accounts first funded that day and from the rest, where the file has the split
  flow_split: {
    build: c => bars('split', 'Net deposits by account', [{ k: 'net_new', label: 'New accounts', value: c.col('net_new'), color: 'teal' },
      { k: 'net_returning', label: 'Returning accounts', value: c.col('net_returning'), color: 'blue' }], 'usd', 'Net deposits'),
  },
  traded: {
    build: c => tiles('traded', [own(c, 'traded_1d', 'Traded within 1 day', 'count'), own(c, 'traded_7d', 'Traded within 7 days', 'count'),
      own(c, 'traded_30d', 'Traded within 30 days', 'count'), own(c, 'first_funded', 'Accounts first funded', 'count')]),
  },
  funded: { needs: ['day'], build: c => tiles('funded', [{ k: 'funded', title: 'Accounts funded to date', value: ((c.day && c.day.accounts) || {}).funded_to_date, unit: 'count' }]) },
  // the card's own parts at the date in its own colours (pool states, the largest accounts' shares, a split by age)
  parts: { build: (c, a) => bars('parts', a.title, live(c.parts).map(p => ({ k: p.col, label: p.label, value: p.value, color: p.color })), a.unit || c.unit, a.name || c.valueName) },
  part_tiles: { build: c => tiles('parts', live(c.parts).map(p => ({ k: p.col, title: p.label, value: p.value, unit: c.unit }))) },
  treasury: {
    needs: ['day'],
    build: c => tiles('tr', [own(c, 'inflow', 'Inflow', 'usd'), own(c, 'outflow', 'Outflow', 'usd'), own(c, 'balance', 'Holdings', 'usd'),
      { k: 'implied', title: 'Implied gross revenue', value: ((c.day && c.day.revenue) || {}).implied, unit: 'usd' }]),
  },
  // a balance's change on the day: the day's figure less the one before it in the same file
  vault: { build: c => { const v = c.col(c.own), p = c.prevCol(c.own); return tiles('chg', [{ k: 'chg', title: 'Change on the day', value: has(v) && has(p) ? v - p : null, unit: 'usd' }]); } },
  // Omni and each venue on the card that day, with Omni as a percentage of each (share_levels.json)
  venues: {
    head: 'none', needs: ['share_levels'],
    build: (c, a) => {
      const f = c.file('share_levels'), blk = f && f[a.of], i = blk && Array.isArray(blk.dates) ? blk.dates.indexOf(String(c.key).slice(0, 10)) : -1;
      if (i < 0) return null;
      const venues = (blk.venues || []).filter(v => !a.only || a.only.includes(v.key));
      const rows = [{ k: 'omni', label: 'Omni', value: blk.omni[i], pct: null, self: true }]
        .concat(venues.map(v => ({ k: v.key, label: String(v.name), value: v.values[i], pct: v.pct[i] })));
      return table('venues', 'Omni and each venue', [{ label: 'Venue', type: 'label', key: 'label' }, { label: a.name, sub: a.sub, num: true, type: 'usd', key: 'value' },
        { label: 'Omni as % of venue', num: true, type: 'pct', key: 'pct' }], rows.filter(r => has(r.value)));
    },
  },
  // the monthly account charts: that month's figures from the same file
  month_volume: { build: c => tiles('month', [own(c, 'volume', 'Volume', 'usd'), own(c, 'active_30d', 'Active within 30 days', 'count')]) },
  month_accounts: { build: c => tiles('month', [own(c, 'accounts', 'Paying accounts', 'count'), own(c, 'per_account', 'Average', 'usd'), own(c, 'median', 'Median', 'usd')]) },
  // a chart of two-week reported periods: the period's statement lines with their change, its days of implied gross
  // revenue and the row linking Variational's update, drawn by inspect.js (periodSections: it needs the time chart)
  period: { needs: ['financials', 'spreads_daily'], build: () => null },
  // a market's own page: its figures for the day, or for the half-hourly reading at 7D, in its cards' own colours
  market: {
    build: c => {
      const swap = c.col('funding_ann') == null && (c.col('fin_long_ann') != null || c.col('fin_short_ann') != null);
      return [
        tiles('main', [own(c, 'vol24h', 'Volume, trailing 24h', 'usd'), own(c, 'oi', 'Open interest, one-sided', 'usd')]
          .concat(swap ? [own(c, 'fin_long_ann', 'Longs pay', 'rate'), own(c, 'fin_short_ann', 'Shorts receive', 'rate')] : [own(c, 'funding_ann', 'Funding, annualised', 'rate')], [own(c, 'ls_ratio', 'Long/short ratio', 'ratio')])),
        bars('sides', 'Long and short', [{ k: 'oi_long', label: 'Long', value: c.col('oi_long'), color: 'long' }, { k: 'oi_short', label: 'Short', value: c.col('oi_short'), color: 'short' }], 'usd', 'Open interest'),
        bars('slip', 'Slippage by order size', [['slip1k_bps', '$1K', 'ramp:1'], ['slip100k_bps', '$100K', 'ramp:3'], ['slip1m_bps', '$1M', 'ramp:5']].map(([k, label, color]) => ({ k, label, value: c.col(k), color })), 'bps', 'Slippage'),
      ];
    },
  },
};
// the report period a day falls in, as the panel names it: a reported one (financials, its days start + 1 to end), or
// the one in progress after the latest report (its 14 days, as the next report is due)
function periodSpan(c) {
  const day = String(c.key).slice(0, 10), P = (c.file('financials') || {}).periods || [], i = periodOf(P, day), last = P[P.length - 1];
  if (i >= 0 && P[i].start && P[i].start < day) return { end: P[i].end, label: fmtSpan(P[i].start, P[i].end), reported: true };
  if (last && day > last.end && dayNum(day) <= dayNum(last.end) + 14) return { end: null, label: fmtSpan(last.end, isoDay(dayNum(last.end) + 14)), reported: false };
  return null;
}

/** A card's drills as [name, arguments]: a string names a drill, an object names one with its arguments (`k`). */
export const drillsOf = entry => ((entry && entry.drill) || []).map(d => (typeof d === 'string' ? [d, {}] : [d.k, d])).filter(([k]) => DRILLS[k]);
/** The files a card's drills read besides the card's own (`day` is the day file of the date). */
export const drillNeeds = entry => [...new Set(drillsOf(entry).flatMap(([k]) => DRILLS[k].needs || []))];
/** The header's figure a card's drills name: 'none', a { col, unit } of the card's file, or null for the card's own (a
 *  drill's `head: 'card'` keeps the card's own where the drill would print none). */
export function drillHead(entry) {
  for (const [k, a] of drillsOf(entry)) {
    const hd = a.head || DRILLS[k].head;
    if (hd) return hd === 'card' ? null : hd;
  }
  return null;
}
/** The sections a card's drills give for a date, in the catalog's order, the empty ones left out. */
export function drillSections(entry, ctx) {
  return drillsOf(entry).flatMap(([k, a]) => [].concat(DRILLS[k].build(ctx, a) || [])).filter(Boolean);
}

// ---------- stepping ----------
/** The next index from i in direction dir (+1 or -1) whose test passes, or -1. */
export function nextIndex(n, i, dir, ok) {
  for (let j = i + dir; j >= 0 && j < n; j += dir) if (ok(j)) return j;
  return -1;
}

/** The first and last day of a weekly bucket (keyed by its Monday) or a monthly one (keyed by its first day). */
export function bucketSpan(key, by) {
  if (by === 'w') return [key, isoDay(dayNum(key) + 6)];
  const y = +key.slice(0, 4), m = +key.slice(5, 7);
  return [key, isoDay(dayNum(key) + new Date(Date.UTC(y, m, 0)).getUTCDate() - 1)];
}

/** The days from `from` to `to`, both included. */
export function daysOf(from, to) {
  const out = [];
  for (let n = dayNum(from), z = dayNum(to); n <= z && out.length < 400; n++) out.push(isoDay(n));
  return out;
}

/** The index of the report period that holds a day, or -1. */
export const periodOf = (periods, day) => (periods || []).findIndex(p => p && (p.start || p.end) <= day && day <= p.end);

const RANGE_ORDER = ['7d', '30d', '90d', '180d', '1y', 'all'];
/** The shortest range that shows a day, counted back from the latest day. */
export function rangeFor(day, last) {
  const need = dayNum(last) - dayNum(day) + 1;
  return RANGE_ORDER.find(r => rangeDays(r, last) >= need) || 'all';
}

/** How a change is put (card.js change()): the headline's own rule, else points for a share, units for a ratio. */
export function deltaKind(headline, unit) {
  if (headline && headline.delta) return headline.delta;
  if (unit === 'pct' || unit === 'rate') return 'pp';
  if (['ratio', 'times', 'mult', 'bps'].includes(unit)) return 'abs';
  return 'pct';
}

// ---------- the address ----------
/** A level's own parameters in the address (app.js adds the card it is on). */
export function addressOf(lv) {
  if (!lv) return [];
  return [['at', lv.key]].concat(lv.by ? [['by', lv.by]] : [], lv.seg ? [['seg', lv.seg]] : []);
}
/** What an address asks the panel for: { card, at, by, seg }, or null when it names no level. Anything malformed is
 *  dropped. */
export function wanted(params) {
  const g = k => params.get(k);
  const at = g('at');
  if (!isDay(at) && !isStamp(at)) return null;
  const by = ['w', 'm', 'p', 'd'].includes(g('by')) ? g('by') : null;
  const seg = SEGMENTS.some(s => s[0] === g('seg')) ? g('seg') : null;
  const card = /^[a-z0-9_.]{1,40}$/i.test(g('card') || '') ? g('card') : null;
  return { card, at, by, seg };
}
/** Whether a level is the one an address asks for. */
export const same = (lv, w, card) => !!lv && !!w && lv.key === w.at && (lv.by || null) === (w.by || null) && (lv.seg || null) === (w.seg || null)
  && (card || null) === (w.card || null);
