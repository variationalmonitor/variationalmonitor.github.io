import test from 'node:test';
import assert from 'node:assert/strict';
import { byId } from '../site/js/catalog.js';

globalThis.document = { createElement: () => ({ getContext: () => ({}) }), addEventListener() {} };
globalThis.window = { addEventListener() {} };
globalThis.ResizeObserver = class {};
const { buildUnlock } = await import('../site/js/card.js');
const rows = ['Genesis distribution', 'Ecosystem', 'Team', 'Investors'].map((label, i) =>
  ({ label, pct: [.32, .18, .2, .3][i] }));
const split = {
  rows, genesis_unlocked: 1, reserve: 'first_year_grants_excluding_liquidity_loans',
  grant_min_months: 12, team_lock_months: 12, team_monthly_tranches: 24,
  investor_lock_months: 12, investor_daily_thirds_by_year: [2, 1],
};
const model = unlock => buildUnlock(byId('var.unlock'), { unlock });

test('separate investor and team schedules use the same three-year axis and distinct cadences', () => {
  const view = model(split);
  assert.deepEqual(view.rows.map(r => r.color), byId('var.alloc').colors);
  assert.equal(new Set(view.rows.map(r => r.color)).size, 4);
  assert.deepEqual(view.ticks.map(t => t.m), [0, 12, 24, 36]);
  assert.equal(view.rows[0].segs[0].text, 'Unlocked at launch');
  assert.equal(view.rows[1].segs.length, 0);
  assert.match(view.table().rows[1][2], /loans are exempt/);
  for (const [row, cadence] of [[2, 'Monthly'], [3, 'Daily']]) {
    assert.deepEqual(view.rows[row].segs.map(s => [s.a, s.b, s.text]), [[0, 12, 'Locked'], [12, 36, cadence]]);
  }
  assert.match(view.table().rows[2][2], /1\/24/);
  assert.match(view.table().rows[3][2], /two thirds.*one third/);
});

test('unverified terms never acquire a timeline or a dated claim in the table', () => {
  for (const u of [{ rows, status: 'unverified' }, { ...split, status: 'unverified' },
                   { ...split, investor_daily_thirds_by_year: [1, 2] }]) {
    const view = model(u);
    assert.deepEqual(view.ticks, []);
    assert.ok(view.rows.every(r => !r.segs.length));
    assert.ok(view.table().rows.every(r => r[2] === 'Under review'));
  }
});

test('archived combined terms use the original open-ended timeline', () => {
  const view = model({
    rows: [rows[0], { label: 'Ecosystem reserve', pct: .18 }, { label: 'Team and investors', pct: .5 }],
    genesis_unlocked: 1, reserve: 'discretionary', team_lock_months: 12, team_min_years: 3,
  });
  assert.equal(view.ticks.at(-1).m, 48);
  assert.equal(view.rows[2].segs[1].fade, true);
  assert.match(view.rows[2].note, /at least 3 years/);
});

test('the announcement supplies six milestones but a time on only three', async () => {
  const { Card, calcFigures } = await import('../site/js/card.js');
  const dates = {
    initial_cutoff: '2027-01-07T00:00:00Z', final_points: '2027-01-15T00:00:00Z',
    tge: '2027-01-20', late_cutoff: '2027-02-27T00:00:00Z', follow_up: '2027-03-01', burn: '2027-03-04',
  };
  const announcement = { supply: 1e9, genesis_tokens: 320e6, dates };
  const file = { announcement, unlock: split, genesis_share: .32, points: { total: 10517849.88 }, fdv: 894427191 };
  const read = (id, f = file) => Card.prototype.viewOf({ ...byId('var.' + id), fdv: 'median', pts: 'announced' }, f, {}, {});
  assert.deepEqual(read('launch').rows.map(r => r.at), Object.values(dates));
  for (const change of [{ tge: '2027-01-20T00:00:00Z' }, { initial_cutoff: '2027-01-07' },
    { follow_up: '2027-02-30' }, { burn: '2027-01-01' }, { late_cutoff: null }]) {
    assert.equal(read('launch', { ...file, announcement: { ...announcement, dates: { ...dates, ...change } } }), null);
  }
  for (const id of ['t_supply', 't_genesis', 'calc', 'launch']) {
    assert.equal(byId('var.' + id).state, 'before');
    assert.ok(read(id));
    for (const patch of [{ announcement: null }, { unlock: { ...split, status: 'unverified' } },
      { announcement: { ...announcement, genesis_tokens: 310e6 } }]) {
      assert.equal(read(id, { ...file, ...patch }), null);
    }
  }
  const input = { balance: '1,000', slashed: '100' };
  const result = calcFigures(read('calc'), input);
  assert.equal(Math.round(result.tokens), 27382);
  assert.equal(Math.round(result.value), 24491);
  assert.equal(result.pp, calcFigures(read('calc'), { balance: '1,000' }).pp);
  const noPrice = calcFigures(read('calc', { ...file, fdv: null }), input);
  assert.equal(noPrice.tokens, result.tokens);
  assert.equal(noPrice.value, null);
});
