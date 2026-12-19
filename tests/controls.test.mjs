// A control never offers an option that changes nothing (spec 46): the venue comparison's choices are judged on the rows
// in view (the range, the group shown, the size chosen), a choice of a daily series within the range shown, the Period
// control without its duplicates; and the signature the page checks compare (figuresOf) sees figures, never labels. With
// it, Execution's count of markets cheapest on Omni leaves out a market whose difference Hyperliquid's coarser book could
// explain, and the dot's tooltip says when a figure comes from one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOG } from '../site/js/catalog.js';

async function cardModule() {
  const noop = () => {};
  globalThis.document ??= { createElement: () => ({ getContext: () => ({ measureText: () => ({ width: 0 }) }) }), addEventListener: noop, documentElement: {} };
  globalThis.window ??= { addEventListener: noop, matchMedia: () => ({ matches: false }) };
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} };
  return import('../site/js/card.js');
}
const venue = CATALOG.find(c => c.id === 'ex.venue');
const cell = (omni, hl, extra = {}) => ({ omni, omni_n: omni == null ? 0 : 3, hl, hl_n: hl == null ? 0 : 3, hl_fee: null, lighter: null, lighter_n: 0, lighter_fee: null, ...extra });
const none = cell(null, null);
// two swaps whose Hyperliquid fee is known only in the longer range, a crypto perpetual priced on Lighter alone (no fee),
// and a TradFi perpetual compared only before the last seven days
const FILE = {
  venues: [{ key: 'hl', label: 'Hyperliquid' }, { key: 'lighter', label: 'Lighter' }],
  markets: [{ key: 'AAA-SWAP', group: 'swap' }, { key: 'BBB-SWAP', group: 'swap' }, { key: 'CCC-PERP', group: 'crypto' }, { key: 'DDD-PERP', group: 'tradfi_perp' }],
  range: {
    '7D': {
      'AAA-SWAP': { '100k': cell(2, 3), '1m': none, funding: { n: 0 } },
      'BBB-SWAP': { '100k': cell(2, 1), '1m': none, funding: { n: 0 } },
      'CCC-PERP': { '100k': cell(5, null, { lighter: 4, lighter_n: 3, lighter_fee: 0 }), '1m': none, funding: { n: 2, omni: 0.1, hl: null, lighter: 0.2 } },
      'DDD-PERP': { '100k': none, '1m': none, funding: { n: 0 } },
    },
    All: {
      'AAA-SWAP': { '100k': cell(2, 3, { hl_fee: 1.8 }), '1m': cell(6, 5, { hl_fee: 1.8 }), funding: { n: 0 } },
      'BBB-SWAP': { '100k': cell(2, 1, { hl_fee: 1.8 }), '1m': none, funding: { n: 0 } },
      'CCC-PERP': { '100k': cell(5, null, { lighter: 4, lighter_n: 3, lighter_fee: 0 }), '1m': none, funding: { n: 2, omni: 0.1, hl: null, lighter: 0.2 } },
      'DDD-PERP': { '100k': cell(3, 4), '1m': none, funding: { n: 0 } },
    },
  },
};

test('ex.venue: Excluded carries the fee test, Included stays, and All asks for two groups', () => {
  const fees = venue.controls.find(c => c.key === 'fees');
  assert.deepEqual(fees.options.map(o => [o.v, o.needs]), [['1', undefined], ['0', 'fee']]);
  assert.equal(venue.controls.find(c => c.key === 'group').options[0].needs, 'groups');
});

test('the venue choices are judged on the rows of the range, group and size in view', async () => {
  const { venueOffer } = await cardModule();
  const at = (range, path, cfg) => venueOffer(FILE, range, path, cfg);
  // a group is offered where another venue has a figure in the range: TradFi perpetuals only over All
  assert.deepEqual(['crypto', 'tradfi_perp', 'swap'].map(g => at('7d', `group:${g}`)), [true, false, true]);
  assert.equal(at('all', 'group:tradfi_perp'), true);
  assert.equal(at('7d', 'groups'), true);                                   // swaps and a crypto perpetual
  assert.equal(venueOffer({ ...FILE, markets: FILE.markets.filter(m => m.group === 'swap') }, '7d', 'groups'), false);
  // Funding where a venue's funding is in view: the crypto group, not the swaps
  assert.equal(at('7d', 'funding', { group: 'crypto' }), true);
  assert.equal(at('7d', 'funding', { group: 'swap' }), false);
  // a size where a venue has a figure in the group shown: $1M only for the swaps over All
  assert.equal(at('7d', 'size:1m', { group: 'swap' }), false);
  assert.equal(at('all', 'size:1m', { group: 'swap' }), true);
  assert.equal(at('all', 'size:1m', { group: 'crypto' }), false);
  // Excluded only where a known fee above zero is in view: not on the swaps at 7D (no fee read), not on Lighter's zero
  assert.equal(at('7d', 'fee', { group: 'swap', size: '100k' }), false);
  assert.equal(at('all', 'fee', { group: 'swap', size: '100k' }), true);
  assert.equal(at('all', 'fee', { group: 'crypto', size: '100k' }), false);
  assert.equal(at('all', 'other', {}), undefined);                          // anything else is judged on the file
});

test('a series choice is judged inside the range shown; anything not a dated column on the file', async () => {
  const { inWindow } = await cardModule();
  const dates = Array.from({ length: 40 }, (_, i) => new Date(Date.UTC(2026, 9, 26 + i)).toISOString().slice(0, 10));
  const file = { dates, early: dates.map((_, i) => (i < 20 ? 1 : null)), late: dates.map((_, i) => (i > 35 ? 1 : null)), cost: { '1k': { omni: dates.map(() => null), hl: dates.map((_, i) => (i === 39 ? 2 : null)) } }, periods: [{ end: 'x' }] };
  const e = { id: 'x' };
  assert.equal(inWindow(file, e, '7d', 'early'), false);
  assert.equal(inWindow(file, e, 'all', 'early'), true);
  assert.equal(inWindow(file, e, '7d', 'late'), true);
  assert.equal(inWindow(file, e, '7d', 'cost.1k'), true);                   // a block of dated columns: any of them
  assert.equal(inWindow(file, e, '7d', 'periods'), undefined);              // not a dated column
  assert.equal(inWindow(file, { shape: 'periods' }, '7d', 'early'), undefined);
  assert.equal(inWindow(file, { form: 'dots' }, '7d', 'early'), undefined);
});

test('the Period control offers no duplicate of the latest two weeks', async () => {
  const { periodChoices } = await cardModule();
  const file = { periods: [{ end: '2026-10-30' }, { end: '2026-11-13' }, { end: '2026-11-27' }] };
  const base = [{ v: 'latest', label: 'Latest two weeks' }, { v: 'range', label: 'Selected range' }];
  // 30 days to 4 Dec hold two periods: the selected range adds them up; the latest report date is the latest two weeks
  assert.deepEqual(periodChoices(base, file, '30d', '2026-12-04').map(o => o.v), ['latest', 'range', '2026-11-13', '2026-10-30']);
  // 7 days to 4 Dec hold none, 7 days to 30 Nov only the latest: either way the selected range adds nothing
  assert.deepEqual(periodChoices(base, file, '7d', '2026-12-04').map(o => o.v), ['latest', '2026-11-13', '2026-10-30']);
  assert.deepEqual(periodChoices(base, file, '7d', '2026-11-30').map(o => o.v), ['latest', '2026-11-13', '2026-10-30']);
});

test('figuresOf: the same figures under other words compare equal; another figure, row or headline does not', async () => {
  const { figuresOf } = await cardModule();
  const m = (values, labels, cats = ['A', 'B']) => ({ type: 'dots', cats, legend: [{ label: 'x' }], plotH: 100, series: [{ label: 'Omni', values }, { label: 'Hyperliquid', labels, values: [3, 4] }] });
  assert.equal(figuresOf(m([1, 2], ['Hyperliquid, fee not included', 'Hyperliquid'])), figuresOf(m([1, 2], ['Hyperliquid', 'Hyperliquid'])));
  assert.notEqual(figuresOf(m([1, 2], [])), figuresOf(m([1, 2.5], [])));
  assert.notEqual(figuresOf(m([1, 2], []), { value: 1 }), figuresOf(m([1, 2], []), { value: 2 }));
  assert.notEqual(figuresOf(m([1, 2], [], ['A', 'B'])), figuresOf(m([1, 2], [], ['A', 'C'])));
  assert.equal(figuresOf(null), 'none');
});

test('cheapest on Omni only beyond the rounding of a coarser book, and the tooltip says when one is drawn', async () => {
  const { buildDots } = await cardModule();
  const file = {
    venues: [{ key: 'hl', label: 'Hyperliquid' }, { key: 'lighter', label: 'Lighter' }],
    markets: [{ key: 'A-PERP', group: 'crypto' }, { key: 'B-PERP', group: 'crypto' }, { key: 'C-PERP', group: 'crypto' }],
    range: { '90D': {
      // Omni 9 against Hyperliquid 10 read on a coarser book that may overstate it by 1.5: not settled, not Omni's
      'A-PERP': { '1m': cell(9, 10, { hl_round: 1.5 }) },
      // Omni 7 against 10 less 1.5: Omni's
      'B-PERP': { '1m': cell(7, 10, { hl_round: 1.5 }) },
      // the finest book (rounding 0) and a Lighter book (none): plain comparison
      'C-PERP': { '1m': cell(4, 5, { hl_round: 0, lighter: 6, lighter_n: 3, lighter_fee: 0 }) },
    } },
  };
  const view = buildDots({ ...venue, group: 'crypto', metric: 'cost', size: '1m', fees: '1' }, file, {}, { G: { range: '90d' }, open() {} });
  assert.equal(view.headline.text, '2 of 3');
  const hl = view.series.find(s => s.label === 'Hyperliquid');
  assert.deepEqual(hl.labels, ['Hyperliquid, coarser book, fee not included', 'Hyperliquid, coarser book, fee not included', 'Hyperliquid, fee not included']);
  const lt = view.series.find(s => s.label === 'Lighter');
  assert.deepEqual(lt.labels, ['Lighter', 'Lighter', 'Lighter']);
  // without the rounding the old rule counted all three
  const plain = JSON.parse(JSON.stringify(file));
  Object.values(plain.range['90D']).forEach(m => { delete m['1m'].hl_round; });
  assert.equal(buildDots({ ...venue, group: 'crypto', metric: 'cost', size: '1m', fees: '1' }, plain, {}, { G: { range: '90d' }, open() {} }).headline.text, '3 of 3');
});

test('a market without a figure in view is absent, not a grey row, and the count leaves it out', async () => {
  const { buildDots } = await cardModule();
  // the file holds a figure only from eight samples (compare.py FLOOR): B-PERP has none at $100K yet
  const file = {
    venues: [{ key: 'hl', label: 'Hyperliquid' }],
    markets: [{ key: 'A-PERP', group: 'crypto' }, { key: 'B-PERP', group: 'crypto' }],
    range: { '90D': { 'A-PERP': { '100k': cell(3, 4) }, 'B-PERP': { '100k': { ...cell(null, null), omni_n: 5, hl_n: 5 } } } },
  };
  const view = buildDots({ ...venue, group: 'crypto', metric: 'cost', size: '100k', fees: '0' }, file, {}, { G: { range: '90d' }, open() {} });
  assert.deepEqual(view.cats, ['A-PERP']);
  assert.equal(view.headline.text, '1 of 1');
  assert.ok(view.rowOk.every(Boolean));
  assert.equal(buildDots({ ...venue, group: 'crypto', metric: 'funding' }, file, {}, { G: { range: '90d' }, open() {} }), null);
});

test('the count comes from the builder\'s verdict, never from the printed figures (spec 50)', async () => {
  const { buildDots, venueOffer } = await cardModule();
  const v5 = (omni, hl, extra = {}) => ({ ...cell(omni, hl), hl_round: 0, hl_all: null, lighter_all: null, cheapest: null, cheapest_fee: null, ...extra });
  const file = {
    venues: [{ key: 'hl', label: 'Hyperliquid' }, { key: 'lighter', label: 'Lighter' }],
    markets: [{ key: 'A-SWAP', group: 'swap' }, { key: 'B-PERP', group: 'crypto' }, { key: 'C-PERP', group: 'crypto' }],
    range: { '7D': {
      // 0.2688 against 0.2743: both print 0.27, Omni is cheaper (B27)
      'A-SWAP': { '1k': v5(0.27, 0.27, { hl_fee: 1.8, hl_all: 2.07, cheapest: true, cheapest_fee: true }) },
      // the old rule (10.5 less a median rounding of 0) gave Omni 9.76 the win; sample by sample it is not Omni's (B26)
      'B-PERP': { '1k': v5(9.76, 10.5, { hl_fee: 9, hl_all: 19.5, cheapest: false, cheapest_fee: true }) },
      // A venue without an Omni price is excluded even with a published book cost.
      'C-PERP': { '1k': v5(null, null, { lighter: 4, lighter_n: 3, lighter_fee: null, lighter_all: null }) },
    } },
  };
  const app = { G: { range: '7d' }, open() {} };
  const at = (group, fees) => buildDots({ ...venue, group, metric: 'cost', size: '1k', fees }, file, { all: true }, app);
  assert.equal(at('swap', '0').headline.text, '1 of 1');
  assert.equal(at('crypto', '0').headline.text, '0 of 1');
  assert.equal(at('crypto', '1').headline.text, '1 of 1');
  // with fees the venue's dot is its all-in median, without them its book cost
  assert.deepEqual(at('all', '1').series.find(s => s.label === 'Hyperliquid').values, [2.07, 19.5]);
  assert.deepEqual(at('all', '0').series.find(s => s.label === 'Hyperliquid').values, [0.27, 10.5]);
  assert.deepEqual(at('all', '1').cats, ['A-SWAP', 'B-PERP']);
  assert.ok(!at('all', '1').series.some(s => s.label === 'Lighter'));
  file.range['7D']['C-PERP']['1k'].omni = 5;
  assert.deepEqual(at('all', '1').series.find(s => s.label === 'Lighter').labels, ['Lighter', 'Lighter', 'Lighter, fee not included']);
  // Excluded is offered where it draws something else: a cost with fees apart from the book, or a verdict that turns
  assert.equal(venueOffer(file, '7d', 'fee', { group: 'swap', size: '1k' }), true);
  const same = JSON.parse(JSON.stringify(file));
  same.range['7D']['A-SWAP']['1k'] = v5(0.27, 0.27, { lighter: 0.5, lighter_n: 3, lighter_fee: 0, lighter_all: 0.5, hl: null, hl_n: 0, cheapest: true, cheapest_fee: true });
  assert.equal(venueOffer(same, '7d', 'fee', { group: 'swap', size: '1k' }), false);
  same.range['7D']['A-SWAP']['1k'].cheapest = false;
  assert.equal(venueOffer(same, '7d', 'fee', { group: 'swap', size: '1k' }), true);
});

test('funding Latest follows the current ticker snapshot independently of closing rates', async () => {
  const { Card } = await cardModule();
  const entry = CATALOG.find(c => c.id === 'ex.funding');
  assert.equal(entry.also, 'markets_latest');
  const history = {
    dates: ['2026-12-12', '2026-12-13'], tickers: ['A', 'B', 'C'],
    rate: { A: [0.1, 0], B: [0, 0.1], C: [0.2, 0.3] },
  };
  const asOf = '2026-12-14T08:00:00Z';
  const snapshot = { as_of: asOf, rows: [{ ticker: 'B', funding_ann: 0 }, { ticker: 'A', funding_ann: -0.36 }] };
  function view(range, latest) {
    const app = { G: { range }, meta: { data_as_of: asOf } };
    const { file } = Card.prototype.readAt.call({ entry, app }, history, latest);
    return Card.prototype.viewOf.call({}, entry, file, {}, app, false, 0);
  }
  for (const range of ['7d', 'all']) {
    const heat = view(range, snapshot);
    assert.equal(heat.observedThrough, asOf);
    assert.deepEqual(heat.rows.map(r => r.latest), [-0.36, 0, null]);
    assert.deepEqual(heat.rows[0].cells, range === '7d' ? [0.1, 0] : [0.05]);
    for (const missing of [null, { ...snapshot, as_of: '2026-12-14T07:00:00Z' }]) {
      const partial = view(range, missing);
      assert.deepEqual(partial.rows.map(r => r.latest), [null, null, null]);
      assert.deepEqual(partial.rows[0].cells, heat.rows[0].cells);
    }
  }
});

test('Execution uses the same two-sided test for every control, dot row, table and tooltip', async () => {
  const { buildDots, venueOffer } = await cardModule();
  const file = {
    venues: FILE.venues,
    markets: [{ key: 'A', group: 'crypto', lighter: 'A' }, { key: 'B', group: 'crypto' }, { key: 'C', group: 'swap' }],
    range: { All: {
      A: { '1m': cell(3, 4, { lighter_n: 5 }), '1k': cell(1, null) },
      B: { '1m': cell(null, 5, { hl_fee: 9 }), '1k': cell(null, 4), funding: { omni: null, hl: 0.2 } },
      C: { '1m': cell(null, 5), funding: { omni: 0, hl: 0.1 } },
    } },
  };
  const cfg = { ...venue, group: 'crypto', metric: 'cost', size: '1m', fees: '1' };
  const offered = (path, group = 'crypto') => venueOffer(file, 'all', path, { ...cfg, group });
  assert.equal(offered('size:1m'), true);
  assert.equal(offered('size:1k'), false);
  assert.equal(offered('fee'), false);
  assert.equal(offered('funding'), false);
  assert.equal(offered('cost', 'swap'), false);
  assert.equal(offered('funding', 'swap'), true);
  const draw = () => buildDots(cfg, file, {}, { G: { range: 'all' } });
  assert.deepEqual(draw().cats, ['A']);
  assert.deepEqual(draw().table().rows.map(r => r[0]), ['A']);
  assert.deepEqual(draw().unavailable, [['Lighter, 5 of 8 samples']]);
  file.range.All.A['1m'].omni = null;
  assert.equal(offered('group:crypto'), false);
  assert.equal(offered('groups'), false);
  assert.equal(draw(), null);
});

test('new markets without enough quotes cannot displace comparable markets under the display cap', async () => {
  const { buildDots, venueOffer } = await cardModule();
  const markets = Array.from({ length: 60 }, (_, i) => ({ key: String(i), group: 'tradfi_perp' }));
  const All = Object.fromEntries(markets.map(({ key }, i) => [key, { '1m': cell(i < 9 ? null : 3, 4, { hl_fee: i === 59 ? 9 : 0 }) }]));
  const file = { venues: FILE.venues, markets, range: { All } };
  const cfg = { ...venue, metric: 'cost', group: 'tradfi_perp', size: '1m', fees: '1' };
  const view = buildDots(cfg, file, { all: true }, { G: { range: 'all' } });
  assert.deepEqual(view.cats, markets.slice(9, 59).map(m => m.key));
  assert.equal(view.headline.text, '50 of 50');
  assert.match(view.headline.label, /top 50 by volume/);
  assert.equal(view.pager.expand, 'Show top 50 of 51 by volume');
  const collapsed = buildDots(cfg, file, {}, { G: { range: 'all' } });
  assert.equal(collapsed.cats.length, 15);
  assert.deepEqual(collapsed.headline, view.headline);
  assert.equal(venueOffer(file, 'all', 'fee', cfg), false);
});

test('All resolves to a cross-group size when only one group has the default size', async () => {
  const { Card } = await cardModule();
  const file = {
    markets: [{ key: 'A', group: 'crypto' }, { key: 'B', group: 'swap' }],
    range: { All: { A: { '1k': cell(2, 4) }, B: { '1k': cell(2, 4), '100k': cell(3, 4) } } },
  };
  const { cfg } = Card.prototype.compose.call({ entry: venue }, file, { group: 'all', size: '100k' }, { G: { range: 'all' } });
  assert.equal(cfg.group, 'all');
  assert.equal(cfg.size, '1k');
});

test('Execution discloses independent counts, overlap and only applicable fees', async () => {
  const { buildDots } = await cardModule();
  const file = { venues: FILE.venues, markets: [{ key: 'USOIL-SWAP', group: 'swap' }], range: { All: { 'USOIL-SWAP': {
    '1m': cell(8.19, 5.89, { omni_n: 80, hl_n: 733, lighter_n: 734, hl_fee: 1.8, hl_all: 7.69, lighter: 17.95, lighter_fee: 0, common_n: 79 }),
    funding: { n: 800, omni: 0, hl: 0.2, lighter: 0.1, omni_n: 73, hl_n: 122, lighter_n: 91, common_n: 0 },
  } } } };
  const draw = (metric, fees) => buildDots({ ...venue, group: 'swap', metric, size: '1m', fees }, file, {}, { G: { range: 'all' } });
  const cost = draw('cost', '1');
  assert.deepEqual(cost.extra.map(x => x.values[0]), [80, 733, 734, 79]);
  assert.deepEqual(cost.table().rows[0].slice(-4), ['80', '733', '734', '79']);
  assert.ok(cost.notes.some(s => s.includes('0.9 bps')));
  assert.ok(!draw('cost', '0').notes.some(s => s.includes('0.9 bps')));
  const funding = draw('funding', '1');
  assert.deepEqual(funding.extra.map(x => x.values[0]), [73, 122, 91, 0]);
  assert.ok(!funding.notes.some(s => s.includes('0.9 bps')));
  assert.equal(funding.headline, null);
  file.range.All['USOIL-SWAP'].funding = { n: 800, omni: 0, hl: 0.2 };
  assert.deepEqual(draw('funding', '1').extra, []);
});

test('quoted snapshot opens on All at $100K, round-trips both quote views and respects older execution links', async () => {
  const { applyParams, stateOf, paramsOf } = await cardModule();
  const open = query => {
    applyParams(venue, new URLSearchParams(query));
    return stateOf(venue);
  };
  const initial = open('');
  assert.deepEqual([initial.quoteView, initial.quoteGroup, initial.quoteSize], ['dist', 'all', '100k']);
  for (const view of ['snapshot', 'market']) {
    const expected = { view, group: 'tradfi', size: '1m' };
    open(expected);
    assert.deepEqual(Object.fromEntries(paramsOf(venue)), expected);
  }
  const legacy = open('metric=funding&group=swap');
  assert.deepEqual([legacy.quoteView, legacy.group, legacy.metric], ['history', 'tradfi', 'funding']);
  assert.equal(Object.fromEntries(paramsOf(venue)).view, 'history');
  assert.equal(open('size=1k').quoteView, 'history');
  const reset = open('view=unknown&group=__proto__&size=100b');
  assert.deepEqual([reset.quoteView, reset.quoteGroup, reset.quoteSize], ['dist', 'all', '100k']);
});

test('Markets All volume preserves unsplit totals without inventing a fourth market category', async () => {
  const { buildTime } = await cardModule();
  const app = { G: {range: '7d', f:{}}, scopeKey: () => 'all.all' };
  const volume = {total:[60, 77, 66], bands:{
    crypto_majors: [30, null, 33], tradfi_perp: [20, null, 22], swap: [10, null, 11],
  }};
  const file = { dates: ['2026-12-12', '2026-12-13', '2026-12-14'], volume };
  const cfg = CATALOG.find(c => c.id === 'mk.volume');
  const view = buildTime(cfg, file, {}, app);
  assert.deepEqual(view.legend.map(s=>s.label), ['Crypto perpetuals', 'TradFi perpetuals', 'Swaps']);
  const grey = view.series.find(s=>s.lg === 'notsplit');
  assert.equal(grey.label,'Breakdown unavailable');
  assert.deepEqual(grey.values,[null,77,null]);
  assert.deepEqual(sum(view.series),volume.total);
  assert.ok(buildTime(cfg, file, {}, {...app,scopeKey:()=> 'tradfi.all'}).legend.some(s=>s.id === 'notsplit'));
  function sum(series) {return file.dates.map((_,i)=>series.reduce((a,s)=>a+(s.values[i]??0),0));}
});
