// The inspector (specs 03, 22 and 23): which cards' clicks open a panel and what it shows (what moved the point and what
// is inside it, never the tooltip again), what it reads from the day files and the card's own file, its one comparison
// named by its date, its address, the slot a date falls in on a time axis (the marker), and the card model's own date
// accessor (`at`) it reads its figures from.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as I from '../site/js/inspect-core.js';
import { slotOf } from '../site/js/ticks.js';
import { CATALOG } from '../site/js/catalog.js';

const byId = id => CATALOG.find(c => c.id === id);
// a day file in spec 02's shape: every market of the day as [ticker, segment, class, volume, open interest, long share]
const MK = [['US100-SWAP', 'swap', 'index', 976000000, 60000000, 0.4, 24000000], ['BTC-PERP', 'crypto', 'crypto', 372000000, 119000000, 0.5612, 66782800],
  ['NVDA-PERP', 'tradfi_perp', 'equity', 66000000, 9000000, null, null], ['XAU-PERP', 'tradfi_perp', 'commodity', 20000000, 4000000, 0.49, 1960000]]
  .concat(Array.from({ length: 12 }, (_, i) => [`M${i}-PERP`, 'crypto', 'crypto', 1e6 * (12 - i), 1e5, 0.5, 50000]));
const DAY = { date: '2026-11-23', volume: { total: 2.9e9 }, markets: MK, listed: ['NVDA-PERP'], removed: ['M11-PERP'] };
// a week earlier: NVDA-PERP not yet listed, BTC-PERP larger, a market since removed
const WEEK = { date: '2026-11-16', markets: [['US100-SWAP', 'swap', 'index', 900000000, 70000000, 0.5, 35000000], ['BTC-PERP', 'crypto', 'crypto', 500000000, 100000000, 0.6, 60000000],
  ['XAU-PERP', 'tradfi_perp', 'commodity', 20000000, 4000000, 0.5, 2000000], ['OLD-PERP', 'crypto', 'crypto', 3000000, 1000000, 0.5, 500000]] };
// what a drill reads for a point, as inspect.js gives it
const ctx = (over = {}) => ({ kind: 'day', key: '2026-11-23', cmpKey: '2026-11-16', cur: I.dayMarkets(DAY), cmp: I.dayMarkets(WEEK), scope: null,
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
    markets: ['ov.volume', 'mk.volume'], markets_oi: ['ov.oi', 'mk.oi'], ls: ['mk.ls'], top10: ['mk.concentration'], tradfi_share: ['tf.share'],
    tradfi_class: ['tf.classes'], flow: ['mk.flow'], venues: ['mk.peers', 'sh.vol_ex', 'sh.vol_dex', 'sh.oi_ex', 'sh.oi_dex'],
    period: ['ov.profit', 'ov.olp', 'olp.period'], deposits: ['dp.flows'], month: ['ac.volper', 'ac.rev_per'],
    retentionWeek: ['ac.weekly_retention', 'rt.activity', 'rt.tiers', 'rt.compare', 'rt.trend', 'ac.trader_cohorts'],
  };
  for (const [k, ids] of Object.entries(want)) for (const id of ids) assert.deepEqual(I.drillsOf(byId(id)).map(d => d[0]), [k], id);
  // nothing we publish inside their points: accounts, levels, a market's own page, the parts a tooltip gives already;
  // nor anything a page does not show already: the Markets table again (turnover), the statement by period and the
  // daily chart again (Operating Results, the cumulative OLP PnL)
  const none = ['ov.tvl', 'ov.traded', 'ac.traded', 'ac.new', 'ac.states', 'ov.treasury', 'tr.holdings', 'tr.inflow', 'ov.vault', 'olp.vault', 'dp.balances',
    'fin.daily', 'rw.paid', 'ac.rev_top', 'ac.rev_age', 'var.fdv', 'var.launch', 'var.multiples', 'rw.points', 'olp.offset',
    'ov.weekly_retention',
    'mk.turnover', 'fin.waterfall', 'fin.cumulative', 'fin.statement', 'fin.margins', 'fin.perdollar', 'olp.cum',
    // Overview's Gross revenue is the daily figure since 4 Dec 2026: a day of revenue has nothing inside we publish
    'ov.revenue'];
  for (const id of none) assert.equal(I.drillsOf(byId(id)).length, 0, `${id} has no panel`);
  assert.ok(byId('mk.market').panels.every(p => !p.drill));
  assert.equal(CATALOG.filter(c => I.drillsOf(c).length).length, 26);
  // no drill draws a card's own parts again: segments, classes, a stack's parts, two sides
  for (const k of ['segments', 'classes', 'class_parts', 'parts', 'part_tiles', 'sides', 'traded', 'funded', 'treasury', 'vault', 'implied', 'market', 'flows', 'flow_split', 'turnover']) assert.equal(I.DRILLS[k], undefined, k);
  // the four period panels that stay each name their own parts; ac.rev_per both of its ratio's
  // Overview's Gross revenue keeps its title and draws the daily figure Operating Results' daily card draws, its home
  const rev = byId('ov.revenue'), daily = byId('fin.daily');
  assert.deepEqual([rev.title, rev.file, rev.pointer, rev.series[0].col], ['Gross revenue', daily.file, 'fin.daily', daily.series[0].col]);
  assert.deepEqual([rev.headline.rule, rev.headline.label, rev.headline.at.all.rule], ['sum', '{range} total', 'mean']);
  assert.deepEqual(I.drillsOf(byId('ov.profit'))[0][1].parts.map(p => p[1]), ['Gross revenue', 'Market-making costs', 'Rewards']);
  for (const id of ['ov.olp', 'olp.period']) assert.deepEqual(I.drillsOf(byId(id))[0][1].parts.map(p => p[1]), ['Net profit', 'Protocol Treasury inflow']);
  assert.deepEqual(I.drillsOf(byId('olp.period'))[0][1].views.unit.bps.map(p => p[1]), ['OLP PnL', 'Volume']);
  assert.deepEqual(I.drillsOf(byId('ac.rev_per'))[0][1].cols.map(p => p[1]), ['Implied gross revenue', 'Paying accounts']);
});

test('a day\'s markets, a week\'s added up, a level\'s last day, and each market\'s change', () => {
  const rows = I.dayMarkets(DAY);
  assert.deepEqual(rows[1], { k: 'BTC-PERP', seg: 'crypto', cls: 'crypto', v: 372000000, oi: 119000000, long: 0.5612, lms: 14565600, pxOpen: null, pxClose: null, pxChg: null });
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

test('trading volume: every market with its share and change, then the day\'s map; no chart of the changes, no history tiles', () => {
  const secs = run('ov.volume', { cmpName: 'Mon 16 Nov', cmpShort: '16 Nov' });
  // the owner: the changes by market are the table's Change column, so no chart repeats them; the day's market map
  // comes last (the whole day at once, not a re-cut of the table's first rows); one comparison, so no tiles of the day
  // against its averages and no rank (4 Dec 2026)
  assert.deepEqual(secs.map(s => s.kind), ['table', 'map']);
  const [mk] = secs;
  // a market gone since the comparison moved too, though it is not inside the day
  assert.ok(I.largest([...I.changesOf(I.dayMarkets(DAY), I.dayMarkets(WEEK), 'v')].map(([k, value]) => ({ k, value })), 20).some(r => r.k === 'OLD-PERP'));
  assert.deepEqual([mk.kind, mk.title, mk.cols.map(c => c.label), mk.cap, mk.sort], ['table', 'Markets', ['Market', 'Volume', 'Share', 'Change'], 10, { key: 'v', dir: -1, abs: false }]);
  // the Change column names what it is against by its date, as Price carries 24h
  assert.equal(mk.cols[3].sub, 'vs 16 Nov');
  assert.equal(run('ov.volume').find(s => s.k === 'mk').cols[3].sub, null);
  assert.equal(mk.cols[1].sub, null);   // no 24h: the header gives the day
  assert.equal(mk.rows.length, 16);
  const total = MK.reduce((a, m) => a + m[3], 0);
  assert.equal(mk.rows[0].share, 976000000 / total);
  assert.deepEqual([mk.rows[2].k, mk.rows[2].chg], ['NVDA-PERP', 66000000]);
  assert.deepEqual(mk.rows[0].open, { market: 'US100-SWAP' });
  // no segment or class bars: they are the tooltip
  assert.ok(!run('ov.volume').some(s => /^By /.test(s.title || '')));
  // a scope holds its own markets only; a comparison without markets has no changes
  const tf = run('mk.volume', { scope: 'tradfi.perp' });
  assert.deepEqual(tf.find(s => s.k === 'mk').rows.map(r => r.k), ['NVDA-PERP', 'XAU-PERP']);
  const none = run('ov.volume', { cmp: null });
  assert.deepEqual(none.map(s => s.k), ['mk', 'map']);
  assert.equal(none[0].rows[0].chg, null);
  // a span of days (TradFi share's seven) says so
  assert.equal(run('ov.volume', { days: 7 }).find(s => s.k === 'mk').cols[1].sub, '7 days');
});

test('open interest: changes in open interest, the Markets table\'s long share; long/short: its own, in long minus short', () => {
  const [mk] = run('ov.oi', { cmpName: 'Sun 22 Nov', cmpShort: '22 Nov' });
  assert.equal(mk.cols[3].sub, 'vs 22 Nov');
  assert.deepEqual(mk.cols.map(c => c.label), ['Market', 'Open interest', 'Long share', 'Change']);
  assert.equal(mk.rows[0].long, 0.5612);
  assert.notDeepEqual(I.drillsOf(byId('mk.ls')), I.drillsOf(byId('mk.oi')));
  const [lmk] = run('mk.ls');
  // BTC: 2 x 66.8M - 119M = +14.6M against 2 x 60M - 100M = +20M a week earlier
  assert.equal(lmk.rows.find(r => r.k === 'BTC-PERP').chg, 14565600 - 20000000);
  assert.deepEqual(lmk.cols.map(c => c.label), ['Market', 'Long minus short', 'Long share', 'Change']);
  // the largest imbalances first, either sign; a market without long open interest has no row
  assert.deepEqual(lmk.rows.slice(0, 3).map(r => [r.k, r.lms]), [['BTC-PERP', 14565600], ['US100-SWAP', -12000000], ['XAU-PERP', -80000]]);
  assert.deepEqual(lmk.sort, { key: 'lms', dir: -1, abs: true });
  assert.ok(!lmk.rows.some(r => r.k === 'NVDA-PERP'));
});

test('TradFi share and TradFi volume by class: the share\'s two parts with their own change, the TradFi markets only', () => {
  const col = k => ({ 'volume_7d.tradfi': 1.4e10, 'volume_7d.all': 2.1e10 })[k], cmpCol = k => ({ 'volume_7d.tradfi': 1.0e10, 'volume_7d.all': 2.0e10 })[k];
  const [basis, mk] = run('tf.share', { col, cmpCol, days: 7, cmpName: '7 days to 16 Nov', cmpShort: '16 Nov' });
  assert.equal(I.versusLabel({ cmpName: '7 days to 16 Nov' }), 'vs 7 days to 16 Nov');
  assert.equal(I.versusLabel({ cmpName: 'Mon 16 Nov' }), 'vs Mon 16 Nov');
  assert.equal(I.versusLabel({}), null);
  // the header says the whole comparison; the column says the day its span ends, so the table fits its card
  assert.equal(mk.cols.find(c => c.label === 'Change').sub, 'vs 16 Nov');
  assert.equal(I.drillDays(byId('tf.share')), 7);
  assert.equal(I.drillDays(byId('ov.volume')), null);
  assert.equal(mk.cols[1].sub, '7 days');
  assert.deepEqual(basis.tiles.map(t => [t.title, t.value, t.label, t.chg]), [['TradFi volume', 1.4e10, '7 days', [1.4e10, 1.0e10]], ['All volume', 2.1e10, '7 days', [2.1e10, 2.0e10]]]);
  assert.deepEqual(mk.rows.map(r => [r.k, r.sub]), [['US100-SWAP', 'Indices'], ['NVDA-PERP', 'Equities'], ['XAU-PERP', 'Commodities']]);
  assert.equal(mk.rows[1].share, 66000000 / (976000000 + 66000000 + 20000000));
  assert.deepEqual(I.drillHead(byId('tf.share')), { col: 'share_volume_7d', unit: 'pct' });
  const cls = run('tf.classes');
  assert.deepEqual(cls.find(s => s.k === 'mk').cols.map(c => c.label), ['Market', 'Volume', 'Change']);
  assert.equal(cls.find(s => s.k === 'mk').rows[0].sub, 'Indices');   // the class beneath the ticker
  assert.equal(I.drillHead(byId('tf.classes')), 'parts');
  assert.deepEqual(I.drillSegs(byId('tf.classes')), ['tradfi_perp', 'swap']);
  assert.equal(I.drillSegs(byId('ov.volume')), null);
});

test('ten largest and the month\'s listings each show what is inside', () => {
  const [ten] = run('mk.concentration');
  assert.deepEqual([ten.title, ten.rows.length, ten.cap], ['Ten largest markets', 10, null]);
  const flow = { monthly: { months: ['2026-10', '2026-11'], listed_markets: [[['A-PERP', '2026-10-03']], [['B-PERP', '2026-11-02'], ['C-SWAP', '2026-11-20']]], removed_markets: [[], [['D-PERP', '2026-11-09']]] } };
  const lists = run('mk.flow', { key: '2026-11-01', kind: 'point', cur: null, file: n => (n === 'flow' ? flow : null) });
  assert.deepEqual(lists.map(t => [t.title, t.rows.map(r => r.k)]), [['Listed', ['B-PERP', 'C-SWAP']], ['Removed', ['D-PERP']]]);
  assert.deepEqual(lists[1].rows[0].open, { market: 'D-PERP' });
});

test('intraday CEX open interest identifies the source time for each displayed venue', () => {
  const key = '2026-12-12';
  const levels = { oi_exchange: { dates: [key], omni: [100], venues: [{ key: 'binance', name: 'Binance', values: [200] }] } };
  const sources = { oi_exchange_intraday: { [key]: { omni_at: key + 'T20:00:00Z', at: key + 'T20:12:30Z' } } };
  const rows = share => run('sh.oi_ex', { key, file: n => n === 'share_levels' ? levels : share })[0].rows;
  assert.deepEqual(rows(sources).map(r => r.sub), ['20:00 UTC', '20:12 UTC']);
  assert.deepEqual(rows({}).map(r => r.sub), [null, null]);
});

test('Market Share: how far Omni and each venue moved, in percent against each venue, the levels without a change', () => {
  const levels = { volume_7d: { dates: ['2026-11-22', '2026-11-23'], omni: [1.6e10, 2.0e10], venues: [{ key: 'binance', name: 'Binance', values: [5.0e11, 4.0e11], pct: [1, 0.05] }, { key: 'hyperliquid', name: 'Hyperliquid', values: [1, 5e10], pct: [1, 0.4] }] } };
  const [chg, t] = run('sh.vol_ex', { cmpKey: '2026-11-22', cmpName: '7 days to 22 Nov', file: n => (n === 'share_levels' ? levels : null), colors: { binance: 'amber' } });
  assert.deepEqual([chg.title, chg.unit, chg.unitLabel], ['Volume change, by venue', 'pct', 'vs 7 days to 22 Nov']);
  assert.deepEqual(chg.rows.map(r => [r.label, r.value, r.color]), [['Omni', 0.25, 'blue'], ['Binance', -0.19999999999999996, 'amber']]);
  assert.deepEqual([t.title, t.cols.map(c => c.label), t.rows.map(r => [r.label, r.value])], ['Venues', ['Venue', 'Volume'], [['Omni', 2.0e10], ['Binance', 4.0e11]]]);
  assert.ok(t.rows[0].self);
  assert.equal(I.drillHead(byId('sh.vol_ex')), 'none');
  // Omni's share of on-chain open interest is a share of a sum: its bars in dollars; in its venue view the levels are
  // its tooltip's, so no table
  assert.equal(I.drillHead(byId('mk.peers')), null);
  const peers = { peers: levels.volume_7d };
  const p = run('mk.peers', { cmpKey: '2026-11-22', file: () => peers });
  assert.deepEqual([p[0].unit, p[0].rows.find(r => r.k === 'omni').value], ['usd', 4e9]);
  assert.deepEqual(run('mk.peers', { cmpKey: '2026-11-22', file: () => peers, view: { venues: true } }).map(s => s.k), ['chg']);
  assert.deepEqual(run('mk.peers', { file: () => null }), []);
});

test('deposits: the accounts behind a day, new and returning unless the card draws them', () => {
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
  assert.deepEqual(run('ac.rev_per', { kind: 'point', col: () => 29197, cmpCol: () => 34387 })[0].tiles.map(t => t.title), ['Implied gross revenue', 'Paying accounts']);
});

test('price: Omni\'s own close and its change over the point, on every volume table, wherever the span has prices', async () => {
  // from 17 Oct 2026 a row ends with the open and the close
  const P = { date: '2026-11-30', markets: MK.map((m, i) => m.concat(i === 2 ? [null, 151.02] : [100, 101.5])) };
  const rows = I.dayMarkets(P);
  assert.deepEqual([rows[0].pxOpen, rows[0].pxClose], [100, 101.5]);
  assert.ok(Math.abs(rows[0].pxChg - 0.015) < 1e-12);
  assert.deepEqual([rows[2].pxOpen, rows[2].pxClose, rows[2].pxChg], [null, 151.02, null]);   // listed in the day: no open
  const priced = over => I.drillSections(byId(over.id), ctx({ cur: rows, spanFrom: '2026-11-30', priceSpan: '24h', ...over })).find(s => s.k === 'mk');
  // one column, last, sorting by the change; on a day, 24h
  for (const id of ['ov.volume', 'mk.volume', 'mk.concentration', 'tf.classes', 'tf.share']) {
    const t = priced({ id });
    assert.deepEqual(t.cols[t.cols.length - 1], { label: 'Price', sub: '24h', num: true, type: 'price', key: 'pxChg', sortable: true }, id);
  }
  // seven days, a week, a month: the span's own words; a span starting before 17 Oct 2026 has no column
  assert.equal(priced({ id: 'tf.share', days: 7, priceSpan: '7d', spanFrom: '2026-11-24' }).cols.at(-1).sub, '7d');
  assert.equal(priced({ id: 'ov.volume', kind: 'bucket', priceSpan: 'Nov 2026', spanFrom: '2026-11-01' }).cols.at(-1).sub, 'Nov 2026');
  assert.ok(!priced({ id: 'ov.volume', kind: 'bucket', spanFrom: '2026-10-12' }).cols.some(c => c.type === 'price'));
  assert.equal(I.PRICES_FROM, '2026-10-17');
  // not on open interest or long/short, not on a day without prices
  for (const id of ['ov.oi', 'mk.oi', 'mk.ls']) assert.ok(!priced({ id }).cols.some(c => c.type === 'price'), id);
  assert.ok(!run('ov.volume', { spanFrom: '2026-11-23' }).find(s => s.k === 'mk').cols.some(c => c.type === 'price'));
  // a span's price: the open of its first day to the close of its last; a market missing from either has none
  const day = (d, o, c) => ({ date: d, markets: [['BTC-PERP', 'crypto', 'crypto', 10, 5, 0.5, 3, o, c], ['NEW-PERP', 'crypto', 'crypto', 1, 1, 0.5, 1, d === '2026-11-24' ? null : 5, 6]] });
  const wk = I.pointMarkets([day('2026-11-24', 100, 102), day('2026-11-25', 102, 99), day('2026-11-26', 99, 110)], true);
  const btc = wk.find(r => r.k === 'BTC-PERP');
  assert.deepEqual([btc.v, btc.pxOpen, btc.pxClose], [30, 100, 110]);
  assert.ok(Math.abs(btc.pxChg - 0.1) < 1e-12);
  assert.equal(wk.find(r => r.k === 'NEW-PERP').pxChg, null);
  // a whole month's file carries its own open and close
  const mo = I.monthMarkets({ markets: [['BTC-PERP', 'crypto', 'crypto', 300, 100, 120], ['OLD-PERP', 'crypto', 'crypto', 5]] });
  assert.ok(Math.abs(mo[0].pxChg - 0.2) < 1e-12);
  assert.equal(mo[1].pxClose, null);
  // a price reads as a price: no magnitude
  const { fmt } = await import('../site/js/format.js');
  assert.deepEqual([89192.123, 151.02, 0.0152301, 1.5, 0.6512].map(v => fmt(v, 'mark')), ['$89,192', '$151.02', '$0.01523', '$1.50', '$0.6512']);
});

test('Deposits opens a panel on days only', async () => {
  assert.ok(I.drillDayOnly(byId('dp.flows')));
  for (const id of ['ov.volume', 'tf.share', 'ov.oi', 'ac.volper']) assert.ok(!I.drillDayOnly(byId(id)), id);
  const card = await readFile(new URL('../site/js/card.js', import.meta.url), 'utf8');
  assert.match(card, /!\(dayOnly && m\.x && m\.x\.some\(x => x\.from !== x\.to\)\)/);
});

test('the market map of the point under its table: the volume and open interest panels, sized by their figure', () => {
  const want = { 'ov.volume': 'vol', 'mk.volume': 'vol', 'tf.classes': 'vol', 'tf.share': 'vol', 'mk.concentration': 'vol', 'ov.oi': 'oi', 'mk.oi': 'oi' };
  for (const [id, size] of Object.entries(want)) assert.equal(I.drillMap(byId(id)), size, id);
  // not on long/short, the venue panels or anything without a markets table
  for (const id of ['mk.ls', 'mk.peers', 'sh.vol_ex', 'sh.oi_dex', 'ov.revenue', 'dp.flows', 'ac.volper', 'mk.flow']) assert.equal(I.drillMap(byId(id)), null, id);
  assert.ok(!run('mk.ls').some(s => s.kind === 'map'));
  // the last section, every market of the point in the card's scope, in the page map's row shape
  const secs = run('ov.volume'), map = secs[secs.length - 1];
  assert.deepEqual([map.kind, map.title, map.size, map.span, map.rows.length], ['map', 'Market map', 'vol', '24h', MK.length]);
  assert.deepEqual(map.rows[1], { ticker: 'BTC-PERP', cls: 'crypto', type: 'perp', vol24h: 372000000, oi: 119000000, long_share: 0.5612 });
  assert.equal(map.rows[0].type, 'swap');
  const oi = run('ov.oi').find(s => s.kind === 'map');
  assert.equal(oi.size, 'oi');
  // a scope's markets, the TradFi cards' TradFi markets, TradFi share's seven days, a week's own
  assert.deepEqual(run('mk.volume', { scope: 'tradfi.perp' }).find(s => s.kind === 'map').rows.map(r => r.ticker), ['NVDA-PERP', 'XAU-PERP']);
  assert.deepEqual(run('tf.classes').find(s => s.kind === 'map').rows.map(r => r.ticker), ['US100-SWAP', 'NVDA-PERP', 'XAU-PERP']);
  assert.equal(run('tf.share', { days: 7 }).find(s => s.kind === 'map').span, '7 days');
  assert.equal(run('ov.volume', { kind: 'bucket' }).find(s => s.kind === 'map').span, null);
});

test('one comparison per panel: volume and seven-day figures against a week earlier, open interest against the day before', () => {
  for (const id of ['ov.volume', 'mk.volume', 'tf.share', 'tf.classes', 'mk.concentration', 'dp.flows', 'sh.vol_ex', 'sh.vol_dex']) assert.equal(I.comparisonOf(byId(id)), 'w', id);
  for (const id of ['ov.oi', 'mk.oi', 'mk.ls', 'sh.oi_ex', 'sh.oi_dex', 'mk.peers']) assert.equal(I.comparisonOf(byId(id)), 'd', id);
  // no choice is left, and what built one is gone with the history tiles
  for (const k of ['VERSUS', 'versusDefault', 'versusOptions', 'historyTiles', 'buckets', 'weekOf']) assert.ok(!(k in I), k);
  assert.equal(I.versusDay('2026-11-30', 'w'), '2026-11-23');
  assert.equal(I.versusDay('2026-11-30', 'd'), '2026-11-29');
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
  assert.equal(label('ac.states'), 'At least $1');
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
  assert.deepEqual(I.wanted(q('card=ov.volume&at=2026-11-23')), { card: 'ov.volume', at: '2026-11-23', by: null });
  // an old link's Versus opens the panel and is ignored
  assert.deepEqual(I.wanted(q('card=ov.volume&at=2026-11-23&vs=d')), { card: 'ov.volume', at: '2026-11-23', by: null });
  assert.deepEqual(I.wanted(q('card=mk.volume&at=2026-11-01&by=m')), { card: 'mk.volume', at: '2026-11-01', by: 'm' });
  // a half-hourly reading holds nothing we publish: it names no level, nor does the strip's old stage
  assert.equal(I.wanted(q('at=2026-12-02T14%3A30Z')), null);
  assert.equal(I.wanted(q('stage=gross_revenue')), null);
  for (const bad of ['at=23-11-2026', 'at=2026-11-23T14:30', 'stage=nope', 'card=x', '']) assert.equal(I.wanted(q(bad)), null, bad);
  // a second version's segment, a stray grain or Versus, a malformed card: dropped
  assert.deepEqual(I.wanted(q('at=2026-11-23&by=x&vs=y&seg=swap&card=a"b')), { card: null, at: '2026-11-23', by: null });
  const lv = { v: 'day', card: 'ov.volume', key: '2026-11-26' };
  assert.deepEqual(I.addressOf(lv), [['at', '2026-11-26']]);
  assert.deepEqual(I.addressOf({ v: 'bucket', key: '2026-11-01', by: 'm' }), [['at', '2026-11-01'], ['by', 'm']]);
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
  assert.deepEqual(m.at('2026-11-21'), { parts: [{ col: 'split.crypto', label: 'Crypto', color: 'blue', value: 15 }, { col: 'split.tradfi', label: 'TradFi', color: 'amber', value: 5 }], total: 20 });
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
  assert.equal(buildTime({ ...byId('ov.profit'), shape: 'periods' }, { periods: fin.periods.map(p => ({ ...p, net_profit: p.spreads_paid })) }, { share: false, cum: false }, { G: { range: 'all', f: {} } }).at('2026-11-27').parts[0].value, 6);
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
  for (const part of ["class: 'card is-fit'", "'card is-stat'", "t.classList.add('tbl-mk')", "type: 'hbar'", 'buildTime(', "class: 'hl-v'", 'new Chart(', 'renderTable({ cols: s.cols, rows: s.rows, sort: s.sort, onSort: s.onSort']) assert.ok(js.includes(part), part);
  // no Versus control (spec 27): one comparison, named by its date beside the change in the label style
  assert.ok(!js.includes('ins-vs') && js.includes("h('span', { class: 'hl-l', text: `vs ${vm.vs}` })"));
  // no statement table in any panel (spec 24): the page carries the statement by period
  assert.ok(!js.includes("class: 'tbl st'"));
  // every bars chart of a panel carries the watermark, diverging ones too
  assert.match(await read('js/chart.js'), /else if \(m && r && this\.bare && m\.type === 'hbar'\) g\.push\(watermark\(/);
});

test('points and reward payouts show observed days independently of the claimant snapshot', async () => {
  const { Card } = await cardModule();
  const file = { as_of: '2026-12-17T00:39:32Z', dates: ['2026-12-16'], points: [{date: '2026-12-11'}] };
  const stamp = (id, input=file) => Card.prototype.asOf.call({entry: byId(id), file: input});
  for (const id of ['rw.t_points', 'rw.points']) {
    assert.equal(stamp(id), '11 Dec 2026');
    assert.equal(stamp(id, {...file, points: []}), '');
  }
  assert.equal(stamp('var.t_points', {...file, points: {through:'2026-12-11'}}), '11 Dec 2026');
  for (const id of ['rw.t_referral','rw.t_refunds','rw.paid']) assert.equal(stamp(id), '16 Dec 2026');
  assert.match(stamp('rw.claimants'), /17 Dec 2026.*00:39/);
});

test('pool status and historical million-dollar tier labels describe inclusive boundaries', async () => {
  const { Card } = await cardModule();
  globalThis.getComputedStyle ??= () => ({getPropertyValue: () => '#123456'});
  const entry = byId('ac.states');
  assert.deepEqual(entry.series.map(s => s.label), ['At least $1','Below $1 after inflow','No inflow yet']);
  for (const label of ['Over $1M', '$1M or more']) {
    const file = {tiers:[{label,balance:1000000,pools:1}]};
    const view = Card.prototype.viewOf.call({}, {...byId('dp.tiers'),field:'balance',unit:'usd'},file,{}, {G:{range:'all'}}, false,0);
    assert.deepEqual(view.cats, ['$1M or more']);
    assert.equal(view.table().rows[0][0], '$1M or more');
  }
});

test('financials use full reported amounts per million and skip missing or empty volume', async () => {
  const { buildTime } = await cardModule();
  const { fmt } = await import('../site/js/format.js');
  const periods = [null, 0, 2e6].map((volume, i) => ({
    start: ['2026-01-01','2026-01-15','2026-01-29'][i],
    end: ['2026-01-15','2026-01-29','2026-02-12'][i],
    volume, spreads_paid: 340.64, net_revenue: 42.6, net_profit: -1.88, spreads_bps: 1.70
  }));
  const m = buildTime(byId('fin.perdollar'), { periods }, {}, { G: { range:'all', f:{} } });
  assert.equal(m.x.at(-1).from, '2026-01-30');
  assert.deepEqual(m.series.map(s => fmt(s.values.at(-1), m.unit)), ['$170.32', '$21.30', '−$0.94']);
  assert.ok(m.series.every(s => s.values.slice(0,-1).every(n => n == null)));
});

test('late responses cannot replace the inspector cache after refresh or pin', async t => {
  const { load, peek, reset, pin, unpin } = await import('../site/js/data.js');
  const key = 'ex-depth/summary', queue = [], original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; unpin(key); reset(); });
  globalThis.fetch = () => new Promise(resolve => queue.push(v => resolve({ok:true,json:async()=>v})));
  const late = load(key);
  reset();
  const next = load(key);
  queue[1](2);
  assert.equal(await next, 2);
  queue[0](1);
  await late;
  assert.equal(peek(key), 2);
  reset();
  const replaced = load(key);
  pin(key, 4);
  queue[2](3);
  await replaced;
  assert.equal(peek(key), 4);
});

test('execution details follow the quote clock, market and fees, and reject stale or malformed data', async t => {
  await cardModule();
  const { execution, executionLevel } = await import('../site/js/inspect-depth.js');
  const { pin, unpin } = await import('../site/js/data.js');
  const id='BTC-PERP', boundary='2026-12-18T15:30:00Z', key='ex-depth/summary';
  t.after(()=>unpin(key));
  const c={ file:{snapshot:{boundary,rows:[{id}]}}, view:{type:'dots',execution:true,cats:[id]}, cfg:{fees:'1',size:'100k'} };
  const lv=executionLevel(c,id);
  assert.equal(executionLevel(c,'ETH-PERP'),null);
  const row={id,sizes:{'100k':{omni:{},hl:{},lighter:{}}}};
  const doc={as_of:boundary,slots:336,rows:[row]};
  for(const bad of [null,{...doc,rows:{}},{...doc,rows:[{id}]},{...doc,as_of:'2026-12-18T15:00:00Z'}]) {
    pin(key,bad);
    assert.deepEqual(execution({},lv,c).sections.map(x=>x.k),['ex-empty']);
  }
  pin(key,doc);
  const vm=execution({},lv,c);
  assert.match(vm.when,/15:30 UTC/);
  assert.equal(vm.sections[0].k,'ex-prices');
  c.cfg.fees='0';
  assert.deepEqual(execution({},lv,c).needs,['ex-depth-net/summary','ex-depth-net/history']);
});

test('execution details keep a delayed capture minute and reject a rounded history', async t => {
  await cardModule();
  const { execution, executionLevel } = await import('../site/js/inspect-depth.js');
  const { pin, unpin } = await import('../site/js/data.js');
  const id='BTC-PERP', boundary='2026-12-20T14:01:00Z', rounded='2026-12-20T14:00:00Z';
  const c={file:{snapshot:{boundary,rows:[{id}]}},view:{type:'dots',execution:true,cats:[id]},cfg:{fees:'1',size:'100k'}};
  const lv=executionLevel(c,id), days=[14,15,16,17,18,19,20].map(d=>'2026-12-'+d);
  const points=days.map(()=>({n:9,median:3}));
  for (const [fees,folder] of [['1','ex-depth'],['0','ex-depth-net']]) {
    c.cfg.fees=fees;
    const key=folder+'/summary', history=folder+'/history';
    t.after(()=>{unpin(key);unpin(history);});
    pin(key,{as_of:boundary,slots:336,rows:[{id,sizes:{'100k':{omni:{},hl:{},lighter:{}}}}]});
    const doc={as_of:boundary,days,day_ends:days.map(d=>d+'T14:01:00Z'),
      rows:[{id,sizes:{'100k':{omni:points,hl:points,lighter:points}}}]};
    pin(history,doc);
    const vm=execution({},lv,c);
    assert.match(vm.when,/14:01 UTC/);
    const trend=vm.sections.find(s=>s.k==='ex-trend');
    assert.equal(trend.model.x.length,7);
    assert.match(trend.info,/14:00 UTC slot/);
    assert.ok(trend.model.x.every(point=>point.label.endsWith('14:00 UTC slot')));
    pin(history,{...doc,as_of:rounded});
    assert.ok(!execution({},lv,c).sections.some(s=>s.k==='ex-trend'));
  }
});
