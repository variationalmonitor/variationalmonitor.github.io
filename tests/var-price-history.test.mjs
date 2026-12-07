import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { start, Ledger, relayLaunch } from '../site/js/varlive.js';
import { StreamReader, edgePlan } from '../site/js/relay.js';
const MIN = 60000, T = Date.parse('2026-12-06T18:22:00Z'), iso = t => new Date(t).toISOString().slice(0, 16) + 'Z';
beforeEach(t => t.mock.method(Date, 'now', () => T + 75 * MIN));
const launch = { at: null, venues: [{ venue: 'bybit', symbol: 'VARUSDT' }] };
const bar = i => ({ start: T + i * MIN, o: 100 + i, h: 101 + i, l: 99 + i, c: 100.5 + i, v: 10 + i, net: i, closed: true });
const bars = Array.from({ length: 70 }, (_, i) => bar(i));
const forming = { ...bar(70), v: 5.5, closed: false };
const snap = extra => ({ t: 'snap', v: 1, epoch: 'one', seq: 70, ver: 1, at: T + 70 * MIN + 5000,
  launch, first: { trade: iso(T + MIN), launch_price: 105.5 }, bar: forming, bars,
  tk: { price: 171.25, ts: T + 70 * MIN + 5000, turnover: 1000 }, heads: {}, src: {}, market: null,
  lg: null, lgl: null, lgs: null, events: [], cover: {}, gap: {}, more: 0, ...extra });
const sleep = ms => new Promise(r => setTimeout(r, ms));
class WS { static last; constructor(url) { this.url = url; WS.last = this; } close() {} push(m) { this.onmessage?.({ data: JSON.stringify(m) }); } }
async function open(edge) {
  WS.last = null;
  const s = start({ file: { as_of: null, token: null }, launch: relayLaunch(launch), relay: { state: 'http://fixture/live/state.json', stream: 'ws://fixture/live/stream' },
    relayOpts: { WS, fetchImpl: async () => edge ? { ok: true, status: 200, json: async () => structuredClone(edge) } : { ok: false, status: 503 }, first: 1e6, quiet: 1e6, polls: 1e6, random: () => 0 },
    redraw() {}, status() {} });
  for (let i = 0; i < 20 && !WS.last; i++) await sleep(1);
  assert.ok(WS.last); return { s, ws: WS.last };
}
function exactClosed(doc) {
  const c = doc.candles.m1;
  assert.deepEqual(c.ts.slice(0, 69), bars.slice(1).map(b => iso(b.start)));
  for (const key of ['o', 'h', 'l', 'c', 'v']) assert.deepEqual(c[key].slice(0, 69), bars.slice(1).map(b => b[key]), key);
}
for (const mode of ['http', 'ws', 'both', 'edge-without-history']) test(`cold Price retains observed closed history and current quote (${mode})`, async () => {
  const source = snap({ bars: [...bars, { ...bar(21), c: 999, v: 999 }, { ...bar(3), c: 888, v: 888 }] });
  const { s, ws } = await open(mode === 'ws' ? null : mode === 'edge-without-history' ? snap({ bars: [] }) : source);
  try {
    if (mode !== 'http') ws.push(source);
    exactClosed(s.file);
    assert.equal(s.file.candles.m1.ts.length, 70);
    assert.equal(s.file.candles.m1.v.at(-1), 5.5);
    assert.equal(s.file.market.price, 171.25);
    const before = structuredClone(s.file.candles);
    ws.push(source); assert.deepEqual(s.file.candles, before, 'overlap does not duplicate or replace closed source minutes');
    ws.push({ t: 'd', seq: 71, ev: [], tk: { price: 172.25, ts: T + 71 * MIN, turnover: 1000 } });
    ws.push({ t: 'd', seq: 72, ev: [], tk: { price: 88.25, ts: T + 68 * MIN, turnover: 1000 } });
    assert.equal(s.file.market.price, 172.25); assert.equal(s.priceTs, T + 71 * MIN);
    exactClosed(s.file);
  } finally { s.stop(); }
});

test('closed history without a forming bar stays immutable when a newer ticker arrives', async () => {
  const { s, ws } = await open(snap({ bar: null }));
  try {
    exactClosed(s.file); assert.equal(s.file.candles.m1.ts.length, 69);
    ws.push({ t: 'd', seq: 71, ev: [], tk: { price: 180, ts: T + 71 * MIN } });
    exactClosed(s.file); assert.equal(s.file.market.price, 180);
  } finally { s.stop(); }
});

test('a cold copy may display sparse observed history without claiming a missing interval or Treasury continuity', async () => {
  const r = new StreamReader();
  const source = snap({ bars: [bar(9), bar(12)] });
  assert.equal(edgePlan(r, source).bars, true); assert.equal(edgePlan(r, source).resume, null);
  const { s } = await open(source);
  try { assert.deepEqual(s.file.candles.m1.ts, [iso(bar(9).start), iso(bar(12).start), iso(forming.start)]); }
  finally { s.stop(); }
});

test('a newer epoch retracts history and an older same-epoch edge snapshot cannot overwrite it', async () => {
  const { s, ws } = await open(snap());
  try {
    ws.push(snap({ epoch: 'two', seq: 1, ver: 1, first: null, bar: null, bars: [], tk: null }));
    assert.equal(s.stage, 'before'); assert.deepEqual(s.file.candles.m1.ts, []);
    const r = s.relay.reader;
    assert.deepEqual(edgePlan(r, snap({ epoch: 'two', seq: 0, ver: 0 })), { state: false, take: [], resume: 'own' });
  } finally { s.stop(); }
});

test('the calculation admits late observed history but never re-prices from it or counts a closed minute twice', () => {
  const doc = { as_of: null, market: { first_trade: iso(T + MIN), launch_price: 100 }, candles: Object.fromEntries([['m1', 1], ['m5', 5], ['h1', 60]].map(([k, step]) => [k, { step, ts: [], o: [], h: [], l: [], c: [], v: [], n: [] }])) };
  const l = new Ledger(doc); l.relayFirst = true;
  l.kline(forming); l.ticker({ price: 171.25, ts: T + 70 * MIN + 5000 });
  for (const b of bars.slice(1)) l.kline(b);
  exactClosed(doc); assert.equal(doc.market.price, 171.25);
  const frozen = structuredClone(doc.candles);
  l.kline({ ...bar(3), c: 999, v: 999 }); assert.deepEqual(doc.candles, frozen);
  l.ticker({ price: 88.25, ts: T + 68 * MIN }); assert.equal(doc.market.price, 171.25);
});


test('an explicit first:null never selects trading transiently, even with closed history and a quote', async () => {
  const { s, ws } = await open(null), stages = [];
  try {
    // Watch the same native stage doorway, not just the final document.
    const r = s.relay.reader, state = r.on.state;
    r.on.state = (...args) => { state(...args); stages.push(s.stage); };
    ws.push(snap({ first: null }));
    assert.equal(s.stage, 'before'); assert.ok(stages.every(x => x === 'before'));
    assert.deepEqual(s.file.candles.m1.ts, []);
    ws.push({ t: 'd', seq: 71, ev: [], first: snap().first }); exactClosed(s.file);
  } finally { s.stop(); }
});

test('a rejected future quote and closed minute cannot pin the price or reader cursor', async () => {
  const { s, ws } = await open(snap());
  try {
    const r = s.relay.reader, was = r.lastBar, price = s.file.market.price, at = s.priceTs;
    ws.push({ t: 'd', seq: 71, ev: [[71, 'bar', bar(200)]], tk: { price: 999, ts: T + 200 * MIN, turnover: 999 } });
    assert.equal(r.lastBar, was); assert.equal(s.file.market.price, price); assert.equal(s.priceTs, at);
    ws.push({ t: 'd', seq: 72, ev: [[72, 'bar', bar(70)]], tk: { price: 172, ts: T + 72 * MIN, turnover: 1200 } });
    assert.equal(r.lastBar, bar(70).start); assert.equal(s.file.market.price, 172);
    assert.equal(s.file.candles.m1.v.at(-1), 80);
  } finally { s.stop(); }
});

test('later same-minute source observations survive an out-of-order forming update', async () => {
  const { s, ws } = await open(snap({ tk: null }));
  try {
    const send = (seconds, c, v) => ws.push({ t: 'd', seq: 71, ev: [], bar: { ...forming, source_ts: forming.start + seconds * 1000, c, v, net: v / 10 } });
    send(30, 180, 70); send(20, 170, 40);
    assert.equal(s.file.candles.m1.v.at(-1), 70); assert.equal(s.file.candles.m1.n.at(-1), 7); assert.equal(s.file.market.price, 180);
    send(40, 181, 80); assert.equal(s.file.candles.m1.v.at(-1), 80); assert.equal(s.file.market.price, 181);
  } finally { s.stop(); }
});

test('a retired HTTP epoch cannot undo a websocket reset, including after a new base reader', async () => {
  let doc = null, reads = 0;
  const s = start({ file: { token: null }, launch: relayLaunch(launch), relay: { state: 'http://fixture/live/state.json', stream: null },
    relayOpts: { WS: null, fetchImpl: async () => { reads++; return { ok: !!doc, status: doc ? 200 : 503, json: async () => structuredClone(doc) }; }, polls: 2 }, redraw() {}, status() {} });
  try {
    s.relay.reader.frame(snap());
    s.relay.reader.frame(snap({ epoch: 'two', first: null, bars: [], bar: null, tk: null, seq: 0 }));
    doc = snap();
    for (let i = 0; i < 30 && reads < 2; i++) await sleep(2);
    assert.equal(s.stage, 'before'); assert.deepEqual(s.file.candles.m1.ts, []);
    assert.equal(s.relay.reader.observedEpoch, 'two');
    s.relay.restart({});
    for (let i = 0; i < 30 && reads < 4; i++) await sleep(2);
    assert.equal(s.stage, 'before'); assert.deepEqual(s.file.candles.m1.ts, []);
    assert.ok(s.relay.reader.retiredEpochs.has('one'));
  } finally { s.stop(); }
});

test('the minute cache is bounded and a first-accepted close stays distinct from late duplicate sources', () => {
  const doc = { market: { first_trade: iso(T - 1600 * MIN) }, candles: { h1: { step: 60, ts: [], o: [], h: [], l: [], c: [], v: [], n: [] } } };
  const l = new Ledger(doc);
  for (let i = -1600; i < 0; i++) l.kline({ ...bar(i), ts: bar(i).start + 59000, v: 1 });
  assert.ok(l.closedMinutes.size <= 1501); assert.ok(l.minuteTimes.size <= 1501);
  assert.ok([...l.buckets.get('h1').values()].reduce((n, b) => n + b.minutes.size, 0) <= 1560);
  const saved = structuredClone(doc.candles);
  l.kline({ ...bar(-1599), c: 999, v: 999 }); assert.deepEqual(doc.candles, saved);
});


test('an opening correction discards coarse bucket metadata along with the excluded history', async () => {
  const { s, ws } = await open(snap());
  try {
    ws.push({ t: 'd', seq: 71, ev: [], first: { trade: iso(T + 71 * MIN), launch_price: null } });
    ws.push({ t: 'd', seq: 72, ev: [[72, 'bar', bar(72)]] });
    assert.deepEqual(s.file.candles.m1.v, [82]);
    for (const name of ['m5', 'h1']) assert.deepEqual(s.file.candles[name].v, [82]);
  } finally { s.stop(); }
});

test('late hydration keeps signed net buckets dated and never duplicates the first closed minute', async () => {
  const { s, ws } = await open(null);
  try {
    s.file.hourly = { ts: [], net_buy: [] };
    ws.push(snap({ bars: [] }));
    ws.push(snap());
    const f = s.file, sum = bars.slice(1).reduce((n, b) => n + b.net, 0) + forming.net;
    assert.deepEqual(f.hourly.ts, [...f.hourly.ts].sort());
    assert.equal(f.hourly.net_buy.reduce((n, v) => n + v, 0), sum);
    for (const b of Object.values(f.candles)) assert.equal(b.n.reduce((n, v) => n + v, 0), sum);
    const n = structuredClone(f.hourly.net_buy);
    ws.push(snap({ bars: [...bars, { ...bar(3), net: 999 }] }));
    assert.deepEqual(f.hourly.net_buy, n);
  } finally { s.stop(); }
});


test('allowed source clock skew never admits a future economic minute or advances its cursor', async () => {
  const { s, ws } = await open(snap());
  try {
    const r = s.relay.reader, at = r.lastBar;
    ws.push({ t: 'd', seq: 71, ev: [[71, 'bar', { ...bar(77), source_ts: T + 78 * MIN }]], bar: { ...bar(77), closed: false } });
    assert.equal(r.lastBar, at); assert.equal(s.file.candles.m1.ts.at(-1), iso(forming.start));
    ws.push({ t: 'd', seq: 72, ev: [[72, 'bar', bar(74)]] });
    assert.equal(r.lastBar, bar(74).start);
  } finally { s.stop(); }
});


test('small source-clock skew is capped at receipt and cannot pin a subsequent valid quote', async t => {
  let now = T + 75 * MIN; t.mock.method(Date, 'now', () => now);
  const { s, ws } = await open(snap());
  try {
    ws.push({ t: 'd', seq: 71, ev: [], tk: { price: 180, ts: now + 4 * MIN, turnover: 200 } });
    assert.equal(s.priceTs, now); assert.equal(s.file.market.price, 180);
    now += MIN;
    ws.push({ t: 'd', seq: 72, ev: [], tk: { price: 181, ts: now, turnover: 201 } });
    assert.equal(s.priceTs, now); assert.equal(s.file.market.price, 181); assert.equal(s.file.market.volume_24h, 201);
  } finally { s.stop(); }
});


test('an explicit stale notice for a new epoch retires the old HTTP copy before reconnect', async () => {
  const { s, ws } = await open(snap());
  try {
    ws.push({ t: 'stale', epoch: 'two', seq: 0 });
    for (let i = 0; i < 20 && WS.last === ws; i++) await sleep(2);
    assert.notEqual(WS.last, ws); assert.equal(s.stage, 'before');
    assert.equal(s.relay.reader.observedEpoch, 'two'); assert.ok(s.relay.reader.retiredEpochs.has('one'));
    assert.deepEqual(s.file.candles.m1.ts, []);
  } finally { s.stop(); }
});

test('Price accepts a reset epoch with a lower version even when the HTTP cash copy cannot join', async () => {
  WS.last = null;
  const old = snap({ ver: 1000018542 });
  const reset = snap({ epoch: 'two', seq: 2, ver: 68, first: null, tk: null, bar: null, bars: [] });
  let edge = old;
  const s = start({ file: { token: null }, launch: relayLaunch(launch),
    relay: { state: 'http://fixture/live/state.json', stream: 'ws://fixture/live/stream' },
    relayOpts: { WS, fetchImpl: async () => ({ ok: true, status: 200, json: async () => structuredClone(edge) }),
      first: 1e6, quiet: 1e6, polls: 1e6, random: () => 0 }, redraw() {}, status() {} });
  try {
    for (let i = 0; i < 20 && !WS.last?.onmessage; i++) await sleep(2);
    const previous = WS.last;
    previous.push(old);
    assert.equal(s.file.market.price, 171.25);
    assert.equal(s.relay.reader.ver, old.ver);
    edge = reset;
    previous.push({ t: 'stale', epoch: reset.epoch, seq: reset.seq });
    for (let i = 0; i < 20 && WS.last === previous; i++) await sleep(2);
    const current = WS.last;
    assert.notEqual(current, previous);
    assert.equal(s.stage, 'before');
    assert.doesNotMatch(current.url, /snap=edge/, 'the recent HTTP response does not prove cash continuity');
    current.push(reset);
    current.push({ t: 'd', seq: 3, ver: 69, ev: [[3, 'bar', bar(3)]], first: old.first,
      tk: { price: 172.25, ts: T + 72 * MIN } });
    assert.equal(s.stage, 'trading');
    assert.equal(s.file.market.price, 172.25);
    assert.deepEqual(s.file.candles.m1.ts, [iso(bar(3).start)]);
    current.push(old);
    assert.equal(s.file.market.price, 172.25, 'retired data cannot restore the old quote');
    current.push({ t: 'stale', epoch: old.epoch, seq: old.seq });
    for (let i = 0; i < 20 && WS.last === current; i++) await sleep(2);
    assert.notEqual(WS.last, current);
    assert.equal(s.relay.reader.observedEpoch, reset.epoch);
    assert.equal(s.relay.reader.retiredEpochs.has(reset.epoch), false);
    assert.equal(s.file.market.price, 172.25, 'a retired stale notice cannot retract the current quote');
    WS.last.push(snap({ ...reset, seq: 4, ver: 70, first: old.first, tk: { price: 173.25, ts: T + 73 * MIN } }));
    assert.equal(s.stage, 'trading');
    assert.equal(s.file.market.price, 173.25);
  } finally { s.stop(); }
});

test('a withheld opening replays signed and balanced net minutes once across every chart interval', async () => {
  const signed = bars.map((b, i) => ({ ...b, net: i % 2 ? -0.25 : 0.5 }));
  const current = { ...forming, net: 0.5 };
  const source = snap({ first: { trade: iso(T), launch_price: 104.5 }, bars: signed, bar: current, tk: { price: 171.25, ts: T + 70 * MIN + 5000, net_24h: 9.25, net_from: T } });
  const control = await open(source), delayed = await open({ ...source, first: null });
  try {
    assert.equal(delayed.s.stage, 'before');
    delayed.ws.push({ t: 'd', seq: 71, ev: [], first: source.first });
    for (const name of ['m1', 'm5', 'h1']) {
      assert.deepEqual(delayed.s.file.candles[name].n, control.s.file.candles[name].n, name);
      assert.equal(delayed.s.file.candles[name].n.reduce((a, n) => a + n, 0), 9.25, name);
    }
    const frozen = structuredClone(delayed.s.file.candles);
    delayed.ws.push(source); delayed.ws.push({ t: 'd', seq: 72, ev: [], first: source.first });
    assert.deepEqual(delayed.s.file.candles, frozen, 'promotion and repeated source do not double-count');
    delayed.ws.push({ t: 'd', seq: 73, ev: [], first: null });
    delayed.ws.push({ t: 'd', seq: 74, ev: [], first: source.first });
    for (const name of ['m1', 'm5', 'h1']) assert.deepEqual(delayed.s.file.candles[name].n, frozen[name].n, `retraction ${name}`);
  } finally { control.s.stop(); delayed.s.stop(); }
});

test('missing net remains unknown and a proven balanced minute stays zero after a deferred opening', async () => {
  const source = snap({ first: null, bars: [ { ...bar(20), net: 0 }, { ...bar(21), net: null } ], bar: null, tk: null });
  const { s, ws } = await open(source);
  try {
    ws.push({ t: 'd', seq: 71, ev: [], first: { trade: iso(T), launch_price: null } });
    assert.deepEqual(s.file.candles.m1.n, [0, null]);
    for (const name of ['m5', 'h1']) assert.deepEqual(s.file.candles[name].n, [null]);
  } finally { s.stop(); }
});

test('newer candle price retains its own date while ordered independent ticker volume and venue rows remain available', async () => {
  const quote = { price: 12, ts: T + 60 * MIN, turnover: 1100, ref: 'bybit', venues: { bybit: [12, 1000], binance: [16.5, 100] } };
  const source = snap({ first: { trade: iso(T), launch_price: 10 }, bars: bars.slice(0, 60), bar: { ...bar(61), c: 16.5, source_ts: T + 61 * MIN + 30000, closed: false }, tk: quote });
  const { s, ws } = await open(source);
  try {
    assert.equal(s.file.market.price, 16.5); assert.equal(s.priceTs, T + 61 * MIN + 30000);
    assert.equal(s.file.market.volume_24h, 1100); assert.equal(s.file.market.by_exchange.length, 2);
    ws.push({ t: 'd', seq: 71, ver: 3, ev: [], tk: { ...quote, turnover: 1200 } });
    ws.push({ t: 'd', seq: 71, ver: 2, ev: [], tk: { ...quote, turnover: 800 } });
    ws.push(source); // an older full snapshot is no newer authority than an older delta
    assert.equal(s.file.market.volume_24h, 1200); assert.equal(s.file.market.price, 16.5); assert.equal(s.priceTs, T + 61 * MIN + 30000);
  } finally { s.stop(); }
});

test('ordered aggregate revisions survive reference handoff, real declines, and delayed packets', async () => {
  const old = { price: 12, ts: T + 60 * MIN, turnover: 2050, ref: 'bybit', venues: { bybit: [12, 1050], binance: [16.5, 1000] } };
  const source = snap({ ver: 7, first: { trade: iso(T), launch_price: 10 }, bars: [], bar: { ...bar(61), c: 16.5, source_ts: T + 61 * MIN + 30000, closed: false },
    tk: { price: 16, ts: T + 61 * MIN, turnover: 1900, ref: 'binance', venues: { bybit: [12, 900], binance: [16, 1000] } } });
  const { s, ws } = await open(source);
  try {
    ws.push({ t: 'd', seq: 71, ver: 8, ev: [], tk: old });
    assert.equal(s.file.market.volume_24h, 2050); assert.equal(s.file.market.price, 16.5); assert.equal(s.priceTs, T + 61 * MIN + 30000);
    ws.push({ t: 'd', seq: 72, ver: 9, ev: [], tk: { ...old, turnover: 1800 } });
    ws.push({ t: 'd', seq: 71, ver: 8, ev: [], tk: old });
    assert.equal(s.file.market.volume_24h, 1800); assert.equal(s.file.market.price, 16.5);
  } finally { s.stop(); }
});

for (const version of [undefined, 4, 9]) test(`hourly aggregate recovery respects same-epoch revision independently of price (${version ?? 'legacy'})`, async () => {
  const fallback = { epoch: 'one', ...(version === undefined ? {} : { ver: version }), at: iso(T + 65 * MIN), launch,
    first: { trade: iso(T), launch_price: 10 }, tk: { price: 13, ts: T + 61 * MIN, turnover: 1900 }, market: null };
  const s = start({ file: { token: null, as_of: fallback.at, fallback }, launch: relayLaunch(launch), relay: { stream: 'ws://fixture/live/stream' },
    relayOpts: { WS, fetchImpl: null, first: 1e6, quiet: 1e6, polls: 1e6 }, redraw() {}, status() {} });
  try {
    await sleep(2);
    WS.last.push(snap({ ver: 7, first: fallback.first, bars: [], bar: { ...bar(61), c: 16.5, source_ts: T + 61 * MIN + 30000, closed: false },
      tk: { price: 12, ts: T + 60 * MIN, turnover: 2050 } }));
    assert.equal(s.file.market.volume_24h, 2050);
    s.relay.reader.on.down(); s.relay.reader.on.unreachable();
    assert.equal(s.file.market.volume_24h, version === 9 ? 1900 : 2050);
    assert.equal(s.file.market.price, 16.5); assert.equal(s.priceTs, T + 61 * MIN + 30000);
    WS.last.push(snap({ ver: 6, first: fallback.first, bars: [], bar: null, tk: { price: 1, ts: T + 62 * MIN, turnover: 1 } }));
    assert.equal(s.file.market.volume_24h, version === 9 ? 1900 : 2050);
  } finally { s.stop(); }
});

test('a provably newer same-epoch hourly origin retraction stays authoritative through old live replay', async () => {
  const fallback = { epoch: 'one', ver: 9, at: iso(T + 65 * MIN), launch, first: null, tk: null, market: null };
  const s = start({ file: { token: null, as_of: fallback.at, fallback }, launch: relayLaunch(launch), relay: { stream: 'ws://fixture/live/stream' },
    relayOpts: { WS, fetchImpl: null, first: 1e6, quiet: 1e6, polls: 1e6 }, redraw() {}, status() {} });
  try {
    await sleep(2); WS.last.push(snap({ ver: 7 })); assert.equal(s.stage, 'trading');
    s.relay.reader.on.down(); s.relay.reader.on.unreachable(); assert.equal(s.stage, 'before');
    WS.last.push(snap({ ver: 8 })); assert.equal(s.stage, 'before');
    WS.last.push(snap({ ver: 10 })); assert.equal(s.stage, 'trading');
  } finally { s.stop(); }
});
