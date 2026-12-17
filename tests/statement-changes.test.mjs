import test from 'node:test';
import assert from 'node:assert/strict';
import { byId } from '../site/js/catalog.js';

globalThis.document = { createElement: () => ({ getContext: () => ({}) }), addEventListener() {} };
globalThis.window = { addEventListener() {} };
globalThis.ResizeObserver = class {};
const { Card } = await import('../site/js/card.js');

const ends = ['2026-10-31', '2026-11-15', '2026-11-29', '2026-12-13'];
const periods = ends.map((end, i) => ({
  start: ends[i - 1] ?? '2026-10-17', end, volume: 100000,
  spreads_paid: [100, 100, 200, 400][i], net_profit: [-40, 20, 0, 10][i],
}));

function rows(input = periods, range = '30d', cells = false) {
  const app = { G: { range }, meta: { data_as_of: '2026-12-25T00:00:00Z' } };
  const entry = byId('fin.table');
  const file = { periods: input };
  const { cfg, cumOff } = Card.prototype.compose.call({ entry }, file, {}, app);
  const view = Card.prototype.viewOf.call({}, cfg, file, {}, app, cumOff, 0);
  return Object.fromEntries(view.rows.map(row => [row.label, cells ? row.cells : row.deltas.map(delta => delta?.label ?? null)]));
}

test('Operating Results compares equal report counts, consecutive periods, and annualised values in the right units', () => {
  const deltas = rows();
  assert.deepEqual(deltas['Gross revenue'], ['+200.0%', '+100.0%', '+100.0%', '+100.0%', '0.0%', null]);
  assert.deepEqual(deltas['Net profit'], ['+$30.00', '+$260', '+$10.00', '−100.0%', '+$60.00', null]);
  assert.equal(deltas['Net profit margin'][2], '+2.5\u00a0pp');
  assert.equal(deltas['Gross revenue per dollar of volume, bps'][2], '+20.00 bps');
  assert.equal(rows(periods, 'all')['Gross revenue'][0], null);
});

test('Operating Results withholds comparisons when a value or consecutive report is missing', () => {
  const input = structuredClone(periods);
  input[2].net_profit = null;
  input[3].start = '2026-11-30';
  const deltas = rows(input);
  assert.deepEqual(deltas['Net profit'].slice(0, 4), [null, null, null, null]);
  assert.equal(deltas['Gross revenue'][2], null);
});

test('a period with missing volume cannot inflate implied basis points for the full window', () => {
  const input = structuredClone(periods);
  input[0].volume = null;
  const rate = 'Gross revenue per dollar of volume, bps';
  assert.equal(rows(input, 'all', true).Volume[0], '—');
  assert.equal(rows(input, '30d', true).Volume[0], '$200K');
  assert.equal(rows(input, 'all', true)[rate][0], '—');
  assert.equal(rows(input, '30d', true)[rate][0], '30.00');
});
