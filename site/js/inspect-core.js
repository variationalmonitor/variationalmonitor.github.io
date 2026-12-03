// What the inspector (inspect.js) reads from a day file and where each of its rows leads, without the page: kept apart
// so tests/inspect.test.mjs runs it in node. Nothing here makes a figure the pipeline could have written: it picks the
// day file's own figures, and a market's or a segment's share of the day's total for the bar beside it.

import { fmtDate, fmtDay, dayNum, isoDay, rangeDays } from './format.js';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY = /^\d{4}-\d{2}-\d{2}$/, STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;
export const isDay = s => DAY.test(String(s || ''));
export const isStamp = s => STAMP.test(String(s || ''));

/** A day as the panel names it: `Mon 23 Nov 2026`; short, `Mon 23 Nov`. */
export const dayName = (d, short) => `${WEEKDAYS[new Date(dayNum(d) * 864e5).getUTCDay()]} ${short ? fmtDay(d) : fmtDate(d)}`;
/** A half-hourly reading: `Wed 2 Dec 2026, 14:30 UTC`; short, `14:30 UTC`. */
export const stampName = (k, short) => (short ? `${k.slice(11, 16)} UTC` : `${dayName(k.slice(0, 10))}, ${k.slice(11, 16)} UTC`);

// ---------- the day file (data/day/<date>.json, spec 02) ----------
// the three segments of the Markets page, in its colours (cool for crypto, warm for TradFi), and the tab that shows each
export const SEGMENTS = [['crypto', 'Crypto perpetuals', 'blue'], ['tradfi_perp', 'TradFi perpetuals', 'coral'], ['swap', 'Swaps', 'amber']];
export const SEGMENT_TAB = { crypto: { asset: 'crypto', inst: 'all' }, tradfi_perp: { asset: 'tradfi', inst: 'perp' }, swap: { asset: 'tradfi', inst: 'swap' } };
const segColor = k => (SEGMENTS.find(s => s[0] === k) || [])[2] || 'grey';
export const segLabel = k => (SEGMENTS.find(s => s[0] === k) || [])[1] || k;

// The day's headline measures, each with its home card (the page where it is broken down) and the filters that page
// opens with. `Same day` lists them, leaving out the one the panel is about.
export const SAME_DAY = [
  { k: 'volume', label: 'Trading volume', unit: 'usd', home: 'mk.volume', q: { asset: 'all', inst: 'all' }, of: d => d.volume && d.volume.total },
  { k: 'oi', label: 'Open interest, one-sided', unit: 'usd', home: 'mk.oi', q: { asset: 'all', inst: 'all' }, of: d => d.oi && d.oi.total },
  { k: 'revenue', label: 'Implied gross revenue', unit: 'usd', home: 'fin.daily', of: d => d.revenue && d.revenue.implied },
  { k: 'traded', label: 'Accounts that traded', unit: 'count', home: 'ac.traded', of: d => d.accounts && d.accounts.traded },
  { k: 'deposits', label: 'Deposits', unit: 'usd', home: 'dp.flows', of: d => d.flows && d.flows.deposits },
  { k: 'withdrawals', label: 'Withdrawals', unit: 'usd', home: 'dp.flows', of: d => d.flows && d.flows.withdrawals },
  { k: 'tvl', label: 'TVL', unit: 'usd', home: 'ov.tvl', of: d => d.tvl },
  { k: 'inflow', label: 'Protocol Treasury inflow', unit: 'usd', home: 'tr.inflow', of: d => d.treasury && d.treasury.inflow },
];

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

/** `Same day`: the day's other measures that the file holds, in the list's order. */
export function sameDay(day, measure) {
  if (!day) return [];
  const skip = measure === 'flows' ? ['deposits', 'withdrawals'] : [measure];
  return SAME_DAY.filter(m => !skip.includes(m.k)).map(m => ({ ...m, value: m.of(day) })).filter(m => m.value != null);
}

/** The block of the day file a card's segments and markets come from: open interest for an open-interest card. */
export const blockOf = (day, measure) => (day ? (measure === 'oi' ? day.oi : measure === 'volume' ? day.volume : null) : null) || null;

/** The three segments with their figures and shares of the day's total, in the Markets page's order. */
export function segments(block) {
  const s = block && block.segments;
  if (!s) return [];
  return SEGMENTS.filter(([k]) => s[k] != null).map(([k, label, color]) => ({ k, label, color, value: s[k], share: block.total ? s[k] / block.total : null }));
}

/** The largest markets of the day, ten or all the file holds (25), within one segment when one is chosen. */
export function markets(block, seg, all) {
  const list = (block && Array.isArray(block.markets) ? block.markets : []).filter(m => Array.isArray(m) && m[1] != null && (!seg || m[2] === seg));
  return list.slice(0, all ? 25 : 10).map((m, i) => ({ k: String(m[0]), rank: i + 1, label: String(m[0]), value: m[1], seg: m[2], color: segColor(m[2]), share: block.total ? m[1] / block.total : null }));
}
/** How many markets the file holds for that selection (whether `All` would show more). */
export const marketCount = (block, seg) => (block && Array.isArray(block.markets) ? block.markets.filter(m => Array.isArray(m) && (!seg || m[2] === seg)).length : 0);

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
export const STAGES = {
  accounts: 'Accounts that traded', volume: 'Trading volume', gross_revenue: 'Gross revenue', net_profit: 'Net profit',
  treasury: 'Protocol Treasury inflow', fdv: 'Implied FDV',
};
/** A level's own parameters in the address (app.js adds the card it is on). */
export function addressOf(lv) {
  if (!lv) return [];
  if (lv.v === 'stage') return [['stage', lv.stage]];
  return [['at', lv.key]].concat(lv.by ? [['by', lv.by]] : [], lv.seg ? [['seg', lv.seg]] : []);
}
/** What an address asks the panel for: { card, at, by, seg, stage }, or null when it names no level. Anything malformed
 *  is dropped. */
export function wanted(params) {
  const g = k => params.get(k);
  const stage = g('stage');
  if (stage && Object.prototype.hasOwnProperty.call(STAGES, stage)) return { stage };
  const at = g('at');
  if (!isDay(at) && !isStamp(at)) return null;
  const by = ['w', 'm', 'p', 'd'].includes(g('by')) ? g('by') : null;
  const seg = SEGMENTS.some(s => s[0] === g('seg')) ? g('seg') : null;
  const card = /^[a-z0-9_.]{1,40}$/i.test(g('card') || '') ? g('card') : null;
  return { card, at, by, seg };
}
/** Whether a level is the one an address asks for. */
export const same = (lv, w, card) => !!lv && !!w && (w.stage ? lv.v === 'stage' && lv.stage === w.stage
  : lv.v !== 'stage' && lv.key === w.at && (lv.by || null) === (w.by || null) && (lv.seg || null) === (w.seg || null) && (card || null) === (w.card || null));
