// Fetch and cache of data/*.json, plus the time helpers every card shares:
// frames (dates + named columns), range windows and Granularity buckets.
// The browser never derives a metric here; it only reshapes along time, and adds up bands a card shows as one.

import { dayNum, isoDay, weekStart, rangeDays } from './format.js';

const cache = new Map();
const ready = new Map();
const fixtures = new Set();
const listeners = new Set();
// A complete retained socket range is a runtime proof. Published Treasury JSON cannot supply it.
const treasuryReceiptTails = new WeakMap();
export const treasuryReceiptTail = treasury => treasuryReceiptTails.get(treasury);
export const setTreasuryReceiptTail = (treasury, tail) =>
  tail ? treasuryReceiptTails.set(treasury, tail) : treasuryReceiptTails.delete(treasury);

export const onFixture = fn => listeners.add(fn);
export const hasFixture = () => fixtures.size > 0;

// The site's root, from where this file is served (/js/data.js): every page path (/omni/markets/BTC-PERP) reads its
// data, styles and scripts from here, never relative to its own address. '/' where the module is not served (tests).
const served = new URL('../', import.meta.url);
export const ROOT = /^https?:$/.test(served.protocol) ? served.pathname : '/';

// The preview switch. A preview build (preview/build_sites.py) adds <meta name="vm-preview" content="var_live=preview/
// var-rehearsal.json"> to its own copy of index.html, and the file it names is served in place of that data file: the
// $VAR page's launch state, rehearsed on a past launch. Only var_live can be swapped, only for a file under preview/.
// The repository's index.html has no such tag, and the publish job packages site/, where no preview/ folder exists
// (tests/test_rehearsal_not_shipped.py, the gate). A preview may hold a second start of its rehearsal under
// preview/<start>/ (`?start=<start>` in the address): every preview file is then read from there.
const START = (() => {
  try { const v = new URLSearchParams(location.search).get('start'); return /^[a-z0-9]{1,12}$/.test(v || '') ? v : null; } catch { return null; }
})();
const inStart = path => (START && path ? path.replace(/^preview\//, `preview/${START}/`) : path);
const PREVIEW = (() => {
  try {
    const m = document.querySelector('meta[name="vm-preview"]');
    const [name, file] = String((m && m.content) || '').split('=');
    return name === 'var_live' && /^preview\/[a-z0-9-]+\.json$/.test(file || '') ? { [name]: inStart(file) } : {};
  } catch { return {}; }
})();
/** Whether a preview build serves its own file in place of this data file. */
export const previewed = name => !!PREVIEW[name];
/** The second start of a preview's rehearsal the address names, or null (never outside a preview build). */
export const previewStart = () => (PREVIEW.var_live ? START : null);

// One more preview-only switch, honoured only beside the var_live one and only for a path under preview/: the Protocol
// Treasury's base, Variational's real one read from Arbitrum (<meta name="vm-treasury" content="preview/var-treasury.json">)
const metaPath = (name, re) => {
  try {
    const m = document.querySelector(`meta[name="${name}"]`), v = String((m && m.content) || '');
    return PREVIEW.var_live && re.test(v) ? inStart(v) : null;
  } catch { return null; }
};
const TREASURY = metaPath('vm-treasury', /^preview\/[a-z0-9-]+\.json$/);
const fetchPath = async (path, opts = {}) => { try { const r = await fetch(`${ROOT}${path}`, { cache: 'no-cache', ...opts }); return r.ok ? await r.json() : null; } catch { return null; } };
/** Where the page reads the relay (spec 36, relay.js): the site's own origin, `/live/stream` and `/live/state.json`. A
 *  preview runs its recorded launches through a local relay that a director on this machine starts for it (<meta
 *  name="vm-relay" content="http://127.0.0.1:<port>/start">, honoured only beside the var_live switch): asked for the
 *  preview's start, it answers with that relay's two addresses once the relay is ready. */
export async function relayFor(urlsOf) {
  try {
    const m = document.querySelector('meta[name="vm-relay"]'), v = String((m && m.content) || '');
    if (PREVIEW.var_live && /^http:\/\/127\.0\.0\.1:\d+\/start$/.test(v)) {
      const r = await fetch(`${v}?start=${encodeURIComponent(START || 'main')}&site=${encodeURIComponent(location.port)}`, { cache: 'no-store' });
      const d = r.ok ? await r.json() : null;
      return d && /^ws:\/\/127\.0\.0\.1:\d+\/live\/stream$/.test(d.stream || '') ? { stream: d.stream, state: d.state } : null;
    }
    if (PREVIEW.var_live) return null;
  } catch { return null; }
  return urlsOf ? urlsOf() : null;
}

/** The launch file (spec 33, launch.js), read afresh: the time, the venue and what else is known; null where there is
 *  none. A preview's dry run carries its own inside its replay, so a preview never reads one. */
export const loadLaunch = () => (PREVIEW.var_live ? Promise.resolve(null) : fetchPath('data/var_launch.json'));
export async function loadPublicArm() {
  try {
    const r = await fetch(`${ROOT}live/var-arm`, { cache: 'no-store', signal: AbortSignal.timeout(2500) });
    return r.ok && (await r.json()).public_armed === true;
  } catch { return false; }
}
/** Read the Treasury base afresh: a preview's own file, or the site's independent hourly base. */
export const loadTreasury = (opts = {}) => (TREASURY ? fetchPath(TREASURY, opts) : PREVIEW.var_live ? Promise.resolve(null)
  : fetchPath('data/var_treasury.json', { ...opts, credentials: 'omit' }));

// A file the page made itself (the launch's seed, a base the live page took over) stands in for the one on disk while
// the page holds it, across a new build's reload of the data (pin), until the page lets it go (unpin).
const pinned = new Map();
export const pin = (name, doc) => { pinned.set(name, doc); ready.set(name, doc); cache.set(name, Promise.resolve(doc)); };
export const unpin = name => { pinned.delete(name); cache.delete(name); ready.delete(name); };
export const isPinned = name => pinned.has(name);

async function fetchJson(name) {
  try {
    const res = await fetch(`${ROOT}${PREVIEW[name] || `data/${name}.json`}`, { cache: 'no-cache' });
    if (!res.ok) return null;
    const json = await res.json();
    if (json && json.fixture === true) {
      fixtures.add(name);
      listeners.forEach(fn => fn(true));
    }
    return json;
  } catch {
    return null; // a missing or broken file degrades to "No data yet"
  }
}

export function load(name) {
  if (!cache.has(name)) {
    const request = fetchJson(name).then(v => {
      // A refresh or pin can supersede an in-flight response before it arrives.
      if (cache.get(name) === request) ready.set(name, v);
      return v;
    });
    cache.set(name, request);
  }
  return cache.get(name);
}
/** A file that has already arrived, without waiting; undefined until then. */
export const peek = name => ready.get(name);
// Retry a failed auxiliary file on a fresh user action, never in the draw loop.
export function retryMissing(name) {
  if (ready.get(name) === null && !pinned.has(name)) {
    cache.delete(name);
    ready.delete(name);
  }
}

// A file that holds one block per filter scope (markets_scope.json) is also written one scope per file
// (markets_scope/<scope>.json, { as_of, sources, notes, scope }), so a page loads only the scope it shows.
/** The file that holds one scope of `name`. */
export const scopeFile = (name, key) => `${name}/${key}`;
const scopeOf = (one, all, key) => (one && one.scope ? { ...one.scope, as_of: one.as_of, sources: one.sources }
  : all && all.scopes && all.scopes[key] ? { ...all.scopes[key], as_of: all.as_of, sources: all.sources } : null);
/** One scope of `name` with the file's as_of and sources: its own file, or (a build without one) the whole file's block. */
export async function loadScope(name, key) {
  const one = await load(scopeFile(name, key));
  return scopeOf(one, one && one.scope ? null : await load(name), key);
}
/** The same, without waiting: undefined until it has arrived. */
export function peekScope(name, key) {
  const one = peek(scopeFile(name, key));
  if (one === undefined) return undefined;
  if (one && one.scope) return scopeOf(one, null, key);
  const all = peek(name);
  return all === undefined ? undefined : scopeOf(null, all, key);
}

/** Drop one file from memory, so it is read afresh (a live page's file, which its live sources change in place). */
export function forget(name) { if (pinned.has(name)) return; cache.delete(name); ready.delete(name); }

export function reset() {
  cache.clear();
  ready.clear();
  pinned.forEach((doc, name) => { ready.set(name, doc); cache.set(name, Promise.resolve(doc)); });
  fixtures.clear();
  listeners.forEach(fn => fn(false));
}

// ---------- frames ----------
const pick = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
const hasValue = arr => Array.isArray(arr) && arr.some(v => v !== null && v !== undefined);

/** A frame: { dates: [ISO day], col(path) -> array | null, grain }. Daily frames are re-indexed to a gap-free calendar. */
export function frame(file, shape = 'columnar') {
  if (!file) return null;
  let dates, get;
  switch (shape) {
    case 'ledger:hourly':
    case 'ledger:daily':
      return ledgerFrame(file, shape.slice(7));
    case 'periods': {
      const p = file.periods || [];
      dates = p.map(r => r.end);
      get = path => p.map(r => (r[path] === undefined ? null : r[path]));
      return fixed(dates, get, 'p', { starts: p.map(r => r.start) });
    }
    case 'monthly': {
      const m = file.monthly || {};
      dates = (m.months || []).map(s => s + '-01');
      return fixed(dates, path => m[path] || null, 'm');
    }
    case 'points': {
      const p = file.points || [];
      return fixed(p.map(r => r.date), path => p.map(r => (r[path] === undefined ? null : r[path])), 'wk', { weeks: p.map(r => r.week) });
    }
    case 'launch': {
      const all = new Set();
      (file.launch || []).forEach(l => (l.dates || []).forEach(d => all.add(d)));
      dates = [...all].sort();
      const ix = new Map(dates.map((d, i) => [d, i]));
      get = path => {
        const l = (file.launch || [])[+path.split('.')[1]];
        if (!l) return null;
        const out = new Array(dates.length).fill(null);
        (l.dates || []).forEach((d, i) => { out[ix.get(d)] = l.history[i]; });
        return out;
      };
      return daily(dates, get);
    }
    case 'peers':
      return daily(file.dates || [], path => (path === 'variational' ? file.variational : (file.venues[+path.split('.')[1]] || {}).values) || null);
    case 'fdvhist': {
      const h = (file.fdv && file.fdv.history) || {};
      return daily(h.dates || [], path => h[path] || null);
    }
    default: {
      // 'ends:<key>' reads a block of running totals aligned to report period ends (financials.cumulative)
      if (shape.startsWith('ends:')) {
        const r = file[shape.slice(5)] || {};
        return fixed(Array.isArray(r.ends) ? r.ends : [], path => (Array.isArray(r[path]) ? r[path] : null), 'p');
      }
      // 'sub:<key>' reads a block that carries its own dates (tradfi.listed)
      const root = shape.startsWith('sub:') ? file[shape.slice(4)] || {} : file;
      // a block of half-hourly snapshots carries `ts` in place of `dates`
      if (!root.dates && Array.isArray(root.ts)) return stamped(root.ts, path => { const v = pick(root, path); return Array.isArray(v) ? v : null; });
      return daily(root.dates || [], path => { const v = pick(root, path); return Array.isArray(v) ? v : null; });
    }
  }
}

/** Columns of one frame added up per date, for bands a card shows as one (a scope's crypto bands): the sum of those
 *  that hold a value, in whole cents; null on a date where none does, and null when no column has a value. */
export function sumCols(cols) {
  const live = cols.filter(Boolean);
  if (!live.length) return null;
  const out = live[0].map((_, i) => {
    let s = null;
    for (const c of live) if (c[i] != null) s = (s || 0) + Math.round(c[i] * 100);
    return s == null ? null : s / 100;
  });
  return hasValue(out) ? out : null;
}

function fixed(dates, get, grain, extra = {}) {
  const memo = new Map();
  return {
    dates, grain, ...extra,
    col(path) { if (!memo.has(path)) { const a = get(path); memo.set(path, hasValue(a) ? a : null); } return memo.get(path); },
  };
}

// Half-hourly snapshots (`2026-11-22T07:30Z`), grain 'i'. The frame is laid on a gap-free half-hour grid so the
// x-axis is true to time: each snapshot takes its nearest slot (the later one when two share a slot) and the
// slot keeps the snapshot's own stamp. `absent[i]` marks a slot no snapshot fell in, as distinct from a snapshot
// that holds a null (a closed market): a line may run across the first, never across the second.
function stamped(ts, get, { bridgeAbsent = true } = {}) {
  // slots of half an hour; an hourly block (every stamp on the hour: the token's hours) takes slots of an hour, so its
  // bars stand one to a slot with no empty one between them
  const mins = ts.map(s => Date.parse(s) / 60000), STEP = mins.length > 1 && mins.every(m => m % 60 === 0) ? 60 : 30;
  const ok = mins.length > 0 && mins.every((m, i) => Number.isFinite(m) && (i === 0 || m >= mins[i - 1]));
  const first = ok ? Math.round(mins[0] / STEP) : 0, n = ok ? Math.round(mins[mins.length - 1] / STEP) - first + 1 : 0;
  if (!ok || n > 4000) return fixed(ts, get, 'i');
  const pos = mins.map(m => Math.round(m / STEP) - first);
  const keys = Array.from({ length: n }, (_, i) => new Date((first + i) * STEP * 60000).toISOString().slice(0, 16) + 'Z');
  const absent = new Array(n).fill(true);
  pos.forEach((p, i) => { keys[p] = ts[i]; absent[p] = false; });
  return fixed(keys, path => {
    const a = get(path);
    if (!a) return a;
    const out = new Array(n).fill(null);
    for (let i = 0; i < pos.length; i++) out[pos[i]] = a[i] === undefined ? null : a[i];
    return out;
  }, 'i', bridgeAbsent ? { absent } : {});
}

/** The token's financial charts follow the ledger's own hours, independently of the market's shared calendar. */
function ledgerFrame(file, grain) {
  const ledger = file.ledger_hours;
  if (ledger === null || file.ledger_as_of === null) return null;
  const asOf = Date.parse(file.ledger_as_of);
  if (ledger === undefined) return legacyLedgerFrame(file, grain, asOf);
  if (!Array.isArray(ledger.ts)) return null;
  const stop = Number.isFinite(asOf) ? ledger.ts.findIndex(ts => Date.parse(ts) > asOf) : -1;
  const hours = stop < 0 ? ledger.ts : ledger.ts.slice(0, stop);
  if (grain === 'hourly') {
    return stamped(hours, k => Array.isArray(ledger[k]) ? ledger[k] : null, { bridgeAbsent: false });
  }
  const dates = [], spans = [];
  for (const [i, hour] of hours.entries()) {
    const day = hour.slice(0, 10);
    if (dates.at(-1) !== day) { dates.push(day); spans.push({ i0: i, i1: i }); }
    else spans.at(-1).i1 = i;
  }
  return daily(dates, k => aggregate(ledger[k], spans, k === 'holders' ? 'last' : 'sum'));
}

/** A legacy hour or day names a bucket, not the time that its last value was observed. A later base can supply
 *  completed buckets through an earlier live cutoff. Only a base observed before the cutoff can supply a partial one. */
function legacyLedgerFrame(file, grain, asOf) {
  if (!Number.isFinite(asOf)) return frame(file, 'sub:' + grain);
  const observed = Date.parse(file.fallback?.lg?.ts || file.as_of);
  const partial = Number.isFinite(observed) && observed <= asOf;
  const through = partial ? observed : asOf;
  const prefix = (dates, period) => {
    const stop = dates.findIndex(date => Date.parse(date) + (partial ? 0 : period) > through);
    return stop < 0 ? dates : dates.slice(0, stop);
  };
  const hourly = file.hourly, hours = prefix(hourly?.ts || [], 3600e3);
  if (grain === 'hourly') return stamped(hours, k => hourly?.[k] || null, { bridgeAbsent: false });

  const base = file.daily || {}, days = prefix(base.dates || [], 864e5);
  const cutoffDay = new Date(asOf).toISOString().slice(0, 10);
  const first = partial ? -1 : hours.findIndex(h => h.slice(0, 10) === cutoffDay);
  const dates = first < 0 ? days : [...days, cutoffDay];
  return daily(dates, k => {
    const complete = days.map((_, i) => base[k]?.[i] ?? null);
    if (first >= 0) complete.push(aggregate(hourly[k], [{ i0: first, i1: hours.length - 1 }], k === 'holders' ? 'last' : 'sum')[0]);
    return complete;
  });
}

function daily(dates, get) {
  if (!dates.length) return fixed([], () => null, 'd');
  const first = dayNum(dates[0]), last = dayNum(dates[dates.length - 1]);
  const n = last - first + 1;
  const gapless = n === dates.length;
  const full = gapless ? dates : Array.from({ length: n }, (_, i) => isoDay(first + i));
  const pos = gapless ? null : dates.map(d => dayNum(d) - first);
  return fixed(full, path => {
    const a = get(path);
    if (!a || gapless) return a;
    const out = new Array(n).fill(null);
    for (let i = 0; i < pos.length; i++) out[pos[i]] = a[i] === undefined ? null : a[i];
    return out;
  }, 'd');
}

// ---------- half-hourly blocks ----------
const hasPoints = it => !!it && Array.isArray(it.ts) && it.ts.length > 0;

/** A file with half-hourly points and no daily date yet: a listing on its first UTC day. */
export const snapshotsOnly = file => !!file && Array.isArray(file.dates) && !file.dates.length && hasPoints(file.intraday);

/** The half-hourly block a snapshot-native card reads instead of the daily file, and the range it is read at:
 *  the file's `intraday` at 7D, and at every range, read as at 7D, when the file has no daily date yet.
 *  Null when the card reads the daily file. */
export function snapshotBlock(file, range) {
  if (!file || !hasPoints(file.intraday)) return null;
  if (range === '7d') return { block: file.intraday, range };
  return snapshotsOnly(file) ? { block: file.intraday, range: '7d' } : null;
}

// ---------- range windows ----------
/** Index window [i0, i1] for a range on a frame; fixed-grain frames keep at least minPoints. */
export function windowOf(fr, range, minPoints = 6) {
  const n = fr.dates.length;
  if (!n) return null;
  const i1 = n - 1;
  const days = rangeDays(range, fr.dates[i1]) ?? 90;
  if (days === Infinity) return { i0: 0, i1, clipped: false, want: null };
  // the last 24 hours of a stamped series: the points after the latest less 24 hours
  if (range === '24h' && fr.grain === 'i') {
    const from = Date.parse(fr.dates[i1]) - 864e5;
    const i0 = Math.max(0, fr.dates.findIndex(d => Date.parse(d) > from));
    return { i0, i1, want: null, clipped: Date.parse(fr.dates[0]) > from };
  }
  const want = isoDay(dayNum(fr.dates[i1]) - days + 1);
  let i0 = fr.dates.findIndex(d => d >= want);
  if (i0 < 0) i0 = i1;
  if (fr.grain !== 'd') i0 = Math.min(i0, Math.max(0, n - minPoints));
  return { i0, i1, want, clipped: fr.dates[0] > want };
}

// Bars choose their period from the range: daily up to 90D, weekly at 180D and 1Y, monthly at All. Lines stay daily.
// YTD takes the period a range of as many days gets: daily up to 90 days, weekly beyond. A reader may choose another
// (the Interval control, `intervalsOf` below).
export const barGran = (range, last) => (range === 'ytd' ? (rangeDays(range, last) <= 90 ? 'd' : 'w') : { '180d': 'w', '1y': 'w', all: 'm' }[range] || 'd');

/** Buckets for a window: [{ key, from, to, i0, i1 }] in frame indices. */
export function buckets(fr, win, gran) {
  const out = [];
  if (fr.grain !== 'd' || gran === 'd') {
    for (let i = win.i0; i <= win.i1; i++) {
      out.push({ key: fr.dates[i], from: fr.starts ? fr.starts[i] : fr.dates[i], to: fr.dates[i], i0: i, i1: i });
    }
    return out;
  }
  const keyOf = gran === 'w' ? weekStart : d => d.slice(0, 7) + '-01';
  let cur = null;
  for (let i = win.i0; i <= win.i1; i++) {
    const k = keyOf(fr.dates[i]);
    if (!cur || cur.key !== k) { cur = { key: k, from: fr.dates[i], to: fr.dates[i], i0: i, i1: i }; out.push(cur); }
    else { cur.to = fr.dates[i]; cur.i1 = i; }
  }
  return out;
}

// The Interval a reader may give a chart of bars over days: a day, a week or a month, as `buckets` draws them. Until a
// reader chooses, a chart draws its range's own bar (barGran, stepped down for a young series); a choice the range
// cannot draw falls back to that bar.
export const INTERVALS = ['d', 'w', 'm'];
// the narrowest bar an interval may draw, in pixels of the plot (chart.js: a bar fills its slot below 3 px)
export const MIN_BAR_PX = 1.5;

/** The bars one interval draws over the days that hold a value (`days`: ascending frame indices of a daily frame): the
 *  whole window when every bar holds a value, else the trailing run of consecutive days when it holds `thin` days or
 *  more (as a chart without empty slots draws them); null when that gives fewer than three bars. */
export function barsOf(fr, days, g, thin = 14) {
  if (!days || !days.length) return null;
  const z = days[days.length - 1], held = new Set(days);
  let run = days.length - 1;
  while (run > 0 && days[run - 1] === days[run] - 1) run--;
  const filled = b => { for (let i = b.i0; i <= b.i1; i++) if (held.has(i)) return true; return false; };
  let b = buckets(fr, { i0: days[0], i1: z }, g);
  if (!b.every(filled)) {
    if (days.length - run < thin) return null;
    b = buckets(fr, { i0: days[run], i1: z }, g);
  }
  return b.length >= 3 ? b : null;
}

/** The intervals a chart offers: its own bar, and each other one that draws at least three bars, each at least
 *  MIN_BAR_PX of a plot `plotW` pixels wide (no width known: by the count of bars alone). */
export function intervalsOf(fr, days, own, plotW) {
  return INTERVALS.filter(g => {
    if (g === own) return true;
    const b = barsOf(fr, days, g);
    return !!b && (!(plotW > 0) || plotW / b.length >= MIN_BAR_PX);
  });
}

/** Aggregate one column over buckets: 'sum' for flows, 'last' for stocks. */
export function aggregate(arr, bks, how) {
  if (!arr) return bks.map(() => null);
  return bks.map(b => {
    if (b.i0 === b.i1) { const v = arr[b.i0]; return v === undefined ? null : v; }
    if (how === 'sum') {
      let s = 0, any = false;
      for (let i = b.i0; i <= b.i1; i++) if (arr[i] != null) { s += arr[i]; any = true; }
      return any ? s : null;
    }
    for (let i = b.i1; i >= b.i0; i--) if (arr[i] != null) return arr[i];
    return null;
  });
}

export const sumRange = (arr, i0, i1) => {
  let s = 0, any = false;
  for (let i = Math.max(0, i0); i <= i1; i++) if (arr[i] != null) { s += arr[i]; any = true; }
  return any ? s : null;
};
export const lastAt = (arr, i) => { for (let j = i; j >= 0; j--) if (arr[j] != null) return { v: arr[j], i: j }; return null; };
export const firstIndex = arr => (arr ? arr.findIndex(v => v != null) : -1);
