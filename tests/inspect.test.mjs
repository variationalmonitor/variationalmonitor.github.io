// The inspector (spec 03): what it reads from a day file, where its rows lead, its address, the slot a date falls in on a
// time axis (the marker), and the card model's own date accessor (`at`) it reads its figures from.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as I from '../site/js/inspect-core.js';
import { slotOf } from '../site/js/ticks.js';
import { CATALOG } from '../site/js/catalog.js';

const byId = id => CATALOG.find(c => c.id === id);
// a day file in spec 02's shape (its example, trimmed)
const DAY = {
  date: '2026-11-23',
  volume: {
    total: 2947928327.0,
    segments: { crypto: 1.06e9, tradfi_perp: 2.1e8, swap: 1.68e9 },
    markets: [['US100-SWAP', 976000000.0, 'swap', 'index'], ['BTC-PERP', 372000000.0, 'crypto', 'crypto'], ['NVDA-PERP', 66e6, 'tradfi_perp', 'equity']]
      .concat(Array.from({ length: 22 }, (_, i) => [`M${i}-PERP`, 1e6 * (22 - i), 'crypto', 'crypto'])),
    n: 598,
  },
  oi: { total: 652000000.0, segments: { crypto: 3e8, tradfi_perp: 1.5e8, swap: 2.02e8 }, markets: [['BTC-PERP', 119000000.0, 'crypto', 'crypto']] },
  revenue: { implied: 431201.5 },
  accounts: { traded: 12988, active: 18402, first_funded: 412 },
  flows: { deposits: 1.2e7, withdrawals: 9.8e6 },
  tvl: 274000000.0,
  treasury: { balance: 14861041.0, inflow: 86240.3 },
  listed: ['POPMART-PERP'], removed: [], events: ['Public Mainnet'], period: '2026-11-27',
};

test('a day and a reading are named as the panel prints them', () => {
  assert.equal(I.dayName('2026-11-23'), 'Mon 23 Nov 2026');
  assert.equal(I.dayName('2026-11-23', true), 'Mon 23 Nov');
  assert.equal(I.dayName('2026-03-01'), 'Sun 1 Mar 2026');
  assert.equal(I.stampName('2026-12-02T14:30Z'), 'Wed 2 Dec 2026, 14:30 UTC');
  assert.equal(I.stampName('2026-12-02T14:30Z', true), '14:30 UTC');
});

test('each card is matched to the measure of the day it draws, by its file and series', () => {
  const cfg = (id, option) => { const e = byId(id), o = option && e.controls[0].options.find(x => x.v === option); return { ...e, ...(o && o.set) }; };
  const want = { 'ov.volume': 'volume', 'mk.volume': 'volume', 'ov.oi': 'oi', 'mk.oi': 'oi', 'fin.daily': 'revenue', 'ov.tvl': 'tvl', 'dp.flows': 'flows', 'tr.inflow': 'inflow', 'tr.holdings': null, 'ov.active': null };
  for (const [id, m] of Object.entries(want)) assert.equal(I.measureOf(byId(id), cfg(id, byId(id).controls ? byId(id).controls[0].default || byId(id).controls[0].options[0].v : null)), m, id);
  assert.equal(I.measureOf(byId('ac.traded'), cfg('ac.traded', '7d')), 'traded');
  assert.equal(I.measureOf(byId('ac.active'), cfg('ac.active', '7d')), null);
});

test('Same day lists the other measures the file holds, each opening a card that exists', () => {
  const all = I.sameDay(DAY, null);
  assert.deepEqual(all.map(m => m.k), ['volume', 'oi', 'revenue', 'traded', 'deposits', 'withdrawals', 'tvl', 'inflow']);
  assert.deepEqual(all.map(m => m.value), [2947928327.0, 652000000.0, 431201.5, 12988, 1.2e7, 9.8e6, 274000000.0, 86240.3]);
  assert.ok(!I.sameDay(DAY, 'volume').some(m => m.k === 'volume'));
  assert.ok(!I.sameDay(DAY, 'flows').some(m => m.k === 'deposits' || m.k === 'withdrawals'));
  // a key that is absent means no data: no row, never a zero
  assert.deepEqual(I.sameDay({ date: '2025-02-25', volume: { total: 1 } }, null).map(m => m.k), ['volume']);
  assert.deepEqual(I.sameDay(null, null), []);
  for (const m of I.SAME_DAY) assert.ok(byId(m.home) && !byId(m.home).pointer, `${m.label} opens ${m.home}`);
  // the implied figure says so where it is read, and open interest carries its basis
  assert.ok(I.SAME_DAY.find(m => m.k === 'revenue').label.startsWith('Implied'));
  assert.match(I.SAME_DAY.find(m => m.k === 'oi').label, /one-sided/);
});

test('segments in the Markets page order with their shares; markets ten or all, narrowed to a segment', () => {
  const v = I.blockOf(DAY, 'volume');
  const s = I.segments(v);
  assert.deepEqual(s.map(x => x.label), ['Crypto perpetuals', 'TradFi perpetuals', 'Swaps']);
  assert.deepEqual(s.map(x => x.color), ['blue', 'coral', 'amber']);
  assert.ok(Math.abs(s.reduce((a, x) => a + x.share, 0) - 2.95e9 / 2947928327.0) < 1e-9);
  assert.equal(I.blockOf(DAY, 'oi'), DAY.oi);
  assert.equal(I.blockOf(DAY, 'revenue'), null);
  const ten = I.markets(v, null, false), all = I.markets(v, null, true);
  assert.equal(ten.length, 10);
  assert.equal(all.length, 25);
  assert.deepEqual(ten.slice(0, 2).map(m => [m.rank, m.label, m.value]), [[1, 'US100-SWAP', 976000000.0], [2, 'BTC-PERP', 372000000.0]]);
  assert.equal(ten[0].share, 976000000.0 / 2947928327.0);
  const swaps = I.markets(v, 'swap', false);
  assert.deepEqual(swaps.map(m => [m.rank, m.label]), [[1, 'US100-SWAP']]);
  assert.equal(I.marketCount(v, null), 25);
  assert.equal(I.marketCount(v, 'tradfi_perp'), 1);
  // a day without the split or the rows simply has none
  assert.deepEqual(I.segments({ total: 5 }), []);
  assert.deepEqual(I.markets({ total: 5 }, null, true), []);
  for (const t of Object.values(I.SEGMENT_TAB)) assert.ok(['crypto', 'tradfi'].includes(t.asset));
});

test('stepping skips what has no value; buckets, days and periods have their bounds', () => {
  const has = [1, null, null, 4, 5];
  assert.equal(I.nextIndex(5, 0, 1, j => has[j] != null), 3);
  assert.equal(I.nextIndex(5, 3, -1, j => has[j] != null), 0);
  assert.equal(I.nextIndex(5, 4, 1, () => true), -1);
  assert.deepEqual(I.bucketSpan('2026-11-16', 'w'), ['2026-11-16', '2026-11-22']);
  assert.deepEqual(I.bucketSpan('2026-02-01', 'm'), ['2026-02-01', '2026-02-28']);
  assert.deepEqual(I.bucketSpan('2028-02-01', 'm'), ['2028-02-01', '2028-02-29']);
  assert.deepEqual(I.daysOf('2026-11-29', '2026-12-02'), ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']);
  const P = [{ start: '2026-10-30', end: '2026-11-13' }, { start: '2026-11-13', end: '2026-11-27' }];
  assert.equal(I.periodOf(P, '2026-11-20'), 1);
  assert.equal(I.periodOf(P, '2026-11-01'), 0);
  assert.equal(I.periodOf(P, '2026-12-01'), -1);
});

test('a market opens at the shortest range that shows the day', () => {
  assert.equal(I.rangeFor('2026-12-02', '2026-12-03'), '7d');
  assert.equal(I.rangeFor('2026-11-27', '2026-12-03'), '7d');
  assert.equal(I.rangeFor('2026-11-26', '2026-12-03'), '30d');
  assert.equal(I.rangeFor('2026-09-10', '2026-12-03'), '90d');
  assert.equal(I.rangeFor('2026-02-01', '2026-12-03'), '1y');
  assert.equal(I.rangeFor('2025-02-25', '2026-12-03'), 'all');
});

test('a change is put as the headlines put it', () => {
  assert.equal(I.deltaKind({ delta: 'pp' }, 'usd'), 'pp');
  assert.equal(I.deltaKind(null, 'usd'), 'pct');
  assert.equal(I.deltaKind(null, 'count'), 'pct');
  assert.equal(I.deltaKind(null, 'pct'), 'pp');
  assert.equal(I.deltaKind(undefined, 'bps'), 'abs');
  assert.equal(I.deltaKind({ rule: 'last' }, 'ratio'), 'abs');
});

test('the address names a level and nothing malformed', () => {
  const q = s => new URLSearchParams(s);
  assert.deepEqual(I.wanted(q('card=ov.volume&at=2026-11-23')), { card: 'ov.volume', at: '2026-11-23', by: null, seg: null });
  assert.deepEqual(I.wanted(q('at=2026-12-02T14%3A30Z')), { card: null, at: '2026-12-02T14:30Z', by: null, seg: null });
  assert.deepEqual(I.wanted(q('card=mk.volume&at=2026-11-01&by=m')), { card: 'mk.volume', at: '2026-11-01', by: 'm', seg: null });
  assert.deepEqual(I.wanted(q('stage=gross_revenue')), { stage: 'gross_revenue' });
  for (const bad of ['at=23-11-2026', 'at=2026-11-23T14:30', 'stage=nope', 'card=x', '']) assert.equal(I.wanted(q(bad)), null, bad);
  assert.deepEqual(I.wanted(q('at=2026-11-23&by=x&seg=bogus&card=a"b')), { card: null, at: '2026-11-23', by: null, seg: null });
  // a level's own parameters and back
  const lv = { v: 'day', card: 'ov.volume', key: '2026-11-26', seg: 'swap' };
  assert.deepEqual(I.addressOf(lv), [['at', '2026-11-26'], ['seg', 'swap']]);
  assert.deepEqual(I.addressOf({ v: 'bucket', key: '2026-11-01', by: 'm' }), [['at', '2026-11-01'], ['by', 'm']]);
  assert.deepEqual(I.addressOf({ v: 'stage', stage: 'treasury' }), [['stage', 'treasury']]);
  const w = I.wanted(q('card=ov.volume&at=2026-11-26&seg=swap'));
  assert.ok(I.same(lv, w, 'ov.volume'));
  assert.ok(!I.same({ ...lv, seg: undefined }, w, 'ov.volume'));
  assert.ok(!I.same(lv, w, 'ov.oi'));
  assert.ok(I.same({ v: 'stage', stage: 'treasury' }, I.wanted(q('stage=treasury')), null));
  assert.deepEqual(Object.keys(I.STAGES), ['accounts', 'volume', 'gross_revenue', 'net_profit', 'treasury']);
  assert.equal(I.wanted(q('stage=fdv')), null, 'no valuation stage');
});

test('the marker finds the slot that holds a day or a reading on every kind of time axis', () => {
  const days = ['2026-11-20', '2026-11-21', '2026-11-22'].map(k => ({ key: k, from: k, to: k }));
  assert.equal(slotOf(days, '2026-11-21'), 1);
  assert.equal(slotOf(days, '2026-11-21T14:30Z'), 1);
  assert.equal(slotOf(days, '2026-11-19'), -1);
  const weeks = [{ key: '2026-11-09', from: '2026-11-11', to: '2026-11-15' }, { key: '2026-11-16', from: '2026-11-16', to: '2026-11-22' }];
  assert.equal(slotOf(weeks, '2026-11-18'), 1);
  assert.equal(slotOf(weeks, '2026-11-10'), -1);   // before the range's first day, in the week's calendar but not drawn
  const periods = [{ key: '2026-11-13', from: '2026-10-30', to: '2026-11-13' }, { key: '2026-11-27', from: '2026-11-13', to: '2026-11-27' }];
  assert.equal(slotOf(periods, '2026-11-13'), 0);
  assert.equal(slotOf(periods, '2026-11-20'), 1);
  const stamps = ['2026-12-01T23:30Z', '2026-12-02T00:00Z', '2026-12-02T00:30Z'].map(k => ({ key: k, from: k, to: k }));
  assert.equal(slotOf(stamps, '2026-12-02'), 1);
  assert.equal(slotOf(stamps, '2026-12-02T00:30Z'), 2);
  assert.equal(slotOf(stamps, '2026-12-02T01:00Z'), -1);
  assert.equal(slotOf([], '2026-12-02'), -1);
  assert.equal(slotOf(days, null), -1);
});

// card.js loads chart.js and ui.js, which touch the page when they load: a minimal stand-in for the browser
async function cardModule() {
  const noop = () => {};
  globalThis.document ??= { createElement: () => ({ getContext: () => ({ measureText: () => ({ width: 0 }) }) }), addEventListener: noop, documentElement: {} };
  globalThis.window ??= { addEventListener: noop, matchMedia: () => ({ matches: false }) };
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} };
  return import('../site/js/card.js');
}

test('a card model reads one date of its file as it is: the split total, the parts added, deposits less withdrawals', async () => {
  const { buildTime } = await cardModule();
  const app = { G: { range: '90d', f: {} } };
  const dates = ['2026-11-20', '2026-11-21', '2026-11-22'];
  // the volume card: crypto and TradFi beside the day's total
  const vol = { dates, total: [10, 20, 30], split: { crypto: [6, 15, 30], tradfi: [4, 5, 0] } };
  const m = buildTime(byId('ov.volume'), vol, { share: false, cum: false }, app);
  assert.deepEqual(m.at('2026-11-21'), { parts: [{ col: 'split.crypto', label: 'Crypto', color: 'blue', value: 15 }, { col: 'split.tradfi', label: 'TradFi', color: 'coral', value: 5 }], total: 20 });
  assert.equal(m.at('2026-11-19'), null);
  // in the Share view the bars are shares; `at` still reads the file's figures
  assert.equal(buildTime(byId('ov.volume'), vol, { share: true, cum: false }, app).at('2026-11-20').total, 10);
  // a stack without a total column: its parts added, as the tooltip adds them
  const rw = { dates, referral: [1, 2, null], loss_refund: [0.5, null, null] };
  assert.equal(buildTime(byId('rw.paid'), rw, { share: false, cum: false }, app).at('2026-11-20').total, 1.5);
  assert.equal(buildTime(byId('rw.paid'), rw, { share: false, cum: false }, app).at('2026-11-22').total, null);
  // two mirrored sides with a net: deposits less withdrawals
  const ac = { dates, deposits: [100, 50, 10], withdrawals: [40, 80, null] };
  const flows = buildTime({ ...byId('dp.flows'), split: 'none' }, ac, { share: false, cum: false }, app);
  assert.equal(flows.at('2026-11-21').total, -30);
  assert.equal(flows.at('2026-11-22').total, 10);
  // one series: no whole, its one part
  const tvl = { dates, total: [1, 2, 3] };
  assert.deepEqual(buildTime(byId('ov.tvl'), tvl, { share: false, cum: false }, app).at('2026-11-22'), { parts: [{ col: 'total', label: 'TVL', color: 'blue', value: 3 }], total: null });
  // a report period's frame is keyed by its end date
  const fin = { periods: [{ start: '2026-10-30', end: '2026-11-13', spreads_paid: 5 }, { start: '2026-11-13', end: '2026-11-27', spreads_paid: 6 }] };
  assert.equal(buildTime({ ...byId('ov.revenue'), shape: 'periods' }, fin, { share: false, cum: false }, { G: { range: 'all', f: {} } }).at('2026-11-27').parts[0].value, 6);
});

test('the inspector loads only on first use and its hooks stay in place', async () => {
  const read = f => readFile(new URL(`../site/${f}`, import.meta.url), 'utf8');
  const [html, app, chart, route] = await Promise.all([read('index.html'), read('js/app.js'), read('js/chart.js'), read('js/route.js')]);
  // nothing of it on the first paint: no preload, no stylesheet link, no import from the first screen's modules
  assert.ok(!/inspect/.test(html));
  assert.ok(!/inspect/.test(route));
  assert.match(app, /import\('\.\/inspect\.js'\)/);
  assert.ok(!/^import .*inspect/m.test(app));
  // a chart asks with `vm:pick`; the run-rate strip's `vm:inspect` stage is taken (preventDefault) before anything loads
  assert.match(chart, /new CustomEvent\('vm:pick'/);
  assert.match(app, /addEventListener\('vm:inspect'[\s\S]{0,200}e\.preventDefault\(\)/);
  const css = await read('css/inspect.css');
  assert.ok(!/dashed/.test(css));
  assert.match(css, /@media \(max-width: 760px\)/);
});

test('the panel is made of the dashboard\'s own parts: inspect.css places them and sets no type, colour or radius of its own', async () => {
  const read = f => readFile(new URL(`../site/${f}`, import.meta.url), 'utf8');
  const css = (await read('css/inspect.css')).replace(/\/\*[\s\S]*?\*\//g, '');
  const decls = [...css.matchAll(/([a-z-]+)\s*:\s*([^;{}]+);/g)].map(m => [m[1], m[2].trim()]);
  for (const [prop, value] of decls) {
    // a face, a size, a colour or a radius is always one of the tokens the cards use
    if (/^(font|font-size|font-weight|line-height|letter-spacing|color|border-radius|border-top-left-radius)$/.test(prop)) {
      assert.ok(/^(var\(--[a-z0-9-]+\)\s*\/?\s*)+$|^inherit$/.test(value.replace(/var\(--[a-z0-9-]+\)\s*var/g, 'var(--x) var')) || value.split(/\s+/).every(v => /^var\(--[a-z0-9-]+\)(\/var\(--[a-z0-9-]+\))?$|^inherit$|^0$/.test(v)), `${prop}: ${value}`);
    }
    if (/^background(-color)?$/.test(prop)) assert.ok(/^var\(--[a-z0-9-]+\)$|^none$/.test(value), `${prop}: ${value}`);
    // (the hairline's mask is the cards' own, components.css .card::before)
    if (!/mask/.test(prop)) assert.ok(!/#[0-9a-f]{3,6}\b|rgba?\(/i.test(value), `no colour of its own: ${prop}: ${value}`);
  }
  // the parts: card, tile, the markets table, the statement, the hbar and time charts, all from the pages' own code
  const js = await read('js/inspect.js');
  for (const part of ["class: 'card is-fit'", "'card is-stat'", "t.classList.add('tbl-mk')", "class: 'tbl st'", "type: 'hbar'", 'buildTime(', "class: 'hl-v'", 'new Chart(']) assert.ok(js.includes(part), part);
});
