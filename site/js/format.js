// The single number and date formatter. Every figure on the site goes through fmt() or axisFmt().
//
// The rule. A figure that stands alone (a tile, a headline, a bar's end) has three significant digits, with K, M, B or T
// from 10,000 up. Figures in a column (tables, tooltips, the statement) carry two decimals after the magnitude, so their
// points line up. An axis uses one magnitude and one decimal count for all its ticks, and writes zero as 0. Percentages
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

// a figure in a column: two decimals after the magnitude (K from 1,000), so the points of a column line up and a
// single-digit million keeps the precision it has standing alone
function column(a) {
  for (let i = 0; i < UNITS.length; i++) {
    const [div, suf] = UNITS[i];
    if (a >= div * 0.999995) {
      const s = (a / div).toFixed(2);
      return +s >= 1000 && i > 0 ? (a / UNITS[i - 1][0]).toFixed(2) + UNITS[i - 1][1] : s + suf;
    }
  }
  return null;
}

function plain(a, unit, axis, tight, col) {
  switch (unit) {
    case 'usd':
      if (col) return '$' + (a >= 999.995 ? column(a) : a.toFixed(2));
      if (a >= 9999.5 || (tight && a >= 1000)) return '$' + compact(a, axis);
      if (a < 0.005) return '$0';
      if (axis) return '$' + (a < 10 && !Number.isInteger(a) ? a.toFixed(2) : group(trim(a.toFixed(2))));
      if (a >= 100) return '$' + group(a.toFixed(0));
      return '$' + a.toFixed(2);
    case 'count':
      if (axis && (a >= 9999.5 || (tight && a >= 1000))) return compact(a, true);
      return group(Number.isInteger(a) || a >= 100 ? a.toFixed(0) : trim(a.toFixed(1)));
    case 'bps':
      return (axis ? trim(a.toFixed(2)) : a.toFixed(1)) + NBSP + 'bps';
    case 'pct':
    case 'rate': {
      const p = a * 100;
      return (axis ? trim(p.toFixed(2)) : p.toFixed(1)) + '%';
    }
    case 'pp':
      return (a * 100).toFixed(1) + NBSP + 'pp';
    case 'ratio':
      return a.toFixed(2);
    case 'times':
      return (axis ? trim(a.toFixed(2)) : a.toFixed(1)) + '×';
    default:
      return group(trim(a.toFixed(2)));
  }
}

/**
 * fmt(value, unit, opts)
 *   unit: usd | count | bps | pct | rate | pp | times | ratio
 *   opts.axis: round tick style (trailing zeros dropped)
 *   opts.compact: with axis, abbreviate from 1,000 (an axis that reaches 10,000 uses one style)
 *   opts.sign: always print the sign (deltas)
 *   opts.col: a figure in a column (one decimal after the magnitude)
 */
export function fmt(v, unit = 'count', opts = {}) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  const a = Math.abs(v);
  const body = plain(a, unit, !!opts.axis, !!opts.compact, !!opts.col);
  const zero = !/[1-9]/.test(body);
  if (zero) return body;
  return (v < 0 ? MINUS : opts.sign ? '+' : '') + body;
}

export const RANGE_LABEL = { '7d': '7D', '30d': '30D', '90d': '90D', '180d': '180D', '1y': '1Y', all: 'All-time' };
export const RANGE_DAYS = { '7d': 7, '30d': 30, '90d': 90, '180d': 180, '1y': 365, all: Infinity };

// ---------- axes ----------
const decimals = x => { for (let d = 0; d <= 4; d++) if (Math.abs(Math.round(x * 10 ** d) - x * 10 ** d) < 1e-6) return d; return 4; };
// candidate steps for an axis: the round ones first, then the less round, each with a small cost
const STEPS = [[1, 0], [2, 0], [5, 0], [2.5, 0.1], [4, 0.2], [1.5, 0.25], [3, 0.25], [6, 0.3], [8, 0.35]];
/** Candidate axis steps for a span, as { v, cost }, from a third of the span upward. */
export function niceSteps(span) {
  const raw = Math.abs(span) / 3 || 1, pow = 10 ** Math.floor(Math.log10(raw));
  const out = [];
  for (const p of [pow / 10, pow, pow * 10]) for (const [k, cost] of STEPS) out.push({ v: +(k * p).toPrecision(12), cost });
  return out.filter(x => x.v >= raw * 0.999).sort((a, b) => a.v - b.v);
}
/** One formatter for every tick of an axis from lo to hi in steps of step: one magnitude and one decimal count for
 *  them all; zero is 0. opts.abs prints magnitudes (a mirrored axis). */
export function axisFmt(unit, lo, hi, step, opts = {}) {
  const top = Math.max(Math.abs(lo), Math.abs(hi));
  if (!step) return v => fmt(opts.abs ? Math.abs(v) : v, unit, { axis: true, compact: top >= 9999.5 });
  const sign = v => (v < 0 && !opts.abs ? MINUS : '');
  if (unit === 'usd' || unit === 'count' || !unit) {
    const u = top >= 9999.5 ? UNITS.find(([d]) => top >= d * 0.99995) : [1, ''];
    const [div, suf] = u || [1, ''], d = decimals(step / div), cur = unit === 'usd' ? '$' : '';
    return v => {
      if (Math.abs(v) < 1e-12) return cur + '0';
      const x = (Math.abs(v) / div).toFixed(d);
      return sign(v) + cur + (div === 1 ? group(x) : x + suf);
    };
  }
  if (unit === 'pct' || unit === 'rate') { const d = decimals(step * 100); return v => (Math.abs(v) < 1e-12 ? '0%' : sign(v) + (Math.abs(v) * 100).toFixed(d) + '%'); }
  if (unit === 'bps') { const d = decimals(step); return v => (Math.abs(v) < 1e-12 ? '0' + NBSP + 'bps' : sign(v) + Math.abs(v).toFixed(d) + NBSP + 'bps'); }
  if (unit === 'times') { const d = decimals(step); return v => sign(v) + Math.abs(v).toFixed(d) + '\u00d7'; }
  const d = decimals(step);
  return v => (Math.abs(v) < 1e-12 ? '0' : sign(v) + Math.abs(v).toFixed(d));
}
