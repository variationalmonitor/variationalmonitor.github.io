// The $VAR page on the relay (spec 36): site/js/relay.js and the engine's relay path in varlive.js. A drop and a resume
// from the page's place, a `gap` (the base read again, nothing on the face), a relay that never answers (the files stay,
// state.json at most every poll, quietly), a launch fact arriving mid-session. No network: a fake socket and a fake fetch
// stand in for the relay, speaking its wire format (relay/hub.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamReader, relaySource, edgePlan, relayUrls } from '../site/js/relay.js';
import { start, placeOf, relayLaunch } from '../site/js/varlive.js';
import { frame } from '../site/js/data.js';
import { CATALOG } from '../site/js/catalog.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const TOKEN = '0x' + 'a'.repeat(40), DIST = '0x' + 'd'.repeat(40);
const A = n => '0x' + String(n).repeat(40).slice(0, 40);

class FakeWS {
  static all = [];
  constructor(url) { this.url = url; this.closed = false; FakeWS.all.push(this); }
  send() {}
  push(m) { if (!this.closed && this.onmessage) this.onmessage({ data: JSON.stringify(m) }); }
  close() { if (this.closed) return; this.closed = true; if (this.onclose) this.onclose(); }
  static last() { return FakeWS.all[FakeWS.all.length - 1]; }
}
const snap = (over = {}) => ({ t: 'snap', v: 1, epoch: 'e1', seq: 0, at: 0, launch: {}, tk: null, bar: null, bars: [], heads: {}, market: null, src: {}, cover: { chain: null, treasury: null }, gap: {}, events: [], more: 0, ...over });
const tr = (seq, block, index, from, to, tokens) => [seq, 'transfer', { block, index, ts: '2026-03-31T12:40:00Z', from, to, tokens, tx: '0x' + String(seq).padStart(64, '0') }];

const base = () => ({
  as_of: '2026-03-31T12:35:00Z', token: { symbol: 'VAR', contract: TOKEN, distributor: DIST, supply: 1e9 }, live: { token: TOKEN, distributor: DIST },
  market: { price: 0.5, first_trade: '2026-03-31T12:30Z', launch_price: 0.5, volume_24h: 1000, volume_label: 'Bybit spot' },
  candles: { m1: { step: 1, ts: ['2026-03-31T12:34Z'], o: [0.5], h: [0.5], l: [0.5], c: [0.5], v: [10] }, m5: { step: 5, ts: [], o: [], h: [], l: [], c: [], v: [] }, h1: { step: 60, ts: [], o: [], h: [], l: [], c: [], v: [] } },
  chain: { block: 100, decimals: 18, burn: '0x000000000000000000000000000000000000dead', exclude: [] },
  genesis: { tokens: 1000, claimed: 0, share: 0, recipients: 0, held: 0, held_share: null, median: null },
  bands: { rows: [0, 1, 2, 3, 4, 5].map(i => ({ label: String(i), recipients: 0, tokens: 0, share: 0 })), median: null, edges: [0, 100, 1000, 10000, 100000, 1000000] },
  did: { at: '2026-03-31T12:35:00Z', rows: ['held', 'locked', 'exchange', 'pool', 'elsewhere'].map(key => ({ key, label: key, tokens: 0, share: 0 })) },
  top: [], claims_latest: [], hourly: { ts: [], claimed_share: [], held_share: [] }, daily: { dates: [], burned: [] },
  burn: { tokens: 0, usd: 0, share: 0, list: [], transfers: 0 },
});
const recipients = () => ({ prefix: 12, rows: {}, distributor: DIST, burn: '0x000000000000000000000000000000000000dead', exclude: [], exchange: [], pools: [], vesting: {} });

test('the reader applies each event once from its place, and resumes with its epoch and seq', () => {
  const got = [];
  const r = new StreamReader({ chain: 100, treasury: '50.3', bar: 1000 }, { event: (k, d) => got.push([k, d.block ?? d.start]) });
  assert.equal(r.url('wss://x/live/stream'), 'wss://x/live/stream?chain=100&treasury=50.3&bar=1000');
  r.frame(snap({ seq: 3, events: [tr(1, 100, 9, A(1), A(2), 1), tr(2, 101, 0, A(1), A(2), 1), [3, 'tin', { block: 50, index: 4, ts: 'x', usd: 1, n: 1, tx: 't' }]], bars: [{ start: 1000 }, { start: 2000 }] }));
  assert.deepEqual(got, [['bar', 2000], ['transfer', 101], ['tin', 50]], 'nothing at or before the base');
  assert.equal(r.url('wss://x/live/stream'), 'wss://x/live/stream?epoch=e1&seq=3&chain=101.0&treasury=50.4&bar=2000');
  r.frame({ t: 'd', seq: 4, ev: [tr(4, 101, 0, A(1), A(2), 1), tr(5, 102, 1, A(1), A(2), 1)] });
  assert.deepEqual(got.slice(3), [['transfer', 102]], 'a repeat is not applied twice');
});

test('the edge\'s copy (spec 49): taken only where it joins with no hole, and resumed from when it does', () => {
  const tin = (seq, block) => [seq, 'tin', { block, index: 0, ts: 'x', usd: 1, n: 1, tx: 't' }];
  // by place: each domain needs an event of its own at or before the reader's place
  const r = new StreamReader({ chain: 100, treasury: 50 });
  const both = edgePlan(r, snap({ seq: 4, events: [tr(1, 99, 0, A(1), A(2), 1), tin(2, 49), tr(3, 101, 0, A(1), A(2), 1), tin(4, 51)] }));
  assert.equal(both.resume, 'edge');
  assert.deepEqual(both.take.map(e => e[0]), [1, 2, 3, 4], 'the reader\'s own apply drops what it holds');
  const noTre = edgePlan(r, snap({ seq: 2, events: [tr(1, 99, 0, A(1), A(2), 1), tr(2, 101, 0, A(1), A(2), 1)] }));
  assert.equal(noTre.resume, null, 'no treasury event in the copy: nothing shows none was missed, a snapshot is built');
  assert.deepEqual(noTre.take.map(e => e[0]), [1, 2], 'the chain\'s events still join');
  // the token's transfers are read for Latest claims only: taken from the copy on whatever the place, and where the copy
  // does not show the place joins, the claims held are dropped (`chainFrom`)
  const hole = edgePlan(r, snap({ events: [tr(1, 105, 0, A(1), A(2), 1), tin(2, 49)] }));
  assert.equal(hole.resume, 'edge', 'a first transfer after the place no longer holds a resume back');
  assert.equal(hole.chainFrom, true);
  const first = edgePlan(new StreamReader({ treasury: 50 }), snap({ events: [tin(1, 49), tr(2, 105, 0, A(1), A(2), 1)] }));
  assert.deepEqual([first.resume, first.chainFrom, first.take.map(e => e[0])], ['edge', false, [1, 2]], 'a first load with no chain place resumes from the copy');
  assert.equal(edgePlan(new StreamReader({}), snap({ events: [tin(1, 49)] })).resume, null, 'no treasury place: the last treasury payments come in a snapshot');
  // the same epoch: exact by sequence
  const s1 = new StreamReader({ chain: 100 }); s1.frame(snap({ seq: 7, ver: 3 }));
  const by = edgePlan(s1, snap({ seq: 9, ver: 5, events: [tr(7, 101, 0, A(1), A(2), 1), tr(8, 102, 0, A(1), A(2), 1), tr(9, 103, 0, A(1), A(2), 1)] }));
  assert.equal(by.resume, 'edge'); assert.deepEqual(by.take.map(e => e[0]), [8, 9]);
  assert.equal(edgePlan(s1, snap({ seq: 200, ver: 9, events: [tr(150, 300, 0, A(1), A(2), 1)] })).resume, 'own', 'away longer than the copy holds: from its own seq');
  assert.deepEqual(edgePlan(s1, snap({ seq: 6, ver: 2 })), { state: false, take: [], resume: 'own' }, 'an older copy changes nothing');
  // the address: the copy's epoch, seq and version with snap=edge
  s1.edge = true;
  assert.match(s1.url('wss://x/live/stream'), /\?epoch=e1&seq=7&snap=edge&ver=3&chain=100/);
  assert.deepEqual(relayUrls({ protocol: 'https:', host: 'varmonitor.xyz' }), { stream: 'wss://varmonitor.xyz/live/stream', state: 'https://varmonitor.xyz/live/state.json', rehearsal: false });
});

test('a drop and a resume: the page carries on from its place, and every transfer counts once', async () => {
  FakeWS.all = [];
  const f = base(), s = start({ file: f, recipients: recipients(), relay: { stream: 'ws://r/live/stream', state: 'http://r/live/state.json' },
    relayOpts: { WS: FakeWS, fetchImpl: async () => ({ ok: false }), first: 200, quiet: 400, polls: 50, random: () => 0.3 }, redraw: () => {}, status: () => {} });
  await sleep(5);
  const ws1 = FakeWS.last();
  assert.match(ws1.url, /\?chain=100&bar=\d+$/);
  ws1.push(snap({ seq: 1, events: [tr(1, 101, 0, DIST, A(5), 10)] }));
  assert.deepEqual(f.claims_latest.map(r => r.wallet), [A(5)], 'a claim reaches Latest claims (the figures are the relay ledger\'s)');
  assert.ok(s.on, 'Live once the relay greets');
  ws1.close();
  assert.ok(!s.on, 'As of while the socket is down');
  // the first try again within 0 to 5 s (here 1.5 s), from the place it holds
  for (let i = 0; i < 100 && FakeWS.last() === ws1; i++) await sleep(25);
  const ws2 = FakeWS.last();
  assert.notEqual(ws2, ws1);
  assert.match(ws2.url, /epoch=e1&seq=1&chain=101\.0/);
  ws2.push({ t: 'resume', epoch: 'e1', from: 1, seq: 3 });
  ws2.push({ t: 'd', seq: 3, ev: [tr(1, 101, 0, DIST, A(5), 10), tr(2, 102, 0, DIST, A(6), 20), tr(3, 102, 1, DIST, A(7), 30)] });
  assert.deepEqual(f.claims_latest.map(r => r.wallet), [A(7), A(6), A(5)], 'every claim once, the resumed one not twice');
  s.stop();
});

test('a relay that never answers: the files stay with As of, it is tried again quietly, state.json is read in its place', async () => {
  FakeWS.all = [];
  const f = base(), asks = [];
  const fetchImpl = async url => { asks.push(url); return { ok: true, json: async () => snap({ seq: 2, tk: { price: 0.61, turnover: 5000, ts: Date.parse('2026-03-31T12:41:00Z'), venues: { bybit: [0.61, 5000] } }, events: [tr(1, 99, 0, A(1), A(2), 1), tr(2, 101, 0, DIST, A(3), 9)] }) }; };
  const s = start({ file: f, recipients: recipients(), relay: { stream: 'ws://r/live/stream', state: 'http://r/live/state.json' },
    relayOpts: { WS: FakeWS, fetchImpl, first: 30, quiet: 400, polls: 40, random: () => 0.3 }, redraw: () => {}, status: () => {} });
  await sleep(2200);
  assert.ok(FakeWS.all.length >= 2, 'tried again');
  assert.ok(!s.on, 'never Live without a socket');
  assert.ok(asks.length >= 1 && asks.every(u => u === 'http://r/live/state.json'));
  assert.equal(f.market.price, 0.61, 'the snapshot over HTTP moves the price');
  assert.deepEqual(f.claims_latest.map(r => r.wallet), [A(3)], 'and its events past the place, where they join it');
  s.stop();
});

test('a launch fact arriving mid-session switches the page on with no push: time and venue, the first trade, the token', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-10T12:10:00Z'));
  FakeWS.all = [];
  const stages = [];
  const s = start({ file: { as_of: '2026-12-09T00:00:00Z', token: null }, relay: { stream: 'ws://r/live/stream', state: 'http://r/s' },
    relayOpts: { WS: FakeWS, fetchImpl: async () => ({ ok: false }), first: 200, quiet: 400, polls: 50, random: () => 0.3 }, redraw: () => {}, status: () => {}, onStage: st => stages.push(st) });
  assert.ok(s, 'a page with no launch facts still reads the relay, to hear them');
  await sleep(5);
  const ws = FakeWS.last();
  assert.equal(ws.url, 'ws://r/live/stream', 'no base: no place');
  ws.push(snap({ seq: 0 }));
  ws.push({ t: 'd', seq: 1, ev: [[1, 'bar', { start: Date.parse('2026-12-10T12:00Z'), o: 1, h: 1, l: 1, c: 1, v: 5, closed: true }]] });
  assert.deepEqual(stages, [], 'a candle before any launch fact is nothing');
  ws.push({ t: 'd', seq: 1, ev: [], launch: { at: '2026-12-10T12:00Z', venues: [{ venue: 'bybit', symbol: 'VARUSDT' }], chain: null, token: null, burn: [] } });
  ws.push({ t: 'd', seq: 2, ev: [[2, 'bar', { start: Date.parse('2026-12-10T12:01Z'), o: 1, h: 1.1, l: 0.9, c: 1.05, v: 5000, closed: true }]], tk: { price: 1.05, turnover: 5000, ts: Date.parse('2026-12-10T12:01:59Z'), venues: { bybit: [1.05, 4000], upbit: [1.05, 1000] } } });
  assert.deepEqual(stages, ['trading']);
  assert.equal(s.file.market.first_trade, '2026-12-10T12:01Z');
  assert.equal(s.file.market.volume_label, 'Spot, 2 exchanges');
  ws.push({ t: 'd', seq: 2, ev: [], launch: { at: '2026-12-10T12:00Z', venues: [{ venue: 'bybit', symbol: 'VARUSDT' }], chain: 'ethereum', token: TOKEN, burn: [] } });
  assert.equal(s.file.token.contract, TOKEN, 'the token named from the relay\'s facts');
  assert.equal(s.file.genesis, undefined, 'no token figure until the relay\'s ledger sends one');
  s.stop();
});

test('the base\'s place, and the relay\'s facts read as the launch file names them', () => {
  const p = placeOf({ ...base(), treasury: { block: 77 } });
  assert.deepEqual(p, { chain: 100, treasury: 77, bar: Date.parse('2026-03-31T12:34Z') });
  assert.deepEqual(placeOf({ place: { chain: '100.5', treasury: '7.1', bar: 9 } }), { chain: '100.5', treasury: '7.1', bar: 9 });
  const l = relayLaunch({ at: '2026-12-10T12:00Z', venues: [{ venue: 'bybit', symbol: 'VARUSDT' }], chain: 'ethereum', token: TOKEN, distributor: DIST, burn: ['0x000000000000000000000000000000000000dead'], decimals: 18, from_block: 5 });
  assert.equal(l.chain.name, 'ethereum');
  assert.equal(l.chain.explorer, 'https://etherscan.io');
  assert.equal(l.burn, '0x000000000000000000000000000000000000dead');
  assert.equal(l.from_block, 5);
});

// relay2 (the coordinator, 4 Dec 2026): Net buy volume reads the relay's own fields. The bars' `net` (forming and
// closed, each minute counted once) moves the chart; the ticker's `net_24h` the tile, with the base's minutes before
// the relay's first (`net_from`); the label counts the exchanges whose side is proven (`sides`: MEXC reports none).
test('net buy volume from the relay: the bars move the chart once a minute, the ticker the tile and its label', async () => {
  FakeWS.all = [];
  const f = base();
  const m0 = Date.parse('2026-03-31T12:34Z');
  f.market.net_minutes = [[m0 / 1000 - 60, 500]];           // 12:33 in the base, before the relay's first minute
  f.candles.m1.n = [0]; f.hourly = { ts: ['2026-03-31T12:00Z'], claimed_share: [0], held_share: [0], net_buy: [500] }; f.daily = { dates: ['2026-03-31'], burned: [0], net_buy: [500] };
  const s = start({ file: f, recipients: recipients(), relay: { stream: 'ws://r/live/stream', state: 'http://r/live/state.json' },
    relayOpts: { WS: FakeWS, fetchImpl: async () => ({ ok: false }), first: 200, quiet: 400, polls: 50, random: () => 0.3 }, redraw: () => {}, status: () => {} });
  await sleep(5);
  const ws = FakeWS.last(), m1 = m0 + 60e3;
  ws.push(snap({ seq: 0, bar: { start: m1, o: 0.5, h: 0.5, l: 0.5, c: 0.5, v: 20, closed: false, buy: 300, sell: 100, net: 200, sides: 2, gaps: 0 } }));
  assert.equal(f.candles.m1.n[f.candles.m1.n.length - 1], 200, 'the forming minute\'s net on its bar');
  ws.push({ t: 'd', seq: 0, ev: [], bar: { start: m1, o: 0.5, h: 0.5, l: 0.5, c: 0.5, v: 30, closed: false, buy: 400, sell: 100, net: 300, sides: 2, gaps: 0 } });
  assert.equal(f.candles.m1.n[f.candles.m1.n.length - 1], 300, 'a later push of the same minute replaces it, not adds');
  ws.push({ t: 'd', seq: 1, ev: [[1, 'bar', { start: m1, o: 0.5, h: 0.5, l: 0.5, c: 0.5, v: 35, closed: true, buy: 450, sell: 100, net: 350, sides: 2, gaps: 0 }]] });
  assert.equal(f.candles.m1.n[f.candles.m1.n.length - 1], 350, 'closed: the minute\'s whole net, once');
  assert.equal(f.hourly.net_buy[f.hourly.net_buy.length - 1], 850, 'the hour: the base\'s 500 and the relay\'s minute');
  ws.push({ t: 'd', seq: 1, ev: [], tk: { price: 0.5, turnover: 1000, ts: m1 + 61e3, ref: 'bybit:EDGEUSDT', venues: { 'bybit:EDGEUSDT': [0.5, 900], 'mexc:EDGEUSDT': [0.5, 100] },
    net_24h: 350, buy_24h: 450, sell_24h: 100, net_from: m1, sides: ['bybit:EDGEUSDT'], side_gaps_24h: 0 } });
  assert.equal(f.market.net_buy_24h, 850, 'the relay\'s 24 hours and the base\'s minute before its first');
  assert.equal(f.market.net_label, 'Bybit spot', 'MEXC reports no sides: only Bybit is counted');
  s.stop();
});

// Spec 48 (the relay keeps the ledger): the page shows exactly what `lg`, `lgl` and `lgs` carry and nothing else moves
// a token figure; a `d` frame merges the parts it names (the series by its tail); a part sent as null is missing data.
test('the relay\'s ledger: the page shows exactly what lg, lgl and lgs carry, and its own ledger is silent', async () => {
  const { gunzipSync } = await import('node:zlib');
  const { readFileSync } = await import('node:fs');
  const fx = JSON.parse(gunzipSync(readFileSync(new URL('./fixtures/var_agree.json.gz', import.meta.url))));
  const B = fx.base_b, pick = o => JSON.parse(JSON.stringify(o));
  FakeWS.all = [];
  const f = base();
  f.burn = { tokens: 0, usd: 0, share: 0, list: [], transfers: 0 };
  f.hourly = { ts: ['2026-03-31T12:00Z'], claimed_share: [0.7], held_share: [0.6], net_buy: [5] };
  const s = start({ file: f, recipients: recipients(), relay: { stream: 'ws://r/live/stream', state: 'http://r/live/state.json' },
    relayOpts: { WS: FakeWS, fetchImpl: async () => ({ ok: false }), first: 200, quiet: 400, polls: 50, random: () => 0.3 }, redraw: () => {}, status: () => {} });
  await sleep(5);
  try {
    const ws = FakeWS.last();
    const holders = { count: 28697, bands: [{ label: 'Up to 1', holders: 10, tokens: 3.5, share: 0.000001 }], change_24h: 120, since_launch: 900, at_launch: 16159, wallets_top: { share: 0.0468, change_7d: null } };
    const lg = { block: 24779000, ts: '2026-03-31T13:05:00Z', genesis: B.genesis, did: B.did, bands: B.bands, holders,
      burn: { tokens: 1000, usd: 600, share: 0.000001, last_24h: 1000, per_hour: 41.67, per_day: 1000, spent_24h: null, transfers: 1, from: [], treasury: null, list: [{ ts: '2026-03-31T13:00:00Z', tokens: 1000, tx: '0x01' }] } };
    const lgl = { at: '2026-03-31T13:05:00Z', recipients: B.top.slice(0, 3), holders: [{ address: A(9), balance: 5e6, share: 0.005, change_7d: null, what: 'Vesting contract' }] };
    const lgs = { ts: ['2026-03-31T12:00Z', '2026-03-31T13:00Z'], claimed_share: [0.72, 0.73], held_share: [0.65, 0.64], holders: [16000, 16500], joined: [800, 900], left: [300, 400] };
    ws.push(snap({ seq: 0, lg, lgl, lgs }));
    assert.deepEqual(pick(f.genesis), pick(B.genesis), 'genesis, every figure, as lg carries it');
    assert.deepEqual(pick(f.did), pick(B.did));
    assert.deepEqual(pick(f.bands), pick(B.bands));
    assert.deepEqual(pick({ count: f.holders.count, change_24h: f.holders.change_24h, wallets_top: f.holders.wallets_top }), { count: 28697, change_24h: 120, wallets_top: { share: 0.0468, change_7d: null } });
    assert.deepEqual(pick(f.top), pick(B.top.slice(0, 3)), 'the largest recipients, from lgl');
    assert.equal(f.holders.top[0].address, A(9), 'the largest holders, from lgl');
    assert.deepEqual(f.hourly.ts, ['2026-03-31T12:00Z', '2026-03-31T13:00Z']);
    assert.deepEqual(f.hourly.holders, [16000, 16500]);
    assert.deepEqual(f.hourly.net_buy, [5, null], 'the market line stays the page\'s');
    assert.equal(f.burn.tokens, 1000);
    // the page's own ledger moves nothing: a claim reaches Latest claims only, a burn nothing
    const before = pick({ genesis: f.genesis, did: f.did, bands: f.bands, top: f.top, burn: f.burn });
    ws.push({ t: 'd', seq: 1, ev: [tr(1, 24779001, 0, DIST, A(5), 10), tr(2, 24779001, 1, A(5), '0x000000000000000000000000000000000000dead', 5)] });
    assert.deepEqual(pick({ genesis: f.genesis, did: f.did, bands: f.bands, top: f.top, burn: f.burn }), before, 'one source a card');
    assert.equal(f.claims_latest[0].wallet, A(5), 'Latest claims keeps reading the events');
    // by part, by tail, and a part sent as null
    ws.push({ t: 'd', seq: 2, ev: [], lg: { genesis: { ...B.genesis, claimed: B.genesis.claimed + 10 }, did: null }, lgs: { at: 1, holders: [16600], joined: [950], left: [420] } });
    assert.equal(f.genesis.claimed, B.genesis.claimed + 10);
    assert.equal(f.did, null, 'a part the relay cannot give is missing, never a zero');
    assert.deepEqual(pick(f.bands), pick(B.bands), 'a part not named stays');
    assert.deepEqual(f.hourly.holders, [16000, 16600], 'the series by its tail');
  } finally { s.stop(); }
});

test('the relay\'s ledger state reaches the header: behind, a rebuild or stopped is As of the figures\' time', async () => {
  FakeWS.all = [];
  const f = base();
  let told = 0;
  const s = start({ file: f, recipients: recipients(), relay: { stream: 'ws://r/live/stream', state: 'http://r/live/state.json' },
    relayOpts: { WS: FakeWS, fetchImpl: async () => ({ ok: false }), first: 200, quiet: 400, polls: 50, random: () => 0.3 }, redraw: () => {}, status: () => { told++; } });
  await sleep(5);
  try {
    const ws = FakeWS.last();
    ws.push(snap({ seq: 0, lg: { block: 1, ts: '2026-03-31T05:48:47Z', status: 'behind', note: 'rebuilding', genesis: null } }));
    assert.deepEqual(s.ledger, { status: 'behind', ts: '2026-03-31T05:48:47Z', note: 'rebuilding' });
    const before = told;
    ws.push({ t: 'd', seq: 1, ev: [], lg: { status: 'live', ts: '2026-03-31T12:35:00Z' } });
    assert.equal(s.ledger.status, 'live');
    assert.ok(told > before, 'the header is told');
    assert.equal(f.genesis, null, 'a part the ledger cannot give yet is missing');
  } finally { s.stop(); }
});

test('a connected ledger loses its live badge after 36 seconds and a recorded replay keeps its own clock', async () => {
  const ts = '2026-12-06T04:00:00Z', at = Date.parse(ts);
  for (const market of [false, true]) {
    const s = start({ file: base(), relay: { stream: 'ws://r/live/stream', state: null },
      relayOpts: { WS: FakeWS, fetchImpl: null, first: 1000, quiet: 1000, market }, redraw() {}, status() {} });
    try {
      await sleep(5);
      const ws = FakeWS.last();
      const lg = { status: 'live', ts, holders: { count: 100 } };
      ws.push(snap({ seq: 0, lg }));
      assert.deepEqual(s.ledgerClock(at + 1000), { at: ts, liveUntil: market ? Infinity : at + 36000 });
      ws.push({ t: 'd', seq: 1, ev: [] });
      const late = at + 36001;
      assert.equal(s.on, true, 'the transport remains up');
      assert.equal(s.ledgerClock(late).liveUntil >= late, market);
      assert.equal(s.ledgerClock(late).at, ts);
      ws.push({ t: 'd', seq: 2, ev: [], lg: { status: 'behind' } });
      assert.deepEqual(s.ledgerClock(late), { at: ts, liveUntil: null });
      ws.push({ t: 'd', seq: 3, ev: [], lg: { status: null } });
      assert.deepEqual(s.ledgerClock(at + 1000), { at: ts, liveUntil: null });
      ws.push({ t: 'd', seq: 4, ev: [], lg: { status: 'live', ts: null } });
      assert.deepEqual(s.ledgerClock(late), { at: null, liveUntil: null });
      ws.push({ t: 'd', seq: 5, ev: [], lg: null });
      assert.deepEqual(s.ledgerClock(late), { at: null, liveUntil: null });
    } finally { s.stop(); }
  }
});

// The dress rehearsal (4 Dec 2026): between the first trade and the token's facts, Genesis Distribution and Holders
// were blank pages. Each is live once one of its cards has a figure; until then it waits (Not Live, its home's page).
test('the dress rehearsal: a page waits for its own figures, the pair is the token\'s, an unknown burn is no zero', async () => {
  const { CATALOG, PAGES, pageReady } = await import('../site/js/catalog.js');
  const { seed, named, readLaunch, tokenSymbol } = await import('../site/js/launch.js');
  const { Ledger, byExchange } = await import('../site/js/varlive.js');
  const page = id => PAGES.find(p => p.id === id);
  const L0 = readLaunch({ at: '2026-12-04T13:00Z', venues: [{ venue: 'upbit', symbol: 'KRW-HYPE' }, { venue: 'bybit', symbol: 'HYPEUSDT' }, { venue: 'hyperliquid', symbol: '@107' }] });
  const doc = seed(L0, null, null);
  // item 1: with no token facts every token part is missing: both pages wait; Price and Buyback and Burn do not
  for (const id of ['token/var/genesis', 'token/var/holders']) assert.equal(pageReady(page(id), doc), false, id);
  for (const id of ['token/var', 'token/var/buyback']) assert.equal(pageReady(page(id), doc), true, id);
  const L = new Ledger(doc, null);
  L.applyLg({ block: 1, ts: '2026-12-04T13:05:00Z', genesis: null, did: null, bands: null, holders: { count: 12, bands: [] }, burn: null });
  assert.equal(pageReady(page('token/var/genesis'), doc), false, 'genesis null: still waiting');
  assert.equal(pageReady(page('token/var/holders'), doc), true, 'a holders figure: live');
  // item 5: an unknown burn is absent, not zero; nothing burned is a known zero only once the ledger says so (audit B21,
  // round 2: the token's address alone used to seed 0 and 0.0% of supply before the ledger had read anything)
  assert.equal(doc.burn, null, 'no token, no lg.burn: nothing drawn');
  const d2 = seed(L0, null, null);
  d2.token = { symbol: 'VAR' };
  named(d2, { ...L0, token: '0x' + 'a'.repeat(40), venues: L0.venues }, false);
  assert.equal(d2.burn, null, 'the token known, the ledger not read yet: no burn figure');
  new Ledger(d2, null).applyLg({ block: 2, ts: '2026-12-04T13:06:00Z', burn: { tokens: 0, share: 0, list: [], transfers: 0, days: { from: '2026-12-04', tokens: [0] } } });
  assert.equal(d2.burn.tokens, 0, 'the ledger read, nothing burned: 0');
  // item 2: the base is the token's symbol at every venue
  assert.equal(tokenSymbol(L0.venues), 'HYPE');
  const rows = byExchange({ 'upbit:KRW-HYPE': { venue: 'upbit', symbol: 'KRW-HYPE', quote: 'KRW', price_usd: 30, volume_24h_usd: 9 },
    'hyperliquid:@107': { venue: 'hyperliquid', symbol: '@107', quote: 'USDC', price_usd: 30, volume_24h_usd: 5 },
    'bithumb:KRW-HYPE': { venue: 'bithumb', symbol: 'KRW-HYPE', quote: 'KRW', price_usd: 30, volume_24h_usd: 3 } }, null, null, 'HYPE');
  assert.deepEqual(rows.map(r => r.pair), ['HYPE/KRW', 'HYPE/USDC', 'HYPE/KRW']);
  // item 4: one form for the 24 hours of volume
  const col = CATALOG.find(c => c.id === 'var.venues').columns.find(c => c.field === 'volume_24h');
  assert.equal(col.label, CATALOG.find(c => c.id === 'var.t_volume').title);
  // item 3: on a phone the share's bar gives way and its figure stays
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync(new URL('../site/css/components.css', import.meta.url), 'utf8'), /@media \(max-width: 480px\) \{ \.cell-share \.cell-bar \{ display: none; \} \}/);
});

// Spec 48's fallback: the hourly copy of the relay's figures (var_live.json once the token trades) is shown only when
// neither the socket nor the snapshot answers, As of its time; the relay's own figures replace it when it answers.
test('the hourly fallback: only when the socket and the snapshot both fail, As of its time, until the relay answers', async () => {
  const { readFileSync } = await import('node:fs');
  const st = JSON.parse(readFileSync(new URL('./fixtures/relay_state.json', import.meta.url), 'utf8'));
  const fb = { as_of: st.lg.ts, token: { contract: st.launch.token }, fallback: { at: st.lg.ts, lg: st.lg, lgl: st.lgl, lgs: st.lgs, tk: { price: 0.61, turnover: 5000, ts: Date.parse(st.lg.ts), venues: { 'bybit:EDGEUSDT': [0.61, 5000] }, ref: 'bybit:EDGEUSDT' }, market: null, launch: st.launch } };
  FakeWS.all = [];
  let ok = false;
  const s = start({ file: JSON.parse(JSON.stringify(fb)), relay: { stream: 'ws://r/live/stream', state: 'http://r/live/state.json' },
    relayOpts: { WS: FakeWS, fetchImpl: async () => (ok ? { ok: true, status: 200, json: async () => snap({ seq: 1 }) } : { ok: false, status: 503 }), first: 400, quiet: 800, polls: 40, random: () => 0.3 },
    redraw: () => {}, status: () => {} });
  try {
    assert.equal(s.fallbackAt, undefined, 'not used while the relay may still answer');
    assert.equal(s.file.genesis, undefined);
    await sleep(3300);                                    // two sockets failed, then the snapshot
    assert.equal(s.fallbackAt, fb.as_of, 'As of the copy\'s time');
    assert.equal(s.stage, 'trading');
    assert.deepEqual(JSON.parse(JSON.stringify(s.file.genesis)), JSON.parse(JSON.stringify(st.lg.genesis)), 'the copy\'s figures');
    assert.equal(s.file.market.price, 0.61);
    assert.ok(!s.on, 'never Live');
    // the relay answers: its own figures from then on, Live (on the next socket it opens)
    const n = FakeWS.all.length;
    for (let i = 0; i < 120 && FakeWS.all.length === n; i++) await sleep(50);
    const ws = FakeWS.last();
    ws.push(snap({ seq: 2, lg: { ...st.lg, genesis: { ...st.lg.genesis, recipients: st.lg.genesis.recipients + 1 }, status: 'live' } }));
    assert.equal(s.fallbackAt, null);
    assert.ok(s.on);
    assert.equal(s.file.genesis.recipients, st.lg.genesis.recipients + 1);
  } finally { s.stop(); }
});

// Spec 49: every (re)connect reads the edge's copy first and resumes from it; `stale` reads it again; the back-off is
// jittered; a socket refused (past the relay's 20,000 readers) leaves the page reading the copy every `polls` ms.
test('reconnects from the edge: the copy first, snap=edge with its epoch, seq and version, stale read again, jittered back-off', async () => {
  FakeWS.all = [];
  const order = [];
  const tin = (seq, block) => [seq, 'tin', { block, index: 0, ts: 'x', usd: 1, n: 1, tx: 't' }];
  let doc = snap({ epoch: 'e1', seq: 5, ver: 9, events: [tin(4, 49), tr(5, 99, 0, A(1), A(2), 1)] });
  const fetchImpl = async u => { order.push('state'); return { ok: true, status: 200, json: async () => doc }; };
  class WS extends FakeWS { constructor(u) { super(u); order.push('socket'); } }
  const realSet = globalThis.setTimeout;
  const src = relaySource({ stream: 'ws://r/live/stream', state: 'http://r/live/state.json' }, { chain: 100, treasury: 50 }, {},
    { WS, fetchImpl, first: 100, quiet: 400, polls: 60, random: () => 0.5 });
  try {
    await sleep(10);
    assert.deepEqual(order, ['state', 'socket'], 'the copy before the socket');
    assert.match(FakeWS.last().url, /\?epoch=e1&seq=5&snap=edge&ver=9&chain=100&treasury=50/, 'resumed from the copy');
    // a new epoch after a deploy: told stale, the copy is read again and the socket opened from it
    doc = snap({ epoch: 'e2', seq: 6, ver: 1, events: [tin(5, 49), tr(6, 99, 0, A(1), A(2), 1)] });
    FakeWS.last().push({ t: 'stale', epoch: 'e2', seq: 6 });
    for (let i = 0; i < 80 && order.length < 4; i++) await sleep(25);
    assert.deepEqual(order.slice(2), ['state', 'socket']);
    assert.match(FakeWS.last().url, /\?epoch=e2&seq=6&snap=edge&ver=1/);
    // relay4: a reader told stale is closed with 4000, its frame possibly unseen: the copy again, then the socket from it
    doc = snap({ epoch: 'e3', seq: 7, ver: 2, events: [tin(6, 49), tr(7, 99, 0, A(1), A(2), 1)] });
    const was = FakeWS.last(), before = order.length;
    was.closed = true; was.onclose({ code: 4000, reason: 'stale' });
    for (let i = 0; i < 80 && order.length < before + 2; i++) await sleep(25);
    assert.deepEqual(order.slice(before), ['state', 'socket'], 'closed with 4000: the copy read again, then the socket');
    assert.match(FakeWS.last().url, /\?epoch=e3&seq=7&snap=edge&ver=2/);
    // refused (a 503 is a socket that closes at once): the copy is read every `polls` ms meanwhile, never an error
    const n = order.filter(x => x === 'state').length;
    FakeWS.last().close();
    await sleep(2600 + 2200);                            // first try again 2.5 s, the second 2 s later
    const states = order.filter(x => x === 'state').length - n;
    assert.ok(states >= 3, `the copy read while refused (${states})`);
  } finally { src.stop(); }
  // the back-off's numbers, from the source itself: the first try in 0 to 5 s, then 2 s doubling to 60 s, each by plus or
  // minus half (random 0 is the low end, 1 the high)
  const seen = [], rs = [0, 1, 0, 1, 0.5, 0.5, 0.5, 0.5];
  let k = 0;
  class Refused extends FakeWS { constructor(u) { super(u); realSet(() => this.close(), 0); } }
  let eighth, deadline;
  const scheduled = new Promise((resolve, reject) => {
    eighth = resolve;
    deadline = realSet(() => reject(new Error('eight reconnect delays were not scheduled')), 5000);
  });
  globalThis.setTimeout = (fn, ms, ...a) => {
    if (ms !== 100000) {
      seen.push(ms);
      if (seen.length === 8) eighth();
    }
    return realSet(fn, 0, ...a);
  };
  let s2;
  try {
    s2 = relaySource({ stream: 'ws://r/live/stream' }, {}, {}, { WS: Refused, fetchImpl: null, first: 100000, quiet: 100000, polls: 100000, random: () => rs[k++ % rs.length] });
    await scheduled;
  } finally { clearTimeout(deadline); globalThis.setTimeout = realSet; if (s2) s2.stop(); }
  assert.deepEqual(seen.slice(0, 8), [0, 3000, 2000, 12000, 16000, 32000, 60000, 60000]);
});

// relay4's review: relay3 dated some treasury payments 1970 (a zero block time from Arbitrum endpoints); the page never
// draws or sums an event dated before 2020, counts it in a console note. The burn carries tokens only (relay4 at 10022fb
// took its dollar value off the wire: nothing drew it).
test('an event dated before 2020 is ignored and counted; the burn is its tokens', async () => {
  FakeWS.all = [];
  const f = base();
  f.treasury = { block: 50, as_of: '2026-03-31T12:35:00Z', day: '2026-03-31', today: 0, inflow_24h: 0, latest: [{ ts: '1970-01-01T00:00:00Z', usd: 9, tx: '0xold' }] };
  f.treasury_daily = { dates: ['2026-03-31'], inflow: [0] };
  const notes = [], info = console.info;
  console.info = m => notes.push(String(m));
  const s = start({ file: f, recipients: recipients(), relay: { stream: 'ws://r/live/stream', state: 'http://r/live/state.json' },
    relayOpts: { WS: FakeWS, fetchImpl: async () => ({ ok: false }), first: 200, quiet: 400, polls: 50, random: () => 0.3 }, redraw: () => {}, status: () => {} });
  try {
    assert.deepEqual(f.treasury.latest, [], 'the base\'s 1970 row is not listed');
    await sleep(5);
    const tin = (seq, ts, usd, tx) => [seq, 'tin', { block: 50 + seq, index: 0, ts, usd, n: 1, tx }];
    FakeWS.last().push(snap({ seq: 3, cover: { treasury: 51 }, events: [tin(1, '1970-01-01T00:00:00Z', 160.58, '0xa'), tin(2, '2026-03-31T12:40:00Z', 10, '0xb'), tin(3, '1970-01-01T00:00:00Z', 1, '0xc')],
      lg: { block: 101, ts: '2026-03-31T12:40:00Z', status: 'live', burn: { tokens: 500, share: 0.0000005, transfers: 1, list: [{ ts: '2026-03-31T12:39:00Z', tokens: 500, tx: '0xd' }, { ts: '1970-01-01T00:00:00Z', tokens: 1, tx: '0xe' }] } } }));
    assert.equal(s.early, 2, 'two counted');
    assert.deepEqual(f.treasury.latest.map(r => r.tx), ['0xb'], 'never listed under 1 Jan 1970');
    assert.equal(f.treasury.inflow_24h, 10, 'nor summed');
    assert.match(notes.join('\n'), /2 events dated before 2020 ignored|1 event dated before 2020 ignored/);
    assert.equal(f.burn.tokens, 500);
    assert.equal('usd' in f.burn, false, 'no dollar figure: the relay sends none');
    assert.deepEqual(f.burn.list.map(r => r.tx), ['0xd']);
  } finally { console.info = info; s.stop(); }
});

// A first load resumes from the copy it has just read (snap=edge with the copy's epoch, seq and version): no snapshot is
// built for it when the copy joins its treasury place. Its Latest claims are the copy's, never older claims with a hole.
test('a first load resumes from the copy; claims it cannot join are dropped; its chain place never asks for history', async () => {
  FakeWS.all = [];
  const tin = (seq, block) => [seq, 'tin', { block, index: 0, ts: '2026-03-31T12:39:00Z', usd: 1, n: 1, tx: '0xt' + seq }];
  const f = base();
  f.claims_latest = [{ ts: '2026-03-31T12:00:00Z', tokens: 1, wallet: A(9), tx: null }];
  f.treasury = { as_of: '2026-03-31T12:35:00Z', day: '2026-03-31', today: 0, inflow_24h: 0, block: 50, latest: [] };
  f.treasury_daily = { dates: ['2026-03-31'], inflow: [0] };
  const doc = snap({ epoch: 'e7', seq: 12, ver: 4, heads: { chain: { chain: 'ethereum', n: 300, ts: 1 } }, events: [tin(10, 49), tr(11, 250, 0, DIST, A(5), 10), tr(12, 251, 0, A(1), A(2), 1)] });
  const s = start({ file: f, recipients: recipients(), relay: { stream: 'ws://r/live/stream', state: 'http://r/live/state.json' },
    relayOpts: { WS: FakeWS, fetchImpl: async () => ({ ok: true, status: 200, json: async () => doc }), first: 200, quiet: 400, polls: 50, random: () => 0.3 }, redraw: () => {}, status: () => {} });
  try {
    await sleep(10);
    const url = FakeWS.last().url;
    assert.match(url, /\?epoch=e7&seq=12&snap=edge&ver=4/, 'resumed from the copy, nothing built');
    assert.match(url, /chain=300&/, 'the chain place moved to the head: no transfer history asked for');
    assert.deepEqual(f.claims_latest.map(r => r.wallet), [A(5)], 'the base\'s claim (before a hole) dropped, the copy\'s kept');
  } finally { s.stop(); }
  // with no claim of its own and no chain event in the copy: the head, so a snapshot built for it carries no transfers
  FakeWS.all = [];
  const r2 = relaySource({ stream: 'ws://r/live/stream', state: 'http://r/live/state.json' }, {}, {},
    { WS: FakeWS, fetchImpl: async () => ({ ok: true, status: 200, json: async () => snap({ seq: 3, heads: { chain: { n: 400 } }, events: [] }) }), first: 200, quiet: 400, polls: 50, random: () => 0.3 });
  try { await sleep(10); assert.match(FakeWS.last().url, /chain=400/); } finally { r2.stop(); }
});

// Audit B23: the snapshot over HTTP read first on every (re)connect once had no deadline of its own, so a read that never
// answered kept a healthy socket from ever opening (the greeting's deadline is armed only once a socket exists).
test('a stalled first read over HTTP never keeps a healthy socket from opening: given up after its own deadline', async () => {
  FakeWS.all = [];
  const reads = [];
  // a read that never answers, until it is aborted
  const fetchImpl = (u, opts = {}) => new Promise((_, reject) => { reads.push(opts.signal || null); if (opts.signal) opts.signal.addEventListener('abort', () => reject(new Error('aborted'))); });
  const src = relaySource({ stream: 'ws://r/live/stream', state: 'http://r/live/state.json' }, { chain: 100, treasury: 50 }, {},
    { WS: FakeWS, fetchImpl, boot: 40, first: 5000, quiet: 5000, polls: 5000, random: () => 0.5 });
  try {
    await sleep(15);
    assert.equal(FakeWS.all.length, 0, 'the read is waited for first');
    for (let i = 0; i < 40 && !FakeWS.all.length; i++) await sleep(10);
    assert.equal(FakeWS.all.length, 1, 'the socket opens once the read has had its time');
    assert.ok(reads[0] && reads[0].aborted, 'the stalled read is aborted');
    assert.doesNotMatch(FakeWS.last().url, /snap=edge/, 'nothing resumed from a copy never read: a snapshot built from its place');
    assert.match(FakeWS.last().url, /chain=100&treasury=50/);
  } finally { src.stop(); }
});

test('a copy that answers after its deadline is dropped: an older copy never overwrites what the socket sent', async () => {
  FakeWS.all = [];
  let answer = null;
  const fetchImpl = () => new Promise(res => { answer = res; });
  const seen = [];
  const src = relaySource({ stream: 'ws://r/live/stream', state: 'http://r/live/state.json' }, {}, { state: (f, v) => seen.push([f, v && v.price]) },
    { WS: FakeWS, fetchImpl: (u, o) => fetchImpl(u, o), boot: 30, first: 5000, quiet: 5000, polls: 5000, random: () => 0.5 });
  try {
    for (let i = 0; i < 40 && !FakeWS.all.length; i++) await sleep(10);
    FakeWS.last().push(snap({ tk: { price: 2, turnover: 1, ts: 2 } }));
    answer({ ok: true, status: 200, json: async () => snap({ tk: { price: 1, turnover: 1, ts: 1 } }) });
    await sleep(20);
    assert.deepEqual(seen.filter(([f]) => f === 'tk'), [['tk', 2]], 'the late copy is not applied');
  } finally { src.stop(); }
});

// Audit B16, E01, E04: the relay's hourly series and ledger frames on a page.
const HR0 = Date.parse('2026-03-31T00:00:00Z');
const hourAt = i => new Date(HR0 + i * 3600e3).toISOString().slice(0, 16) + 'Z';
const series = (n, k = 0) => ({ ts: Array.from({ length: n }, (_, i) => hourAt(i)), claimed_share: Array.from({ length: n }, (_, i) => i / n), held_share: Array.from({ length: n }, () => 0.8),
  holders: Array.from({ length: n }, (_, i) => 100 + i + k), joined: Array.from({ length: n }, () => 3), left: Array.from({ length: n }, () => 1) });
const FB = { as_of: '2026-03-31T03:00:00Z', token: { contract: TOKEN, chain: 'ethereum' }, fallback: { at: '2026-03-31T03:00:00Z',
  launch: { at: '2026-03-31T00:30Z', venues: [{ venue: 'bybit', symbol: 'VARUSDT' }], chain: 'ethereum', token: TOKEN }, lg: { ts: '2026-03-31T03:00:00Z', status: 'live', holders: { count: 3 } },
  lgs: { ts: ['2026-03-31T01:00Z', '2026-03-31T02:00Z'], claimed_share: [0.1, 0.2], held_share: [0.1, 0.2], holders: [2, 3], joined: [2, 1], left: [0, 0] } } };
const firstBar = { start: Date.parse('2026-03-31T00:31:00Z'), o: 1, h: 1, l: 1, c: 1, v: 10, closed: true };

test('the financial charts end at the ledger, through market updates, missing hours and shorter replacements', async () => {
  FakeWS.all = [];
  const s = start({ file: structuredClone(FB), relay: { stream: 'ws://r/live/stream', state: null },
    relayOpts: { WS: FakeWS, fetchImpl: null, first: 1e5, quiet: 1e5, polls: 1e5 }, redraw: () => {}, status: () => {} });
  const model = id => frame(s.file, id === 'var.claimed' ? 'ledger:hourly' : CATALOG.find(card => card.id === id).shape);
  const values = (id, name) => model(id).col(name);
  const { launch, lg, lgs } = FB.fallback;
  try {
    await sleep(5);
    const ws = FakeWS.last();
    ws.push(snap({ launch, bars: [firstBar], lg, lgs }));
    ws.push({ t: 'd', seq: 1, ev: [], bar: { ...firstBar, start: Date.parse(hourAt(3)), closed: false, net: 4 } });
    const marketHour = hourAt(33);
    ws.push({ t: 'd', seq: 1, ev: [], bar: { ...firstBar, start: Date.parse(marketHour), closed: false, net: 93 } });
    assert.equal(s.file.hourly.ts.at(-1), marketHour);
    assert.equal(s.file.hourly.net_buy.at(-1), 93);
    assert.equal(s.file.candles.m5.c.at(-1), 1, 'the current market candle is still drawn');
    assert.equal(s.file.candles.m5.ts.at(-1), marketHour);
    assert.equal(s.file.hourly.claimed_share.at(-1), null, 'a market slot carries no financial reading');
    assert.deepEqual(values('var.claimed', 'claimed_share'), [0.1, 0.2]);
    assert.deepEqual(values('var.holders', 'holders'), [2, 3]);
    assert.deepEqual(frame(s.file, 'ledger:daily').dates, ['2026-03-31']);

    ws.push({ t: 'd', seq: 2, ev: [], lgs: { at: 2, ts: [hourAt(4), marketHour], held_share: [0, 0.3], holders: [0, 5],
      claimed_share: [0.4, 0.6], joined: [0, 5], left: [0, 0] } });
    // The raw tail is present but its financial watermark is still 03:00. It cannot advance the charts.
    assert.deepEqual(values('var.claimed', 'claimed_share'), [0.1, 0.2]);
    ws.push({ t: 'd', seq: 3, ev: [], lg: { ts: '2026-03-31T04:04:00Z' } });
    assert.deepEqual(values('var.claimed', 'held_share'), [0.1, 0.2, null, 0]);
    assert.equal(model('var.claimed').absent, undefined, 'missing ledger hours are drawn as gaps');
    assert.deepEqual(values('var.holders', 'holders'), [2, 3, null, 0]);
    assert.deepEqual(frame(s.file, 'ledger:daily').col('holders'), [0]);
    ws.push({ t: 'd', seq: 4, ev: [], lgs: { at: 2, held_share: [0.3, 0.4] } });
    assert.deepEqual(values('var.claimed', 'held_share'), [0.1, 0.2, null, 0.3], 'the covered same hour revises in place');
    ws.push({ t: 'd', seq: 5, ev: [], lgs: { at: 2, held_share: null, holders: null, joined: null, left: null } });
    assert.equal(values('var.claimed', 'held_share'), null);
    assert.equal(frame(s.file, 'ledger:daily').col('holders'), null);
    assert.equal(s.file.daily.holders[0], null, 'an explicit null column revokes previously shared history');
    assert.deepEqual(values('var.claimed', 'claimed_share'), [0.1, 0.2, null, 0.4], 'omitted columns stay intact');

    ws.push({ t: 'd', seq: 6, ev: [], lg: { ts: '2026-04-01T09:08:00Z' }, lgs: { at: 0, holders: [null, null, 0, 5],
      joined: [null, null, 0, 5], left: [null, null, 0, 0] } });
    assert.equal(values('var.claimed', 'claimed_share').at(-1), 0.6);
    assert.equal(values('var.holders', 'holders').at(-1), 5);
    assert.deepEqual(frame(s.file, 'ledger:daily').col('holders'), [0, 5]);
    ws.push({ t: 'd', seq: 7, ev: [], lg: { ts: lg.ts, status: 'behind' }, lgs: { at: 0, ...lgs } });
    assert.deepEqual(values('var.claimed', 'claimed_share'), [0.1, 0.2], 'a shorter replacement retires the previously covered suffix');
    assert.deepEqual(frame(s.file, 'ledger:daily').col('holders'), [3]);
    assert.equal(s.file.hourly.net_buy.at(-1), 93, 'retiring ledger coverage leaves the market period intact');
  } finally { s.stop(); }
});

test('a live ledger cutoff cannot inherit a later legacy hourly or daily balance', async () => {
  FakeWS.all = [];
  const file = base();
  file.as_of = '2026-04-09T23:59:00Z';
  file.hourly = { ts: ['2026-04-08T23:00Z', '2026-04-09T06:00Z', '2026-04-09T07:00Z', '2026-04-09T22:00Z'],
    claimed_share: [0.2, 0.25, 0.9, 1], holders: [3, 5, 100, 500], joined: [3, 2, 95, 400], left: [0, 0, 0, 0] };
  file.daily = { dates: Array.from({ length: 9 }, (_, i) => '2026-04-0' + (i + 1)), holders: [1, 1, 2, 2, 2, 2, 2, 3, 500],
    joined: [1, 0, 1, 0, 0, 0, 0, 1, 497], left: Array(9).fill(0) };
  const s = start({ file, relay: { stream: 'ws://r/live/stream', state: null },
    relayOpts: { WS: FakeWS, fetchImpl: null, first: 1e5, quiet: 1e5 }, redraw: () => {}, status: () => {} });
  try {
    await sleep(5);
    FakeWS.last().push(snap({ lg: { ts: '2026-04-09T07:39:28Z', status: 'behind', holders: { count: 5 } }, lgs: null }));
    const h = frame(s.file, 'ledger:hourly'), d = frame(s.file, 'ledger:daily');
    assert.equal(h.dates.at(-1), '2026-04-09T06:00Z');
    assert.equal(h.col('claimed_share').at(-1), 0.25);
    assert.deepEqual(d.col('holders').slice(-2), [3, 5]);
    assert.deepEqual(d.col('joined').slice(-2), [1, 2]);
    const earlier = Object.assign(Object.create(s.file), {
      as_of: '2026-04-09T07:15:28Z', hourly: { ...s.file.hourly, holders: [3, 5, 4, 500] }
    });
    const attested = frame(earlier, 'ledger:hourly');
    assert.equal(attested.dates.at(-1), '2026-04-09T07:00Z');
    assert.equal(attested.col('holders').at(-1), 4, 'a base observed before the live cutoff may supply its partial hour');
    const noHours = frame(Object.assign(Object.create(s.file), { hourly: { ts: ['2026-04-09T22:00Z'], holders: [500] } }), 'ledger:daily');
    assert.equal(noHours.dates.at(-1), '2026-04-08', 'the current day is unknown with no eligible base hours');
  } finally { s.stop(); }
});

test('a fresh page draws the holders and claims history from the first well-formed series it is sent (B16)', async () => {
  // the relay's: a page with no base (the hourly fallback's seed) has no hourly block of its own
  FakeWS.all = [];
  const asked = [];
  const s = start({ file: structuredClone(FB), relay: { stream: 'ws://r/live/stream', state: null }, relayOpts: { WS: FakeWS, fetchImpl: null, first: 1e5, quiet: 1e5, polls: 1e5 },
    redraw: ids => asked.push(ids), status: () => {} });
  try {
    await sleep(5);
    FakeWS.last().push(snap({ launch: FB.fallback.launch, bars: [firstBar], lg: FB.fallback.lg, lgs: FB.fallback.lgs }));
    await sleep(300);
    assert.deepEqual(s.file.hourly.ts, ['2026-03-31T01:00Z', '2026-03-31T02:00Z']);
    assert.deepEqual(s.file.hourly.holders, [2, 3]);
    assert.deepEqual(s.file.hourly.claimed_share, [0.1, 0.2]);
    assert.deepEqual([s.file.daily.dates.at(-1), s.file.daily.holders.at(-1), s.file.daily.joined.at(-1)], ['2026-03-31', 3, 3]);
    assert.ok(asked.some(x => x === null || (x.includes('var.holders') && x.includes('var.claimed'))), 'both charts are drawn');
    // a series that is not well formed starts nothing
    const t = structuredClone(FB); const s2 = start({ file: t, relay: null, launch: null, redraw: () => {}, status: () => {} });
    assert.deepEqual(s2.ledgerFigures.applyLgs({ ts: ['2026-03-31T02:00Z', '2026-03-31T01:00Z'], holders: [1, 2] }), []);
    assert.equal(s2.file.hourly, undefined);
  } finally { s.stop(); }
  // the hourly file's: neither the socket nor the snapshot answers
  FakeWS.all = [];
  class Refused extends FakeWS { constructor(u) { super(u); setTimeout(() => this.close(), 0); } }
  const s3 = start({ file: structuredClone(FB), relay: { stream: 'ws://r/live/stream', state: 'http://r/live/state.json' }, relayOpts: { WS: Refused, fetchImpl: async () => ({ ok: false, status: 503 }), first: 50, quiet: 1e5, polls: 30, boot: 50, random: () => 0 },
    redraw: () => {}, status: () => {} });
  try {
    for (let i = 0; i < 100 && !s3.fallbackAt; i++) await sleep(20);
    assert.ok(s3.fallbackAt, 'the hourly copy is used');
    assert.deepEqual(s3.file.hourly.holders, [2, 3]);
  } finally { s3.stop(); }
});

test('a new hour updates one hour and one day, whatever the series\' length (E01)', async () => {
  for (const days of [14, 365]) {
    const n = days * 24;
    FakeWS.all = [];
    const s = start({ file: structuredClone(FB), relay: { stream: 'ws://r/live/stream', state: null }, relayOpts: { WS: FakeWS, fetchImpl: null, first: 1e5, quiet: 1e5, polls: 1e5 }, redraw: () => {}, status: () => {} });
    try {
      await sleep(5);
      const ws = FakeWS.last();
      ws.push(snap({ launch: FB.fallback.launch, bars: [firstBar], lg: FB.fallback.lg, lgs: series(n) }));
      await sleep(5);
      const hr = s.file.hourly, d = s.file.daily;
      assert.equal(hr.ts.length, n);
      assert.equal(d.dates.length, days);
      // every hour but the last and every day but the last refuse a write: the tail's frame may touch only those
      const guard = (arr, keep) => new Proxy(arr, { set(t, k, v) { if (String(+k) === k && +k !== keep) throw new Error(`index ${k} written`); t[k] = v; return true; } });
      for (const k of ['claimed_share', 'held_share', 'holders', 'joined', 'left']) hr[k] = guard(hr[k], n - 1);
      for (const k of ['holders', 'joined', 'left']) d[k] = guard(d[k], days - 1);
      const times = [];
      for (let k = 0; k < 15; k++) {
        const t0 = performance.now();
        ws.push({ t: 'd', seq: 2 + k, ev: [], lgs: { at: n - 1, ts: [hourAt(n - 1)], claimed_share: [0.99], held_share: [0.8], holders: [5000 + k], joined: [7], left: [2] } });
        times.push(performance.now() - t0);
      }
      assert.equal(hr.holders[n - 1], 5014);
      assert.equal(d.holders[days - 1], 5014, 'the day takes its last hour\'s count');
      assert.equal(d.joined[days - 1], 3 * 23 + 7, 'and the sum of its hours');
      const med = times.sort((a, b) => a - b)[7];
      assert.ok(med < 15, `${days} days: ${med.toFixed(2)} ms a frame`);
    } finally { s.stop(); }
  }
});

test('a frame that changes only a time redraws no card: the header\'s time alone steps (E04)', async () => {
  FakeWS.all = [];
  const asked = [];
  let told = 0;
  const lg = { ts: '2026-03-31T03:00:00Z', status: 'live', genesis: { tokens: 10, claimed: 1, share: 0.1 }, did: { rows: [] }, bands: { rows: [] }, holders: { count: 3 }, burn: null };
  const s = start({ file: structuredClone(FB), relay: { stream: 'ws://r/live/stream', state: null }, relayOpts: { WS: FakeWS, fetchImpl: null, first: 1e5, quiet: 1e5, polls: 1e5 },
    redraw: ids => asked.push(ids), status: () => { told++; } });
  try {
    await sleep(5);
    const ws = FakeWS.last();
    ws.push(snap({ launch: FB.fallback.launch, bars: [firstBar], lg, lgl: { at: '2026-03-31T03:00:00Z', recipients: [], holders: [] }, lgs: FB.fallback.lgs }));
    await sleep(300);
    asked.length = 0; told = 0;
    ws.push({ t: 'd', seq: 5, ev: [], lg: { ts: '2026-03-31T03:00:12Z' } });
    ws.push({ t: 'd', seq: 6, ev: [], lgl: { at: '2026-03-31T03:00:12Z' } });
    await sleep(300);
    assert.deepEqual(asked, [], 'no card is redrawn');
    assert.ok(told >= 1 && s.at === '2026-03-31T03:00:12Z', 'the header steps to the ledger\'s time');
    // a part that did change redraws its own cards only
    ws.push({ t: 'd', seq: 7, ev: [], lg: { holders: { count: 4 } } });
    await sleep(300);
    assert.deepEqual(asked.flat().sort(), ['var.holder_bands', 'var.holders_top', 'var.t_holders', 'var.t_wallets']);
    assert.equal(s.file.holders.count, 4);
    assert.equal(s.file.genesis.claimed, 1, 'the parts not sent stay as they were');
  } finally { s.stop(); }
});

test('a public tab with no hourly token withdraws its live figures when transports and authorization are lost', async () => {
  FakeWS.all = [];
  const tm = Date.parse('2026-03-31T12:30Z'), changes = [];
  let allowed = true, checks = 0;
  const s = start({
    file: { as_of: '2026-03-31T12:29:00Z', token: null },
    relay: { stream: 'ws://fixture/stream', state: 'http://fixture/state' },
    requirePublicArm: true, initialPublicArm: true,
    confirmPublicArm: async () => { checks++; return allowed; },
    onPublicArm: armed => changes.push(armed),
    relayOpts: { WS: FakeWS, fetchImpl: async () => ({ ok: false }), first: 30, quiet: 1000, polls: 15, random: () => 0 },
    redraw() {}, status() {},
  });
  try {
    for (let i = 0; i < 100 && !FakeWS.last(); i++) await sleep(5);
    assert.ok(FakeWS.last(), 'public socket connected');
    FakeWS.last().push(snap({ at: tm + 60000, launch: { public_armed: true, venues: [{ venue: 'bybit', symbol: 'VARUSDT' }] },
      first: { trade: '2026-03-31T12:30:00Z' }, tk: { price: 0.5, turnover: 1, ts: tm + 1000, venues: {} } }));
    assert.equal(s.stage, 'trading');
    assert.ok(s.file.token);
    allowed = false;
    FakeWS.last().close();
    for (let i = 0; i < 100 && s.stage !== 'before'; i++) await sleep(10);
    assert.ok(checks > 0);
    assert.deepEqual(changes, [false]);
    assert.equal(s.stage, 'before');
    assert.equal(s.file.token, null);
  } finally { s.stop(); }
});

test('a cached armed HTTP snapshot cannot override current refusal, but retains Treasury evidence', async () => {
  FakeWS.all = [];
  let checks = 0;
  const tm = Date.parse('2026-03-31T12:30Z'), stamped = new Date(tm + 1000).toISOString();
  const cached = snap({ at: tm + 2000, seq: 2, launch: { public_armed: true, venues: [{ venue: 'bybit', symbol: 'VARUSDT' }] },
    first: { trade: '2026-03-31T12:30:00Z' }, tk: { price: 0.5, turnover: 1, ts: tm + 1000, venues: {} },
    market: { price: 0.5 }, lg: { status: 'live', block: 9 },
    heads: { treasury: { chain: 'arbitrum', n: 101, ts: (tm + 1000) / 1000, processed: true }, chain: { n: 9 } },
    events: [[1, 'tin', { ts: stamped, usd: 5, n: 1, index: 0, block: 100, tx: 'prior' }],
      [2, 'tin', { ts: stamped, usd: 1.25, n: 1, index: 0, block: 101, tx: 'new' }]], cover: { chain: 9, treasury: 100 },
  });
  const s = start({
    file: { as_of: '2026-03-31T12:29:00Z', token: null, treasury: { block: 100, as_of: '2026-03-31T12:29:00Z', day: '2026-03-31', today: 0, inflow_24h: 0, minutes: [], latest: [] } },
    relay: { stream: 'ws://fixture/stream', state: 'http://fixture/state' },
    requirePublicArm: true, confirmPublicArm: async () => { checks++; return false; },
    relayOpts: { WS: FakeWS, fetchImpl: async () => ({ ok: true, json: async () => cached }), first: 1000 },
    redraw() {}, status() {},
  });
  try {
    for (let i = 0; i < 100 && !FakeWS.last(); i++) await sleep(5);
    assert.ok(FakeWS.last(), 'HTTP authorization was checked before connecting the socket');
    assert.equal(checks, 1);
    assert.equal(s.stage, 'before');
    assert.equal(s.file.token, null);
    assert.equal(s.ledger, null);
    assert.ok(s.file.treasury.latest.some(r => r.usd === 1.25));
    assert.ok(!new URL(FakeWS.last().url).searchParams.has('epoch'), 'socket requests the native launch state');
  } finally { s.stop(); }
});
