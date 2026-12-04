// The page and the relay accept the same launch facts (audit B22): the relay's factsOf is the reference. The same facts go
// to both, and to the page's reading of the relay's own copy (the snapshot's `launch`, varlive.js relayLaunch): each
// follows the same venues and reads the same time. Until 5 Dec 2026 the page refused Hyperliquid's spot index (`@107`),
// any lowercase symbol and a launch without `at`, all of which the relay follows, so a Hyperliquid-only listing, or one
// announced without a time, would have left the page before launch while the relay streamed its trades.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { factsOf } from '../relay/worker.js';
import { ADAPTERS } from '../relay/venues.js';
import { readLaunch, armed, isFirstTrade, seed, trade } from '../site/js/launch.js';
import { relayLaunch } from '../site/js/varlive.js';

const FX = JSON.parse(readFileSync(new URL('./fixtures/launch_facts.json', import.meta.url), 'utf8'));
const pairs = vs => (vs || []).map(v => [v.venue, v.symbol]);
const timeOf = at => { const t = Date.parse(at || ''); return Number.isFinite(t) ? t : null; };

test('the fixture names every exchange the relay reads', () => {
  assert.deepEqual([...FX.venues].sort(), Object.keys(ADAPTERS).sort());
  for (const venue of FX.venues) assert.ok(readLaunch({ venues: [{ venue, symbol: 'VARUSDT' }] }), `the page reads ${venue}`);
});

for (const c of FX.cases) {
  test(`the same facts, the same launch: ${c.name}`, () => {
    const relay = factsOf(c.facts, null);
    assert.deepEqual(pairs(relay.venues), c.follows, 'the venues the relay follows (the fixture)');
    for (const [how, page] of [['the launch file', readLaunch(c.facts)], ['the relay\'s copy', relayLaunch(relay)]]) {
      if (!c.follows.length) { assert.equal(page, null, `${how}: no venue followed, no launch`); continue; }
      assert.ok(page, `${how}: the page takes the launch the relay follows`);
      assert.deepEqual(pairs(page.venues), pairs(relay.venues), `${how}: the same venues`);
      assert.equal(timeOf(page.at), timeOf(relay.at), `${how}: the same time`);
      assert.equal(timeOf(page.at) !== null, c.at, `${how}: a time read where the fixture says`);
    }
  });
}

test('without a time the page watches at once, and any minute that trades is the first trade, as the relay opens the venues at once', () => {
  const l = readLaunch({ venues: [{ venue: 'hyperliquid', symbol: '@107' }] });
  assert.equal(l.at, null);
  assert.ok(armed(l, 0));
  assert.ok(isFirstTrade({ start: Date.parse('2026-12-10T12:00Z'), v: 5 }, l));
  assert.ok(!isFirstTrade({ start: Date.parse('2026-12-10T12:00Z'), v: 0 }, l), 'turnover still needed');
  const d = seed(l, null, null);
  assert.equal(d.as_of, null, 'a seed with no time names none');
  trade(d, { start: Date.parse('2026-12-10T12:00Z') }, l);
  assert.equal(d.market.first_trade, '2026-12-10T12:00Z');
  assert.equal(d.token.symbol, null, 'an index names no symbol: never `@107` as the token\'s');
});

test('the page\'s symbol pattern is the relay\'s own (entry 13)', async () => {
  const { SYMBOL: relay } = await import('../relay/venues.js');
  const { SYMBOL: page } = await import('../site/js/launch.js');
  assert.equal(page.source, relay.source);
  assert.equal(page.flags, relay.flags);
});
