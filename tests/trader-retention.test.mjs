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
    { month: '2026-01', size: 25, eligible: [25, 25, 25], returned: [10, 0, 3], days: [14, null, 12] },
    { month: '2026-11', size: 20, eligible: [10, 2, 0], returned: [4, 1, null], days: [13, 7, null] },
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
const trends = {
  dates: ['2026-11-22', '2026-11-29', '2026-12-06', '2026-12-13'], through: '2026-12-13',
  continued: [60, 60, 70, 80], fresh: [20, 20, 20, 30], recent: [10, 10, 10, 10], reactivated: [10, 10, 20, 30],
  again: [4, 5, 13, null], follow: [0.4, 0.5, 0.65, null],
  payAll: [100, 100, 120, 150],
  pay0: [40, 40, 45, 50], pay1: [25, 20, 25, 30], pay2: [15, 10, 15, 20], pay3: [10, 10, 15, 20],
  pay4: [10, 15, 18, 23], pay5: [0, 5, 2, 7],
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
  assert.equal(byId(copy.pointer).tab, 'omni/retention');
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

test('all cohort measures show every observed month at every page range', () => {
  const future = { month: '2026-12', size: 1, eligible: [], returned: [] };
  const file = { ...cohorts, cohorts: [...cohorts.cohorts, future], '@first-trade-revenue': revenue };
  const expected = { retention: [0.4, 0.5, null], frequency: [3.25, 7, null], revenue: [458393.22, null, null] };
  for (const range of ['7d', '30d', '90d', '180d', 'ytd', '1y', 'all']) {
    for (const [measure, values] of Object.entries(expected)) {
      const grid = view('ac.trader_cohorts', file, range, { measure });
      assert.deepEqual(grid.rows.map(row => row.month), ['2026-01', '2026-11']);
      assert.deepEqual(grid.rows[1].active, values);
      assert.deepEqual(grid.rows[1].eligible, [10, 2, 0]);
      assert.equal(grid.rows[1].size, 20);
      assert.equal(grid.observedThrough, '2026-11-30');
    }
  }
});

test('weekly activity puts each wallet in one group and uses total traded for the share', () => {
  const counts = view('rt.activity', trends, '7d', { view: 'count' });
  assert.equal(counts.stacked, true);
  assert.deepEqual(counts.x.map(week => week.key), ['2026-12-13']);
  assert.deepEqual(counts.series.map(s => s.values), [[80], [30], [10], [30]]);
  assert.deepEqual(counts.total.values, [150]);
  assert.equal(counts.headline.value, 30);

  const shares = view('rt.activity', trends, '30d', { view: 'share' });
  assert.equal(shares.x.length, 4);
  assert.equal(shares.yMax, 1);
  assert.deepEqual(shares.series.map(s => s.values.at(-1)), [80 / 150, 30 / 150, 10 / 150, 30 / 150]);
  assert.equal(shares.headline.value, 0.2);
  assert.equal(shares.tipExtra[0].values.at(-1), 150);
  const noTrading = view('rt.activity', { ...trends, payAll: [100, 100, 120, 0] }, '7d', { view: 'share' });
  assert.ok(noTrading.series.every(s => s.values[0] === null));
  assert.equal(noTrading.headline, null);
});

test('next-week retention anchors to the latest complete reactivation cohort', () => {
  const follow = view('rt.activity', trends, '7d', { view: 'follow' });
  assert.deepEqual(follow.x.map(week => week.key), ['2026-12-06']);
  assert.equal(follow.headline.value, 13 / 20);
  assert.equal(follow.observedThrough, '2026-12-06');
  assert.deepEqual(follow.tipExtra.map(s => s.values), [[13], [20]]);
  assert.equal(view('rt.activity', { ...trends, follow: [] }, '30d', { view: 'follow' }).type, 'notice');
});

test('payer history keeps zero and small counts and follows the master range for every tier', () => {
  const dates = Array.from({ length: 42 }, (_, i) => new Date(Date.UTC(2026, 2, 1 + 7*i)).toISOString().slice(0, 10));
  const file = { dates, through: dates.at(-1) };
  for (let j = 0; j < 6; j++) file['pay' + j] = dates.map((_, i) => (i + j) % 10);
  file.pay5[0] = 0;
  file.pay5.splice(18, 8, 2, 1, 2, 2, 2, 1, 1, 3);
  for (const [range, n] of Object.entries({ '7d': 1, '30d': 5, '90d': 13, '180d': 26, ytd: 42, '1y': 42, all: 42 })) {
    for (const band of ['pay0', 'pay1', 'pay2', 'pay3', 'pay4', 'pay5', 'all']) {
      const chart = view('rt.tiers', file, range, { band });
      assert.deepEqual(chart.x.map(week => week.key), dates.slice(-n));
      assert.equal(chart.series.length, band === 'all' ? 6 : 1);
      for (const s of chart.series) assert.deepEqual(s.values, file[s.id].slice(-n));
    }
  }
  const top = view('rt.tiers', trends, 'all', { band: 'pay5' });
  assert.deepEqual(top.series[0].values, [0, 5, 2, 7]);
  assert.equal(top.table().rows.at(-1)[1], '0');
  assert.equal(top.headline.value, 7);
  assert.equal(view('rt.tiers', trends, 'all', { band: 'all' }).headline, null);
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
