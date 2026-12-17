// Comparative economics through the selected report. Report boundaries are (start, end].
import { dayNum, isoDay, fmtDate, fmtDay, fmtSpan, fmt } from './format.js';

const fields = ['volume', 'spreads_paid', 'mm_costs', 'rewards', 'net_profit', 'treasury_inflow', 'olp_pnl'];
const validDate = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && isoDay(dayNum(d)) === d;
const firstDay = p => isoDay(dayNum(p.start) + 1);
const rate = (p, k) => p[k] / p.volume * 1e4;

function covered(p) {
  return p && validDate(p.start) && validDate(p.end) && p.days >= 13 && p.days <= 15
    && dayNum(p.end) - dayNum(p.start) === p.days && fields.every(k => Number.isFinite(p[k]))
    && p.volume > 0 && p.spreads_paid > 0 && p.mm_costs >= 0 && p.rewards >= 0 && p.treasury_inflow >= 0
    && Math.abs(p.spreads_paid - p.mm_costs - p.rewards - p.net_profit) < 0.005
    && Math.abs(p.net_profit - p.treasury_inflow - p.olp_pnl) < 0.005
    && fields.every(k => Number.isFinite(rate(p, k)));
}

function history(records, profit) {
  const x = records.map(p => ({ key: p.end, from: firstDay(p), to: p.end,
    tick: fmtDay(p.end), label: fmtSpan(firstDay(p), p.end) }));
  const lines = profit
    ? [['spreads_paid', 'Gross revenue', 'blue'], ['mm_costs', 'MM costs', 'coral'], ['net_profit', 'Net profit', 'teal']]
    : [['net_profit', 'Net profit', 'blue'], ['treasury_inflow', 'Treasury', 'amber'], ['olp_pnl', 'OLP PnL', 'teal']];
  const series = lines.map(([id, label, color]) => {
    const values = records.map(p => rate(p, id));
    return { id, lg: id, label, color, values, draw: values, mark: 'line', gappy: x.length < 12 };
  });
  const legend = series.map(({ label, color }) => ({ key: 'line', label, color }));
  return { k: 'report-rates', kind: 'chart', title: 'Basis points of trading volume',
    model: { type: 'time', grain: 'p', unit: 'bps', x, cat: true, range: 'all', stacked: false, pick: false, legend, series } };
}

function aggregate(records) {
  const sums = Object.fromEntries([...fields, 'days'].map(k => [k, records.reduce((n, p) => n + p[k], 0)]));
  return { ...sums, from: firstDay(records[0]), end: records.at(-1).end };
}

function comparison(prior, current, profit) {
  const measure = profit ? 'net_profit' : 'olp_pnl';
  const name = profit ? 'Net profit' : 'OLP PnL';
  const rows = [];
  const add = (label, metric, fn) => rows.push({ k: label, label, metric, prior: fn(prior), current: fn(current) });
  add('Days', 'count', p => p.days);
  add('Volume/day', 'usd', p => p.volume / p.days);
  add('Gross revenue', 'bps', p => rate(p, 'spreads_paid'));
  add('MM costs', 'bps', p => rate(p, 'mm_costs'));
  add('Rewards', 'bps', p => rate(p, 'rewards'));
  add('Net profit', 'bps', p => rate(p, 'net_profit'));
  if (!profit) {
    add('Treasury', 'bps', p => rate(p, 'treasury_inflow'));
    add('OLP PnL', 'bps', p => rate(p, 'olp_pnl'));
  }
  add(profit ? 'Profit margin' : 'OLP / gross', 'pct', p => p[measure] / p.spreads_paid);
  add(name + '/day', 'usd', p => p[measure] / p.days);
  const column = (key, p) => ({ key, label: fmtDate(p.from), sub: 'to ' + fmtDate(p.end), type: 'reportMetric', num: true });
  return { k: 'report-windows', kind: 'table', title: 'Four reports vs prior four', rows,
    cols: [{ key: 'label', label: 'Metric', type: 'label' }, column('prior', prior), column('current', current)] };
}

// Move daily volume first at the previous window's yield. Reprice each component on
// the current daily volume. The signed amounts sum to the observed change per day.
function bridge(prior, current, profit) {
  const measure = profit ? 'net_profit' : 'olp_pnl';
  const volume = current.volume / current.days;
  const delta = current[measure] / current.days - prior[measure] / prior.days;
  const terms = [['Gross rate', 'spreads_paid', 1], ['MM cost rate', 'mm_costs', -1], ['Rewards rate', 'rewards', -1]];
  if (!profit) terms.push(['Treasury rate', 'treasury_inflow', -1]);
  const rows = [{ label: 'Volume', value: (volume - prior.volume / prior.days) * (prior[measure] / prior.volume) }];
  for (const [label, k, sign] of terms) {
    rows.push({ label, value: sign * volume * (current[k] / current.volume - prior[k] / prior.volume) });
  }
  for (const row of rows) row.color = row.value < 0 ? 'coral' : 'blue';
  return { k: 'report-drivers', kind: 'bars', title: profit ? 'Change in daily net profit' : 'Change in daily OLP PnL',
    name: 'Contribution', unit: 'usd', sign: true, rows,
    unitLabel: fmt(delta, 'usd', { sign: true, whole: true }) + ' vs prior four reports' };
}

export function reportHistory(periods, index, cardId, unit) {
  if (!['ov.profit', 'ov.olp', 'olp.period'].includes(cardId) || !Array.isArray(periods)
    || !Number.isInteger(index) || !covered(periods[index])) return [];
  // Never skip a missing report, stitch across a gap or include a later report.
  let first = index;
  while (first > 0 && periods[first - 1]?.end === periods[first].start && covered(periods[first - 1])) first--;
  const records = periods.slice(first, index + 1);
  if (records.length < 2) return [];
  const profit = cardId === 'ov.profit';
  const chart = history(records, profit);
  if (records.length < 8) return [chart];
  const prior = aggregate(records.slice(-8, -4)), current = aggregate(records.slice(-4));
  const table = comparison(prior, current, profit);
  const drivers = bridge(prior, current, profit);
  if (!table.rows.every(r => Number.isFinite(r.prior) && Number.isFinite(r.current))
    || !drivers.rows.every(r => Number.isFinite(r.value))) return [chart];
  return unit === 'bps' ? [chart, table, drivers] : [chart, drivers, table];
}
