// The real page engine + stream reader on corrected relay opening facts. Network-free source fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../site/js/varlive.js';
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
    ws.push({ t: 'd', seq: 2, ev: [], first: null });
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
