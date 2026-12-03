// The run-rate strip on Overview: its catalog entry, its place, and what it prints from runrate.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOG, byId } from '../site/js/catalog.js';
import { stagesOf, changeOf } from '../site/js/runrate-model.js';

const entry = CATALOG.find(c => c.id === 'ov.runrate');
const FILE = {
  as_of: '2026-12-03T02:01:13Z', period: { start: '2026-11-13', end: '2026-11-27' }, per_year: 26,
  stages: {
    accounts: { value: 30423, date: '2026-12-02', base: 26165, base_date: '2026-09-09', change: 0.1627, spark: { dates: ['a', 'b'], values: [null, 25765, 30423] } },
    volume: { value: 756600000000, change: 0.769, spark: { dates: [], values: [427700000000, 756600000000] } },
    gross_revenue: { value: 165233380, change: 0.2508, spark: { dates: [], values: [1, 2] } },
    net_profit: { value: 88552776, change: 0.6768, spark: { dates: [], values: [1, 2] } },
    treasury: { value: 33046676, change: 0.2508, spark: { dates: [], values: [1, 2] } },
  },
  rates: { per_dollar: 2.18, margin: 0.5359, treasury_share: 0.2 },
};

test('the strip opens Overview and names a home card for every stage', () => {
  assert.ok(entry, 'ov.runrate is in the catalog');
  assert.equal(CATALOG.filter(c => c.tab === 'overview')[0].id, 'ov.runrate');
  assert.equal(entry.title, 'Annualised run-rate');
  assert.equal(entry.unitLabel, 'Latest two weeks × 26');
  assert.deepEqual(entry.stages.map(s => s.key), ['accounts', 'volume', 'gross_revenue', 'net_profit', 'treasury']);
  assert.deepEqual(entry.stages.map(s => s.home), ['ac.traded', 'mk.volume', 'fin.waterfall', 'fin.waterfall', 'tr.inflow']);
  entry.stages.forEach(s => assert.ok(byId(s.home) && byId(s.home).tab !== 'overview', s.home));
  assert.ok(entry.info.split(/\s+/).length <= 50, 'info text within 50 words');
  assert.ok(!/[·:]/.test(entry.title + entry.info + entry.stages.map(s => s.label).join('')), 'no middle dot, no colon');
});

test('no valuation anywhere in the strip: no FDV, no multiple, no Polymarket', () => {
  const text = JSON.stringify(entry);
  assert.ok(!/fdv|polymarket|valuation/i.test(text), String(text.match(/fdv|polymarket|valuation/i)));
  assert.ok(!entry.rates.some(r => r.unit === 'times'), 'no multiple among the rates');
  assert.deepEqual(entry.rates.map(r => r.to), ['gross_revenue', 'net_profit', 'treasury']);
});

test('the four all-time tiles stay on Overview, after the strip, and the strip prints no all-time figure', () => {
  const ov = CATALOG.filter(c => c.tab === 'overview').map(c => c.id);
  for (const id of ['ov.t_volume', 'ov.t_revenue', 'ov.t_profit', 'ov.t_accounts']) assert.ok(ov.indexOf(id) > ov.indexOf('ov.runrate'), id);
  const m = stagesOf(entry, FILE);
  assert.deepEqual(m.map(s => s.note && s.note.pre), ['Last 30 days', null, null, null, null]);
});

test('each stage prints its figure and its 12-week change; a rate sits before the stage it leads to', () => {
  const m = stagesOf(entry, FILE);
  assert.deepEqual(m.map(s => s.text), ['30,423', '$757B', '$165M', '$88.6M', '$33.0M']);
  assert.deepEqual(m.map(s => s.change && s.change.text), ['+16.3%', '+76.9%', '+25.1%', '+67.7%', '+25.1%']);
  assert.deepEqual(m.map(s => s.changeLabel), ['12 weeks', '12 weeks', '12 weeks', '12 weeks', '12 weeks']);
  assert.deepEqual(m.map(s => s.rate && `${s.rate.text} ${s.rate.caption}`),
    [null, null, '2.2 bps of volume', '53.6% margin', '20.0% of gross revenue']);
  assert.deepEqual(m[0].spark, [25765, 30423], 'a series leaves out its empty days');
});

test('a missing figure prints a dash and a missing change prints none', () => {
  const file = structuredClone(FILE);
  file.stages.volume.value = null; file.stages.volume.change = null; file.rates.per_dollar = null;
  const m = stagesOf(entry, file);
  assert.equal(m[1].text, '—');
  assert.equal(m[1].change, null);
  assert.equal(m[2].rate.text, '—');
  assert.equal(changeOf(0.0004).dir, 'flat');
  assert.equal(changeOf(-0.12).dir, 'down');
});
