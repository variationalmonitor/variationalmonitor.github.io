import test from 'node:test';
import assert from 'node:assert/strict';
import { detailAction, readable, shortLabel, shortUnit } from '../site/js/chart-labels.js';

test('weekly dates are on the axis, while activity and follow-up cohorts still identify the figure', () => {
  for (const id of ['ac.weekly_retention', 'ov.weekly_retention', 'rt.tiers']) {
    assert.equal(shortLabel(id, 'Week ended 13 Dec 2026', {}), '');
  }
  assert.equal(shortLabel('rt.activity', 'Reactivated, 7–13 Dec', { stacked: true }), 'Reactivated');
  assert.equal(shortLabel('rt.activity', '7–13 Dec cohort', {}), '7–13 Dec cohort');
  assert.equal(shortLabel('ov.volume', '90D total', {}), '90D total');
  assert.equal(shortLabel('dp.flows', '90D net', {}), '90D net');
  assert.equal(shortLabel('tr.t_reported', 'As of 11 Dec 2026', {}), 'As of 11 Dec 2026');
});

test('the selected size and interval remain available to standalone exports', () => {
  const execution = Object.freeze({ type: 'dots', unitLabel: 'Round-trip cost at $100K, bps' });
  assert.equal(shortUnit('ex.venue', execution), null);
  assert.equal(execution.unitLabel, 'Round-trip cost at $100K, bps');
  const bars = { unitLabel: 'USD per week', interval: { offered: ['d', 'w'] } };
  assert.equal(shortUnit('ov.volume', bars), null);
  assert.equal(bars.unitLabel, 'USD per week');
  assert.equal(shortUnit('ov.volume', { unitLabel: bars.unitLabel }), 'USD per week');
  assert.equal(shortUnit('mk.oi', { unitLabel: 'USD at day end' }), 'USD at day end');
  assert.equal(shortUnit('tf.classes', { unitLabel: 'Share per day, 89 sampled days', sampled: 89 }), '89 sampled days');
});

test('only available observations suggest an action, including a genuine zero', () => {
  const m = { pick: true, type: 'time', series: [{ values: [null, 0] }, { hidden: true, values: [1, 2] }] };
  assert.equal(readable(m, -1), false);
  assert.equal(readable(m, 0), false);
  assert.equal(readable(m, 1), true);
  assert.equal(readable({ ...m, pick: false }, 1), false);
  assert.equal(detailAction('ov.volume', m, {}), 'for market breakdown');
  assert.equal(detailAction('dp.flows', { pick: false }, {}), undefined);
  assert.equal(detailAction('rt.trend', { type: 'heatmap', pick: true }, {}), 'for cohort history');
  assert.equal(detailAction('rt.activity', m, { view: 'follow' }), 'for returning traders');
});
