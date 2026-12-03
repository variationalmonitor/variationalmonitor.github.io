// What the inspector (inspect.js) reads for a clicked point and where each of its rows leads, without the page: kept
// apart so tests/inspect.test.mjs runs it in node. Nothing here makes a figure the pipeline could have written: it picks
// the day files' and the card's own figures, adds a week's or a month's days as the card's bars add them, divides a
// market's figure by its point's markets for its share, and takes one point's figure from another's for a change.

import { fmtDate, fmtDay, fmtSpan, dayNum, isoDay, rangeDays } from './format.js';
import { CLASSES } from './catalog.js';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY = /^\d{4}-\d{2}-\d{2}$/, STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;
export const isDay = s => DAY.test(String(s || ''));
export const isStamp = s => STAMP.test(String(s || ''));

/** A day as the panel names it: `Mon 23 Nov 2026`; short, `Mon 23 Nov`. */
export const dayName = (d, short) => `${WEEKDAYS[new Date(dayNum(d) * 864e5).getUTCDay()]} ${short ? fmtDay(d) : fmtDate(d)}`;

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

// ---------- the markets of a point (data/day/<date>.json `markets`, every market with a row that day) ----------
// the three segments of the Markets page, in its colours (cool for crypto, warm for TradFi)
export const SEGMENTS = [['crypto', 'Crypto perpetuals', 'blue'], ['tradfi_perp', 'TradFi perpetuals', 'coral'], ['swap', 'Swaps', 'amber']];
const TRADFI = ['tradfi_perp', 'swap'];
const segColor = k => (SEGMENTS.find(s => s[0] === k) || [])[2] || 'grey';
const classOf = k => CLASSES.find(c => c[0] === k) || [k, k, 'grey'];

// a scope of the Markets page (its two filter rows, `<asset>.<inst>`) and the segments its markets fall in; a card that
// is not scoped (Overview) is the whole of Omni
export const SCOPE_SEGMENTS = {
  'all.all': null, 'all.perp': ['crypto', 'tradfi_perp'], 'all.swap': ['swap'], 'crypto.all': ['crypto'], 'crypto.perp': ['crypto'],
  'tradfi.all': ['tradfi_perp', 'swap'], 'tradfi.perp': ['tradfi_perp'], 'tradfi.swap': ['swap'],
};

/** A day file's markets: [{ k, seg, cls, v, oi, long, lms, pxOpen, pxClose, pxChg }] in whole dollars (null where the
 *  market file has none that day), or null for a day without them. `lms` is long minus short: the open interest is
 *  long plus short, so it is twice the long less the whole. From 17 Oct 2026 a row also carries the market's open and
 *  close, Omni's own mark price at the readings that open the day and the next; `pxChg` is the close over the open. */
export function dayMarkets(day) {
  if (!day || !Array.isArray(day.markets)) return null;
  return day.markets.filter(m => Array.isArray(m) && m.length >= 6).map(m => {
    const o = m[7] ?? null, cl = m[8] ?? null;
    return { k: String(m[0]), seg: m[1], cls: m[2], v: m[3], oi: m[4], long: m[5], lms: m[6] != null && m[4] != null ? 2 * m[6] - m[4] : null,
      pxOpen: o, pxClose: cl, pxChg: o > 0 && cl != null ? cl / o - 1 : null };
  });
}

/** The markets of a week or a month as its bar draws it: a flow's days added up (each market's volume over the days,
 *  its open interest and long share from the last), a level's last day; null unless every day it adds has markets. */
export function pointMarkets(days, sum) {
  const lists = days.map(dayMarkets);
  if (!lists.length || (sum ? lists.some(l => !l) : !lists[lists.length - 1])) return null;
  if (!sum) return lists[lists.length - 1];
  const by = new Map();
  for (const list of lists) {
    for (const r of list) {
      const o = by.get(r.k) || { ...r, v: null };
      if (r.v != null) o.v = (o.v || 0) + r.v;
      Object.assign(o, { seg: r.seg, cls: r.cls, oi: r.oi, long: r.long, lms: r.lms });
      by.set(r.k, o);
    }
  }
  return [...by.values()].sort((a, b) => (b.v || 0) - (a.v || 0) || (a.k < b.k ? -1 : 1));
}

/** A month file's markets (data/month/<YYYY-MM>.json: each market's volume over the month's days) as a point's rows,
 *  or null. */
export function monthMarkets(doc) {
  if (!doc || !Array.isArray(doc.markets)) return null;
  return doc.markets.filter(m => Array.isArray(m) && m.length >= 4).map(m => ({ k: String(m[0]), seg: m[1], cls: m[2], v: m[3], oi: null, long: null, lms: null }));
}

/** The markets within a card's scope (and within `segs`, a TradFi card's two segments). */
export function scoped(rows, scope, segs) {
  const s = scope && SCOPE_SEGMENTS[scope] !== undefined ? SCOPE_SEGMENTS[scope] : null;
  return (rows || []).filter(r => (!s || s.includes(r.seg)) && (!segs || segs.includes(r.seg)));
}

/** A day's listings and removals (its `listed` and `removed`) within a card's scope or segments, as the day's markets
 *  place them; a card of the whole of Omni keeps them all. Null when there are none. */
export function listingsOf(day, scope, segs) {
  if (!day) return null;
  const s = scope && SCOPE_SEGMENTS[scope] ? SCOPE_SEGMENTS[scope] : null, rows = dayMarkets(day) || [];
  const keep = s || segs ? new Set(scoped(rows, scope, segs).map(r => r.k)) : null;
  const pick = ts => (ts || []).filter(t => !keep || keep.has(t));
  const out = { listed: pick(day.listed), removed: pick(day.removed) };
  return out.listed.length || out.removed.length ? out : null;
}

/** Each market's change from the comparison to the point in figure `f`, for the markets in either (a market without a
 *  row on one of them counts there as nothing): a Map, or null when the comparison has no markets. */
export function changesOf(cur, cmp, f) {
  if (!cur || !cmp) return null;
  const a = new Map(cur.map(r => [r.k, r])), b = new Map(cmp.map(r => [r.k, r])), out = new Map();
  for (const k of new Set([...a.keys(), ...b.keys()])) out.set(k, (((a.get(k) || {})[f]) || 0) - (((b.get(k) || {})[f]) || 0));
  return out;
}

/** Up to n rows that moved most, by the size of the change, ordered from the largest increase to the largest decrease;
 *  none that did not move. */
export function largest(rows, n = 8) {
  return rows.filter(r => has(r.value) && r.value !== 0)
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value) || (a.k < b.k ? -1 : 1)).slice(0, n)
    .sort((a, b) => b.value - a.value);
}

// ---------- a point in its own history ----------
const GRAIN = { d: ['7-day average', '30-day average', 'All days'], w: ['6-week average', null, 'All weeks'], m: ['6-month average', null, 'All months'], p: ['6-period average', null, 'All periods'] };
/** The tiles that place the point at index i of `values` in the card's own history: the point against the average of
 *  the points before it (seven and thirty days; six weeks, months or periods), titled `Versus 7-day average`, and its
 *  rank among every point with a figure, the largest first ("5 of 647"). A versus tile's figure is the point's
 *  difference from the average and its label the average (inspect.js puts both, as the headlines put a change): it
 *  carries `vs`: [the point's figure, the average]. A tile without its whole window is left out. */
export function historyTiles(values, i, grain, unit) {
  const g = GRAIN[grain];
  const v = i >= 0 ? values[i] : null;
  if (!g || !has(v)) return null;
  const avg = n => {
    if (i < n) return null;
    const xs = values.slice(i - n, i);
    return xs.every(has) ? xs.reduce((a, x) => a + x, 0) / n : null;
  };
  const [n1, n2] = grain === 'd' ? [7, 30] : [6, null];
  const all = values.filter(has), rank = 1 + all.filter(x => x > v).length;
  const versus = (k, title, a) => (has(a) ? { k, title: `Versus ${title}`, value: a, unit, vs: [v, a] } : null);
  return tiles('hist', [
    versus('a1', g[0], avg(n1)),
    n2 ? versus('a2', g[1], avg(n2)) : null,
    all.length > 1 ? { k: 'rank', title: 'Rank', value: rank, text: `${rank.toLocaleString('en-US')} of ${all.length.toLocaleString('en-US')}`, label: g[2] } : null,
  ]);
}

/** The keys of a daily series' weeks (by Monday) or months (by first day) and each one's figure, as the card's bars add
 *  them up (a flow) or read their last day (a level). */
export function buckets(keys, values, by, sum) {
  const out = new Map();
  keys.forEach((d, i) => {
    if (!has(values[i])) return;
    const k = by === 'w' ? weekOf(d) : d.slice(0, 8) + '01';
    out.set(k, sum ? (out.get(k) || 0) + values[i] : values[i]);
  });
  return { keys: [...out.keys()], values: [...out.values()] };
}
export const weekOf = d => isoDay(dayNum(d) - ((new Date(dayNum(d) * 864e5).getUTCDay() + 6) % 7));

// ---------- the drills: what a click on a card's chart opens (the catalog's `drill`) ----------
// A click asks what the chart cannot answer: what moved the point and what is inside it. A card names in its catalog
// entry the drill its panel shows (`drill: ['markets']`, or `{ k: 'venues', of: 'volume_7d', ... }`); a card with none
// is not clickable, as a point with nothing inside it that we publish has no panel. A drill reads (`c`):
//   kind      'day', 'bucket' (a week or a month of a daily card), 'period' or 'point' (a month of a monthly file)
//   cur, cmp  the markets of the point and of what it is compared with (pointMarkets), or null
//   col(name), cmpCol(name)   a column of the card's file at the point and at the comparison (a bucket's days added
//             up for a flow, its last day for a level)
//   history   the point's history tiles (historyTiles), or null
//   scope, file(name), colors {key: colour}, view (the card's own controls), key, cmpKey
// and returns sections as plain data for inspect.js to draw with the site's own parts:
//   bars    { k, kind: 'bars', title, unit, name, sign, rows: [{ k, label, value, color }] }
//   table   { k, kind: 'table', title, cols: [{ label, sub, num, type, key }], rows: [{ k, ...cells, open }], cap, sort }
//   map     { k, kind: 'map', title, size, span, rows: [markets_latest-shaped rows] }: the Markets page's map (treemap.js)
//   tiles   { k, kind: 'tiles', tiles: [{ k, title, value, unit, text, label, chg }] }
// `open` names what a row opens: { market }. Nothing in a panel is a figure the card's tooltip or headline gives for
// the point: no segment or class bars, no tile of the card's own series.
const has = v => v != null && Number.isFinite(v);
const tiles = (k, list) => { const t = list.filter(x => x && (has(x.value) || x.text)); return t.length ? { k, kind: 'tiles', tiles: t } : null; };
const table = (k, title, cols, rows, opt = {}) => (rows.length ? { k, kind: 'table', title, cols, rows, cap: opt.cap === undefined ? 10 : opt.cap, sort: opt.sort || null } : null);
const MARKET = { label: 'Market', type: 'market', key: 'k' };
// the columns of a markets table, as the Markets table heads them; a day's volume is its 24 hours
const COLS = {
  cls: () => ({ label: 'Class', type: 'class', key: 'cls', sortable: true }),
  v: c => ({ label: 'Volume', sub: c.days ? `${c.days} days` : null, num: true, type: 'usd', key: 'v', sortable: true }),
  oi: () => ({ label: 'Open interest', sub: 'one-sided', num: true, type: 'usd', key: 'oi', sortable: true }),
  long: () => ({ label: 'Long share', num: true, type: 'long', key: 'long', sortable: true }),
  share: () => ({ label: 'Share', num: true, type: 'pct', key: 'share', sortable: true }),
  lms: () => ({ label: 'Long minus short', num: true, type: 'chg', key: 'lms', sortable: true }),
  chg: () => ({ label: 'Change', num: true, type: 'chg', key: 'chg', sortable: true }),
  // a day's price, Omni's own mark price: the close with the day's change in percent beneath it, sorting by the change
  price: () => ({ label: 'Price', sub: '24h', num: true, type: 'price', key: 'pxChg', sortable: true }),
  // the same as three columns, the owner's other form (PRICE below)
  pxOpen: () => ({ label: 'Open', num: true, type: 'mark', key: 'pxOpen', sortable: true }),
  pxClose: () => ({ label: 'Close', num: true, type: 'mark', key: 'pxClose', sortable: true }),
  pxChg: () => ({ label: '24h', num: true, type: 'pctchg', key: 'pxChg', sortable: true }),
};
// the price columns of a volume table on a day that has prices: one column, `Price`; the three-column form would be
// ['pxOpen', 'pxClose', 'pxChg'] (a panel of about 560 px)
const PRICE = ['price'];
// a price only on a day (not a week, a month or a span of days), and only on a day that has prices
const priced = (c, rows) => c.kind === 'day' && !c.days && rows.some(r => r.pxClose != null);

// What a change chart says under its title: what the point is put against, by name (the day, the week or the month
// before); for a figure over a trailing span, that span ending on the comparison day. The owner asked what "Largest
// changes" meant (3 Dec 2026): the title now names the figure and what it is split by, this line what it is against.
export const versusLabel = (c, days) => (!c.cmpName ? null : days ? `${days} days, versus ${days} days to ${c.cmpName}` : `Versus ${c.cmpName}`);
const CHANGE_OF = { v: 'Volume', oi: 'Open interest', lms: 'Long minus short' };

// the largest changes by market in figure f, each in the colour the card gives its market: its segment's, or its
// class's where the card's bands are classes (a TradFi card, a scope of one TradFi segment)
function marketChanges(c, f, opt = {}) {
  const cur = c.cur && scoped(c.cur, c.scope, opt.segs), cmp = c.cmp && scoped(c.cmp, c.scope, opt.segs);
  const ch = changesOf(cur, cmp, f);
  if (!ch) return null;
  const segs = c.scope ? SCOPE_SEGMENTS[c.scope] : null, byClass = opt.byClass || (!!segs && segs.length === 1 && segs[0] !== 'crypto');
  const meta = new Map((cmp || []).concat(cur).map(r => [r.k, r]));
  const rows = largest([...ch].map(([k, v]) => {
    const r = meta.get(k);
    return { k, label: k, value: v, color: byClass ? classOf(r.cls)[2] : segColor(r.seg) };
  }));
  return rows.length ? { k: 'chg', kind: 'bars', title: `${CHANGE_OF[f]} change, by market`, unit: 'usd', name: 'Change', sign: true, rows, unitLabel: versusLabel(c, c.days) } : null;
}
// every market of the point in the card's scope: its figures, its share of the point's markets where they add up (of
// their volume), its change in figure f against the comparison; a market's row opens its page
function marketTable(c, cols, f, opt = {}) {
  const rows = scoped(c.cur, c.scope, opt.segs), ch = changesOf(rows, c.cmp && scoped(c.cmp, c.scope, opt.segs), f);
  if (opt.price && priced(c, rows)) cols = cols.concat(PRICE);
  const den = rows.reduce((a, r) => a + (r.v || 0), 0), sk = cols.find(k => k !== 'cls');
  const size = x => (x == null ? -Infinity : opt.abs ? Math.abs(x) : x);
  const out = rows.map(r => ({ ...r, share: den ? (r.v || 0) / den : null, chg: ch ? ch.get(r.k) : null, open: { market: r.k }, sub: opt.classLine ? classOf(r.cls)[1] : null }))
    .filter(r => !opt.abs || r[sk] != null)
    .sort((a, b) => size(b[sk]) - size(a[sk]) || (a.k < b.k ? -1 : 1));
  return table('mk', opt.title || 'Markets', [MARKET].concat(cols.map(k => COLS[k](c))), opt.top ? out.slice(0, opt.top) : out,
    { cap: opt.top ? null : 10, sort: { key: sk, dir: -1, abs: !!opt.abs } });
}

// the point's markets within the card's scope as the Markets page's map draws them (treemap.js, as mk.map), sized by
// volume or by one-sided open interest: the whole point at once, every market, under its table. `span` names what a
// market's volume covers, for the map's tooltip: 24h on a day, the seven days of TradFi share, none for a week or month
function marketMap(c, size, opt = {}) {
  const rows = scoped(c.cur, c.scope, opt.segs)
    .map(r => ({ ticker: r.k, cls: r.cls, type: r.seg === 'swap' ? 'swap' : 'perp', vol24h: r.v, oi: r.oi, long_share: r.long }))
    .filter(r => (size === 'oi' ? r.oi : r.vol24h) > 0);
  return rows.length ? { k: 'map', kind: 'map', title: 'Market map', size, rows, span: c.days ? `${c.days} days` : c.kind === 'day' ? '24h' : null } : null;
}

// No chart of the changes by market above a markets table (the owner, 3 Dec 2026: "its shown in the markets table
// below"): the table's Change column is that chart. `marketChanges` stays for a chart the owner may ask back.
export const DRILLS = {
  // trading volume, every scope and page: what moved the day (or the week, the month) market by market, the point in its
  // history, every market with its volume, its share and its change
  markets: { needs: ['day'], map: 'vol', build: c => [c.history, marketTable(c, ['v', 'share', 'chg'], 'v', { price: true }), marketMap(c, 'vol')] },
  // open interest: the same in open interest, with the Markets table's long share; positions stay open over a weekend,
  // so a day is put against the day before
  markets_oi: { needs: ['day'], vs: 'd', map: 'oi', build: c => [c.history, marketTable(c, ['oi', 'long', 'chg'], 'oi'), marketMap(c, 'oi')] },
  // the long/short ratio: what moved it market by market in long minus short (the card's tooltip names the scope's),
  // every market by the size of its imbalance, either way
  ls: {
    needs: ['day'], vs: 'd',
    build: c => [c.history, marketTable(c, ['lms', 'long', 'chg'], 'lms', { abs: true })],
  },
  // the ten largest markets of the scope: the ten with their volume, share and change
  top10: { needs: ['day'], map: 'vol', build: c => [c.history, marketTable(c, ['v', 'share', 'chg'], 'v', { top: 10, title: 'Ten largest markets', price: true }), marketMap(c, 'vol')] },
  // TradFi share, a trailing seven-day share: its own seven days (each market's volume over them) against the seven days
  // ending on the comparison day, so the markets, the two volumes the share divides and the header describe one span
  tradfi_share: {
    needs: ['day'], segs: TRADFI, days: 7, map: 'vol', head: { col: 'share_volume_7d', unit: 'pct' },
    build: c => [
      tiles('basis', [['volume_7d.tradfi', 'TradFi volume'], ['volume_7d.all', 'All volume']].map(([k, title]) => ({ k, title, value: c.col(k), unit: 'usd', label: '7 days', chg: [c.col(k), c.cmpCol(k)] }))),
      marketTable(c, ['v', 'share', 'chg'], 'v', { segs: TRADFI, classLine: true, title: 'TradFi markets' }),
      marketMap(c, 'vol', { segs: TRADFI }),
    ],
  },
  // TradFi volume by asset class: the header is the TradFi volume the classes divide; the TradFi markets, each with its
  // class beneath its ticker (as TradFi share has it), so the price fits the row
  tradfi_class: {
    needs: ['day'], segs: TRADFI, head: 'parts', map: 'vol',
    build: c => [c.history, marketTable(c, ['v', 'chg'], 'v', { segs: TRADFI, title: 'TradFi markets', classLine: true, price: true }), marketMap(c, 'vol', { segs: TRADFI })],
  },
  // markets listed and removed: the month's markets (flow.json), each opening its page
  flow: {
    head: 'none',
    build: c => {
      const mo = (c.file('flow') || {}).monthly || {}, i = (mo.months || []).indexOf(String(c.key).slice(0, 7));
      if (i < 0) return null;
      const list = (k, title, label) => table(k, title, [MARKET, { label, num: true, type: 'day', key: 'day' }],
        ((mo[`${k}_markets`] || [])[i] || []).map(([t, d]) => ({ k: String(t), day: d, open: { market: String(t) } })));
      return [list('listed', 'Listed', 'First day'), list('removed', 'Removed', 'Last day')];
    },
  },
  // Market Share: Omni and every venue of the card (share_levels.json) and how far each moved, so whether the line moved
  // because Omni did or the venue did. Against each venue (`pct`) a venue's own change in percent, as dollars of Omni
  // beside dollars of Binance say nothing; Omni's share of a sum (on-chain open interest) in dollars. Every venue is in
  // the bars, so the table gives the levels only, and none where the card's tooltip prints them (its venue view).
  venues: {
    head: 'none', needs: ['share_levels'], vs: a => (/^(oi|peers)/.test(a.of || '') ? 'd' : 'w'),
    build: (c, a) => {
      const f = c.file('share_levels'), blk = f && f[a.of], ds = blk && Array.isArray(blk.dates) ? blk.dates : [];
      const i = ds.indexOf(String(c.key).slice(0, 10)), j = ds.indexOf(String(c.cmpKey || '').slice(0, 10));
      if (i < 0) return null;
      const at = (vals, x) => (x >= 0 && vals ? vals[x] : null);
      const rows = [{ k: 'omni', label: 'Omni', vals: blk.omni, color: 'blue', self: true }]
        .concat((blk.venues || []).filter(v => !a.only || a.only.includes(v.key)).map(v => ({ k: v.key, label: String(v.name), vals: v.values, color: (c.colors || {})[v.key] || 'grey' })))
        .map(r => {
          const now = at(r.vals, i), was = at(r.vals, j);
          const chg = !has(now) || !has(was) ? null : a.pct ? (was > 0 ? now / was - 1 : null) : now - was;
          return { k: r.k, label: r.label, color: r.color, self: r.self, value: now, chg };
        })
        .filter(r => has(r.value));
      const moved = rows.filter(r => has(r.chg)).map(r => ({ k: r.k, label: r.label, value: r.chg, color: r.color })).sort((x, y) => y.value - x.value);
      const levels = !(a.of === 'peers' && c.view && c.view.venues);
      return [
        moved.length ? { k: 'chg', kind: 'bars', title: `${a.name} change, by venue`, unit: a.pct ? 'pct' : 'usd', name: 'Change', sign: true, rows: moved, unitLabel: versusLabel(c, a.of === 'volume_7d' ? 7 : null) } : null,
        levels ? table('venues', 'Venues', [{ label: 'Venue', type: 'label', key: 'label' }, { label: a.name, sub: a.sub, num: true, type: 'usd', key: 'value' }], rows, { cap: null }) : null,
      ];
    },
  },
  // a two-week reported period: what its figure is made of, each part with its change on the period before (a view of
  // the card may name other parts, `views`), then the period in its history; the days of implied gross revenue first
  // where the card asks (`chart`). Drawn by inspect.js (periodSections: it needs the time chart)
  period: { needs: ['financials', 'spreads_daily'], build: () => null },
  // Deposits and withdrawals: the accounts behind the day (the on-chain state's distinct depositing and withdrawing
  // pools; not for a week or a month, whose days' counts do not add up), the net in its history, and the net from new
  // and from returning accounts unless the card is drawing those two already (its New and returning split)
  deposits: {
    build: c => [
      c.kind === 'day' ? tiles('acct', [['depositors', 'Accounts that deposited'], ['withdrawers', 'Accounts that withdrew']]
        .map(([k, title]) => ({ k, title, value: c.col(k), unit: 'count', chg: [c.col(k), c.cmpCol(k)] }))) : null,
      c.history,
      c.view && c.view.split === 'cohort' ? null : bars('split', 'Net deposits by account', [{ k: 'net_new', label: 'New accounts', value: c.col('net_new'), color: 'teal' },
        { k: 'net_returning', label: 'Returning accounts', value: c.col('net_returning'), color: 'blue' }], 'usd', 'Net deposits'),
    ],
  },
  // the monthly account charts: the two parts of the month's ratio, each with its change on the month before, then the
  // month in its history
  month: {
    build: (c, a) => [tiles('parts', (a.cols || []).map(([k, title, unit]) => ({ k, title, value: c.col(k), unit, chg: [c.col(k), c.cmpCol(k)] }))), c.history],
  },
};
function bars(k, title, rows, unit, name) { const r = rows.filter(x => has(x.value)); return r.length ? { k, kind: 'bars', title, unit, name: name || title, rows: r } : null; }

/** A card's drills as [name, arguments]: a string names a drill, an object names one with its arguments (`k`). */
export const drillsOf = entry => ((entry && entry.drill) || []).map(d => (typeof d === 'string' ? [d, {}] : [d.k, d])).filter(([k]) => DRILLS[k]);
/** The files a card's drills read besides the card's own (`day` is the day files of the point and its comparison). */
export const drillNeeds = entry => [...new Set(drillsOf(entry).flatMap(([k]) => DRILLS[k].needs || []))];
/** What a card's market map is sized by ('vol' or 'oi'), or null for a panel without one. */
export const drillMap = entry => (drillsOf(entry).map(([k]) => DRILLS[k].map).find(Boolean) || null);
/** The days a card's drills add up to one point (TradFi share's seven), or null for the point's own. */
export const drillDays = entry => (drillsOf(entry).map(([k]) => DRILLS[k].days).find(Boolean) || null);
/** The segments a card's drills are about (the TradFi cards'), or null for the card's scope. */
export const drillSegs = entry => (drillsOf(entry).map(([k]) => DRILLS[k].segs).find(Boolean) || null);
/** The header's figure a card's drills name: 'none', 'parts' (the card's parts added: TradFi volume by class), a
 *  { col, unit } of the card's file, or null for the card's own (a drill's `head: 'card'` keeps the card's own where
 *  the drill would print none). */
export function drillHead(entry) {
  for (const [k, a] of drillsOf(entry)) {
    const hd = a.head || DRILLS[k].head;
    if (hd) return hd === 'card' ? null : hd;
  }
  return null;
}
/** The sections a card's drills give for a point, in the catalog's order, the empty ones left out. */
export function drillSections(entry, ctx) {
  return drillsOf(entry).flatMap(([k, a]) => [].concat(DRILLS[k].build(ctx, a) || [])).filter(Boolean);
}

// ---------- what a point is put against (the header's Versus) ----------
/** The Versus choices for a day: against the same weekday a week earlier by default, since more than half of Omni's
 *  volume is TradFi, shut at weekends, and Monday against Sunday is trivia for anything built on volume; open interest
 *  (a drill's `vs: 'd'`) against the day before, as positions stay open over a weekend. A week, a month or a period
 *  is put against the one before it, with no choice. */
export const VERSUS = [['w', 'Week earlier'], ['d', 'Previous day']];
export const versusDefault = entry => (drillsOf(entry).some(([k, a]) => (typeof DRILLS[k].vs === 'function' ? DRILLS[k].vs(a) : DRILLS[k].vs) === 'd') ? 'd' : 'w');
export const versusOptions = entry => (versusDefault(entry) === 'w' ? VERSUS : [VERSUS[1], VERSUS[0]]);
/** The day a day is put against. */
export const versusDay = (day, vs) => isoDay(dayNum(day) - (vs === 'd' ? 1 : 7));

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
/** The bucket before one: the week or the calendar month before it, whole. */
export function bucketBefore(key, by) {
  const k = by === 'w' ? isoDay(dayNum(key) - 7) : new Date(Date.UTC(+key.slice(0, 4), +key.slice(5, 7) - 2, 1)).toISOString().slice(0, 10);
  const [from, to] = bucketSpan(k, by);
  return { key: k, from, to };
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

/** A report period as the panel names it. */
export const spanName = p => fmtSpan(p.start || p.end, p.end);

// ---------- the address ----------
/** A level's own parameters in the address (app.js adds the card it is on): its point, a bucket's grain, a day's Versus. */
export function addressOf(lv) {
  if (!lv) return [];
  return [['at', lv.key]].concat(lv.by ? [['by', lv.by]] : [], lv.v === 'day' && lv.vs ? [['vs', lv.vs]] : []);
}
/** What an address asks the panel for: { card, at, by, vs }, or null when it names no day. Anything malformed is
 *  dropped; a half-hourly reading, which has nothing inside it we publish, names nothing. */
export function wanted(params) {
  const g = k => params.get(k);
  const at = g('at');
  if (!isDay(at)) return null;
  const by = ['w', 'm', 'p'].includes(g('by')) ? g('by') : null;
  const vs = VERSUS.some(v => v[0] === g('vs')) ? g('vs') : null;
  const card = /^[a-z0-9_.]{1,40}$/i.test(g('card') || '') ? g('card') : null;
  return { card, at, by, vs };
}
/** Whether a level is the one an address asks for (its Versus aside, which the address sets on it). */
export const same = (lv, w, card) => !!lv && !!w && lv.key === w.at && (lv.by || null) === (w.by || null) && (card || null) === (w.card || null);
