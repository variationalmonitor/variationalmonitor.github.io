import test from 'node:test';
import assert from 'node:assert/strict';
import { readGenesisHolding, readGenesisTrading } from '../site/js/genesis.js';

const history = 'opaque-payout-history-7c2579aa';
const token = { contract: '0x' + 'a'.repeat(40), chain: 'Arbitrum', payout_history: history };
const now = Date.parse('2026-12-06T16:00:00Z');
const cutoff = '2026-12-06T06:00:00Z';
const source = {
  as_of: cutoff,
  token: { address: token.contract, chain: 'arbitrum', payout_history: history },
  trading: { daily: [
    { at: '2026-12-05T06:00:00Z', metric: { traded: 0, eligible: 0 } },
    { at: cutoff, metric: { traded: 0, eligible: 44 } },
  ] },
};

test('Genesis trading requires fresh daily readings tied to the current token and chain', () => {
  assert.deepEqual(readGenesisTrading(source, token, now)?.daily, source.trading.daily);
  const opening = { at: '2026-12-05T09:30:45Z', metric: { traded: 0, eligible: 1 } };
  assert.equal(readGenesisTrading({ ...source, trading: { daily: [opening, source.trading.daily[1]] } }, token, now)?.daily[0].at, opening.at);
  assert.equal(readGenesisTrading({ ...source, trading: { daily: [{ ...opening, metric: { traded: 1, eligible: 1 } }, source.trading.daily[1]] } }, token, now), null);
  assert.equal(readGenesisTrading(source, { ...token, chain: 'ethereum' }, now), null);
  assert.equal(readGenesisTrading(source, { ...token, payout_history: '8' + history.slice(1) }, now), null);
  assert.equal(readGenesisTrading(source, { ...token, payout_history: null }, now), null);
  assert.equal(readGenesisTrading(source, { ...token, contract: '0x' + 'b'.repeat(40) }, now), null);
  assert.equal(readGenesisTrading(source, token, Date.parse(cutoff) + 36 * 3600000)?.stale, true);
  assert.equal(readGenesisTrading(source, token, now)?.stale, false);
  assert.equal(readGenesisTrading(source, token, Date.parse(cutoff) - 1), null);
  assert.equal(readGenesisTrading({ ...source, fixture: true }, token, now), null);
});

test('Genesis trading rejects missing daily cutoffs, false counts and clock inconsistencies', () => {
  const one = source.trading.daily[0];
  const bad = [
    [one, { at: cutoff, metric: { traded: 45, eligible: 44 } }],
    [one, { at: cutoff, metric: { traded: -1, eligible: 44 } }],
    [one, { at: cutoff, metric: { traded: 0.5, eligible: 44 } }],
    [{ ...one, metric: { traded: 0, eligible: 45 } }, source.trading.daily[1]],
    [{ ...one, at: '2026-12-04T06:00:00Z' }, source.trading.daily[1]],
    [one, { ...source.trading.daily[1], at: '2026-12-06T06:30:00Z' }],
    [one],
  ];
  for (const daily of bad) assert.equal(readGenesisTrading({ ...source, trading: { daily } }, token, now), null);
  assert.deepEqual(readGenesisTrading({ ...source, trading: { daily: [one, { at: cutoff, metric: null }] } }, token, now)?.daily.at(-1).metric, null);
});

test('holding uses each wave’s own elapsed observations and amount already distributed', () => {
  const distribution = { distributed_at: '2026-12-01T12:00:00Z' };
  const series = { genesis_hours: [0, 1, 1.375], genesis_held: [4, 3, 4], genesis_released: [4, 6, 8] };
  assert.deepEqual(readGenesisHolding(distribution, series), { hours: [0, 1, 1.375], waves: [
    { id: 'genesis', label: 'Genesis Distribution', values: [1, 0.5, 0.5] },
  ] });
  const waves = [{ index: 0, id: 'first', label: 'First wave', ...distribution },
    { index: 1, id: 'second', label: 'Second wave', distributed_at: '2026-12-01T13:00:00Z' }];
  const separate = { ...series, genesis_hours_1: [0, 0.375], genesis_held_1: [8, 2], genesis_released_1: [8, 8] };
  assert.deepEqual(readGenesisHolding({ ...distribution, waves }, separate), { hours: [0, 0.375, 1, 1.375], waves: [
    { id: 'first', label: 'First wave', values: [1, null, 0.5, 0.5] },
    { id: 'second', label: 'Second wave', values: [1, 0.25, null, null] },
  ] });
  assert.equal(readGenesisHolding(null, series), null);
  assert.equal(readGenesisHolding(distribution, { ...series, genesis_held: [4, 7, 4] }), null);
  assert.equal(readGenesisHolding(distribution, { ...series, genesis_hours: [0, 1, 1] }), null);
});
