import test from 'node:test';
import assert from 'node:assert/strict';
import { byId } from '../site/js/catalog.js';

globalThis.document = { createElement: () => ({ getContext: () => ({}) }), addEventListener() {} };
globalThis.window = { addEventListener() {} };
globalThis.ResizeObserver = class {};
const { Card } = await import('../site/js/card.js');

test('Top payers follows the master range without padding short ranges to six months', () => {
  const months = Array.from({ length: 8 }, (_, i) => '2026-' + String(i + 4).padStart(2, '0'));
  const monthly = { months, half: months.map((_, i) => 20 + i) };
  for (const n of [10, 100, 1000]) monthly['top' + n] = months.map((_, i) => (i + n) / 2000);
  for (const [range, size] of Object.entries({ '7d': 1, '30d': 1, '90d': 3, '180d': 6, ytd: 8, '1y': 8, all: 8 })) {
    const view = Card.prototype.viewOf.call({}, byId('ac.rev_top'), { monthly }, {}, {
      G: { range }, meta: { data_as_of: '2026-12-15T16:00:00Z' },
    }, false, 0);
    assert.deepEqual(view.x.map(d => d.key), months.slice(-size).map(m => m + '-01'), range);
    assert.equal(view.series.length, 3);
    for (const s of view.series) {
      assert.deepEqual(s.values, monthly[s.id].slice(-size));
      if (size === 1) assert.equal(s.gappy, true);
    }
  }
});
