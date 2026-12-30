import { QuotedPanel, quoteProbe, binanceCredit, binanceFeeLabels, binanceIdentity } from './quoted.js';
import {combine as bundleReports,calendar as periodsFor,adjacent as earlierGroup,amount as periodValue,diff as comparing} from './financial-periods.js';

import { detailAction, shortLabel, shortUnit } from './chart-labels.js';
import { buildTrend, segmentOptions } from './retention.js';
// The generic card renderer. A card is: title, ⓘ, view controls, one headline figure,
// plot, legend. Source and as-of time live in the ⓘ. Everything is driven by the catalog entry.

import { load, peek, previewed, loadScope, frame, windowOf, buckets, aggregate, barGran, barsOf, intervalsOf, INTERVALS, sumRange, lastAt, firstIndex, snapshotBlock, sumCols, treasuryReceiptTail } from './data.js';
import { fmt, fmtDate, fmtDay, fmtPoint, fmtSpan, fmtMonth, fmtStamp, fmtTime, RANGE_LABEL, rangeDays, dayNum, isoDay } from './format.js';
import { Chart, cue, drawCharts, colorOf, ramp, rampAt, theme } from './chart.js';
import { byId, VENUE_COLOR, CLASSES, INTERVAL } from './catalog.js';
import { h, icon, infoPop, menu, closePop, toast, download, copyText } from './ui.js';
import { fillInfo } from './publishers.js';
import { renderTable } from './table.js';
import { readGenesisTrading } from './genesis.js';
import { parseAmount, perPoint, balanceValue, fdvChoices, pointsChoices, estimateAllocation } from './calc.js';
import { COVERAGE, coverageData, coverageWindow, flowTable } from './coverage.js';

const pick = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
const hasValue = v => (Array.isArray(v) ? v.some(x => x != null) : v != null);
const lastIndex = arr => { for (let i = arr.length - 1; i >= 0; i--) if (arr[i] != null) return i; return -1; };
const bare = v => (v == null ? '—' : v.toFixed(1)); // a figure whose unit is in its column header
const RANGE_KEY = { '24h': '24H', '7d': '7D', '30d': '30D', '90d': '90D', '180d': '180D', ytd: 'YTD', '1y': '1Y', all: 'All' };
const TOGGLES = { share: 'Share', cum: 'Cumulative', venues: 'Venues', candles: 'Candles' };
/** The toggles a card shows for a configuration and the view it draws: Share where the chart stacks or splits, Cumulative
 *  where the file carries the running total or the view can add one up, Venues where the entry has it, Candles where the
 *  view has a price pane. */
const togglesOf = (e, cfg, view, cumLock, cumOff) => ['share', 'cum', 'venues', 'candles'].filter(key => (e.toggles || []).includes(key) && (
  key === 'share' ? !cumLock && (cfg.stack || cfg.mirror || (cfg.bands && !(view && view.single)))
    : key === 'cum' ? !cumOff && !(view && view.scattered) : key === 'candles' ? !!(view && view.pane) : true));
// headline rules that add up the selected range
const RANGE_SUMS = ['sum', 'sumStack', 'net'];
// the forms drawn as a plot: they offer the table view, the PNG and the camera button
const PLOTTED = ['time', 'hbar', 'dots', 'waterfall', 'segmented', 'multiples', 'unlock', 'treemap'];
const refOf = app => ((app.meta && app.meta.data_as_of) || new Date().toISOString()).slice(0, 10);

/** Report periods that end inside the selected range, and the same number of periods before them. */
export function periodsIn(ends, range, ref) {
  const all = ends.map((_, i) => i);
  const days = rangeDays(range, ref);
  if (!Number.isFinite(days)) return { idx: all, prev: [] };
  const from = isoDay(dayNum(ref) - days);
  const idx = all.filter(i => ends[i] > from && ends[i] <= ref);
  if (!idx.length) return { idx, prev: [] };
  const k = idx.length, a = idx[0];
  return { idx, prev: a - k >= 0 ? all.slice(a - k, a) : [] };
}

// ---------- per-card view state (kept for the session, restored from deep links) ----------
// `interval` is the reader's Interval (null: the range's own bar); `ivNow` and `ivOwn` are the interval the card last
// drew and its range's own, null where it offers no choice and undefined before it has drawn.
const states = new Map();
// a card that may draw bars over days, so may carry an Interval: bars on a daily file, not on report periods, months or
// points weeks
const barsOverDays = e => e.mark === 'bar' && !/^(periods|monthly|points|ends:)/.test(e.shape || '');
export function stateOf(entry) {
  if (!states.has(entry.id)) {
    const st = { share: false, cum: false, venues: false, candles: false, table: false, iso: null, page: 0, events: entry.span === 12, interval: null, ivNow: undefined, ivOwn: undefined };
    // a control whose choices come from the files starts at its first choice, known once they arrive
    (entry.controls || []).forEach(c => { st[c.key] = c.choices ? null : c.default || c.options[0].v; });
    Object.assign(st, entry.defaults || {});
    states.set(entry.id, st);
  }
  return states.get(entry.id);
}
export function applyParams(entry, params) {
  const st = stateOf(entry);
  if (entry.id === 'ex.venue') {
    const view = params.get('view'), group = params.get('group'), size = params.get('size');
    const legacy = !view && entry.controls.some(c => params.has(c.key));
    Object.assign(st, entry.defaults);
    for (const c of entry.controls) st[c.key] = c.default;
    st.quoteView = legacy || view === 'history' || view === 'market' ? 'market' : 'dist';
    if (['crypto', 'tradfi'].includes(group)) st.quoteGroup = group;
    else if (group === 'swap' || group === 'tradfi_perp') st.quoteGroup = 'tradfi';
    if (size === '1m') st.quoteSize = size;
    if (group === 'swap' || group === 'tradfi_perp') st.group = 'tradfi';
  }
  if(entry.id==='fin.table'||entry.id==='fin.waterfall'||entry.id==='fin.cumulative')restoreFinancialPeriod(params);
  const coverage = COVERAGE[entry.coverage];
  if (coverage) {
    st.coverageView = params.get('view') === coverage.view ? coverage.view : null;
    if (st.coverageView) Object.entries(coverage.controls).forEach(([key, allowed]) => {
      const value = params.get(key);
      st[key] = value && (Array.isArray(allowed) ? allowed.includes(value) : allowed.test(value)) ? value : null;
    });
  }
  (entry.controls || []).forEach(c => { const v = params.get(c.key); if (v && (c.options.some(o => o.v === v) || (c.periods && /^\d{4}-\d{2}-\d{2}$/.test(v)) || (c.choices && /^[a-z0-9]{1,24}$/.test(v)))) st[c.key] = v; });
  (entry.toggles || []).forEach(k => { if (params.has(k)) st[k] = params.get(k) === '1'; });
  const iv = params.get(INTERVAL.key);
  if (iv && barsOverDays(entry) && INTERVALS.includes(iv)) st.interval = iv;
  st.iso = null;
}
/** The Interval a card's link names: what the card draws where that is not its range's own bar (a choice it could not
 *  draw has fallen back and names nothing), or the reader's choice as it stands before the card has drawn. */
export function intervalParam(st) {
  if (!st.interval) return null;
  if (st.ivNow === undefined) return st.interval;
  return st.ivNow && st.ivNow !== st.ivOwn ? st.ivNow : null;
}
export function paramsOf(entry) {
  const st = stateOf(entry), out = [], d = entry.defaults || {};
  if (entry.id === 'ex.venue') {
    if (st.quoteView !== 'market' && st.quoteView !== 'history') return [['view', 'snapshot'], ['group', st.quoteGroup], ['size', st.quoteSize]];
    out.push(['view', 'market']);
  }
  if (entry.id === 'fin.table' || entry.id === 'fin.waterfall'||entry.id==='fin.cumulative') {
    if (financeChoice.group !== 'report') out.push(['comparison', financeChoice.group]);
    if (financeChoice.key !== 'latest') out.push(['period', financeChoice.key]);
  }
  const coverage = COVERAGE[entry.coverage];
  if (coverage && st.coverageView === coverage.view) {
    return [['view', coverage.view], ...Object.keys(coverage.controls).flatMap(key => st[key] ? [[key, st[key]]] : [])];
  }
  (entry.controls || []).forEach(c => { if (st[c.key] != null && st[c.key] !== (c.choices ? null : c.default || c.options[0].v)) out.push([c.key, st[c.key]]); });
  const iv = intervalParam(st);
  if (iv) out.push([INTERVAL.key, iv]);
  (entry.toggles || []).forEach(k => { if (!!st[k] !== !!d[k]) out.push([k, st[k] ? '1' : '0']); });
  return out;
}

// `offer(needs, min, cfg)` says whether an option draws something in view; `cfg` holds the earlier controls' choices, so a
// later control is judged on the rows they leave (ex.venue: Size and Fees within the group shown)
function resolve(entry, st, offer, choices) {
  let cfg = { ...entry };
  const shown = [];
  (entry.controls || []).forEach(control => {
    const c = control.choices ? choices(control, cfg) : control;
    const opts = c.options.filter(o => !o.needs || offer(o.needs, o.min || 1, cfg));
    const cur = opts.find(o => o.v === st[c.key]) || opts.find(o => o.v === c.default) || opts[0];
    // `only`: a control that applies to one value of an earlier control (Size and Fees to cost) is hidden otherwise
    const applies = !c.only || Object.entries(c.only).every(([k, v]) => cfg[k] === v);
    if (cur && cur.set && applies) cfg = { ...cfg, ...cur.set };
    cfg[c.key] = cur ? cur.v : null;
    if (opts.length > 1 && applies) shown.push({ ctl: c, opts, cur });
  });
  return { cfg, shown };
}

// ---------- series that come from the file rather than the catalog ----------
const PAIR_COLOR = { XAU: 'amber', XAG: 'blue', CL: 'coral', US500: 'teal' };
const CYCLE = ['blue', 'amber', 'teal', 'sky', 'coral'];
function dynamicSeries(cfg, file) {
  if (cfg.dynamic === 'classes') {
    // asset classes: the keys come from the file, in the catalog's base-to-top order; names and colours from CLASSES
    const root = cfg.shape && cfg.shape.startsWith('sub:') ? file[cfg.shape.slice(4)] || {} : file;
    const obj = cfg.classes ? pick(root, cfg.classes) || {} : root;
    // a class with no figure above zero anywhere (FX, which has no listing) has no series and no legend entry
    return CLASSES.filter(([k]) => Array.isArray(obj[k]) && obj[k].some(v => v)).map(([k, label, color]) => ({ col: cfg.classes ? `${cfg.classes}.${k}` : k, label, color }));
  }
  if (cfg.dynamic === 'bandlines') {
    // one line per band of the scope's volume card (`bandLines`: a block keyed by band), named and coloured as the bands
    const obj = pick(file, cfg.bandLines) || {};
    return uniqueBands(obj).map(([k, label, color]) => ({ col: `${cfg.bandLines}.${k}`, label, color }));
  }
  if (cfg.dynamic === 'tickers') {
    // the largest markets in the selection, named by the file. A swap scope carries two rates per ticker:
    // the rate longs pay (solid) and the rate shorts receive (same hue at 50%).
    const blk = pick(file, cfg.tickers) || {}, ts = (blk.tickers || []).slice(0, 5).map(String).filter(t => !t.includes('.'));
    // a block read as its own calendar (`shape: 'sub:<block>'`) names its columns from inside it
    const pre = cfg.shape === `sub:${cfg.tickers}` ? '' : `${cfg.tickers}.`;
    if (blk.series) return ts.map((t, i) => ({ col: `${pre}series.${t}`, label: t, color: CYCLE[i] }));
    return ts.flatMap((t, i) => [
      { col: `${cfg.tickers}.long.${t}`, label: `${t}, longs pay`, color: CYCLE[i], lg: t, lgLabel: t, side: 'Longs pay', endLabel: false },
      { col: `${cfg.tickers}.short.${t}`, label: `${t}, shorts receive`, color: CYCLE[i], lg: t, lgLabel: t, side: 'Shorts receive', faint: true, endLabel: false },
    ]);
  }
  if (cfg.dynamic === 'peers') {
    return [{ col: 'variational', label: 'Omni', color: 'blue', strong: true, endLabel: true, lg: 'variational' }]
      .concat((file.venues || []).map((v, i) => ({ col: `venues.${i}`, label: String(v.name), color: 'grey', dim: true, endLabel: true, lg: 'others', lgLabel: 'Other venues' })));
  }
  if (cfg.dynamic === 'pairs') {
    return (file.pairs || []).map((p, i) => ({ col: `${cfg.prefix}.${p.key}`, label: String(p.label), color: PAIR_COLOR[p.key] || CYCLE[i % CYCLE.length] }));
  }
  if (cfg.dynamic === 'launch') {
    return (file.launch || []).slice(0, 5).map((l, i) => ({ col: `launch.${i}`, label: `By ${l.label}`, color: CYCLE[i] }));
  }
  return [];
}

// The bands of a scoped stack: market groups or asset classes, whichever the scope carries. Crypto is one band: a
// group scope's file keeps crypto majors and other crypto, and all crypto on the days before the first TradFi listing
// whose crypto is not split, and the card adds them up (`sum`, via sumCols).
const CRYPTO_PARTS = ['all_crypto', 'crypto_majors', 'other_crypto'];
const BANDS = [
  // every crypto listing is a perpetual; named to match TradFi perpetuals (Overview's split keeps Crypto and TradFi)
  ['crypto', 'Crypto perpetuals', 'blue'],
  ['tradfi_perp', 'TradFi perpetuals', 'coral'], ['tradfi_swap', 'Swaps', 'amber'], ['swap', 'Swaps', 'amber'], ['tradfi', 'TradFi', 'amber'],
].concat(CLASSES);
// the BANDS entries a block holds, each key once (crypto is both a group band and an asset class)
const uniqueBands = obj => BANDS.filter(([k], i) => Array.isArray(obj[k]) && BANDS.findIndex(([x]) => x === k) === i);
function bandSeries(cfg, file) {
  const obj = pick(file, `${cfg.bands}.bands`) || {}, at = k => `${cfg.bands}.bands.${k}`;
  const parts = Array.isArray(obj.crypto) ? [] : CRYPTO_PARTS.filter(k => Array.isArray(obj[k]));
  const [, label, color] = BANDS[0];
  const crypto = parts.length ? [{ col: at('crypto'), sum: parts.map(at), label, color }] : [];
  const known = uniqueBands(obj).map(([k, label, color]) => ({ col: at(k), label, color }));
  const rest = Object.keys(obj).filter(k => Array.isArray(obj[k]) && !BANDS.some(b => b[0] === k) && !CRYPTO_PARTS.includes(k) && !k.includes('.')).map(k => ({ col: at(k), label: k, color: 'grey' }));
  return crypto.concat(known, rest);
}

// A total whose parts are known on some days only: the scope's bands (`bands: 'volume'`) or a named split
// (`splitBy: { total, parts }`). Days where the total is known and no part is draw as one dark slate `Not split` bar,
// present and quiet, so the split data leads.
const NOT_SPLIT = 'notsplit';
// A UTC counter and a closing 24h snapshot can cover slightly different trades.
// Keep the measured market amounts. Never spread the difference across products.
function withMarketClose(parts, colOf, dates, totals, close, overview) {
  if (!close || !Object.keys(close).length) return parts;
  const columns = parts.map(p => ({ ...p, arr: colOf(p).slice() }));
  const gap = Array(totals.length).fill(null);
  const cents = n => Math.round(n * 100);
  dates.forEach((date, i) => {
    const row = close[date];
    if (!row || !Number.isFinite(totals[i]) || columns.some(p => p.arr[i] != null)) return;
    const amounts = [row.crypto, row.tradfi_perp, row.swap];
    if (!amounts.every(v => Number.isFinite(v) && v >= 0)) return;
    const [crypto, perps, swaps] = amounts.map(cents);
    const observed = crypto + perps + swaps, diff = cents(totals[i]) - observed;
    if (observed <= 0 || diff <= 0) return;
    const values = overview ? { 'split.crypto': crypto, 'split.tradfi': perps + swaps }
      : { 'volume.bands.crypto': crypto, 'volume.bands.tradfi_perp': perps, 'volume.bands.swap': swaps };
    if (columns.length !== Object.keys(values).length || !columns.every(p => Number.isFinite(values[p.col]))) return;
    columns.forEach(p => { p.arr[i] = values[p.col] / 100; });
    gap[i] = diff / 100;
  });
  if (gap.some(v => v != null)) columns.push({ col: 'volumeGap', label: 'Gap to total', color: 'slate', arr: gap });
  return columns;
}

function splitOf(cfg, file) {
  if (cfg.bands) return { total: `${cfg.bands}.total`, parts: bandSeries(cfg, file), min: 2 };
  if (cfg.splitBy && typeof cfg.splitBy === 'object') return { total: cfg.splitBy.total, parts: cfg.splitBy.parts, min: 1 };
  return null;
}

const running = vals => { let acc = 0, on = false; return vals.map(v => { if (v != null) { acc += v; on = true; } return on ? acc : null; }); };

function bucketLabel(b, gran, fr) {
  if (gran === 'd') return fmtDate(b.key);
  if (gran === 'i') return fmtPoint(b.key);
  if (gran === 'w' || gran === 'p') return fmtSpan(b.from, b.to);
  if (gran === 'wk') return `Week ${fr.weeks[b.i0]}, ${fmtDate(b.key)}`;
  if (fr.grain === 'm') return fmtMonth(b.key);
  const y = +b.key.slice(0, 4), mo = +b.key.slice(5, 7);
  const whole = b.from.slice(8) === '01' && +b.to.slice(8) === new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return whole ? fmtMonth(b.key) : fmtSpan(b.from, b.to);
}

// What one bar is: `USD per day`, `per week`, `Share at day end`, `USD per two weeks`.
function unitLabelOf(unit, gran, { share, flow, cum, unitWord }) {
  const period = { d: 'day', w: 'week', m: 'month', p: 'two weeks', wk: 'week' }[gran];
  const word = share ? 'Share' : unit === 'usd' ? 'USD' : unitWord || '';
  if (cum) return `Cumulative${word ? ' ' + word : ''}`;
  if (!share && ['bps', 'pct', 'rate', 'times'].includes(unit)) return gran === 'p' ? 'per two-week period' : `per ${period}`;
  return `${word}${word ? ' ' : ''}${flow ? `per ${period}` : `at ${period} end`}`;
}

const THIN = 14;
// Several lines with too few dates to read as lines: the latest date, one horizontal bar per series. Two
// series under one name (the two financing rates of a swap) are two bars beside one label.
function latestBars(cfg, fr, defs, cols, li) {
  const at = k => (cols[k][li] == null ? null : cols[k][li] * (defs[k].times || 1));
  const groups = [];
  defs.forEach((d, k) => {
    const id = d.lg || d.col;
    let g = groups.find(x => x.id === id);
    if (!g) groups.push(g = { id, label: d.lgLabel || d.label, parts: [] });
    g.parts.push({ label: d.label, side: d.side, v: at(k) });
  });
  const two = groups.length > 0 && groups.every(g => g.parts.length === 2 && g.parts[0].side && g.parts[1].side);
  const rows = (two ? groups : groups.flatMap(g => g.parts.map(p => ({ label: g.parts.length > 1 ? p.label : g.label, parts: [p] })))).filter(g => g.parts.some(p => p.v != null));
  if (!rows.length) return null;
  const name = cfg.valueName || 'Value', names = two ? rows[0].parts.map(p => p.side) : null, blue = colorOf('blue'), date = fr.dates[li];
  return {
    type: 'hbar', cats: rows.map(r => r.label), values: rows.map(r => r.parts[0].v), values2: two ? rows.map(r => r.parts[1].v) : undefined, names,
    colors: rows.map(() => blue), unit: cfg.unit, name, extra: [], unitLabel: fmtPoint(date),
    legend: two ? names.map((n, k) => ({ id: `side${k}`, label: n, color: 'blue', opacity: k ? 0.5 : undefined, key: 'rect', fixed: true })) : [],
    plotH: rows.length * (two ? 46 : 36) + 26,
    // the bars are markets unless the entry names what they are (`category`: venues on Market Share)
    table: () => ({
      cols: [{ label: 'Market' }].concat((names || [name]).map(n => ({ label: n, num: true }))),
      rows: rows.map(r => [r.label].concat(r.parts.map(p => fmt(p.v, cfg.unit)))),
    }),
  };
}

// ---------- the time-series model ----------
export function buildTime(cfg, file, st, app) {
  const platformVolume = cfg.id === 'ov.volume' || (cfg.id === 'mk.volume' && app.scopeKey?.() === 'all.all');
  // `byRange`: settings of a range (net buy volume: per hour to 7D, per day beyond, no headline at 24H)
  if (cfg.byRange) cfg = { ...cfg, ...(cfg.byRange[app.G.range] || cfg.byRange.other || {}) };
  // `hourlyWhileYoung`: per hour at every range while the token has traded seven days or fewer (one day is not one bar)
  if (cfg.hourlyWhileYoung) {
    const ledger = cfg.shape?.startsWith('ledger:');
    const days = ledger ? frame(file, 'ledger:daily')?.dates : pick(file, 'daily.dates');
    if ((days?.length || 0) <= 7) cfg = { ...cfg, shape: ledger ? 'ledger:hourly' : 'sub:hourly', intradayBars: true };
  }
  const fr = frame(file, cfg.shape);
  if (!fr || !fr.dates.length) return null;
  const range = app.G.range;
  const canCum = (cfg.toggles || []).includes('cum'), canShare = (cfg.toggles || []).includes('share');
  let cumOn = st.cum && canCum;
  let defs = cfg.series || (cfg.dynamic ? dynamicSeries(cfg, file) : []);
  if (cfg.id === 'fin.perdollar') {
    // The opening date is the prior close. Use the same inclusive dates as the statement.
    fr.starts = file.periods.map(p => isoDay(dayNum(p.start) + 1));
    // Use the report amounts directly. The separately published bps fields round to two decimals.
    defs = defs.map(d => ({ ...d, arr: file.periods.map(p =>
      Number.isFinite(p[d.col]) && Number.isFinite(p.volume) && p.volume > 0
        ? p[d.col] / p.volume * 1e6 : null) }));
  }
  // a series' values: a column of the file, the sum of several (the crypto bands as one), or one derived here
  // (Not split)
  const colOf = d => d.arr || (d.sum ? sumCols(d.sum.map(c => fr.col(c))) : fr.col(d.col));
  defs = (defs || []).filter(d => colOf(d));

  // A total with parts (scope bands, the crypto and TradFi split): drawn as a stack of the parts on the days
  // that have them and one grey Not split bar on the days that do not. With no part known inside the range,
  // the total is drawn alone. A split never falls back to a cross-section. A scope of one band that holds the whole
  // total on every day (crypto, on Crypto Perpetuals) is drawn as that band alone, in the stack's marks, with no Share
  // view (`oneBand`).
  let stackOn = !!cfg.stack, totalCol = null, single = false, oneBand = false;
  const sp = splitOf(cfg, file);
  if (sp) {
    const tc = fr.col(sp.total);
    if (!tc && cfg.bands) return null;
    if (tc) {
      const w0 = windowOf(fr, range, cfg.minPoints), a = Math.max(w0.i0, firstIndex(tc)), z = Math.min(w0.i1, lastIndex(tc));
      let parts = sp.parts.filter(d => colOf(d));
      if (platformVolume) parts = withMarketClose(parts, colOf, fr.dates, tc, file.market_close, cfg.id === 'ov.volume');
      const pc = parts.map(colOf);
      let seen = false;
      for (let i = a; i <= z && !seen; i++) if (tc[i] != null && pc.some(c => c[i] != null)) seen = true;
      oneBand = !!cfg.bands && parts.length === 1 && tc.every((t, i) => t == null || pc[0][i] != null);
      if ((parts.length >= sp.min || oneBand) && seen) {
        const rest = tc.map((t, i) => (t != null && !pc.some(c => c[i] != null) ? t : null));
        defs = parts.concat(rest.some(v => v != null) ? [{ col: NOT_SPLIT, label: platformVolume ? 'Breakdown unavailable' : 'Not split', color: 'slate', arr: rest }] : []);
        stackOn = true; totalCol = tc;
      } else if (cfg.bands) {
        defs = [{ col: sp.total, label: cfg.valueName || 'Total', color: 'blue' }]; single = true;
      }
    }
  }
  if (!defs.length) return null;

  // window: the global range, clamped to where these series have data
  const win = windowOf(fr, range, cfg.minPoints);
  // paired bars compare two sources period by period, so they need both
  if (cfg.paired && defs.length < (cfg.series || []).length) return null;
  const cols = defs.map(colOf);
  // the columns that decide whether a date holds a value: the total behind a split, Omni alone in its share view
  const keyCols = totalCol ? [totalCol] : cfg.dynamic === 'peers' && !st.venues ? cols.slice(0, 1) : cols;
  const has = i => (cfg.paired ? keyCols.every(c => c[i] != null) : keyCols.some(c => c[i] != null));
  const first = (cfg.paired ? Math.max : Math.min)(...keyCols.map(firstIndex)), last = Math.max(...keyCols.map(lastIndex));
  // a week of snapshots runs to the latest snapshot, so a market that is closed now shows as closed
  const i1 = fr.grain === 'i' ? win.i1 : Math.min(win.i1, last);
  let i0 = Math.max(win.i0, first);
  if (i0 > i1) i0 = Math.max(first, i1 - (win.i1 - win.i0));

  // The days inside the range that hold a value, and where their trailing run of consecutive days starts. Days that
  // skip a day, with a trailing run shorter than 14, are sampled days: a running total over them means nothing, so
  // the card then has no Cumulative view and draws its values as they are, whatever the toggle says.
  const days = [];
  if (fr.grain === 'd') for (let i = i0; i <= i1; i++) if (has(i)) days.push(i);
  let run = days.length - 1;
  while (run > 0 && days[run - 1] === days[run] - 1) run--;
  const scattered = run > 0 && days.length - run < THIN;
  if (scattered) cumOn = false;

  // Thin series. One series with fewer than three points is its headline figure and date, over the bars the
  // entry names for that case (the two sides behind a ratio) or with no plot; several lines with fewer than 14
  // points draw their latest point as one bar per series. Both become lines as points arrive. Daily series
  // count the dates the file holds; half-hourly snapshots count the points in view.
  if (cfg.thin !== false && (fr.grain === 'd' || fr.grain === 'i') && !cumOn && !stackOn && !sp && !cfg.mirror && !cfg.paired && !cfg.markers && cfg.dynamic !== 'peers' && (cfg.mark || 'line') === 'line') {
    const cs = defs.map(colOf);
    const from = fr.grain === 'i' ? windowOf(fr, range, 0).i0 : 0;
    let dated = 0, li = -1;
    for (let i = from; i < fr.dates.length; i++) if (cs.some(c => c[i] != null)) { dated++; li = i; }
    if (defs.length === 1 && li >= 0 && dated < 3) {
      const v = cs[0][li] * (defs[0].times || 1), date = fr.dates[li];
      const headline = { value: v, unit: cfg.unit, label: fmtPoint(date), delta: null };
      const tb = cfg.thinBars, sides = tb ? tb.series.map(s => ({ ...s, v: (fr.col(s.col) || [])[li] })).filter(s => s.v != null) : [];
      if (sides.length > 1) {
        return {
          type: 'hbar', cats: sides.map(s => s.label), values: sides.map(s => s.v), colors: sides.map(s => colorOf(s.color)), unit: tb.unit, name: tb.name,
          extra: [], legend: [], headline, plotH: sides.length * 36 + 12, fit: true,
          table: () => ({ cols: [{ label: 'Side' }, { label: tb.name, num: true }], rows: sides.map(s => [s.label, fmt(s.v, tb.unit)]) }),
        };
      }
      return { type: 'figure', legend: [], headline };
    }
    if (defs.length > 1 && li >= 0 && dated < THIN) return latestBars(cfg, fr, defs, cs, li);
  }

  let baseMark = cfg.mark || 'line';
  // a banded card with no bands to draw may name another mark for its one series (open interest: a line)
  if (single && cfg.singleMark) baseMark = cfg.singleMark;
  // half-hourly snapshots are levels read through the day: a line, whatever the daily mark
  if (fr.grain === 'i' && baseMark === 'bar' && !cfg.intradayBars) baseMark = 'line';
  // bars take their period from the range; lines (and cumulative views) stay daily
  const barLike = baseMark === 'bar' && !cumOn;
  let gran = fr.grain === 'd' ? (barLike ? barGran(range, fr.dates[fr.dates.length - 1]) : 'd') : fr.grain;
  // `dailyUpTo`: bars stay daily while the days in view are no more than that (a token in its first weeks at All)
  if (barLike && fr.grain === 'd' && cfg.dailyUpTo && i1 - i0 + 1 <= cfg.dailyUpTo) gran = 'd';

  // A chart never shows an empty slot. Of the dates that hold a value inside the range:
  //  1. when they cover every period from the first to the last (a day, or the week or month one bar stands
  //     for; a zero is a value), the time axis is drawn as usual;
  //  2. otherwise the trailing run of consecutive dates ending at the latest, if it holds 14 or more, is drawn
  //     alone on a time axis that starts at its first date;
  //  3. otherwise every dated value takes its own evenly spaced slot on a category axis, in date order, unbinned.
  // Report periods, months and weeks of a fixed-period file draw the periods that hold a value; half-hourly
  // snapshots are drawn as they are.
  let bks, sampled = 0, interval = null;
  if (fr.grain === 'd') {
    if (!days.length) return null;
    const z = days[days.length - 1];
    // a young series is never drawn as one or two coarse buckets: it steps down to a finer period
    const fit = a => {
      let g = gran, b = buckets(fr, { i0: a, i1: z }, g);
      while (g !== 'd' && b.length < 3) { g = g === 'm' ? 'w' : 'd'; b = buckets(fr, { i0: a, i1: z }, g); }
      return { g, b };
    };
    const filled = b => { for (let i = b.i0; i <= b.i1; i++) if (has(i)) return true; return false; };
    let f = fit(days[0]);
    if (!f.b.every(filled)) f = days.length - run >= THIN ? fit(days[run]) : null;
    if (f && barLike) {
      // the Interval: the range's own bar (f) until the reader chooses another this window can draw, at least three bars
      // of about a pixel and a half each in the plot (`plotW`, the card's measure); a choice it cannot draw falls back
      const own = f.g, offerAt = w => intervalsOf(fr, days, own, w), offered = offerAt(st.plotW);
      if (st.interval && st.interval !== own && offered.includes(st.interval)) f = { g: st.interval, b: barsOf(fr, days, st.interval) };
      interval = { cur: f.g, own, offered, offerAt };
    }
    if (f) { gran = f.g; bks = f.b; }
    else {
      gran = 'd'; sampled = days.length;
      bks = days.map(i => ({ key: fr.dates[i], from: fr.dates[i], to: fr.dates[i], i0: i, i1: i }));
    }
  } else {
    bks = buckets(fr, { i0, i1 }, gran);
    if (fr.grain !== 'i') bks = bks.filter(b => has(b.i0));
    if (!bks.length) return null;
  }
  const agg = cfg.agg || 'last';
  // a stack read at period ends takes every part from one day: the last day in the period that holds a value
  const at = agg === 'last' && stackOn && bks.some(b => b.i1 > b.i0)
    ? bks.map(b => { for (let i = b.i1; i >= b.i0; i--) if (cols.some(c => c[i] != null)) return i; return -1; }) : null;
  const agged = c => (at ? at.map(i => (i < 0 || c[i] == null ? null : c[i])) : aggregate(c, bks, agg));

  let series = defs.map((d, k) => {
    // a series may add up its buckets where the card reads levels (the Holders chart's joined and left under its count)
    const v = d.agg && d.agg !== agg ? aggregate(cols[k], bks, d.agg) : agged(cols[k]);
    return {
      id: d.col, label: d.label, color: d.color, neg: !!d.neg, mark: d.mark || baseMark, step: !!cfg.step,
      lg: d.lg || d.col, lgLabel: d.lgLabel || d.label, dim: d.dim, strong: d.strong, endLabel: d.endLabel,
      faint: !!d.faint, bySign: !!d.bySign,
      values: d.times ? v.map(x => (x == null ? null : x * d.times)) : v,
    };
  });
  // each bucket's own amount, kept before a Cumulative view replaces the values (the buyback card's table of days)
  series.forEach(s => { s.raw = s.values; });
  // a part with no value in view has no segment and no legend entry
  if (stackOn) series = series.filter(s => s.values.some(v => v != null));
  if (!series.length) return null;
  let unit = cfg.unit, stacked = stackOn, mirror = !!cfg.mirror, total = null, yMin = cfg.yMin, yMax = cfg.yMax;
  let tipExtra = null;

  if (cfg.tip) {
    // figures behind the plotted one, for the tooltip only (the two sides behind a ratio, and their difference)
    const of = c => aggregate(fr.col(c), bks, agg);
    tipExtra = cfg.tip.map(x => {
      const a = of(x.minus ? x.minus[0] : x.col), b = x.minus ? of(x.minus[1]) : null;
      return { label: x.label, unit: x.unit || 'usd', values: b ? a.map((v, k) => (v == null || b[k] == null ? null : v - b[k])) : a };
    });
  }
  let shareAxis = false, cumBars = false;

  if (cumOn) {
    if (cfg.cumulative) {
      const c = cfg.cumulative;
      series = [{ id: c.col, label: c.label, lgLabel: c.label, lg: 'cum', color: 'blue', mark: 'area', values: aggregate(fr.col(c.col), bks, 'last') }];
      stacked = false; mirror = false;
    } else if (cfg.net) {
      const p = aggregate(fr.col(cfg.net.plus), bks, 'sum'), q = aggregate(fr.col(cfg.net.minus), bks, 'sum');
      series = [{ id: 'net', label: cfg.net.label, lgLabel: cfg.net.label, lg: 'net', color: 'blue', mark: 'area', values: running(p.map((v, b) => (v == null && q[b] == null ? null : (v || 0) - (q[b] || 0)))) }];
      stacked = false; mirror = false;
    } else {
      series.forEach(s => { s.values = running(s.values); });
      const nonneg = series.every(s => s.values.every(v => v == null || v >= 0));
      cumBars = stacked && !nonneg;
      series.forEach(s => { s.mark = cumBars ? 'bar' : 'area'; s.step = false; });
    }
  }

  if (cfg.dynamic === 'peers' && !st.venues) {
    // Count the actual constituents. Historical coverage changes by venue.
    tipExtra = [{ label:'Venues reporting',unit:'count',plain:true,
      values:bks.map((_,b)=>series.filter(s=>Number.isFinite(s.values[b])).length) }];
    const den = bks.map((_, b) => series.reduce((a, s) => a + (s.values[b] || 0), 0));
    const v = series[0].values.map((x, b) => (x == null || !den[b] ? null : x / den[b]));
    series = [{ id: 'share', label: "Omni's share", lgLabel: "Omni's share", lg: 'share', color: 'blue', mark: 'line', values: v }];
    unit = 'pct';
  } else if ((st.share && canShare && !oneBand || cfg.shares) && (stacked || mirror)) {
    // `shares`: a stack the file already holds as shares of the whole, always drawn on the share axis (no toggle); a
    // Share view left on in another scope does not apply to one band, which offers none
    const den = bks.map((_, b) => series.reduce((a, s) => a + (s.values[b] || 0), 0));
    series.forEach(s => { s.values = s.values.map((v, b) => (v == null || !den[b] ? null : v / den[b])); });
    unit = 'pct'; shareAxis = true; // shares of a whole tick in quarters
    if (stacked && series.every(s => s.values.every(v => v == null || v >= 0))) { yMin = 0; yMax = 1; }
  } else if (stacked) {
    total = { label: cfg.totalLabel || 'Total', values: bks.map((_, b) => { const p = series.map(s => s.values[b]).filter(v => v != null); return p.length ? p.reduce((a, v) => a + v, 0) : null; }) };
  } else if (mirror && cfg.net && series.length === 2) {
    total = { label: cfg.net.label, values: bks.map((_, b) => { const a = series[0].values[b], c = series[1].values[b]; return a == null && c == null ? null : (a || 0) - (c || 0); }) };
  }

  // hollow markers for a second, sparser source (reported figures)
  if (cfg.markers && !cumOn) {
    const vals = bks.map(() => null);
    (file[cfg.markers.list] || []).forEach(r => {
      const d = r[cfg.markers.date];
      const b = bks.findIndex(k => d >= k.from && d <= k.to);
      if (b >= 0) vals[b] = r[cfg.markers.value];
    });
    if (vals.some(v => v != null)) series.push({ id: 'markers', label: cfg.markers.label, lgLabel: cfg.markers.label, lg: 'markers', color: cfg.markers.color, mark: 'marker', values: vals });
  }

  // drawing values: below-zero series are negated; sparse lines show their observations
  const lines = series.filter(s => s.mark === 'line' && !s.dim);
  series.forEach(s => {
    s.stack = stacked && s.mark !== 'marker' && !cfg.paired;
    s.draw = s.values.map(v => (v == null ? null : s.neg ? -v : v));
    if (s.mark === 'line' || s.mark === 'area') {
      const a = s.draw.findIndex(v => v != null), z = lastIndex(s.draw);
      // observations are marked while they are few; a long sparse history reads as a line
      const seen = s.draw.filter(v => v != null).length;
      s.gappy = fr.grain === 'i' ? seen <= 20 : a >= 0 && (a === z || seen < THIN || (seen <= 24 && s.draw.slice(a, z + 1).some(v => v == null)));
      // Snapshots are not joined across a stretch without quotes (a closed swap). Across slots where no snapshot
      // was taken the line runs straight from one reading to the next, as it would on a time axis: `path` holds
      // those in-between positions for drawing only; values, tooltips and markers stay on the readings.
      if (fr.grain === 'i') {
        s.breaks = true;
        if (fr.absent) {
          const path = s.draw.slice();
          let p = -1; // the last reading before the current run of absent slots
          for (let k = 0; k < path.length; k++) {
            if (s.draw[k] != null) {
              if (p >= 0 && k - p > 1) for (let j = p + 1; j < k; j++) path[j] = s.draw[p] + (s.draw[k] - s.draw[p]) * (j - p) / (k - p);
              p = k;
            } else if (!fr.absent[bks[k].i0]) p = -1;
          }
          s.path = path;
        }
      }
      if (s.endLabel === undefined && !stacked && s.mark === 'line' && lines.length > 1 && lines.length <= 4) s.endLabel = true;
    }
    if (mirror && s.mark === 'area') s.wash = 0.16;
  });

  // legend: one entry per legend group, in the series' order; click isolates
  const legend = [];
  series.forEach(s => {
    if (platformVolume && (s.lg === NOT_SPLIT || s.lg === 'volumeGap')) return;
    if (!legend.some(l => l.id === s.lg)) legend.push({ id: s.lg, label: s.lgLabel || s.label, color: s.color, opacity: s.opacity, key: s.mark === 'marker' ? 'ring' : s.mark === 'line' ? 'line' : 'rect' });
  });
  const iso = legend.some(l => l.id === st.iso) ? st.iso : null;
  series.forEach(s => { s.hidden = !!iso && s.lg !== iso; });

  // events inside the window; on a category axis only an event on one of the sampled dates
  let events = [];
  // `siteEvents: false`: a chart on another timeline than Omni's (the token page's buyback card) draws none of the site's events
  if (st.events && cfg.siteEvents !== false && app.events && bks.length > 1 && fr.grain !== 'i') {
    events = app.events.map(e => {
      let idx = -1;
      if (sampled) idx = bks.findIndex(b => b.key === e.date);
      else {
        for (let b = 0; b < bks.length; b++) if (bks[b].from <= e.date) idx = b;
        if (e.date < bks[0].from || e.date > bks[bks.length - 1].to) idx = -1;
      }
      return idx < 0 ? null : { index: idx, label: String(e.label) };
    }).filter(Boolean);
  }

  // the file's own dated events that name this chart (`fileEvents`: claiming opened on the claimed chart), on the bucket
  // that holds each; one outside the buckets in view is not drawn
  if (cfg.fileEvents && Array.isArray(file.events) && bks.length > 1) {
    const at = bks.map(b => Date.parse(b.key)), step = at[1] - at[0];
    events = events.concat(file.events.filter(e => e && e.on === cfg.fileEvents && typeof e.label === 'string').map(e => {
      const t = Date.parse(e.ts);
      let idx = -1;
      at.forEach((x, k) => { if (x <= t) idx = k; });
      return idx < 0 || t >= at[at.length - 1] + step ? null : { index: idx, label: e.label };
    }).filter(Boolean));
  }
  const hasBars = series.some(s => s.mark === 'bar');
  let unitLabel = cfg.unitLabel === false ? null : hasBars ? unitLabelOf(cfg.unit, gran, { share: shareAxis, flow: agg === 'sum' || fr.grain !== 'd', cum: cumBars, unitWord: cfg.unitWord }) : cfg.unitLabel || null;
  // a category axis of sampled dates says how many it holds: `USD per day, 13 sampled days`
  if (sampled) unitLabel = [unitLabel, `${sampled} sampled day${sampled === 1 ? '' : 's'}`].filter(Boolean).join(', ');
  // `unitLabel: false`: no line over the plot at all, the sampled-days note included (the buyback card: the owner, 4 Dec 2026)
  if (cfg.unitLabel === false) unitLabel = null;
  // ticks name the day, with its year when the dates run across calendar years; a tooltip names the full date,
  // and a day whose day-end reading was not taken at midnight says so
  const years = sampled && bks[0].key.slice(0, 4) !== bks[bks.length - 1].key.slice(0, 4);
  const approx = fr.grain === 'd' ? fr.col('approx') : null;
  // `pane`: series drawn as bars in a band beneath the plot on their own scale, on the same time axis (the Holders
  // chart's joined above that band's zero and left below it, as the volume under the price); the table keeps them
  let pane = null, plotted = series;
  if (cfg.pane && Array.isArray(cfg.pane.series)) {
    const ps = series.filter(s => cfg.pane.series.includes(s.id));
    if (ps.length) {
      plotted = series.filter(s => !ps.includes(s));
      const per = gran === 'd' ? 'day' : gran === 'w' ? 'week' : gran === 'm' ? 'month' : 'hour';
      pane = { label: cfg.pane.label.replace('{per}', per), unit, values: [], series: ps.map(s => ({ id: s.id, label: s.label, color: s.color, neg: !!s.neg, values: s.values })) };
      tipExtra = (tipExtra || []).concat(ps.map(s => ({ label: s.label, unit, values: s.values, plain: true, color: s.color })));
    }
  }
  return {
    type: 'time', grain: gran, unit, stacked, total, share: shareAxis, absAxis: mirror && !stacked, yMin, yMax, pane,
    // `single`: one series, so no Share view
    paired: !!cfg.paired, single: single || oneBand, tipExtra, range, cat: !!sampled, sampled, scattered, unitLabel,
    // bars over days: the interval drawn, the range's own, those offered and those a plot of another width would offer
    interval,
    x: bks.map(b => ({
      key: b.key, from: b.from, to: b.to,
      label: bucketLabel(b, gran, fr) + (approx && b.i0 === b.i1 && approx[b.i0] === true ? ', approximate' : ''),
      tick: sampled ? (years ? fmtDate(b.key) : fmtDay(b.key)) : undefined,
    })),
    // a legend is not drawn when every series already carries its name at the line's end
    series: plotted, legend: legend.length > 1 && !series.every(s => s.endLabel) ? legend : [], iso, events,
    table: () => timeTable({ gran, unit, series, total, x: bks }),
    // one date of the file as it is (inspect.js), whatever the view: each series' value, and the whole the tooltip gives
    // (the split's total, the parts added, or the plus side less the minus side)
    at: key => {
      const i = fr.dates.indexOf(key);
      if (i < 0) return null;
      const parts = defs.map((d, k) => ({ col: d.col, label: d.label, color: d.color, value: cols[k][i] == null ? null : cols[k][i] * (d.times || 1) }));
      const vs = parts.map(p => p.value).filter(v => v != null);
      const whole = totalCol ? totalCol[i] : !vs.length ? null : stackOn ? vs.reduce((a, v) => a + v, 0)
        : cfg.mirror && cfg.net && parts.length === 2 ? (parts[0].value || 0) - (parts[1].value || 0) : null;
      return { parts, total: whole ?? null };
    },
  };
}

// Retention observations use a shared elapsed-hour scale. The data ends at each wave's latest observation.
function buildRetention(cfg, file, st) {
  const retention = file.genesis_retention;
  if (!retention?.hours?.length || !retention.waves?.length) return null;
  const waves = retention.waves;
  const iso = waves.some(wave => wave.id === st.iso) ? st.iso : null;
  const elapsed = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 });
  const x = retention.hours.map(hour => ({
    key: String(hour), position: hour, tick: `${elapsed.format(hour)}h`, label: `${elapsed.format(hour)}h since distribution`,
  }));
  const series = waves.map((wave, i) => {
    const id = wave.id, color = CYCLE[i % CYCLE.length];
    const { values } = wave;
    return { id, label: wave.label, color, values, draw: values, mark: 'line',
      gappy: values.filter(v => v != null).length === 1, hidden: !!iso && id !== iso };
  });
  return {
    type: 'time', positionAxis: true, unit: 'pct', yMin: 0, yMax: 1, unitLabel: 'Hours since distribution',
    x, series, iso, legend: series.map(({ id, label, color }) => ({ id, label, color, key: 'line', fixed: series.length === 1 })),
    table: () => ({
      cols: [{ label: 'Hours since distribution' }, ...series.map(s => ({ label: s.label, num: true }))],
      rows: x.map((point, i) => [point.tick, ...series.map(s => fmt(s.values[i], 'pct'))]),
    }),
  };
}

function timeTable({ gran, unit, series, total, x }) {
  const first = gran === 'p' ? 'Period end' : gran === 'w' || gran === 'wk' ? 'Week' : gran === 'm' ? 'Month' : gran === 'i' ? 'Time, UTC' : 'Date';
  const cols = [{ label: first }].concat(series.map(s => ({ label: s.label, num: true })), total ? [{ label: total.label, num: true }] : []);
  const rows = [];
  for (let b = x.length - 1; b >= 0; b--) {
    const vals = series.map(s => s.values[b]).concat(total ? [total.values[b]] : []);
    if (vals.every(v => v == null)) continue; // days without an observation are not rows
    rows.push([gran === 'm' ? fmtMonth(x[b].key) : gran === 'i' ? fmtPoint(x[b].key).replace(' UTC', '') : fmtDate(x[b].key)].concat(vals.map(v => fmt(v, unit))));
  }
  return { cols, rows };
}

function buildTradingRetention(cfg, file) {
  const status = file.stale ? `Stale as of ${fmtPoint(file.as_of)}` : null;
  const notice = message => ({ type: 'notice', fit: true, legend: [], message, status });
  if (!file.daily) return notice('Trading data unavailable');
  const daily = file.daily;
  const latest = daily.at(-1).metric;
  const first = Date.parse(daily[0].at);
  const fullWeek = Date.parse(daily.at(-1).at) - first >= 7 * 86400000;
  const values = daily.map(({ metric }) => metric?.eligible > 0 ? metric.traded / metric.eligible : null);
  if (!values.some(value => value != null)) {
    return notice(latest ? 'No matched prior traders' : 'Trading data unavailable');
  }
  const walletCounts = (point, unit = 'wallets') => `${fmt(point.traded, 'count')} of ${fmt(point.eligible, 'count')} ${unit}`;
  const spansYears = daily[0].at.slice(0, 4) !== daily.at(-1).at.slice(0, 4);
  const x = daily.map(({ at, metric }, i) => {
    const fullDate = fmtDate(at.slice(0, 10)), initial = i === 0;
    const date = initial ? `${fullDate}, ${at.slice(11, 19).replace(/Z$/, '')} UTC` : fullDate;
    const yearTick = spansYears && (initial || i === daily.length - 1 || at.slice(5, 10) === '01-01');
    return {
      key: at, position: (Date.parse(at) - first) / 86400000,
      tick: initial && at.slice(11, 16) !== '06:00' ? 'First payout' : yearTick ? fullDate : fmtDay(at.slice(0, 10)),
      label: metric ? `${date}, ${walletCounts(metric)}` : date, date,
    };
  });
  const headline = {
    value: latest?.eligible > 0 ? latest.traded / latest.eligible : null, unit: 'pct',
    label: fullWeek ? 'Past 7 days' : 'Since payout',
  };
  return {
    type: 'time', positionAxis: true, inspectMissing: true,
    emptyTip: i => daily[i].metric ? 'No matched prior traders' : 'No observation', unit: 'pct', yMin: 0, yMax: 1,
    x, legend: [],
    series: [{ id: 'traded', label: 'Traded', color: 'blue', mark: 'line', values, draw: values, breaks: true,
      gappy: values.filter(value => value != null).length === 1, path: values.includes(null) ? values : null }],
    headline: headline.value == null ? null : headline, status,
    table: () => ({
      cols: [{ label: 'Reading date (UTC)' }, { label: 'Traded', num: true }, { label: 'Eligible', num: true }, { label: 'Share', num: true }],
      rows: daily.map(({ metric }, i) => [x[i].date, fmt(metric?.traded, 'count'),
        fmt(metric?.eligible, 'count'), fmt(values[i], 'pct')]),
    }),
  };
}

const retentionThrough = file => file?.through || file?.as_of?.slice(0, 10);

function buildWeeklyRetention(cfg, file, st, app) {
  if (!file.rows?.length) return null;
  const dates = file.rows.map(row => row.through);
  const observedThrough = retentionThrough(file) || dates.at(-1);
  const { idx } = periodsIn(dates, app.G.range, observedThrough);
  const rows = idx.map(i => file.rows[i]);
  if (!rows.length) return { type: 'notice', fit: true, legend: [], message: 'No complete weeks in this range' };

  const unit = 'pct';
  const label = 'Retention';
  const counts = [['returned', 'Returning traders'], ['prior', 'Prior-week traders']];
  const values = rows.map(row => row.share);
  const x = rows.map(({ week, through }, i) => ({
    key: through, from: week, to: through, label: fmtSpan(week, through),
    tick: i === 0 || i === rows.length - 1 ? fmtDate(through) : fmtDay(through),
  }));
  const latest = rows.at(-1);
  return {
    type: 'time', grain: 'wk', cat: rows.length > 1, unit, range: app.G.range, x, legend: [], observedThrough,
    series: [{ id: 'share', label, color: 'blue', mark: 'line', values, draw: values, gappy: rows.length < 14 }],
    tipExtra: counts.map(([key, label]) => ({ label, unit: 'count', values: rows.map(row => row[key]), plain: true })),
    headline: { value: latest.share, unit, delta:cfg.id==='ac.weekly_retention' ? change(latest.share,file.rows.at(-2)?.share,'pp') : null, label: `Week ended ${fmtDate(latest.through)}` },
    table: () => ({
      cols: [{ label: 'Week ended (UTC)' }, { label, num: true }, ...counts.map(([, label]) => ({ label, num: true }))],
      rows: rows.slice().reverse().map(row => [fmtDate(row.through), fmt(row.share, unit), ...counts.map(([key]) => fmt(row[key], 'count'))]),
    }),
  };
}

// ---------- the token's price since launch: the close as a line, the volume of each interval as bars beneath ----------
// The candles are the reader's (var_live.json `candles`: five-minute for the first seven days of trading, hourly
// throughout). The card takes the finest block that runs to the as-of time and holds no more than PRICE_MAX candles in
// the range. Dated events (`events`) are marked on the candle that holds them; one outside the range is not drawn.
const PRICE_MAX = 400;
function buildPrice(cfg, file, st, app) {
  const C = file.candles || {}, end = Date.parse(file.live_at || file.as_of), range = app.G.range;
  const days = rangeDays(range, String(file.live_at || file.as_of).slice(0, 10));
  const from = Number.isFinite(days) ? end - days * 864e5 : -Infinity;
  let b = null, candleBlock, idx = [];
  for (const name of ['m1', 'm5', 'h1']) {
    const blk = C[name];
    if (!blk || !Array.isArray(blk.ts) || !blk.ts.length) continue;
    if (Date.parse(blk.ts[blk.ts.length - 1]) + 2 * blk.step * 6e4 < end) continue;   // stops before the as-of time
    b = blk;
    candleBlock = name;
    idx = blk.ts.map((_, i) => i).filter(i => Date.parse(blk.ts[i]) >= from);
    if (idx.length <= PRICE_MAX) break;
  }
  if (!b || !idx.length) return null;
  // a launch's first minute (one candle, launch.js): the line runs from its open at its start to its close at its end,
  // so the chart is on the page from the first trade and nothing below it moves when the second minute arrives
  if (idx.length === 1) {
    const i = idx[0], t = Date.parse(b.ts[i]), next = new Date(t + b.step * 6e4).toISOString().slice(0, 16) + 'Z';
    b = { step: b.step, ts: [b.ts[i], next], o: [b.o[i], b.c[i]], h: [b.h[i], b.c[i]], l: [b.l[i], b.c[i]], c: [b.o[i], b.c[i]], v: [b.v[i], null] };
    idx = [0, 1];
  }
  const at = k => idx.map(i => b[k][i]), close = at('c'), vol = at('v'), step = b.step;
  const per = step === 1 ? 'minute' : step === 5 ? '5 minutes' : step === 60 ? 'hour' : `${step} minutes`;
  const x = idx.map(i => ({ key: b.ts[i], from: b.ts[i], to: b.ts[i], label: fmtPoint(b.ts[i]) }));
  const events = (file.events || []).filter(e => e && (!e.on || e.on === 'price')).map(e => {
    const t = Date.parse(e.ts), k = idx.findIndex(i => t >= Date.parse(b.ts[i]) && t < Date.parse(b.ts[i]) + step * 6e4);
    return k < 0 ? null : { index: k, label: String(e.label) };
  }).filter(Boolean);
  const candles = st.candles ? { o: at('o'), h: at('h'), l: at('l'), c: close } : null;
  return {
    type: 'time', grain: 'i', candleBlock, unit: 'price', range, x, events, legend: [], stacked: false, total: null,
    series: [{ id: 'close', label: candles ? 'Close' : 'Price', color: 'blue', mark: 'line', lg: 'close', lgLabel: 'Price', values: close, draw: close, hidden: !!candles }],
    candles, pane: { values: vol, label: `Volume, USD per ${per}`, unit: 'usd' },
    tipExtra: (candles ? [['Open', 'o'], ['High', 'h'], ['Low', 'l']].map(([label, k]) => ({ label, unit: 'price', values: candles[k] })) : [])
      .concat([{ label: 'Volume', unit: 'usd', values: vol }]),
    table: () => ({
      cols: [{ label: 'Time, UTC' }].concat(['Open', 'High', 'Low', 'Close', 'Volume, USD'].map(label => ({ label, num: true }))),
      rows: [...idx].reverse().map(i => [fmtPoint(b.ts[i]).replace(' UTC', '')].concat(['o', 'h', 'l', 'c'].map(k => fmt(b[k][i], 'price')), [fmt(b.v[i], 'usd')])),
    }),
  };
}

// Net buy volume per bar (spec 42 item 4): the bars the price card's volume pane has at the same moment and range (its
// block, its keys, its axis), each bar's market buys less market sells, above zero in the up colour and below in the
// down. No headline at 24H (the tile's), none in the token's first day; past them the range's total, signed, labelled
// `Since launch` at All.
export function buildNet(cfg, file, st, app) {
  const p = buildPrice({ ...cfg, form: 'price' }, file, { ...st, candles: false }, app);
  if (!p) return null;
  const blk = file.candles[p.candleBlock], keys = p.x.map(x => x.key);
  if (!Array.isArray(blk.n)) return null;
  const at = new Map(blk.ts.map((t, i) => [t, blk.n[i]]));
  const vals = keys.map(key => Number.isFinite(at.get(key)) ? at.get(key) : null);
  if (!vals.some(Number.isFinite)) return null;
  const first = file.market && Date.parse(file.market.first_trade), end = Date.parse(file.live_at || file.as_of);
  const young = !Number.isFinite(first) || end - first < 864e5, range = app.G.range;
  const total = vals.every(Number.isFinite) ? vals.reduce((a, v) => a + v, 0) : null;
  const headline = range === '24h' || young || total === null ? null : { value: total, unit: 'usd', signed: true, label: range === 'all' ? 'Since launch' : RANGE_LABEL[range], delta: null };
  return { ...p, series: [{ id: 'net', label: 'Net buy volume', color: 'blue', mark: 'bar', lg: 'net', lgLabel: 'Net buy volume', values: vals, draw: vals, raw: vals, bySign: true }],
    candles: null, pane: null, tipExtra: [], events: [], unit: 'usd', headline,
    table: () => ({ cols: [{ label: 'Time, UTC' }, { label: 'Net buy volume, USD', num: true }], rows: [...keys].reverse().map((k, i) => [fmtPoint(k).replace(' UTC', ''), fmt(vals[keys.length - 1 - i], 'usd', { sign: true })]) }) };
}

// ---------- category forms ----------
// Ordered buckets as horizontal bars with the value at the tip (pool tiers, FDV strikes, launch dates).
function buildHbar(cfg, file) {
  const list = (pick(file, cfg.list) || []).slice(0, cfg.limit || 12);
  if (!list.length) return null;
  // Older snapshots already placed exactly $1M in the last tier.
  const cats = list.map(r => cfg.id === 'dp.tiers' && r.label === 'Over $1M'
    ? '$1M or more' : `${cfg.prefix || ''}${r.label}`);
  const values = list.map(r => r[cfg.field]);
  const other = cfg.other ? { label: cfg.other.name, unit: cfg.other.unit, values: list.map(r => r[cfg.other.field]) } : null;
  const model = {
    type: 'hbar', cats, values, unit: cfg.unit, name: cfg.name,
    colors: cfg.oneHue ? list.map(() => colorOf('blue')) : ramp(list.length), // date buckets are one series, one hue
    max: cfg.unit === 'pct' ? 1 : undefined, extra: other ? [other] : [], ref: cfg.ref,
    // `asOf`: a cross-section names the time it was taken
    unitLabel: cfg.asOf && typeof pick(file, cfg.asOf) === 'string' ? fmtPoint(pick(file, cfg.asOf)) : undefined,
    plotH: list.length * (cfg.rowH || (list.length > 7 ? 30 : 40)) + 12 + (cfg.ref != null || cfg.asOf || cfg.tail ? 14 : 0), fit: list.length < 5 || cfg.ref != null || !!cfg.asOf, legend: [],
    // `tail`: one more figure at the end of each row, under its heading (spec 42: each band's share still held)
    tail: cfg.tail ? { title: cfg.tail.title, labels: list.map(r => (Number.isFinite(r[cfg.tail.field]) ? fmt(r[cfg.tail.field], cfg.tail.unit) : '')) } : null,
  };
  model.table = () => ({
    cols: [{ label: cfg.category || 'Bucket' }, { label: cfg.name, num: true }].concat(other ? [{ label: other.label, num: true }] : []),
    rows: cats.map((c, i) => [c, fmt(values[i], cfg.unit)].concat(other ? [fmt(other.values[i], other.unit)] : [])),
  });
  return model;
}

// Cost and funding per market: one dot per venue, joined by a hairline. The pipeline pools the readings per range
// (execution_compare.json); the browser picks the block for the global range, the metric and the size. Rows are the
// markets Omni shares with either venue, ranked by Omni volume: the first `showFirst`, expandable to 50. A venue
// with no figure in a row (it cannot fill the size, or Omni does not quote it) simply has no dot there.
const venuesOf = file => (Array.isArray(file.venues) && file.venues.length ? file.venues.filter(v => ['hl','lighter','binance'].includes(v.key)) : [{ key: 'hl', label: 'Hyperliquid' }]);
const safeCount=n=>Number.isSafeInteger(n)&&n>=0;
const binanceMarket=m=>{
  const identity=binanceIdentity(m?.key,m?.group);
  return identity&&m.binance===identity.symbol?identity:null;
};
const binanceQualified=(cell,m)=>{
  const identity=binanceMarket(m);
  if(!identity||!cell||!Number.isFinite(cell.binance)||cell.binance<0||!Number.isFinite(cell.binance_all)||
     cell.binance_all>20000||cell.binance_fee!==identity.fee*2||Math.abs(cell.binance_all-cell.binance-cell.binance_fee)>0.011||
     !safeCount(cell.binance_n)||cell.binance_n<8||!safeCount(cell.binance_split_n)||!safeCount(cell.binance_n+cell.binance_split_n))return false;
  if(cell.omni!=null&&(!Number.isFinite(cell.omni)||cell.omni<0||!safeCount(cell.omni_n)||cell.omni_n<8||
      !safeCount(cell.binance_common_n)||cell.binance_common_n>Math.min(cell.binance_n,cell.omni_n)))return false;
  if(cell.binance_common_n!=null&&['hl','lighter'].some(k=>cell[k]!=null&&(!safeCount(cell[`${k}_n`])||cell.binance_common_n>cell[`${k}_n`])))return false;
  return cell.binance_common_n===null||safeCount(cell.binance_common_n)&&cell.binance_common_n<=cell.binance_n;
};
const binanceCount=(c,m)=>binanceMarket(m)&&safeCount(c.binance_n)&&(c.binance_n<8||binanceQualified(c,m))?c.binance_n:null;
const binanceVerdict=(c,fees)=>{
  const verdict=c[fees?'cheapest_fee_binance':'cheapest_binance'];
  if(typeof verdict!=='boolean')return null;
  const base=c[fees?'cheapest_fee':'cheapest'];
  const cost=fees?c.binance_all:c.binance;
  // Builder verdicts use unrounded values. A printed tie can still be a valid win; a material reversal cannot.
  if(verdict&&(base===false||c.omni>cost+0.011))return null;
  if(!verdict&&base===true&&c.omni<cost-0.011)return null;
  return verdict;
};
const SIZE_LABEL = { '1k': '$1K', '100k': '$100K', '1m': '$1M' };
const COST_SIZES = Object.keys(SIZE_LABEL);
// The builder publishes a value only once it clears the sample floor. Require both sides in the same cell.
const comparable = (c, hasBinance, m) => c?.omni != null && (c.hl != null || c.lighter != null || (hasBinance && binanceQualified(c,m)));
/** A Period control's options (the waterfall): the latest two weeks, the selected range where it holds more than the
 *  latest period (with one it is the latest two weeks again, with none it draws nothing), then each report date but the
 *  latest, which is the latest two weeks again, latest first. */
export function periodChoices(options, file, range, ref) {
  const ends = ((file && file.periods) || []).map(p => p.end), last = ends[ends.length - 1];
  const many = periodsIn(ends, range, ref).idx.length > 1;
  return options.filter(o => o.v !== 'range' || many).concat(ends.filter(d => d !== last).reverse().map(d => ({ v: d, label: fmtDate(d) })));
}

// Apply the display limit after checking coverage at this size. A newly tracked market cannot
// displace a working comparison while it collects its first samples.
const groupRows = (file, group) => (file.markets || []).filter(m => !group || group === 'all' || (group === 'tradfi' ? ['swap', 'tradfi_perp'].includes(m.group) : m.group === group));
const DISPLAY_LIMIT = 50;
const eligibleRows = (file, group, block, key) => {
  const hasBinance = key !== 'funding' && venuesOf(file).some(v => v.key === 'binance');
  return groupRows(file, group).filter(m => comparable(block[m.key]?.[key], hasBinance,m));
};
const comparedRows = (...args) => eligibleRows(...args).slice(0, DISPLAY_LIMIT);

/** Whether a choice of the venue comparison (ex.venue) draws something different on the rows in view: the page's range,
 *  the group shown and the size chosen (`cfg`, the earlier controls' choices). A group is offered where one of its markets
 *  has Omni and a peer in the same cell; All where the markets it shows hold figures from two groups or more; Funding
 *  and a size where a market of the group has another venue's figure for it (Omni's own figure alone compares nothing);
 *  Fees Excluded where the two choices draw something different: a venue's cost with fees (`<venue>_all`) apart from its
 *  book cost, or a verdict that turns with the fees (`cheapest`, `cheapest_fee`); on a file written before spec 50,
 *  where a venue's book cost carries a known fee above zero (no fee known, or Lighter's zero, draws the same either way).
 *  Undefined for any other `needs`. */
export function venueOffer(file, range, path, cfg = {}) {
  const block = ((file && file.range) || {})[RANGE_KEY[range]] || {};
  // All must actually include multiple groups at the chosen metric and size, even in a sparse range.
  const available = (key, group = cfg.group) => {
    const rows = comparedRows(file, group, block, key);
    return group === 'all' ? new Set(rows.map(m => m.group === 'crypto' ? 'crypto' : 'tradfi')).size > 1 : rows.length > 0;
  };
  if (path === 'groups' || path.startsWith('group:')) {
    const group = path === 'groups' ? 'all' : path.slice(6);
    return [...COST_SIZES, 'funding'].some(key => available(key, group));
  }
  if (path === 'cost') return COST_SIZES.some(s => available(s));
  if (path === 'funding') return available('funding');
  if (path.startsWith('size:')) return available(path.slice(5));
  if (path === 'fee') {
    return comparedRows(file, cfg.group, block, cfg.size).some(m => {
      const c = block[m.key][cfg.size];
      const keys = venuesOf(file).filter(v => v.key !== 'binance' || binanceQualified(c,m)).map(v => v.key);
      if ('cheapest' in c) return c.cheapest !== c.cheapest_fee || (keys.includes('binance') && c.cheapest_binance !== c.cheapest_fee_binance) ||
        keys.some(k => c[k] != null && c[`${k}_all`] != null && c[`${k}_all`] !== c[k]);
      return keys.some(k => c[k] != null && c[`${k}_fee`] > 0);
    });
  }
  return undefined;
}

/** Whether a series a choice draws has a value inside the range shown, for a card of one daily file (or its half-hourly
 *  block at 7D) whose `path` is one of the file's dated columns, or a block of them (a market's cost at one size); undefined
 *  for anything else, which is judged on the file. */
export function inWindow(file, entry, range, path) {
  if (!file || entry.shape || (entry.form && entry.form !== 'time')) return undefined;
  const stamps = Array.isArray(file.dates) ? file.dates : Array.isArray(file.ts) ? file.ts : null;
  const raw = pick(file, path), dated = a => Array.isArray(a) && a.length === stamps.length;
  if (!stamps || !stamps.length || !raw || typeof raw !== 'object') return undefined;
  const cols = Array.isArray(raw) ? (dated(raw) ? [path] : []) : Object.keys(raw).filter(k => dated(raw[k])).map(k => `${path}.${k}`);
  if (!cols.length) return undefined;
  const fr = frame(file), win = fr && windowOf(fr, range);
  if (!win) return false;
  return cols.some(p => { const col = fr.col(p); if (col) for (let i = win.i0; i <= win.i1; i++) if (col[i] != null) return true; return false; });
}

function buildDots(cfg, file, st, app) {
  const block = (file.range || {})[RANGE_KEY[app.G.range]] || {};
  const funding = cfg.metric === 'funding', fees = !funding && cfg.fees === '1';
  const key = funding ? 'funding' : cfg.size;
  const eligible = eligibleRows(file, cfg.group, block, key);
  const venues = venuesOf(file).filter(v => v.key !== 'binance' || (!funding && eligible.slice(0, DISPLAY_LIMIT).some(m => binanceQualified(block[m.key][key],m))));
  const capped = eligible.length > DISPLAY_LIMIT;
  const all = eligible.slice(0, DISPLAY_LIMIT).map(m => {
    const c = block[m.key][key];
    const other = venues.map(v => {
      const book = v.key === 'binance' && !binanceQualified(c,m) ? null : c[v.key] ?? null, fee = funding ? null : c[`${v.key}_fee`] ?? null;
      // with fees: the median of the samples' own all-in costs (`<venue>_all`, compare.py); a file written before 5 Dec
      // 2026 carries the fee alone, added to the book cost
      const allIn = funding || book == null ? null : `${v.key}_all` in c ? c[`${v.key}_all`] ?? null : fee == null ? null : book + fee;
      // how much the venue's book aggregation can overstate its cost (Hyperliquid's coarser book where the finest cannot
      // fill the size; 0 on the finest, and for a venue whose books are exact)
      const round = funding || book == null ? 0 : c[`${v.key}_round`] || 0;
      const notes = (round > 0 ? ['coarser book'] : []).concat(fees && book != null && allIn == null ? ['fee not included'] : []);
      const count = v.key==='binance'?binanceCount(c,m):c[`${v.key}_n`];
      const reason = !m[v.key] && !count ? 'no matched market'
        : funding ? 'fewer than 8 samples' : count == null ? 'no quote' : `${count} of 8 samples`;
      return {
        missing: book == null ? `${v.label}, ${reason}` : null,
        value: book == null ? null : fees && allIn != null ? allIn : book, round,
        label: notes.length ? `${v.label}, ${notes.join(', ')}` : String(v.label),
      };
    });
    const omni = c.omni ?? null;
    const counts = [c.omni_n, ...venues.map(v => v.key==='binance'?binanceCount(c,m):c[`${v.key}_n`]), c.common_n];
    if (venues.some(v=>v.key==='binance')) counts.push(binanceQualified(c,m)?c.binance_common_n:null,binanceCount(c,m)!=null&&safeCount(c.binance_split_n)?c.binance_split_n:null);
    // the builder's verdict for the fee setting shown (compare.py: sample by sample, before rounding); undefined on a file
    // written before spec 50
    const withBinance = venues.some(v => v.key === 'binance') && binanceQualified(c,m);
    const verdict = !funding ? (withBinance ? binanceVerdict(c,fees)
      : 'cheapest' in c ? c[fees ? 'cheapest_fee' : 'cheapest'] ?? null : undefined) : undefined;
    return { label: String(m.key), group:m.group, withBinance, title: m.name ? `${m.key}, ${m.name}` : String(m.key), omni, other, verdict, counts };
  });
  if (!all.length) return null;
  // cost only: markets cheapest on Omni, of the markets where both sides have a figure, as the builder decided them
  // (`cheapest`, `cheapest_fee`: Omni's unrounded median below every venue's lower bound, each sample's own cost less its
  // own rounding); never from the printed figures. A file written before spec 50 has no verdict: the old rule, Omni's
  // cost below every venue's less that venue's median rounding, stands in for the minute until its successor arrives
  const good = all.filter(r => (r.verdict !== undefined ? r.verdict != null : r.omni != null && r.other.some(o => o.value != null)));
  const cheapest = good.filter(r => (r.verdict !== undefined ? r.verdict === true : r.other.every(o => o.value == null || r.omni < o.value - o.round))).length;
  const rows = cfg.showFirst && !st.all ? all.slice(0, cfg.showFirst) : all;
  const unit = funding ? 'rate' : 'bps';
  const unitLabel = funding ? 'Funding, annualised' : `Round-trip cost at ${SIZE_LABEL[cfg.size] || cfg.size}, bps`;
  // A few outliers must not squash the rest: cost on a log axis; funding on a linear axis over where most values sit, an outward
  // triangle for each rate beyond the scale (chart.js). Where most values sit: the 10th to 90th
  // percentile, but never wider than the quartiles' fences (1.5 interquartile ranges out), padded by a quarter of that
  // span and never narrower than -20% to +20%. The fences matter when a few markets hold more than a tenth of the values:
  // on 2 Dec 2026 TRUMP and WLFI held 5 of the 43 values shown and the 10th percentile alone sat at -130%.
  let axis = { kind: 'log' };
  if (funding) {
    const vals = rows.flatMap(r => [r.omni, ...r.other.map(o => o.value)]).filter(v => v != null).sort((a, b) => a - b);
    const q = p => { if (!vals.length) return 0; const k = (vals.length - 1) * p, a = Math.floor(k), b = Math.ceil(k); return vals[a] + (vals[b] - vals[a]) * (k - a); };
    const iqr = q(0.75) - q(0.25);
    const a = Math.max(q(0.1), q(0.25) - 1.5 * iqr), b = Math.min(q(0.9), q(0.75) + 1.5 * iqr), pad = (b - a) / 4;
    axis = { kind: 'clip', lo: Math.min(a - pad, -0.2), hi: Math.max(b + pad, 0.2) };
  }
  // Fee schedules can vary by instrument and over time. Describe only the selected comparison.
  const feeNotes = [];
  if (fees) {
    for (const v of venues) {
      const priced = all.filter(r=>v.key==='binance'?r.withBinance:block[r.label][key][v.key]!=null).map(r=>block[r.label][key]);
      if (!priced.length) continue;
      if (v.key === 'hl') {
        const rates = [...new Set(priced.map(c => c.hl_fee).filter(Number.isFinite).map(f => f / 2))].sort((a, b) => a - b);
        if (rates.length) feeNotes.push(`Hyperliquid’s latest verified taker fees in this selection are ${rates.join(', ')} bps per side. Each sample uses its own base fee before discounts.`);
      } else if (v.key==='binance') {
        const rates=binanceFeeLabels(all.filter(r=>r.withBinance).map(r=>({group:r.group,fee:Number.isFinite(block[r.label][key].binance_fee)?block[r.label][key].binance_fee/2:null})));
        if(rates.length)feeNotes.push('Binance assumes regular-tier taker fees per side, '+rates.join(', ')+', excluding discounts.');
      } else if (v.fee_note) feeNotes.push(v.fee_note);
      if (priced.some(c => c[`${v.key}_fee`] == null)) feeNotes.push(`${v.label} shows book cost alone where a fee is unverified.`);
    }
  }
  const hasBinance=venues.some(v=>v.key==='binance');
  const countLabels = ['Omni', ...venues.map(v => v.label)].map(label => label + (funding ? ' readings' : ' samples')).concat('Shared slots');
  if(hasBinance)countLabels.push('Slots including Binance','Binance split orders omitted');
  const extra = countLabels.map((label, i) => ({ label, unit: 'count', values: rows.map(r => r.counts[i] ?? null) }))
    .filter(x => x.values.some(v => v != null));
  const model = {
    type: 'dots', unit, unitLabel, axis, cats: rows.map(r => r.label), tipTitles: rows.map(r => r.title),
    unavailable: rows.map(r => r.other.map(o => o.missing).filter(Boolean)),
    rowOk: rows.map(() => true), missing: funding ? 'No funding reading' : 'No matched quotes',
    series: [{ label: 'Omni', color: 'blue', values: rows.map(r => r.omni) }].concat(venues.map((v, k) => ({
      label: String(v.label), labels: rows.map(r => r.other[k].label), color: VENUE_COLOR[v.key] || 'coral',
      values: rows.map(r => r.other[k].value),
    }))),
    extra,
    plotH: rows.length * 34 + 44,
    headline: !funding && good.length ? { value: cheapest, text: `${cheapest} of ${good.length}`, unit: 'count', label: capped ? 'cheapest on Omni in the top 50 by volume' : cfg.headline.label } : null,
    pager: cfg.showFirst && all.length > cfg.showFirst ? { all: !!st.all, n: all.length,
      expand: capped ? `Show top ${all.length} of ${eligible.length} by volume` : `Show all ${all.length}` } : null,
    // The coverage diagnostic never changes the ranking.
    notes: [
      capped ? `The comparison covers the top ${all.length} of ${eligible.length} eligible markets by Omni’s 24-hour volume.` : null,
      extra.some(x => x.label === 'Shared slots') ? (hasBinance?'Shared slots count half-hours with data for the base venues. Each venue uses its own full sample.':'Shared slots count half-hours with data for all venues showing a figure. Each venue uses its own full sample.') : 'Sample periods can differ by venue.',
      hasBinance?'Binance costs use live USDⓈ-M order books (USDT or USDC), without currency conversion. Order sizes round up to the next lot, within 1% of target. Split orders are excluded. Slots including Binance count matched observations across eligible venues.':null,
      ...feeNotes,
    ].filter(Boolean),
  };
  // a row's market name opens that market's page (`opens`), by pointer on the label or Enter on the focused row
  if (cfg.opens) model.onRow = i => { if (rows[i]) app.open(cfg.opens, rows[i].label); };
  // a venue with no value in this range, metric and size has no dots, so it has no legend entry either
  model.series = model.series.filter((s, i) => i === 0 || s.values.some(v => v != null));
  model.legend = model.series.map((s, i) => ({ id: 's' + i, label: s.label, color: s.color, key: 'dot', fixed: true }));
  if(model.series.some(s=>s.label==='Binance')){
    model.binanceData=true;
    model.binanceFees=fees?binanceFeeLabels(rows.filter(r=>r.withBinance).map(r=>({group:r.group,fee:Number.isFinite(block[r.label][key].binance_fee)?block[r.label][key].binance_fee/2:null}))):[];
  }
  const cellOf = v => (funding ? fmt(v, 'rate') : bare(v));
  const u = funding ? '' : ', bps';
  model.table = () => ({
    cols: [{ label: 'Market' }, { label: `Omni${u}`, num: true }].concat(venues.map(v => ({ label: `${v.label}${u}`, num: true })), extra.map(x => ({ label: x.label, num: true }))),
    rows: rows.map((r, i) => [r.label, cellOf(r.omni)].concat(r.other.map(o => cellOf(o.value)), extra.map(x => fmt(x.values[i], x.unit)))),
  });
  return model;
}

function buildSegmented(cfg, file) {
  // the allocation, or a list the entry names (`list`: rows of label, share and key; `colorsBy` colours by key), with
  // each part's share in the legend and the time the split was taken (`asOf`)
  const rows = cfg.list ? pick(file, cfg.list) || [] : file.allocation || [];
  const list = cfg.labelsBy ? rows.filter(row => Object.hasOwn(cfg.labelsBy, row.key)) : rows;
  if (cfg.labelsBy && (new Set(list.map(row => row.key)).size !== Object.keys(cfg.labelsBy).length ||
      list.some(row => !Number.isFinite(row.share)))) return null;
  if (!list.length || !list.some(r => r.pct > 0 || r.share > 0)) return null;
  const segs = list.map((r, i) => ({ label: cfg.labelsBy ? cfg.labelsBy[r.key] : String(r.label), pct: r.pct ?? r.share, color: (cfg.colorsBy && cfg.colorsBy[r.key]) || (cfg.colors || [])[i] || 'grey' }));
  const at = cfg.asOf ? pick(file, cfg.asOf) : null;
  return {
    // where the legend prints each share, the bar carries none of its own (a narrow part cannot hold its figure)
    type: 'segmented', segs, fit: true, asOf: typeof at === 'string' ? fmtPoint(at) : null, shares: !!cfg.list,
    // a part with nothing in it has no place in the legend either (no vesting yet in a launch's first hours)
    legend: segs.filter(s => !cfg.list || s.pct > 0).map((s, i) => ({ id: 's' + i, label: s.label, value: cfg.list ? fmt(s.pct, 'pct') : null, color: s.color, key: 'rect', fixed: true })),
    table: () => ({
      cols: [{ label: cfg.labelsBy ? 'Destination' : 'Allocation' }, { label: cfg.labelsBy ? 'Share of distribution' : 'Share of supply', num: true }],
      rows: segs.map(s => [s.label, fmt(s.pct, 'pct')]),
    }),
  };
}

// A stat tile: one figure, with the title above and a label beneath. A card that is a bare figure is always a tile.
function buildStat(cfg, file) {
  if (!cfg.figure) return { type: 'stat', legend: [], fit: true }; // the figure comes from the entry's headline rule
  const f = cfg.figure, v = pick(file, f.path);
  // `hideZero`: a tile with nothing yet to count is not drawn (no tile at zero that could be absent, spec 42)
  if (v == null || (f.hideZero && v === 0)) return null;
  // `distinctFrom`: a tile that would print the same figure as another tile is not drawn for that moment (since launch
  // against 24 hours in the first day)
  if (cfg.distinctFrom) { const o = pick(file, cfg.distinctFrom); if (Number.isFinite(o) && fmt(o, f.unit, { whole: f.whole }) === fmt(v, f.unit, { whole: f.whole })) return null; }
  const n = f.of ? pick(file, f.of) : null;
  if (f.of && n == null) return null;
  const when = f.date ? pick(file, f.date) : null;
  const count = f.n ? pick(file, f.n) : null; // a number the label names (`To week {n}`), in its own unit (`nUnit`)
  // `orLabel`: the label while the number it names is not known (the buyback's cost where the purchases are not on chain)
  const label = f.n && count == null && f.orLabel ? f.orLabel
    : (f.label || '').replace('{date}', when ? fmtDate(String(when).slice(0, 10)) : '').replace('{n}', count == null ? '' : f.nUnit ? fmt(count, f.nUnit) : String(count));
  // `change`: the file's own change of the figure, a share (a price against 24 hours earlier)
  const price = f.price ? pick(file, f.price) : null;
  const valueLabel = Number.isFinite(price) && price > 0 ? `${fmt(v * price, 'usd')} at ${fmt(price, 'price')}` : label;
  let ch = f.change ? pick(file, f.change) : null, lab = valueLabel, du = 'pct';
  // the fallback's label only with its figure: a launch's first five minutes have no launch price yet, so no change at all
  if (!Number.isFinite(ch) && f.or) { const alt = pick(file, f.or.change); if (Number.isFinite(alt)) { ch = alt; lab = f.or.label; } else lab = ''; }
  // an absolute change in the figure's own unit (`deltaPath`: holders against 24 hours earlier, since launch on the first
  // day), or a change in points (`changePp`: a share against seven days earlier)
  if (f.deltaPath) { const d = pick(file, f.deltaPath), alt = f.orDelta ? pick(file, f.orDelta.path) : null; if (Number.isFinite(d)) { ch = d; du = f.unit; } else if (Number.isFinite(alt)) { ch = alt; du = f.unit; lab = f.orDelta.label; } }
  if (f.changePp) { const d = pick(file, f.changePp); if (Number.isFinite(d)) { ch = d; du = 'pp'; } }
  return {
    type: 'stat', legend: [], fit: true,
    headline: { value: v, text: f.of ? `${fmt(v, 'count')} of ${fmt(n, 'count')}` : null, unit: f.unit, whole: !!f.whole, signed: !!f.signed, label: lab, delta: Number.isFinite(ch) ? { v: ch, unit: du } : null },
  };
}

// Small multiples: one time panel per entry in cfg.panels, each on its own y-scale, sharing the card's range.
function buildMultiples(cfg, file, st, app) {
  const sub = { ...st, share: false, cum: false, events: false, iso: null };
  const base = { ...cfg, form: 'time', panels: null };
  const panels = cfg.panels.map(p => ({
    title: p.title, color: p.series[0].color,
    model: buildTime({ ...base, ...p, series: p.series.map(s => ({ ...s, endLabel: false })) }, file, sub, app),
  })).filter(p => p.model);
  if (!panels.length) return null;
  panels.forEach(p => { p.model.unitLabel = null; }); // the panel title already says what is plotted
  const all = buildTime({ ...base, series: cfg.panels.flatMap(p => p.series) }, file, sub, app);
  return { type: 'multiples', panels, legend: [], table: all ? all.table : null };
}

// Funding heatmap (`heat: 'funding'`, funding_map.json): one row per market, one column per UTC day of the range, or per
// week (the mean of its days) on ranges over 90 days; the colour is the rate on a diverging scale centred on zero and
// capped at plus and minus FUND_CAP, so one extreme market does not wash out the rest.
const FUND_CAP = 0.3;
function buildFundingHeat(cfg, file, st, app) {
  const swap = cfg.group === 'swap';
  const side = cfg.side === 'short' ? 'short' : 'long';
  const source = swap ? file.swaps : file;
  if (!source) return null;
  const list = swap ? source.tickers || [] : (file.groups || {})[cfg.group || 'all'] || file.tickers || [];
  const fr = frame(source);
  const tickers = list.filter(t => fr && (swap ? fr.col(`long.${t}`) || fr.col(`short.${t}`) : fr.col(`rate.${t}`)));
  if (!fr || !fr.dates.length || !tickers.length) return null;
  const win = windowOf(fr, app.G.range);
  const weekly = rangeDays(app.G.range, fr.dates[fr.dates.length - 1]) > 90;
  const bks = buckets(fr, win, weekly ? 'w' : 'd');
  const mean = (arr, b) => {
    if(!arr)return null;
    let sum=0,count=0;
    for(let i=b.i0;i<=b.i1;i++)if(Number.isFinite(arr[i])){sum+=arr[i];count++;}
    return count?sum/count:null;
  };
  // Historical UTC closes, current hourly rates, and the trailing seven-day means have separate clocks.
  const snapshot = file['@markets_latest'];
  const current = snapshot?.as_of && snapshot.as_of === app.meta?.data_as_of && Array.isArray(snapshot.rows);
  const avgCurrent = !!file.avg7d_as_of && file.avg7d_as_of === app.meta?.data_as_of;
  const rates = new Map();
  const numberOrNull = v => Number.isFinite(v)?v:null;
  if(current){
    for(const row of snapshot.rows){
      if(swap && row?.type==='swap')rates.set(row.ticker,{long:numberOrNull(row.fin_long_ann),short:numberOrNull(row.fin_short_ann)});
      else if(!swap && row?.type!=='swap' && Number.isFinite(row?.funding_ann))rates.set(row.ticker,row.funding_ann);
    }
  }
  const rows = tickers.map(t=>{
    if(swap){
      const long=fr.col(`long.${t}`),short=fr.col(`short.${t}`);
      const sides={long:bks.map(b=>mean(long,b)),short:bks.map(b=>mean(short,b))};
      const latest=rates.get(t)||{long:null,short:null};
      return {label:t,cells:sides[side],sides,latestLong:latest.long,latestShort:latest.short};
    }
    const arr=fr.col(`rate.${t}`);
    const count=avgCurrent&&Number.isInteger(file.avg7d_count?.[t])&&file.avg7d_count[t]>=0&&file.avg7d_count[t]<=336?file.avg7d_count[t]:null;
    const avg7d=count>=269?numberOrNull(file.avg7d?.[t]):null;
    return {label:t,cells:bks.map(b=>mean(arr,b)),avg7d,avg7dCount:count,latest:rates.get(t)??null};
  });
  // A daily tooltip names the UTC day, and a weekly tooltip names the span of daily closes.
  const cols=bks.map(b=>({key:b.key,label:weekly?(b.from===b.to?fmtDate(b.from):fmtSpan(b.from,b.to)):fmtDate(b.key),tick:fmtDay(b.key)}));
  const summary=swap?[{key:'latestLong',label:'Long',title:'Latest long financing'}, {key:'latestShort',label:'Short',title:'Latest short financing'}]:
    [{key:'avg7d',label:'7D avg',title:'Trailing seven-day funding average'}];
  const value=v=>v==null?'—':rate2(v);
  return {
    type:'heatmap',heat:'funding',rows,cols,weekly,swap,side:swap?side:null,summary,cap:FUND_CAP,
    observedThrough:current?snapshot.as_of:null,avgThrough:avgCurrent?file.avg7d_as_of:null,legend:[],fit:true,
    table:()=>({
      cols:[{label:'Market'}].concat(cols.map(c=>({label:c.label,num:true})),summary.map(c=>({label:c.title,num:true}))),
      rows:rows.map(r=>[r.label].concat(r.cells.map(value),summary.map(c=>value(r[c.key])))),
    }),
  };
}

const sizeWeekSpan = (end, offset = 0) => fmtSpan(isoDay(dayNum(end) + offset - 6), isoDay(dayNum(end) + offset));
function sizeWeekControl(control, file, { tier, measure }) {
  const weekly = measure === 'weekly';
  const options = (file.weeks || []).filter(week => week[tier]?.some(row => row.n > 0 && row.active.length))
    .map(({ end }) => {
      const v = end.replaceAll('-', '');
      if (!weekly) return { v, label: sizeWeekSpan(end) };
      const next = isoDay(dayNum(end) + 7);
      return { v, short: `${fmtDay(end)} → ${fmtDay(next)}`, label: `${fmtDay(end)} → ${fmtDate(next)}` };
    }).reverse();
  // Open the heatmaps with a starting week that can show follow-up history, when available.
  return { ...control, label: weekly ? 'Weeks' : control.label, options, default: (weekly ? options[0] : options[11] || options[0])?.v };
}

const sizeRevenueRatio = (base, revenue) => base > 0 && revenue != null ? revenue / base : null;
const SIZE_TIERS = {
  balance: { title: 'collateral', weekly: 'Collateral', heat: 'USDC', note: 'Collateral is settled USDC across each wallet’s Omni pools at the starting week’s close.' },
  spend: { title: 'payer tier', weekly: 'Revenue, 28 days', heat: 'USD, 28 days', note: 'Payer tiers use 28 days of implied gross revenue ending with the starting week.' },
  frequency: { title: 'trading frequency', weekly: 'Days traded, 28D', heat: 'Days traded, 28D', note: 'Trading frequency counts distinct UTC days traded in the 28 days ending with the starting week.' },
};
function sizeTitle({ measure, tier }) {
  if (measure === 'weekly') return `Weekly retention by ${SIZE_TIERS[tier].title}`;
  return measure === 'revenue' ? 'Implied revenue retention' : 'Trader retention by starting week';
}

function buildSizeHeat(cfg, file) {
  const week = file.weeks?.find(w => w.end.replaceAll('-', '') === cfg.baseline);
  const groups = week?.[cfg.tier];
  const weekly = cfg.measure === 'weekly', revenueRetention = cfg.measure === 'revenue';
  const notice = message => ({ type: 'notice', fit: true, legend: [], message });
  if (!groups?.length) return notice('No complete observations for this week');

  const prior = weekly && file.weeks.find(w=>dayNum(week.end)-dayNum(w.end)===7)?.[cfg.tier];
  const rows = groups.filter(row => row.n > 0).map(row => {
    const prev = prior && prior.find(r=>r.label===row.label);
    const priorShare = prev?.n ? prev.active[0]/prev.n : null;
    const priorRevenue = prev?.base>0 && prev.revenue[0]!=null ? prev.revenue[0]/prev.base : null;
    const returned = weekly ? row.active.slice(0, 1) : row.active;
    const revenue = weekly ? row.revenue.slice(0, 1) : row.revenue;
    const active = returned.map((count, age) => revenueRetention ? sizeRevenueRatio(row.base, revenue[age]) : count == null ? null : count / row.n);
    return { priorShare,priorRevenue,label: row.label, tooltip: row.label, size: row.n, returned, eligible: returned.map(() => row.n), active, base: row.base, revenue };
  });
  if (!weekly) rows.reverse();
  const width = Math.max(0, ...rows.map(row => row.active.length));
  if (!width) return notice('No complete follow-up weeks');

  const tier = SIZE_TIERS[cfg.tier], notes = [tier.note];
  if (weekly) {
    const limits = cfg.tier === 'frequency' ? '' : ' Ranges exclude the upper limit.';
    notes.unshift(`Weeks end Sunday.${limits} A white line marks prior revenue when exceeded.`);
  }
  if (weekly || revenueRetention) notes.push('Implied gross revenue divides spread collections by the Treasury share. Small groups can fluctuate sharply.');
  return { type: weekly ? 'size-weekly' : 'heatmap', rows, width, legend: [], fit: true, firstTrade: !weekly, sizeView: true, revenueRetention,
    groupHeader: weekly ? tier.weekly : tier.heat, notes, observedThrough: file.as_of,
    weekEnds: Array.from({ length: width }, (_, i) => fmtDay(isoDay(dayNum(week.end)+7*(i+1)))),
    dates: Array.from({ length: width }, (_, age) => sizeWeekSpan(week.end, 7 * (age + 1))) };
}

const sizeCountLabel = (row, age) => `${fmt(row.returned[age], 'count')} of ${fmt(row.size, 'count')}`;
const sizeRevenueLabel = (row, age) => `${fmt(row.revenue[age], 'usd', { whole: true })} vs ${fmt(row.base, 'usd', { whole: true })}`;

function detailPick(el,row,age){
  el.dispatchEvent(new CustomEvent('vm:pick',{bubbles:true,detail:{point:true,row,age}}));
}
function sizeWeekly(view, title) {
  const headings = [view.groupHeader, 'Traded again', 'Implied revenue retained'];
  const ratios = view.rows.map(row => sizeRevenueRatio(row.base, row.revenue[0]));
  const ceiling = Math.max(1, ...ratios);
  function cell(value, detail, label, kind, previous) {
    if (value == null) return h('td', { class: 'num', text: '—' });
    const limit = kind === 'wallets' ? 1 : ceiling;
    const track = h('span', { class: 'sz-track', 'aria-hidden': 'true' },
      h('span', { class: 'sz-fill', style: { width: `${value / limit * 100}%` } }),
      limit > 1 ? h('span', { class: 'sz-mark', style: { left: `${100 / limit}%` } }) : null);
    return h('td', { class: `num sz-${kind}`, title: label }, h('div', { class: 'sz-row' },
      h('span', { class: 'sz-detail', text: detail }), track, h('span', { class: 'sz-pct' },fmt(value, 'pct'),deltaNode(statementDelta(value,previous,'pct')))));
  }
  const body = view.rows.map((row, i) => {
    const count = row.active[0], ratio = ratios[i], wallets = sizeCountLabel(row, 0);
    const revenue = ratio == null ? null : `${fmt(row.base, 'usd')} → ${fmt(row.revenue[0], 'usd')}`;
    return h('tr', {tabindex:0,'data-tier':i, 'aria-haspopup':'dialog',
      onclick:e=>detailPick(e.currentTarget,i,0),
      onkeydown:e=>{if(['Enter',' '].includes(e.key)){e.preventDefault();detailPick(e.currentTarget,i,0)}}},
      h('th',{scope:'row',text:row.label.replace('–<','–')}),
      cell(count, wallets, `${wallets} traders`, 'wallets',row.priorShare),
      cell(ratio, revenue, ratio == null ? null : sizeRevenueLabel(row, 0), 'revenue',row.priorRevenue));
  }).reverse();
  return h('table', { class: 'tbl size-weekly' }, h('caption', { class: 'sr', text: title }),
    h('thead', null, h('tr', null, headings.map(text => h('th', { scope: 'col', text })))), h('tbody', null, body));
}

function buildFirstTradeHeat(cfg, file, app) {
  const isRevenue = cfg.measure === 'revenue', isFrequency = cfg.measure === 'frequency', revenue = file['@first-trade-revenue'];
  const notice = message => ({ type: 'notice', fit: true, legend: [], message });
  if (!file.cohorts?.length) return notice('First-trade cohort data unavailable');
  if (isRevenue && (!revenue?.cohorts?.length || revenue.as_of !== file.as_of || retentionThrough(revenue) !== retentionThrough(file))) {
    return notice('Cohort revenue data unavailable');
  }
  const dollars = new Map((revenue?.cohorts || []).map(row => [row.month, row]));
  const ref = retentionThrough(file) || refOf(app);
  const first = file.first_reliable, partial = first && first.slice(8) !== '01' ? first.slice(0, 7) : null;
  const partialSpan = partial && fmtSpan(first, new Date(Date.UTC(+first.slice(0, 4), +first.slice(5, 7), 0)).toISOString().slice(0, 10));
  const rows = file.cohorts.filter(row => row.month <= ref.slice(0, 7)).map(row => {
    const month = fmtMonth(row.month + '-01'), initial = row.month === partial;
    // The original snapshot contains a count only where the whole cohort had enough time to complete the week.
    const eligible = row.eligible || row.returned.map(count => count == null ? 0 : row.size);
    const dollarRow = isRevenue ? dollars.get(row.month) : null;
    const active = isRevenue ? dollarRow?.revenue || [] : row.returned.map((count, age) => {
      if (count == null || !eligible[age]) return null;
      if (!isFrequency) return count / eligible[age];
      const days = row.days?.[age];
      return count > 0 && days != null ? days / count : null;
    });
    return { ...row, label: month, tooltip: initial ? partialSpan : month,
      eligible, active, estimated: dollarRow?.estimated || [] };
  });
  if (!rows.length) return notice('No first-trade cohorts observed');
  const observed = Math.max(...rows.map(row => row.active.findLastIndex(value => value != null))) + 1;
  const weeks = Math.max(observed, ...rows.map(row => row.eligible.findLastIndex(count => count > 0) + 1));
  const notes = partialSpan ? [`The ${partialSpan} cohort is partial and may include traders active before coverage began.`] : [];
  const historicalRate = isRevenue ? revenue.historical_rate : null;
  if (historicalRate?.method === 'assumed_continuity') {
    const span = fmtSpan(historicalRate.start, historicalRate.end), share = fmt(historicalRate.share, 'pct', { axis: true });
    notes.push(`${span} uses the ${share} Treasury share Variational announced on 23 Jan 2026 during testing. Daily rates were not published.`);
  } else if (isRevenue && revenue.coverage_start) notes.push(`Verified revenue coverage starts ${fmtDate(revenue.coverage_start)}.`);
  const hasMatureGap = isRevenue && rows.some(row => row.eligible.some((count, i) => count > 0 && row.active[i] == null));
  return {
    type: 'heatmap', rows, width: Math.max(1, weeks), legend: [], fit: true, firstTrade: true, isRevenue, isFrequency, hasMatureGap, historicalRate, notes, observedThrough: ref,
    message: observed ? null : isRevenue ? 'No complete revenue windows' : isFrequency ? 'No trading days observed for returning traders' : 'No traders have completed week 1',
  };
}

// Cohort heatmap: rows are cohort months, columns the time since then, cells the share still active.
function buildHeatmap(cfg, file, st, app) {
  if (cfg.heat === 'funding') return buildFundingHeat(cfg, file, st, app);
  if (cfg.heat === 'traderSize') return buildSizeHeat(cfg, file);
  if (cfg.heat === 'firstTrade') return buildFirstTradeHeat(cfg, file, app);
  const rows = (file.cohorts || []).filter(c => c && Array.isArray(c.active));
  if (!rows.length) return null;
  const width = Math.max(...rows.map(c => c.active.length));
  return {
    type: 'heatmap', rows, width, legend: [], fit: true,
  };
}

// A ranked list as a paged table (largest pools, referral claimants).
function buildRows(cfg, file) {
  let list = pick(file, cfg.list);
  if (!Array.isArray(list) || !list.length) return null;
  if (cfg.latestFirst) list = [...list].reverse();
  return {
    type: 'rows', list, legend: [], fit: true,
  };
}

/** The rows a ranked list draws: those a control keeps (`rowsWhere`: Holding, Exited), all of them otherwise. */
const rowsKept = (cfg, list) => (cfg.rowsWhere ? list.filter(r => r[cfg.rowsWhere.field] === cfg.rowsWhere.is) : list);

// Two dots per row with no figures on the plot (values live in the tooltip and the table view).
function pairModel(cfg, labels, titles, points, values, extra) {
  const ok = labels.map((_, i) => values.every(v => v[i] != null));
  const model = {
    type: 'dots', unit: cfg.unit, cats: labels, tipTitles: titles, rowOk: ok, missing: 'No matched quotes',
    series: points.map((p, k) => ({ label: p.label, color: p.color, values: values[k].map((v, i) => (ok[i] ? v : null)) })),
    extra: extra || [], plotH: labels.length * 34 + 30, headline: null,
  };
  model.legend = model.series.map((s, i) => ({ id: 's' + i, label: s.label, color: s.color, key: 'dot', fixed: true }));
  const u = cfg.unit === 'bps' ? ', bps' : '';
  model.table = () => ({
    cols: [{ label: 'Market' }].concat(points.map(p => ({ label: p.label + u, num: true })), (extra || []).map(x => ({ label: x.label, num: true }))),
    rows: labels.map((l, i) => [l].concat(values.map(v => (cfg.unit === 'bps' ? bare(v[i]) : fmt(v[i], cfg.unit))), (extra || []).map(x => fmt(x.values[i], x.unit)))),
  });
  return model;
}

// Perpetual and swap on the same underlying: range medians from the pipeline, per metric.
function buildPairDots(cfg, file, st, app) {
  const pairs = file.pairs || [], block = (file.range || {})[RANGE_KEY[app.G.range]];
  if (!pairs.length || !block) return null;
  const values = cfg.points.map(p => pairs.map(x => { const v = (block[x.key] || {})[`${p.side}_${cfg.field}`]; return v == null ? null : v; }));
  if (!values.some(v => v.some(x => x != null))) return null;
  return pairModel(cfg, pairs.map(x => String(x.label)), pairs.map(x => `${x.label}, ${x.perp} and ${x.swap}`), cfg.points, values,
    [{ label: 'Snapshots', unit: 'count', values: pairs.map(x => (block[x.key] || {}).n ?? null) }]);
}

const buildDotForm = (cfg, file, st, app) => (cfg.dots === 'pairs' ? buildPairDots : buildDots)(cfg, file, st, app);
export { buildDots };

// Spreads paid to net profit as a horizontal waterfall. Totals are full bars from zero; deductions float from
// one total down to the next; the two parts of net profit sit beneath it (a negative part runs left of zero).
// Shared financial period controls and calendar results.
const financeChoice = { group: "report", key: "latest" };
function restoreFinancialPeriod(params) {
  const requested = params.get("comparison"), key = params.get("period") || "";
  const group = Object.hasOwn(timeLabels, requested) ? requested : "report";
  const allowed = group === "report" ? /^(range|[0-9]{4}-[0-9]{2}-[0-9]{2})$/ : /^[0-9]{4}-[0-9]{2}$/;
  Object.assign(financeChoice, { group, key: allowed.test(key) ? key : "latest" });
}
const keyName = (x) => !x ? "—" : x.key === "range" ? "Range" : x.group === "report" ? fmtDay(x.end) : x.label.split(" ")[0];
const fullLabel = (x) => x.group === "report" ? fmtDate(x.end) : x.label;
function financialPeriods(file, app) {
  const P = file.periods || [], options = periodsFor(P, file["@volume_daily"]);
  const ix = periodsIn(P.map((r) => r.end), app.G.range, refOf(app)).idx;
  let { group, key } = financeChoice;
  const list = options[group] || options.report;
  if (!options[group]) {
    group = "report";
    key = "latest";
  }
  let i = list.findIndex((x) => x.key === key);
  if (i < 0) i = list.length - 1;
  let a = list[i], b = earlierGroup(list, i);
  const range = ix?.length > 1 && bundleReports(ix.map((i2) => P[i2]));
  if (group === "report" && key === "range" && range) {
    a = { ...range, key: "range", group: "report" };
    b = bundleReports(ix.map((i2) => P[i2 - ix.length]));
    b = b?.end === a.start ? { ...b, key: "before", group: "report" } : null;
  }
  // Pin a fallback to the displayed date. A missing date must not silently take effect on a later refresh.
  // Either linked card may finish first, so let the page update the URL of whichever card owns focus.
  if (a && (a.group !== financeChoice.group || (key !== 'latest' && key !== a.key))) {
    Object.assign(financeChoice, { group: a.group, key: a.key });
    app.reparam?.(byId('fin.waterfall'));
    app.reparam?.(byId('fin.table'));
    app.reparam?.(byId('fin.cumulative'));
  }
  return { options, list, a, b, range };
}
function financialChange(a, b, line) {
  const o = comparing(a, b, line);
  if (!o) return null;
  const v = o.value;
  let label = "";
  if (o.unit === "bps") label = (v >= 5e-3 ? "+" : v <= -5e-3 ? "−" : "") + Math.abs(v).toFixed(2) + " bps";
  else label = fmt(v, o.unit, { sign: true });
  return { v, label };
}
const selectedDate = {};
const timeLabels = { report: "Reports", month: "MoM", quarter: "QoQ", half: "HoH", year: "YoY" };
const timeHelp = { report: "Two-week reports", month: "Month over month", quarter: "Quarter over quarter", half: "Half-year over half-year", year: "Year over year" };
const shortSpan = (x) => fmtSpan(x.from, x.end).replace(" " + x.end.slice(0, 4), "").replace(/ – /g, "–");
const selectFinancialPeriod = (group, key, entryId, viaTab = false) => {
  closePop();
  selectedDate[financeChoice.group] = financeChoice.key;
  Object.assign(financeChoice, { group, key });
  const nodes = [...document.querySelectorAll('[data-card="fin.waterfall"],[data-card="fin.table"],[data-card="fin.cumulative"]')];
  const owner = nodes.find((el) => el.dataset.card === entryId)?.__card;
  if (owner) owner.app.onState(owner.entry);
  Promise.all(nodes.map((el) => el.__card?.update())).then(() => {
    const ctl = document.querySelector('[data-card="' + entryId + '"] ' + (viaTab ? '[data-period-kind="' + group + '"]' : ".financial-period"));
    if (ctl) ctl.focus({ preventScroll: true });
  });
};
function financialPicker(card) {
  const { options, a, range } = financialPeriods(card.file, card.app);
  if (!a) return null;
  const newest = options.report.at(-1);
  const current = a.key === "range" ? "Selected range" : a.group === "report" && a.key === newest.key ? "Latest two weeks" : fullLabel(a);
  const set = h("div", { class: "seg financial-groups", role: "group", "aria-label": "Comparison period" });
  for (const [time, short] of Object.entries(timeLabels)) {
    const disabled = !options[time]?.length;
    const b = h("button", {
      type: "button",
      text: short,
      "data-period-kind": time,
      disabled,
      title: timeHelp[time],
      "aria-label": short + " — " + timeHelp[time],
      "aria-pressed": String(time === a.group),
      onclick: () => {
        if (a.group !== time) selectFinancialPeriod(time, selectedDate[time] ?? "latest", card.entry.id, true);
      }
    });
    set.append(b);
  }
  const periods = options[a.group].slice().reverse();
  if (a.group === "report" && range) periods.splice(1, 0, { ...range, key: "range", group: "report" });
  const items = periods.map((x) => ({
    kind: "radio",
    value: x.key,
    checked: a.key === x.key,
    label: x.key === "range" ? "Selected range" : x.group === "report" ? fmtSpan(x.from, x.end) : x.group === "month" ? fullLabel(x) : x.label + "  (" + shortSpan(x) + ")"
  }));
  let ctl;
  if (items.length > 1) {
    ctl = h(
      "button",
      { class: "ctl financial-period", type: "button", "aria-label": "Period: " + current, "aria-haspopup": "menu", "aria-expanded": "false" },
      h("span", { class: "ctl-v", text: current }),
      icon("chev")
    );
    ctl.onclick = () => {
      menu(ctl, items, (it) => selectFinancialPeriod(a.group, it.value, card.entry.id), { align: "right" });
      if (ctl.getAttribute("aria-expanded") !== "true") return;
      const el = document.querySelector(".pop.menu:last-child");
      if (!el) return;
      el.classList.add("report-menu");
      el.setAttribute("aria-label", "Period");
      const btns = Array.from(el.querySelectorAll("button"));
      btns.forEach((button, i) => button.dataset.period = items[i].value);
      const sel = btns.find((b) => b.getAttribute("aria-checked") === "true");
      if (sel) el.scrollTop = Math.max(0, sel.offsetTop - el.clientHeight / 2);
      el.style.top = Math.max(8, Math.min(parseFloat(el.style.top) - window.scrollY, innerHeight - el.offsetHeight - 8)) + scrollY + "px";
    };
  } else ctl = h("span", { class: "single-period", text: current });
  return h("div", { class: "financial-choice" }, set, ctl);
}
function calendarStatement(cfg, mode) {
  const { a, list } = mode, rev = list.slice().reverse();
  const cols = rev.map((x) => ({ key: x.key, label: x.label, days: x.days, span: fmtSpan(x.from, x.end), focus: a.key === x.key, partial: x.partial, short: shortSpan(x) }));
  const rows = cfg.lines.map((l) => {
    const cells = rev.map((x) => {
      const n = periodValue(x, l);
      return n == null ? "—" : l.unit === "bare" ? n.toFixed(2) : fmt(n, l.unit);
    });
    const deltas = rev.map((x, i) => financialChange(x, earlierGroup(list, list.length - 1 - i), l));
    return { ...l, label: l.field === "treasury_inflow" ? "Treasury allocation" : l.label, cells, deltas };
  });
  return { type: "statement", cols, rows, legend: [], fit: true, headline: null, grouped: true, group: a.group, anyPartial: rev.some((x) => x.partial), compare: rev.some((x, i) => earlierGroup(list, list.length - 1 - i)) };
}
const calTitle = { month: "Monthly operating results", quarter: "Quarterly operating results", half: "Half-year operating results", year: "Annual operating results" };
const calDiff = { month: "MoM", quarter: "QoQ", half: "HoH", year: "YoY" };
const estimateInfo = {
  "fin.waterfall": "Estimates split each unaudited report evenly across its days. Each period includes only covered days. Changes require two complete periods. Market-making costs and rewards reduce gross revenue. Net profit splits between the Treasury and OLP. Actual daily results can differ.",
  "fin.table": "Calendar estimates split reports evenly by day. Volume uses daily totals from Variational and Omni. Treasury figures reflect allocations. Margins use period totals. Changes require complete periods. Margins change in percentage points and rates in basis points."
};
function calendarTable(v, caption) {
  const head = h("tr", null, h("th", { scope: "col", class: "st-l" }, "USD", h("small", { text: v.compare ? calDiff[v.group] + " change" : v.anyPartial ? "Partial periods" : "Estimates" })), v.cols.map((c, i) => h("th", { scope: "col", class: "num" + (c.focus ? " st-s" : "") }, h("button", { class: "calendar-date", type: "button", disabled: v.cols.length === 1, title: c.span, "data-column": i, "aria-pressed": String(c.focus), onclick: () => selectFinancialPeriod(v.group, c.key, "fin.table") }, h("span", { text: c.label }), c.partial ? h("small", { text: c.short }) : null))));
  const body = v.rows.map((row) => h(
    "tr",
    { class: (row.strong ? "is-strong " : "") + (row.rule ? "is-rule" : "") },
    h("th", { scope: "row", class: "st-l", text: row.label }),
    row.cells.map((cell, i) => h("td", { class: "num" + (v.cols[i].focus ? " st-s" : ""), title: v.cols[i].span }, cell, v.compare ? deltaNode(row.deltas[i]) : null))
  ));
  const shell = h("div", { class: "tscroll hscroll calendar-grid" + (!v.compare ? " no-comparison" : "") }, h("table", { class: "tbl st" }, h("caption", { class: "sr", text: caption }), h("thead", null, head), h("tbody", null, body)));
  requestAnimationFrame(() => {
    const el = shell.querySelector("thead .st-s");
    if (!el) return;
    const x = el.getBoundingClientRect().left - shell.getBoundingClientRect().left;
    if (x + el.offsetWidth > shell.clientWidth) shell.scrollLeft = x - shell.querySelector(".st-l").offsetWidth;
  });
  return shell;
}


function payerHistory(cfg, file, st, app) {
  const {list,a,b}=financialPeriods(file,app);
  const notice=(message)=>({type:'notice',fit:true,legend:[],message});
  if (!a || !b || a.partial || b.partial) return notice('Two complete periods needed');
  const all = a.key==='range'?[b,a]:list;
  const ends=all.map(p=>p.end);
  const visible=new Set(periodsIn(ends,app.G.range,refOf(app)).idx);
  const arr=[];
  for(let i=1;i<all.length;i++){
    const item=all[i],prev=earlierGroup(all,i);
    if(!prev||item.end>a.end||!visible.has(i))continue;
    const r=file.attribution?.[[prev.from,item.from,item.end].join('_')];
    if(!r||r.end!==item.end||r.before!==prev.from)continue;
    const added=r.new+r.rejoined,prior=r.continuing+r.inactive,net=r.now-r.prior;
    if(![added,prior,net].every(Number.isFinite)||Math.abs(added+prior-net)>.04)continue;
    const period=a.key==='range'||item.group==='report'?shortSpan(item):item.label;
    arr.push({r,added,prior,net,point:{key:item.end,from:item.from,to:item.end,tick:a.key==='range'?period:item.group==='report'?fmtDay(item.end):item.label.split(' ')[0],label:period+' vs '+(prev.group==='report'?shortSpan(prev):prev.label)}});
  }
  if(!arr.length)return notice('No complete comparison in range');
  const options=[['prior','Prior payers','blue','bar'],['added','New & returning','teal','bar'],['net','Total change',theme().text,'line']];
  const iso=options.find(([id])=>id===st.iso)?.[0]||null;
  const series=options.map(([id,label,color,mark])=>{
    const values=arr.map(r=>r[id]);
    return {id,label,color,mark,values,draw:values,lg:id,hidden:!!iso&&iso!==id,gappy:mark==='line'&&(arr.length<10||!!iso),breaks:true};
  });
  const legend=series.map(s=>({id:s.id,label:s.label,color:s.color,key:s.mark==='line'?'line':'rect'}));
  const breakdown=r=>[
    ['Paid more',r.up,r.upN,'prior'],['Paid less',r.down,r.downN,'prior'],['Inactive',r.inactive,r.count-r.back,'prior'],
    ['New',r.new,r.newN,'added'],['Returning',r.rejoined,r.rejoinedN,'added']
  ];
  const rows=arr.map(p=>breakdown(p.r));
  const exact=z=>fmt(z,'usd',{whole:true,sign:true});
  return {type:'time',grain:a.group==='report'?'p':'m',unit:'usd',x:arr.map(p=>p.point),cat:true,range:app.G.range,
    unitLabel:a.key==='range'?'Selected range':a.group==='report'?'Per reporting period':timeHelp[a.group],
    legend,series,iso,paired:!iso,stacked:false,headline:null,payerRows:rows,table:()=>({
      cols:['Period','Change','Prior payers','New','Returning','Paid more','Paid less','Inactive'].map((label,i)=>({label,num:i>0})),
      rows:arr.map(({r,net,prior})=>[fmtSpan(r.from,r.end),...[net,prior,r.new,r.rejoined,r.up,r.down,r.inactive].map(exact)]).reverse()
    })};
}
function buildWaterfall(cfg, file, st, app) {
  const P = file.periods || [];
  if (!P.length) return null;
  const {a,b}=financialPeriods(file,app);
  if(!a)return null;
  const sum=f=>a[f];
  const steps = cfg.steps;
  if (!steps.length) return null;
  let level = 0, at = 0;
  const bars = steps.map((sp, k) => {
    const v = sum(sp.field), next = steps[k + 1];
    // each bar end keeps the unrounded value it prints (`value`, `unit`), as a headline figure does (qa/residency.mjs)
    const unit = cfg.unit;
    if (sp.kind === 'total') { level = v; at = 0; return { x0: 0, x1: v, color: colorOf('blue'), text: fmt(v, cfg.unit), value: v, unit, link: next && next.kind === 'minus' ? v : null }; }
    if (sp.kind === 'minus') { const b = { x0: level - v, x1: level, color: colorOf('grey'), text: fmt(-v, cfg.unit), value: -v, unit, link: level - v }; return b; }
    if (v < 0) return { x0: 0, x1: v, color: colorOf(sp.color), text: fmt(v, cfg.unit), value: v, unit, link: null };
    const b = { x0: at, x1: at + v, color: colorOf(sp.color), text: fmt(v, cfg.unit), value: v, unit, link: next && next.kind === 'part' && sum(next.field) >= 0 ? at + v : null };
    at += v;
    return b;
  });
  const span=fmtSpan(a.from,a.end);
  const dates=a.partial?'Partial, '+span:(a.estimate?'Estimated, ':'USD, ')+span+(b&&a.estimate?' vs '+shortSpan(b)+(a.end.slice(0,4)===b.end.slice(0,4)?'':' '+b.end.slice(0,4)):'');
  const heading=g=>g.key==='range'?'Selected':g.key==='before'?'Previous':keyName(g);
  for(const [i,row] of bars.entries()){
    const sp=steps[i],invert=sp.kind==='minus';
    row.prev=b?fmt(b[sp.field]*(invert?-1:1),cfg.unit):'—';
    row.diff=financialChange(a,b,{field:sp.field,unit:'usd'});
    row.cost=invert;
  }
  const model = {
    type:'waterfall',unit:'usd',name:dates,cats:steps.map(sp=>sp.label),bars,legend:[],headline:null,period:a.end,estimate:!!a.estimate,
    headers:b?[heading(a),heading(b),calDiff[a.group]||'Change']:['','','USD'],solo:!b,
    previous:b?(a.estimate?'Est. ':'')+fmtSpan(b.from,b.end):null,days:a.days,unitLabel:dates,
    mobileSpan:(a.partial?'Partial, ':a.estimate?'Est. ':'')+shortSpan(a),
    plotH: steps.length * 40 + 26,
  };
  model.table = () => ({
    cols: b?[{label:a.estimate?'Est. USD':'USD'},...model.headers.map(label=>({label,num:true}))]:[{label:dates},{label:'USD',num:true}],
    rows: steps.map((sp,k)=>!b?[sp.label,bars[k].text]:[sp.label,bars[k].text,bars[k].prev,bars[k].diff?.label||'—']),
  });
  return model;
}

// The statement: line items as rows, periods as columns (latest first), with `Selected range` and `Latest × 26`.
function buildStatement(cfg, file, st, app) {
  const selected=financialPeriods(file,app);
  if(selected.a?.estimate)return calendarStatement(cfg,selected);
  const P = file.periods || [];
  if (!P.length) return null;
  const w = periodsIn(P.map(p => p.end), app.G.range, refOf(app)), last = P[P.length - 1], ann = file.annualised || {};
  const rev = [...P].reverse();
  const add = (f, ix) => { const xs = ix.map(i => P[i][f]); return xs.length && xs.every(Number.isFinite) ? xs.reduce((a, v) => a + v, 0) : null; };
  const ratio = (l, x, y) => (x != null && y ? x / y * l.ratio[2] : null);
  const rows = cfg.lines.map(l => {
    const of = p => (p[l.field] != null ? p[l.field] : l.ratio ? ratio(l, p[l.ratio[0]], p[l.ratio[1]]) : null);
    // A partial denominator (notably the first report's missing volume) cannot price the whole range.
    const paired = l.ratio && w.idx.every(i => l.ratio.slice(0, 2).every(k => Number.isFinite(P[i][k])));
    const inRange = !l.ratio ? add(l.field, w.idx) : paired ? ratio(l, add(l.ratio[0], w.idx), add(l.ratio[1], w.idx)) : null;
    const annual = l.ratio ? of(last) : ann[l.field] != null ? ann[l.field] : last[l.field] != null ? last[l.field] * 26 : null;
    const vals = [inRange, annual].concat(rev.map(of));
    const prev = w.idx.map(i => i - w.idx.length);
    const fields = l.ratio ? l.ratio.slice(0,2) : [l.field];
    const comparable = prev.length && [...prev, ...w.idx].every((i,j) =>
      fields.every(k => Number.isFinite(P[i]?.[k])) && (!j || P[i-1]?.end === P[i].start));
    const priorRange = !comparable ? null : l.ratio ? ratio(l,add(fields[0],prev),add(fields[1],prev)) : add(l.field,prev);
    const previous = P.length > 1 && P.at(-2).end === last.start ? of(P.at(-2)) : null;
    const refs = [priorRange, previous == null || l.ratio ? previous : previous*26, ...rev.map((p,i)=>rev[i+1]?.end === p.start ? of(rev[i+1]) : null)];
    const deltas = vals.map((v,i)=>statementDelta(v,refs[i],l.unit));
    return { deltas, label: l.label, strong: !!l.strong, rule: !!l.rule, cells: vals.map(v => (l.unit === 'bare' ? (v==null?'—':v.toFixed(2)) : fmt(v, l.unit))) };
  });
  const cols = [{ label: 'Selected range' }, { label: 'Latest \u00d7 26' }].concat(rev.map(p => ({ label: fmtDate(p.end), href: typeof p.source_url === 'string' && /^https:\/\//.test(p.source_url) ? p.source_url : null })));
  return {
    type: 'statement', cols, rows, legend: [], fit: true, headline: null, activePeriod: selected.a?.key==='range'?0:rev.findIndex(x=>x.end===(selected.a?.end||last.end))+2,
  };
}

// A date-only milestone deliberately has no clock. Format the UTC strings
// directly so a visitor's time zone cannot move a deadline to another day.
const milestones = [
  ['initial_cutoff', 'TGE registration closes', true],
  ['final_points', 'Final points distribution', true],
  ['tge', 'TGE and first airdrop on Arc'],
  ['late_cutoff', 'Late registration closes', true],
  ['follow_up', 'Airdrop for late registrants'],
  ['burn', 'Undistributed VAR burned'],
];
function buildTimeline(cfg, file) {
  const dates = file?.announcement?.dates;
  if (!dates || !milestones.every(([key, , timed], i) => {
    const at = dates[key];
    if (typeof at !== 'string' || !at.startsWith('2027-') || !Number.isFinite(Date.parse(at))) return false;
    const day = new Date(at).toISOString().slice(0, 10);
    return at === day + (timed ? 'T00:00:00Z' : '') && (!i || at > dates[milestones[i - 1][0]]);
  })) return null;
  const rows = milestones.map(([key, label]) => ({ key, label, at: dates[key] }));
  return { type: 'timeline', fit: true, legend: [], rows };
}

// The points calculator (Token, $VAR): value per point at the FDV and points total chosen, and of the reader's balance.
// The FDV and points choices come from the files (calc.js); Custom takes the reader's own figure. The reader's entries
// live in the card's state for the session and never leave the browser.
function buildCalc(cfg, file) {
  if (!file?.points || !(file.genesis_share > 0) || !(file.announcement?.genesis_tokens > 0)) return null;
  const f = fdvChoices(file).find(o => o.v === cfg.fdv), p = pointsChoices(file).find(o => o.v === cfg.pts);
  return {
    type: 'calc', fit: true, legend: [], share: file.genesis_share, genesis: file.announcement.genesis_tokens,
    fdv: f && f.fdv != null ? f.fdv : null, points: p && p.points != null ? p.points : null,
    customFdv: !f || f.v === 'custom', customPoints: !p || p.v === 'custom',
  };
}
export function calcFigures(view, st) {
  const fdv = view.customFdv ? parseAmount(st.fdvIn) : view.fdv;
  const points = view.customPoints ? parseAmount(st.ptsIn) : view.points;
  const pp = perPoint(fdv, view.share, points);
  const allocation = estimateAllocation(view.genesis, points, st.balance, st.slashed);
  const rate = perPoint(view.genesis, 1, points);
  return { ...allocation, pp, rate, value: balanceValue(allocation.eligible, pp) };
}

function calculatorHeadline({ pp, rate }) {
  const label = rate == null ? 'Est. per point' : '≈' + fmt(rate, 'price').slice(1) + ' VAR/point';
  return { value: pp, text: pp == null ? '—' : null, unit: 'price', label, delta: null };
}

// Keep the archived combined schedule readable. A new, unverified schedule
// carries the checked allocations only, without dates or stale release terms.
export function buildUnlock(cfg, file) {
  const u = file?.unlock;
  if (!Array.isArray(u?.rows) || !u.rows.length) return null;
  const colors = byId('var.alloc').colors;
  const split = u.reserve === 'first_year_grants_excluding_liquidity_loans'
    && u.grant_min_months === 12 && u.team_lock_months === 12 && u.team_monthly_tranches === 24
    && u.investor_lock_months === 12 && Array.isArray(u.investor_daily_thirds_by_year)
    && u.investor_daily_thirds_by_year.join(',') === '2,1';
  const combined = u.reserve === 'discretionary' && u.team_lock_months > 0 && u.team_min_years > 0;
  const verified = !u.status && u.genesis_unlocked === 1 && (split || combined);
  const months = split ? 36 : 48;
  const rows = u.rows.map(({ label, pct }, i) => {
    const row = { label, pct, color: colors[i] || 'grey', segs: [] };
    const free = (text, note = text) => ({ ...row, free: text, note });
    const locked = (end, text, note) => ({ ...row, note, segs: [
      { a: 0, b: u.team_lock_months, text: 'Locked', locked: true },
      { a: u.team_lock_months, b: end, text, fade: combined },
    ] });
    if (!verified) return free('Under review');
    switch (label.toLowerCase()) {
      case 'genesis distribution':
        return { ...row, segs: [{ a: 0, b: months, text: 'Unlocked at launch' }], note: 'Unlocked at launch' };
      case 'ecosystem':
        if (split) return free('First-year grants ≥12 mo', 'First-year grants unlock no earlier than month 12. Initial liquidity loans are exempt.');
        break;
      case 'team':
        if (split) return locked(months, 'Monthly', 'Months 13–36, 1/24 of the team allocation each month');
        break;
      case 'investors':
        if (split) return locked(months, 'Daily', 'Months 13–36, two thirds of the investor allocation in year 2 and one third in year 3');
        break;
      case 'ecosystem reserve':
        if (combined) return free("At the Foundation's discretion");
        break;
      case 'team and investors':
        if (combined) return locked(months, `At least ${u.team_min_years} years`,
          `Locked ${u.team_lock_months} months, then unlocking over at least ${u.team_min_years} years`);
    }
    return free('Under review');
  });
  const ticks = verified ? Array.from({ length: months / 12 + 1 }, (_, i) =>
    ({ m: i * 12, label: i ? `${i} year${i > 1 ? 's' : ''}` : 'Launch' })) : [];
  return {
    type: 'unlock', fit: true, legend: [], rows, ticks, months,
    notes: !verified ? ['The new terms have not been verified. Release dates are withheld.'] : split
      ? ['Initial liquidity loans are exempt from the grant lock. The team receives 24 equal monthly instalments. Investors unlock daily, two thirds in year two and one third in year three.'] : [],
    table: () => ({
      cols: [{ label: 'Allocation' }, { label: 'Share of supply', num: true }, { label: 'Unlock' }],
      rows: rows.map(r => [r.label, fmt(r.pct, 'pct'), r.note]),
    }),
  };
}

// `days`: a time chart's periods as a table (renderDays)
const buildDays = (cfg, file, st, app) => { const v = buildTime({ ...cfg, form: 'time' }, file, { ...st, cum: false }, app); return v && v.type === 'time' ? { type: 'days', grain: v.grain, unit: v.unit, x: v.x, series: v.series, legend: [], fit: true } : null; };
const BUILD = { payerHistory, weeklyComparison: buildSizeHeat, retentionTrend: buildTrend, netbars: buildNet, days: buildDays, time: buildTime, retention: buildRetention, tradingRetention: buildTradingRetention, weeklyRetention: buildWeeklyRetention, price: buildPrice, hbar: buildHbar, dots: buildDotForm, segmented: buildSegmented, stat: buildStat, multiples: buildMultiples, heatmap: buildHeatmap, rows: buildRows, waterfall: buildWaterfall, statement: buildStatement, timeline: buildTimeline, calc: buildCalc, unlock: buildUnlock };

// what a view's model holds for its layout or its look, not its figures
const NOT_FIGURES = new Set(['legend', 'plotH', 'fit', 'colors', 'color', 'notes', 'pager', 'interval', 'pick', 'missing', 'unitLabel']);
/** The figures a view draws, as one string, for telling two choices apart (Card.probe, qa/render.mjs): every number in its
 *  model (to ten significant digits) in place, the rows, categories and buckets it draws them over, and the headline;
 *  never its labels, colours or notes. Two choices that draw the same figures under other words compare equal, as Fees
 *  did on Swaps on 4 Dec 2026 ("fee not included" in a tooltip, the same dots). */
export function figuresOf(view, headline) {
  if (!view) return 'none';
  const parts = [], seen = new WeakSet();
  const walk = (v, depth) => {
    if (typeof v === 'number') { parts.push(Number.isFinite(v) ? String(+v.toPrecision(10)) : String(v)); return; }
    if (!v || typeof v !== 'object' || depth > 8 || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) { parts.push('['); v.forEach(x => (x == null ? parts.push('-') : walk(x, depth + 1))); parts.push(']'); return; }
    Object.keys(v).sort().forEach(k => { if (!NOT_FIGURES.has(k)) walk(v[k], depth + 1); });
  };
  const keys = list => (Array.isArray(list) ? list.map(x => (x && typeof x === 'object' ? x.key ?? x.label ?? x.ticker ?? '' : String(x))).join(',') : '');
  walk(view, 0);
  return [view.type, keys(view.cats), keys(view.x), keys(view.rows), headline ? `${headline.value}|${headline.text || ''}` : '', parts.join(' ')].join('|');
}

// ---------- headline figures ----------
export function change(v, p, kind) {
  if (v == null || p == null || !kind) return null;
  // a percent of a zero or negative base, or of 500% and more, says less than the change in the series' own unit
  if (kind === 'pct') return p <= 0 || Math.abs((v - p) / p) >= 5 ? { v: v - p, unit: null } : { v: (v - p) / p, unit: 'pct' };
  if (kind === 'pp') return { v: v - p, unit: 'pp' };
  return { v: v - p, unit: null };
}

function headlineOf(entry, cfg, file, app, opts = {}) {
  let hd = cfg.rankHeadline || entry.headline;
  if (!hd) return null;
  // `at`: another rule and label for one range (ov.volume's daily average at All)
  if (hd.at && hd.at[app.G.range]) hd = { ...hd, ...hd.at[app.G.range] };
  // `none`: no headline for this range (net buy volume at 24H, whose home is the tile)
  if (hd.none) return null;
  const range = app.G.range, label = hd.label.replace('{range}', RANGE_LABEL[range]);
  const unit = hd.unit || cfg.unit;
  const out = (value, prev, lab = label) => {
    if (value == null) return null;
    const d = change(value, prev, hd.delta);
    return { value, unit, label: lab, delta: d && { ...d, unit: d.unit || unit } };
  };
  if (opts.cumulative) {
    const fr = frame(file, entry.shape), arr = fr && fr.col(entry.cumulative.col);
    const L = arr && lastAt(arr, arr.length - 1);
    return L ? { value: L.v, unit: entry.unit, label: entry.cumulative.headline, delta: null } : null;
  }
  // `{range}` in a path picks the file's figure for the selected range (`share_volume_range.{range}`)
  if (hd.rule === 'value') {
    // `n`: a number the label names (`{n} of supply`), in its own unit (`nUnit`); `suffix`: a word after the figure the
    // file names (the token's symbol: 2.9 EDGE)
    const n = hd.n ? pick(file, hd.n) : null, v = pick(file, hd.path.replace('{range}', RANGE_KEY[range]));
    // a label whose number is unknown (null: relay5's share of supply without the supply, audit B21) is left out whole,
    // never printed without its number
    let o = out(v, null, hd.n ? (n == null && label.includes('{n}') ? '' : label.replace('{n}', n == null ? '' : fmt(n, hd.nUnit || 'count'))) : label), sfx = hd.suffix && pick(file, hd.suffix);
    // `deltaPath`: the change the file gives with the figure (holders against 24 hours earlier), or `or` while it has none
    if (o && hd.deltaPath) {
      let d = pick(file, hd.deltaPath), lab = label;
      if (!Number.isFinite(d) && hd.or) { d = pick(file, hd.or.deltaPath); lab = hd.or.label; }
      o = { ...o, label: Number.isFinite(d) && hd.deltaLabel ? hd.deltaLabel : lab,
        delta: Number.isFinite(d) ? { v: d, unit: hd.deltaUnit || unit } : null };
    }
    return o && typeof sfx === 'string' && /^[A-Za-z0-9$]{1,12}$/.test(sfx) ? { ...o, text: `${fmt(v, unit)}\u00a0${sfx}` } : o;
  }
  if (hd.rule === 'listLast') {
    const list = file[hd.list], it = Array.isArray(list) && list.length ? list[list.length - 1] : null;
    return it ? out(it[hd.value], null, label.replace('{date}', it[hd.date] ? fmtDate(String(it[hd.date]).slice(0, 10)) : '')) : null;
  }
  if (hd.rule === 'launchP') {
    const list = file.launch || [];
    const l = list.find(x => String(x.label).includes(hd.match)) || list[0];
    if (!l) return null;
    let prev = null;
    if (range !== 'all' && l.dates && l.dates.length) {
      const i = l.dates.indexOf(isoDay(dayNum(l.dates[l.dates.length - 1]) - rangeDays(range, l.dates[l.dates.length - 1])));
      if (i >= 0) prev = l.history[i];
    }
    return out(l.p, prev, String(l.label).includes(hd.match) ? label : `By ${l.label}`);
  }
  const fr = frame(file, entry.shape);
  // a headline may name the rule to use until the file carries its column
  if (hd.or && fr && !fr.col(hd.col)) hd = { ...hd, rule: hd.or };
  if (!fr || !fr.dates.length) return null;
  const n = fr.dates.length, win = windowOf(fr, range, entry.minPoints), len = win.i1 - win.i0 + 1;
  const hasPrev = range !== 'all' && fr.grain === 'd';
  const stack = (cfg.series || []).map(s => fr.col(s.col)).filter(Boolean);
  if (hd.rule === 'periodSum') {
    // the report periods that end inside the selected range, against the same number before them
    const c = fr.col(hd.col);
    if (!c) return null;
    const w = periodsIn(fr.dates, range, refOf(app)), add = ix => ix.reduce((a, i) => a + (c[i] || 0), 0);
    if (entry.tab === 'financials/results' && file.periods) {
      const covered = bundleReports(w.idx.map(i => file.periods[i]));
      if (!covered) return null;
      const prev = bundleReports(w.prev.map(i => file.periods[i]));
      const compactDate = day => fmtDay(day) + '’' + day.slice(2, 4);
      const span = covered.from.slice(0, 4) === covered.end.slice(0, 4)
        ? shortSpan(covered) : compactDate(covered.from) + '–' + compactDate(covered.end);
      return out(covered[hd.col], prev?.end === covered.start ? prev[hd.col] : null, span);
    }
    return w.idx.length ? out(add(w.idx), w.prev.length ? add(w.prev) : null) : null;
  }
  if (hd.rule === 'sumAll') { const c = fr.col(hd.col); return c ? out(sumRange(c, 0, c.length - 1)) : null; }
  if (hd.rule === 'since') {
    // the latest value, dated by the first day of the unbroken run that ends with it (a share since it last changed)
    const c = fr.col(hd.col), z = c ? lastIndex(c) : -1;
    if (z < 0) return null;
    let a = z;
    while (a > 0 && c[a - 1] === c[z]) a--;
    return out(c[z], null, label.replace('{date}', fmtPoint(String(fr.dates[a]))));
  }
  if (hd.rule === 'annual30') {
    // the last 30 days, scaled to a year
    const c = fr.col(hd.col), z = c ? lastIndex(c) : -1;
    const s30 = z >= 29 ? sumRange(c, z - 29, z) : null;
    return s30 == null ? null : out(s30 * 365 / 30);
  }
  if (hd.rule === 'mean') {
    // the average per day over the range (days that have a value)
    const c = fr.col(hd.col) || [];
    const mean = (i0, i1) => { let t = 0, k = 0; for (let i = Math.max(0, i0); i <= i1; i++) if (c[i] != null) { t += c[i]; k++; } return k ? t / k : null; };
    return out(mean(win.i0, win.i1), hasPrev && win.i0 - len >= firstIndex(c) ? mean(win.i0 - len, win.i0 - 1) : null);
  }
  if (hd.rule === 'sum' || hd.rule === 'net' || hd.rule === 'sumStack') {
    const cols = hd.rule === 'sum' ? [fr.col(hd.col)].filter(Boolean) : hd.rule === 'sumStack' ? stack : null;
    const tot = (i0, i1) => {
      if (cols) { const parts = cols.map(c => sumRange(c, i0, i1)).filter(v => v != null); return parts.length ? parts.reduce((a, v) => a + v, 0) : null; }
      const p = sumRange(fr.col(entry.net.plus) || [], i0, i1), q = sumRange(fr.col(entry.net.minus) || [], i0, i1);
      return p == null && q == null ? null : (p || 0) - (q || 0);
    };
    const lead = cols ? Math.min(...cols.map(firstIndex).filter(i => i >= 0), Infinity) : firstIndex(fr.col(entry.net.plus));
    const prev = hasPrev && lead >= 0 && win.i0 - len >= lead ? tot(win.i0 - len, win.i0 - 1) : null;
    // `also`: more sums over the same window, printed beside the headline (the Holders chart: Joined, and Left)
    const o = out(tot(win.i0, win.i1), prev);
    if (o && hd.also) o.also = hd.also.map(a => ({ v: sumRange(fr.col(a.col) || [], win.i0, win.i1), unit: a.unit || unit, label: a.label })).filter(a => a.v != null);
    return o;
  }
  if (hd.rule === 'stackShare' || hd.rule === 'stackShareLast') {
    // part of a stack as a share of the whole: over the range, or at the latest date or period
    const part = hd.of.map(c => fr.col(c)).filter(Boolean);
    if (!part.length || !stack.length) return null;
    const add = (cs, i0, i1) => cs.reduce((a, c) => a + (sumRange(c, i0, i1) || 0), 0);
    const share = (i0, i1) => { const den = add(stack, i0, i1); return den ? add(part, i0, i1) / den : null; };
    if (hd.rule === 'stackShare') return out(share(win.i0, win.i1));
    const li = Math.max(-1, ...stack.map(lastIndex));
    if (li < 0) return null;
    let pi = li - 1;
    while (pi >= 0 && !stack.some(c => c[pi] != null)) pi--;
    return out(share(li, li), fr.grain !== 'd' && pi >= 0 ? share(pi, pi) : null);
  }
  if (hd.rule === 'lastStack') {
    const at = i => { const parts = stack.map(c => c[i]).filter(v => v != null); return parts.length ? parts.reduce((a, v) => a + v, 0) : null; };
    const li = Math.max(-1, ...stack.map(lastIndex));
    if (li < 0) return null;
    let pi = hasPrev ? win.i0 - 1 : -1;
    while (pi >= 0 && at(pi) == null) pi--;
    return out(at(li), pi >= 0 && win.i0 - 1 - pi <= len ? at(pi) : null, label.replace('{date}', fmtPoint(fr.dates[li])));
  }
  if (hd.rule === 'peersShare') {
    const cols = ['variational'].concat((file.venues || []).map((_, i) => `venues.${i}`)).map(c => fr.col(c)).filter(Boolean);
    if (!cols.length) return null;
    const at = i => { if (i < 0 || cols[0][i] == null) return null; const den = cols.reduce((a, c) => a + (c[i] || 0), 0); return den ? cols[0][i] / den : null; };
    const i = lastIndex(cols[0]), j = win.i0 - 1;
    return out(at(i), hasPrev && cols.every(c => (c[i] == null) === (c[j] == null)) ? at(j) : null);
  }
  // 'last'
  const arr = fr.col(hd.col || (cfg.series && cfg.series[0] && cfg.series[0].col) || '');
  if (!arr) return null;
  const L = lastAt(arr, n - 1);
  if (!L) return null;
  let P = null;
  if (fr.grain === 'i') P = null; // a week of snapshots has no preceding week to compare with
  else if (fr.grain !== 'd') P = lastAt(arr, L.i - 1);
  else if (hasPrev) { P = lastAt(arr, win.i0 - 1); if (P && win.i0 - 1 - P.i > len) P = null; }
  return out(L.v, P && P.v, label.replace('{window}', cfg.windowLabel || '').replace('{basis}', cfg.basisLabel || '').replace('{n}', fr.weeks ? fr.weeks[L.i] : '').replace('{date}', fmtPoint(String(fr.dates[L.i]))));
}

// ---------- the card ----------
export class Card {
  constructor(entry, app) {
    this.entry = entry; this.app = app; this.st = stateOf(entry);
    this.seq = 0; this.charts = [];
    this.titleEl = h('h2', { class: 'card-title', id: `t-${entry.id}`, text: entry.title });
    this.setTitle(entry.title);
    this.infoBtn = h('button', { class: 'icon-btn info', type: 'button', 'aria-label': `About: ${entry.title}`, 'aria-expanded': 'false', onclick: () => this.openInfo() }, icon('info'));
    this.ctlEl = h('div', { class: 'card-ctl' });
    this.hlEl = h('div', { class: 'hl', id: `h-${entry.id}` });
    this.bodyEl = h('div', { class: 'card-body' });
    this.legendEl = h('div', { class: 'legend' });
    const size = (entry.height ? ` is-${entry.height}` : '') + (entry.rows === 2 ? ' rows-2' : '') + (entry.spark ? ' has-spark' : '');
    // `compactCtl`: on a narrow card a dropdown shows its value alone (its name stays in its accessible label)
    this.el = h('section', { class: `card span-${entry.span}${size}${entry.compactCtl ? ' ctl-compact' : ''}`, id: `card-${entry.id}`, 'data-card': entry.id, 'aria-labelledby': `t-${entry.id}` },
      h('header', { class: 'card-head' }, h('div', { class: 'card-t' }, this.titleEl, this.infoBtn), this.ctlEl),
      this.hlEl, this.bodyEl, this.legendEl);
    if (entry.id === 'ex.venue') this.quoted = new QuotedPanel(this);
    this.el.__card = this; // the inspector finds a clicked chart's card from its element
  }

  title() { return this.titleText || this.titleEl.textContent || this.entry.title; }
  // `titleShort`: a tile's title on a phone, where the full one would take three lines (the full one stays its name)
  setTitle(text) {
    this.titleText = text;
    const short = this.entry.titleShort;
    this.titleEl.removeAttribute('data-short');
    if (!short || text !== this.entry.title) { this.titleEl.textContent = text; this.titleEl.removeAttribute('aria-label'); return; }
    // the short title is drawn by the stylesheet (`data-short`), so the element's text stays the full title wherever it is read
    this.titleEl.replaceChildren(h('span', { class: 't-long', text }));
    this.titleEl.setAttribute('data-short', short);
    this.titleEl.setAttribute('aria-label', text);
  }
  source() {
    if (this.view?.grouped && this.entry.id === 'fin.table') return 'Variational reports and Omni API';
    // `sourceFrom`: a source the file names (the token's chain, read on chain)
    const e = this.entry, named = e.sourceFrom && this.file ? pick(this.file, e.sourceFrom) : null;
    return typeof named === 'string' && named ? named : (this.cfg || e).source;
  }
  // `asOfPath`: a figure on its own clock (the treasury's inflow) names its time from the file instead of the page's
  asOf() {
    if (this.coverageActive) return this.coverageAsOf ? fmtDate(this.coverageAsOf) : '';
    const series = this.entry.throughSeries;
    if (series) {
      const last = this.file?.[series]?.at(-1);
      return fmtStamp(series === 'points' ? last?.date : last);
    }
    const path = this.cfg?.asOfPath || this.entry.asOfPath;
    const at = this.view?.observedThrough || (this.file && (path ? pick(this.file, path) : this.file.as_of));
    return typeof at === 'string' && at ? fmtStamp(at) : '';
  }

  // the ⓘ: catalog text, any note the file carries for this card, then Source and As of beneath a hairline; a card with
  // a second clock (`asOfAlso`: the treasury's, beside a rehearsal's token figures) names it on its own line
  openInfo() {
    if (this.quoted?.openInfo()) return;
    if (this.entry.requiresAnnouncement && !this.view) {
      infoPop(this.infoBtn, 'These figures are pending verification against the latest Variational terms.');
      return;
    }
    if (this.coverageActive) {
      const { info, source } = COVERAGE[this.entry.coverage];
      infoPop(this.infoBtn, info, [['Source', source], ['As of', this.asOf()], ...(this.coverageDetails || [])]);
      return;
    }
    const clock = this.entry.throughSeries || this.entry.asOfPath === 'points.through' ? 'Through' : 'As of';
    const also = this.entry.asOfAlso, at = also && this.file ? pick(this.file, also.path) : null;
    // the exchanges named in an info text are the config's for the token's chain (publishers.js, generated)
    const chain = this.file && this.file.token && this.file.token.chain;
    const estimate = this.view?.estimate || this.view?.grouped;
    infoPop(this.infoBtn, [fillInfo((estimate && estimateInfo[this.entry.id]) || this.cfg?.info || this.entry.info, chain)].concat((this.view && this.view.notes) || []),
      [['Source', this.source()], [clock, this.asOf()]].concat(typeof at === 'string' && at ? [[also.label, fmtStamp(at)]] : []));
  }

  async update() {
    // A card marked `lazy` (below the first screen, heavy to read or draw) keeps its place at its expected height and
    // reads its file only when it comes within a screen of the window: it counts as drawn, so the page shows without it.
    if (this.entry.lazy && !this.woken) { this.sleep(); return; }
    const seq = ++this.seq, e = this.entry, st = this.st;
    const coverage = COVERAGE[e.coverage];
    if (coverage) {
      const active = st.coverageView === coverage.view;
      if (active !== !!this.coverageActive) this.dropCharts();
      this.coverageActive = active;
      if (active) this.el.dataset.coverageView = coverage.view;
      else delete this.el.dataset.coverageView;
      this.infoBtn.setAttribute('aria-label', `About: ${active ? coverage.title : e.title}`);
      if (active) return this.updateCoverage(coverage, seq);
    }
    // a scoped card reads the block the page filters select (its own file); its title may follow the scope. The
    // shell's meta and events (the reference day, event rules) load beside it
    const isolatedTrading = e.form === 'tradingRetention' && (this.app.rehearsalMode || previewed('var_live'));
    const [raw, extra, also] = await Promise.all([isolatedTrading ? null : e.scoped ? loadScope(e.file, this.app.scopeKey()) : load(e.file),
      e.headline && e.headline.denFile ? load(e.headline.denFile) : null, e.also ? load(e.also) : null, this.app.ready]);
    if (this.dead || seq !== this.seq) return;
    this.el.classList.remove('is-loading');
    const { file, app } = this.readAt(raw, also);
    // The shared info popup lives outside the card. Invalidate its copy of
    // the terms on a refresh in either direction, including a failed read.
    if (e.tab === 'token/var' && e.state === 'before' && this.file !== file
        && this.infoBtn.getAttribute('aria-expanded') === 'true') closePop();
    if (e.form === 'tradingRetention') {
      clearTimeout(this.tradingExpiry);
      if (file.expires && !file.stale) this.tradingExpiry = setTimeout(() => this.update().catch(console.error), Math.max(1, file.expires - Date.now()));
    }
    const by = e.titleBy && Object.values(this.app.G.f).find(v => e.titleBy[v]);
    this.setTitle(by ? e.titleBy[by] : e.title);
    if (this.quoted) {
      this.file = file || null;
      if (this.quoted.update(file)) {
        this.drawn = file ? { file, app, extra, plotW: this.plotWidth() } : null;
        return;
      }
    }
    if (!file) { this.file = null; this.drawn = null; this.empty(); return; }
    // a title that names what the file says (`titleFrom`: the largest shared market's ticker)
    const named = e.titleFrom && pick(file, e.titleFrom.path);
    if (named) this.setTitle(e.titleFrom.format.replace('{}', String(named)));
    this.file = file;
    const { cfg, shown, title, cumOff, cumLock } = this.compose(file, st, app);
    this.cumLock = cumLock;
    this.cumOff = cumOff;
    // a title that says what the chosen view draws (`set: { title }` on a control's option: Funding on ex.venue)
    if (title !== e.title) this.setTitle(title);
    if (e.id === 'fin.waterfall' || e.id === 'fin.table') {
      const { a } = financialPeriods(file, app);
      if (a?.estimate) this.setTitle((e.id === 'fin.table' ? calTitle[a.group] : e.title) + ' (est.)');
    }
    this.infoBtn.setAttribute('aria-label', `About: ${this.title()}`);
    this.cfg = cfg;
    // the market map's code loads with the first map drawn (treemap.js)
    if (cfg.form === 'treemap' && !BUILD.treemap) BUILD.treemap = (await import('./treemap.js')).buildTreemap;
    if (this.dead || seq !== this.seq) return;
    // the plot's width as drawn, which decides the intervals a chart of bars can offer (chart.js: the value axis labels
    // and their 12 px gap take about 48 px of the card's width)
    const plotW = this.plotWidth();
    const view = this.viewOf(cfg, file, st, app, cumOff, plotW);
    this.view = view;
    if (view?.type === 'timeline') {
      this.setTitle(e.title + ', ' + view.rows[0].at.slice(0, 4));
      this.infoBtn.setAttribute('aria-label', 'About: ' + this.title());
    }
    // what the page checks ask every option of (probe): the file, the app it was read with, the headline's other file
    this.drawn = { file, app, extra, plotW };
    // the interval drawn and its range's own, which the card's link names (paramsOf); a change the address does not yet
    // carry (a choice the new range cannot draw) is written to it when this card is the one it names
    const iv = view && view.type === 'time' ? view.interval : null, was = intervalParam(st);
    st.ivNow = iv && iv.offered.length > 1 ? iv.cur : null;
    st.ivOwn = iv && iv.offered.length > 1 ? iv.own : null;
    if (intervalParam(st) !== was && this.app.reparam) this.app.reparam(e);
    this.watchWidth(iv);
    // a click on the chart opens the drill-down panel only where the card says what it shows (`drill`, inspect-core.js),
    // and never on half-hourly readings (7D), which hold nothing we publish beneath them
    // A panel of days only (`dayOnly`, Deposits) answers no click on a week or a month.
    const dayOnly = (cfg.drill || []).some(d => d && d.dayOnly);
    if (view) (view.type === 'multiples' ? view.panels.map(p => p.model) : [view]).forEach(m => { m.pick = !!(cfg.drill && cfg.drill.length) && !(m.x && m.x.some(x => /T/.test(x.key))) && !(dayOnly && m.x && m.x.some(x => x.from !== x.to)); });
    // sampled days are drawn as they are (buildTime), so the file's running total does not stand in for them either
    if (view && view.scattered) this.cumLock = false;
    if (view?.pick) view.explore = detailAction(e.id, view, cfg);
    if (e.id==='ex.venue'&&view?.type==='dots'&&view.unit==='bps') {
      view.pick=true;view.execution=true;view.explore='for execution details';
    }
    this.renderControls(cfg, shown, view);
    if (!view) {
      if (e.requiresAnnouncement) this.empty(false, 'Pending verification');
      else this.empty(true);
      return;
    }
    this.el.classList.remove('is-empty');
    this.el.hidden = false;
    this.el.classList.toggle('is-stat', view.type === 'stat');   // a bare figure is a tile: title, value, label
    this.el.classList.toggle('is-fit', !!view.fit);              // content height; never stretched to match a neighbour
    this.headline = this.headlineFor(view, cfg, file, st, app, this.cumLock, extra);
    if (view.type === 'stat' && !this.headline) { this.empty(true); return; }
    this.renderHeadline(view);
    if (view.type === 'stat') this.renderSpark(file);
    // `legendRow`: a card whose legend comes and goes with the selection keeps its height; with no legend (one series)
    // its plot takes the legend's row (`.lg-held`), set before the plot is drawn
    this.el.classList.toggle('lg-held', !!e.legendRow && !(view.legend || []).length && !st.table);
    this.renderBody(cfg, view);
    this.renderNote(cfg, file, view);
    this.renderLegend(view);
    this.renderTape(file);
  }

  async updateCoverage(spec, seq) {
    const [files] = await Promise.all([coverageData(spec), this.app.ready]);
    if (this.dead || seq !== this.seq) return;
    this.el.classList.remove('is-loading', 'is-fit', 'is-stat', 'lg-held');
    this.el.hidden = false;
    this.setTitle(spec.title);
    this.file = files?.[0] ?? null;
    this.cfg = { source: spec.source, toggles: [] };
    this.cumOff = this.cumLock = false;
    this.watchWidth(null);
    const window = coverageWindow(this.app.G.range, refOf(this.app), !spec.includeReferenceDay);
    let result;
    try {
      result = files ? spec.build(files, window, this.st) : {};
    } catch {
      this.file = null;
      result = { notice: 'Archive data unavailable' };
    }
    this.coverageAsOf = result.asOf;
    this.coverageDetails = result.details;
    this.drawn = null;
    const view = this.view = result.view ?? null;
    if (view && spec.view === 'four-venue' && this.entry.drill) {
      view.pick = true;
      view.explore = detailAction(this.entry.id, view, this.cfg);
    }
    this.headline = view?.headline ?? null;
    this.renderControls(this.cfg, result.controls ?? [], view);
    if (!view) { this.empty(true, result.notice ?? 'No archive data in this range'); return; }
    this.el.classList.remove('is-empty');
    if (view.plotSummary) {
      this.hlEl.hidden = true;
      this.hlEl.replaceChildren();
    } else this.renderHeadline(view);
    this.renderBody(this.cfg, view);
    this.renderNote(this.cfg, this.file, view);
    this.renderLegend(view);
  }

  /** `plotNote`: a second clock, named top right of the plot where an as-of goes, while the file carries the text (the
   *  treasury's figures, Variational's real ones, read live beside a rehearsal's token figures: `Protocol Treasury, live`). */
  renderNote(cfg, file, view) {
    if (view.plotSummary) {
      const { value, text, change, changeText, date } = view.plotSummary;
      if (!this.noteEl) this.noteEl = h('div', { class: 'plot-note' });
      this.noteEl.classList.add('coverage-note');
      this.noteEl.replaceChildren(h('strong', { class: 'share-value', text, 'data-value': value, 'data-unit': 'pct' }),
        changeText == null ? null : h('span', { class: `hl-d ${change === 0 ? 'flat' : change > 0 ? 'up' : 'down'}`,
          title: `Versus ${fmtDate(date)}`, text: changeText, 'data-value': change }));
      this.bodyEl.style.position = 'relative';
      if (this.noteEl.parentNode !== this.bodyEl) this.bodyEl.append(this.noteEl);
      return;
    }
    const text = cfg.plotNote && view.type === 'time' && !this.st.table ? pick(file, cfg.plotNote) : null;
    if (typeof text !== 'string' || !text) { if (this.noteEl) { this.noteEl.remove(); this.noteEl = null; } return; }
    if (!this.noteEl) { this.noteEl = h('div', { class: 'plot-note' }); this.bodyEl.style.position = 'relative'; }
    this.noteEl.classList.remove('coverage-note');
    this.noteEl.textContent = text;
    if (this.noteEl.parentNode !== this.bodyEl) this.bodyEl.append(this.noteEl);
  }

  /** `form: 'days'`: the amount of each period a time chart of the same entry draws, newest first, ten rows a page with
   *  the site's pager: Date and Amount in the card's unit (whole dollars in USD, so today's row moves with each
   *  transfer). The buyback and burn card's days (`var.burn_days`), the same days its chart draws. */
  renderDays(view) {
    const s = view.series[0];
    const rows = view.x.map((b, i) => ({ label: view.grain === 'd' ? fmtDate(b.key) : b.label, v: (s.raw || s.values)[i] })).filter(r => r.v != null).reverse();
    const size = 10, pages = Math.max(1, Math.ceil(rows.length / size));
    this.dayPage = Math.min(this.dayPage || 0, pages - 1);
    const from = this.dayPage * size, unit = view.unit;
    const cols = [{ key: 'date', label: 'Date', cell: r => r.row.label }, { key: 'amount', label: 'Amount', num: true, cell: r => fmt(r.row.v, unit, { whole: true }) }];
    const table = renderTable({ cols, rows: rows.slice(from, from + size).map(row => ({ row })), caption: this.title() });
    const pager = rows.length > size ? h('div', { class: 'pager' },
      h('span', { class: 'pager-t', text: `${fmt(from + 1, 'count')}–${fmt(Math.min(rows.length, from + size), 'count')} of ${fmt(rows.length, 'count')}` }),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Previous page', disabled: this.dayPage === 0, onclick: () => { this.dayPage--; this.renderDays(this.view); } }, icon('prev')),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Next page', disabled: this.dayPage >= pages - 1, onclick: () => { this.dayPage++; this.renderDays(this.view); } }, icon('next'))) : null;
    this.bodyEl.replaceChildren(...[h('div', { class: 'tscroll' }, table), pager].filter(Boolean));
  }

  /** Tapes beside the plot (`tape`: one, or a list of them, each the latest entries of a list, newest first): time,
   *  amount, the transaction. A tape names its amount (`field`, `unit`: the treasury's inflows in USD, burns in tokens)
   *  and the explorer its transactions open on (`explorer`, a path in the file). A tape with nothing to list is not
   *  drawn (`Latest burns` before the first burn), and the other takes the column alone. */
  renderTape(file) {
    const tapes = [].concat(this.entry.tape || []);
    if (!tapes.length) return;
    if (!this.tapeEl) {
      this.tapeParts = tapes.map(t => {
        const rows = h('ol', { class: 'tape-rows' });
        const title = h('h3', { class: 'tape-t', text: t.title });
        return { t, rows, title, head: null, el: h('div', { class: 'tape' }, title, rows) };
      });
      this.tapeEl = h('div', { class: 'tapes' }, this.tapeParts.map(x => x.el));
      this.el.classList.add('has-tape');
      this.el.append(this.tapeEl);
    }
    this.tapeParts.forEach(part => this.fillTape(file, part));
  }

  fillTape(file, part) {
    const t = part.t, receipts = t.receipts && treasuryReceiptTail(file?.treasury);
    const list = (receipts?.latest ?? pick(file, t.list) ?? []).slice(0, t.n || 5), field = t.field || 'tokens', unit = t.unit || 'tokens';
    part.title.textContent = receipts ? `${t.title} (as of ${fmtDay(receipts.as_of)}, ${fmtTime(receipts.as_of)})` : t.title;
    part.title.title = receipts ? `Verified Arbitrum blocks ${receipts.from}–${receipts.to}` : '';
    const base = pick(file, t.explorer || 'token.explorer'), when = r => (typeof r.ts === 'string' ? `${fmtDay(r.ts)}, ${fmtTime(r.ts)}` : '—');
    const ok = typeof base === 'string' && EXPLORER.test(base) ? base : 'https://arbiscan.io';
    const key = r => `${r.tx || ''}${r.ts}`;
    const head = list.length ? key(list[0]) : '', fresh = part.head && head && head !== part.head ? list.findIndex(r => key(r) === part.head) : -1;
    part.head = head;
    part.el.hidden = !list.length;
    if (!list.length) { part.rows.replaceChildren(); return; }
    part.rows.replaceChildren(...list.map((r, k) => h('li', { class: 'tape-r' + (t.wallet ? ' is-claim' : '') + (fresh > 0 && k < fresh ? ' is-new' : '') },
      // a claim: its time opens the transaction, then the tokens and the wallet; a burn or an inflow: time, amount, the transaction
      t.wallet && /^0x[0-9a-fA-F]{64}$/.test(r.tx || '') ? h('a', { class: 'tape-a', href: `${ok}/tx/${r.tx}`, target: '_blank', rel: 'noopener noreferrer', text: when(r) })
        : h('span', { class: 'tape-a', text: when(r) }),
      h('span', { class: 'tape-x', text: fmt(r[field], unit) }),
      t.wallet ? address(r.wallet, ok) : address(r.tx, ok, 'tx'))));
    // the rows that arrived enter at the top: the list slides down by them, the new ones fade in (not under reduced motion)
    if (fresh > 0 && !calm() && typeof part.rows.animate === 'function') {
      part.rows.animate([{ transform: `translateY(-${32 * Math.min(fresh, 5)}px)` }, { transform: 'none' }], { duration: 320, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
      part.rows.querySelectorAll('.is-new').forEach(li => li.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 320, easing: 'ease-out' }));
    }
  }

  /** The file as the card reads it at the page's range, and the app it reads it with: at 7D a snapshot-native card reads
   *  the file's half-hourly block, which carries the same names as the daily one; a file with no daily date yet is read
   *  that way at every range, drawn as at 7D. */
  readAt(raw0, also) {
    if (this.entry.form === 'tradingRetention') {
      const doc = peek('var_live'), token = doc?.token, history = doc?.genesis_payout_history;
      const payout_history = history && typeof token?.contract === 'string' && typeof token?.chain === 'string' &&
        token.contract.toLowerCase() === history.contract && token.chain.toLowerCase() === history.chain.toLowerCase()
        ? history.payout_history : null;
      return { file: readGenesisTrading(raw0, { ...token, payout_history }) || {}, app: this.app };
    }
    // `also`: a second file a card reads beside its own, kept under `@<name>`
    const raw = also && raw0 ? { ...raw0, [`@${this.entry.also}`]: also } : raw0;
    const snaps = this.entry.intraday && raw ? snapshotBlock(raw, this.app.G.range) : null;
    if (!snaps) return { file: raw, app: this.app };
    const app = snaps.range !== this.app.G.range ? Object.create(this.app, { G: { value: { ...this.app.G, range: snaps.range } } }) : this.app;
    return { file: { ...snaps.block, as_of: raw.as_of, sources: raw.sources }, app };
  }

  /** What the card draws from `file` in the state `st`, with no side effect: the configuration its controls resolve to,
   *  the controls it offers, its title, and the Cumulative toggle's state. update() draws it; probe() asks it of every
   *  option of every control. */
  compose(file, st, app) {
    const e = this.entry;
    const has = (path, min) => (min > 1 ? (pick(file, path) || []).filter(x => x != null).length >= min : hasValue(pick(file, path)));
    // An option is offered only where choosing it draws something different for what is in view: the venue comparison's
    // choices on the rows of the range, group and size shown (venueOffer), a series of a daily file within the range shown
    // (inWindow); anything else on the file. Judged on the whole file, Fees stayed on Swaps where no fee was known in the
    // range and drew the same chart either way (4 Dec 2026).
    const offer = (path, min, sofar) => {
      const v = e.dots === 'venue' ? venueOffer(file, app.G.range, path, sofar) : undefined;
      if (v !== undefined) return v;
      const w = min > 1 ? undefined : inWindow(file, e, app.G.range, path);
      return w === undefined ? has(path, min) : w;
    };
    const periodOptions = c => periodChoices(c.options, file, app.G.range, refOf(app));
    const choices = (c, cfg) => {
      if (c.choices === 'segment') return segmentOptions(c, cfg);
      if (c.choices === 'sizeWeek') return sizeWeekControl(c, file, cfg);
      const options = (c.choices === 'fdv' ? fdvChoices(file) : pointsChoices(file)).map(o => ({ v: o.v, label: o.label }));
      return { ...c, options, default: options[0]?.v };
    };
    const dyn = (e.controls || []).some(c => c.periods)
      ? { ...e, controls: e.controls.map(c => c.periods ? { ...c, options: periodOptions(c) } : c) }
      : e;
    const res = resolve(dyn, st, offer, choices);
    let cfg = res.cfg;
    if (e.id === 'var.t_points' && file?.points?.final_before_slashing === true) {
      cfg = { ...cfg, figure: { ...cfg.figure, label: 'Final, before slashing' },
        info: 'Variational’s final Omni points total before slashing. The calculator uses this total for the Genesis distribution.' };
    }
    const title = cfg.heat === 'traderSize' ? sizeTitle(cfg) : cfg.title;
    if (cfg.snapshotUntil && !(file.launch || []).some(l => (l.history || []).filter(v => v != null).length >= cfg.snapshotUntil)) cfg = { ...cfg, ...cfg.snapshot };
    // a card that is a cross-section until its file holds enough days of history (`cross`: { path, min, set })
    if (cfg.cross && ((pick(file, cfg.cross.path) || []).length < cfg.cross.min)) cfg = { ...cfg, ...cfg.cross.set };
    if (cfg.dynamic && !cfg.series) cfg = { ...cfg, series: dynamicSeries(cfg, file) };
    // a card whose Cumulative view comes from the file offers it only once that series exists
    return { cfg, shown: res.shown, title, cumLock: !!(e.cumulative && st.cum && has(e.cumulative.col)), cumOff: !!(e.cumulative && !has(e.cumulative.col)) };
  }

  /** The view that configuration draws; none while the file lacks what the card needs (`needs` on the entry). */
  viewOf(cfg, file, st, app, cumOff, plotW) {
    if (cfg.requiresAnnouncement && (!file?.announcement || file.unlock?.status
      || file.unlock?.reserve !== 'first_year_grants_excluding_liquidity_loans' || file.unlock.genesis_unlocked !== 1
      || file.announcement.supply !== 1e9 || file.genesis_share !== 0.32
      || file.announcement.genesis_tokens !== file.announcement.supply * file.genesis_share)) return null;
    if (cfg.needs && pick(file, cfg.needs) == null) return null;
    return (BUILD[cfg.form || 'time'] || buildTime)(cfg, file, { ...st, plotW, ...(cumOff ? { cum: false } : {}) }, app);
  }

  /** The headline a view prints. */
  headlineFor(view, cfg, file, st, app, cumLock, extra) {
    const e = this.entry;
    if (view.type === 'calc') view.headline = calculatorHeadline(calcFigures(view, st));
    let out = view.headline !== undefined ? view.headline : headlineOf(e, cfg, file, app, { cumulative: cumLock, extra });
    const hd = e.headline;
    if (hd && hd.noCum && st.cum && (e.toggles || []).includes('cum') && !view.scattered) out = null;
    // a sum over the range drawn on sampled days is the sum of those days: the label counts them, and there is no
    // preceding window to compare it with
    if (out && view.sampled && hd && RANGE_SUMS.includes(hd.rule)) out = { ...out, label: `${view.sampled} sampled day${view.sampled === 1 ? '' : 's'}`, delta: null };
    return out;
  }

  /** For the page checks (qa/render.mjs): every option of every control the card shows (its own controls, the Interval
   *  and its toggles), each with a signature of the figures choosing it would draw (figuresOf), from the card's own file
   *  and nothing else; the card does not change. A lazy card not drawn yet reads its file without drawing it.
   *  Resolves to [{ key, label, options: [{ v, label, sig }] }]. */
  async probe() {
    const e = this.entry;
    let d = this.drawn;
    if (!d && e.lazy && !this.woken) {
      const [raw, extra, also] = await Promise.all([e.scoped ? loadScope(e.file, this.app.scopeKey()) : load(e.file),
        e.headline && e.headline.denFile ? load(e.headline.denFile) : null, e.also ? load(e.also) : null]);
      if (!raw) return [];
      d = { ...this.readAt(raw, also), extra, plotW: 0 };
    }
    if (!d || !d.file) return [];
    const base = { ...this.st }, now = this.compose(d.file, base, d.app);
    if (now.cfg.form === 'treemap' && !BUILD.treemap) BUILD.treemap = (await import('./treemap.js')).buildTreemap;
    const shown = this.viewOf(now.cfg, d.file, base, d.app, now.cumOff, d.plotW);
    const quotes = this.quoted && d.file.snapshot?.rows?.length ? quoteProbe(d.file.snapshot, base) : [];
    if (!shown) return quotes;
    const sig = patch => {
      try {
        const st = { ...base, ...patch, iso: null };
        const { cfg, cumOff, cumLock } = this.compose(d.file, st, d.app);
        const view = this.viewOf(cfg, d.file, st, d.app, cumOff, d.plotW);
        // a ranked list draws the rows its control keeps (renderRows), so they are what is compared
        const drawn = view && view.type === 'rows' ? { ...view, list: rowsKept(cfg, view.list) } : view;
        return figuresOf(drawn, view ? this.headlineFor(view, cfg, d.file, st, d.app, cumLock && !view.scattered, d.extra) : null);
      } catch (err) { return `error: ${err && err.message}`; }
    };
    const out = now.shown.map(({ ctl, opts }) => ({ key: ctl.key, label: ctl.label, options: opts.map(o => ({ v: o.v, label: o.label, sig: sig({ [ctl.key]: o.v }) })) }));
    const iv = shown.type === 'time' ? shown.interval : null;
    if (iv && iv.offered.length > 1) out.push({ key: INTERVAL.key, label: INTERVAL.label, options: iv.offered.map(g => ({ v: g, label: (INTERVAL.options.find(o => o.v === g) || {}).label || g, sig: sig({ interval: g }) })) });
    togglesOf(e, now.cfg, shown, now.cumLock && !shown.scattered, now.cumOff)
      .forEach(k => out.push({ key: k, label: TOGGLES[k], options: [false, true].map(on => ({ v: on ? '1' : '0', label: on ? 'On' : 'Off', sig: sig({ [k]: on }) })) }));
    return quotes.concat(out);
  }

  sleep() {
    if (this.lazyIo || typeof IntersectionObserver !== 'function') { if (!this.lazyIo) { this.woken = true; this.update(); } return; }
    const [wide, narrow] = this.entry.lazyH || [480, 400];
    this.el.classList.add('is-lazy');
    this.el.style.minHeight = `${window.matchMedia('(max-width: 760px)').matches ? narrow : wide}px`;
    this.lazyIo = new IntersectionObserver(list => {
      if (!list.some(x => x.isIntersecting) || this.dead) return;
      this.lazyIo.disconnect();
      this.woken = true;
      this.update().then(() => { this.el.classList.remove('is-lazy'); this.el.style.minHeight = ''; }).catch(err => console.error(err));
    }, { rootMargin: '100% 0px' });
    this.lazyIo.observe(this.el);
  }

  empty(keepControls, message = 'No data yet') {
    this.el.classList.add('is-empty');
    // a card may stay off the page until its series exists (`hideEmpty`), instead of showing an empty frame; so does every
    // card of a page's live state, which a launch fills from nothing (launch.js): a card appears when it has something true
    this.el.hidden = !!(this.entry.hideEmpty || this.entry.state === 'live');
    this.el.classList.remove('is-stat', 'is-fit');
    this.dropCharts();
    if (!keepControls) this.ctlEl.replaceChildren(...(this.quoted ? [this.quoted.marketControl()] : []));
    this.view = null;
    this.hlEl.replaceChildren(); this.hlEl.hidden = true;
    this.legendEl.replaceChildren(); this.legendEl.hidden = true;
    this.bodyEl.hidden = false;
    this.bodyEl.replaceChildren(h('div', { class: 'nodata', text: message }));
  }

  async set(patch) {
    Object.assign(this.st, patch);
    this.app.onState(this.entry);
    await this.update();
    const id = this.entry.id;
    if (!this.dead && (id === 'ex.venue' || id === 'rt.trend') && this.app.inspector?.selected?.(id)) {
      this.app.inspector.refresh();
    }
  }

  /** The width of the card's plot as drawn, less the value axis's labels; 0 while the card is not laid out. */
  plotWidth() { const w = this.bodyEl.clientWidth; return w > 0 ? Math.max(0, w - 48) : 0; }

  /** A chart of bars over days offers Daily at All only where each bar gets its pixel and a half: when the card's width
   *  changes the offer is read again, and the card drawn again where it changed (a choice it can no longer draw falls
   *  back to the range's own bar). */
  watchWidth(iv) {
    this.ivOffer = iv ? iv.offerAt : null;
    this.ivShown = iv ? iv.offered.join() : '';
    if (!iv || this.ivWatched || typeof ResizeObserver !== 'function') return;
    this.ivWatched = true;
    this.bodyEl.__ivCard = this;
    widths().observe(this.bodyEl);
  }

  onWidth() {
    if (this.dead || !this.ivOffer || !this.view) return;
    const w = this.plotWidth();
    if (w > 0 && this.ivOffer(w).join() !== this.ivShown) this.update();
    else if (w > 0 && w !== this.ivFitW) this.fitControls();
    this.ivFitW = w;
  }

  renderControls(cfg, shown, view) {
    const e = this.entry, st = this.st, out = [];
    if (this.quoted && (st.quoteView === 'market' || st.quoteView === 'history')) out.push(this.quoted.marketControl());
    const control = (ctl, opts, cur, pick) => {
      const compact = ctl.nameOnly || ctl.compact;
      const b = h('button', { class: 'ctl', type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': `${ctl.label}: ${cur.label}` },
        compact ? null : h('span', { class: 'ctl-k', text: ctl.label }),
        compact ? null : ' ', h('span', { class: 'ctl-v', text: ctl.nameOnly ? ctl.label : cur.short ?? cur.label }), icon('chev'));
      b.addEventListener('click', () => menu(b, opts.map(o => ({ label: o.label, value: o.v, kind: 'radio', checked: o.v === cur.v })), it => pick(it.value), { align: 'right' }));
      return b;
    };
    const coverage = COVERAGE[e.coverage];
    const archiveControl = (ctl, opts, cur) => {
      const button = control(ctl, opts, cur, async v => {
        const hadFocus = document.activeElement === button;
        await this.set({ [ctl.key]: v, iso: null });
        if (hadFocus && !this.dead && document.activeElement === document.body) {
          (this.ctlEl.querySelector(`[data-coverage-control="${ctl.key}"]`) || this.ctlEl.querySelector('[data-coverage-control]'))?.focus({ preventScroll: true });
        }
      });
      button.dataset.coverageControl = ctl.key;
      return button;
    };
    if (coverage) {
      const opts = [{ v: null, label: coverage.original }, { v: coverage.view, label: coverage.label }];
      out.push(archiveControl({ key: 'coverageView', label: 'View', nameOnly: e.span === 6 }, opts, opts[Number(!!this.coverageActive)]));
    }
    this.headlineControl = null;
    if (this.file && (e.id === 'fin.waterfall' || e.id === 'fin.table')) {
      const picker = financialPicker(this);
      if (picker) out.push(picker);
    }
    shown.forEach(({ ctl, opts, cur }) => {
      if (ctl.inlineHeadline && !this.coverageActive) {
        if (opts.length > 1 && cur) this.headlineControl = control(ctl, opts, cur, v => this.set({ [ctl.key]: v, iso: null }));
        return;
      }
      if (opts.length > 1 && cur) out.push(this.coverageActive ? archiveControl(ctl, opts, cur) : control(ctl, opts, cur, v => this.set({ [ctl.key]: v, iso: null })));
    });
    // the Interval, after the card's own controls: the intervals this range and this plot can draw, the one drawn chosen
    const iv = view && view.type === 'time' ? view.interval : null;
    if (iv && iv.offered.length > 1) {
      const opts = INTERVAL.options.filter(o => iv.offered.includes(o.v));
      // the interval drawn is the one the address names from now on (paramsOf), before the card is drawn again
      this.ivBtn = control(INTERVAL, opts, opts.find(o => o.v === iv.cur), v => { st.ivNow = v; this.set({ [INTERVAL.key]: v }); });
      this.ivBtn.classList.add('is-iv');
      out.push(this.ivBtn);
    } else this.ivBtn = null;
    togglesOf(this.coverageActive ? cfg : e, cfg, view, this.cumLock, this.cumOff).forEach(key => {
      out.push(h('button', { class: 'ctl tog', type: 'button', 'aria-pressed': String(!!st[key]), text: TOGGLES[key], onclick: () => this.set({ [key]: !st[key], iso: null }) }));
    });
    if (view) {
      // the camera: what Download PNG in the menu does, one press away, on every card drawn as a plot
      if (PLOTTED.includes(view.type) && (this.coverageActive || !st.table)) out.push(h('button', { class: 'icon-btn cam', type: 'button', 'aria-label': `Download PNG: ${this.title()}`, title: 'Download PNG', onclick: () => exportPng(this) }, icon('camera')));
      const more = h('button', { class: 'icon-btn more', type: 'button', 'aria-label': `More: ${this.title()}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon('more'));
      more.addEventListener('click', () => this.openMenu(more));
      out.push(more);
    }
    this.ctlEl.replaceChildren(...out);
    this.fitControls();
    // the title's width is final once the page face is in, which the page waits for before it shows the card
    if (this.ivBtn && document.fonts && !this.fontsFit) { this.fontsFit = true; document.fonts.ready.then(() => this.fitControls()); }
  }

  /** The Interval names its value alone where its name would give the header another row (a half card with a long
   *  title on a desktop: `iv-compact`, as `compactCtl` does); where the rows are as many either way, or on a phone, where
   *  the controls have a row of their own, it keeps its name. */
  fitControls() {
    if (this.dead) return;
    this.el.classList.remove('iv-compact');
    if (!this.ivBtn || !this.ivBtn.isConnected || window.matchMedia('(max-width: 760px)').matches) return;
    const head = this.ctlEl.parentElement, named = head.offsetHeight;
    if (named <= 28 + 4) return;   // one row (components.css .card-head: 28 px)
    this.el.classList.add('iv-compact');
    if (head.offsetHeight >= named) this.el.classList.remove('iv-compact');
  }

  openMenu(anchor) {
    const v = this.view, st = this.st;
    const plotted = PLOTTED.includes(v.type);
    const items = [];
    if (plotted && v.table) items.push({ label: st.table ? 'View as chart' : 'View as table', value: 'table' });
    if (plotted && (this.coverageActive || !st.table)) items.push({ label: 'Download PNG', value: 'png' });
    items.push({ label: 'Copy link', value: 'link' });
    if (!this.coverageActive && v.type === 'time' && !['retention', 'tradingRetention', 'weeklyRetention', 'retentionTrend'].includes(this.entry.form) && this.app.events && this.app.events.length) items.push({ sep: true }, { label: 'Events', value: 'events', kind: 'check', checked: st.events });
    menu(anchor, items, it => {
      if (it.value === 'table') this.set({ table: !st.table });
      else if (it.value === 'events') this.set({ events: !st.events });
      else if (it.value === 'png') exportPng(this);
      else if (it.value === 'link') copyText(this.app.link(this.entry)).then(() => toast('Link copied'));
    }, { align: 'right' });
  }

  renderHeadline(view) {
    const hd = this.headline, was = this.shown;
    this.shown = hd && !hd.text && Number.isFinite(hd.value) ? { value: hd.value, unit: hd.unit } : null;
    const rateEls = this.rates();
    const status = view.status ? h('span', { class: 'hl-l hl-stale', text: view.status }) : null;
    if (!hd && status) { this.hlEl.hidden = false; this.hlEl.replaceChildren(status); return; }
    // a card with figures beside its plot and no headline of its own (the price card: High, Low, Since launch) prints them alone
    if (!hd && rateEls) { this.hlEl.hidden = false; this.hlEl.replaceChildren(' ', rateEls); rateEls.classList.add('is-alone'); return; }
    if (!hd) { this.hlEl.replaceChildren(); this.hlEl.hidden = true; return; }
    this.hlEl.hidden = false;
    // the printed figure carries its unrounded value and unit, for the gate to tell two measures printed alike by chance
    // from one measure printed twice (qa/residency.mjs); a figure given as text carries none
    const num = !hd.text && Number.isFinite(hd.value);
    const value = h('span', { class: 'hl-v', 'data-value': num ? String(hd.value) : null, 'data-unit': num ? hd.unit || null : null }, figure(hd.text || fmt(hd.value, hd.unit, { whole: hd.whole, sign: !!hd.signed })));
    const kids = [value];
    if (hd.delta && Number.isFinite(hd.delta.v)) {
      const d = hd.delta, txt = fmt(d.v, d.unit, { sign: true, smallPP: this.entry.headline?.deltaUnit === 'pp' });
      const dir = /[1-9]/.test(txt) ? (d.v > 0 ? 'up' : 'down') : 'flat';
      const days = rangeDays(this.app.G.range, refOf(this.app));
      kids.push(h('span', { class: `hl-d ${dir}`, title: this.entry.headline?.deltaLabel ? 'Change versus seven days earlier' : Number.isFinite(days) && view.type === 'time' && view.grain !== 'p' && view.grain !== 'wk' ? `Change versus the preceding ${days} days` : 'Change versus the preceding period' },
        dir === 'flat' ? null : icon(dir), h('span', { text: txt })));
    }
    const label = shortLabel(this.entry.id, hd.label, view);
    if (!this.coverageActive && this.headlineControl) kids.push(this.headlineControl);
    else if (label) kids.push(h('span', { class: 'hl-l', text: label }));
    if (hd.label && label !== hd.label) kids.push(h('span', { class: 'sr', text: label ? hd.label.slice(label.length) : hd.label }));
    if (status) kids.push(status);
    if (rateEls) kids.push(rateEls);
    if (hd.also && hd.also.length) kids.push(h('span', { class: 'hl-rates' }, hd.also.map(a => h('span', { class: 'hl-rate' }, h('b', { text: fmt(a.v, a.unit) }), ' ', h('span', { text: a.label })))));
    const e = this.entry;
    // `progress`: a thin bar under the headline, the share the file names (supply burned)
    const prog = e.progress && this.file ? pick(this.file, e.progress) : null;
    if (Number.isFinite(prog)) {
      const fill = h('span', { class: 'hl-fill' });
      fill.style.width = `${Math.max(0, Math.min(1, prog)) * 100}%`;
      kids.push(h('span', { class: 'hl-bar', role: 'img', 'aria-label': `${fmt(prog, 'pct')} of supply` }, fill));
    }
    // a space before the figure, which the flex row does not draw, so a tile's text reads "<title> <figure>"
    if (view.type === 'stat') this.hlEl.replaceChildren(' ', kids[0], h('span', { class: 'hl-sub' }, kids.slice(1)));
    else this.hlEl.replaceChildren(' ', ...kids);
    // a figure that changes in view (a new build, another range) ticks to its new value
    // a figure that changes in view ticks to its new value; on a live page (an event arrived) it fades in once instead
    if (was && this.shown && was.unit === this.shown.unit && was.value !== this.shown.value) {
      if (this.live) { const now = Date.now(); if (!this.faded || now - this.faded > 1000) { this.faded = now; fadeIn(value); } }
      else tick(value, was.value, this.shown.value, hd.unit);
    }
  }

  /** `rates`: small figures beside the headline, each from the file: a figure and what it is (`per day`), or the label
   *  first (`pre`: High $1.19); a change in the up or down colour (`delta`); shown only while another path has a value
   *  (`when`: Since launch once the price tile has its 24-hour change). Null when there is none. */
  rates() {
    const f = this.file, list = (this.entry.rates || []).filter(r => !r.when || (f && pick(f, r.when) != null))
      .map(r => ({ r, v: f ? pick(f, r.path) : null })).filter(x => Number.isFinite(x.v));
    if (!list.length) return null;
    return h('span', { class: 'hl-rates' }, list.map(({ r, v }) => {
      const txt = fmt(v, r.unit, { sign: !!r.delta, whole: !!r.whole }), dir = r.delta && /[1-9]/.test(txt) ? (v > 0 ? ' up' : ' down') : '';
      const fig = h('b', { class: dir ? `hl-d${dir}` : null, text: txt }), lab = h('span', { text: r.label });
      return h('span', { class: 'hl-rate' + (r.pre ? ' is-pre' : '') }, ...(r.pre ? [lab, ' ', fig] : [fig, ' ', lab]));
    }));
  }

  /** The tile's sparkline: its own series (the counter, or the running sum of what it adds up), drawn once per file. */
  renderSpark(file) {
    const e = this.entry, hd = e.headline;
    if (!e.spark || !hd) return;
    const fr = frame(file, e.shape), col = fr && fr.col(hd.col);
    const key = `${file.as_of || ''}|${col ? col.length : 0}`;
    if (!col || key === this.sparkKey) return;
    this.sparkKey = key;
    const vals = (hd.rule === 'sumAll' ? running(col) : col).filter(v => v != null);
    if (this.sparkEl) this.sparkEl.remove();
    this.sparkEl = vals.length > 1 ? sparkline(vals, `sp-${e.id.replace(/\W/g, '-')}`) : null;
    if (this.sparkEl) this.el.append(this.sparkEl);
  }

  renderBody(cfg, view) {
    const st = this.st;
    this.bodyEl.classList.toggle('hm-retention', !!view.firstTrade);
    const chartForm = ['time', 'hbar', 'dots', 'waterfall', 'treemap'].includes(view.type);
    const asTable = st.table && view.table && PLOTTED.includes(view.type);
    this.bodyEl.hidden = view.type === 'stat' || view.type === 'figure';
    if (!chartForm || asTable) this.dropCharts();
    if (view.type === 'funding-cohorts') {
      this.bodyEl.replaceChildren(flowTable(view.list, this.title(), view.period));
      return;
    }
    if (asTable) {
      const t = view.table();
      const cols = t.cols.map((c, i) => ({ label: c.label, num: c.num, cell: r => r[i] }));
      this.bodyEl.replaceChildren(h('div', { class: 'tview', tabindex: '0', style: view.plotH || view.type === 'segmented' || view.type === 'unlock' ? { height: 'auto', minHeight: '0', flex: '0 0 auto' } : null }, renderTable({ cols, rows: t.rows, caption: this.title() })));
      return;
    }
    if (chartForm) {
      if (!this.chart) {
        const plot = h('div', { class: 'plot' });
        this.bodyEl.replaceChildren(plot);
        this.chart = new Chart(plot, { label: `${this.title()}. Use the arrow keys to read values.`, onHover: this.onHover || null });
      }
      // category plots have a natural height; a short one keeps it, a long one may grow with its row
      const marks = view.type === 'time' ? (view.series || []).filter(series => series.mark !== 'marker') : [];
      this.chart.host.classList.toggle('arc-single', !view.plotH && !view.candles && !view.pane &&
        marks.length === 1 && marks[0].mark === 'line');
      const s = this.chart.host.style;
      s.minHeight = view.plotH ? `${view.plotH}px` : '';
      s.flex = view.plotH && view.fit !== false && (view.fit || view.type === 'dots' || view.type === 'waterfall') ? '0 0 auto' : '';
      s.height = s.flex ? `${view.plotH}px` : '';
      // a live event redraws at once: no transition for a bar that has only grown; the line's last point pulses once
      // when it has moved
      const unitLabel = shortUnit(this.entry.id, view);
      this.chart.render(unitLabel === view.unitLabel ? view : { ...view, unitLabel }, !!this.live);
      const end = view.type === 'time' ? lastPoint(view) : null;
      if (this.live && end && this.lastEnd && (end.v !== this.lastEnd.v || end.i !== this.lastEnd.i)) this.chart.pulse();
      this.lastEnd = end;
      this.renderPager(view);
      return;
    }
    if (view.type === 'multiples') {
      const made = view.panels.map(p => {
        const plot = h('div', { class: 'plot' });
        const key = h('span', { class: 'lg-key line' }); key.style.background = colorOf(p.color);
        return { p, plot, node: h('div', { class: 'panel' }, h('h3', { class: 'panel-title' }, key, h('span', { text: p.title })), plot) };
      });
      this.bodyEl.replaceChildren(h('div', { class: 'panels is-quad' + (made.length === 2 ? ' is-two' : '') }, made.map(x => x.node)));
      this.charts = made.map(x => {
        const c = new Chart(x.plot, { small: true, label: `${this.title()}, ${x.p.title}. Use the arrow keys to read values.`, onHover: (i, src) => this.linkHover(i, src) });
        c.title = x.p.title;
        c.render(x.p.model);
        return c;
      });
    } else if (view.type === 'segmented') {
      const bar = h('div', { class: 'segbar', role: 'img', 'aria-label': view.segs.map(s => `${s.label} ${fmt(s.pct, 'pct')}`).join(', ') },
        view.segs.filter(s => s.pct > 0).map(s => {
          const c = colorOf(s.color);
          return h('div', { class: 'seg-b', tabindex: '0', title: `${s.label}, ${fmt(s.pct, 'pct')}`, style: { flex: `${s.pct} 1 0`, background: c, color: ink(c) } },
            s.pct >= 0.06 && !view.shares ? h('span', { text: fmt(s.pct, 'pct', { axis: true }) }) : null);
        }));
      this.bodyEl.replaceChildren(h('div', { class: 'segwrap' }, view.asOf ? h('div', { class: 'seg-asof', text: view.asOf }) : null, bar));
    } else if (view.type === 'timeline') {
      this.bodyEl.replaceChildren(h('ol', { class: 'tge-list' }, view.rows.map(({ key, label, at }) =>
        h('li', { class: key === 'tge' ? 'tge-main' : '' },
          h('time', { datetime: at, text: fmtDay(at) }),
          h('span', { class: 'tge-event', text: label }),
          at.includes('T') ? h('span', { class: 'tge-hour', text: fmtTime(at) }) : null))));
    } else if (view.type === 'calc') {
      this.renderCalc(view);
    } else if (view.type === 'unlock') {
      this.bodyEl.replaceChildren(unlockChart(view));
    } else if (view.type === 'size-weekly') {
      this.bodyEl.replaceChildren(sizeWeekly(view, this.title()));
    } else if (view.type === 'heatmap') {
      this.bodyEl.replaceChildren(...(view.heat === 'funding' ? fundingHeat(view, this.title()) : heatTable(view, this.title(), this.bodyEl)));
    } else if (view.type === 'statement') {
      this.bodyEl.replaceChildren(statementTable(view, this.title()));
    } else if (view.type === 'rows') {
      this.renderRows(cfg, view);
    } else if (view.type === 'days') {
      this.renderDays(view);
    } else if (view.type === 'notice') {
      this.bodyEl.replaceChildren(h('div', { class: 'card-notice', text: view.message }));
    } else {
      this.bodyEl.replaceChildren();
    }
  }

  // Show all beneath a plot whose rows are cut to the first few (`showFirst`); pressing it redraws the card at its new height
  renderPager(view) {
    if (!view.pager) { if (this.pagerEl) this.pagerEl.remove(); return; }
    if (!this.pagerEl) {
      this.pagerBtn = h('button', { class: 'ctl', type: 'button', onclick: () => this.set({ all: !this.st.all }) });
      this.pagerEl = h('div', { class: 'pager' }, this.pagerBtn);
    }
    this.pagerBtn.textContent = view.pager.all ? 'Show fewer' : (view.pager.expand || 'Show all');
    this.pagerBtn.setAttribute('aria-expanded', String(view.pager.all));
    if (this.pagerEl.parentNode !== this.bodyEl) this.bodyEl.append(this.pagerEl);
  }

  // The calculator's body: the reader's points (and an FDV or a points total of their own when Custom is chosen), then
  // what the points are worth. Typing changes the figures in place; nothing else on the card moves.
  renderCalc(view) {
    const st = this.st;
    const outputs = ['Estimated VAR', 'Estimated USD'].map(label =>
      h('div', { class: 'calc-o' }, h('span', { class: 'calc-k', text: label }), h('span', { class: 'calc-v' })));
    const inputs = new Map();
    const show = () => {
      const f = calcFigures(view, st);
      const errors = { balance: 'Exceeds total points', slashed: 'Exceeds your points', minimum: 'At least 1 point required' };
      for (const [key, { input, echo }] of inputs) {
        const amount = parseAmount(input.value);
        const minimum = key === 'ptsIn' ? 1 : key === 'fdvIn' ? Number.MIN_VALUE : 0;
        const error = input.value.trim() && (amount == null || amount < minimum)
          ? (key === 'ptsIn' ? 'Enter at least 1 point' : 'Use 1,500 or 1.5M')
          : key === f.error || (f.error === 'minimum' && key === 'balance') ? errors[f.error] : '';
        input.setAttribute('aria-invalid', String(!!error));
        echo.textContent = error || (amount != null && /[kmbt]/i.test(input.value)
          ? (key === 'fdvIn' ? '$' : '') + amount.toLocaleString('en-US', { maximumSignificantDigits: 17 }) : '');
      }
      [f.tokens, f.value].forEach((v, i) => {
        const out = outputs[i].lastElementChild;
        const result = v == null ? '—' : i ? fmt(v, 'price')
          : v > 0 && v < 1 ? v.toLocaleString('en-US', { maximumSignificantDigits: 4 })
          : fmt(v, v >= 1e6 ? 'tokens' : 'count');
        out.replaceChildren(...figure(result));
        out.classList.toggle('is-none', v == null);
      });
      const was = this.headline;
      this.headline = calculatorHeadline(f);
      if (was?.value !== f.pp || was?.label !== this.headline.label) this.renderHeadline(view);
    };
    const field = (label, key, hint) => {
      const echo = h('span', { class: 'calc-k calc-echo', 'aria-live': 'polite' });
      const input = h('input', { class: 'calc-in', type: 'text', inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false',
        'aria-label': label, placeholder: hint, value: st[key] || '', maxlength: 30,
        'data-calc': key, oninput: () => { st[key] = input.value; show(); } });
      inputs.set(key, { input, echo });
      return h('label', { class: 'calc-f' }, h('span', { class: 'calc-k', text: label }), input, echo);
    };
    const fields = [field('Your points', 'balance', 'Enter points'), field('Points slashed', 'slashed', '0')];
    if (view.customFdv) fields.push(field('FDV, USD', 'fdvIn', 'FDV'));
    if (view.customPoints) fields.push(field('Total before slashing', 'ptsIn', 'Points'));
    this.bodyEl.replaceChildren(h('div', { class: 'calc' }, h('div', { class: 'calc-fs' }, fields),
      h('div', { class: 'calc-results', 'aria-live': 'polite' }, outputs)));
    show();
  }

  renderRows(cfg, view) {
    const st = this.st;
    // `rowsWhere`: the rows a control keeps (Holding, Exited); `sortable`: a column marked `sort` orders the rows
    let list = rowsKept(cfg, view.list);
    if (cfg.sortable && st.sort) {
      const k = st.sort.key, d = st.sort.dir;
      list = [...list].sort((a, b) => ((a[k] ?? -Infinity) - (b[k] ?? -Infinity)) * d);
    }
    view = { ...view, list };
    const n = view.list.length, size = cfg.showFirst ? (st.all ? n : cfg.showFirst) : cfg.pageSize || 10;
    const pages = Math.max(1, Math.ceil(n / size));
    st.page = Math.min(st.page || 0, pages - 1);
    const from = st.page * size;
    const cols = cfg.columns.map(c => ({
      key: c.field, sortable: !!(cfg.sortable && c.sort),
      label: c.label, num: c.num, cls: (c.kind === 'address' ? 'c-addr' : c.kind === 'rank' ? 'c-rank' : c.kind === 'split' ? 'c-split' : '') + (c.wide ? ' c-wide' : ''),
      cell: r => {
        const v = r.row[c.field];
        if (c.kind === 'rank') return String(r.i + 1);
        if (c.kind === 'split') return v == null ? '—' : split(v, c.colorsBy || {}, c.labels || {});
        if (c.kind === 'address') {
          const a = address(v, c.explorer ? pick(this.file, c.explorer) : null), what = c.note && r.row[c.note];
          return what ? h('span', { class: 'addr-n' }, a, h('span', { class: 'addr-w', text: String(what) })) : a;
        }
        if (c.signed) return fmt(v, c.unit, { sign: true });
        if (c.kind === 'date') return v ? fmtDate(String(v).slice(0, 10)) : '—';
        if (c.kind === 'bare') return bare(v);
        if (c.kind === 'text') {
          const t = Array.isArray(v) ? v.join(', ') : v == null ? '—' : String(v);
          // `sub`: a second line under the name (the pair under its exchange)
          return c.sub && r.row[c.sub] ? h('span', { class: 'cell-two' }, h('span', { text: t }), h('span', { class: 'cell-sub', text: String(r.row[c.sub]) })) : t;
        }
        // a share with its inline bar (the volume by exchange table)
        if (c.kind === 'share') { const bar = h('span', { class: 'cell-bar', 'aria-hidden': 'true' }, h('span', { class: 'cell-fill' })); bar.firstChild.style.width = `${Math.max(0, Math.min(1, v || 0)) * 100}%`; return h('span', { class: 'cell-share' }, bar, h('span', { text: fmt(v, 'pct') })); }
        return fmt(v, c.unit);
      },
    }));
    const rows = view.list.slice(from, from + size).map((row, k) => ({ row, i: from + k }));
    // `mark` names a field whose row is set apart (Omni's row among the venues)
    const rowClass = cfg.mark ? r => (r.row[cfg.mark] === true ? 'is-self' : '') : null;
    const pager = cfg.showFirst ? (n > cfg.showFirst ? h('div', { class: 'pager' },
      h('button', { class: 'ctl', type: 'button', text: st.all ? 'Show fewer' : 'Show all', onclick: () => { st.all = !st.all; this.renderRows(cfg, view); } })) : null)
      : n > size ? h('div', { class: 'pager' },
      h('span', { class: 'pager-t', text: `${fmt(from + 1, 'count')}–${fmt(Math.min(n, from + size), 'count')} of ${fmt(n, 'count')}` }),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Previous page', disabled: st.page === 0, onclick: () => { st.page--; this.renderRows(cfg, view); } }, icon('prev')),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Next page', disabled: st.page >= pages - 1, onclick: () => { st.page++; this.renderRows(cfg, view); } }, icon('next'))) : null;
    // a list that fits one page has no pager (replaceChildren would print a null as text)
    const onSort = cfg.sortable ? key => { st.sort = st.sort && st.sort.key === key ? { key, dir: -st.sort.dir } : { key, dir: -1 }; st.page = 0; this.renderRows(cfg, this.view); } : null;
    const sort = cfg.sortable ? st.sort || { key: (cfg.columns.find(c => c.sort) || {}).field, dir: -1 } : null;
    const onRow = cfg.opens === 'wallet' && this.app.openWallet ? r => this.app.openWallet(r.row.address) : null;
    this.bodyEl.replaceChildren(...[h('div', { class: 'tscroll' }, renderTable({ cols, rows, caption: this.title(), rowClass, sort, onSort, onRow })), pager].filter(Boolean));
  }

  renderLegend(view) {
    const items = view.legend || [];
    if (!items.length || (this.st.table && !this.coverageActive)) { this.legendEl.replaceChildren(); this.legendEl.hidden = true; return; }
    this.legendEl.hidden = false;
    this.legendEl.replaceChildren(...items.map(l => {
      const key = h('span', { class: `lg-key ${l.key}` });
      const c = colorOf(l.color);
      if (l.key === 'ring') key.style.borderColor = c; else key.style.background = c;
      if (l.opacity) key.style.opacity = String(l.opacity);
      if (l.fixed) return h('span', { class: 'lg' }, key, h('span', { text: l.label }), l.value ? h('span', { class: 'lg-v', text: l.value }) : null);
      const off = view.iso && view.iso !== l.id;
      return h('button', {
        class: 'lg' + (off ? ' is-off' : ''), type: 'button', 'aria-pressed': String(view.iso === l.id),
        title: view.iso === l.id ? 'Show all series' : 'Show only this series',
        onclick: () => { this.st.iso = view.iso === l.id ? null : l.id; this.update(); },
      }, key, h('span', { text: l.label }));
    }));
  }

  dropCharts() {
    if (this.chart) { this.chart.dispose(); this.chart = null; }
    this.charts.forEach(c => c.dispose());
    this.charts = [];
  }

  // one crosshair across the panels of a small-multiples card, matched by date
  linkHover(i, src) {
    const key = i >= 0 && src.model.x[i] ? src.model.x[i].key : null;
    this.charts.forEach(c => {
      if (c === src) return;
      const j = key ? c.model.x.findIndex(p => p.key === key) : -1;
      if (j < 0) c.hide(); else c.setHover(j, null, null, false, true);
    });
  }

  flash() {
    this.el.classList.add('is-target');
    setTimeout(() => this.el.classList.remove('is-target'), 1600);
  }

  hold() { this.el.classList.add('is-loading'); }

  dispose() {
    this.dead = true;
    this.quoted?.dispose();
    clearTimeout(this.tradingExpiry);
    if (this.lazyIo) this.lazyIo.disconnect();
    if (this.ivWatched) widths().unobserve(this.bodyEl);
    this.dropCharts();
  }
}

// one observer of the plots' widths for every card that offers an Interval (Card.watchWidth)
let widthObserver = null;
const widths = () => widthObserver || (widthObserver = new ResizeObserver(list => list.forEach(x => { const c = x.target.__ivCard; if (c) c.onWidth(); })));

// Ink on a coloured cell: white or the page navy, whichever contrasts more (WCAG luminance; they cross at 0.183,
// where each gives 4.5:1).
const lin = v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const lum = c => [1, 3, 5].map(i => lin(parseInt(c.slice(i, i + 2), 16) / 255)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
const ink = c => (lum(c) > 0.183 ? '#010612' : '#fff');

// ---------- the figure ----------
// A figure is one colour: sign, digits and suffix alike. A unit that is a word (bps, pp) is set smaller, in the same
// tone, so it reads as a unit rather than a second word of the figure; the text is unchanged.
const FIG = /^(.*?\d)(\u00a0(?:bps|pp|[A-Z0-9$]{2,12}))$/;
export function figure(text) {
  const m = FIG.exec(text);
  return m ? [m[1], h('span', { class: 'hl-u is-word', text: m[2] })] : [text];
}
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const onScreen = el => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < window.innerHeight && !el.closest('.is-held, [hidden]'); };
/** A figure ticks from its old value to its new one over --t-slow on the page's curve. Its box keeps the wider of the
 *  two widths while it moves, so nothing beside it shifts until the last frame. */
// the last value of a time chart's first visible line, to tell whether a live redraw moved it
function lastPoint(view) {
  const s = (view.series || []).find(x => !x.hidden && x.mark === 'line');
  if (!s) return null;
  for (let i = s.values.length - 1; i >= 0; i--) if (s.values[i] != null) return { i: view.x.length - i, v: s.values[i] };
  return null;
}

/** A figure a live event changed fades in once, briefly; not under reduced motion. */
export function fadeIn(el) {
  if (calm() || !el || typeof el.animate !== 'function') return;
  el.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 480, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
}
export function tick(el, from, to, unit) {
  if (calm() || !onScreen(el)) return;
  const t = theme(), final = el.textContent, round = unit === 'count';
  const at = v => figure(fmt(round ? Math.round(v) : v, unit));
  const w1 = el.getBoundingClientRect().width;
  el.replaceChildren(...at(from));
  el.style.minWidth = `${Math.ceil(Math.max(w1, el.getBoundingClientRect().width))}px`;
  const t0 = performance.now();
  const step = now => {
    if (!el.isConnected) return;
    const k = Math.min(1, (now - t0) / t.slow);
    if (k >= 1) { el.replaceChildren(...figure(final)); el.style.minWidth = ''; return; }
    el.replaceChildren(...at(from + (to - from) * t.ease(k)));
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
const SVG = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs) => { const e = document.createElementNS(SVG, tag); Object.entries(attrs || {}).forEach(([k, v]) => e.setAttribute(k, v)); return e; };
/** A faint sparkline along a tile's bottom edge, inside its bottom padding: no axes, the primary blue, a faint wash. */
function sparkline(vals, id) {
  const n = 120, k = Math.max(1, Math.ceil(vals.length / n));
  const pts = vals.filter((_, i) => i % k === 0 || i === vals.length - 1);
  const lo = Math.min(...pts), hi = Math.max(...pts), W = 100, H = 14, top = 3;
  const xy = pts.map((v, i) => [(i / (pts.length - 1)) * W, hi === lo ? H / 2 : top + (1 - (v - lo) / (hi - lo)) * (H - top - 1)]);
  const d = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(2)} ${y.toFixed(2)}`).join('');
  const blue = colorOf('blue');
  const root = svg('svg', { class: 'spark', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true', focusable: 'false' });
  const grad = svg('linearGradient', { id, x1: '0', y1: '0', x2: '0', y2: '1' });
  grad.append(svg('stop', { offset: '0', 'stop-color': blue, 'stop-opacity': '0.10' }), svg('stop', { offset: '1', 'stop-color': blue, 'stop-opacity': '0' }));
  const defs = svg('defs'); defs.append(grad);
  root.append(defs, svg('path', { d: `${d}L${W} ${H}L0 ${H}Z`, fill: `url(#${id})`, stroke: 'none' }),
    svg('path', { d, fill: 'none', stroke: blue, 'stroke-opacity': '0.5', 'stroke-width': '1.25', 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
  return root;
}

// A wallet or pool address: shortened, linking to Arbiscan when it is a well-formed address.
// One row's own segmented bar (where a wallet's claim is): the shares of `v` by key, in the colours the entry names, in
// their order; the title reads each part.
function split(v, colors, labels) {
  const parts = Object.keys(colors).map(k => [k, v && Number.isFinite(v[k]) ? v[k] : 0]).filter(([, x]) => x > 0);
  const said = parts.map(([k, x]) => `${labels[k] || k} ${fmt(x, 'pct')}`).join(', ');
  const bar = h('span', { class: 'split', role: 'img', 'aria-label': said || 'None', title: said });
  parts.forEach(([k, x]) => { const c = h('span', { class: 'split-p' }); c.style.flex = `${x} 1 0`; c.style.background = colorOf(colors[k]); bar.append(c); });
  return bar;
}

// an address, shortened, linking to the explorer the file names (`explorer` on the column: the token's chain), Arbiscan
// otherwise; a transaction the same way (`kind`)
const EXPLORER = /^https:\/\/[a-z0-9.-]+$/;
function address(v, explorer, kind = 'address') {
  const s = String(v || '');
  const short = s.length > 14 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
  const ok = kind === 'tx' ? /^0x[0-9a-fA-F]{64}$/.test(s) : /^0x[0-9a-fA-F]{40}$/.test(s);
  if (!ok) return h('span', { class: 'addr', text: short || '—' });
  const base = typeof explorer === 'string' && EXPLORER.test(explorer) ? explorer : 'https://arbiscan.io';
  return h('a', { class: 'addr', href: `${base}/${kind}/${s}`, target: '_blank', rel: 'noopener noreferrer', title: s, text: short });
}

// The unlock line: a label column (allocation and share) and a track per row over the documented horizon.
function unlockChart(view) {
  const pctOf = m => `${(m / view.months) * 100}%`;
  const rows = view.rows.map(r => {
    const c = colorOf(r.color);
    const track = h('div', { class: 'ul-t' }, r.segs.map(sg => h('div', {
      class: 'ul-b' + (sg.locked ? ' is-locked' : sg.fade ? ' is-fade' : ''), title: `${r.label}, ${r.note}`,
      style: { left: pctOf(sg.a), width: pctOf(sg.b - sg.a), background: sg.locked ? 'var(--fill)' : sg.fade ? `linear-gradient(90deg, ${c}, ${c}00)` : c, color: sg.fade || sg.locked ? 'var(--text)' : ink(c) },
    }, h('span', { text: sg.text }))), r.free ? h('span', { class: 'ul-free', style: { borderColor: c }, title: r.note, text: r.free }) : null);
    return h('div', { class: 'ul-r' }, h('div', { class: 'ul-l' }, h('span', { class: 'ul-n', text: r.label }), h('span', { class: 'ul-p', text: fmt(r.pct, 'pct', { axis: true }) })), track);
  });
  const axis = h('div', { class: 'ul-ax', 'aria-hidden': 'true' }, h('div', { class: 'ul-l' }), h('div', { class: 'ul-ticks' },
    view.ticks.map((t, i) => h('span', { class: 'ul-tick' + (i === 0 ? ' is-first' : i === view.ticks.length - 1 ? ' is-last' : ''), style: { left: pctOf(t.m) }, text: t.label }))));
  return h('div', { class: 'ul', role: 'img', 'aria-label': view.rows.map(r => `${r.label} ${fmt(r.pct, 'pct')}: ${r.note || ''}`).join('. ') }, rows, view.ticks.length ? axis : null);
}

function statementDelta(value,prior,unit) {
  if(!Number.isFinite(value)||!Number.isFinite(prior))return null;
  const diff=value-prior;
  if(unit==='bare')return {v:diff,label:(diff>0?'+':'')+diff.toFixed(2)+' bps'};
  const v=unit==='pct'||prior<=0 ? diff : diff/prior;
  return {v,label:fmt(v,unit==='pct'?'pp':prior<=0?'usd':'pct',{sign:true})};
}
function deltaNode(d) {
  if(!d)return null;
  const dir=!/[1-9]/.test(d.label)?'':d.v>0?'up':'down';
  return h('span',{class:'delta '+dir,text:d.label});
}
function statementTable(view, caption) {
  if(view.grouped)return calendarTable(view,caption);
  const order = view.cols.map((_,i)=>i);
  if (matchMedia('(max-width:760px)').matches) order.splice(2,0,...order.splice(0,2));
  const head = h('tr', null, h('th', { scope: 'col', class: 'st-l' }),
    order.map(i=>[view.cols[i],i]).map(([c,i]) => h('th', { scope: 'col', class: 'num' + (i===view.activePeriod ? ' selected-report':'') + (i < 2 ? ' st-s' : '') + (i === 1 ? ' st-e' : '') },
      c.href ? h('a', { href: c.href, target: '_blank', rel: 'noopener noreferrer', text: c.label }) : c.label)));
  const body = view.rows.map(r => h('tr', { class: (r.strong ? 'is-strong' : '') + (r.rule ? ' is-rule' : '') },
    h('th', { scope: 'row', class: 'st-l', text: r.label }),
    order.map(i=>[r.cells[i],i]).map(([v,i]) => h('td', { class: 'num' + (i===view.activePeriod ? ' selected-report':'') + (i < 2 ? ' st-s' : '') + (i === 1 ? ' st-e' : '') }, v, deltaNode(r.deltas[i])))));
  const container = h('div', { class: 'tscroll hscroll' }, h('table', { class: 'tbl st' }, h('caption', { class: 'sr', text: caption }), h('thead', null, head), h('tbody', null, body)));
  requestAnimationFrame(()=>{
   const cell=container.querySelector('thead .selected-report'),first=container.querySelector('.st-l');
   if(!cell||!first)return;
   const x=cell.getBoundingClientRect().x - container.getBoundingClientRect().x;
   if(x+cell.offsetWidth>container.clientWidth||x<first.offsetWidth-1)
     container.scrollLeft+=x-first.offsetWidth;
  });
  return container;
}

// Diverging colour for a rate: the card's faint neutral at zero, towards blue for longs paying and coral for shorts
// paying, in proportion to the rate up to the cap and full strength beyond it. Both ends are the palette's tokens, a blue and orange pair that stays apart
// for the common colour-vision deficiencies.
const mixHex = (a, b, t) => '#' + [1, 3, 5].map(i => Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - t) + parseInt(b.slice(i, i + 2), 16) * t).toString(16).padStart(2, '0')).join('');
function rateColor(v, cap) {
  const t = theme(), zero = mixHex(t.card, t.text, 0.1);
  const k = Math.min(1, Math.abs(v) / cap);
  return mixHex(zero, v >= 0 ? colorOf('blue') : colorOf('coral'), k);
}
function fundingHeat(view, caption) {
  const n=view.cols.length,last=n+view.summary.length-1;
  const reading=v=>v==null?'—':rate2(v);
  // The direction in “Shorts pay” already encodes the sign. Keep signed
  // rates in the neutral Long and Short columns and the colour scale.
  const amount=v=>reading(v==null?null:Math.abs(v));
  const swapLabel=(side,v)=>side==='long'?(v>0?'Longs pay':v<0?'Longs receive':'Long'):(v>0?'Shorts receive':v<0?'Shorts pay':'Short');
  const summaryClock=c=>c.key==='avg7d'?view.avgThrough:view.observedThrough;
  const summaryTitle=c=>c.title+(summaryClock(c)?`, ${fmtStamp(summaryClock(c))}`:' unavailable');
  const summaryClass=i=>'fh-x'+(i===0&&view.summary.length>1?' fh-x-prev':'');
  const dated=(label,clock)=>label+(clock?`, ${fmtStamp(clock)}`:' unavailable');
  const perpSummary=r=>[
    [r.avg7d,'7D avg',view.avgThrough],
    [r.latest,'Latest',view.observedThrough],
  ];
  const summaryLabel=(r,c)=>view.swap?`${r.label}, ${c.title}, ${reading(r[c.key])}`:
    `${r.label}, ${perpSummary(r).map(([v,label,clock])=>`${dated(label,clock)}, ${v==null?'no reading':reading(v)}`).join(', ')}`;
  const cellLabel=(r,c,i)=>view.swap?`${r.label}, ${c.label}, ${swapLabel('long',r.sides.long[i])} ${amount(r.sides.long[i])}, ${swapLabel('short',r.sides.short[i])} ${amount(r.sides.short[i])}`:
    `${r.label}, ${c.label}, ${r.cells[i]==null?'no reading':rate2(r.cells[i])}`;
  // Label the time columns sparsely. The summary columns remain pinned to the right.
  const every=Math.max(1,Math.ceil(n/8));
  const head=h('tr',null,h('th',{scope:'col',class:'fh-l'},h('span',{class:'sr',text:'Market'})),
    view.cols.map((c,i)=>h('th',{scope:'col',class:'fh-c','aria-label':c.label},
      (i%every===0&&n-1-i>=every)||i===n-1?h('span',{class:'fh-t'+(i===n-1&&n>1?' is-last':''),text:c.tick}):null)),
    view.summary.map((c,i)=>h('th',{scope:'col',class:summaryClass(i),title:summaryTitle(c),'aria-label':c.title},h('span',{text:c.label}))));
  const body=view.rows.map((r,ri)=>h('tr',null,h('th',{scope:'row',class:'fh-l',text:r.label}),
    r.cells.map((v,i)=>h('td',{
      class:'fh-c'+(v==null?' is-none':''),tabindex:ri===0&&i===n-1?'0':'-1','data-r':String(ri),'data-c':String(i),'data-cell':'',
      'aria-label':cellLabel(r,view.cols[i],i),
    },v==null?null:h('span',{class:'fh-v',style:{background:rateColor(v,view.cap)}}))),
    view.summary.map((c,i)=>h('td',{class:summaryClass(i),tabindex:ri===0&&n===0&&i===0?'0':'-1','data-r':String(ri),'data-c':String(n+i),
      'aria-label':summaryLabel(r,c),text:reading(r[c.key])}))));
  const width=`calc(var(--fh-market) + ${view.summary.length} * var(--fh-summary) + ${n*7}px)`;
  const table=h('div',{class:'tscroll hscroll fh-wrap'},h('table',{class:'tbl fh',role:'grid',style:{minWidth:width}},
    h('caption',{class:'sr',text:caption}),h('thead',null,head),h('tbody',null,body)));
  const tip=h('div',{class:'tip fh-tip',role:'status'});
  const box=h('div',{class:'fh-box'},table,tip);
  const item=(v,label,mark)=>{
    const key=h('span',{class:'tip-key sq'});
    if(v==null||!mark)key.style.visibility='hidden';else key.style.background=rateColor(v,view.cap);
    return h('div',{class:'tip-row'},key,h('span',{class:'tip-v',text:view.swap?amount(v):reading(v)}),h('span',{class:'tip-n',text:label}));
  };
  const show=td=>{
    const ri=+td.dataset.r,ci=+td.dataset.c,r=view.rows[ri],history=ci<n;
    const summary=history?null:view.summary[ci-n];
    const clock=view.avgThrough||view.observedThrough;
    const heading=history?view.cols[ci].label:view.swap?summaryTitle(summary):r.label+(clock?`, ${fmtStamp(clock)}`:'');
    let items,detail=null;
    if(view.swap){
      const long=history?r.sides.long[ci]:r.latestLong,short=history?r.sides.short[ci]:r.latestShort;
      items=[item(long,swapLabel('long',long),view.side==='long'),item(short,swapLabel('short',short),view.side==='short')];
      detail=r.label;
    }else if(history){
      items=[item(r.cells[ci],r.label,true)];
    }else{
      items=perpSummary(r).map(([v,label])=>item(v,label,false));
      if(r.avg7dCount!=null&&r.avg7dCount<336)detail=`${r.avg7dCount} of 336 half-hour readings`;
    }
    tip.replaceChildren(h('div',{class:'tip-d',text:heading}),h('div',{class:'tip-rows'},items));
    if(detail)tip.append(h('div',{class:'fh-tip-detail',text:detail}));
    const b=box.getBoundingClientRect(),c=td.getBoundingClientRect(),tw=tip.offsetWidth,th=tip.offsetHeight;
    let left=c.right-b.left+10;
    if(left+tw>b.width)left=c.left-b.left-10-tw;
    left=Math.max(0,Math.min(left,b.width-tw));
    const top=Math.max(0,Math.min(c.top-b.top+c.height/2-th/2,b.height-th));
    tip.style.transform=`translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    tip.style.opacity='1';
  };
  const hide=()=>{tip.style.opacity='0';};
  const cellOf=e=>e.target?.closest?.('td[data-c]')||null;
  table.addEventListener('mouseover',e=>{const td=cellOf(e);if(td)show(td);else hide();});
  table.addEventListener('click',e=>{const td=cellOf(e);if(td)show(td);else hide();});
  table.addEventListener('mouseleave',()=>{if(!table.contains(document.activeElement))hide();});
  table.addEventListener('focusin',e=>{const td=cellOf(e);if(td)show(td);});
  table.addEventListener('focusout',e=>{if(!table.contains(e.relatedTarget))hide();});
  table.addEventListener('scroll',()=>{
    updateLabels();
    const focus=document.activeElement;
    if(focus&&table.contains(focus)&&focus.matches('td[data-c]'))show(focus);else hide();
  },{passive:true});
  table.addEventListener('keydown',e=>{
    const td=cellOf(e);
    if(!td)return;
    let ri=+td.dataset.r,ci=+td.dataset.c;
    if(e.key==='ArrowRight')ci++;else if(e.key==='ArrowLeft')ci--;else if(e.key==='ArrowDown')ri++;else if(e.key==='ArrowUp')ri--;
    else if(e.key==='Home')ci=0;else if(e.key==='End')ci=last;else if(e.key==='Escape'){hide();return;}else return;
    e.preventDefault();
    const next=table.querySelector(`td[data-r="${Math.max(0,Math.min(view.rows.length-1,ri))}"][data-c="${Math.max(0,Math.min(last,ci))}"]`);
    if(!next)return;
    table.querySelector('td[tabindex="0"]')?.setAttribute('tabindex','-1');
    next.tabIndex=0;next.focus({preventScroll:true});next.scrollIntoView({block:'nearest',inline:'nearest'});show(next);
  });
  // the scale: from the cap below zero to the cap above it, the colours the cells use
  const stops = [-1, -0.5, -0.25, 0, 0.25, 0.5, 1].map(k => `${rateColor(k * view.cap, view.cap)} ${((k + 1) / 2) * 100}%`).join(', ');
  const pct = `${Math.round(view.cap * 100)}%`;
  const scale = h('div', { class: 'fh-scale', 'aria-hidden': 'true' },
    h('span', { class: 'fh-k', text: `\u2212${pct} or less` }), h('span', { class: 'fh-bar', style: { background: `linear-gradient(90deg, ${stops})` } }),
    h('span', { class: 'fh-k', text: `${pct} or more` }));
  // The pinned summary and market columns must never obscure part of a date.
  function updateLabels(){
    if(!table.isConnected||!table.clientWidth)return;
    const market=table.querySelector('thead .fh-l')?.getBoundingClientRect();
    const summary=table.querySelector('thead .fh-x')?.getBoundingClientRect();
    if(!market||!summary)return;
    const bounds=table.getBoundingClientRect();
    const min=Math.max(bounds.left,market.right),max=Math.min(bounds.right,summary.left);
    let left=max+8;
    [...table.querySelectorAll('.fh-t')].reverse().forEach(t=>{
      const r=t.getBoundingClientRect();
      const visible=r.left>=min-0.5&&r.right<=max+0.5&&r.right+8<=left;
      t.style.visibility=visible?'':'hidden';
      if(visible)left=r.left;
    });
  }
  requestAnimationFrame(()=>{
    table.scrollLeft=table.scrollWidth;
    updateLabels();
  });
  const resize=new ResizeObserver(()=>{
    if(!table.isConnected){resize.disconnect();return;}
    updateLabels();
  });
  resize.observe(table);
  return [box, scale];
}
// an annualised rate to two decimals, with the page's minus sign
const rate2=v=>{
  const percent=Math.abs(v*100);
  const magnitude=percent===0||percent>=0.005?percent.toFixed(2):percent>=0.00005?percent.toFixed(4):percent.toExponential(1).replace('e-','e−');
  return `${v<0?'−':''}${magnitude}%`;
};
// Fixed 0–100% scale, with wider steps through the middle of the range.
const TRADER_HEAT = [
  '#d7e6f7', '#c9dff5', '#99c1ec', '#72a3db', '#5086c6', '#3769a9',
  '#2e5994', '#244b83', '#1a3d70', '#122f5a', '#0b2349',
];
function traderHeatColor(v) {
  const point = v * (TRADER_HEAT.length - 1);
  const band = Math.min(TRADER_HEAT.length - 2, Math.floor(point));
  return mixHex(TRADER_HEAT[band], TRADER_HEAT[band + 1], point - band);
}
const TRADER_NAVY = '#000000';
const traderHeatInk = background => (lum(background) + 0.05) / (lum(TRADER_NAVY) + 0.05) >= 4.5 ? TRADER_NAVY : '#ffffff';
const REVENUE_BANDS = [
  { min: 0, label: '<$100K', color: TRADER_HEAT[0] },
  { min: 100000, label: '$100K', color: TRADER_HEAT[2] },
  { min: 200000, label: '$200K', color: TRADER_HEAT[3] },
  { min: 400000, label: '$400K', color: TRADER_HEAT[5] },
  { min: 800000, label: '$800K+', color: TRADER_HEAT[8] },
];
const cohortUSD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const compactCohortUSD = digits => new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', notation: 'compact', minimumFractionDigits: 0, maximumFractionDigits: digits,
});
const wholeCohortUSD = compactCohortUSD(0);
const decimalCohortUSD = compactCohortUSD(1);
function cohortRevenueLabel(amount) {
  if (amount > 0 && amount < 1) return '<$1';
  return (amount >= 1e6 ? decimalCohortUSD : wholeCohortUSD).format(amount);
}
function cohortHeatColor(view, value) {
  if (view.isRevenue) return REVENUE_BANDS.findLast(band => value >= band.min).color;
  if (view.isFrequency) return traderHeatColor(Math.min(1, Math.max(0, (value - 1) / 6)));
  return traderHeatColor(view.revenueRetention ? Math.min(value / 2, 1) : value);
}
const noCohortReading = unavailable => unavailable ? 'Revenue coverage unavailable for this week' : 'No traders have completed this week';

function frequencyHeatLabel(row, age, value) {
  const count = row.returned[age];
  if (value != null) return `days per returning trader (${fmt(count, 'count')} returned)`;
  if (count == null) return noCohortReading(false);
  return count === 0 ? 'No returning traders this week' : 'Trading days unavailable for this week';
}

function sizeHeatLabel(view, row, age, value) {
  if (value == null) return view.revenueRetention && row.returned[age] != null ? 'Revenue retention unavailable for this week' : 'No complete observation for this week';
  return view.revenueRetention ? sizeRevenueLabel(row, age) : `${sizeCountLabel(row, age)} traders`;
}

function cohortEligibility(row, age) {
  const n = row.eligible?.[age];
  if (!(n > 0 && n < row.size)) return null;
  return `${fmt(n, 'count')} of ${fmt(row.size, 'count')} cohort traders are eligible. The rest have not completed week ${age + 1}.`;
}

function cohortObservation(view, row, age) {
  const value = row.active[age], eligible = row.eligible?.[age] || 0;
  const estimated = view.isRevenue && value != null && row.estimated[age] === true;
  return { value, eligible, estimated, unavailable: view.isRevenue && value == null && eligible > 0 };
}

const cohortEstimate = view => view.historicalRate ?
  `Uses the announced ${fmt(view.historicalRate.share, 'pct', { axis: true })} share where daily rates were unavailable.` :
  'Uses an assumed Treasury share where daily rates were unavailable.';

function cohortScale(view) {
  if (!view.isRevenue) {
    const colors = TRADER_HEAT.map((color, i) => `${color} ${i * 10}%`).join(', ');
    const marks = view.isFrequency ? ['1', '3', '5', '7'] : view.revenueRetention ? ['0%', '50%', '100%', '150%', '200%+'] : ['0%', '25%', '50%', '75%', '100%'];
    const label = view.isFrequency ? 'Trading frequency from 1 to 7 days per returning trader' :
      view.revenueRetention ? 'Revenue retention from 0% to 200% or more' : 'Retention color scale from 0% to 100%';
    const ramp = h('div', { class: 'hm-cohort-key', role: 'img', 'aria-label': label },
      h('span', { class: 'hm-cohort-swatch', style: { background: `linear-gradient(90deg in srgb, ${colors})` } }),
      h('span', { class: 'hm-cohort-ticks', 'aria-hidden': 'true' }, marks.map(text => h('span', { text }))));
    return h('div', { class: 'hm-cohort-scale' }, ramp);
  }
  const bands = h('ul', { class: 'hm-cohort-key hm-cohort-bands', 'aria-label': 'Revenue bands in US dollars' }, REVENUE_BANDS.map((band, i) => {
    const upper = REVENUE_BANDS[i + 1]?.min, lower = fmt(band.min, 'usd', { axis: true });
    const range = upper == null ? `${lower} and above` : `${lower} to under ${fmt(upper, 'usd', { axis: true })}`;
    return h('li', { 'aria-label': range, title: range }, h('span', { class: 'hm-cohort-swatch hm-revenue-swatch', style: { background: band.color }, 'aria-hidden': 'true' }), band.label);
  }));
  const unavailable = view.hasMatureGap ? h('span', { class: 'hm-revenue-state' }, h('span', { class: 'hm-unavailable', 'aria-hidden': 'true' }), 'Coverage unavailable') : null;
  return h('div', { class: 'hm-cohort-scale hm-revenue-scale' }, bands, unavailable);
}

function heatTable(view, caption, box) {
  const trader = view.firstTrade;
  const cohortCount = value => h('span', { class: 'hm-cohort-count', text: value });
  const head = h('tr', null,
    h('th', { scope: 'col', text: view.groupHeader || (trader ? 'First traded' : 'First funded') }),
    h('th', { scope: 'col', class: trader ? 'num hm-total' : 'num' }, trader ? cohortCount('Traders') : 'Accounts'),
    Array.from({ length: view.width }, (_, i) => h('th', { scope: 'col', class: 'hm-c', text: view.sizeView ? view.weekEnds[i] : trader ? `W${i + 1}` : i === 0 ? 'Month 0' : String(i) })));
  const body = view.rows.map((c, ri) => h('tr', null,
    h('th', { scope: 'row', text: view.sizeView ? c.label.replace('–<','–') : trader ? c.label : fmtMonth(String(c.month) + '-01') }),
    h('td', { class: trader ? 'num hm-total' : 'num' }, trader ? cohortCount(fmt(c.size, 'count')) : fmt(c.size, 'count')),
    Array.from({ length: view.width }, (_, i) => {
      const { value: v, eligible, estimated, unavailable } = cohortObservation(view, c, i);
      const bg = v == null ? null : trader ? cohortHeatColor(view, v) : rampAt(v);
      const props = { class: 'hm-c' + (bg || unavailable ? '' : ' is-none') };
      if (trader) {
        const detail = view.sizeView ? [view.dates[i], v == null ? null : fmt(v, 'pct'), sizeHeatLabel(view, c, i, v)].filter(Boolean).join(', ') :
          view.isFrequency ? `${v == null ? '' : `${v.toFixed(1)} `}${frequencyHeatLabel(c, i, v)}` :
          v == null ? noCohortReading(unavailable) : view.isRevenue ? `${cohortUSD.format(v)} implied gross revenue` :
          `${fmt(v, 'pct')}, ${fmt(c.returned[i], 'count')} of ${fmt(eligible, 'count')} eligible traders returned`;
        Object.assign(props, { 'data-row': ri, 'data-week': i, tabindex: ri === 0 && i === 0 ? '0' : '-1',
          'aria-label': `${c.tooltip}, week ${i + 1}, ${detail}${cohortEligibility(c, i) ? '. ' + cohortEligibility(c, i) : ''}${estimated ? `. ${cohortEstimate(view)}` : ''}` });
      } else if (bg) props.title = `${fmt(v, 'pct')} of ${fmt(c.size, 'count')} accounts first funded in ${fmtMonth(String(c.month) + '-01')}, month ${i}`;
      let tile;
      if (bg) {
        const text = view.isRevenue ? cohortRevenueLabel(v) : view.isFrequency ? v.toFixed(1) :
          trader ? `${Math.round(v * 100)}%` : fmt(v, 'pct').replace(/\.\d%$/, '%');
        tile = h('span', { class: 'hm-v', style: { background: bg, color: trader ? traderHeatInk(bg) : ink(bg) }, text,
          'aria-hidden': trader ? 'true' : null });
      } else if (unavailable) tile = h('span', { class: 'hm-v hm-unavailable', 'aria-hidden': 'true' });
      return h('td', props, tile);
    })));
  const table = h('div', { class: 'tscroll hscroll' }, h('table', { class: view.isRevenue ? 'tbl hm hm-revenue' : 'tbl hm', role: trader ? 'grid' : null },
    h('caption', { class: 'sr', text: caption }), h('thead', null, head), h('tbody', null, body)));
  if (!trader) return [table];
  const guide = h('div', { class: 'hm-mobile-guide', hidden: true }, h('span', { text: 'Swipe for more weeks' }), h('span', { 'aria-hidden': 'true', text: ' →' }));
  const size = new ResizeObserver(() => {
    if (!table.isConnected) { size.disconnect(); return; }
    guide.hidden = table.scrollWidth <= table.clientWidth + 1;
  });
  size.observe(table);
  size.observe(table.firstElementChild);
  const tip = h('div', { class: 'tip hm-tip', role: 'status', 'aria-hidden': 'true' });
  wireTraderHeat(view, box, table, tip);
  return [guide, table, tip, ...(!view.message ? [cohortScale(view)] : []),
    ...(view.message ? [h('div', { class: 'hm-empty', text: view.message })] : [])];
}

function wireTraderHeat(view, box, table, tip) {
  const cellOf = e => e.target.closest('td[data-week]');
  const hide = () => { tip.style.opacity = '0'; tip.setAttribute('aria-hidden', 'true'); };
  const show = td => {
    const row = view.rows[Number(td.dataset.row)], age = Number(td.dataset.week);
    const { value, eligible, estimated, unavailable } = cohortObservation(view, row, age), count = row.returned[age];
    const key = h('span', { class: 'tip-key sq', style: value == null ? { visibility: 'hidden' } : { background: cohortHeatColor(view, value) } });
    const number = value == null ? '—' : view.isRevenue ? cohortUSD.format(value) : view.isFrequency ? value.toFixed(1) : fmt(value, 'pct');
    const name = view.sizeView ? sizeHeatLabel(view, row, age, value) :
      view.isFrequency ? frequencyHeatLabel(row, age, value) :
      value == null ? noCohortReading(unavailable) : view.isRevenue ? 'Implied gross revenue' : `${fmt(count, 'count')} of ${fmt(eligible, 'count')} eligible traders`;
    const margin = [cohortEligibility(row, age), estimated && cohortEstimate(view)].filter(Boolean).join(' ');
    tip.replaceChildren(h('div', { class: 'tip-d', text: view.sizeView ? `${row.label}, ${view.dates[age]}` : `${row.tooltip}, week ${age + 1}` }),
      h('div', { class: 'tip-rows' }, key, h('span', { class: 'tip-v', text: number }), h('span', { class: 'tip-n', text: name })),
      ...(margin ? [h('div', { class: 'hm-tip-meta', text: margin })] : []));
    if (view.explore && Number.isFinite(value)) tip.append(cue(view, td.matches(':focus-visible')));
    const b = box.getBoundingClientRect(), c = td.getBoundingClientRect();
    const left = c.right - b.left + 8;
    const x = Math.max(0, Math.min(left + tip.offsetWidth <= b.width ? left : c.left - b.left - tip.offsetWidth - 8, b.width - tip.offsetWidth));
    const middle = c.top - b.top + (c.height - tip.offsetHeight) / 2;
    const bottom = Math.min(b.bottom, window.innerHeight) - b.top - tip.offsetHeight - 8;
    const y = Math.max(0, -b.top, Math.min(middle, bottom));
    tip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    tip.style.opacity = '1';
    tip.setAttribute('aria-hidden', 'false');
  };
  const focusCell = td => {
    const previous = table.querySelector('td[tabindex="0"]');
    if (previous && previous !== td) previous.tabIndex = -1;
    td.tabIndex = 0;
    td.focus({ preventScroll: true });
    show(td);
  };
  table.addEventListener('mouseover', e => { const td = cellOf(e); if (td) show(td); else hide(); });
  table.addEventListener('mouseleave', () => { if (!table.contains(document.activeElement)) hide(); });
  table.addEventListener('focusin', e => { const td = cellOf(e); if (td) show(td); });
  table.addEventListener('focusout', e => { if (!table.contains(e.relatedTarget)) hide(); });
  table.addEventListener('click', e => { const td=cellOf(e); if(!td)return;
    focusCell(td);if(td.querySelector('.hm-v')){hide();detailPick(td,+td.dataset.row,+td.dataset.week);}
  });
  table.addEventListener('scroll', hide, { passive: true });
  table.addEventListener('keydown', e => {
    const td = cellOf(e);
    if (!td) return;
    let row = Number(td.dataset.row), age = Number(td.dataset.week);
    if (['Enter',' '].includes(e.key)&&td.querySelector('.hm-v')){e.preventDefault();hide();detailPick(td,row,age);return;}
    if (e.key === 'ArrowLeft') age--; else if (e.key === 'ArrowRight') age++;
    else if (e.key === 'ArrowUp') row--; else if (e.key === 'ArrowDown') row++;
    else if (e.key === 'Home') age = 0; else if (e.key === 'End') age = view.width - 1;
    else if (e.key === 'Escape') { hide(); return; } else return;
    e.preventDefault();
    row = Math.max(0, Math.min(view.rows.length - 1, row));
    age = Math.max(0, Math.min(view.width - 1, age));
    const next = table.querySelector(`td[data-row="${row}"][data-week="${age}"]`);
    if (!next) return;
    next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (age === 0) table.scrollLeft = 0;
    requestAnimationFrame(() => focusCell(next));
  });
}

// ---------- PNG export: title, headline, plot, legend, source ----------
/** On a phone the image goes to the system share sheet (X, Messages, Photos) where the browser can share files; elsewhere, or
 *  when the sheet is not available, it downloads as before. A sheet the reader closes is not an error. */
async function share(name, blob, title) {
  try {
    if (window.matchMedia('(max-width: 760px)').matches && typeof File === 'function' && navigator.canShare) {
      const file = new File([blob], name, { type: 'image/png' });
      if (navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title }); return; }
    }
  } catch (e) { if (e && e.name === 'AbortError') return; }
  download(name, blob);
}

export async function exportPng(card) {
  await drawCharts(); // a menu opened in the first moments may come before the chart library
  const t = theme(), s = 2, pad = 24, v = card.view;
  let plot = card.chart ? card.chart.snapshot(s) : null;
  if (card.charts.length) {
    // small multiples: panel titles and plots side by side, as on the page
    const shots = card.charts.map(c => c.snapshot(s)), gap = 24 * s, top = 26 * s;
    plot = document.createElement('canvas');
    plot.width = shots.reduce((a, c) => a + c.width, 0) + gap * (shots.length - 1);
    plot.height = Math.max(...shots.map(c => c.height)) + top;
    const pc = plot.getContext('2d');
    let px = 0;
    shots.forEach((c, i) => {
      pc.fillStyle = t.text2; pc.font = `500 ${12 * s}px ${t.sans}`; pc.textBaseline = 'alphabetic';
      pc.fillText(card.charts[i].title || '', px, 14 * s);
      pc.drawImage(c, px, top);
      px += c.width + gap;
    });
  }
  const plotW = plot ? plot.width / s : Math.max(480, card.bodyEl.clientWidth || 480);
  const plotH = plot ? plot.height / s : v.type === 'segmented' ? 28 : 0;
  const hd = card.headline;
  const legend = v.legend || [];
  const W = plotW + pad * 2;
  // An exported image has no controls. Restore any caption omitted from the plot on screen.
  const exportUnit = card.chart && card.chart.model?.unitLabel !== v.unitLabel ? v.unitLabel : null;
  const H = (exportUnit ? 18 : 0) + pad + 20 + (hd ? 44 : 0) + 16 + plotH + (legend.length ? 34 : 0) + 30 + pad + (v.binanceData ? 36 : 0);
  const cv = document.createElement('canvas');
  cv.width = W * s; cv.height = H * s;
  const c = cv.getContext('2d');
  c.scale(s, s);
  c.fillStyle = t.card; c.fillRect(0, 0, W, H);
  c.textBaseline = 'alphabetic';
  let y = pad + 15;
  c.fillStyle = t.text; c.font = `500 13px ${t.sans}`; c.fillText(card.title(), pad, y);
  if (hd) {
    y += 40;
    c.font = `600 32px ${t.sans}`;
    const txt = hd.text || fmt(hd.value, hd.unit);
    c.fillText(txt, pad, y);
    let x = pad + c.measureText(txt).width + 10;
    c.font = `500 12px ${t.sans}`;
    if (hd.delta && Number.isFinite(hd.delta.v)) {
      const d = fmt(hd.delta.v, hd.delta.unit, { sign: true }), up = hd.delta.v > 0;
      const cs = getComputedStyle(document.documentElement);
      c.fillStyle = cs.getPropertyValue(up ? '--up' : '--down');
      c.beginPath();
      if (up) { c.moveTo(x, y - 1); c.lineTo(x + 7, y - 1); c.lineTo(x + 3.5, y - 7); } else { c.moveTo(x, y - 7); c.lineTo(x + 7, y - 7); c.lineTo(x + 3.5, y - 1); }
      c.fill();
      c.fillText(d, x + 11, y);
      x += 11 + c.measureText(d).width + 10;
    }
    c.fillStyle = t.text3; c.fillText(hd.label, x, y);
  }
  y += 16;
  if (exportUnit) { c.font = '400 11px ' + t.sans; c.fillStyle = t.text3; c.fillText(exportUnit, pad, y + 10); y += 18; }
  if (plot) c.drawImage(plot, pad, y, plotW, plotH);
  else if (v.type === 'segmented') {
    let x = pad;
    const tot = v.segs.reduce((a, g) => a + g.pct, 0), room = plotW - 2 * (v.segs.length - 1);
    v.segs.forEach(g => {
      const w = room * g.pct / tot;
      c.fillStyle = colorOf(g.color);
      c.beginPath(); c.roundRect(x, y, w, 28, 4); c.fill();
      c.fillStyle = ink(colorOf(g.color)); c.font = `600 12px ${t.sans}`; c.fillText(fmt(g.pct, 'pct', { axis: true }), x + 8, y + 18);
      x += w + 2;
    });
  }
  y += plotH;
  if (legend.length) {
    y += 24;
    c.font = `500 12px ${t.sans}`;
    // left-aligned at the image's padding, as on the card
    const widths = legend.map(l => 14 + c.measureText(l.label).width);
    let x = pad + Math.max(0, (plotW - widths.reduce((a,b)=>a+b,0) - 16*(legend.length-1))/2);
    legend.forEach((l, i) => {
      c.globalAlpha = l.opacity || 1;
      c.fillStyle = colorOf(l.color);
      if (l.key === 'line') c.fillRect(x, y - 5, 10, 2);
      else if (l.key === 'ring') { c.strokeStyle = colorOf(l.color); c.lineWidth = 2; c.beginPath(); c.arc(x + 4, y - 4, 3, 0, 7); c.stroke(); }
      else if (l.key === 'dot') { c.beginPath(); c.arc(x + 4, y - 4, 4, 0, 7); c.fill(); }
      else { c.beginPath(); c.roundRect(x, y - 8, 8, 8, 2); c.fill(); }
      c.globalAlpha = 1;
      c.fillStyle = t.text2; c.fillText(l.label, x + 14, y);
      x += widths[i] + 16;
    });
  }
  y += 26;
  // an image leaves the page, so it carries its own source and as-of time, set apart as two runs of text
  c.font = `400 11px ${t.sans}`; c.fillStyle = t.text3;
  const src = card.source() || '', when = card.asOf() ? `As of ${card.asOf()}` : '';
  c.fillText(src, pad, y);
  if (when) c.fillText(when, pad + (src ? c.measureText(src).width + 16 : 0), y);
  if(v.binanceData){
    c.fillText('Binance USDⓈ-M, nominal USDT/USDC'+(v.binanceFees.length?', estimated regular-tier fees per side, '+v.binanceFees.join(', '):'')+'.',pad,y+16,plotW);
    c.fillText(binanceCredit,pad,y+30,plotW);
  }
  cv.toBlob(b => { if (b) share(`variational-monitor_${card.entry.id}_${card.app.G.range}.png`, b, card.title()); }, 'image/png');
}
