// The page on relay5's wire (the audit's second round; AGENTS.md "For the page builder"): the first trade from `first`
// (B06), a reset's new epoch and the hourly file that never replaces newer figures (B08), the treasury's own clock, the
// latest claims from `lgl.claims` (B17), each day's burns from `lg.burn.days` (B20), and null drawn as nothing (B21).
// No network: a fake socket and fetch speak the relay's wire format (relay/hub.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { start, Ledger } from '../site/js/varlive.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const TOKEN = '0x' + 'a'.repeat(40), DIST = '0x' + 'd'.repeat(40), EX = '0x' + 'e'.repeat(40);
const A = n => '0x' + String(n).repeat(40).slice(0, 40);
class FakeWS {
  static all = [];
  constructor(u) { this.url = u; FakeWS.all.push(this); }
  send() {}
  close(code = 1006) { if (this.closed) return; this.closed = true; if (this.onclose) this.onclose({ code }); }
  push(m) { if (!this.closed && this.onmessage) this.onmessage({ data: JSON.stringify(m) }); }
  static last() { return FakeWS.all[FakeWS.all.length - 1]; }
}
const T = s => Date.parse(`2026-03-31T${s}:00Z`);
const LAUNCH = { at: '2026-03-31T12:00Z', venues: [{ venue: 'bybit', symbol: 'EDGEUSDT' }], chain: 'ethereum', token: TOKEN, distributor: DIST, burn: ['0x000000000000000000000000000000000000dead'], decimals: 18 };
const bar = (hm, v = 1000, c = 0.5) => ({ start: T(hm), o: c, h: c, l: c, c, v, closed: true });
const snap = (o = {}) => ({ t: 'snap', v: 1, epoch: 'e1', seq: 1, at: 0, launch: LAUNCH, tk: null, bar: null, bars: [], heads: {}, market: null, src: {}, cover: {}, gap: {}, events: [], more: 0,
  lg: null, lgl: null, lgs: null, first: null, ...o });
const LG = (o = {}) => ({ block: 100, ts: '2026-03-31T12:30:00Z', status: 'live', note: null, genesis: { tokens: 1000, claimed: 100, share: 0.1, recipients: 8, held: 90, held_share: 0.9 },
  did: { rows: [] }, bands: { rows: [], median: 3 }, holders: { count: 8, bands: [] }, burn: null, ...o });
const HOURLY = { as_of: '2026-03-31T12:30:00Z', token: { contract: TOKEN, chain: 'ethereum', distributor: DIST } };
function open(file = { as_of: '2026-03-31T11:58:00Z', token: null }, opts = {}) {
  FakeWS.all = [];
  const asked = [];
  const s = start({ file: structuredClone(file), relay: { stream: 'ws://r/live/stream', state: opts.state || null }, launch: opts.launch || null,
    relayOpts: { WS: opts.WS || FakeWS, fetchImpl: opts.fetchImpl || null, first: 1e5, quiet: 1e5, polls: opts.polls || 1e5, boot: 50, random: () => 0 },
    redraw: ids => asked.push(ids), status: () => {}, onStage: () => {} });
  return { s, asked };
}

test('the first trade and the launch price are the relay\'s `first`, never the first candle a tab sees (B06)', async () => {
  // a tab opened at 12:20 on a launch whose first trade was at 12:00: its first minutes are 12:20 and on
  const { s } = open();
  try {
    await sleep(5);
    FakeWS.last().push(snap({ first: { trade: '2026-03-31T12:00Z', launch_price: 0.42, launch_price_at: '2026-03-31T12:05:00Z' },
      bars: [bar('12:20'), bar('12:21', 2000, 0.55)], bar: { ...bar('12:22', 50, 0.56), closed: false } }));
    await sleep(5);
    const m = s.file.market;
    assert.equal(s.stage === 'trading' || s.stage === 'token', true);
    assert.equal(m.first_trade, '2026-03-31T12:00Z', 'the relay\'s first trade, not the 12:20 candle');
    assert.equal(m.launch_price, 0.42, 'the relay\'s launch price');
    assert.deepEqual(s.file.events.filter(e => e.label === 'First trade').map(e => e.ts), ['2026-03-31T12:00Z']);
    assert.equal(s.file.candles.m1.ts[0], '2026-03-31T12:20Z', 'the price chart draws the minutes it has');
  } finally { s.stop(); }
  // relay5 before the first trade: a minute with turnover is not a first trade; the minutes are drawn once `first` names it
  const b = open();
  try {
    await sleep(5);
    const ws = FakeWS.last();
    ws.push(snap({ bars: [bar('11:59', 0), bar('12:00', 500)] }));
    await sleep(5);
    assert.equal(b.s.stage, 'before', 'first null: no trade yet, whatever the candles');
    ws.push({ t: 'd', seq: 2, ev: [[2, 'bar', bar('12:01', 700, 0.6)]], first: { trade: '2026-03-31T12:00Z', launch_price: null, launch_price_at: null } });
    await sleep(5);
    assert.notEqual(b.s.stage, 'before');
    assert.equal(b.s.file.market.first_trade, '2026-03-31T12:00Z');
    assert.deepEqual(b.s.file.candles.m1.ts, ['2026-03-31T12:00Z', '2026-03-31T12:01Z'], 'the minutes held before it, from its own minute on');
    assert.equal(b.s.file.market.launch_price, undefined, 'no launch price until its five minutes closed: unknown, not a candle\'s');
    ws.push({ t: 'd', seq: 3, ev: [], first: { trade: '2026-03-31T12:00Z', launch_price: 0.61, launch_price_at: '2026-03-31T12:05:00Z' } });
    await sleep(5);
    assert.equal(b.s.file.market.launch_price, 0.61);
  } finally { b.s.stop(); }
});

test('the hourly file keeps the first trade: a page reading it draws the relay\'s first trade and launch price (B06)', async () => {
  class Refused extends FakeWS { constructor(u) { super(u); setTimeout(() => this.close(), 0); } }
  const file = { ...HOURLY, fallback: { at: '2026-03-31T12:30:00Z', launch: LAUNCH, lg: LG(), lgl: null, lgs: null, tk: { price: 0.5, turnover: 1e6, ts: T('12:30') }, market: null,
    first: { trade: '2026-03-31T12:03Z', launch_price: 0.44, launch_price_at: '2026-03-31T12:10:00Z' } } };
  const { s } = open(file, { WS: Refused, state: 'http://r/live/state.json', fetchImpl: async () => ({ ok: false, status: 503 }), polls: 30 });
  try {
    for (let i = 0; i < 150 && !s.fallbackAt; i++) await sleep(20);
    assert.equal(s.file.market.first_trade, '2026-03-31T12:03Z', 'not the launch time');
    assert.equal(s.file.market.launch_price, 0.44);
  } finally { s.stop(); }
});

test('a reset\'s new epoch replaces everything the tab holds: the ledger\'s figures go when lg is null (B08)', async () => {
  const { s } = open();
  try {
    await sleep(5);
    const ws = FakeWS.last();
    ws.push(snap({ first: { trade: '2026-03-31T12:00Z', launch_price: 0.4 }, bars: [bar('12:00')], lg: LG(), tk: { price: 0.5, turnover: 1e6, ts: T('12:30') } }));
    await sleep(300);
    assert.equal(s.file.holders.count, 8);
    assert.equal(s.ledger.status, 'live');
    // the operator's reset: the socket closed 1012, the new epoch's snapshot with lg, lgl, lgs and first null
    ws.push(snap({ epoch: 'e2', seq: 1, first: null, lg: null, tk: { price: 0.51, turnover: 1e6, ts: T('12:31') }, bars: [] }));
    await sleep(300);
    assert.equal(s.stage, 'before', 'the new epoch names no first trade yet');
    assert.equal(s.file.holders, undefined, 'no holders from the old epoch');
    assert.equal(s.file.genesis, undefined);
    assert.equal(s.ledger, null, 'no ledger state: never Live over the old figures');
    // the new epoch names its first trade and its ledger runs again: drawn as on a fresh tab
    ws.push({ t: 'd', seq: 2, ev: [[2, 'bar', bar('12:32')]], first: { trade: '2026-03-31T12:32Z', launch_price: null }, lg: LG({ block: 3, ts: '2026-03-31T12:33:00Z', holders: { count: 2, bands: [] } }) });
    await sleep(300);
    assert.equal(s.file.market.first_trade, '2026-03-31T12:32Z');
    assert.equal(s.file.holders.count, 2);
  } finally { s.stop(); }
  // a ledger part sent as null within an epoch clears what it gave
  const b = open();
  try {
    await sleep(5);
    const ws = FakeWS.last();
    ws.push(snap({ first: { trade: '2026-03-31T12:00Z' }, bars: [bar('12:00')], lg: LG(), lgl: { at: 'x', recipients: [{ address: A(1), tokens: 5 }], holders: [], claims: [] } }));
    await sleep(300);
    assert.equal(b.s.file.top.length, 1);
    ws.push({ t: 'd', seq: 2, ev: [], lg: null, lgl: null });
    await sleep(300);
    assert.equal(b.s.file.holders, null);
    assert.equal(b.s.file.genesis, null);
    assert.equal(b.s.file.top, null);
    assert.equal(b.s.file.claims_latest, null, 'claims unknown: the list is not drawn');
  } finally { b.s.stop(); }
});

test('a reset seen first in the copy the page reads on reconnecting renews once (B08)', async () => {
  let doc = snap({ epoch: 'e1', first: { trade: '2026-03-31T12:00Z' }, bars: [bar('12:00')], lg: LG() });
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => doc });
  const { s } = open(undefined, { fetchImpl, state: 'http://r/live/state.json' });
  try {
    for (let i = 0; i < 40 && !FakeWS.all.length; i++) await sleep(10);
    FakeWS.last().push(doc);
    await sleep(300);
    assert.equal(s.file.holders.count, 8);
    doc = snap({ epoch: 'e2', seq: 1, first: null, lg: null, bars: [] });
    FakeWS.last().close(1012);
    for (let i = 0; i < 300 && FakeWS.all.length < 2; i++) await sleep(20);
    await sleep(100);
    assert.equal(s.file.holders, undefined, 'the copy of the new epoch replaced the old figures');
    FakeWS.last().push(doc);
    await sleep(50);
    assert.equal(s.stage, 'before');
  } finally { s.stop(); }
});

test('the hourly file never replaces figures newer than its own: lg\'s block, then its time (B08)', async () => {
  let refuse = false;
  class Sometimes extends FakeWS { constructor(u) { super(u); if (refuse) setTimeout(() => this.close(), 0); } }
  const file = { ...HOURLY, as_of: '2026-03-31T12:10:00Z', fallback: { at: '2026-03-31T12:10:00Z', launch: LAUNCH, lg: LG({ block: 50, ts: '2026-03-31T12:10:00Z', holders: { count: 4, bands: [] } }),
    lgl: null, lgs: null, tk: { price: 0.3, turnover: 1, ts: T('12:10') }, market: null, first: { trade: '2026-03-31T12:00Z', launch_price: 0.4 } } };
  const { s } = open(file, { WS: Sometimes, state: 'http://r/live/state.json', fetchImpl: async () => ({ ok: false, status: 503 }), polls: 30 });
  try {
    for (let i = 0; i < 40 && !FakeWS.all.length; i++) await sleep(10);
    FakeWS.last().push(snap({ first: { trade: '2026-03-31T12:00Z', launch_price: 0.4 }, bars: [bar('12:00')], lg: LG({ block: 80, ts: '2026-03-31T12:30:00Z' }), tk: { price: 0.5, turnover: 1e6, ts: T('12:30') } }));
    await sleep(300);
    assert.equal(s.file.holders.count, 8);
    refuse = true;
    FakeWS.last().close();
    for (let i = 0; i < 200 && !s.fallbackAt; i++) await sleep(20);
    assert.ok(s.fallbackAt, 'the hourly file is in use');
    assert.equal(s.file.holders.count, 8, 'the older file (block 50) never replaces block 80\'s 8 holders with 4');
    assert.equal(s.file.market.price, 0.5, 'nor its older ticker');
    assert.ok(s.fallbackAt >= '2026-03-31T12:30:00Z', `As of the newest figures shown (${s.fallbackAt})`);
  } finally { s.stop(); }
});

test('the treasury\'s own clock and reader state reach the page (B08, entry 11)', async () => {
  const { s } = open({ as_of: '2026-03-31T11:58:00Z', token: null, treasury: { block: 4, as_of: '2026-03-31T12:00:00Z', day: '2026-03-31', minutes: [], latest: [], today: 0, inflow_24h: 0 }, treasury_daily: { dates: ['2026-03-31'], inflow: [0] } });
  try {
    await sleep(5);
    const ws = FakeWS.last();
    ws.push(snap({ cover: { treasury: 5 }, heads: { treasury: { chain: 'arbitrum', n: 5, ts: T('12:30') / 1000, processed: true } }, src: { treasury: { up: true } } }));
    await sleep(5);
    assert.equal(s.treasuryTs, T('12:30'));
    assert.equal(s.treasuryUp, true);
    ws.push({ t: 'd', seq: 2, ev: [], src: { treasury: { up: false } } });
    await sleep(5);
    assert.equal(s.treasuryUp, false);
  } finally { s.stop(); }
});

test('Latest claims are the ledger\'s own (lgl.claims): a payment to an excluded address is none (B17)', async () => {
  const { s } = open();
  try {
    await sleep(5);
    const ws = FakeWS.last();
    ws.push(snap({ first: { trade: '2026-03-31T12:00Z' }, bars: [bar('12:00')], lg: LG(),
      lgl: { at: 'x', recipients: [], holders: [], claims: [{ ts: '2026-03-31T12:29:00Z', address: A(5).toUpperCase().replace('0X', '0x'), tokens: 8, tx: '0xab' }] } }));
    await sleep(300);
    assert.deepEqual(s.file.claims_latest, [{ ts: '2026-03-31T12:29:00Z', tokens: 8, wallet: A(5), tx: '0xab' }]);
    // a transfer from the distributor (to an excluded address, say) adds nothing: the ledger files claims
    ws.push({ t: 'd', seq: 2, ev: [[2, 'transfer', { block: 101, index: 0, ts: '2026-03-31T12:31:00Z', from: DIST, to: EX, tokens: 15, tx: '0xcd' }]] });
    await sleep(300);
    assert.equal(s.file.claims_latest.length, 1);
    ws.push({ t: 'd', seq: 3, ev: [], lgl: { claims: [{ ts: '2026-03-31T12:32:00Z', address: A(6), tokens: 3, tx: '0xef' }, { ts: '2026-03-31T12:29:00Z', address: A(5), tokens: 8, tx: '0xab' }] } });
    await sleep(300);
    assert.deepEqual(s.file.claims_latest.map(c => c.wallet), [A(6), A(5)]);
  } finally { s.stop(); }
});

test('a ledger-authoritative launch with no dated ledger never turns raw transfers or detached lists into claims', async () => {
  const { s } = open();
  try {
    await sleep(5);
    const ws = FakeWS.last();
    const first = { trade: '2026-03-31T12:00Z' };
    const claims = [{ ts: '2026-03-31T12:29:00Z', address: A(5), tokens: 8, tx: null }];
    const lgl = { claims, recipients: [{ address: A(5), tokens: 8 }], holders: [] };
    const transfer = n => [n, 'transfer', { block: 101 + n, index: 0, ts: claims[0].ts, from: DIST, to: A(5), tokens: 80, tx: null }];
    ws.push(snap({ launch: { ...LAUNCH, claims_source: 'ledger' }, first, lg: null, lgl, events: [transfer(1)] }));
    assert.equal(s.file.claims_latest ?? null, null);
    assert.equal(s.file.top ?? null, null);
    assert.deepEqual(s.ledgerClock(), { at: null, liveUntil: null });
    ws.push({ t: 'd', seq: 2, ev: [], lg: LG(), lgl });
    assert.equal(s.file.claims_latest[0].tokens, 8);
    assert.equal(s.file.top[0].tokens, 8);
    ws.push({ t: 'd', seq: 3, ev: [transfer(3)], lg: null });
    assert.equal(s.file.claims_latest, null);
    assert.equal(s.file.top, null);
    ws.push({ t: 'd', seq: 4, ev: [transfer(4)], lg: { status: 'live', ts: '1970-01-01T00:00:00Z' }, lgl });
    assert.equal(s.file.claims_latest, null);
    assert.deepEqual(s.ledgerClock(), { at: null, liveUntil: null });
  } finally { s.stop(); }
});

test('each day\'s burns from lg.burn.days, never summed from the latest 100 burns; before its first day unknown (B20)', () => {
  const f = { as_of: '2026-03-31T12:00:00Z', daily: { dates: ['2026-03-29', '2026-03-30'], burned: [0, 0], net_buy: [1, 2] } };
  const L = new Ledger(f);
  // 101 burns of one token on 1 Apr: the list holds the latest 100; the day is 101
  const list = Array.from({ length: 100 }, (_, i) => ({ ts: `2026-04-01T10:${String(i % 60).padStart(2, '0')}:00Z`, tokens: 1, tx: `0x${i}` }));
  L.applyLg({ block: 9, ts: '2026-04-01T12:00:00Z', burn: { tokens: 101, share: 0.0001, transfers: 101, list, days: { from: '2026-03-30', tokens: [0, 0, 101] } } });
  assert.deepEqual(f.daily.dates, ['2026-03-29', '2026-03-30', '2026-03-31', '2026-04-01']);
  assert.deepEqual(f.daily.burned, [null, 0, 0, 101], 'before its first day unknown, a 0 inside is 0, the day 101 not 100');
});

test('null is drawn as nothing: net buying before a minute is counted, a burn before the ledger has read (B21)', async () => {
  const { s } = open();
  try {
    await sleep(5);
    const ws = FakeWS.last();
    ws.push(snap({ first: { trade: '2026-03-31T12:00Z' }, bars: [{ ...bar('12:00'), net: 40 }], tk: { price: 0.5, turnover: 1e6, ts: T('12:01'), net_24h: null, buy_24h: null, sell_24h: null, net_from: null, sides: [] } }));
    await sleep(300);
    assert.equal(s.file.market.net_buy_24h, null, 'the relay counts none yet: no figure, never the page\'s own sum or 0');
    assert.equal(s.file.burn, null, 'the token named, the ledger not read: no burn figure');
    ws.push({ t: 'd', seq: 2, ev: [], tk: { price: 0.5, turnover: 1e6, ts: T('12:02'), net_24h: 0, buy_24h: 10, sell_24h: 10, net_from: T('12:00'), sides: ['bybit'] } });
    await sleep(300);
    assert.equal(s.file.market.net_buy_24h, 0, 'an observed 0 is 0');
  } finally { s.stop(); }
});

// relay5 entry 14: the close codes a reader's socket can get, and a reader that never sends.
import { relaySource, relayUrls } from '../site/js/relay.js';
const loc = { protocol: 'https:', host: 'varmonitor.xyz' };

test('4001 reconnects with the current browser session on the same private path', async () => {
  FakeWS.all = [];
  const asked = [];
  const fetchImpl = async u => { asked.push(u); return { ok: true, status: 200, json: async () => snap() }; };
  const urls = relayUrls(loc, true);
  const src = relaySource(urls, {}, {}, { WS: FakeWS, fetchImpl, first: 1e5, quiet: 1e5, polls: 1e5, boot: 50, random: () => 0 });
  try {
    for (let i = 0; i < 40 && !FakeWS.all.length; i++) await sleep(10);
    FakeWS.last().push(snap()); FakeWS.last().close(4001);
    for (let i = 0; i < 100 && FakeWS.all.length < 2; i++) await sleep(10);
    assert.equal(FakeWS.all.length, 2);
    assert.ok(FakeWS.all.every(ws => new URL(ws.url).pathname === '/live/rehearsal/stream'));
    assert.ok(asked.length >= 2 && asked.every(u => new URL(u).pathname === '/live/rehearsal/state.json'));
  } finally { src.stop(); }
  FakeWS.all = [];
  const missing = [];
  const src2 = relaySource(relayUrls(loc, true), {}, { missing: v => missing.push(v) }, { WS: FakeWS, fetchImpl: async () => ({ ok: false, status: 404 }), first: 1e5, quiet: 1e5, polls: 1e5, boot: 50, random: () => 0 });
  try {
    for (let i = 0; i < 40 && !FakeWS.all.length; i++) await sleep(10);
    FakeWS.last().push(snap());
    missing.length = 0;
    FakeWS.last().close(4001);
    for (let i = 0; i < 100 && FakeWS.all.length < 2; i++) await sleep(10);
    assert.deepEqual(missing.slice(0, 1), [true], 'Rehearsal not running (app.js drawAsOf reads `missing`)');
  } finally { src2.stop(); }
});

test('1003 "readers send nothing": the page never sends on its socket, through frames, reconnects and a rehearsal', async () => {
  const sent = [];
  class Quiet extends FakeWS { send(m) { sent.push(m); } }
  for (const urls of [{ stream: 'ws://r/live/stream', state: 'http://r/live/state.json' }, relayUrls(loc, true)]) {
    Quiet.all = FakeWS.all = [];
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => snap({ epoch: 'e1', seq: 1 }) });
    const s = start({ file: { as_of: '2026-03-31T11:58:00Z', token: null }, relay: urls, relayOpts: { WS: Quiet, fetchImpl, first: 1e5, quiet: 1e5, polls: 1e5, boot: 50, random: () => 0 },
      redraw: () => {}, status: () => {} });
    try {
      for (let i = 0; i < 40 && !FakeWS.all.length; i++) await sleep(10);
      const ws = FakeWS.last();
      ws.push(snap({ first: { trade: '2026-03-31T12:00Z' }, bars: [bar('12:00')], lg: LG() }));
      ws.push({ t: 'd', seq: 2, ev: [[2, 'bar', bar('12:01')]] });
      ws.push({ t: 'hb', at: 0, seq: 2 });
      // a reset, a stale resume, a key change, a drop: each reconnects, and none of them sends
      for (const code of [1012, 4000, 4001, 1006]) {
        const n = FakeWS.all.length;
        FakeWS.last().close(code);
        for (let i = 0; i < 400 && FakeWS.all.length === n; i++) await sleep(10);
        assert.ok(FakeWS.all.length > n, `reconnected after ${code}`);
        FakeWS.last().push(snap({ epoch: 'e1', seq: 3 }));
        FakeWS.last().push({ t: 'stale', epoch: 'e2', seq: 9 });
        await sleep(30);
      }
    } finally { s.stop(); }
  }
  assert.deepEqual(sent, [], 'nothing sent');
  const { readFileSync } = await import('node:fs');
  for (const f of ['relay.js', 'varlive.js']) assert.doesNotMatch(readFileSync(new URL(`../site/js/${f}`, import.meta.url), 'utf8'), /\.send\(/, `${f} has no send`);
});

// relay5 round 5 (entries 17 to 23)
test('the page\'s state fields are the reader\'s it was lifted from, and the hub\'s (entry 20)', async () => {
  const { STATE: page } = await import('../site/js/relay.js');
  const { FIELDS } = await import('../relay/reader.js');
  const { STATE: hub } = await import('../relay/hub.js');
  assert.deepEqual(page, FIELDS);
  assert.deepEqual(page, hub);
});

test('null while claims are unknown: no hourly series and no holders\' launch figures; no burn in the late-burn case (entries 17, 18)', async () => {
  const { s } = open();
  try {
    await sleep(5);
    const ws = FakeWS.last();
    ws.push(snap({ first: { trade: '2026-03-31T12:00Z' }, bars: [bar('12:00')], lgs: null,
      lg: LG({ genesis: null, holders: { count: 8, bands: [], at_launch: null, since_launch: null, change_24h: null }, burn: null }) }));
    await sleep(300);
    const f = s.file;
    assert.equal(f.hourly, undefined, 'lgs null: no hourly block, so no claims or holders chart');
    assert.equal(f.holders.count, 8);
    assert.deepEqual([f.holders.at_launch, f.holders.since_launch, f.holders.change_24h], [null, null, null], 'drawn as nothing (no change beside the count)');
    assert.equal(f.burn, null, 'no burn figure');
    assert.ok(!(f.daily.burned || []).some(v => v != null), 'and no day of burns');
  } finally { s.stop(); }
});

test('a claim filed again from stored movements (tx null) is a row without its link; nothing else changes (entry 18)', async () => {
  const { s } = open();
  try {
    await sleep(5);
    FakeWS.last().push(snap({ first: { trade: '2026-03-31T12:00Z' }, bars: [bar('12:00')], lg: LG({ burn: { tokens: 3, share: 0.000003, transfers: 1, list: [{ ts: '2026-03-31T12:10:00Z', tokens: 3, tx: null }], days: { from: '2026-03-31', tokens: [3] } } }),
      lgl: { at: 'x', recipients: [], holders: [], claims: [{ ts: '2026-03-31T12:29:00Z', address: A(5), tokens: 8, tx: null }, { ts: '2026-03-31T12:20:00Z', address: A(6), tokens: 2, tx: '0x' + 'c'.repeat(64) }] } }));
    await sleep(300);
    assert.deepEqual(s.file.claims_latest.map(c => c.tx), [null, '0x' + 'c'.repeat(64)]);
    assert.equal(s.file.burn.tokens, 3);
    assert.deepEqual(s.file.daily.burned.slice(-1), [3]);
    assert.deepEqual(s.file.events.filter(e => e.label === 'First burn').map(e => e.ts), ['2026-03-31T12:10Z'], 'the marker from its time, whatever its transaction');
    // the tape draws a claim's link only from a well-formed transaction (card.js tapes): a null one is plain text
    const { readFileSync } = await import('node:fs');
    assert.match(readFileSync(new URL('../site/js/card.js', import.meta.url), 'utf8'), /t\.wallet && \/\^0x\[0-9a-fA-F\]\{64\}\$\/\.test\(r\.tx \|\| ''\) \? h\('a'/);
  } finally { s.stop(); }
});
