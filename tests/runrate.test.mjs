// The run-rate strip on Overview: its catalog entry, the variant switch, and what it prints from runrate.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOG, FOLDED, RUNRATE_FOLD, CARD_ALIAS, byId } from '../site/js/catalog.js';
import { stagesOf, changeOf } from '../site/js/runrate-model.js';

const entry = CATALOG.find(c => c.id === 'ov.runrate');
const FILE = {
  as_of: '2026-12-03T02:01:13Z', period: { start: '2026-11-13', end: '2026-11-27' }, per_year: 26,
  stages: {
    accounts: { value: 30423, date: '2026-12-02', base: 26165, base_date: '2026-09-09', change: 0.1627, all_time: 140517, spark: { dates: ['a', 'b'], values: [null, 25765, 30423] } },
    volume: { value: 756600000000, change: 0.769, all_time: 517938801997.19, spark: { dates: [], values: [427700000000, 756600000000] } },
    gross_revenue: { value: 165233380, change: 0.2508, all_time: 71008265, spark: { dates: [], values: [1, 2] } },
    net_profit: { value: 88552776, change: 0.6768, all_time: 31079419, spark: { dates: [], values: [1, 2] } },
    treasury: { value: 33046676, change: 0.2508, spark: { dates: [], values: [1, 2] } },
    fdv: { value: 1064938445.18, date: '2026-12-03', spark: { dates: [], values: [1, 2] } },
  },
  rates: { per_dollar: 2.18, margin: 0.5359, treasury_share: 0.2, fdv_revenue: 6.45 },
};

test('the strip opens Overview and names a home card for every stage', () => {
  assert.ok(entry, 'ov.runrate is in the catalog');
  assert.equal(CATALOG.filter(c => c.tab === 'overview')[0].id, 'ov.runrate');
  assert.equal(entry.title, 'Annualised run-rate');
  assert.equal(entry.unitLabel, 'Latest two weeks × 26');
  assert.deepEqual(entry.stages.map(s => s.key), ['accounts', 'volume', 'gross_revenue', 'net_profit', 'treasury', 'fdv']);
  assert.deepEqual(entry.stages.map(s => s.home), ['ac.traded', 'mk.volume', 'fin.waterfall', 'fin.waterfall', 'tr.inflow', 'var.fdv']);
  entry.stages.forEach(s => assert.ok(byId(s.home) && byId(s.home).tab !== 'overview', s.home));
  assert.ok(entry.info.split(/\s+/).length <= 50, 'info text within 50 words');
  assert.ok(!/[·:]/.test(entry.title + entry.info + entry.stages.map(s => s.label).join('')), 'no middle dot, no colon');
});

test('one constant folds the four all-time tiles into the strip (variant B is the default)', () => {
  assert.equal(RUNRATE_FOLD, true);
  assert.deepEqual(FOLDED.map(c => c.id).sort(), ['ov.t_accounts', 'ov.t_profit', 'ov.t_revenue', 'ov.t_volume']);
  FOLDED.forEach(c => {
    assert.ok(!CATALOG.includes(c), `${c.id} is not drawn`);
    assert.equal(CARD_ALIAS[c.id], 'ov.runrate');
  });
});

test('variant B: each stage prints its figure, its 12-week change and the folded all-time figure', () => {
  const m = stagesOf(entry, FILE, { fold: true, folded: FOLDED });
  assert.deepEqual(m.map(s => s.text), ['30,423', '$757B', '$165M', '$88.6M', '$33.0M', '$1.06B']);
  assert.deepEqual(m.map(s => s.change && s.change.text), ['+16.3%', '+76.9%', '+25.1%', '+67.7%', '+25.1%', null]);
  assert.deepEqual(m.map(s => s.changeLabel), ['12 weeks', '12 weeks', '12 weeks', '12 weeks', '12 weeks', 'Polymarket']);
  assert.deepEqual(m.map(s => s.note && [s.note.pre, s.note.fig, s.note.post].join('')),
    ['140,517 funded', 'All time $518B', 'Since Feb 2026 $71.0M', 'Since Feb 2026 $31.1M', null, null]);
  // a rate sits before the stage it leads to, none between accounts and volume
  assert.deepEqual(m.map(s => s.rate && `${s.rate.text} ${s.rate.caption}`),
    [null, null, '2.2 bps of volume', '53.6% margin', '20.0% of gross revenue', '6.5× gross revenue']);
  assert.deepEqual(m[0].spark, [25765, 30423], 'a series leaves out its empty days');
});

test('variant A: the tiles stay, and the strip keeps the accounts window as its small line', () => {
  const m = stagesOf(entry, FILE, { fold: false, folded: FOLDED });
  assert.deepEqual(m.map(s => s.note && s.note.pre), ['Last 30 days', null, null, null, null, null]);
});

test('a missing figure prints a dash and a missing change prints none', () => {
  const file = structuredClone(FILE);
  file.stages.volume.value = null; file.stages.volume.change = null; file.rates.per_dollar = null;
  const m = stagesOf(entry, file, { fold: true, folded: FOLDED });
  assert.equal(m[1].text, '—');
  assert.equal(m[1].change, null);
  assert.equal(m[2].rate.text, '—');
  assert.equal(changeOf(0.0004).dir, 'flat');
  assert.equal(changeOf(-0.12).dir, 'down');
});
