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
  assert.deepEqual([legacy.quoteView, legacy.group, legacy.metric], ['market', 'tradfi', 'funding']);
  assert.equal(Object.fromEntries(paramsOf(venue)).view, 'market');
  assert.equal(open('size=1k').quoteView, 'market');
  assert.deepEqual(Object.fromEntries(paramsOf(venue)), { view:'market',size:'1k' });
  assert.equal(open('view=history&size=1k&fees=0').quoteView,'market');
  assert.deepEqual(Object.fromEntries(paramsOf(venue)),{view:'market',size:'1k',fees:'0'});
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


test('Overview and All Markets use the observed market amounts and keep the UTC gap out of both legends', async () => {
  const {buildTime} = await cardModule();
  const app = {G:{range:'7d',f:{}},scopeKey:()=>'all.all'};
  const dates = ['2026-12-11','2026-12-12','2026-12-13'];
  const total = [100,100,513069653.30];
  const close = {crypto:376866777.98,tradfi_perp:65805142.38,swap:63594785.84};
  const market_close = {[dates[1]]:{crypto:1,tradfi_perp:1,swap:1},[dates[2]]:close};
  for (const id of ['ov.volume','mk.volume']) {
    const ov = id === 'ov.volume';
    const cfg = CATALOG.find(c=>c.id===id);
    const file = {dates,market_close,...(ov ? {total,split:{crypto:[70,80,null],tradfi:[30,20,null]}}
      : {volume:{total,bands:{crypto_majors:[70,80,null],tradfi_perp:[20,15,null],swap:[10,5,null]}}})};
    const initial = JSON.stringify(file);
    const view = buildTime(cfg,file,{},app);
    assert.deepEqual(view.legend.map(s=>s.label),ov ? ['Crypto','TradFi'] : ['Crypto perpetuals','TradFi perpetuals','Swaps']);
    assert.deepEqual(view.series.map(s=>s.values[2]),ov
      ? [376866777.98,129399928.22,6802947.10] : [376866777.98,65805142.38,63594785.84,6802947.10]);
    assert.deepEqual(view.series[0].values.slice(0,2),[70,80]);
    assert.deepEqual(view.total.values.map(v=>Math.round(v*100)),total.map(v=>Math.round(v*100)));
    assert.equal(view.at(dates[2]).total,total[2]);
    assert.equal(JSON.stringify(file),initial);
    for (const row of [null,{...close,crypto:1e9},{...close,swap:null},{...close,tradfi_perp:-1}]) {
      const fallback = buildTime(cfg,{...file,market_close:{[dates[2]]:row}},{},app);
      assert.deepEqual(fallback.legend,view.legend);
      assert.equal(fallback.series.find(s=>s.id==='notsplit').values[2],total[2]);
      assert.ok(fallback.series.every(s=>s.label!=='Not split'));
    }
  }
});

test('native market plot retains its original geometry and qualifies the optional Binance series, verdict, fees and funding', async () => {
  const {buildDots,venueOffer}=await cardModule();
  const peers=[...FILE.venues,{key:'binance',label:'Binance'}];
  const rows=[
    {key:'BTC-PERP',group:'crypto',binance:'BTCUSDT'},
    {key:'ETH-PERP',group:'crypto',binance:'ETHUSDT'},
    {key:'NVDA-PERP',group:'tradfi_perp',binance:'NVDAUSDT'},
  ];
  const file={venues:peers,markets:rows,range:{All:{
    'BTC-PERP':{'100k':cell(5,6,{omni_n:13,hl_n:13,binance:4,binance_all:14,binance_fee:10,binance_n:13,binance_common_n:10,binance_split_n:2,cheapest:true,cheapest_fee:true,cheapest_binance:false,cheapest_fee_binance:true}),funding:{omni:0.1,hl:0.2,binance:0.3,binance_n:50}},
    'ETH-PERP':{'100k':cell(3,4,{binance:1,binance_all:11,binance_fee:10,binance_n:7,cheapest:true,cheapest_fee:true})},
    'NVDA-PERP':{'100k':cell(4,null,{omni_n:8,binance:5,binance_all:13,binance_fee:8,binance_n:8,binance_split_n:0,binance_common_n:8,cheapest_binance:true,cheapest_fee_binance:true})},
  }}};
  const app={G:{range:'all'},open:(...args)=>calls.push(args)};const calls=[];
  const cfg={...venue,group:'all',size:'100k',metric:'cost',fees:'1'};
  const included=buildDots(cfg,file,{},app);
  assert.equal(included.plotH,3*34+44);
  assert.equal(included.headline.text,'3 of 3');
  assert.deepEqual(included.series.map(s=>s.label),['Omni','Hyperliquid','Binance']);
  assert.deepEqual(included.series.find(s=>s.label==='Binance').values,[14,null,13]);
  assert.equal(included.binanceData,true);
  assert.deepEqual(included.binanceFees,['5 bps crypto','4 bps TradFi']);
  included.onRow(0);assert.deepEqual(calls,[['omni/markets','BTC-PERP']]);
  assert.ok(included.table().cols.some(c=>c.label==='Binance, bps'));
  assert.equal(venueOffer(file,'all','fee',cfg),true);
  const excluded=buildDots({...cfg,fees:'0'},file,{},app);
  assert.deepEqual(excluded.series.find(s=>s.label==='Binance').values,[4,null,5]);
  assert.equal(excluded.headline.text,'2 of 3');
  const funding=buildDots({...cfg,metric:'funding'},file,{},app);
  assert.deepEqual(funding.series.map(s=>s.label),['Omni','Hyperliquid']);
  assert.equal(funding.headline,null);
  assert.ok(!funding.table().cols.some(c=>c.label.includes('Binance')));
  assert.ok(!funding.unavailable.flat().some(name=>name.includes('Binance')));
  assert.equal(buildDots({...cfg,group:'tradfi'},file,{},app).cats[0],'NVDA-PERP');
});


test('malformed Binance medians or verdicts cannot alter qualified native figures or cheapest count', async ()=>{
  const {buildDots}=await cardModule();
  const peer={key:'binance',label:'Binance'};
  const baseCell={...cell(5,6,{omni_n:12,hl_n:12,cheapest:true,cheapest_fee:true}),binance:4,binance_all:14,binance_fee:10,binance_n:12,binance_common_n:10,binance_split_n:1,cheapest_binance:false,cheapest_fee_binance:true};
  const market={key:'BTC-PERP',group:'crypto',binance:'BTCUSDT'};
  const file=(m,c)=>({venues:[...FILE.venues,peer],markets:[m],range:{All:{[m.key]:{'100k':c}}}});
  const cfg={...venue,group:'all',size:'100k',metric:'cost',fees:'1'},app={G:{range:'all'}};
  const draw=(m,c,fees='1')=>buildDots({...cfg,fees},file(m,c),{},app);
  assert.deepEqual(draw(market,baseCell).series.find(s=>s.label==='Binance').values,[14]);
  for(const patch of [{binance_all:3},{binance_all:11},{binance_fee:8},{binance_n:7},{binance_n:8.5},{binance_common_n:13},{binance_common_n:-1},{hl_n:9},{binance_split_n:-1},{binance:NaN}]){
    const bad=draw(market,{...baseCell,...patch});
    assert.ok(!bad.series.some(s=>s.label==='Binance'));
    assert.equal(bad.headline.text,'1 of 1');
  }
  const misidentified=draw({...market,binance:'ETHUSDT'},baseCell);
  assert.equal(misidentified.binanceData,undefined);
  for(const patch of [{cheapest_fee_binance:'true'},{cheapest_fee_binance:1},{cheapest_fee:false,cheapest_fee_binance:true}]){
    const malformed=draw(market,{...baseCell,...patch});
    assert.equal(malformed.headline,null);
  }
  // A supplied win that contradicts the displayed prices beyond rounding is excluded, rather than counted.
  assert.equal(draw(market,{...baseCell,cheapest_binance:true},'0').headline,null);
  assert.equal(draw(market,{...baseCell,cheapest_fee_binance:false}).headline,null);
});

test('funding keeps exact zero, fresh seven-day averages and tiny nonzero rates without mixing swaps', async ()=>{
  const {Card}=await cardModule(),entry=CATALOG.find(c=>c.id==='ex.funding');
  const asof='2026-12-18T10:00:00Z';
  const file={dates:['2026-12-16','2026-12-17'],tickers:['BTC-PERP','NVDA-PERP','EURUSD-SWAP'],
    groups:{all:['BTC-PERP','NVDA-PERP'],crypto:['BTC-PERP'],tradfi_perp:['NVDA-PERP']},
    rate:{'BTC-PERP':[0.000001,0],'NVDA-PERP':[0.01,0]},
    avg7d:{'BTC-PERP':0.000001,'NVDA-PERP':0},avg7d_count:{'BTC-PERP':336,'NVDA-PERP':269},avg7d_as_of:asof,
    '@markets_latest':{as_of:asof,rows:[{ticker:'BTC-PERP',type:'perp',funding_ann:0.000001},{ticker:'NVDA-PERP',type:'perp',funding_ann:0},{ticker:'EURUSD-SWAP',type:'swap',funding_ann:0.1}]}
  };
  const app={G:{range:'7d'},meta:{data_as_of:asof}};
  const draw=(cfg,source=file)=>Card.prototype.viewOf.call({},cfg,source,{},app,false,0);
  const perp=draw({...entry,group:'all'});
  assert.deepEqual(perp.rows.map(r=>r.label),['BTC-PERP','NVDA-PERP']);
  assert.deepEqual(perp.rows.map(r=>[r.latest,r.avg7d,r.avg7dCount]),[[0.000001,0.000001,336],[0,0,269]]);
  assert.deepEqual(perp.table().rows[0].slice(-2),['0.00%','0.0001%']);
  assert.deepEqual(perp.table().rows[1].slice(-2),['0.00%','0.00%']);
  assert.deepEqual(draw({...entry,group:'all'},{...file,avg7d_as_of:'stale'}).rows.map(r=>r.avg7d),[null,null]);
  assert.deepEqual(draw({...entry,group:'all'},{...file,avg7d_count:{'BTC-PERP':268,'NVDA-PERP':0}}).rows.map(r=>r.avg7d),[null,null]);
});

test('all perpetual groups show and export only the trailing seven-day average and retain independent latest rates', async () => {
  const { Card } = await cardModule(), entry = CATALOG.find(c => c.id === 'ex.funding');
  const asOf = '2026-12-19T10:00:00Z';
  const tradfi = ['NVDA-PERP', 'TSLA-PERP', 'AAPL-PERP'];
  const file = {
    dates: ['2026-12-17', '2026-12-18'],
    tickers: ['BTC-PERP', ...tradfi],
    groups: { all: ['BTC-PERP', ...tradfi], crypto: ['BTC-PERP'], tradfi_perp: tradfi },
    rate: { 'BTC-PERP': [0.01, -0.01], 'NVDA-PERP': [0.03, 0], 'TSLA-PERP': [0, 0], 'AAPL-PERP': [0.02, 0] },
    avg7d: { 'BTC-PERP': 0.01, 'NVDA-PERP': -0.015, 'TSLA-PERP': 0, 'AAPL-PERP': 0.05 },
    avg7d_count: { 'BTC-PERP': 336, 'NVDA-PERP': 269, 'TSLA-PERP': 336, 'AAPL-PERP': 268 },
    avg7d_as_of: asOf,
    '@markets_latest': { as_of: asOf, rows: [
      { ticker: 'BTC-PERP', type: 'perp', funding_ann: -0.05 },
      { ticker: 'NVDA-PERP', type: 'perp', funding_ann: 0.02 },
      { ticker: 'TSLA-PERP', type: 'perp', funding_ann: 0 },
    ] },
  };
  const app = { G: { range: '7d' }, meta: { data_as_of: asOf } };
  const compose = group => Card.prototype.compose.call({ entry }, file, { group }, app).cfg;
  const draw = (group, source = file) => Card.prototype.viewOf.call({}, compose(group), source, {}, app, false, 0);
  const keys = view => view.summary.map(c => c.key);
  for (const range of ['7d', 'all']) {
    app.G.range = range;
    const view = draw('tradfi_perp');
    assert.deepEqual(keys(view), ['avg7d']);
    assert.deepEqual(view.rows.map(r => r.label), tradfi);
    assert.deepEqual(view.rows.map(r => r.avg7d), [-0.015, 0, null]);
    assert.deepEqual(view.rows.map(r => r.latest), [0.02, 0, null]);
    assert.equal(view.avgThrough, asOf);
    assert.equal(view.observedThrough, asOf);
    assert.equal(view.table().cols.length, view.cols.length + 2);
    assert.equal(view.table().cols.at(-1).label, 'Trailing seven-day funding average');
    assert.deepEqual(view.table().rows.map(row => row.at(-1)), ['−1.50%', '0.00%', '—']);
    assert.ok(view.table().rows.every(row => row.length === view.table().cols.length));
    assert.deepEqual(keys(draw('all')), ['avg7d']);
    assert.deepEqual(keys(draw('crypto')), ['avg7d']);
    assert.deepEqual(draw('all').rows.map(row => row.latest), [-0.05, 0.02, 0, null]);
    assert.deepEqual(draw('crypto').table().rows.map(row => row.at(-1)), ['1.00%']);
  }
  for (const group of ['all', 'crypto', 'tradfi_perp']) {
    assert.match(compose(group).info, /trailing seven-day mean.*269 of 336/);
    assert.match(compose(group).info, /Hover over or tap the average for the latest rate/);
  }
  const unavailable = draw('tradfi_perp', { ...file, avg7d_as_of: 'stale' });
  assert.deepEqual(unavailable.table().rows.map(row => row.at(-1)), ['—', '—', '—']);
  assert.equal(unavailable.avgThrough, null);
  assert.equal(unavailable.observedThrough, asOf);
  assert.deepEqual(unavailable.rows.map(row => row.latest), [0.02, 0, null]);
  // A current hourly snapshot cannot stand in for a missing average, and vice versa.
  for (const snapshot of [null, { ...file['@markets_latest'], as_of: 'stale' }]) {
    const noSnapshot = draw('tradfi_perp', { ...file, '@markets_latest': snapshot });
    assert.deepEqual(noSnapshot.table().rows, draw('tradfi_perp').table().rows);
    assert.deepEqual(noSnapshot.rows.map(row => row.latest), [null, null, null]);
    assert.equal(noSnapshot.avgThrough, asOf);
    assert.ok(!noSnapshot.observedThrough);
  }
  const noMean = draw('tradfi_perp', { ...file, avg7d: { 'NVDA-PERP': null, 'TSLA-PERP': NaN } });
  assert.deepEqual(noMean.table().rows.map(row => row.at(-1)), ['—', '—', '—']);
});

test('swap financing has independent long and short history and latest, native side selection, nulls and signs', async ()=>{
  const {Card,applyParams,paramsOf}=await cardModule(),entry=CATALOG.find(c=>c.id==='ex.funding');
  const asof='2026-12-18T10:00:00Z';
  const file={dates:['2026-12-16','2026-12-17'],tickers:['BTC-PERP'],
    groups:{all:['BTC-PERP'],crypto:['BTC-PERP']},rate:{'BTC-PERP':[0,0]},
    swaps:{dates:['2026-12-16','2026-12-17'],tickers:['EURUSD-SWAP','XAU-SWAP'],
      long:{'EURUSD-SWAP':[-0.03,0],'XAU-SWAP':[0.07,null]},short:{'EURUSD-SWAP':[-0.02,null],'XAU-SWAP':[0.04,0.000001]}},
    '@markets_latest':{as_of:asof,rows:[{ticker:'BTC-PERP',type:'perp',funding_ann:0.1},{ticker:'EURUSD-SWAP',type:'swap',fin_long_ann:-0.03,fin_short_ann:-0.02}]}
  };
  const app={G:{range:'7d'},meta:{data_as_of:asof}};
  const draw=(cfg,source=file)=>Card.prototype.viewOf.call({},cfg,source,{},app,false,0);
  const long=draw({...entry,group:'swap',side:'long'}),short=draw({...entry,group:'swap',side:'short'});
  assert.deepEqual(short.summary.map(c=>c.key),['latestLong','latestShort']);
  assert.deepEqual(long.rows.map(r=>r.label),['EURUSD-SWAP','XAU-SWAP']);
  assert.deepEqual(long.rows[0].cells,[-0.03,0]);
  assert.deepEqual(short.rows[0].cells,[-0.02,null]);
  assert.deepEqual(short.rows[0].sides,{long:[-0.03,0],short:[-0.02,null]});
  assert.deepEqual(short.rows.map(r=>[r.latestLong,r.latestShort]),[[-0.03,-0.02],[null,null]]);
  assert.deepEqual(short.table().rows[0].slice(-2),['−3.00%','−2.00%']);
  assert.equal(short.table().rows[1][2],'0.0001%');
  const stale=draw({...entry,group:'swap',side:'short'},{...file,'@markets_latest':{...file['@markets_latest'],as_of:'stale'}});
  assert.deepEqual(stale.rows.map(r=>[r.latestLong,r.latestShort]),[[null,null],[null,null]]);
  const ctx={entry},make=(group,side)=>Card.prototype.compose.call(ctx,file,{group,side},app);
  const native=make('swap','short');
  assert.equal(native.title,'Annualised swap financing');
  assert.ok(native.shown.some(({ctl})=>ctl.key==='side'));
  assert.ok(!make('all','short').shown.some(({ctl})=>ctl.key==='side'));
  applyParams(entry,new URLSearchParams('group=swap&side=short'));
  assert.deepEqual(Object.fromEntries(paramsOf(entry)),{group:'swap',side:'short'});
});
