// The $VAR page switches itself on at the launch (spec 33): site/js/launch.js and the engine's stages in varlive.js.
// Each order of arrival: the time and venue alone, a trade that never comes, the address before the first trade, the
// address after it with a history too far back, the base before the switch. Nothing here reaches a live source: every
// test runs the engine on a replay with no minutes and drives its one door (`sink`) by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readLaunch, armed, isFirstTrade, seed, HISTORY_MS } from '../site/js/launch.js';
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
  assert.equal(readLaunch({ at: '10 Dec', venues: venueOnly.venues }), null);
  const l = readLaunch({ ...venueOnly, token: 'not an address', distributor: DIST.toUpperCase().replace('0X', '0x') });
  assert.equal(l.token, undefined);
  assert.equal(l.distributor, DIST);
  assert.ok(!armed(l, T0 - 180000) && armed(l, T0 - 120000), 'the venue is watched from two minutes before');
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

test('time and venue alone: the page stays before launch until the first trade, then the venue cards from nothing', () => {
  const { s, stages, sink, doc } = engine([venueOnly]);
  sink.ticker({ price: 0.5, turnover: 0, ts: T0 - 30000 });
  sink.kline(kl(0, 0));
  assert.equal(s.stage, 'before', 'a time and no trade: still the before-launch page');
  assert.equal(stages.length, 0);
  sink.kline(kl(0));
  assert.equal(s.stage, 'trading');
  const d = doc();
  assert.equal(d.market.first_trade, AT);
  assert.equal(d.market.launch_price, undefined, 'the launch price is the close of the first five minutes');
  for (let m = 1; m <= 4; m++) sink.kline(kl(m, 1000, 0.5 + m / 100));
  assert.ok(Math.abs(d.market.launch_price - 0.54 * 1.05) < 1e-12, 'the close of 12:34, the end of the first five minutes');
  assert.deepEqual(d.events, [{ ts: AT, label: 'First trade', on: 'price' }]);
  assert.equal(d.candles.m1.ts.length, 5);
  assert.equal(d.token.symbol, 'VAR');
  assert.equal(d.genesis, undefined, 'no token address: the token cards are not drawn');
  sink.ticker({ price: 0.6, turnover: 1234, ts: T0 + 30000 });
  assert.equal(d.market.price, 0.6);
  assert.equal(d.market.volume_24h, 1234);
  s.stop();
});

test('the address before the first trade, its history read whole: the token cards start from zero and fill', () => {
  const from = '2026-03-31T12:29:00Z';
  const { s, stages, sink, doc } = engine([withToken(from)]);
  // the distributor's funding and a claim, both before the first trade: kept, then read once the page switches
  sink.transfer({ ts: '2026-03-31T12:29:10Z', from: A(1), to: DIST, tokens: 1000 });
  sink.transfer({ ts: '2026-03-31T12:29:40Z', from: DIST, to: A(2), tokens: 100, tx: '0x' + 'e'.repeat(64) });
  assert.equal(s.stage, 'before');
  sink.kline(kl(0));
  assert.deepEqual(stages.map(x => x[0]), ['trading', 'token']);
  const d = doc();
  assert.equal(d.token.contract, TOKEN);
  assert.equal(d.genesis.tokens, 1000, 'the distribution is what the distributor received');
  assert.equal(d.genesis.claimed, 100);
  assert.equal(d.genesis.recipients, 1);
  assert.ok(Math.abs(d.genesis.share - 0.1) < 1e-12);
  assert.equal(d.claims_latest[0].wallet, A(2));
  sink.transfer({ ts: '2026-03-31T12:31:00Z', from: DIST, to: A(3), tokens: 50 });
  assert.equal(d.genesis.claimed, 150);
  sink.transfer({ ts: '2026-03-31T12:32:00Z', from: A(2), to: BURN, tokens: 10 });
  assert.equal(d.burn.tokens, 10);
  assert.ok(Math.abs(d.burn.share - 1e-8) < 1e-15);
  s.stop();
});

test('the address after the trade with a history too far back: the token cards wait, the base brings them', async () => {
  const far = new Date(T0 - HISTORY_MS - 3600000).toISOString().slice(0, 19) + 'Z';
  const base = { as_of: '2026-03-31T12:45:00Z', token: { symbol: 'VAR', contract: TOKEN, supply: 1e9 }, market: { price: 0.7 }, candles: {},
    genesis: { tokens: 1000, claimed: 600, share: 0.6, recipients: 9, held: 500, held_share: 0.83 }, burn: { tokens: 0, share: 0, list: [] } };
  const { s, stages, sink, doc } = engine([venueOnly], { loadBase: async () => structuredClone(base) });
  sink.kline(kl(0));
  sink.launch(withToken(far));
  assert.equal(doc().token.contract, TOKEN);
  assert.equal(doc().genesis, undefined, 'eleven hours of claims cannot be read from here: nothing partial is drawn');
  sink.transfer({ ts: '2026-03-31T12:40:00Z', from: DIST, to: A(4), tokens: 5 });
  assert.equal(doc().genesis, undefined);
  await sink.base(null);
  assert.deepEqual(stages.map(x => x[0]), ['trading', 'base']);
  assert.equal(doc().genesis.share, 0.6);
  assert.equal(s.stage, 'base');
  s.stop();
});

test('the base before the switch: the page goes straight to it', async () => {
  const base = { as_of: '2026-03-31T12:31:00Z', token: { symbol: 'VAR', contract: TOKEN }, market: { price: 0.5 }, candles: {}, burn: { tokens: 0, share: 0, list: [] } };
  const { s, stages, sink } = engine([venueOnly]);
  await sink.base(structuredClone(base));
  assert.deepEqual(stages.map(x => x[0]), ['base']);
  assert.equal(s.stage, 'base');
  s.stop();
});

test('every card of the live state is hidden while it has nothing true to show', () => {
  const live = CATALOG.filter(c => c.state === 'live');
  assert.ok(live.length >= 10);
  const burn = live.find(c => c.id === 'var.burn');
  assert.deepEqual(burn.controls[0].options.map(o => o.needs), ['treasury_daily.inflow', 'daily.burned'], 'each Unit only with its series');
});
