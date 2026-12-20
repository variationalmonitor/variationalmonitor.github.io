// The single number and date formatter. Every figure on the site goes through fmt() or axisFmt().
//
// The rule. Every figure (a tile, a headline, a bar's end, a table cell, a tooltip) has three significant digits, with
// K, M, B or T from 10,000 up; columns are right-aligned in tabular figures. An axis steps in round
// values (1, 2, 2.5 or 5 times a power of ten) and writes each tick in its natural form ($800M, $1B, $1.2B). Percentages
// have one decimal and no space; a change in a share is in pp; basis points read "bps" after a non-breaking space; a
// ratio of two volumes takes the multiplication sign; counts are grouped with commas; a negative number takes the minus
// sign, and a change always shows its sign. Dates are D Mon YYYY (D Mon or Mon on ticks), times HH:MM UTC.

export const MINUS = '\u2212';
const NBSP = '\u00a0';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = 86400000;

// ---------- dates (all UTC) ----------
export const dayNum = s => Math.round(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / DAY);
export const isoDay = n => new Date(n * DAY).toISOString().slice(0, 10);
export const weekStart = s => { const n = dayNum(s); return isoDay(n - ((new Date(n * DAY).getUTCDay() + 6) % 7)); };
export const fmtDate = s => `${+s.slice(8, 10)} ${MONTHS[+s.slice(5, 7) - 1]} ${s.slice(0, 4)}`;
export const fmtDay = s => `${+s.slice(8, 10)} ${MONTHS[+s.slice(5, 7) - 1]}`;
export const fmtMonth = (s, year = true) => MONTHS[+s.slice(5, 7) - 1] + (year ? ' ' + s.slice(0, 4) : '');
export const fmtTime = ts => `${ts.slice(11, 16)} UTC`;
export function fmtSpan(a, b) {
  if (a === b) return fmtDate(a);
  if (a.slice(0, 7) === b.slice(0, 7)) return `${+a.slice(8, 10)}–${fmtDate(b)}`;
  if (a.slice(0, 4) === b.slice(0, 4)) return `${fmtDay(a)} – ${fmtDate(b)}`;
  return `${fmtDate(a)} – ${fmtDate(b)}`;
}
/** A point in time on a chart: a day (`22 Nov 2026`), or a snapshot with its UTC time (`22 Nov 2026, 14:30 UTC`). */
export const fmtPoint = k => (k.length > 10 ? `${fmtDate(k)}, ${k.slice(11, 16)} UTC` : fmtDate(k));
// A time stamp for source lines: always the date, and the UTC time when the source gives one.
export function fmtStamp(ts) {
  if (!ts) return '';
  if (ts.length <= 10) return fmtDate(ts);
  return `${fmtDate(ts.slice(0, 10))} ${fmtTime(ts)}`;
}

// ---------- numbers ----------
const group = s => s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const trim = s => (s.includes('.') ? s.replace(/\.?0+$/, '') : s);
const sig3 = a => (a >= 100 ? a.toFixed(0) : a >= 10 ? a.toFixed(1) : a.toFixed(2));
const UNITS = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];

function compact(a, axis) {
  for (let i = 0; i < UNITS.length; i++) {
    const [div, suf] = UNITS[i];
    if (a >= div || (i === UNITS.length - 1)) {
      let s = sig3(a / div);
      if (+s >= 1000 && i > 0) { s = sig3(a / UNITS[i - 1][0]); return (axis ? trim(s) : s) + UNITS[i - 1][1]; }
      return (axis ? trim(s) : s) + suf;
    }
  }
  return String(a);
}

function plain(a, unit, axis, tight, smallPP) {
  switch (unit) {
    case 'usdPerMillion':
      return '$' + group(axis ? trim(a.toFixed(2)) : a.toFixed(2));
    case 'usd':
      if (a >= 9999.5 || (tight && a >= 1000)) return '$' + compact(a, axis);
      if (a < 0.005) return '$0';
      if (axis) return '$' + (a < 10 && !Number.isInteger(a) ? a.toFixed(2) : group(trim(a.toFixed(2))));
      if (a >= 100) return '$' + group(a.toFixed(0));
      return '$' + a.toFixed(2);
    case 'price':
      // a token price or a value per point: as USD from $1, four significant digits below it ($0.6512, $0.004123)
      if (a >= 1 || a === 0) return plain(a, 'usd', axis, tight);
      {
        const s = a.toFixed(Math.min(12, 3 - Math.floor(Math.log10(a))));
        return '$' + (axis ? trim(s) : s);
      }
    case 'tokens':
      // a token amount: compact from 10,000 like a dollar figure, without the sign (11.1M, 858K)
      if (a >= 9999.5 || (tight && a >= 1000)) return compact(a, axis);
      return group(Number.isInteger(a) || a >= 100 ? a.toFixed(0) : trim(a.toFixed(1)));
    case 'mark':
      // a market's mark price as a price, never a magnitude: whole dollars from $1,000 ($89,192), cents from $1
      // ($151.02), four significant digits below it ($0.01523)
      if (a >= 999.5) return '$' + group(a.toFixed(0));
      if (a >= 1) return '$' + group(a.toFixed(2));
      if (a === 0) return '$0';
      return '$' + a.toFixed(Math.min(12, 3 - Math.floor(Math.log10(a))));
    case 'daysAvg': return a.toFixed(1);
    case 'count':
      if (axis && (a >= 9999.5 || (tight && a >= 1000))) return compact(a, true);
      return group(Number.isInteger(a) || a >= 100 ? a.toFixed(0) : trim(a.toFixed(1)));
    case 'bps':
      return (axis ? trim(a.toFixed(2)) : a.toFixed(1)) + NBSP + 'bps';
    case 'pct':
    case 'rate': {
      const p = a * 100;
      // a thousand percent and more: whole percent with a thousands separator (1,245%, not 1245.1%)
      if (!axis && p >= 999.95) return group(p.toFixed(0)) + '%';
      return (axis ? trim(p.toFixed(2)) : p.toFixed(1)) + '%';
    }
    case 'pp':
      return (a * 100).toFixed(smallPP && a > 0 && a < 0.0005 ? 2 : 1) + NBSP + 'pp';
    case 'ratio':
      return a.toFixed(2);
    case 'times':
      return (axis ? trim(a.toFixed(2)) : a.toFixed(1)) + '×';
    case 'mult':
      // a ratio of two venues' figures, as a multiple with two decimals (0.17×, 1.18×)
      return (axis ? trim(a.toFixed(2)) : a.toFixed(2)) + '×';
    default:
      return group(trim(a.toFixed(2)));
  }
}

/**
 * fmt(value, unit, opts)
 *   unit: usd | price | mark | tokens | count | bps | pct | rate | pp | times | mult | ratio
 *   opts.axis: round tick style (trailing zeros dropped)
 *   opts.compact: with axis, abbreviate from 1,000 (an axis that reaches 10,000 uses one style)
 *   opts.sign: always print the sign (deltas)
 *   opts.whole: USD in whole dollars, grouped, at any size (a live figure that moves by tens of dollars)
 */
export function fmt(v, unit = 'count', opts = {}) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  const a = Math.abs(v);
  // `whole`: dollars in full, grouped ($182,984), for a live figure that moves with every transfer (the treasury's inflow)
  const body = opts.whole && unit === 'usd' && !opts.axis ? '$' + group(a.toFixed(0)) : plain(a, unit, !!opts.axis, !!opts.compact, opts.smallPP);
  const zero = !/[1-9]/.test(body);
  if (zero) return body;
  return (v < 0 ? MINUS : opts.sign ? '+' : '') + body;
}

export const RANGE_LABEL = { '24h': '24H', '7d': '7D', '30d': '30D', '90d': '90D', '180d': '180D', ytd: 'YTD', '1y': '1Y', all: 'All-time' };
export const RANGE_DAYS = { '24h': 1, '7d': 7, '30d': 30, '90d': 90, '180d': 180, ytd: null, '1y': 365, all: Infinity };
/** The days a range spans up to `last` (an ISO day): YTD runs from 1 Jan of that day's year, the latest day being in
 *  the current UTC year (the pipeline's common.span_of counts it the same way); the others are fixed. */
export function rangeDays(range, last) {
  if (range !== 'ytd') return RANGE_DAYS[range];
  const l = last || new Date().toISOString().slice(0, 10);
  return dayNum(l) - dayNum(`${l.slice(0, 4)}-01-01`) + 1;
}

// ---------- axes ----------
// candidate steps for an axis: round values only, 2.5 at a small cost
const STEPS = [[1, 0], [2, 0], [5, 0], [2.5, 0.05]];
/** Candidate axis steps for a span, as { v, cost }, from a fifth of the span upward. */
export function niceSteps(span) {
  const raw = Math.abs(span) / 5 || 1, pow = 10 ** Math.floor(Math.log10(raw));
  const out = [];
  for (const p of [pow, pow * 10, pow * 100]) for (const [k, cost] of STEPS) out.push({ v: +(k * p).toPrecision(12), cost });
  return out.filter(x => x.v >= raw * 0.999).sort((a, b) => a.v - b.v);
}
/** The tick formatter of an axis: each tick in its natural form, compact through the axis once it reaches 10,000.
 *  opts.abs prints magnitudes (a mirrored axis). */
export function axisFmt(unit, lo, hi, step, opts = {}) {
  const top = Math.max(Math.abs(lo), Math.abs(hi));
  return v => fmt(opts.abs ? Math.abs(v) : v, unit, { axis: true, compact: top >= 9999.5 });
}
