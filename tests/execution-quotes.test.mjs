import test from 'node:test';
import assert from 'node:assert/strict';

// Chart and UI import their browser primitives once. The quote projection itself needs no browser.
const noop = () => {};
globalThis.document ??= { createElement: () => ({ getContext: () => ({}) }), addEventListener: noop, documentElement: {} };
globalThis.window ??= { addEventListener: noop, matchMedia: () => ({ matches: false }) };
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} };
const { readSnapshot, quoteProbe } = await import('../site/js/quoted.js');

const base = ['Omni', 'Hyperliquid', 'Lighter'];
const asof = '2026-12-18T12:00:00Z';
const estimate = (unit = 'USD') => ({
  bps: 12, at: asof, symbol: 'X-PERP', unit, fee: 2,
  coarse: false,
});
const row = (first, second, id = 'X-PERP') => ({ id, kind: 'other_crypto', group: 'crypto', '100k': first, '1m': second });

test('three venues preserve ordering and missing cells across both sizes', () => {
  const cells = [estimate(), null, estimate()];
  const sampled = readSnapshot({ asof, venues: base, rows: [row(cells, cells.map(() => null))] });
  assert.deepEqual(sampled.venues, base);
  assert.equal(sampled.rows.length, 1);
  assert.deepEqual(sampled.rows[0]['100k'].map(p => p?.unit ?? null), ['USD', null, 'USD']);
  assert.deepEqual(sampled.rows[0]['1m'], [null, null, null]);
});

test('unavailable snapshots and invalid venue mappings degrade to absence', () => {
  for (const fixture of [undefined, { asof: null, rows: [] }, { asof, venues: ['Lighter', 'Omni', 'Hyperliquid'], rows: [] },
    { asof, venues: [...base, 'Unreviewed'], rows: [] }, { asof, venues: [...base, 'Extra', 'Extra'], rows: [] }]) {
    assert.deepEqual(readSnapshot(fixture), { asof: null, venues: base, rows: [] });
  }
});

test('strict projection excludes raw quote fields and invalid observations while preserving other venue values', () => {
  const safe = { ...estimate(), privateBook: ['raw-level'], privateComment: 'unused' };
  const bad = [{ ...estimate(), bps: 0 }, { ...estimate(), bps: 3 }, { ...estimate(), at: 'unknown' }];
  const sampled = readSnapshot({
    asof, venues: base,
    rows: [row([safe, bad[0], bad[1]], [bad[2], estimate(), null]),
      row([null], [null]), row([safe, safe, safe], [null, null, null])],
  });
  assert.equal(sampled.rows.length, 1);
  const [first, second, third] = sampled.rows[0]['100k'];
  assert.equal(first.bps, safe.bps);
  assert.ok(!Object.hasOwn(first, 'privateBook') && !Object.hasOwn(first, 'privateComment'));
  assert.equal(second, null);
  assert.equal(third, null);
  assert.deepEqual(sampled.rows[0]['1m'].map(p => p?.bps ?? null), [null, 12, null]);
});

test('quote probe distinguishes the figures disclosed by group and size with the same venue contract deduplication', () => {
  const rows = [row([estimate(), null, null], [null, null, null]),
    { ...row([null, estimate(), null], [null, estimate(), null], 'ABC-PERP'), kind:'equity', group:'tradfi_perp' }];
  const [markets, size] = quoteProbe({ asof, venues: base, rows }, {quoteGroup:'all', quoteSize:'100k'});
  assert.equal(markets.key, 'quoteGroup');assert.equal(size.key, 'quoteSize');
  assert.deepEqual(markets.options.map(o=>o.label), ['All','Crypto','TradFi']);
  assert.equal(new Set(markets.options.map(o=>o.sig)).size,3);
  assert.equal(new Set(size.options.map(o=>o.sig)).size,2);
  const [market] = quoteProbe({ asof, venues:base, rows }, {quoteView:'market',quoteSize:'1m'});
  assert.deepEqual(JSON.parse(market.options[0].sig), [['ABC-PERP',[null,12,null]]]);
});

test('invalid categories are isolated, unverified matches are never reported, and stale data drops out', () => {
  const cells=[estimate(),{...estimate(),matched:true},{...estimate(),matched:'yes'}];
  const data={asof, boundary:asof, venues:base, rows:[
    {...row(cells,cells,'BAD-PERP'),group:'tradfi_perp'},
    {...row(cells,cells,'WRONG-PERP'),kind:'index'},
    row(cells,[{...estimate(),at:'2026-12-18T11:58:29Z'},null,null])
  ]};
  const sample=readSnapshot(data,asof);
  assert.deepEqual(sample.rows.map(r=>r.id),['X-PERP']);
  assert.deepEqual(sample.rows[0]['100k'].map(v=>v.matched),[false,true,false]);
  assert.deepEqual(sample.rows[0]['1m'],[null,null,null]);
  assert.deepEqual(readSnapshot(data,'2026-12-18T13:00:00Z').rows,[]);
});
