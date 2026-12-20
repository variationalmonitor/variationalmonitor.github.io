import test from 'node:test';
import assert from 'node:assert/strict';
import { calendar, combine, adjacent, amount, diff } from '../site/js/financial-periods.js';
import { CATALOG } from '../site/js/catalog.js';

const day = 86400000;
const date = n => new Date(Date.UTC(2024, 0, 1) + n * day).toISOString().slice(0, 10);
function report(start, days, profit = 4) {
  return { start: date(start - 1), end: date(start + days - 1), days,
    spreads_paid: days * 10, mm_costs: days * 2, net_revenue: days * 8,
    rewards: days * (8 - profit), net_profit: days * profit, treasury_inflow: days, olp_pnl: days * (profit - 1) };
}
const reports = [report(0, 15), report(15, 14), report(29, 13, -2), report(42, 15), report(57, 14)];
const dates = Array.from({length: 60}, (_, i) => date(i));
const daily = { dates, total: dates.map((_, i) => i < 31 ? 1000 : 2000), src: dates.map(() => 0) };
const rate = { ratio: ['spreads_paid', 'volume', 1e4], unit: 'bare' };

test('Operating Results tiles put net profit before OLP and keep rewards in the statement', () => {
  const entries = CATALOG.filter(c => c.tab === 'financials/results');
  assert.deepEqual(entries.filter(c => c.form === 'stat').map(c => c.headline.col),
    ['spreads_paid', 'net_revenue', 'net_profit', 'olp_pnl']);
  assert.ok(entries.find(c => c.id === 'fin.table').lines.some(l => l.field === 'rewards'));
});

test('allocate the days of a loss across Jan and leap February and use daily volume for bps', () => {
  const { month, year, quarter } = calendar(reports, daily);
  assert.equal(quarter, undefined);
  assert.deepEqual(month.map(m => m.days), [31, 29]);
  assert.deepEqual(month.map(m => m.net_profit), [29 * 4 - 2 * 2, 18 * 4 - 11 * 2]);
  assert.deepEqual(month.map(m => m.volume), [31000, 58000]);
  assert.equal(amount(month[0], rate), 100);
  assert.deepEqual(diff(month[1], adjacent(month, 1), rate), {value: -50, unit: 'bps'});
  assert.equal(year[0].partial, true);
  assert.equal(year[0].net_profit, combine(reports).net_profit);
  for (const p of month) assert.equal(p.net_profit, p.treasury_inflow + p.olp_pnl);
});

test('a gap, overlap, bad identity or absent input cannot create a calendar comparison', () => {
  for (const bad of [reports.filter((_, i) => i !== 2), [...reports.slice(0, 3), ...reports.slice(2)],
    reports.map((p, i) => i === 2 ? {...p, rewards: 0} : p)]) {
    assert.equal(combine(bad), null);
    assert.equal(calendar(bad).month, undefined);
  }
  for (const key of ['duplicate', 'missing', 'modeled']) {
    const doc = structuredClone(daily);
    if (key === 'duplicate') doc.dates[3] = doc.dates[2];
    if (key === 'missing') doc.total[3] = null;
    if (key === 'modeled') doc.src[3] = 2;
    const { month } = calendar(reports, doc);
    assert.equal(amount(month[0], rate), null);
    assert.equal(amount(month[1], rate), 50);
    assert.equal(diff(month[1], month[0], rate), null);
  }
});

test('only adjacent complete periods compare, regardless of unequal day counts', () => {
  const r = Array.from({length: 55}, (_, i) => report(i * 14, 14));
  const { quarter, half, year } = calendar(r);
  for (const list of [quarter, half, year]) assert.equal(adjacent(list, 1), list[0]);
  assert.deepEqual(year.map(p => p.days), [366, 365, 39]);
  assert.equal(adjacent(year, 2), null);
  assert.equal(adjacent([quarter[0], quarter[2]], 1), null);
  assert.equal(diff(year[2], year[1], {field:'net_profit'}), null);
  assert.deepEqual(diff(report(14, 14), report(0, 14, -1), {field:'net_profit'}), {value:70, unit:'usd'});
});

test('calendar volume accepts only observed Omni or Variational days with aligned provenance', () => {
  for (const src of [undefined, [], daily.src.slice(1), '0'.repeat(60)]) {
    assert.equal(calendar(reports, { ...daily, src }).month[0].volume, null);
  }
  for (const code of [0, 1, 2, 3, 4, null, '0', undefined]) {
    const src = daily.src.slice();
    src[10] = code;
    const [jan, feb] = calendar(reports, { ...daily, src }).month;
    const observed = code === 0 || code === 3;
    assert.equal(jan.volume, observed ? 31000 : null);
    assert.equal(amount(jan, rate), observed ? 100 : null);
    assert.equal(feb.volume, 58000);
    assert.equal(jan.net_profit, 112);
  }
});

test('the displayed fallback owns all three financial links across refresh, navigation and range changes', async () => {
  globalThis.document = {createElement: () => ({getContext: () => ({})}), addEventListener() {}};
  globalThis.window = {addEventListener() {}};
  globalThis.ResizeObserver = class {};
  const { Card, applyParams, paramsOf } = await import('../site/js/card.js');
  const table = CATALOG.find(c => c.id === 'fin.table');
  const waterfall = CATALOG.find(c => c.id === 'fin.waterfall');
  const history = CATALOG.find(c => c.id === 'fin.cumulative');
  const changed = [];
  const app = { G: {range: 'all'}, meta: {data_as_of: '2024-04-07'}, reparam: e => changed.push(e.id) };
  const draw = rows => Card.prototype.viewOf.call({}, table, {periods:rows}, {}, app, false, 0);
  const link = e => new URLSearchParams(paramsOf(e)).toString();
  for (const url of ['comparison=month&period=2024-03', 'comparison=month&period=2024-13']) {
    applyParams(waterfall, new URLSearchParams(url));
    assert.equal(draw(reports).cols.find(c => c.focus).key, '2024-02');
    assert.equal(link(waterfall), 'comparison=month&period=2024-02');
    assert.equal(link(table), link(waterfall));
    assert.equal(link(history), link(waterfall));
    const longer = [...reports, report(71, 14), report(85, 14)];
    assert.equal(draw(longer).cols.find(c => c.focus).key, '2024-02');
    applyParams(table, new URLSearchParams(url.replace('13', '03')));
    assert.equal(draw(longer).cols.find(c => c.focus).key, '2024-03');
  }
  const owners = ['fin.waterfall', 'fin.table', 'fin.cumulative'];
  assert.deepEqual(changed, [...owners, ...owners]);
  applyParams(table, new URLSearchParams('period=range'));
  assert.equal(draw(reports).activePeriod, 0);
  app.G.range = '30d';
  assert.equal(draw(reports).activePeriod, 2);
  assert.equal(link(table), 'period=' + reports.at(-1).end);
  assert.equal(link(waterfall), link(table));
  assert.equal(link(history), link(table));
  applyParams(history, new URLSearchParams('comparison=quarter&period=2024-01'));
  assert.equal(link(waterfall), 'comparison=quarter&period=2024-01');
  assert.equal(link(table), link(waterfall));
  applyParams(table, new URLSearchParams());
  assert.equal(link(waterfall), '');
});
