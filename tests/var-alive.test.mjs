// The $VAR page alive (spec 28): live events change only the figures they carry, added to the file after its as-of.
// No live source is called: a stub file, a recorded message and a small replay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Ledger, VENUES, playMinute } from '../site/js/varlive.js';

const base = () => ({
  as_of: '2026-03-31T12:35:00Z', token: { symbol: 'T', supply: 1000 },
  market: { price: 0.63, launch_price: 0.63, since_launch: 0, change_24h: null, first_trade: '2026-03-31T12:30Z', high: null, low: null },
  candles: {
    m5: { step: 5, ts: ['2026-03-31T12:30Z'], o: [0.6], h: [0.66], l: [0.15], c: [0.63], v: [1000] },
    h1: { step: 60, ts: [], o: [], h: [], l: [], c: [], v: [] },
  },
  genesis: { tokens: 100, claimed: 70, share: 0.7, recipients: 10 },
  hourly: { ts: ['2026-03-31T12:00Z'], claimed_share: [0.7], held_share: [0.65] },
  claims_latest: [{ ts: '2026-03-31T12:34:00Z', tokens: 1, wallet: '0x' + '1'.repeat(40), tx: '0x' + 'a'.repeat(64) }],
  burn: { tokens: 0, usd: 0, share: 0, last_24h: 0, per_hour: 0, per_day: 0, transfers: 0, list: [] },
  daily: { dates: ['2026-03-31'], burned: [0], burned_usd: [0] },
});
const minute = (hh, mm, o, h, l, c, v) => ({ start: Date.parse(`2026-03-31T${hh}:${mm}:00Z`), o, h, l, c, v, closed: true });

test('a minute of trading moves the price and forms the bar it falls in; the file keeps its closed bars', () => {
  const f = base(), L = new Ledger(f);
  assert.deepEqual(L.kline(minute('12', '35', 0.63, 0.65, 0.62, 0.64, 100)), ['var.t_price', 'var.price']);
  assert.equal(f.market.price, 0.64);
  assert.ok(Math.abs(f.market.since_launch - (0.64 / 0.63 - 1)) < 1e-12);
  assert.deepEqual(f.candles.m5.ts, ['2026-03-31T12:30Z', '2026-03-31T12:35Z']);
  L.kline(minute('12', '36', 0.64, 0.70, 0.60, 0.68, 50));
  assert.equal(f.candles.m5.ts.length, 2, 'the same five minutes: the forming bar grows');
  assert.deepEqual([f.candles.m5.o[1], f.candles.m5.h[1], f.candles.m5.l[1], f.candles.m5.c[1], f.candles.m5.v[1]], [0.63, 0.7, 0.6, 0.68, 150]);
  L.kline(minute('12', '36', 0.64, 0.71, 0.60, 0.69, 60));            // the same minute again, as it trades on
  assert.equal(f.candles.m5.v[1], 160);
  L.kline(minute('12', '40', 0.69, 0.69, 0.66, 0.67, 10));
  assert.equal(f.candles.m5.ts.length, 3, 'a new five minutes: a new bar');
  assert.equal(f.candles.m5.c[0], 0.63, 'a closed bar of the file is never rewritten');
  // the hour that began before the file's as-of starts from the file's five-minute bars in it
  assert.equal(f.candles.h1.ts[0], '2026-03-31T12:00Z');
  assert.equal(f.candles.h1.o[0], 0.6);
  assert.equal(f.candles.h1.l[0], 0.15);
  assert.equal(f.candles.h1.v[0], 1000 + 160 + 10);
  assert.equal(f.live_at, '2026-03-31T12:41:00Z');
});

test('a minute the file already holds changes nothing', () => {
  const f = base(), L = new Ledger(f);
  assert.deepEqual(L.kline(minute('12', '30', 0.6, 0.66, 0.15, 0.9, 1)), []);
  assert.equal(f.market.price, 0.63);
});

test('claims add to the tile, the claimed line and Latest claims; burns to the burn card', () => {
  const f = base(), L = new Ledger(f);
  const rows = [{ ts: '2026-03-31T13:02:10Z', tokens: 3, wallet: '0x' + '2'.repeat(40), tx: '0x' + 'b'.repeat(64) },
    { ts: '2026-03-31T13:01:00Z', tokens: 2, wallet: '0x' + '3'.repeat(40), tx: '0x' + 'c'.repeat(64) }];
  assert.deepEqual(L.claims({ tokens: 5, count: 2, rows }), ['var.t_claimed', 'var.claimed']);
  assert.equal(f.genesis.claimed, 75);
  assert.equal(f.genesis.share, 0.75);
  assert.equal(f.genesis.recipients, 12);
  assert.deepEqual(f.hourly.ts, ['2026-03-31T12:00Z', '2026-03-31T13:00Z']);
  assert.deepEqual(f.hourly.claimed_share, [0.7, 0.75]);
  assert.deepEqual(f.hourly.held_share, [0.65, null], 'still held is not live');
  assert.equal(f.claims_latest[0].tokens, 3);
  assert.equal(f.claims_latest.length, 3);
  f.market.price = 2;
  assert.deepEqual(L.burns({ tokens: 10, rows: [{ ts: '2026-04-01T12:00:00Z', tokens: 10, tx: '0x' + 'd'.repeat(64) }] }), ['var.burn', 'var.t_burn24', 'var.price']);
  assert.deepEqual(f.events, [{ ts: '2026-04-01T12:00Z', label: 'First burn', on: 'price' }], 'the first burn is marked as it arrives');
  assert.equal(f.burn.tokens, 10);
  assert.equal(f.burn.usd, 20);
  assert.equal(f.burn.share, 0.01);
  assert.deepEqual(f.daily.dates, ['2026-03-31', '2026-04-01']);
  assert.deepEqual(f.daily.burned, [0, 10]);
  assert.equal(f.burn.last_24h, 10);
  assert.equal(f.burn.list.length, 1);
  assert.deepEqual(L.claims({ tokens: 0, rows: [] }), [], 'nothing arrived: nothing changes');
});

test("Bybit's kline message reads as minutes", () => {
  const msg = { topic: 'kline.1.EDGEUSDT', type: 'snapshot', data: [{ start: 1774960200000, end: 1774960259999, interval: '1', open: '0.15', close: '0.6291',
    high: '0.6666', low: '0.15', volume: '1027932.5', turnover: '613591.7224', confirm: false, timestamp: 1774960230000 }] };
  assert.deepEqual(VENUES.bybit.parse(msg), [{ start: 1774960200000, o: 0.15, h: 0.6666, l: 0.15, c: 0.6291, v: 613591.7224, closed: false }]);
  assert.deepEqual(VENUES.bybit.parse({ op: 'pong' }), []);
  assert.deepEqual(VENUES.bybit.subscribe('VARUSDT'), { op: 'subscribe', args: ['kline.1.VARUSDT'] });
});

test('a replayed minute takes the live sources\' path', () => {
  const doc = { fields: ['minute', 'open', 'high', 'low', 'close', 'volume', 'claimed', 'new_recipients', 'claims', 'burns'], minutes: [
    ['2026-03-31T12:35Z', 0.63, 0.65, 0.62, 0.64, 100, 4, 1, [['2026-03-31T12:35:20Z', 1, '0x' + '4'.repeat(40), '0x' + 'e'.repeat(64)], ['2026-03-31T12:35:50Z', 3, '0x' + '5'.repeat(40), '0x' + 'f'.repeat(64)]], []],
  ] };
  const f = base(), L = new Ledger(f), got = [];
  const sink = { kline: k => got.push(['kline', ...L.kline(k)]), claims: b => got.push(['claims', ...L.claims(b)]), burns: b => got.push(['burns', ...L.burns(b)]) };
  playMinute(doc, doc.minutes[0], sink);
  assert.deepEqual(got.map(g => g[0]), ['kline', 'claims']);
  assert.equal(f.market.price, 0.64);
  assert.equal(f.genesis.claimed, 74);
  assert.equal(f.genesis.recipients, 11, 'the recorded count of new recipients, not the rows shown');
  assert.equal(f.claims_latest[0].ts, '2026-03-31T12:35:50Z', 'newest first');
});
