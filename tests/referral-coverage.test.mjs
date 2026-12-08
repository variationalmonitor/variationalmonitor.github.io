import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.document ??= { addEventListener() {} };
globalThis.window ??= { addEventListener() {} };
const { COVERAGE, coverageWindow } = await import('../site/js/coverage.js');

const counts = { distinctWallets: 2, first: 1, returning: 1, claims: 4, paid: 7.1 };
const ledgerThrough = '2026-12-07';
const daily = { ledgerThrough, rows: [{ day: ledgerThrough, ...counts, distinctWallets: 1, first: 0 }] };
const week = { week: '2026-11-30', through: '2026-12-06', ...counts };
const depth = { ledgerThrough, rows: [{ month: '2026-11', through: '2026-11-30', ...counts }], weeks: [
  { ...week, week: '2026-11-23', through: '2026-11-29' }, week,
] };
const view = (range, coverageInterval, archive = depth) => COVERAGE.referrals.build([archive, daily],
  coverageWindow(range, '2026-12-08', true), { coverageInterval });

test('Weekly uses the complete UTC week closing in range, including the Monday before a 7D window', () => {
  const result = view('7d', 'weekly');
  assert.equal(result.view.grain, 'w');
  assert.deepEqual(result.view.x, [{ key: '2026-11-30', from: '2026-11-30', to: '2026-12-06',
    label: '30 Nov – 6 Dec 2026 UTC', tick: '30 Nov' }]);
  assert.deepEqual(result.view.headline, { value: 2, unit: 'count', label: '30 Nov – 6 Dec 2026' });
  assert.deepEqual(result.view.series.map(row => row.values), [[1], [1]]);
  assert.deepEqual(result.view.tipExtra.map(row => row.values), [[0.5], [4], [7.1]]);
});

test('Recipient intervals preserve their defaults and accept older archives without weekly aggregates', () => {
  assert.equal(view('7d').view.grain, 'd');
  const all = view('90d');
  assert.equal(all.view.grain, 'm');
  assert.deepEqual(all.controls[0].opts.map(opt => opt.label), ['Daily', 'Weekly', 'Monthly']);
  assert.equal(view('24h', 'weekly').view.grain, 'd');
  const { rows } = depth, legacy = { ledgerThrough, rows };
  const result = view('7d', 'weekly', legacy);
  assert.equal(result.view.grain, 'd');
  assert.deepEqual(result.controls[0].opts.map(opt => opt.label), ['Daily']);
});

test('Partial, future, duplicate and inconsistent weekly rows cannot supply a recipient chart', () => {
  for (const weeks of [[{ ...week, through: '2026-12-05' }],
    [{ ...week, week: '2026-12-07', through: '2026-12-13' }], [week, week], [{ ...week, first: 2 }]]) {
    assert.throws(() => view('7d', 'weekly', { ...depth, weeks }), /Malformed coverage archive/);
  }
});
