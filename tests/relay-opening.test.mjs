// Opening facts through Relay's normal source/facts/restore paths. No fetch, sockets, RPC, credentials or live data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Relay, factsOf } from '../relay/worker.js';
import { Hub } from '../relay/hub.js';
import { Opening } from '../relay/opening.js';
import { ADAPTERS, VenueState } from '../relay/venues.js';
const MIN = 60000, T = s => Date.parse(`2026-12-05T${s}:00Z`);
const iso = n => new Date(n).toISOString().replace('.000Z', 'Z');
const venue = { venue: 'bybit', symbol: 'VARUSDT' };
const bar = (t, c = 1, v = 100) => ({ start: t, o: c, h: c, l: c, c, v, closed: true, ref: 'bybit', close_kind: 'exchange', source_ts: t + MIN, volume_evidence: v > 0 ? 'positive' : v === 0 ? 'zero' : 'unknown' });
const first = (t, price = null) => ({ trade: t, bucket: Math.floor(t / 300000) * 300000, close: price ?? 1,
  price, price_at: price === null ? null : Math.floor(t / 300000) * 300000 + 300000 });
function fixture(launch = {}, store = new Map()) {
  let clock = T('12:00');
  const kv = { launch: JSON.stringify({ venues: [venue], ...launch }) }, writes = [];
  const storage = { get: async k => structuredClone(store.get(k)), put: async (k, v) => { const c = structuredClone(v); store.set(k, c); writes.push([k, JSON.stringify(c).length]); },
    delete: async k => store.delete(k), getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {} };
  const ctx = { storage, blockConcurrencyWhile: f => f(), getWebSockets: () => [] };
  const r = new Relay(ctx, { TREASURY: 'off', OPS: { get: async k => kv[k] ?? null } });
  return { r, store, writes, kv,
    async facts(more, now = T('12:10')) { kv.launch = JSON.stringify({ ...JSON.parse(kv.launch), ...more }); await r.readOperator(now); await r.arrange(factsOf(r.operator, r.found), now); clock = now; for (const link of r.links.values()) { link.clock = () => clock; link.open = async () => ({ send() {}, close() {}, addEventListener() {} }); link.fetchImpl = async () => ({ json: async () => ({ data: { token: 'local-public-fixture', instanceServers: [{ endpoint: 'wss://local.fixture', pingInterval: 18000 }] } }) }); await link.ensure(now); } },
    async start(now = T('12:00')) { await r.ready; await this.facts({}, now); },
    async bars(rows, now = Math.max(...rows.map(x => x.start)) + 65000) {
      clock = now; const link = r.links.get('bybit');
      link.message(link.legs[0], JSON.stringify({ topic: 'kline.1.VARUSDT', ts: now, data: rows.map(b => ({ start: b.start, open: b.o, high: b.h, low: b.l, close: b.c, turnover: b.v, confirm: b.closed, timestamp: b.start + 65000 })) }));
      clearTimeout(r.timer); r.timer = 0; r.toHub(now); await r.firstSaved;
    },
    async state() { const res = await r.fetch(new Request('https://local.test/state')); return res.json(); },
    async restart() { await r.firstSaved; const n = fixture(JSON.parse(kv.launch), store); await n.r.ready; return n; },
    stop() { clearTimeout(r.timer); for (const l of r.links.values()) l.stop(); },
  };
}
function persisted(launch, f, bars = []) {
  const h = new Hub(); h.set('launch', launch); bars.forEach(b => h.event('bar', b));
  return new Map([['first', f], ['state', { clean: true, hub: h.save(), facts: { operator: launch }, market: [] }]]);
}

test('no at: archived minutes before durable feed activation cannot become the opening, including after eviction', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture(); t.after(() => o.stop()); await o.start(T('12:05') + 20000);
  await o.bars([bar(T('12:03'), .3), bar(T('12:05'), .5)], T('12:06') + 5000);
  assert.equal(o.r.hub.first, null);
  assert.equal(o.r.hub.bars.length, 2, 'historical bars remain useful without defining the opening');
  assert.equal(o.store.get('opening').activated_at, T('12:05') + 20000);
  const n = await o.restart(); t.after(() => n.stop()); await n.facts({}, T('12:08'));
  await n.bars([bar(T('12:03'), .3), bar(T('12:06'), .6)]);
  assert.equal(n.r.hub.first.trade, iso(T('12:06')));
  assert.equal(n.store.get('opening').activated_at, T('12:05') + 20000, 'a restart does not move activation');
});

test('known at admits exactly T minus one minute, not an earlier archived minute', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture({ at: iso(T('12:05')) }); t.after(() => o.stop()); await o.start(T('12:00'));
  await o.bars([bar(T('12:03'), .3), bar(T('12:04'), .4)]);
  assert.deepEqual(o.r.hub.first, { trade: iso(T('12:04')), launch_price: .4, launch_price_at: iso(T('12:05')) });
  assert.deepEqual(o.r.hub.bars.map(b => b.start), [T('12:04')]);
});

test('late at and a second corrected at recompute the existing opening from saved eligible source bars', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture(); t.after(() => o.stop()); await o.start(T('12:00'));
  await o.bars(Array.from({ length: 10 }, (_, i) => bar(T('12:00') + i * MIN, i + 1)));
  assert.equal(o.r.hub.first.trade, iso(T('12:00')));
  assert.equal(o.r.hub.first.launch_price, 5);
  await o.facts({ at: iso(T('12:06')) });
  assert.deepEqual(o.r.hub.first, { trade: iso(T('12:05')), launch_price: 10, launch_price_at: iso(T('12:10')) });
  await o.facts({ at: iso(T('12:09')) });
  assert.equal(o.r.hub.first.trade, iso(T('12:08')));
  assert.equal(o.r.hub.first.launch_price, 10);
  assert.deepEqual((await o.state()).first, o.r.hub.first, 'HTTP/hourly consumers see the corrected facts');
  const n = await o.restart(); t.after(() => n.stop());
  assert.deepEqual(n.r.hub.first, o.r.hub.first, 'facts were saved before any new tick');
});

test('an invalid old persisted record is corrected at load before serving any reader', async t => {
  t.mock.method(console, 'log', () => {});
  const launch = { venues: [venue], at: iso(T('12:05')) };
  const o = fixture(launch, persisted(launch, first(T('12:00'), .3), [bar(T('12:00'), .3), bar(T('12:04'), .8)]));
  t.after(() => o.stop()); await o.r.ready;
  assert.deepEqual((await o.state()).first, { trade: iso(T('12:04')), launch_price: .8, launch_price_at: iso(T('12:05')) });
});

test('an invalid persisted origin with no eligible historical window stays unknown, not the next live candle', async t => {
  t.mock.method(console, 'log', () => {});
  const launch = { venues: [venue], at: iso(T('12:05')) };
  const o = fixture(launch, persisted(launch, first(T('12:00'), .3)));
  t.after(() => o.stop()); await o.r.ready; await o.facts({}, T('13:00'));
  assert.equal(o.r.hub.first, null);
  await o.bars([bar(T('13:00'), 9), bar(T('13:04'), 10)]);
  assert.equal(o.r.hub.first, null, 'a later price is not missing launch history');
  const n = await o.restart(); t.after(() => n.stop());
  assert.equal(n.r.hub.first, null);
});

test('a valid legacy opening and its price survive upgrade with no opening bars left', async t => {
  t.mock.method(console, 'log', () => {});
  const launch = { venues: [venue], at: iso(T('12:00')) };
  const o = fixture(launch, persisted(launch, first(T('12:02'), .42), [bar(T('15:00'), 9)]));
  t.after(() => o.stop()); await o.r.ready;
  assert.deepEqual(o.r.hub.first, { trade: iso(T('12:02')), launch_price: .42, launch_price_at: iso(T('12:05')) });
  const n = await o.restart(); t.after(() => n.stop()); await n.facts({}, T('16:00'));
  await n.bars([bar(T('16:00'), 10)]);
  assert.equal(n.r.hub.first.launch_price, .42);
  assert.equal(n.r.hub.first.trade, iso(T('12:02')));
});

test('a partial opening bucket has no guessed close; a late final candle fills it without rewinding the ticker', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture({ at: iso(T('12:00')) }); t.after(() => o.stop()); await o.start(T('11:59'));
  await o.bars([bar(T('12:02'), .2), bar(T('12:05'), .8)]);
  assert.equal(o.r.hub.first.launch_price, null, 'a later bucket cannot prove the missing close');
  await o.bars([bar(T('12:04'), .4)], T('12:07'));
  assert.equal(o.r.hub.first.launch_price, .4);
  assert.equal(o.r.hub.first.launch_price_at, iso(T('12:05')));
  assert.equal(o.r.market.venues.get('bybit').price, .8);
  await o.bars([bar(T('12:03'), .3)], T('12:08'));
  assert.equal(o.r.hub.first.launch_price, .4, 'an out-of-order earlier close does not replace the final one');
});

test('a late native confirmation with a fast clock cannot pin the opening against a newer correction', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture({ at: iso(T('12:00')) }); t.after(() => o.stop());
  await o.start(T('11:59'));
  await o.bars([bar(T('12:00'), 10), bar(T('12:04'), 10)], T('12:05') + 6000);
  assert.equal(o.r.hub.first.launch_price, 10);
  const correct = async (price, nativeTime, receiptTime) => {
    const u = { k: 'kline', start: T('12:04'), ts: nativeTime, o: price, h: price, l: price, c: price, vq: 100, closed: true };
    o.r.onVenue('bybit', [u], receiptTime);
    await o.r.firstSaved;
  };
  await correct(99, T('12:09'), T('12:05') + 7000);
  assert.equal(o.r.hub.first.launch_price, 99);
  await correct(11, T('12:06'), T('12:06') + 1000);
  assert.equal(o.r.hub.first.launch_price, 11);
  const restored = await o.restart(); t.after(() => restored.stop());
  assert.equal(restored.r.hub.first.launch_price, 11);
});

test('an earlier eligible closed execution arriving out of order corrects the origin and its bucket', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture({ at: iso(T('12:00')) }); t.after(() => o.stop()); await o.start(T('11:55'));
  await o.bars([bar(T('12:02'), 1), bar(T('12:04'), 2)]);
  await o.bars([bar(T('11:58'), .1), bar(T('11:59'), .9)], T('12:06'));
  assert.deepEqual(o.r.hub.first, { trade: iso(T('11:59')), launch_price: .9, launch_price_at: iso(T('12:00')) });
});

test('an earlier corrected schedule does not manufacture previously excluded history', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture({ at: iso(T('12:05')) }); t.after(() => o.stop()); await o.start(T('12:00'));
  await o.bars([bar(T('12:00'), .1), bar(T('12:04'), .4)]);
  await o.facts({ at: iso(T('12:01')) });
  assert.equal(o.r.hub.first, null, 'the excluded traded minute is not still available');
  await o.bars([bar(T('12:10'), 9)]);
  assert.equal(o.r.hub.first, null);
  await o.bars([bar(T('12:00'), .1)], T('12:11'));
  assert.equal(o.r.hub.first.trade, iso(T('12:00')), 'an actual source candle at the eligible boundary repairs it');
  assert.equal(o.r.hub.first.launch_price, .4);
});

test('opening persistence is bounded to five minutes, unchanged ticks write none, and reset clears it', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture({ at: iso(T('12:00')) }); t.after(() => o.stop()); await o.start(T('11:59'));
  await o.bars(Array.from({ length: 60 }, (_, i) => bar(T('12:00') + i * MIN, i + 1)));
  const n = o.writes.filter(([k]) => k === 'opening').length;
  for (let i = 0; i < 100; i++) o.r.toHub(T('13:01'));
  assert.equal(o.writes.filter(([k]) => k === 'opening').length, n);
  assert.equal(o.store.get('opening').minutes.length, 5);
  const maxBytes = Math.max(...o.writes.filter(([k]) => k === 'opening').map(([, bytes]) => bytes));
  assert.ok(maxBytes < 1500);
  t.diagnostic(`opening evidence: ${maxBytes} bytes maximum; ${n} writes for activation/facts plus 60 closed minutes in one batch; 0 for 100 unchanged ticks`);
  o.r.hub.bars = []; await o.r.save(T('14:00'));
  const again = await o.restart(); t.after(() => again.stop());
  assert.equal(again.r.hub.first.launch_price, 5, 'pinned source survives rolling history eviction');
  await again.r.reset('fixture', T('14:01'));
  assert.equal(again.r.hub.first, null);
  assert.equal(again.store.has('opening'), false);
});

test('mid-minute activation needs an executed post-activation fill, not a ticker, zero size or earlier trade', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture(); t.after(() => o.stop()); await o.start(T('12:04') + 20000);
  await o.bars([bar(T('12:04'), .7)], T('12:05') + 5000);
  assert.equal(o.r.hub.first, null);
  for (const u of [{ k: 'tick', ts: T('12:04') + 30000, price: .7 },
    { k: 'trade', ts: T('12:04') + 10000, px: .7, sz: 1 },
    { k: 'trade', ts: T('12:04') + 30000, px: .7, sz: 0 }]) {
    o.r.onVenue('bybit', [u], T('12:05') + 10000); clearTimeout(o.r.timer); o.r.timer = 0;
    assert.equal(o.r.hub.first, null);
  }
  o.r.onVenue('bybit', [{ k: 'trade', id: 'executed', ts: T('12:04') + 30000, px: .7, sz: 2 }], T('12:05') + 10000);
  clearTimeout(o.r.timer); o.r.timer = 0; await o.r.firstSaved;
  assert.deepEqual(o.r.hub.first, { trade: iso(T('12:04')), launch_price: .7, launch_price_at: iso(T('12:05')) });
  const n = await o.restart(); t.after(() => n.stop());
  assert.deepEqual(n.r.hub.first, o.r.hub.first);
  await n.facts({ at: iso(T('12:06')) }, T('12:07'));
  assert.equal(n.r.hub.first, null, 'the official T-minus-one rule overrides the activation-minute proof');
});

test('clock-closed provisional .50 cannot establish the launch price; confirmed .70 survives ticks and eviction', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture({ at: iso(T('12:00')) }); t.after(() => o.stop()); await o.start(T('11:59'));
  await o.bars([bar(T('12:00'), .2), { ...bar(T('12:04'), .5), closed: false }], T('12:05') + 5000);
  assert.equal(o.r.hub.bars.at(-1).close_kind, 'clock');
  assert.equal(o.r.hub.first.launch_price, null);
  await o.bars([bar(T('12:04'), .7)], T('12:06'));
  assert.equal(o.r.hub.first.launch_price, .7);
  assert.equal(o.r.hub.bars.at(-1).c, .5, 'ordinary rolling bar remains the original aggregate');
  for (let i = 0; i < 20; i++) o.r.toHub(T('12:07'));
  await o.r.save(T('12:07'));
  const n = await o.restart(); t.after(() => n.stop());
  assert.equal(n.r.hub.first.launch_price, .7, 'confirmed pinned evidence beats provisional saved Hub history');
  await n.facts({}, T('12:08')); n.r.toHub(T('12:08'));
  assert.equal(n.r.hub.first.launch_price, .7);
});

test('a corrected boundary cannot cross an unobserved hour, even with a bar before the gap and a stale compatibility key', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture(); t.after(() => o.stop()); await o.start(T('12:00'));
  await o.bars([bar(T('12:00')), bar(T('13:00'), 9), bar(T('13:04'), 10)]);
  await o.facts({ at: iso(T('12:05')) }, T('13:05'));
  assert.equal(o.r.hub.first, null);
  o.store.set('first', first(T('13:00'), 10));
  const n = await o.restart(); t.after(() => n.stop());
  assert.equal(n.r.hub.first, null, 'versioned unknown outranks the old compatibility record');
  await n.facts({}, T('13:06')); await n.bars([bar(T('13:06'), 20)]);
  assert.equal(n.r.hub.first, null);
});

test('complete confirmed zero-volume minutes bridge a corrected boundary to a later positive minute', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture(); t.after(() => o.stop()); await o.start(T('12:00'));
  await o.bars([bar(T('12:00')), bar(T('12:04'), .5, 0), bar(T('12:05'), .6, 0), bar(T('12:06'), .7)]);
  await o.facts({ at: iso(T('12:05')) });
  assert.equal(o.r.hub.first.trade, iso(T('12:06')));
  assert.equal(o.r.hub.first.launch_price, null);
});

test('actual adapter failure then success activates only the successful data session, not constructing the link', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture(); t.after(() => o.stop()); await o.r.ready;
  await o.r.readOperator(T('12:00')); await o.r.arrange(factsOf(o.r.operator, null), T('12:00'));
  const link = o.r.links.get('bybit'); let now = T('12:00'); link.clock = () => now;
  link.open = async () => { throw new Error('fixture handshake failed'); }; await link.ensure(now);
  assert.equal(o.r.opening.s.activated_at, null);
  now = T('12:10'); link.open = async () => ({ send() {}, close() {}, addEventListener() {} }); await link.ensure(now);
  now = T('12:11');
  link.message(link.legs[0], JSON.stringify({ topic: 'kline.1.VARUSDT', data: [{ start: T('12:04'), open: '.5', high: '.5', low: '.5', close: '.5', turnover: '100', confirm: true, timestamp: T('12:05') }] }));
  clearTimeout(o.r.timer); o.r.timer = 0; o.r.toHub(now); await o.r.firstSaved;
  assert.equal(o.r.opening.s.activated_at, T('12:10'));
  assert.equal(o.r.hub.first, null);
});

test('OKX ticker leg cannot activate a failed candle leg; its later archive remains ineligible', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture({ venues: [{ venue: 'okx', symbol: 'VAR-USDT' }] }); t.after(() => o.stop()); await o.r.ready;
  await o.r.readOperator(T('12:00')); await o.r.arrange(factsOf(o.r.operator, null), T('12:00'));
  const link = o.r.links.get('okx'); let now = T('12:00'); link.clock = () => now;
  link.open = async url => { if (url.endsWith('business')) throw new Error('fixture candle leg failed'); return { send() {}, close() {}, addEventListener() {} }; };
  await link.ensure(now);
  link.message(link.legs[0], JSON.stringify({ arg: { channel: 'tickers' }, data: [{ last: '1', volCcy24h: '1000', ts: now }] }));
  assert.equal(o.r.opening.s.activated_at, null);
  now = T('12:10'); link.open = async () => ({ send() {}, close() {}, addEventListener() {} }); await link.ensure(now);
  link.message(link.legs[1], JSON.stringify({ arg: { channel: 'candle1m' }, data: [[T('12:04'), '.5', '.5', '.5', '.5', '10', '100', '100', '1']] }));
  clearTimeout(o.r.timer); o.r.timer = 0; o.r.toHub(now); await o.r.firstSaved;
  assert.equal(o.r.opening.s.feeds['okx:1'], T('12:10'));
  assert.equal(o.r.hub.first, null);
});

test('trade-derived final minute closes only after grace and keeps the last execution by source time', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture({ at: iso(T('12:00')) }); t.after(() => o.stop()); await o.start(T('11:59'));
  const input = u => { o.r.onVenue('bybit', [u], T('12:05') + 5000, { session_at: T('11:59'), feed: 0 }); clearTimeout(o.r.timer); o.r.timer = 0; };
  input({ k: 'trade', id: 'later', ts: T('12:04') + 30000, px: .7, sz: 1 });
  input({ k: 'trade', id: 'earlier', ts: T('12:04') + 10000, px: .5, sz: 1 });
  o.r.toHub(T('12:04') + 40000);
  assert.equal(o.r.hub.first, null);
  input({ k: 'tick', ts: T('12:05') + 5000, price: .8, vq: 100 });
  o.r.toHub(T('12:05') + 5000);
  assert.equal(o.r.hub.first.launch_price, .7);
  assert.equal(o.r.first.price_kind, 'trades');
});

test('native Bybit missing, zero and tiny positive turnover remain distinct after display rounding and restore', async t => {
  t.mock.method(console, 'log', () => {});
  for (const quantity of [undefined, null, '', '0', '0.004']) {
    const o = fixture(); t.after(() => o.stop()); await o.start(T('12:00'));
    await o.bars([bar(T('12:00')), { ...bar(T('12:04')), v: quantity }, bar(T('12:05')), bar(T('12:09'))]);
    await o.facts({ at: iso(T('12:05')) });
    assert.equal(o.r.hub.bars.find(b => b.start === T('12:04')).v, 0, 'chart rounding remains unchanged');
    const expected = quantity === '0.004' ? iso(T('12:04')) : quantity === '0' ? iso(T('12:05')) : null;
    assert.equal(o.r.hub.first?.trade ?? null, expected, String(quantity));
    const n = await o.restart(); t.after(() => n.stop());
    assert.equal(n.r.hub.first?.trade ?? null, expected, 'restore retains execution evidence');
  }
});

// Native public message shapes; protobuf fields are encoded locally, never fetched.
function vint(n) { const out = []; do { const b = n % 128; n = Math.floor(n / 128); out.push(b + (n ? 128 : 0)); } while (n); return out; }
function pb(fields) { return Uint8Array.from(fields.flatMap(([k, v]) => { const b = v instanceof Uint8Array ? [...v] : [...new TextEncoder().encode(String(v))]; return [...vint(k * 8 + 2), ...vint(b.length), ...b]; })); }
const symbols = { bybit: 'VARUSDT', binance: 'VARUSDT', okx: 'VAR-USDT', gate: 'VAR_USDT', upbit: 'USDT-VAR', kucoin: 'VAR-USDT', bitget: 'VARUSDT', mexc: 'VARUSDT' };
function frame(venue, start, price, volume, now = start + 58000) {
  if (venue === 'mexc') return pb([[3, symbols[venue]], [6, now], [308, pb([[1, 'Min1'], [2, start / 1000], [3, price], [4, price], [5, price], [6, price], ...(volume === undefined ? [] : [[8, volume]])])]]);
  return JSON.stringify({
    bybit: { topic: 'kline.1.VARUSDT', ts: now, data: [{ start, open: price, high: price, low: price, close: price, turnover: volume, confirm: true, timestamp: now }] },
    binance: { stream: 'varusdt@kline_1m', data: { E: now, k: { t: start, o: price, h: price, l: price, c: price, q: volume, x: true } } },
    okx: { arg: { channel: 'candle1m' }, data: [[start, price, price, price, price, 1, 1, volume, '1']] },
    gate: { channel: 'spot.candlesticks', event: 'update', time_ms: now, result: { n: '1m_VAR_USDT', t: start / 1000, o: price, h: price, l: price, c: price, v: volume, w: true } },
    upbit: { type: 'candle.1m', code: symbols[venue], candle_date_time_utc: iso(start).slice(0, -1), opening_price: price, high_price: price, low_price: price, trade_price: price, candle_acc_trade_price: volume, timestamp: now },
    kucoin: { subject: 'trade.candles.update', data: { time: now * 1e6, candles: [start / 1000, price, price, price, price, 1, volume] } },
    bitget: { arg: { channel: 'candle1m', instId: symbols[venue] }, action: 'update', ts: now, data: [[start, price, price, price, price, 1, volume]] },
  }[venue]);
}

test('all eight candle adapters preserve absent, empty, zero and tiny-positive native amount evidence', () => {
  for (const venue of Object.keys(symbols)) for (const q of [undefined, '', '0', '0.004']) {
    const u = ADAPTERS[venue].parse(frame(venue, T('12:04'), 1, q), symbols[venue])[0];
    assert.equal(u.vq, q === undefined || q === '' ? undefined : Number(q), `${venue}: ${String(q)}`);
    const v = new VenueState(venue, symbols[venue], 'USDT'); v.apply(u, T('12:05'));
    assert.equal(v.barUsd().volume_evidence, q === '0.004' ? 'positive' : q === '0' ? 'zero' : 'unknown', venue);
  }
});

for (const venue of ['upbit', 'kucoin', 'bitget', 'mexc']) test(`${venue}: actual contiguous native successor closes its prior minute, but a gap or reconnect cannot`, async t => {
  t.mock.method(console, 'log', () => {});
  for (const mode of ['continuous', 'gap', 'reconnect']) {
    const o = fixture({ at: iso(T('12:00')), venues: [{ venue, symbol: symbols[venue] }] }); t.after(() => o.stop()); await o.start(T('11:59'));
    const link = o.r.links.get(venue); let now = T('12:00'); link.clock = () => now;
    const send = async i => {
      const start = T('12:00') + i * MIN; now = start + 58000;
      link.message(link.legs[0], frame(venue, start, i + 1, 100, now));
      clearTimeout(o.r.timer); o.r.timer = 0; o.r.toHub(now); await o.r.firstSaved;
    };
    for (let i = 0; i <= 4; i++) await send(i);
    assert.equal(o.r.hub.first.launch_price, null, 'elapsed clock alone cannot finalize the last bucket minute');
    if (mode === 'reconnect') { now = T('12:05'); link.drop(link.legs[0], now); now += 5000; await link.ensure(now); }
    for (let i = mode === 'gap' ? 6 : 5; i <= 10; i++) await send(i);
    assert.equal(o.r.hub.first.launch_price, mode === 'continuous' ? 5 : null, mode);
    if (mode === 'continuous') {
      assert.equal(o.r.first.price_kind, 'rollover');
      const n = await o.restart(); t.after(() => n.stop());
      assert.equal(n.r.hub.first.launch_price, 5, 'confirmed close survives restore');
    }
  }
});

test('legacy rounded bars do not become positive/zero evidence and unchanged reconciliation skips historical work', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture(); t.after(() => o.stop()); await o.start(T('12:00'));
  await o.bars([bar(T('12:00')), bar(T('12:04'), 1, 0), bar(T('12:05'))]);
  for (const b of o.r.hub.bars) { delete b.volume_evidence; delete b.close_kind; }
  o.r.opening.s.minutes = [];
  await o.facts({ at: iso(T('12:05')) });
  assert.equal(o.r.hub.first, null);
  o.r.hub.bars = Array.from({ length: 1500 }, (_, i) => bar(T('12:00') + i * MIN));
  const update = t.mock.method(o.r.opening, 'update');
  for (let i = 0; i < 1000; i++) o.r.reconcileFirst([], T('13:00'));
  assert.equal(update.mock.callCount(), 0, 'no scan, sort, or opening storage write on unchanged ticks');
});

test('Upbit native rollover before its FX reference stays absent while the USD venue publishes; late FX recovers supported bars', async t => {
  t.mock.method(console, 'log', () => {});
  const o = fixture({ at: iso(T('12:00')), venues: [{ venue: 'upbit', symbol: 'KRW-VAR' }, venue] });
  t.after(() => o.stop()); await o.start(T('11:59'));
  const up = o.r.links.get('upbit'); let now = T('12:00') + 58000; up.clock = () => now;
  const emit = (minute, price) => {
    now = T(minute) + 58000;
    up.message(up.legs[0], JSON.stringify({ type: 'candle.1m', code: 'KRW-VAR', candle_date_time_utc: iso(T(minute)).slice(0, -1),
      opening_price: price, high_price: price, low_price: price, trade_price: price, candle_acc_trade_price: 200000, timestamp: now }));
    clearTimeout(o.r.timer); o.r.timer = 0;
  };
  emit('12:00', 1000); assert.doesNotThrow(() => o.r.toHub(now));
  emit('12:01', 1100);
  assert.equal(o.r.market.venues.get('upbit').usd(), undefined);
  assert.equal(o.r.market.minutes.size, 0, 'unsupported rollover creates no empty minute or null entry');
  assert.doesNotThrow(() => o.r.toHub(now));
  assert.equal(o.r.hub.first, null);
  await o.bars([bar(T('12:00'), 2), bar(T('12:04'), 3)], T('12:05') + 5000);
  assert.deepEqual(o.r.hub.first, { trade: iso(T('12:00')), launch_price: 3, launch_price_at: iso(T('12:05')) });
  assert.deepEqual(o.r.hub.bars.map(b => [b.ref, b.c, b.v]), [['bybit', 2, 100], ['bybit', 3, 100]], 'unconverted KRW contributes no false USD amount');
  now = T('12:05') + 10000;
  up.message(up.legs[0], JSON.stringify({ type: 'ticker', code: 'KRW-USDT', trade_price: 1000, timestamp: now }));
  clearTimeout(o.r.timer); o.r.timer = 0;
  emit('12:05', 3000); emit('12:06', 4000);
  assert.doesNotThrow(() => o.r.toHub(now)); await o.r.firstSaved;
  const converted = o.r.hub.bars.find(b => b.start === T('12:05'));
  assert.equal(converted.ref, 'upbit'); assert.equal(converted.c, 3); assert.equal(converted.v, 200);
  assert.equal(converted.close_kind, 'rollover');
  assert.equal(o.r.hub.first.launch_price, 3, 'independent established opening stays intact');
});

test('opening close uses the grouped market reference in both native arrival orders, then accepts only that source correction', async t => {
  t.mock.method(console, 'log', () => {});
  for (const order of ['rollover-first', 'confirmed-first']) {
    const o = fixture({ at: iso(T('12:00')), venues: [venue, { venue: 'bitget', symbol: 'VARUSDT' }] });
    t.after(() => o.stop()); await o.start(T('11:57'));
    const by = o.r.links.get('bybit'), bit = o.r.links.get('bitget'); let now = T('12:00') + 5000;
    for (const l of [by, bit]) l.clock = () => now;
    const emit = (l, value) => { l.message(l.legs[0], JSON.stringify(value)); clearTimeout(o.r.timer); o.r.timer = 0; };
    const byBar = (start, price, confirmed) => emit(by, { topic: 'kline.1.VARUSDT', ts: now,
      data: [{ start, turnover: '90', timestamp: now, open: price, high: price, low: price, close: price, confirm: confirmed }] });
    const bitBar = (start, price) => emit(bit, { arg: { channel: 'candle1m', instId: 'VARUSDT' }, action: 'update', ts: now,
      data: [[start, price, price, price, price, 10, 10 * price]] });
    emit(by, { topic: 'tickers.VARUSDT', ts: now, data: { lastPrice: '10', turnover24h: '100000' } });
    emit(bit, { arg: { channel: 'ticker' }, data: [{ lastPr: '1', quoteVolume: '1000', ts: now }] });
    now = T('12:01') + 1000; byBar(T('12:00'), 10, true); o.r.toHub(now);
    now = T('12:04') + 50000; byBar(T('12:04'), 10, false); bitBar(T('12:04'), 1); o.r.toHub(now);
    now = T('12:05') + 1000;
    if (order === 'rollover-first') bitBar(T('12:05'), 2); else byBar(T('12:04'), 10, true);
    o.r.toHub(now);
    assert.notEqual(o.r.hub.first.launch_price, 1, 'unselected rollover never becomes the opening close');
    now = T('12:05') + 3000;
    if (order === 'rollover-first') byBar(T('12:04'), 10, true); else bitBar(T('12:05'), 2);
    o.r.toHub(now); await o.r.firstSaved;
    assert.equal(o.r.hub.bars.find(b => b.start === T('12:04')).ref, 'bybit');
    assert.equal(o.r.hub.first.launch_price, 10, order);
    now = T('12:05') + 5000; byBar(T('12:04'), 11, true); o.r.toHub(now); await o.r.firstSaved;
    assert.equal(o.r.hub.first.launch_price, 11, 'genuine later same-reference confirmation upgrades the proof');
    now = T('12:06'); emit(bit, { arg: { channel: 'ticker' }, data: [{ lastPr: '20', quoteVolume: '10000000', ts: now }] });
    bitBar(T('12:06'), 20); o.r.toHub(now);
    assert.equal(o.r.hub.first.launch_price, 11, 'later venue ranking does not change an already selected historical source');
    await o.r.save(now); const n = await o.restart(); t.after(() => n.stop());
    assert.equal(n.r.hub.first.launch_price, 11, 'stronger same-source price survives ordinary stored $10 candle');
    // Upgrade a previously persisted faulty candidate without rewriting the actual grouped historical bar.
    const saved = o.store.get('opening'); saved.minutes.find(r => r[0] === T('12:04'))[3] = 'bitget';
    saved.minutes.find(r => r[0] === T('12:04'))[1] = 1; saved.first.price = 1;
    const repaired = await o.restart(); t.after(() => repaired.stop());
    assert.equal(repaired.r.hub.first.launch_price, 10, 'recorded market reference outranks an unselected old pin');
  }
});

test('no-at Binance/Bybit/Hyperliquid activation ordering admits global execution but prices from the selected USD close', async t => {
  t.mock.method(console, 'log', () => {});
  for (const order of ['fill-before-candle', 'candle-before-fill', 'no-bybit-fill']) {
    const a = T('16:18') + 53826, hlAt = T('16:19') + 13234;
    const o = fixture({ venues: [{ venue: 'binance', symbol: 'VARUSDT' }, venue, { venue: 'hyperliquid', symbol: '@142' }] });
    t.after(() => o.stop()); await o.start(a);
    const bin = o.r.links.get('binance'), by = o.r.links.get('bybit'), hl = o.r.links.get('hyperliquid'); let now = a;
    for (const l of [bin, by, hl]) l.clock = () => now;
    const emit = (l, value) => { l.message(l.legs[0], JSON.stringify(value)); clearTimeout(o.r.timer); o.r.timer = 0; };
    const fill = () => emit(by, { topic: 'publicTrade.VARUSDT', data: [{ i: 'eligible-fill', T: a + 1000, p: '56.4', v: '1', S: 'Buy' }] });
    const candle = () => emit(bin, { stream: 'varusdt@kline_1m', data: { E: T('16:19') + 53,
      k: { t: T('16:18'), o: '56.43', h: '56.43', l: '56.43', c: '56.43', q: '100', x: true } } });
    now = T('16:19') + 100;
    if (order === 'fill-before-candle') fill();
    candle(); o.r.toHub(now);
    if (order === 'candle-before-fill') { fill(); o.r.toHub(now); }
    if (order === 'no-bybit-fill') assert.equal(o.r.hub.first, null, 'the partial Binance archive alone is insufficient');
    else assert.equal(o.r.hub.first.trade, iso(T('16:18')), 'Bybit execution proves activity regardless of Binance reference');
    hl.drop(hl.legs[0], now); now = hlAt; await hl.ensure(now);
    emit(hl, { channel: 'activeAssetCtx', data: { coin: '@142', ctx: { dayNtlVlm: '200000' } } });
    now = T('16:19') + 59224;
    emit(hl, { channel: 'trades', data: [{ coin: '@142', tid: 1, time: now, px: '56.418', sz: '1', side: 'B' }] });
    now = T('16:20') + 5000;
    emit(hl, { channel: 'trades', data: [{ coin: '@142', tid: 2, time: now, px: '56.493', sz: '1', side: 'B' }] });
    o.r.toHub(now); await o.r.firstSaved;
    assert.equal(o.r.hub.first.trade, iso(T(order === 'no-bybit-fill' ? '16:19' : '16:18')));
    assert.equal(o.r.hub.first.launch_price, 56.418, order);
    assert.equal(o.r.hub.bars.find(b => b.start === T('16:19')).ref, 'hyperliquid');
    assert.equal(o.r.opening.s.needs_coverage, false);
    now = T('16:20') + 59014;
    emit(hl, { channel: 'trades', data: [{ coin: '@142', tid: 3, time: now, px: '56.493', sz: '1', side: 'B' }] });
    o.r.toHub(T('16:21') + 5000); await o.r.firstSaved;
    assert.equal(o.r.hub.first.launch_price, 56.418, 'later fully observed bars do not replace the opening close');
    const n = await o.restart(); t.after(() => n.stop());
    assert.deepEqual(n.r.hub.first, o.r.hub.first);
  }
});

test('restoring c6 no-at coverage deadlock self-repairs from retained proofs and selected source rows', () => {
  const a = T('16:18') + 53826, hl = T('16:19') + 13234;
  const saved = { v: 1, feeds: { 'binance:0': a, 'bybit:0': a, 'hyperliquid:0': hl }, activated_at: a,
    activation_trades: { bybit: { ts: a + 1000, activation_at: a, venue: 'bybit' }, hyperliquid: { ts: hl + 1000, activation_at: hl, venue: 'hyperliquid' } },
    at: null, from: T('16:18'), first: null, minutes: [], skipped_through: T('16:18'), needs_coverage: true };
  const history = [{ ...bar(T('16:18'), 56.43), ref: 'binance', activation_at: a },
    { ...bar(T('16:19'), 56.418), ref: 'hyperliquid', activation_at: hl, close_kind: 'trades' },
    { ...bar(T('16:20'), 56.493), ref: 'hyperliquid', activation_at: hl, close_kind: 'trades' }];
  const o = new Opening(saved); assert.equal(o.update(null, history), true);
  assert.equal(o.s.needs_coverage, false); assert.equal(o.s.first.trade, T('16:18')); assert.equal(o.s.first.price, 56.418);
  const bytes = JSON.stringify(o.s).length;
  for (let i = 0; i < 100; i++) assert.equal(o.update(null, history), false);
  assert.equal(JSON.stringify(o.s).length, bytes); assert.ok(bytes < 1600); assert.ok(o.s.minutes.length <= 5);
});

test('official time withdrawal and an earlier corrected return still require actual historical coverage after restore', () => {
  const o = new Opening(), a = T('12:00'), history = [10, 14].map(i => ({ ...bar(a + i * MIN, i), activation_at: a }));
  o.activate(a, 'bybit:0'); o.update(iso(T('12:11')), history);
  assert.equal(o.s.first.trade, T('12:10'));
  o.update(null, history); assert.equal(o.s.last_official_at, iso(T('12:11')));
  const n = new Opening(o.s); n.update(iso(T('12:06')), history);
  assert.equal(n.s.first, null, 'no unproved 12:05–12:10 interval after removing and restoring official facts');
  assert.equal(n.s.needs_coverage, true);
  const covered = [5, 6, 7, 8, 9].map(i => ({ ...bar(a + i * MIN, 1, 0), activation_at: a }));
  n.update(iso(T('12:06')), history, covered);
  assert.equal(n.s.first.trade, T('12:10')); assert.equal(n.s.needs_coverage, false);
});

test('no-at activity proof is one-shot, bounded, source-activated and independent of a missing FX quote', async t => {
  t.mock.method(console, 'log', () => {});
  const a = T('12:04') + 20000, o = fixture({ venues: [{ venue: 'upbit', symbol: 'KRW-VAR' }] });
  t.after(() => o.stop()); await o.start(a);
  const link = o.r.links.get('upbit'); let now = a + 10000; link.clock = () => now;
  const emit = data => { link.message(link.legs[0], JSON.stringify(data)); clearTimeout(o.r.timer); o.r.timer = 0; };
  emit({ type: 'candle.1m', code: 'KRW-VAR', candle_date_time_utc: iso(T('12:04')).slice(0, -1),
    opening_price: 1000, high_price: 1000, low_price: 1000, trade_price: 1000, candle_acc_trade_price: 1000, timestamp: now });
  o.r.toHub(T('12:05') + 5000); assert.equal(o.r.hub.first, null, 'unconverted archival candle is not execution evidence');
  const trade = (id, ts, size) => ({ type: 'trade', code: 'KRW-VAR', sequential_id: id, trade_timestamp: ts, trade_price: 1000, trade_volume: size, ask_bid: 'BID' });
  for (const [id, ts, size] of [[1, a - 1, 1], [2, a + 1, 0], [3, now + 1, 1]]) emit(trade(id, ts, size));
  assert.equal(o.r.hub.first, null, 'pre-activation, zero-size and future-dated trades do not qualify');
  emit(trade(4, a + 2, 1)); await o.r.firstSaved;
  assert.deepEqual(o.r.hub.first, { trade: iso(T('12:04')), launch_price: null, launch_price_at: null });
  const before = JSON.stringify(o.r.opening.s.activation_trades);
  for (let i = 0; i < 100; i++) emit(trade(5 + i, a + 3 + i, 1));
  assert.equal(JSON.stringify(o.r.opening.s.activation_trades), before, 'fills do not grow the durable opening record');
  assert.equal(o.r.hub.first.launch_price, null, 'a KRW trade supplies no invented USD close');
});
