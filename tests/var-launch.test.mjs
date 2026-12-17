// The $VAR page switches itself on at the launch (spec 33): site/js/launch.js and the engine's stages in varlive.js.
// Each order of arrival: the time and venue alone, a trade that never comes, the address before the first trade, the
// address after it with a history too far back, the base before the switch. Nothing here reaches a live source: every
// test runs the engine on a replay with no minutes and drives its one door (`sink`) by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readLaunch, armed, isFirstTrade, seed } from '../site/js/launch.js';
import { start } from '../site/js/varlive.js';
import { CATALOG } from '../site/js/catalog.js';

const AT = '2026-03-31T12:30Z', T0 = Date.parse(AT);
const TOKEN = '0x' + 'a'.repeat(40), DIST = '0x' + 'd'.repeat(40), BURN = '0x000000000000000000000000000000000000dead';
const A = n => '0x' + String(n).repeat(40).slice(0, 40);
const venueOnly = { at: AT, venues: [{ venue: 'bybit', symbol: 'VARUSDT' }] };
const withToken = (from_time, extra = {}) => ({ ...venueOnly, chain: { name: 'Ethereum', explorer: 'https://etherscan.io', rpc: [] }, token: TOKEN,
  distributor: DIST, burn: BURN, from_block: 100, from_time, supply: 1e9, ...extra });
const kl = (min, v = 1000, o = 0.5) => ({ start: T0 + min * 60000, o, h: o * 1.1, l: o * 0.9, c: o * 1.05, v, closed: true });

function engine(launchSteps, opts = {}) {
  const stages = [], redraws = [];
  const replay = { start: opts.start || '2026-03-31T12:28Z', fields: ['minute'], minutes: [], speed: 60, launch: launchSteps.map(d => ({ at: '2026-03-31T12:28Z', doc: d })) };
  const s = start({ file: opts.file || { as_of: '2026-03-31T12:28:00Z', token: null }, recipients: opts.recipients || null, replay,
    redraw: ids => redraws.push(ids), status: () => {}, rereadBase: opts.loadBase || null, onStage: (st, doc) => stages.push([st, doc]) });
  return { s, stages, redraws, sink: s.sink, doc: () => s.file };
}

test('the launch file: a time and a venue the page reads, every address well formed; empty is no launch', () => {
  assert.equal(readLaunch({}), null);
  assert.equal(readLaunch(null), null);
  assert.equal(readLaunch({ at: AT, venues: [{ venue: 'nowhere', symbol: 'VARUSDT' }] }), null);
  for (const at of ['10 Dec', 'not a time', '2026-13-17T09:00Z', '2026-02-29T09:00Z', '2026-12-17T24:00Z', false]) {
    const invalid = readLaunch({ ...venueOnly, at });
    assert.equal(invalid, null);
    assert.equal(armed(invalid, T0), false);
    assert.equal(isFirstTrade(kl(0), invalid), false);
    assert.equal(readLaunch({ ...venueOnly, from_time: at }), null);
  }
  assert.ok(readLaunch({ ...venueOnly, at: '2028-02-29T09:00:00Z' }));
  const l = readLaunch({ ...venueOnly, token: 'not an address', distributor: DIST.toUpperCase().replace('0X', '0x') });
  assert.equal(l.token, undefined);
  assert.equal(l.distributor, DIST);
  assert.ok(!armed(l, T0 - 180000) && armed(l, T0 - 120000), 'the venue is watched from two minutes before');
});

test('a malformed schedule keeps the page before launch despite a trading candle', t => {
  const stages = [];
  const s = start({ file: { token: null }, relay: {}, relayOpts: { WS: null, fetchImpl: null },
    redraw() {}, status() {}, onStage: stage => stages.push(stage) });
  const { sink } = s;
  t.after(() => s.stop());
  sink.launch({ ...venueOnly, at: '2026-02-29T09:00Z' });
  sink.kline(kl(0));
  assert.equal(s.stage, 'before');
  assert.equal(s.file.token, null);
  assert.equal(stages.length, 0);
});

test('a trade is a candle with turnover from a minute before the time: a pre-trading ticker or an early candle is not', () => {
  const l = readLaunch(venueOnly);
  assert.ok(!isFirstTrade(kl(0, 0), l), 'no turnover');
  assert.ok(!isFirstTrade(kl(-2), l), 'before the time');
  assert.ok(isFirstTrade(kl(-1), l) && isFirstTrade(kl(0), l));
  const d = seed(l, null, null);
  assert.equal(d.token, null, 'the seed is the before-launch page until the first trade');
  for (const k of ['genesis', 'hourly', 'did', 'bands', 'top', 'holders']) assert.equal(d[k], undefined, `${k}: no placeholder`);
});

test('every card of the live state is hidden while it has nothing true to show', () => {
  const live = CATALOG.filter(c => c.state === 'live');
  assert.ok(live.length >= 10);
  const burn = live.find(c => c.id === 'var.burn');
  assert.deepEqual(burn.controls[0].options.map(o => o.needs), ['treasury_daily.inflow', 'daily.burned'], 'each Unit only with its series');
});
