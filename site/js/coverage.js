import { load } from './data.js';
import { dayNum, fmt, fmtDate, fmtDay, fmtMonth, fmtSpan, isoDay, MINUS, rangeDays, weekStart } from './format.js';
import { renderTable } from './table.js';
import { h } from './ui.js';

const percent = new Intl.NumberFormat('en-US', { style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const validAmount = value => Number.isFinite(value) && value >= 0;
const validMicro = value => Number.isSafeInteger(value) && value >= 0;
const validDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
function requireArchive(condition) {
  if (!condition) throw new Error('Malformed coverage archive');
}

const fourVenueView = {
  view: 'four-venue', original: 'Per venue', label: 'Four-venue share',
  controls: { compare: ['range', '7', '30', '90'] },
};
const volumeLabels = { unitLabel: '7D volume', amountLabel: '7D volume', missing: 'Incomplete four-venue window' };
const oiLabels = { unitLabel: 'Open interest', amountLabel: 'open interest', missing: 'Incomplete four-venue observation' };

export const COVERAGE = {
  share: {
    ...fourVenueView, title: 'Omni volume share against perp DEXs, 7-day average', includeReferenceDay: true,
    files: ['fixed-basket-volume'], source: 'Omni API, CoinGecko',
    info: 'Omni’s seven-day average daily volume divided by the combined average daily volume of Omni, Hyperliquid, Aster and Lighter over the same UTC days. Each date requires all four venues. Change is the percentage-point difference from the comparison date. Hyperliquid includes HIP-3 and Lighter includes Robinhood Chain.',
    build: marketShare,
  },
  exchangeVolumeShare: {
    ...fourVenueView, title: 'Omni volume share against CEXs, 7-day average',
    files: ['share_levels'], source: 'Omni API, CoinGecko',
    info: 'Omni’s seven-day average daily volume divided by the combined average daily volume of Omni, Binance, OKX and Bybit over the same complete UTC days. The exchanges report futures volume. Each date requires all four venues. Change is the percentage-point difference from the comparison date.',
    build: ([file], window, state) => marketShareLevels(file.volume_7d, ['binance', 'okx', 'bybit'], window, state, volumeLabels),
  },
  dexOiShare: {
    ...fourVenueView, title: 'Omni open interest share against perp DEXs',
    files: ['share_levels'], source: 'Omni API, DefiLlama',
    info: 'Omni’s share of combined one-sided open interest at Omni, Hyperliquid, Aster and Lighter at each UTC day-end. Each date requires all four venues. Change is the percentage-point difference from the comparison date. Hyperliquid includes HIP-3.',
    build: ([file], window, state) => marketShareLevels(file.oi_dex, ['hyperliquid', 'aster', 'lighter'], window, state, oiLabels),
  },
  flows: {
    view: 'funding-cohorts', original: 'Total flows', label: 'Funding cohorts', title: 'Deposits and withdrawals by first funding month',
    files: ['flows-daily'], source: 'Arbitrum', controls: { month: /^\d{4}-(0[1-9]|1[0-2])$/ },
    info: 'Gross user deposits and withdrawals grouped by each pool’s first user deposit month. A chosen month uses its observed UTC days independently of the page range. Settlement, fees and rewards are excluded. Withdrawals before the first observed funding day appear separately.',
    build: fundingCohorts,
  },
  collateral: {
    view: 'concentration', original: 'Pool size', label: 'Concentration', title: 'Pool concentration',
    files: ['collateral-depth'], source: 'Arbitrum', controls: { pools: /^[1-9]\d{0,5}$/, coverageInterval: ['daily', 'monthly'] },
    info: 'USDC held by the largest settlement pools divided by all positive settlement pool balances. Pools are ranked separately at each UTC close. OLP and protocol wallets are excluded. Daily views use covered dates. Month-end uses complete UTC months.',
    build: poolConcentration,
  },
  referrals: {
    view: 'recipients', original: 'Payouts', label: 'Recipients', title: 'Referral reward recipients',
    files: ['rewards-depth', 'rewards-daily'], source: 'Arbitrum', controls: { coverageInterval: ['daily', 'weekly', 'monthly'] },
    info: 'Pool owners paid in USDC by the inferred referral reward wallet. Each owner counts once per UTC period across all pools. First receipt means their first recorded payout. Complete Monday–Sunday weeks appear if their Sunday is in range. Months must fit entirely in range.',
    build: referralRecipients,
  },
};

export async function coverageData(spec) {
  const files = await Promise.all(spec.files.map(load));
  return files.every(Boolean) ? files : null;
}

export function coverageWindow(range, reference, completed) {
  const end = completed ? isoDay(dayNum(reference) - 1) : reference;
  const days = rangeDays(range, end);
  return { range, end, start: Number.isFinite(days) ? isoDay(dayNum(end) - days + 1) : null };
}

const inside = (window, start, end = start) => (!window.start || start >= window.start) && end <= window.end;
const stamp = (start, end = start) => `${fmtSpan(start, end)} UTC`;
const points = (rows, dateKey, daily) => rows.map(row => {
  const key = row[dateKey];
  return { key, label: daily ? fmtDate(key) : fmtMonth(key), tick: daily ? fmtDay(key) : fmtMonth(key) };
});
const control = (key, label, opts, preferred, compact = false) => ({
  ctl: { key, label, compact }, opts, cur: opts.find(option => option.v === preferred) ?? opts[0],
});
const choice = (v, label, extra) => ({ v, label, ...extra });
const infoPeriod = (name, start, end) => [name, stamp(start, end)];

function shareOfTotal([, own, total]) {
  return Number.isFinite(own) && Number.isFinite(total) && total > 0 ? own / total : null;
}

function pointsChange(value) {
  const amount = Math.abs(value * 100).toFixed(2);
  return `${Number(amount) === 0 ? '' : value < 0 ? MINUS : '+'}${amount} pp`;
}

function marketShare([file], window, state) {
  requireArchive(Array.isArray(file.rows) && file.rows.every(row => Array.isArray(row) && validDay(row[0]) &&
    ((row[1] === null && row[2] === null) || (validMicro(row[1]) && validMicro(row[2]) && row[1] <= row[2]))));
  return marketShareRows(file.rows, window, state, volumeLabels);
}

function marketShareLevels(block, keys, window, state, labels) {
  const { dates, omni, venues } = block ?? {};
  requireArchive(Array.isArray(dates) && Array.isArray(venues) && dates.every((day, i) =>
    validDay(day) && isoDay(dayNum(day)) === day && (!i || dayNum(day) === dayNum(dates[i - 1]) + 1)));
  const columns = [omni, ...keys.map(key => {
    const matches = venues.filter(venue => venue?.key === key);
    requireArchive(matches.length === 1);
    return matches[0].values;
  })];
  requireArchive(columns.every(column => Array.isArray(column) && column.length === dates.length));
  const rows = dates.map((day, i) => {
    const amounts = columns.map(column => {
      const value = column[i];
      if (value === null) return null;
      requireArchive(validAmount(value));
      const cents = Math.round(value * 100);
      requireArchive(Number.isSafeInteger(cents) && cents / 100 === value);
      return cents;
    });
    if (amounts.includes(null)) return [day, null, null];
    const total = amounts.reduce((sum, amount) => sum + amount, 0);
    requireArchive(Number.isSafeInteger(total));
    return total > 0 ? [day, amounts[0], total] : [day, null, null];
  });
  return marketShareRows(rows, window, state, labels, true);
}

function marketShareRows(archive, window, state, { unitLabel, amountLabel, missing }, showIsolated = false) {
  const taken = archive.filter(([day]) => inside(window, day));
  const firstAt = taken.findIndex(row => shareOfTotal(row) !== null);
  if (firstAt < 0) return {};
  const rows = taken.slice(firstAt, taken.findLastIndex(row => shareOfTotal(row) !== null) + 1);
  const first = rows[0], latest = rows.at(-1);
  const lastDay = dayNum(latest[0]);
  const contrasts = [choice('range', 'First date in range', { short: 'Range', row: first })];
  for (const days of [7, 30, 90]) {
    const date = isoDay(lastDay - days);
    const row = rows.find(row => row[0] === date && shareOfTotal(row) !== null);
    if (row && row !== first) contrasts.push(choice(String(days), `${days} days earlier`, { short: `${days}D`, row }));
  }
  const compare = control('compare', 'Comparison baseline', contrasts, state.compare, true);
  const baseline = compare.cur.row, value = shareOfTotal(latest);
  const change = baseline === latest ? null : value - shareOfTotal(baseline);
  const values = rows.map(shareOfTotal), breaks = values.includes(null);
  const amounts = index => rows.map(row => row[index] == null ? null : row[index] / 100);
  const period = stamp(baseline[0], latest[0]);
  return {
    controls: [compare], details: change === null ? [] : [infoPeriod('Compared', baseline[0], latest[0])], asOf: latest[0],
    view: {
      type: 'time', range: window.range, grain: 'd', unit: 'pct', unitLabel, inspectMissing: true,
      x: rows.map(([key]) => ({ key, label: fmtDate(key) })),
      series: [{ id: 'omni-share', label: 'Omni share', color: 'blue', mark: 'line', breaks, draw: values, values,
        ...(showIsolated ? { gappy: values.length === 1, path: breaks ? values : null } : {}) }],
      tipExtra: [{ label: `Combined ${amountLabel}`, unit: 'usd', values: amounts(2) }, { label: `Omni ${amountLabel}`, unit: 'usd', values: amounts(1) }],
      emptyTip: () => missing,
      headline: { value, unit: 'pct', text: percent.format(value), label: period, delta: change === null ? null : { v: change, unit: 'pp' } },
      plotSummary: { value, text: percent.format(value), change, changeText: change === null ? null : pointsChange(change), date: baseline[0] },
    },
  };
}

function addFlowDay(period, day, observations) {
  period.start ??= day;
  period.end = day;
  requireArchive(observations && typeof observations === 'object' && !Array.isArray(observations));
  for (const [cohort, amounts] of Object.entries(observations)) {
    requireArchive(Array.isArray(amounts) && amounts.length === 2 && amounts.every(validMicro));
    const [deposits, withdrawals] = amounts;
    const totals = period.cohorts.get(cohort) ?? [0, 0];
    totals[0] += deposits;
    totals[1] += withdrawals;
    period.cohorts.set(cohort, totals);
  }
}

function monthLabel(month, start, end) {
  return start === `${month}-01` && isoDay(dayNum(end) + 1).endsWith('-01') ? fmtMonth(month) : fmtSpan(start, end);
}

function fundingCohorts([file], window, state) {
  requireArchive(file.days && typeof file.days === 'object' && !Array.isArray(file.days) && validDay(file.end));
  const selected = { cohorts: new Map() }, months = new Map();
  for (const [day, observations] of Object.entries(file.days)) {
    requireArchive(validDay(day));
    const month = day.slice(0, 7);
    if (!months.has(month)) months.set(month, { cohorts: new Map() });
    addFlowDay(months.get(month), day, observations);
    if (inside(window, day)) addFlowDay(selected, day, observations);
  }
  const opts = [choice('range', 'Selected range'),
    ...[...months].reverse().map(([month, { start, end }]) => choice(month, monthLabel(month, start, end)))];
  const picker = control('month', 'Period', opts, state.month);
  const period = months.get(picker.cur.v) ?? selected;
  const list = Array.from(period.cohorts).sort(([a], [b]) => a === 'unassigned' ? 1 : b === 'unassigned' ? -1 : b.localeCompare(a));
  return {
    controls: [picker], asOf: file.end, details: period.start ? [infoPeriod('Period', period.start, period.end)] : [],
    notice: file.end ? `Cohort data through ${fmtDate(file.end)} UTC.` : undefined,
    view: period.start ? { type: 'funding-cohorts', list, period } : null,
  };
}

export function flowTable(list, caption, period) {
  const largest = Math.max(1, ...list.flatMap(([, amounts]) => amounts));
  const amountCell = amount => {
    const value = amount / 1e6;
    return h('span', { class: 'cell-share', 'data-value': value, title: fmt(value, 'usd', { whole: true }) },
      h('span', { class: 'cell-bar', 'aria-hidden': 'true' },
        h('span', { class: 'cell-fill', style: { width: `${100 * amount / largest}%` } })),
      h('span', { text: fmt(value, 'usd') }));
  };
  const table = renderTable({ caption, rows: list, cols: [
    { label: 'First funded', cls: 'flow-cohort', cell: ([cohort]) => cohort === 'unassigned' ? 'Unassigned' : fmtMonth(cohort) },
    { label: 'Withdrawals', cls: 'flow-out', num: true, cell: ([, [, amount]]) => amountCell(amount) },
    { label: 'Deposits', cls: 'flow-in', num: true, cell: ([, [amount]]) => amountCell(amount) },
  ] });
  table.classList.add('flow-table');
  table.tBodies[0].tabIndex = 0;
  return h('div', { class: 'tview flow-scroll', role: 'region', 'aria-label': caption, 'data-start': period.start, 'data-end': period.end }, table);
}

function intervalControl(byInterval, preferred, labels, compact) {
  const opts = Object.keys(byInterval).filter(key => byInterval[key].length).map(key => choice(key, labels[key]));
  return control('coverageInterval', 'Interval', opts, preferred, compact);
}

function poolConcentration([file], window, state) {
  requireArchive(Array.isArray(file.ranks) && file.ranks.length && file.ranks.every(validMicro) && validDay(file.ledgerThrough));
  const validRow = row => row && validDay(row.day) && validAmount(row.balance) &&
    Array.isArray(row.amounts) && row.amounts.length === file.ranks.length && row.amounts.every(validAmount) &&
    Array.isArray(row.shares) && row.shares.length === file.ranks.length &&
    row.shares.every(share => share === null || (validAmount(share) && share <= 1));
  requireArchive(Array.isArray(file.rows) && file.rows.every(validRow) && Array.isArray(file.daily) && file.daily.every(validRow));
  const groups = { daily: file.daily.filter(row => inside(window, row.day)), monthly: file.rows.filter(row => inside(window, row.day)) };
  const intervals = intervalControl(groups, state.coverageInterval || 'daily', { daily: 'Daily', monthly: 'Month-end' }, true);
  const pools = control('pools', 'Pools', file.ranks.map(rank => choice(String(rank), `Top ${fmt(rank)}`)), state.pools || '100', true);
  const rows = groups[intervals.cur?.v];
  if (!rows?.length) return { asOf: file.ledgerThrough };
  const daily = intervals.cur.v === 'daily', index = file.ranks.indexOf(Number(pools.cur.v));
  const values = rows.map(row => row.shares[index]);
  const firstAt = values.findIndex(Number.isFinite), lastAt = values.findLastIndex(Number.isFinite);
  if (firstAt < 0) return { controls: [pools, intervals], asOf: file.ledgerThrough };
  const latest = rows[lastAt], value = values[lastAt];
  const history = new Map(rows.map(row => [row.day.slice(0, 7), row.shares[index]]));
  const changes = rows.map((row, i) => {
    const yearAgo = `${Number(row.day.slice(0, 4)) - 1}${row.day.slice(4, 7)}`;
    const before = daily ? values[firstAt] : history.get(yearAgo);
    return before == null || values[i] == null ? null : values[i] - before;
  });
  const observed = values.filter(Number.isFinite);
  const change = changes[lastAt], low = Math.min(...observed), high = Math.max(...observed), margin = Math.max((high - low) * 0.1, 0.005);
  const firstDay = rows[firstAt].day;
  const details = change == null || (daily && firstAt === lastAt) ? [] : [['Change', `${fmt(change, 'pp', { sign: true })}${daily ? ` (${fmtSpan(firstDay, latest.day)})` : ' YoY'}`]];
  return {
    controls: [pools, intervals], asOf: file.ledgerThrough, details,
    view: {
      type: 'time', range: window.range, cat: true, grain: daily ? 'd' : 'm', unit: 'pct', yMin: Math.max(0, Math.floor((low - margin) * 20) / 20),
      yMax: Math.min(1, Math.ceil((high + margin) * 20) / 20), x: points(rows, 'day', daily),
      inspectMissing: true, emptyTip: () => 'No positive pool balances',
      series: [{ id: 'share', label: `${pools.cur.label} share`, color: 'blue', mark: 'line', gappy: observed.length === 1, breaks: values.includes(null), values, draw: values }],
      tipExtra: [
        { label: daily ? `Change since ${fmtDate(firstDay)}` : 'Year-over-year change', unit: 'pp', values: daily && firstAt === lastAt ? [] : changes },
        { label: `${pools.cur.label} balance`, unit: 'usd', values: rows.map(row => row.amounts[index]) },
        { label: 'All positive pool balances', unit: 'usd', values: rows.map(row => row.balance) },
      ],
      headline: { value, unit: 'pct', label: daily ? fmtDay(latest.day) : fmtMonth(latest.day) },
    },
  };
}

const recipientIntervals = {
  daily: { label: 'Daily', grain: 'd', points: rows => points(rows, 'day', true), headline: row => fmtDay(row.day) },
  weekly: {
    label: 'Weekly', grain: 'w',
    points: rows => rows.map(({ week, through }) => ({ key: week, from: week, to: through, label: stamp(week, through), tick: fmtDay(week) })),
    headline: row => fmtSpan(row.week, row.through),
  },
  monthly: { label: 'Monthly', grain: 'm', points: rows => points(rows, 'month', false), headline: row => fmtMonth(row.month) },
};

function referralRecipients([depth, daily], window, state) {
  const validRow = row => row && [row.distinctWallets, row.first, row.returning, row.claims].every(validMicro) && validAmount(row.paid) &&
    row.first + row.returning === row.distinctWallets && row.distinctWallets <= row.claims;
  const weeks = Object.hasOwn(depth, 'weeks') ? depth.weeks : [];
  requireArchive(Array.isArray(depth.rows) && depth.rows.every(row => validRow(row) && typeof row.month === 'string' && /^\d{4}-\d{2}$/.test(row.month) && validDay(row.through)) &&
    Array.isArray(daily.rows) && daily.rows.every(row => validRow(row) && validDay(row.day)) &&
    validDay(daily.ledgerThrough) && depth.ledgerThrough === daily.ledgerThrough &&
    Array.isArray(weeks) && weeks.every((row, i) => validRow(row) && validDay(row.week) && weekStart(row.week) === row.week &&
      row.through === isoDay(dayNum(row.week) + 6) && row.through <= daily.ledgerThrough && (!i || row.week > weeks[i - 1].week)));
  const groups = {
    daily: daily.rows.filter(row => inside(window, row.day)),
    weekly: weeks.filter(row => inside(window, row.through)),
    monthly: depth.rows.filter(row => inside(window, `${row.month}-01`, row.through)),
  };
  const opts = Object.entries(recipientIntervals).filter(([key]) => groups[key].length).map(([key, { label }]) => choice(key, label));
  if (!opts.length) return { asOf: daily.ledgerThrough };
  const preferred = groups[state.coverageInterval]?.length ? state.coverageInterval : 'monthly';
  const interval = control('coverageInterval', 'Interval', opts, preferred);
  const rows = groups[interval.cur.v], { grain, points: chartPoints, headline } = recipientIntervals[interval.cur.v];
  const x = chartPoints(rows), latest = rows.at(-1), label = headline(latest);
  const share = rows.map(row => row.distinctWallets ? row.returning / row.distinctWallets : null);
  const series = [
    { id: 'first', label: 'First receipt', color: 'teal' },
    { id: 'returning', label: 'Returning recipient', color: 'blue' },
  ].map(item => {
    const values = rows.map(row => row[item.id]);
    return { ...item, mark: 'bar', values, draw: values };
  });
  const returning = share.at(-1) == null ? fmt(latest.returning) : `${fmt(latest.returning)} (${fmt(share.at(-1), 'pct')})`;
  return {
    controls: [interval], asOf: daily.ledgerThrough,
    details: [['Period', x.at(-1).label], ['First', fmt(latest.first)], ['Returning', returning]],
    view: {
      type: 'time', range: window.range, cat: true, grain, unit: 'count', stacked: true, unitLabel: 'Wallets',
      x, series,
      legend: series.map(item => ({ id: item.id, label: item.label, key: 'rect', color: item.color, fixed: true })),
      total: { label: 'Recipient wallets', values: rows.map(row => row.distinctWallets) },
      tipExtra: [{ label: 'Returning share', unit: 'pct', values: share }, { label: 'Payouts', unit: 'count', values: rows.map(row => row.claims) },
        { label: 'Rewards paid', unit: 'usd', values: rows.map(row => row.paid) }],
      headline: { value: latest.distinctWallets, unit: 'count', label },
    },
  };
}
