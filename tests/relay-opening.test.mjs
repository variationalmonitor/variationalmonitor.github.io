// Opening facts through Relay's normal source/facts/restore paths. No fetch, sockets, RPC, credentials or live data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Relay, factsOf } from '../relay/worker.js';
import { Hub } from '../relay/hub.js';
const MIN = 60000, T = s => Date.parse(`2026-12-05T${s}:00Z`);
const iso = n => new Date(n).toISOString().replace('.000Z', 'Z');
const venue = { venue: 'bybit', symbol: 'VARUSDT' };
const bar = (t, c = 1, v = 100) => ({ start: t, o: c, h: c, l: c, c, v, closed: true, ref: 'bybit' });
const first = (t, price = null) => ({ trade: t, bucket: Math.floor(t / 300000) * 300000, close: price ?? 1,
  price, price_at: price === null ? null : Math.floor(t / 300000) * 300000 + 300000 });
function fixture(launch = {}, store = new Map()) {
  const kv = { launch: JSON.stringify({ venues: [venue], ...launch }) }, writes = [];
  const storage = { get: async k => structuredClone(store.get(k)), put: async (k, v) => { const c = structuredClone(v); store.set(k, c); writes.push([k, JSON.stringify(c).length]); },
    delete: async k => store.delete(k), getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {} };
  const ctx = { storage, blockConcurrencyWhile: f => f(), getWebSockets: () => [] };
  const r = new Relay(ctx, { TREASURY: 'off', OPS: { get: async k => kv[k] ?? null } });
  return { r, store, writes, kv,
    async facts(more, now = T('12:10')) { kv.launch = JSON.stringify({ ...JSON.parse(kv.launch), ...more }); await r.readOperator(now); await r.arrange(factsOf(r.operator, r.found), now); },
    async start(now = T('12:00')) { await r.ready; await this.facts({}, now); },
    async bars(rows, now = Math.max(...rows.map(x => x.start)) + 65000) {
      r.onVenue('bybit', rows.map(b => ({ k: 'kline', start: b.start, o: b.o, h: b.h, l: b.l, c: b.c, vq: b.v, closed: b.closed, ts: b.start + 65000 })), now);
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
