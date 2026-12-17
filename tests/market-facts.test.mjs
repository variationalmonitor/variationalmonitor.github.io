// A market page's facts line (site/js/facts.js) and its cost card's catalog entry (site/js/catalog.js, mk.market.cost).
import test from 'node:test';
import assert from 'node:assert/strict';
import { factsOf, shareText, typeOf } from '../site/js/facts.js';
import { CATALOG, VENUE_COLOR } from '../site/js/catalog.js';

const facts = over => ({ rank: 2, of: 598, share: 0.1241, prev: 'US100-SWAP', next: 'US30-SWAP', removed: null, twin: null, ...over });

test('the line reads instrument, class, listing, rank and share, in that order, each only when known', () => {
  assert.deepEqual(factsOf({ type: 'perp', cls: 'crypto', listed: null, facts: facts() }).map(x => x[0]),
    ['Perpetual', 'Crypto', 'Rank 2 of 598', '12.4% of volume']);
  assert.deepEqual(factsOf({ type: 'swap', cls: 'commodity', listed: '2026-08-31', facts: facts({ rank: 6, share: 0.0312, twin: 'XAU-PERP' }) }),
    [['Swap', null], ['Commodities', null], ['Listed 31 Aug 2026', null], ['Rank 6 of 598', null], ['3.1% of volume', null], ['XAU-PERP', 'XAU-PERP']]);
  // a build whose market files carry no facts yet still names the instrument and class
  assert.deepEqual(factsOf({ type: 'perp', cls: 'equity' }).map(x => x[0]), ['Perpetual', 'Equities']);
  assert.deepEqual(factsOf(null), []);
});

test('a removed market shows its removal date in place of rank and share', () => {
  const out = factsOf({ type: 'perp', cls: 'pre_ipo', listed: null, facts: facts({ rank: null, of: null, share: null, prev: null, next: null, removed: '2026-11-16' }) });
  assert.deepEqual(out.map(x => x[0]), ['Perpetual', 'Pre-IPO', 'Removed 16 Nov 2026']);
});

test('a small share is never printed as none; a zero is', () => {
  assert.equal(shareText(0.000044), '<0.1% of volume');
  assert.equal(shareText(0.0005), '0.1% of volume');
  assert.equal(shareText(0), '0.0% of volume');
  assert.equal(shareText(0.5383), '53.8% of volume');
  assert.equal(shareText(null), null);
  assert.equal(typeOf('XAU-PERP'), 'Perpetual');
  assert.equal(typeOf('USOIL-SWAP'), 'Swap');
});

test('the cost card offers each size the file carries, Omni and the venues in their Execution colours, no headline', () => {
  const e = CATALOG.find(c => c.id === 'mk.market').cost;
  assert.equal(e.title, 'Round-trip cost by venue');
  assert.equal(e.unitLabel, 'bps of notional, with fees');
  assert.equal(e.headline, undefined);
  assert.ok(e.info.split(/\s+/).length <= 50);
  const size = e.controls.find(c => c.key === 'size');
  assert.equal(size.default, '100k');
  assert.deepEqual(size.options.map(o => [o.v, o.label, o.needs]), [['1k', '$1K', 'cost.1k'], ['100k', '$100K', 'cost.100k'], ['1m', '$1M', 'cost.1m']]);
  const s = size.options[1].set.series;
  assert.deepEqual(s.map(x => [x.col, x.color]), [['cost.100k.omni', 'blue'], ['cost.100k.hl', VENUE_COLOR.hl], ['cost.100k.hl_book', VENUE_COLOR.hl],
    ['cost.100k.lighter', VENUE_COLOR.lighter], ['cost.100k.lighter_book', VENUE_COLOR.lighter]]);
  assert.deepEqual(size.options[1].set.tip, [
    { label: 'Omni samples', col: 'cost.100k.omni_n', unit: 'count' },
    { label: 'Hyperliquid samples', col: 'cost.100k.hl_n', unit: 'count' },
    { label: 'Lighter samples', col: 'cost.100k.lighter_n', unit: 'count' },
  ]);
});

test("Execution's venue dots open a market's page", () => {
  assert.equal(CATALOG.find(c => c.id === 'ex.venue').opens, 'omni/markets');
});
