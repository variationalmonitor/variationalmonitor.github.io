// The inspector (specs 03 and 22): what each card's click opens (its drills), what they read from a day file and the
// card's own file, where their rows lead, its address, the slot a date falls in on a time axis (the marker), and the
// card model's own date accessor (`at`) it reads its figures from.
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
    classes: { crypto: 1.06e9, equity: 1.5e8, etf: 6e7, index: 1.48e9, commodity: 1.979283e8, fx: 0, pre_ipo: 0 },
    markets: [['US100-SWAP', 976000000.0, 'swap', 'index'], ['BTC-PERP', 372000000.0, 'crypto', 'crypto'], ['NVDA-PERP', 66e6, 'tradfi_perp', 'equity']]
      .concat(Array.from({ length: 22 }, (_, i) => [`M${i}-PERP`, 1e6 * (22 - i), 'crypto', 'crypto'])),
    n: 598,
    // the volume of every market with a row that day, by segment: what a market's share is of
    market_total: { crypto: 1.0e9, tradfi_perp: 2.0e8, swap: 1.8e9 },
  },
  oi: { total: 652000000.0, segments: { crypto: 3e8, tradfi_perp: 1.5e8, swap: 2.02e8 }, markets: [['BTC-PERP', 119000000.0, 'crypto', 'crypto', 0.5612], ['US100-SWAP', 6e7, 'swap', 'index', 0.4]] },
  revenue: { implied: 431201.5, period_to_date: 4011873.25 },
  accounts: { traded: 12988, active: 18402, first_funded: 412, funded_to_date: 251004 },
  flows: { deposits: 1.2e7, withdrawals: 9.8e6 },
  tvl: 274000000.0,
  treasury: { balance: 14861041.0, inflow: 86240.3 },
  turnover: { 'all.all': { crypto: { volume: 9.2e8, oi: 3.1e8 }, swap: { volume: 1.7e9, oi: 1.9e8 } } },
  listed: ['POPMART-PERP'], removed: [], events: ['Public Mainnet'], period: '2026-11-27',
};
// what a drill reads for a date, as inspect.js gives it: the card's own file at the date and the day file
const ctx = (over = {}) => ({ key: '2026-11-23', day: DAY, parts: [], seg: null, col: () => null, prevCol: () => null, file: () => null, scope: null, own: null, unit: 'usd', valueName: 'Volume', measure: 'volume', ...over });
const run = (id, over) => I.drillSections(byId(id), ctx(over));

test('a day and a reading are named as the panel prints them', () => {
  assert.equal(I.dayName('2026-11-23'), 'Mon 23 Nov 2026');
  assert.equal(I.dayName('2026-11-23', true), 'Mon 23 Nov');
  assert.equal(I.dayName('2026-03-01'), 'Sun 1 Mar 2026');
  assert.equal(I.stampName('2026-12-02T14:30Z'), 'Wed 2 Dec 2026, 14:30 UTC');
  assert.equal(I.stampName('2026-12-02T14:30Z', true), '14:30 UTC');
});

test('each card is matched to the measure of the day it draws, by its file and series', () => {
  const cfg = (id, option) => { const e = byId(id), o = option && e.controls[0].options.find(x => x.v === option); return { ...e, ...(o && o.set) }; };
  const want = { 'ov.volume': 'volume', 'mk.volume': 'volume', 'ov.oi': 'oi', 'mk.oi': 'oi', 'fin.daily': 'revenue', 'ov.tvl': 'tvl', 'dp.flows': 'flows', 'tr.inflow': 'inflow', 'tr.holdings': null, 'ov.traded': 'traded' };
  for (const [id, m] of Object.entries(want)) assert.equal(I.measureOf(byId(id), cfg(id, byId(id).controls ? byId(id).controls[0].default || byId(id).controls[0].options[0].v : null)), m, id);
  assert.equal(I.measureOf(byId('ac.traded'), cfg('ac.traded', '7d')), 'traded');
  assert.equal(I.measureOf(byId('ac.volper'), byId('ac.volper')), null);
});

test('each card opens its own content: every drill the catalog names exists, and no generic list is left', () => {
  const named = CATALOG.flatMap(c => (c.drill || []).concat(...(c.panels || []).map(p => p.drill || [])).map(d => (typeof d === 'string' ? d : d.k)));
  for (const k of named) assert.ok(I.DRILLS[k], `drill ${k}`);
  // spec 22's table: these cards open something of their own; the rest are not clickable
  const open = ['ov.volume', 'mk.volume', 'ov.oi', 'mk.oi', 'tf.share', 'tf.classes', 'mk.concentration', 'mk.ls', 'mk.turnover', 'mk.flow', 'fin.daily',
    'ov.revenue', 'ov.profit', 'ov.olp', 'olp.period', 'olp.cum', 'fin.waterfall', 'fin.cumulative', 'fin.statement', 'fin.margins', 'fin.perdollar',
    'ov.tvl', 'dp.balances', 'dp.flows', 'ov.traded', 'ac.traded', 'ac.new', 'ac.states', 'tr.holdings', 'tr.inflow', 'ov.treasury', 'ov.vault', 'olp.vault',
    'sh.vol_ex', 'sh.vol_dex', 'sh.oi_ex', 'sh.oi_dex', 'mk.peers', 'rw.paid', 'ac.volper', 'ac.rev_per', 'ac.rev_top', 'ac.rev_age'];
  for (const id of open) assert.ok(I.drillsOf(byId(id)).length, `${id} has a drill`);
  for (const id of ['var.fdv', 'var.launch', 'var.multiples', 'rw.points', 'olp.offset', 'ac.cohorts']) assert.equal(I.drillsOf(byId(id)).length, 0, `${id} is not clickable`);
  // Overview's Accounts that traded opens what its home card opens
  assert.deepEqual(byId('ov.traded').drill, byId('ac.traded').drill);
  assert.ok(byId('mk.market').panels.every(p => p.drill && p.drill[0] === 'market'));
  // Trading volume and TradFi share no longer open the same thing
  assert.notDeepEqual(byId('ov.volume').drill, byId('tf.share').drill);
  assert.equal(I.sameDay, undefined);
  assert.equal(I.SAME_DAY, undefined);
});

test('a day\'s markets within the Markets page\'s scope, each with its share of the volume of every market in it', () => {
  const v = I.blockOf(DAY, 'volume');
  assert.deepEqual(I.segments(v).map(x => [x.label, x.color]), [['Crypto perpetuals', 'blue'], ['TradFi perpetuals', 'coral'], ['Swaps', 'amber']]);
  assert.equal(I.marketRows(v, null, null).length, 25);
  assert.deepEqual(I.marketRows(v, 'tradfi.swap', null).map(r => r.k), ['US100-SWAP']);
  assert.deepEqual(I.marketRows(v, 'all.perp', null).slice(0, 2).map(r => r.k), ['BTC-PERP', 'NVDA-PERP']);
  assert.equal(I.marketRows(v, 'tradfi.all', null).length, 2);
  assert.deepEqual(I.marketRows(v, null, 'tradfi_perp').map(r => r.k), ['NVDA-PERP']);
  assert.equal(I.marketTotal(v, null), 3.0e9);
  assert.equal(I.marketTotal(v, 'crypto.all'), 1.0e9);
  assert.equal(I.marketTotal(v, 'tradfi.all'), 2.0e9);
  assert.equal(I.marketTotal({ total: 5 }, null), null);
  assert.equal(I.marketRows(I.blockOf(DAY, 'oi'), null, null)[0].long, 0.5612);
  for (const k of Object.keys(I.SCOPE_SEGMENTS)) assert.match(k, /^(all|crypto|tradfi)\.(all|perp|swap)$/);
});

test('trading volume: the clicked chart\'s own segments in its own colours, the classes, the largest markets with their shares', () => {
  // Overview's chart splits Crypto and TradFi: the panel shows exactly those
  const parts = [{ col: 'split.crypto', label: 'Crypto', color: 'blue', value: 1.06e9 }, { col: 'split.tradfi', label: 'TradFi', color: 'coral', value: 1.89e9 }];
  const [seg, cls, mk] = run('ov.volume', { parts });
  assert.deepEqual([seg.kind, seg.title, seg.rows.map(r => [r.label, r.color])], ['bars', 'By segment', [['Crypto', 'blue'], ['TradFi', 'coral']]]);
  // classes largest first, as the market map colours them, none at zero
  assert.deepEqual(cls.rows.map(r => [r.label, r.color]), [['Indices', 'coral'], ['Crypto', 'blue'], ['Commodities', 'rose'], ['Equities', 'amber'], ['ETFs', 'sand']]);
  assert.deepEqual([mk.kind, mk.title, mk.cols.map(c => c.label), mk.cap], ['table', 'Largest markets', ['Market', 'Volume', 'Share'], 10]);
  assert.equal(mk.rows[0].share, 976000000.0 / 3.0e9);
  assert.deepEqual(mk.rows[0].open, { market: 'US100-SWAP' });
  // the Markets page in one scope: its bands, its markets, no whole-of-Omni classes; a TradFi tab's bands are classes
  const crypto = run('mk.volume', { scope: 'crypto.all', parts: [{ col: 'volume.bands.crypto', label: 'Crypto perpetuals', color: 'blue', value: 1.06e9 }] });
  assert.deepEqual(crypto.map(s => s.k), ['mk']);
  assert.equal(crypto[0].rows[0].share, 372000000.0 / 1.0e9);
  const tf = run('mk.volume', { scope: 'tradfi.perp', parts: [{ col: 'volume.bands.equity', label: 'Equities', color: 'amber', value: 5 }, { col: 'volume.bands.index', label: 'Indices', color: 'coral', value: 7 }] });
  assert.equal(tf[0].title, 'By asset class');
  // Overview's open interest has one line: the day's three segments, then the markets with their long share
  const [s2, m2] = run('ov.oi', { measure: 'oi', valueName: 'Open interest' });
  assert.deepEqual(s2.rows.map(r => r.label), ['Crypto perpetuals', 'TradFi perpetuals', 'Swaps']);
  assert.deepEqual(m2.cols.map(c => c.label), ['Market', 'Open interest', 'Long share']);
  assert.equal(m2.rows[0].long, 0.5612);
});

test('TradFi share and TradFi volume by class: the basis the card divides, the TradFi classes and markets only', () => {
  const col = c => ({ 'volume_7d.tradfi': 1.4e10, 'volume_7d.all': 2.1e10, share_volume_7d: 0.6667 })[c];
  const [basis, cls, mk] = run('tf.share', { col });
  assert.deepEqual(basis.tiles.map(t => [t.title, t.value, t.label]), [['TradFi volume', 1.4e10, '7 days'], ['All volume', 2.1e10, '7 days']]);
  assert.ok(!cls.rows.some(r => r.k === 'crypto'));
  assert.deepEqual(mk.rows.map(r => r.k), ['US100-SWAP', 'NVDA-PERP']);
  assert.equal(mk.rows[1].share, 66e6 / 3.0e9);
  assert.deepEqual(I.drillHead(byId('tf.share')), { col: 'share_volume_7d', unit: 'pct' });
  const parts = [{ col: 'volume_cls.equity', label: 'Equities', color: 'amber', value: 1 }, { col: 'volume_cls.index', label: 'Indices', color: 'coral', value: 9 }];
  const [byClass, withClass] = run('tf.classes', { parts });
  assert.deepEqual(byClass.rows.map(r => r.label), ['Indices', 'Equities']);
  assert.deepEqual(withClass.cols.map(c => c.label), ['Market', 'Class', 'Volume']);
  assert.equal(I.drillHead(byId('tf.classes')), 'none');
});

test('ten largest, long/short, volume to open interest and the month\'s listings each open their own', () => {
  const [ten] = run('mk.concentration');
  assert.equal(ten.rows.length, 10);
  assert.equal(ten.cap, null);
  const [sides, mk] = run('mk.ls', { col: c => ({ long: 3.7e8, short: 2.6e8 })[c], measure: null });
  assert.deepEqual(sides.tiles.map(t => t.title), ['Long open interest', 'Short open interest']);
  assert.equal(mk.cols[2].label, 'Long share');
  // a half-hourly reading has no day file: its two sides only
  assert.deepEqual(run('mk.ls', { day: null, col: c => ({ long: 1, short: 2 })[c] }).map(s => s.k), ['sides']);
  const parts = [{ col: 'turnover.crypto', label: 'Crypto perpetuals', color: 'blue', value: 2.97 }, { col: 'turnover.swap', label: 'Swaps', color: 'amber', value: 8.95 }];
  const [turn] = run('mk.turnover', { scope: 'all.all', parts });
  assert.deepEqual(turn.rows.map(r => [r.label, r.volume, r.oi, r.ratio]), [['Crypto perpetuals', 9.2e8, 3.1e8, 2.97], ['Swaps', 1.7e9, 1.9e8, 8.95]]);
  assert.deepEqual(turn.cols.map(c => c.label), ['Segment', 'Volume', 'Open interest', 'Ratio']);
  const flow = { monthly: { months: ['2026-10', '2026-11'], listed: [1, 2], removed: [0, 1], listed_markets: [[['A-PERP', '2026-10-03']], [['B-PERP', '2026-11-02'], ['C-SWAP', '2026-11-20']]], removed_markets: [[], [['D-PERP', '2026-11-09']]] } };
  const lists = run('mk.flow', { key: '2026-11-01', day: null, file: n => (n === 'flow' ? flow : null) });
  assert.deepEqual(lists.map(t => [t.title, t.rows.map(r => r.k)]), [['Listed', ['B-PERP', 'C-SWAP']], ['Removed', ['D-PERP']]]);
  assert.deepEqual(lists[1].rows[0].open, { market: 'D-PERP' });
});

test('money, accounts and the treasury: tiles of that day, none repeating the header\'s figure', () => {
  const fin = { periods: [{ start: '2026-11-13', end: '2026-11-27' }] };
  const [imp] = run('fin.daily', { file: n => (n === 'financials' ? fin : null) });
  assert.deepEqual(imp.tiles.map(t => [t.title, t.value]), [['Protocol Treasury inflow', 86240.3], ['Period to date', 4011873.25]]);
  assert.equal(imp.tiles[1].label, '13–27 Nov 2026');
  assert.deepEqual(imp.tiles[1].open, { period: '2026-11-27' });
  // a day after the latest report: the period in progress, which no report opens yet
  const late = run('fin.daily', { key: '2026-11-30', file: n => (n === 'financials' ? fin : null) })[0].tiles[1];
  assert.equal(late.label, '27 Nov – 11 Dec 2026');
  assert.equal(late.open, null);
  // TVL: deposits, withdrawals and the difference; on Deposits and withdrawals the header is the difference
  assert.deepEqual(run('ov.tvl')[0].tiles.map(t => [t.title, t.value]), [['Deposits', 1.2e7], ['Withdrawals', 9.8e6], ['Net deposits', 2.2e6]]);
  const [fl, split] = run('dp.flows', { own: 'net', col: c => ({ net_new: 4e5, net_returning: 1.8e6 })[c] });
  assert.deepEqual(fl.tiles.map(t => t.title), ['Deposits', 'Withdrawals']);
  assert.deepEqual(split.rows.map(r => [r.label, r.color]), [['New accounts', 'teal'], ['Returning accounts', 'blue']]);
  const acc = c => ({ traded_1d: 12988, traded_7d: 21000, traded_30d: 30400, first_funded: 412 })[c];
  assert.deepEqual(run('ac.traded', { own: 'traded_1d', col: acc })[0].tiles.map(t => t.title), ['Traded within 7 days', 'Traded within 30 days', 'Accounts first funded']);
  assert.deepEqual(run('ac.new')[0].tiles.map(t => [t.title, t.value]), [['Accounts funded to date', 251004]]);
  const tre = c => ({ inflow: 86240.3, outflow: 0, balance: 14861041.0 })[c];
  assert.deepEqual(run('tr.holdings', { own: 'balance', col: tre })[0].tiles.map(t => t.title), ['Inflow', 'Outflow', 'Implied gross revenue']);
  assert.deepEqual(run('tr.inflow', { own: 'inflow', col: tre })[0].tiles.map(t => t.title), ['Outflow', 'Holdings', 'Implied gross revenue']);
  const vault = run('ov.vault', { own: 'vault_balance', col: () => 5.5e6, prevCol: () => 5.2e6 })[0].tiles[0];
  assert.deepEqual([vault.title, vault.value], ['Change on the day', 3e5]);
  assert.deepEqual(run('rw.paid', { parts: [{ col: 'referral', label: 'Referral rewards', value: 1200 }, { col: 'loss_refund', label: 'Loss refunds', value: null }] })[0].tiles.map(t => t.title), ['Referral rewards']);
  assert.deepEqual(run('ac.states', { unit: 'count', parts: [{ col: 'states.holding', label: 'Holding a balance', color: 'blue', value: 9 }] })[0].title, 'By state');
  assert.deepEqual(run('ac.rev_per', { own: 'per_account', col: c => ({ accounts: 29197, per_account: 422.39, median: 9.2 })[c] })[0].tiles.map(t => t.title), ['Paying accounts', 'Median']);
  assert.deepEqual(run('ac.volper', { own: 'vol_per_active', col: c => ({ volume: 6e10, active_30d: 35778 })[c] })[0].tiles.map(t => t.title), ['Volume', 'Active within 30 days']);
});

test('Market Share: Omni and each venue of the chart that day, with Omni as a percentage of each', () => {
  const levels = { volume_7d: { dates: ['2026-11-22', '2026-11-23'], omni: [1, 2.0e10], venues: [{ key: 'binance', name: 'Binance', values: [1, 4.0e11], pct: [1, 0.05] }, { key: 'hyperliquid', name: 'Hyperliquid', values: [1, 5e10], pct: [1, 0.4] }] } };
  const [t] = run('sh.vol_ex', { file: n => (n === 'share_levels' ? levels : null) });
  assert.deepEqual(t.rows.map(r => [r.label, r.value, r.pct]), [['Omni', 2.0e10, null], ['Binance', 4.0e11, 0.05]]);
  assert.ok(t.rows[0].self);
  assert.deepEqual(t.cols.map(c => c.label), ['Venue', 'Volume', 'Omni as % of venue']);
  assert.equal(I.drillHead(byId('sh.vol_ex')), 'none');
  assert.deepEqual(run('mk.peers', { file: () => null }), []);
  // Omni's share of on-chain open interest keeps its own figure, the one line it draws
  assert.equal(I.drillHead(byId('mk.peers')), null);
});

test('a market\'s own page: its figures for the day in its cards\' colours, the header\'s own left out', () => {
  const m = { vol24h: 3.6e8, oi: 1.09e8, oi_long: 7.06e7, oi_short: 3.8e7, funding_ann: -0.038, ls_ratio: 1.86, slip1k_bps: 0.5, slip100k_bps: 0.5, slip1m_bps: 2.6 };
  const [main, sides, slip] = I.drillSections({ drill: ['market'] }, ctx({ own: 'oi', col: c => m[c] }));
  assert.deepEqual(main.tiles.map(t => t.title), ['Volume, trailing 24h', 'Funding, annualised', 'Long/short ratio']);
  assert.deepEqual(sides.rows.map(r => r.color), ['long', 'short']);
  assert.deepEqual(slip.rows.map(r => [r.label, r.color]), [['$1K', 'ramp:1'], ['$100K', 'ramp:3'], ['$1M', 'ramp:5']]);
  // a swap shows its two financing rates in place of funding
  const swap = I.drillSections({ drill: ['market'] }, ctx({ own: 'vol24h', col: c => ({ ...m, funding_ann: null, fin_long_ann: 0.05, fin_short_ann: 0.03 })[c] }))[0];
  assert.deepEqual(swap.tiles.map(t => t.title), ['Open interest, one-sided', 'Longs pay', 'Shorts receive', 'Long/short ratio']);
});

test('the header names what its figure is where the card\'s own label does, and nothing more', () => {
  const cfgOf = (id, v) => { const e = byId(id), c = e.controls && e.controls[0], o = c && c.options.find(x => x.v === (v || c.default || c.options[0].v)); return { ...e, ...(o && o.set) }; };
  const label = (id, v) => I.cardLabel(byId(id).headline, cfgOf(id, v));
  assert.equal(label('dp.flows'), 'Net');
  assert.equal(label('ov.oi'), 'One-sided');
  assert.equal(label('ov.oi', 'dual'), 'Dual-sided');
  assert.equal(label('ov.traded', '7d'), 'Within 7 days');
  assert.equal(label('ac.states'), 'Holding a balance');
  // the range and the words that only say over what span the card adds up print nothing
  for (const id of ['ov.volume', 'mk.volume', 'fin.daily', 'ov.revenue', 'ov.tvl', 'ac.volper', 'rw.paid']) assert.equal(label(id), '', id);
  const oi = byId('mk.market').panels.find(p => p.key === 'oi');
  assert.equal(I.cardLabel(oi.headline, oi), 'One-sided');
  assert.equal(I.cardLabel(null, {}), '');
});

test('a chart answers a click only where its card says what the click opens', async () => {
  const read = f => readFile(new URL(`../site/${f}`, import.meta.url), 'utf8');
  const [chart, card] = await Promise.all([read('js/chart.js'), read('js/card.js')]);
  assert.match(chart, /const pickable = m => !!m && m\.pick === true/);
  assert.match(card, /m\.pick = !!\(cfg\.drill && cfg\.drill\.length\)/);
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
  // the run-rate strip's stages are gone with the strip: a stage names nothing
  assert.equal(I.wanted(q('stage=gross_revenue')), null);
  for (const bad of ['at=23-11-2026', 'at=2026-11-23T14:30', 'stage=nope', 'card=x', '']) assert.equal(I.wanted(q(bad)), null, bad);
  assert.deepEqual(I.wanted(q('at=2026-11-23&by=x&seg=bogus&card=a"b')), { card: null, at: '2026-11-23', by: null, seg: null });
  // a level's own parameters and back
  const lv = { v: 'day', card: 'ov.volume', key: '2026-11-26', seg: 'swap' };
  assert.deepEqual(I.addressOf(lv), [['at', '2026-11-26'], ['seg', 'swap']]);
  assert.deepEqual(I.addressOf({ v: 'bucket', key: '2026-11-01', by: 'm' }), [['at', '2026-11-01'], ['by', 'm']]);
  const w = I.wanted(q('card=ov.volume&at=2026-11-26&seg=swap'));
  assert.ok(I.same(lv, w, 'ov.volume'));
  assert.ok(!I.same({ ...lv, seg: undefined }, w, 'ov.volume'));
  assert.ok(!I.same(lv, w, 'ov.oi'));
  assert.ok(!('STAGES' in I));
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
  // a chart asks with `vm:pick`; nothing sends a stage any more, so the shell listens for none
  assert.match(chart, /new CustomEvent\('vm:pick'/);
  assert.ok(!/vm:inspect/.test(app));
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
