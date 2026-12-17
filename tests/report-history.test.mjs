import test from 'node:test';
import assert from 'node:assert/strict';
import { reportHistory } from '../site/js/report-history.js';
import { dayNum, isoDay } from '../site/js/format.js';

const configurations = [['ov.profit', 'usd'], ['ov.olp', 'usd'], ['olp.period', 'usd'], ['olp.period', 'bps']];
function reports() {
  let n = dayNum('2025-10-31');
  return Array.from({ length: 21 }, (_, i) => {
    const start = isoDay(n), days = i === 4 ? 13 : i === 5 ? 15 : 14;
    n += days;
    const volume = i ? 1000000 * (i + 1) : null;
    const spreads_paid = 300 + i * 15, mm_costs = 180 + i * 4, rewards = 10 + i, treasury_inflow = i === 3 ? 200 : 70;
    const net_profit = spreads_paid - mm_costs - rewards;
    return { start, end: isoDay(n), days, volume, spreads_paid, mm_costs, rewards, treasury_inflow,
      net_profit, olp_pnl: net_profit - treasury_inflow, spreads_bps: 999, olp_bps: 999 };
  });
}
const sum = (rows, k) => rows.reduce((n, r) => n + r[k], 0);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, a + ' vs ' + b);

test('each report uses only observed history and compares equal report counts, adjusted for days', () => {
  const data = reports();
  for (const [id, unit] of configurations) {
    const target = id === 'ov.profit' ? 'net_profit' : 'olp_pnl';
    for (const [i, p] of data.entries()) {
      const sections = reportHistory(data, i, id, unit);
      assert.equal(sections.length, i < 2 ? 0 : i < 8 ? 1 : 3);
      if (!sections.length) continue;
      const { x, series } = sections[0].model;
      assert.equal(x.length, i);
      assert.equal(x.at(-1).key, p.end);
      for (const line of series) {
        assert.deepEqual(line.values, data.slice(1, i + 1).map(row => row[line.id] / row.volume * 1e4));
      }
      if (i < 8) continue;
      const a = data.slice(i - 7, i - 3), b = data.slice(i - 3, i + 1);
      const daily = rows => sum(rows, target) / sum(rows, 'days');
      const drivers = sections.find(s => s.kind === 'bars').rows;
      close(sum(drivers, 'value'), daily(b) - daily(a));
      close(drivers[0].value, (sum(b, 'volume') / sum(b, 'days') - sum(a, 'volume') / sum(a, 'days')) * sum(a, target) / sum(a, 'volume'));
      const table = sections.find(s => s.kind === 'table');
      const rate = table.rows.find(r => r.label === 'Gross revenue');
      close(rate.current, sum(b, 'spreads_paid') / sum(b, 'volume') * 1e4);
      assert.deepEqual([table.rows[0].prior, table.rows[0].current], [sum(a, 'days'), sum(b, 'days')]);
      if (i === 8) {
        assert.equal(table.cols[1].label, '15 Nov 2025');
        assert.equal(table.cols[1].sub, 'to 8 Jan 2026');
        assert.equal(table.cols[2].label, '9 Jan 2026');
        assert.deepEqual([sum(a, 'days'), sum(b, 'days')], [55, 57]);
      }
    }
  }
});

test('gaps, malformed dates, incomplete amounts and broken identities invalidate comparisons', () => {
  for (const patch of [{ volume: null }, { volume: 0 }, { volume: -1 }, { volume: Infinity }, { rewards: null },
    { days: 8 }, { end: '2026-02-30' }, { net_profit: NaN }, { olp_pnl: 0 }, { mm_costs: 22 }]) {
    const data = reports();
    Object.assign(data[16], patch);
    assert.deepEqual(reportHistory(data, 16, 'ov.profit', 'usd'), []);
    assert.equal(reportHistory(data, 20, 'ov.profit', 'usd').length, 1);
  }
  const missing = reports();
  missing.splice(16, 1);
  const [chart, table] = reportHistory(missing, 19, 'olp.period', 'bps');
  assert.equal(chart.model.x.length, 4);
  assert.equal(table, undefined);
  assert.deepEqual(reportHistory(missing, 0, 'ov.olp', 'usd'), []);
  assert.deepEqual(reportHistory(missing, 12, 'ov.volume', 'usd'), []);
});

test('unchanged rates leave only volume effects, including a loss-making OLP', () => {
  const base = reports()[3];
  const data = reports().slice(6, 14).map(({ start, end, days }, i) => {
    const scale = i < 4 ? 1 : 2;
    const row = { start, end, days };
    for (const k of ['volume', 'spreads_paid', 'mm_costs', 'rewards', 'treasury_inflow', 'net_profit', 'olp_pnl']) row[k] = base[k] * scale;
    return row;
  });
  const rows = reportHistory(data, 7, 'ov.olp', 'usd').find(s => s.kind === 'bars').rows;
  close(rows[0].value, base.olp_pnl / 14);
  assert.ok(rows[0].value < 0);
  for (const r of rows.slice(1)) close(r.value, 0);
});
