// The real page engine + stream reader on corrected relay opening facts. Network-free source fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../site/js/varlive.js';
import { readFileSync } from 'node:fs';
const T = s => Date.parse(`2026-12-05T${s}:00Z`), pause = ms => new Promise(r => setTimeout(r, ms));
const L = { at: '2026-12-05T12:00Z', venues: [{ venue: 'bybit', symbol: 'VARUSDT' }] };
const B = (s, c = 1) => ({ start: T(s), o: c, h: c, l: c, c, v: 100, closed: true });
const F = (s, p = null) => ({ trade: `2026-12-05T${s}:00Z`, launch_price: p, launch_price_at: p === null ? null : '2026-12-05T12:05:00Z' });
class WS {
  static latest;
  static refused = false;
  constructor() { WS.latest = this; if (WS.refused) setTimeout(() => this.close(), 0); }
  close() { if (!this.closed) { this.closed = true; this.onclose?.({ code: 1006 }); } }
  push(m) { this.onmessage?.({ data: JSON.stringify(m) }); }
}
const snap = more => ({ t: 'snap', v: 1, epoch: 'one', seq: 1, at: T('12:10'), launch: L, bars: [], events: [], more: 0, first: null,
  cover: {}, gap: {}, heads: {}, market: null, tk: null, lg: null, lgl: null, lgs: null, ...more });
async function open(file = { token: null, as_of: null }) {
  WS.refused = false;
  const stages = [];
  const s = start({ file, relay: { stream: 'ws://fixture', state: 'http://fixture/state' }, launch: L,
    relayOpts: { WS, fetchImpl: async () => ({ ok: false, status: 503 }), boot: 1, first: 1e6, quiet: 1e6, polls: 10, random: () => 0 },
    redraw() {}, status() {}, onStage: name => stages.push(name) });
  await pause(10);
  return { s, ws: WS.latest, stages };
}

test('same-epoch opening corrections remove the old price return and pre-opening candles, then accept the verified close', async () => {
  const { s, ws } = await open();
  try {
    ws.push(snap({ first: F('12:00', .5), bars: [B('12:00'), B('12:01'), B('12:04'), B('12:05'), B('12:06')], tk: { price: 1, ts: T('12:07') } }));
    assert.equal(s.file.market.since_launch, 1);
    ws.push({ t: 'd', seq: 2, ev: [], first: F('12:05') });
    assert.equal(s.file.market.first_trade, '2026-12-05T12:05Z');
    assert.equal(s.file.market.launch_price, undefined);
    assert.equal(s.file.market.since_launch, undefined);
    assert.deepEqual(s.file.events.filter(e => e.label === 'First trade').map(e => e.ts), ['2026-12-05T12:05Z']);
    for (const b of Object.values(s.file.candles)) assert.ok(b.ts.every(ts => Date.parse(ts) >= T('12:05')));
    ws.push({ t: 'd', seq: 3, ev: [[3, 'bar', B('12:07', 1.2)]], first: F('12:05', .8) });
    assert.equal(s.file.market.launch_price, .8);
    assert.ok(Math.abs(s.file.market.since_launch - .5) < 1e-12);
    assert.equal(s.file.candles.m5.c.at(-1), 1.2, 'a retained current bucket continues updating');
  } finally { s.stop(); }
});

test('a newer first:null withdraws a live or hourly opening and an old fallback cannot bring it back', async () => {
  const file = { as_of: '2026-12-05T12:10:00Z', token: null,
    fallback: { launch: L, at: T('12:10'), first: F('12:00', .5), tk: { price: 1, ts: T('12:10'), turnover: 50 }, lg: null, lgl: null, lgs: null } };
  const { s, ws, stages } = await open(file);
  try {
    ws.push(snap({ first: F('12:00', .5), bars: [B('12:00'), B('12:04')], tk: { price: 1, ts: T('12:10') } }));
    ws.push(snap({ epoch: 'newer-epoch', seq: 2, first: null }));
    assert.equal(s.stage, 'before');
    assert.equal(s.file.market.first_trade, undefined);
    assert.equal(s.file.market.launch_price, undefined);
    assert.equal(s.file.market.since_launch, undefined);
    assert.equal(s.file.token, null);
    WS.refused = true; ws.close();
    for (let i = 0; i < 30 && !s.fallbackAt; i++) await pause(10);
    assert.ok(s.fallbackAt, 'the actual fallback path ran');
    assert.equal(s.stage, 'before');
    assert.equal(s.first, null);
    assert.equal(s.file.market.launch_price, undefined);
    assert.ok(!s.file.events.some(e => e.label === 'First trade'));
    assert.ok(stages.includes('before'));
  } finally { s.stop(); }
});

test('a correction to an earlier first trade changes the marker without inventing absent candles', async () => {
  const { s, ws } = await open();
  try {
    ws.push(snap({ first: F('12:05', 1), bars: [B('12:05'), B('12:06')] }));
    ws.push({ t: 'd', seq: 2, ev: [], first: F('12:00', .5) });
    assert.equal(s.file.market.first_trade, '2026-12-05T12:00Z');
    assert.equal(s.file.market.launch_price, .5);
    assert.equal(s.file.candles.m1.ts[0], '2026-12-05T12:05Z');
  } finally { s.stop(); }
});

test('a corrected open tab converges to a fresh tab for every net-buy view, including ticker-first delivery', async () => {
  const older = await open(), fresh = await open();
  const bars = [{ ...B('12:00'), net: 50 }, { ...B('12:05'), net: 3 }];
  const tk = { price: 1, ts: T('12:10'), net_from: T('12:05'), net_24h: 3 };
  try {
    older.ws.push(snap({ first: F('12:00', .5), bars }));
    assert.equal(older.s.file.daily.net_buy.at(-1), 53);
    older.ws.push({ t: 'd', seq: 2, ev: [], tk, first: F('12:05', .8) });
    fresh.ws.push(snap({ first: F('12:05', .8), bars, tk }));
    assert.equal(older.s.file.market.net_buy_24h, 3);
    assert.equal(older.s.file.daily.net_buy.at(-1), 3);
    assert.equal(older.s.file.daily.net_buy.at(-1), fresh.s.file.daily.net_buy.at(-1));
    assert.equal(older.s.file.market.net_buy_24h, fresh.s.file.market.net_buy_24h);
    assert.deepEqual(older.s.file.candles.m1.n, fresh.s.file.candles.m1.n);
  } finally { older.s.stop(); fresh.s.stop(); }
});

test('since-launch Treasury uses the exact corrected minute and explicit coverage, never a nearby old anchor', async () => {
  const { Ledger } = await import('../site/js/varlive.js');
  const doc = { treasury: { since: '2026-12-05T12:00:00Z', since_launch: 27, as_of: '2026-12-05T12:10:00Z',
    day: '2026-12-05', today: 27, inflow_24h: 27, minutes_from: T('11:00') / 1000, hours_from: null,
    minutes: [[T('12:00') / 1000, 20], [T('12:01') / 1000, 7]], hours: [] } };
  const l = new Ledger(doc); l.sinceAt(T('12:01'));
  assert.equal(doc.treasury.since_launch, 7);
  l.sinceAt(T('10:01'));
  assert.equal(doc.treasury.since_launch, null, 'missing source window is unknown');
  const unknown = new Ledger({ treasury: { ...doc.treasury, since: '2026-12-05T12:01:00Z', since_launch: null } });
  unknown.sinceAt(T('12:01'));
  assert.equal(unknown.f.treasury.since_launch, null, 'an explicitly uncertified same-origin anchor stays unknown');
  const partial = new Ledger({ treasury: { ...doc.treasury, since: '2026-12-05T12:01:00Z', since_launch: 7 } });
  partial.sinceAt(T('12:01') + 1000);
  assert.equal(partial.f.treasury.since_launch, null, 'a one-second origin correction cannot borrow its whole minute');
});

test('new relay epoch and chain/token identity exclude every older hourly field, including unknown legacy epoch', async () => {
  const base = JSON.parse(readFileSync(new URL('./fixtures/relay_state.json', import.meta.url), 'utf8'));
  const oldLaunch = { ...L, chain: 'ethereum', token: `0x${'a'.repeat(40)}`, decimals: 18 };
  const newLaunch = { ...oldLaunch, token: `0x${'b'.repeat(40)}` };
  for (const mode of ['epoch', 'token', 'chain', 'legacy']) {
    const at = '2026-12-05T12:10:00Z';
    const fb = { epoch: mode === 'epoch' ? 'old' : mode === 'legacy' ? undefined : 'new', at,
      launch: mode === 'epoch' || mode === 'legacy' ? newLaunch : oldLaunch, first: F('12:00', 5),
      tk: { price: 5, ts: T('12:09'), turnover: 250 }, lg: { ...base.lg, ts: at, holders: { count: 123, bands: [] } },
      lgl: base.lgl, lgs: base.lgs, market: base.market };
    if (mode === 'chain') fb.launch = { ...newLaunch, chain: 'arbitrum' };
    const { s, ws } = await open({ as_of: at, token: { contract: oldLaunch.token, chain: 'ethereum' }, fallback: fb });
    try {
      ws.push(snap({ epoch: 'new', launch: newLaunch, first: F('12:05', 9), tk: null, lg: null }));
      assert.equal(s.file.token.contract, newLaunch.token);
      WS.refused = true; ws.close();
      for (let i = 0; i < 100 && !s.fallbackAt; i++) await pause(10);
      assert.ok(s.fallbackAt, mode);
      assert.equal(s.file.market.price, undefined, `${mode}: quote cannot cross authority boundary`);
      assert.equal(s.file.holders?.count, undefined, `${mode}: ledger cannot cross authority boundary`);
      assert.equal(s.file.market.launch_price, 9);
    } finally { s.stop(); }
  }
});

test('explicit same-epoch native field retractions cannot be refilled from a compatible hourly copy', async () => {
  const base = JSON.parse(readFileSync(new URL('./fixtures/relay_state.json', import.meta.url), 'utf8'));
  const launch = { ...L, chain: 'ethereum', token: `0x${'b'.repeat(40)}`, decimals: 18 }, at = '2026-12-05T12:10:00Z';
  const { s, ws } = await open({ as_of: at, token: null, fallback: { epoch: 'one', launch, at, first: F('12:00', 5),
    tk: { price: 5, ts: T('12:09'), turnover: 250 }, lg: { ...base.lg, ts: at, holders: { count: 123, bands: [] } },
    lgl: base.lgl, lgs: base.lgs, market: base.market } });
  try {
    ws.push(snap({ launch, first: F('12:05', 9), tk: null, lg: null, market: null, lgl: null, lgs: null }));
    WS.refused = true; ws.close();
    for (let i = 0; i < 100 && !s.fallbackAt; i++) await pause(10);
    assert.ok(s.fallbackAt);
    assert.equal(s.file.market.price, undefined);
    assert.equal(s.file.holders?.count, undefined);
    assert.equal(s.file.market.launch_price, 9);
    assert.equal(s.file.exchanges?.length ?? 0, 0);
  } finally { s.stop(); }
});

test('a corrected first trade invalidates older quote returns on warm, cold and repeated native frames', async () => {
  const warm = await open(), cold = await open();
  const old = { price: 2, ts: T('12:01'), turnover: 100 }, opening = { ...F('12:05', 10), launch_price_at: '2026-12-05T12:10:00Z' };
  try {
    warm.ws.push(snap({ first: F('12:00', 1), tk: old }));
    assert.equal(warm.s.file.market.since_launch, 1);
    warm.ws.push({ t: 'd', seq: 2, ev: [], tk: null, first: opening });
    cold.ws.push(snap({ first: opening, tk: null }));
    for (const x of [warm, cold]) {
      assert.equal(x.s.file.market.launch_price, 10);
      assert.equal(x.s.file.market.price, undefined);
      assert.equal(x.s.file.market.since_launch, undefined);
      assert.equal(x.s.priceTs, null);
      x.ws.push({ t: 'd', seq: 3, ev: [], tk: old });
      assert.equal(x.s.file.market.price, undefined, 'repeating the old timestamp cannot make it eligible');
      assert.equal(x.s.file.market.since_launch, undefined);
      x.ws.push({ t: 'd', seq: 4, ev: [], tk: { price: 12, ts: T('12:11'), turnover: 200 } });
      assert.equal(x.s.file.market.price, 12);
      assert.ok(Math.abs(x.s.file.market.since_launch - .2) < 1e-12);
      x.ws.push({ t: 'd', seq: 5, ev: [], tk: old });
      assert.equal(x.s.file.market.price, 12, 'old quote also cannot replace a new eligible one');
      assert.equal(x.s.priceTs, T('12:11'));
    }
  } finally { warm.s.stop(); cold.s.stop(); }
});

test('cold hourly fallback cannot pair a pre-origin quote with its later corrected launch price', async () => {
  const at = '2026-12-05T12:10:00Z';
  const { s, ws } = await open({ as_of: at, token: null, fallback: { at, launch: L, first: F('12:05', 10),
    tk: { price: 2, ts: T('12:01'), turnover: 100 }, lg: null, lgl: null, lgs: null, market: null } });
  try {
    WS.refused = true; ws.close();
    for (let i = 0; i < 100 && !s.fallbackAt; i++) await pause(10);
    assert.ok(s.fallbackAt);
    assert.equal(s.file.market.launch_price, 10);
    assert.equal(s.file.market.price, undefined);
    assert.equal(s.file.market.since_launch, undefined);
    assert.equal(s.priceTs, null);
  } finally { s.stop(); }
});

test('direct ledger methods use quote/candle source time, not a later presentation or Treasury timestamp', async () => {
  const { Ledger } = await import('../site/js/varlive.js');
  const doc = { market: { first_trade: '2026-12-05T12:05:00Z', launch_price: 10 }, candles: {} };
  const l = new Ledger(doc); l.relayFirst = true;
  assert.deepEqual(l.ticker({ price: 2, ts: T('12:01') }), []);
  assert.deepEqual(l.kline({ ...B('12:04', 2), ts: T('12:11') }), []);
  l.change(T('13:00')); assert.equal(doc.market.since_launch, undefined);
  l.ticker({ price: 12, ts: T('12:11') });
  assert.ok(Math.abs(doc.market.since_launch - .2) < 1e-12);
});
