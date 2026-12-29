import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.document = { createElement: () => ({ getContext: () => ({}) }), addEventListener() {} };
globalThis.window = { addEventListener() {} };
globalThis.ResizeObserver = class {};
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
const { priorReport, periodEffects } = await import('../site/js/inspect.js');
const { change } = await import('../site/js/card.js');
const { deltaKind, spanName } = await import('../site/js/inspect-core.js');

test('statement labels exclude the previous close and include the last UTC day', () => {
  assert.equal(spanName({start:'2026-12-11', end:'2026-12-25'}), '12–25 Dec 2026');
  assert.equal(spanName({start:'2026-11-27', end:'2026-12-11'}), '28 Nov – 11 Dec 2026');
});

const q = { start: '2026-01-01', end: '2026-01-16', days: 15, spreads_paid: 100, mm_costs: 90,
  rewards: 20, net_profit: -10, treasury_inflow: 10, olp_pnl: -20, volume: 1e6 };
const p = { start: q.end, end: '2026-01-29', days: 13, spreads_paid: 150, mm_costs: 100,
  rewards: 10, net_profit: 40, treasury_inflow: 20, olp_pnl: 20, volume: 2e6 };

test('profit and OLP effects reconcile through a loss and label unequal durations', () => {
  assert.equal(priorReport([q, p], 1), q);
  const profit = periodEffects(p, q, true, false);
  assert.deepEqual(profit.rows.map(r => r.value), [50, -10, 10]);
  assert.match(profit.unitLabel, /\+\$50 vs prior report, 13 vs 15 days/);
  const olp = periodEffects(p, q, false, false);
  assert.deepEqual(olp.rows.map(r => r.value), [50, -10]);
  assert.equal(change(p.olp_pnl, q.olp_pnl, deltaKind(null, 'usd')).v, 40);
  assert.equal(change(p.olp_pnl, 0, deltaKind(null, 'usd')).v, 20);
});

test('PnL effect uses prior volume and denominator effect holds current PnL fixed', () => {
  const effects = periodEffects(p, q, false, true);
  assert.deepEqual(effects.tiles.map(t => t.text), ['+0.400\u00a0bps', '−0.100\u00a0bps']);
  assert.equal(deltaKind(null, 'bps'), 'abs');
  for (const volume of [null, 0, -1, Infinity]) {
    assert.equal(periodEffects({ ...p, volume }, q, false, true), null);
    assert.equal(periodEffects(p, { ...q, volume }, false, true), null);
  }
});

test('first report, gaps and inconsistent or incomplete components cannot create a bridge', () => {
  assert.equal(priorReport([q, p], 0), null);
  const gap = { ...q, end: '2026-01-15' };
  assert.equal(priorReport([gap, p], 1), null);
  for (const prior of [null, gap, { ...q, rewards: null }, { ...q, net_profit: -11 }]) {
    assert.equal(periodEffects(p, prior, true, false), null);
  }
});
