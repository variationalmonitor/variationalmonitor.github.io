import test from 'node:test';
import assert from 'node:assert/strict';
import { byId, cardsOf } from '../site/js/catalog.js';

globalThis.document = { createElement: () => ({ getContext: () => ({}) }), addEventListener() {} };
globalThis.window = { addEventListener() {} };
globalThis.ResizeObserver = class {};
const { Card } = await import('../site/js/card.js');

const weekly = {
  through: '2026-12-06', as_of: '2026-12-07T00:00:00Z',
  rows: [
    { week: '2026-11-23', through: '2026-11-29', prior: 250, returned: 150, share: 0.6 },
    { week: '2026-11-30', through: '2026-12-06', prior: 200, returned: 150, share: 0.75 },
  ],
};
const cohorts = {
  through: '2026-11-30', as_of: '2026-12-01T00:00:00Z', first_reliable: '2026-01-24',
  cohorts: [
    { month: '2026-01', size: 25, eligible: [25, 25, 25], returned: [10, 0, 3] },
    { month: '2026-11', size: 20, eligible: [10, 2, 0], returned: [4, 1, null] },
  ],
};
const revenue = {
  through: cohorts.through, as_of: cohorts.as_of, coverage_start: '2026-01-24',
  historical_rate: { start: '2026-01-24', end: '2026-02-20', share: 0.1, method: 'assumed_continuity' },
  cohorts: [
    { month: '2026-01', revenue: [12534.45, 0, 72.6], estimated: [true, false, false] },
    { month: '2026-11', revenue: [458393.22, null, null] },
  ],
};

function view(id, file, range, options = {}) {
  return Card.prototype.viewOf.call({}, { ...byId(id), ...options }, file, {}, {
    G: { range }, meta: { data_as_of: '2026-12-13T00:00:00Z' },
  }, false, 0);
}

test('Overview links to the same weekly series and puts it beside Accounts that traded', () => {
  const overview = cardsOf('overview');
  const copy = overview[overview.findIndex(entry => entry.id === 'ov.traded') + 1];
  assert.equal(copy.id, 'ov.weekly_retention');
  assert.equal(copy.span, 6);
  assert.equal(copy.pointer, 'ac.weekly_retention');
  assert.equal(copy.file, byId(copy.pointer).file);
  assert.equal(copy.info, byId(copy.pointer).info);
  const month = view(copy.id, weekly, '30d');
  assert.deepEqual(month.x.map(point => point.key), ['2026-11-29', '2026-12-06']);
  const week = view(copy.pointer, weekly, '7d');
  assert.deepEqual(week.x.map(point => point.key), ['2026-12-06']);
  assert.equal(week.observedThrough, '2026-12-06');
  assert.equal(week.series[0].gappy, true);
  assert.equal(week.headline.value, 0.75);
  assert.deepEqual(week.tipExtra.map(series => series.values[0]), [150, 200]);
});

test('both cohort measures show every observed month at every page range', () => {
  const future = { month: '2026-12', size: 1, eligible: [], returned: [] };
  const file = { ...cohorts, cohorts: [...cohorts.cohorts, future], '@first-trade-revenue': revenue };
  for (const range of ['7d', '30d', '90d', '180d', 'ytd', '1y', 'all']) {
    for (const measure of ['retention', 'revenue']) {
      const grid = view('ac.trader_cohorts', file, range, { measure });
      assert.deepEqual(grid.rows.map(row => row.month), ['2026-01', '2026-11']);
      assert.deepEqual(grid.rows[1].active, measure === 'retention' ? [0.4, 0.5, null] : [458393.22, null, null]);
      assert.deepEqual(grid.rows[1].eligible, [10, 2, 0]);
      assert.equal(grid.rows[1].size, 20);
      assert.equal(grid.observedThrough, '2026-11-30');
    }
  }
});

test('matching revenue keeps exact amounts, measured zeros, coverage gaps and historical assumptions', () => {
  const result = view('ac.trader_cohorts', { ...cohorts, '@first-trade-revenue': revenue }, 'all', { measure: 'revenue' });
  assert.equal(result.type, 'heatmap');
  assert.deepEqual(result.rows.map(row => row.active), [[12534.45, 0, 72.6], [458393.22, null, null]]);
  assert.deepEqual(result.rows[0].estimated, [true, false, false]);
  assert.equal(result.hasMatureGap, true);
  assert.equal(result.width, 3);
  assert.match(result.notes.join(' '), /24 Jan – 20 Feb 2026 uses the 10% Treasury share/);
  assert.equal(result.observedThrough, '2026-11-30');
});

test('unavailable or mismatched revenue leaves retention usable', () => {
  for (const snapshot of [null, { ...revenue, through: '2026-11-29' }, { ...revenue, as_of: '2026-12-02T00:00:00Z' }]) {
    const file = { ...cohorts, '@first-trade-revenue': snapshot };
    assert.deepEqual(view('ac.trader_cohorts', file, 'all', { measure: 'revenue' }), {
      type: 'notice', fit: true, legend: [], message: 'Cohort revenue data unavailable',
    });
    assert.equal(view('ac.trader_cohorts', file, 'all').type, 'heatmap');
  }
});
