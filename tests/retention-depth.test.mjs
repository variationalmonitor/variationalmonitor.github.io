import test from 'node:test';
import assert from 'node:assert/strict';
import { detailAt, detailPanel, findLevel, isolatedWeek, moveLevel, weeklyObserved } from '../site/js/depth.js';
import { addressOf, wanted } from '../site/js/inspect-core.js';
import { buildTrend } from '../site/js/retention.js';

const compare = {
  entry: { id: 'rt.compare' },
  cfg: { tier: 'balance', baseline: '20261206' },
  view: { type: 'size-weekly', sizeView: true, rows: [{ label: '<$100', active: [0] }] },
  file: { weeks: [
    { end: '2026-11-22', balance: [{ label: '<$100', n: 5, active: [3], base: 75, revenue: [30] }] },
    { end: '2026-11-29', balance: [{ label: '<$100', n: 0, active: [], base: 0, revenue: [] }] },
    { end: '2026-12-06', balance: [{ label: '<$100', n: 10, active: [0], base: 100, revenue: [0] }] },
    { end: '2026-12-13', balance: [{ label: '<$100', n: 12, active: [], base: 120, revenue: [] }] },
  ] },
};

test('weekly comparison links preserve observed zero and skip empty or future weeks', () => {
  const level = detailAt(compare, 0, 0);
  assert.deepEqual(level, { v: 'groupWeek', card: 'rt.compare', key: '2026-12-13', detail: 'balance0' });
  const params = new URLSearchParams([['card', level.card], ...addressOf(level)]);
  assert.deepEqual(findLevel(compare, wanted(params)), level);
  for (const at of ['2026-12-06', '2026-12-20']) {
    params.set('at', at);
    assert.equal(findLevel(compare, wanted(params)), undefined, at);
  }
  assert.equal(moveLevel(compare, level, 1) ?? null, null);
  assert.equal(moveLevel(compare, level, -1).key, '2026-11-29');
  const model = {};
  const sections = detailPanel(model, compare, level);
  assert.deepEqual(model.fig, { value: 0, unit: 'pct' });
  assert.equal(sections[0].tiles[0].value, 0);
  assert.equal(sections[0].tiles[1].value, 0);
});

test('fixed and first-trade heatmaps reject missing cells while retaining links for zero retention', () => {
  const fixed = {
    ...compare,
    entry: { id: 'rt.trend' },
    view: { type: 'heatmap', sizeView: true, rows: [{ label: '<$100', active: [0, null] }] },
  };
  const firstTrade = {
    entry: { id: 'ac.trader_cohorts' },
    view: { type: 'heatmap', rows: [{ month: '2026-11', label: 'November 2026', active: [0, null] }] },
  };
  for (const [card, valid, invalid] of [
    [fixed, { at: '2026-12-13', detail: 'balance0' }, { at: '2026-12-20', detail: 'balance0' }],
    [firstTrade, { at: '2026-11-01', detail: 'w1' }, { at: '2026-11-01', detail: 'w2' }],
  ]) {
    const observed = detailAt(card, 0, 0);
    assert.ok(observed);
    assert.deepEqual(findLevel(card, valid), observed);
    assert.equal(findLevel(card, invalid), undefined);
    assert.equal(detailAt(card, 0, 1), null);
  }
  assert.equal(findLevel(fixed, { at: '2026-12-13', detail: 'spend0' }), undefined);
});

const app = { G: { range: 'all' } };
const dates = ['2026-11-22', '2026-11-29', '2026-12-13'];
const activity = {
  dates, through: dates.at(-1), payAll: [10, 10, 12],
  continued: [4, 5, 6], fresh: [2, 0, 3], recent: [2, 2, 2], reactivated: [2, 3, 1],
  pay0: [4, 5, 5], pay1: [2, 1, 2], pay2: [1, 1, 1], pay3: [1, 2, 2], pay4: [1, 1, 1], pay5: [1, 0, 1],
};
const sizeTrend = {
  through: '2026-12-13',
  weeks: [
    { end: '2026-11-22', balance: [{ label: '<$100', n: 5, active: [3], base: 80, revenue: [40] }] },
    { end: '2026-11-29', balance: [{ label: '<$100', n: 5, active: [2], base: 80, revenue: [null] }] },
    { end: '2026-12-06', balance: [{ label: '<$100', n: 5, active: [0], base: 80, revenue: [0] }] },
  ],
};
const sizeConfig = { id: 'rt.trend', tier: 'balance', segment: 'balance5' };

test('weekly chart links require an observed value in a visible series, including zero', () => {
  const isolated = buildTrend(sizeConfig, sizeTrend, { iso: 'revenue' }, app);
  const combined = buildTrend(sizeConfig, sizeTrend, {}, app);
  assert.equal(weeklyObserved(isolated, '2026-12-06'), false);
  assert.equal(weeklyObserved(combined, '2026-12-06'), true);
  assert.equal(weeklyObserved(isolated, '2026-12-13'), true);
  assert.equal(weeklyObserved(isolated, '2026-12-20'), false);
  assert.equal(weeklyObserved({ type: 'notice' }, '2026-12-13'), false);
});

test('isolated activity reports its share and compares against the previous calendar week', () => {
  const view = buildTrend({ id: 'rt.activity', view: 'share' }, activity, { iso: 'fresh' }, app);
  assert.deepEqual(isolatedWeek(view, '2026-11-29'), { label: 'New', unit: 'pct', value: 0, prior: 0.2 });
  assert.deepEqual(isolatedWeek(view, '2026-12-13'), { label: 'New', unit: 'pct', value: 0.25, prior: null });
  assert.equal(isolatedWeek(view, '2026-12-06'), null);
});

test('isolated payer tiers report trader counts and retain a prior zero', () => {
  const input = { ...activity, dates: ['2026-11-29', '2026-12-06', '2026-12-13'], pay5: [1, 0, 1] };
  const view = buildTrend({ id: 'rt.tiers', band: 'all' }, input, { iso: 'pay5' }, app);
  assert.deepEqual(isolatedWeek(view, '2026-12-13'), { label: '$100K+', unit: 'count', value: 1, prior: 0 });
  assert.equal(isolatedWeek({ ...view, iso: null }, '2026-12-13'), null);
  assert.equal(isolatedWeek({ ...view, iso: 'pay0' }, '2026-12-13'), null);
});

test('isolated implied revenue retention distinguishes unavailable rates from zero', () => {
  const view = buildTrend(sizeConfig, sizeTrend, { iso: 'revenue' }, app);
  assert.deepEqual(isolatedWeek(view, '2026-11-29'), { label: 'Implied revenue retention', unit: 'pct', value: 0.5, prior: null });
  assert.equal(isolatedWeek(view, '2026-12-06'), null);
  assert.deepEqual(isolatedWeek(view, '2026-12-13'), { label: 'Implied revenue retention', unit: 'pct', value: 0, prior: null });
});

test('partial cohorts show full group and eligible count alongside retention', () => {
  const row = {month:'2026-12',label:'Dec 2026',tooltip:'Dec 2026',size:2350,
    eligible:[2011],returned:[1030],active:[1030/2011]};
  const vm = {};
  const items = detailPanel(vm,{view:{rows:[row]}},{v:'firstAge',key:'2026-12-01',detail:'w1'});
  const peers = items.find(item => item.k === 'rd-peersTable');
  assert.deepEqual(peers.cols.map(c => c.key), ['label','size','eligible','count','share']);
  assert.equal(peers.rows[0].size,2350);
  assert.equal(peers.rows[0].eligible,2011);
  assert.equal(vm.fig.value,1030/2011);
});
