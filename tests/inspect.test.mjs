// The inspector (specs 03, 22 and 23): which cards' clicks open a panel and what it shows (what moved the point and what
// is inside it, never the tooltip again), what it reads from the day files and the card's own file, a point's history
// and Versus, its address, the slot a date falls in on a time axis (the marker), and the card model's own date
// accessor (`at`) it reads its figures from.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as I from '../site/js/inspect-core.js';
import { slotOf } from '../site/js/ticks.js';
import { CATALOG } from '../site/js/catalog.js';

const byId = id => CATALOG.find(c => c.id === id);
// a day file in spec 02's shape: every market of the day as [ticker, segment, class, volume, open interest, long share]
const MK = [['US100-SWAP', 'swap', 'index', 976000000, 60000000, 0.4], ['BTC-PERP', 'crypto', 'crypto', 372000000, 119000000, 0.5612],
  ['NVDA-PERP', 'tradfi_perp', 'equity', 66000000, 9000000, null], ['XAU-PERP', 'tradfi_perp', 'commodity', 20000000, 4000000, 0.49]]
  .concat(Array.from({ length: 12 }, (_, i) => [`M${i}-PERP`, 'crypto', 'crypto', 1e6 * (12 - i), 1e5, 0.5]));
const DAY = { date: '2026-11-23', volume: { total: 2.9e9 }, markets: MK, listed: ['NVDA-PERP'], removed: ['M11-PERP'] };
// a week earlier: NVDA-PERP not yet listed, BTC-PERP larger, a market since removed
const WEEK = { date: '2026-11-16', markets: [['US100-SWAP', 'swap', 'index', 900000000, 70000000, 0.5], ['BTC-PERP', 'crypto', 'crypto', 500000000, 100000000, 0.6],
  ['XAU-PERP', 'tradfi_perp', 'commodity', 20000000, 4000000, 0.5], ['OLD-PERP', 'crypto', 'crypto', 3000000, 1000000, 0.5]] };
// what a drill reads for a point, as inspect.js gives it
const ctx = (over = {}) => ({ kind: 'day', key: '2026-11-23', cmpKey: '2026-11-16', cur: I.dayMarkets(DAY), cmp: I.dayMarkets(WEEK), history: null, scope: null,
  col: () => null, cmpCol: () => null, file: () => null, colors: {}, view: {}, ...over });
const run = (id, over) => I.drillSections(byId(id), ctx(over));

test('a day is named as the panel prints it', () => {
  assert.equal(I.dayName('2026-11-23'), 'Mon 23 Nov 2026');
  assert.equal(I.dayName('2026-11-23', true), 'Mon 23 Nov');
  assert.equal(I.dayName('2026-03-01'), 'Sun 1 Mar 2026');
});

test('a panel only where a point has something inside it we publish: the third pass\'s table, card by card', () => {
  const named = CATALOG.flatMap(c => (c.drill || []).concat(...(c.panels || []).map(p => p.drill || [])).map(d => (typeof d === 'string' ? d : d.k)));
  for (const k of named) assert.ok(I.DRILLS[k], `drill ${k}`);
  const want = {
    markets: ['ov.volume', 'mk.volume'], markets_oi: ['ov.oi', 'mk.oi', 'mk.ls'], top10: ['mk.concentration'], tradfi_share: ['tf.share'],
    tradfi_class: ['tf.classes'], turnover: ['mk.turnover'], flow: ['mk.flow'], venues: ['mk.peers', 'sh.vol_ex', 'sh.vol_dex', 'sh.oi_ex', 'sh.oi_dex'],
    period: ['ov.revenue', 'ov.profit', 'ov.olp', 'olp.period', 'olp.cum', 'fin.waterfall', 'fin.cumulative', 'fin.statement', 'fin.margins', 'fin.perdollar'],
    deposits: ['dp.flows'], month: ['ac.volper', 'ac.rev_per'],
  };
  for (const [k, ids] of Object.entries(want)) for (const id of ids) assert.deepEqual(I.drillsOf(byId(id)).map(d => d[0]), [k], id);
  // nothing we publish inside their points: accounts, levels, a market's own page, the parts a tooltip gives already
  const none = ['ov.tvl', 'ov.traded', 'ac.traded', 'ac.new', 'ac.states', 'ov.treasury', 'tr.holdings', 'tr.inflow', 'ov.vault', 'olp.vault', 'dp.balances',
    'fin.daily', 'rw.paid', 'ac.rev_top', 'ac.rev_age', 'var.fdv', 'var.launch', 'var.multiples', 'rw.points', 'olp.offset', 'ac.cohorts'];
  for (const id of none) assert.equal(I.drillsOf(byId(id)).length, 0, `${id} has no panel`);
  assert.ok(byId('mk.market').panels.every(p => !p.drill));
  assert.equal(CATALOG.filter(c => I.drillsOf(c).length).length, 28);
  // no drill draws a card's own parts again: segments, classes, a stack's parts, two sides
  for (const k of ['segments', 'classes', 'class_parts', 'parts', 'part_tiles', 'sides', 'traded', 'funded', 'treasury', 'vault', 'implied', 'market', 'flows', 'flow_split']) assert.equal(I.DRILLS[k], undefined, k);
});

test('a day\'s markets, a week\'s added up, a level\'s last day, and each market\'s change', () => {
  const rows = I.dayMarkets(DAY);
  assert.deepEqual(rows[1], { k: 'BTC-PERP', seg: 'crypto', cls: 'crypto', v: 372000000, oi: 119000000, long: 0.5612 });
  assert.equal(I.dayMarkets({ date: 'x' }), null);
  assert.deepEqual(I.scoped(rows, 'tradfi.perp').map(r => r.k), ['NVDA-PERP', 'XAU-PERP']);
  assert.deepEqual(I.scoped(rows, null, ['swap']).map(r => r.k), ['US100-SWAP']);
  for (const k of Object.keys(I.SCOPE_SEGMENTS)) assert.match(k, /^(all|crypto|tradfi)\.(all|perp|swap)$/);
  // a flow's week: each market's volume over the days, open interest from the last; a level's: the last day
  const wk = I.pointMarkets([WEEK, DAY], true);
  assert.equal(wk.find(r => r.k === 'BTC-PERP').v, 872000000);
  assert.equal(wk.find(r => r.k === 'BTC-PERP').oi, 119000000);
  assert.equal(wk.find(r => r.k === 'OLD-PERP').v, 3000000);
  assert.equal(wk[0].k, 'US100-SWAP');
  assert.deepEqual(I.pointMarkets([WEEK, DAY], false).map(r => r.k), rows.map(r => r.k));
  // a week with a day without markets is not added up
  assert.equal(I.pointMarkets([WEEK, { date: 'x' }], true), null);
  // the change of each market in either point, one missing counting as nothing
  const ch = I.changesOf(rows, I.dayMarkets(WEEK), 'v');
  assert.equal(ch.get('BTC-PERP'), -128000000);
  assert.equal(ch.get('NVDA-PERP'), 66000000);
  assert.equal(ch.get('OLD-PERP'), -3000000);
  assert.equal(I.changesOf(rows, null, 'v'), null);
  // the largest eight by size, from the largest increase to the largest decrease, none unmoved
  const big = I.largest([5, -9, 0, 3, -1, 2, 7, -4, 6, 1].map((v, i) => ({ k: `K${i}`, value: v })));
  assert.deepEqual(big.map(r => r.value), [7, 6, 5, 3, 2, -1, -4, -9]);
  assert.equal(I.largest([{ k: 'a', value: 0 }]).length, 0);
});

test('trading volume: what moved the day market by market, the day in its history, every market with its share and change', () => {
  const history = I.historyTiles([1, 2, 3, 4, 5, 6, 7, 8], 7, 'd', 'usd');
  const [chg, hist, mk] = run('ov.volume', { history });
  assert.deepEqual([chg.kind, chg.title, chg.sign, chg.unit], ['bars', 'Largest changes', true, 'usd']);
  assert.deepEqual(chg.rows.map(r => [r.label, r.value, r.color]), [['US100-SWAP', 76000000, 'amber'], ['NVDA-PERP', 66000000, 'coral'], ['M0-PERP', 12000000, 'blue'],
    ['M1-PERP', 11000000, 'blue'], ['M2-PERP', 10000000, 'blue'], ['M3-PERP', 9000000, 'blue'], ['M4-PERP', 8000000, 'blue'], ['BTC-PERP', -128000000, 'blue']]);
  // a market gone since the comparison moved too, though it is not inside the day
  assert.ok(I.largest([...I.changesOf(I.dayMarkets(DAY), I.dayMarkets(WEEK), 'v')].map(([k, value]) => ({ k, value })), 20).some(r => r.k === 'OLD-PERP'));
  assert.equal(hist, history);
  assert.deepEqual([mk.kind, mk.title, mk.cols.map(c => c.label), mk.cap, mk.sort], ['table', 'Markets', ['Market', 'Volume', 'Share', 'Change'], 10, { key: 'v', dir: -1 }]);
  assert.equal(mk.cols[1].sub, '24h');
  assert.equal(mk.rows.length, 16);
  const total = MK.reduce((a, m) => a + m[3], 0);
  assert.equal(mk.rows[0].share, 976000000 / total);
  assert.deepEqual([mk.rows[2].k, mk.rows[2].chg], ['NVDA-PERP', 66000000]);
  assert.deepEqual(mk.rows[0].open, { market: 'US100-SWAP' });
  // no segment or class bars: they are the tooltip
  assert.ok(!run('ov.volume').some(s => /^By /.test(s.title || '')));
  // a scope of one TradFi segment colours by class, as its bands do; a comparison without markets has no changes
  const tf = run('mk.volume', { scope: 'tradfi.perp' });
  assert.deepEqual(tf[0].rows.map(r => [r.label, r.color]), [['NVDA-PERP', 'amber']]);
  assert.deepEqual(tf.find(s => s.k === 'mk').rows.map(r => r.k), ['NVDA-PERP', 'XAU-PERP']);
  const none = run('ov.volume', { cmp: null });
  assert.deepEqual(none.map(s => s.k), ['mk']);
  assert.equal(none[0].rows[0].chg, null);
  // a week: its volume has no 24 hours
  assert.equal(run('ov.volume', { kind: 'bucket' }).find(s => s.k === 'mk').cols[1].sub, null);
});

test('open interest and long/short: changes in open interest, the Markets table\'s long share', () => {
  const [chg, mk] = run('ov.oi');
  assert.equal(chg.rows[0].label, 'BTC-PERP');
  assert.deepEqual(mk.cols.map(c => c.label), ['Market', 'Open interest', 'Long share', 'Change']);
  assert.equal(mk.rows[0].long, 0.5612);
  assert.deepEqual(I.drillsOf(byId('mk.ls')), I.drillsOf(byId('mk.oi')));
});

test('TradFi share and TradFi volume by class: the share\'s two parts with their own change, the TradFi markets only', () => {
  const col = k => ({ 'volume_7d.tradfi': 1.4e10, 'volume_7d.all': 2.1e10 })[k], cmpCol = k => ({ 'volume_7d.tradfi': 1.0e10, 'volume_7d.all': 2.0e10 })[k];
  const [chg, basis, mk] = run('tf.share', { col, cmpCol });
  assert.deepEqual(chg.rows.map(r => [r.label, r.color]), [['US100-SWAP', 'coral'], ['NVDA-PERP', 'amber']]);
  assert.deepEqual(basis.tiles.map(t => [t.title, t.value, t.label, t.chg]), [['TradFi volume', 1.4e10, '7 days', [1.4e10, 1.0e10]], ['All volume', 2.1e10, '7 days', [2.1e10, 2.0e10]]]);
  assert.deepEqual(mk.rows.map(r => [r.k, r.sub]), [['US100-SWAP', 'Indices'], ['NVDA-PERP', 'Equities'], ['XAU-PERP', 'Commodities']]);
  assert.equal(mk.rows[1].share, 66000000 / (976000000 + 66000000 + 20000000));
  assert.deepEqual(I.drillHead(byId('tf.share')), { col: 'share_volume_7d', unit: 'pct' });
  const cls = run('tf.classes');
  assert.deepEqual(cls.find(s => s.k === 'mk').cols.map(c => c.label), ['Market', 'Class', 'Volume', 'Change']);
  assert.equal(I.drillHead(byId('tf.classes')), 'parts');
  assert.deepEqual(I.drillSegs(byId('tf.classes')), ['tradfi_perp', 'swap']);
  assert.equal(I.drillSegs(byId('ov.volume')), null);
});

test('ten largest, volume to open interest and the month\'s listings each show what is inside', () => {
  const [ten] = run('mk.concentration');
  assert.deepEqual([ten.title, ten.rows.length, ten.cap], ['Ten largest markets', 10, null]);
  const [turn] = run('mk.turnover');
  assert.deepEqual(turn.cols.map(c => c.label), ['Market', 'Volume', 'Open interest', 'Volume to open interest']);
  assert.ok(turn.cols.slice(1).every(c => c.sortable));
  assert.equal(turn.rows[0].turn, 976000000 / 60000000);
  const flow = { monthly: { months: ['2026-10', '2026-11'], listed_markets: [[['A-PERP', '2026-10-03']], [['B-PERP', '2026-11-02'], ['C-SWAP', '2026-11-20']]], removed_markets: [[], [['D-PERP', '2026-11-09']]] } };
  const lists = run('mk.flow', { key: '2026-11-01', kind: 'point', cur: null, file: n => (n === 'flow' ? flow : null) });
  assert.deepEqual(lists.map(t => [t.title, t.rows.map(r => r.k)]), [['Listed', ['B-PERP', 'C-SWAP']], ['Removed', ['D-PERP']]]);
  assert.deepEqual(lists[1].rows[0].open, { market: 'D-PERP' });
});

test('Market Share: what moved Omni and each venue, the levels only where the tooltip does not print them', () => {
  const levels = { volume_7d: { dates: ['2026-11-22', '2026-11-23'], omni: [1.8e10, 2.0e10], venues: [{ key: 'binance', name: 'Binance', values: [4.2e11, 4.0e11], pct: [1, 0.05] }, { key: 'hyperliquid', name: 'Hyperliquid', values: [1, 5e10], pct: [1, 0.4] }] } };
  const [chg, t] = run('sh.vol_ex', { cmpKey: '2026-11-22', file: n => (n === 'share_levels' ? levels : null), colors: { binance: 'amber' } });
  assert.deepEqual(chg.rows.map(r => [r.label, r.value, r.color]), [['Omni', 2e9, 'blue'], ['Binance', -2e10, 'amber']]);
  assert.deepEqual(t.rows.map(r => [r.label, r.value, r.chg]), [['Omni', 2.0e10, 2e9], ['Binance', 4.0e11, -2e10]]);
  assert.deepEqual(t.cols.map(c => c.label), ['Venue', 'Volume', 'Change']);
  assert.ok(t.rows[0].self);
  assert.equal(I.drillHead(byId('sh.vol_ex')), 'none');
  // Omni's share of on-chain open interest keeps its own figure; in its venue view the levels are its tooltip's
  assert.equal(I.drillHead(byId('mk.peers')), null);
  const peers = { peers: levels.volume_7d };
  assert.deepEqual(run('mk.peers', { cmpKey: '2026-11-22', file: () => peers, view: { venues: true } })[1].cols.map(c => c.label), ['Venue', 'Change']);
  assert.deepEqual(run('mk.peers', { file: () => null }), []);
});

test('deposits: the accounts behind a day, the net in its history, new and returning unless the card draws them', () => {
  const col = k => ({ depositors: 1020, withdrawers: 763, net_new: 4e5, net_returning: -1.8e6 })[k], cmpCol = k => ({ depositors: 1700, withdrawers: 970 })[k];
  const [acct, split] = run('dp.flows', { col, cmpCol });
  assert.deepEqual(acct.tiles.map(t => [t.title, t.value, t.chg]), [['Accounts that deposited', 1020, [1020, 1700]], ['Accounts that withdrew', 763, [763, 970]]]);
  assert.deepEqual(split.rows.map(r => [r.label, r.color]), [['New accounts', 'teal'], ['Returning accounts', 'blue']]);
  // a week's days do not add up to its accounts; the New and returning split draws the two already
  assert.deepEqual(run('dp.flows', { col, cmpCol, kind: 'bucket' }).map(s => s.k), ['split']);
  assert.deepEqual(run('dp.flows', { col, cmpCol, view: { split: 'cohort' } }).map(s => s.k), ['acct']);
  // the monthly account charts: the parts behind the month's figure, each with its change on the month before
  const m = run('ac.volper', { kind: 'point', col: k => ({ volume: 7.8e10, active_30d: 38766 })[k], cmpCol: k => ({ volume: 5.9e10, active_30d: 39400 })[k] })[0];
  assert.deepEqual(m.tiles.map(t => [t.title, t.unit]), [['Volume', 'usd'], ['Active within 30 days', 'count']]);
  assert.deepEqual(run('ac.rev_per', { kind: 'point', col: () => 29197, cmpCol: () => 34387 })[0].tiles.map(t => t.title), ['Paying accounts']);
});

test('a point in its own history: the averages of the points before it, its rank among all', () => {
  const v = [10, 20, 30, 40, 50, 60, 70, 80, 90];
  const t = I.historyTiles(v, 8, 'd', 'usd');
  assert.deepEqual(t.tiles.map(x => [x.title, x.value, x.text || null, x.label || null]), [['7-day average', 50, null, null], ['Rank', 1, '1 of 9', 'All days']]);
  assert.deepEqual(t.tiles[0].chg, [90, 50]);
  const long = Array.from({ length: 40 }, (_, i) => i);
  assert.deepEqual(I.historyTiles(long, 35, 'd', 'usd').tiles.map(x => x.title), ['7-day average', '30-day average', 'Rank']);
  assert.equal(I.historyTiles(long, 35, 'd', 'usd').tiles[2].text, '5 of 40');
  assert.deepEqual(I.historyTiles(long, 35, 'p', 'usd').tiles.map(x => [x.title, x.label || null]), [['6-period average', null], ['Rank', 'All periods']]);
  assert.deepEqual(I.historyTiles(long, 35, 'w', 'usd').tiles.map(x => x.title), ['6-week average', 'Rank']);
  assert.equal(I.historyTiles(long, 35, 'm', 'usd').tiles[1].label, 'All months');
  // a window with a gap is left out; a point without a figure has none
  assert.deepEqual(I.historyTiles([1, null, 3, 4, 5, 6, 7, 8], 7, 'd', 'usd').tiles.map(x => x.title), ['Rank']);
  assert.equal(I.historyTiles([1, null], 1, 'd', 'usd'), null);
  // weeks and months of a daily series: a flow's days added up, a level's last day
  const keys = ['2026-11-15', '2026-11-16', '2026-11-17', '2026-11-30'];
  assert.deepEqual(I.buckets(keys, [1, 2, 3, 4], 'w', true), { keys: ['2026-11-09', '2026-11-16', '2026-11-30'], values: [1, 5, 4] });
  assert.deepEqual(I.buckets(keys, [1, 2, 3, 4], 'm', false), { keys: ['2026-11-01'], values: [4] });
});

test('Versus: a flow\'s day against the same weekday a week earlier, a level\'s against the day before', () => {
  assert.equal(I.versusDefault('sum'), 'w');
  assert.equal(I.versusDefault('last'), 'd');
  assert.deepEqual(I.versusOptions('sum').map(o => o[1]), ['Week earlier', 'Previous day']);
  assert.deepEqual(I.versusOptions('last').map(o => o[1]), ['Previous day', 'Week earlier']);
  assert.equal(I.versusDay('2026-11-30', 'w'), '2026-11-23');
  assert.equal(I.versusDay('2026-11-30', 'd'), '2026-11-29');
  assert.equal(byId('ov.volume').agg, 'sum');
  assert.equal(byId('ov.oi').agg, 'last');
  assert.deepEqual(I.bucketBefore('2026-11-16', 'w'), { key: '2026-11-09', from: '2026-11-09', to: '2026-11-15' });
  assert.deepEqual(I.bucketBefore('2026-03-01', 'm'), { key: '2026-02-01', from: '2026-02-01', to: '2026-02-28' });
  assert.deepEqual(I.bucketBefore('2026-01-01', 'm'), { key: '2025-12-01', from: '2025-12-01', to: '2025-12-31' });
});

test('a day\'s listings and removals within the card\'s scope', () => {
  assert.deepEqual(I.listingsOf(DAY, null, null), { listed: ['NVDA-PERP'], removed: ['M11-PERP'] });
  assert.deepEqual(I.listingsOf(DAY, 'tradfi.perp', null), { listed: ['NVDA-PERP'], removed: [] });
  assert.deepEqual(I.listingsOf(DAY, null, ['swap']), null);
  assert.equal(I.listingsOf(null, null, null), null);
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
  assert.match(card, /m\.pick = !!\(cfg\.drill && cfg\.drill\.length\) && !\(m\.x && m\.x\.some\(x => \/T\/\.test\(x\.key\)\)\)/);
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
  assert.deepEqual(I.wanted(q('card=ov.volume&at=2026-11-23')), { card: 'ov.volume', at: '2026-11-23', by: null, vs: null });
  assert.deepEqual(I.wanted(q('card=ov.volume&at=2026-11-23&vs=d')), { card: 'ov.volume', at: '2026-11-23', by: null, vs: 'd' });
  assert.deepEqual(I.wanted(q('card=mk.volume&at=2026-11-01&by=m')), { card: 'mk.volume', at: '2026-11-01', by: 'm', vs: null });
  // a half-hourly reading holds nothing we publish: it names no level, nor does the strip's old stage
  assert.equal(I.wanted(q('at=2026-12-02T14%3A30Z')), null);
  assert.equal(I.wanted(q('stage=gross_revenue')), null);
  for (const bad of ['at=23-11-2026', 'at=2026-11-23T14:30', 'stage=nope', 'card=x', '']) assert.equal(I.wanted(q(bad)), null, bad);
  // a second version's segment, a stray grain or Versus, a malformed card: dropped
  assert.deepEqual(I.wanted(q('at=2026-11-23&by=x&vs=y&seg=swap&card=a"b')), { card: null, at: '2026-11-23', by: null, vs: null });
  const lv = { v: 'day', card: 'ov.volume', key: '2026-11-26', vs: 'd' };
  assert.deepEqual(I.addressOf(lv), [['at', '2026-11-26'], ['vs', 'd']]);
  assert.deepEqual(I.addressOf({ v: 'bucket', key: '2026-11-01', by: 'm', vs: 'd' }), [['at', '2026-11-01'], ['by', 'm']]);
  const w = I.wanted(q('card=ov.volume&at=2026-11-26&vs=w'));
  assert.ok(I.same(lv, w, 'ov.volume'));
  assert.ok(!I.same(lv, w, 'ov.oi'));
  assert.ok(!('STAGES' in I) && !('stampName' in I));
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
  for (const part of ["class: 'card is-fit'", "'card is-stat'", "t.classList.add('tbl-mk')", "class: 'tbl st'", "type: 'hbar'", 'buildTime(', "class: 'hl-v'", 'new Chart(', "class: 'ctl ins-vs'", 'renderTable({ cols: s.cols, rows: s.rows, sort: s.sort, onSort: s.onSort']) assert.ok(js.includes(part), part);
});
