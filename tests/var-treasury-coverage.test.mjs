import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { start, Ledger, validTreasuryBase } from '../site/js/varlive.js';
import { StreamReader } from '../site/js/relay.js';
import { treasuryReceiptTail } from '../site/js/data.js';
import { fmt } from '../site/js/format.js';
import { treasuryEvents } from '../relay/chain.js';

const wait = ms => new Promise(r => setTimeout(r, ms));
const NOW = Date.parse('2026-12-06T00:05:00Z'), iso = t => new Date(t).toISOString();
const base = (block = 100, amount = 1000, at = NOW - 3600000) => ({ token: null, as_of: iso(at),
  treasury: { block, as_of: iso(at), day: iso(at).slice(0, 10), today: amount, inflow_24h: amount, minutes_48h: true,
    minutes: [[Math.floor(at / 60000) * 60, amount]], hours: [], latest: [], outs: [], buy_to: ['buy'], since: iso(NOW - 7200000), since_launch: amount },
  treasury_daily: { dates: [iso(at).slice(0, 10)], inflow: [amount] } });
const receipt = (seq, block, usd, ts) => [seq, 'tin', { block, index: 0, usd, ts: iso(ts), tx: String(seq) }];
const a = receipt(1, 115, 80, NOW - 420000), b = receipt(2, 130, 20, NOW - 180000);
const snap = (more = {}) => ({ t: 'snap', epoch: 'e', seq: 2, ver: 1, more: 0, cover: { treasury: 100 }, gap: {},
  launch: {}, first: null, heads: { treasury: { chain: 'arbitrum', n: 150, ts: NOW / 1000, processed: true } }, src: { treasury: { up: true } }, events: [a, b], ...more });
class WS {
  static all = [];
  constructor(url) { this.url = url; WS.all.push(this); }
  push(m) { this.onmessage?.({ data: JSON.stringify(m) }); }
  close() { this.onclose?.({ code: 1006 }); }
}
async function open(t, opts = {}) {
  WS.all = [];
  const s = start({ file: opts.file || base(), relay: { stream: 'ws://fixture/live/stream', state: opts.fetch ? 'http://fixture/live/state.json' : null },
    relayOpts: { WS, fetchImpl: opts.fetch || null, random: () => 0, first: 100000, quiet: 100000, polls: 100000 },
    rereadBase: opts.reread, watchTreasury: opts.watch, strictTreasury: opts.strict, redraw: opts.redraw || (() => {}), status() {} });
  t.after(() => s.stop()); await wait(5); return s;
}

test('complete delivery assigns both UTC days and rolls 24h at the final processed time', async t => {
  const s = await open(t); WS.all.at(-1).push(snap());
  assert.equal(s.file.treasury.inflow_24h, 1100);
  assert.equal(s.file.treasury.today, 20);
  assert.deepEqual(s.file.treasury_daily, { dates: ['2026-12-05', '2026-12-06'], inflow: [1080, 20] });
  assert.equal(s.treasuryTs, NOW); assert.equal(s.treasuryComplete, true); assert.equal(s.relay.reader.treasury.block, 150);
  const f = base(); f.treasury.minutes = [[(NOW / 1000) - 87600, 40], [(NOW / 1000) - 3600, 960]];
  const other = await open(t, { file: f }); WS.all.at(-1).push(snap());
  assert.equal(other.file.treasury.inflow_24h, 1060, 'the expired $40 leaves only the rolling figure');
});

test('the historical Treasury base and the live rolling windows keep six-decimal USDC precision', () => {
  const fixture = new URL('./fixtures/var_treasury_agree.json.gz', import.meta.url);
  const file = JSON.parse(gunzipSync(readFileSync(fixture))).base_b;
  const { treasury } = file, now = Date.parse(treasury.as_of) / 1000;
  const minute = Math.floor(now / 60) * 60, expected = treasury.inflow_24h;
  treasury.minutes_48h = true;
  treasury.minutes.unshift([minute - 1441 * 60, 0.1], [minute - 1440 * 60, 0.2]);
  const ledger = new Ledger(file);
  ledger.treasuryAt(now);
  assert.equal(treasury.inflow_24h, expected);
  assert.equal(treasury.prev_24h, 0.3);
  assert.equal(treasury.change_24h, expected / 0.3 - 1);
  ledger.treasuryIn({ ts: treasury.as_of, usd: 0.000001, tx: 'tx', block: treasury.block + 1 });
  assert.equal(treasury.inflow_24h, 183239.307357);
});

for (const mode of ['stale', 'failed', 'null', 'bridge']) test(`a Treasury gap holds the base and recovers only from a bridging base (${mode})`, async t => {
  let reads = 0, good = mode === 'bridge';
  const s = await open(t, { reread: async () => { reads++; if (good) return base(125, 1080, NOW - 3600000);
    if (mode === 'failed') throw new Error('503'); return mode === 'null' ? null : base(); } });
  WS.all.at(-1).push(snap({ cover: { treasury: 120 }, gap: { treasury: 120 }, events: [b], lg: { status: 'live', ts: iso(NOW), holders: { count: 17 } } }));
  await wait(10);
  if (!good) {
    assert.equal(s.file.treasury.inflow_24h, 1000); assert.equal(s.file.treasury.block, 100);
    assert.equal(s.file.treasury.as_of, base().treasury.as_of); assert.equal(s.treasuryTs, undefined); assert.equal(s.treasuryComplete, false);
    assert.equal(s.ledger.status, 'live', 'the independent token ledger keeps working');
    good = true; WS.all.at(-1).push(snap({ cover: { treasury: 120 }, gap: { treasury: 120 }, events: [b] })); await wait(10);
  }
  assert.ok(reads > 0); assert.match(WS.all.at(-1).url, /treasury=125/);
  WS.all.at(-1).push(snap({ cover: { treasury: 120 }, events: [b] }));
  assert.equal(s.file.treasury.inflow_24h, 1100); assert.equal(s.treasuryComplete, true);
  WS.all.at(-1).push({ t: 'd', seq: 2, ev: [b], heads: snap().heads });
  assert.equal(s.file.treasury.inflow_24h, 1100, 'retained receipt applied exactly once');
});

test('multi-part snapshot freezes Treasury until complete and never resumes the final sequence early', async t => {
  const s = await open(t); const ws = WS.all.at(-1);
  ws.push(snap({ more: 1, events: [a] }));
  assert.equal(s.file.treasury.inflow_24h, 1000); assert.equal(s.treasuryComplete, false); assert.equal(s.on, false);
  assert.doesNotMatch(s.relay.reader.url('ws://fixture/live/stream'), /epoch=|seq=/);
  assert.equal(s.relay.reader.treasury.block, 100);
  ws.push({ t: 'catch', ev: [b] });
  assert.equal(s.file.treasury.inflow_24h, 1100); assert.equal(s.on, true); assert.equal(s.relay.reader.seq, 2);
});

test('disconnect between catch packets asks from the complete base and safely replays the whole tail', async t => {
  const s = await open(t); WS.all.at(-1).push(snap({ more: 1, events: [a] })); WS.all.at(-1).close();
  await wait(10); const ws = WS.all.at(-1);
  assert.doesNotMatch(ws.url, /epoch=|seq=/); assert.match(ws.url, /treasury=100/);
  ws.push(snap()); assert.equal(s.file.treasury.inflow_24h, 1100);
});

test('HTTP-only unjoinable or legacy heads cannot advance the Treasury date', async t => {
  const s = await open(t, { fetch: async () => ({ ok: true, status: 200, json: async () => snap({ events: [b], cover: { treasury: 120 } }) }) });
  assert.equal(s.treasuryTs, undefined); assert.equal(s.file.treasury.inflow_24h, 1000); assert.equal(s.file.treasury.as_of, base().treasury.as_of);
  const legacy = snap(); delete legacy.heads.treasury.processed; WS.all.at(-1).push(legacy);
  assert.equal(s.treasuryTs, undefined, 'a legacy tip does not certify a clock');
  assert.equal(s.treasuryProcessed, false);
  WS.all.at(-1).push({ t: 'd', seq: 2, ev: [], heads: snap().heads });
  assert.equal(s.treasuryProcessed, true); assert.equal(s.treasuryTs, NOW);
  WS.all.at(-1).push({ t: 'd', seq: 2, ev: [], heads: { treasury: null } });
  assert.equal(s.treasuryProcessed, false); assert.equal(s.treasuryTs, NOW, 'retraction keeps the last verified date, never Live');
});

test('a deferred resume retains earlier continuity and withholds Treasury until all missed events arrive', () => {
  const got = [], r = new StreamReader({ treasury: 100 }, { coverage() {}, event: (k, x) => got.push(x.usd) });
  r.frame(snap({ seq: 0, events: [], heads: {} }));
  r.frame({ t: 'resume', epoch: 'e', from: 0, seq: 2 });
  r.frame({ t: 'd', seq: 1, ev: [a] }); assert.deepEqual(got, []); assert.doesNotMatch(r.url('ws://fixture'), /seq=/);
  r.frame({ t: 'd', seq: 2, ev: [b] }); assert.deepEqual(got, [80, 20]); assert.equal(r.treasuryComplete, true);
});

test('late receipts and recognized outgoing spend retain their own UTC day without rewinding the clock', () => {
  const f = base(100, 1000, NOW), l = new Ledger(f);
  f.treasury_daily = { dates: ['2026-12-05', '2026-12-06'], inflow: [900, 100], spend: [0, 0] }; f.treasury.today = 100;
  l.treasuryIn(a[2]); l.treasuryOut({ ...a[2], to: 'buy' });
  assert.deepEqual(f.treasury_daily.inflow, [980, 100]); assert.deepEqual(f.treasury_daily.spend, [80, 0]);
  assert.equal(f.treasury.today, 100); assert.equal(Date.parse(f.treasury.as_of), NOW);
});

test('a quiet open tab retries a failed base at 30 seconds and stops after the gap heals', async t => {
  let retry, timer, reads = 0;
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 30000) { retry = fn; timer = real(fn, ms, ...args); return timer; }
    return real(fn, ms, ...args);
  });
  const s = await open(t, { reread: async () => ++reads === 1 ? null : base(125, 1080) });
  WS.all.at(-1).push(snap({ cover: { treasury: 120 }, gap: { treasury: 120 }, events: [b] })); await wait(10);
  assert.equal(reads, 1); assert.equal(typeof retry, 'function');
  clearTimeout(timer); retry(); await wait(10);
  assert.equal(reads, 2); assert.match(WS.all.at(-1).url, /treasury=125/);
  WS.all.at(-1).push(snap({ cover: { treasury: 120 }, events: [b] }));
  retry(); await wait(5); assert.equal(reads, 2); assert.equal(s.file.treasury.inflow_24h, 1100);
});

test('a base read has a bounded deadline; late answers cannot replace a newer recovered base', async t => {
  const real = globalThis.setTimeout; let deadline, retry, resolveOld, reads = 0, signal;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 5000) { deadline = fn; return real(() => {}, 0); }
    if (ms === 30000) { retry = fn; return real(() => {}, 0); }
    return real(fn, ms, ...args);
  });
  const s = await open(t, { reread: async opts => { reads++; signal = opts.signal;
    return reads === 1 ? new Promise(r => { resolveOld = r; }) : base(125, 1080); } });
  WS.all.at(-1).push(snap({ cover: { treasury: 120 }, gap: { treasury: 120 }, events: [b] })); await wait(5);
  deadline(); await wait(5); assert.equal(signal.aborted, true); assert.equal(s.file.treasury.block, 100);
  retry(); await wait(5); WS.all.at(-1).push(snap({ cover: { treasury: 120 }, events: [b] }));
  resolveOld(base(126, 9999)); await wait(5);
  assert.equal(s.file.treasury.inflow_24h, 1100); assert.equal(s.file.treasury.block, 150);
});

function basePoll(t) {
  const real = globalThis.setTimeout;
  let next;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    const timer = real(fn, ms, ...args);
    if (ms === 30000) next = () => { clearTimeout(timer); fn(...args); };
    return timer;
  });
  return async () => { assert.ok(next, 'the tab scheduled an hourly base check'); next(); await Promise.resolve(); await wait(5); };
}

test('a stale Treasury on an open socket adopts one newer hourly base and ignores repeats, failed reads and reordered bases', async t => {
  const poll = basePoll(t), redraws = [];
  t.mock.method(Date, 'now', () => NOW + 90000);
  const next = base(180, 125, NOW + 60000), previous = base(100, 1000);
  next.treasury.latest = [{ ts: iso(NOW + 60000), usd: 125, tx: 'hourly-transfer' }, { ts: iso(0), usd: 1, tx: 'invalid' }];
  next.treasury_daily = { dates: ['2026-12-05', '2026-12-06'], inflow: [1080, 125] };
  const crossed = base(185, 999, NOW - 60000), partial = base(190, 999, NOW + 66000);
  partial.treasury.index = 5;
  const badDays = base(190, 999, NOW + 66000); badDays.treasury_daily.inflow[0] = null;
  const results = [null, next, next, previous, crossed, partial, badDays];
  let reads = 0;
  const s = await open(t, { watch: true, reread: async () => { reads++; return structuredClone(results.shift()); }, redraw: ids => redraws.push(ids) });
  const ws = WS.all.at(-1);
  const launch = { venues: [{ venue: 'bybit', symbol: 'VARUSDT' }], at: iso(NOW - 7200000) };
  ws.push(snap({ launch, first: { trade: iso(NOW - 7200000), launch_price: null } }));
  assert.equal(s.on, true);
  assert.equal(s.treasuryLiveUntil(), NOW + 40000, 'a successfully delivered Treasury head can still be stale');
  await wait(275); redraws.length = 0;

  const heartbeat = () => ws.push({ t: 'd', seq: 2, ev: [], heads: snap().heads });
  heartbeat(); await poll();
  assert.equal(s.file.treasury.today, 20, 'a missing hourly base leaves verified figures in place');
  heartbeat(); await poll();
  await wait(275);
  assert.equal(s.treasuryTs, NOW + 60000);
  assert.equal(s.treasuryLiveUntil(), null, 'a newer hourly source does not certify the relay live');
  assert.equal(s.file.treasury.today, 125);
  assert.deepEqual(s.file.treasury_daily.inflow, [1080, 125]);
  assert.deepEqual(s.file.treasury.latest.map(r => r.tx), ['hourly-transfer']);
  assert.deepEqual(redraws, [['var.t_burn24', 'var.t_burn_all', 'var.burn', 'var.burn_days']]);
  assert.equal(WS.all.length, 1, 'the working venue and ledger socket stayed open');

  for (let i = 0; i < 5; i++) { heartbeat(); await poll(); }
  await wait(275);
  assert.equal(reads, 7);
  assert.equal(s.file.treasury.block, 180);
  assert.equal(s.file.treasury.today, 125);
  assert.equal(redraws.length, 1);

  const newer = receipt(4, 181, 11, NOW + 61000);
  ws.push({ t: 'd', seq: 4, ev: [receipt(3, 180, 125, NOW + 60000), newer],
    heads: { treasury: { n: 181, ts: (NOW + 61000) / 1000, processed: true } } });
  assert.equal(s.file.treasury.today, 136, 'an event already covered by the hourly base only counts once');
  assert.equal(s.treasuryLiveUntil(), NOW + 101000);
  await poll();
  assert.equal(reads, 7, 'the verified fresh reader takes over again');
  s.stop(); await poll();
  assert.equal(reads, 7, 'closing the tab stops further reads');
});

test('a missing Treasury base can arrive after the relay has already opened', async t => {
  const poll = basePoll(t);
  const next = base(125, 100, NOW - 3600000);
  const s = await open(t, { file: {}, watch: true, reread: async () => next });
  const launch = { venues: [{ venue: 'bybit', symbol: 'VARUSDT' }], at: iso(NOW - 7200000) };
  WS.all.at(-1).push(snap({ launch, first: { trade: launch.at, launch_price: null }, cover: {}, events: [] }));
  assert.equal(s.treasuryLiveUntil(), null);
  assert.equal(s.file.treasury, undefined);
  await poll();
  assert.equal(s.file.treasury.today, 100);
  assert.match(WS.all.at(-1).url, /treasury=125/);
  WS.all.at(-1).push(snap({ events: [b] }));
  assert.equal(s.file.treasury.today, 20);
  assert.equal(s.file.treasury.inflow_24h, 120);
  assert.equal(s.treasuryTs, NOW);
});

const txHash = n => '0x' + n.toString(16).padStart(64, '0');
const treasuryWallet = '0x5e91b40467fb8902c46a7b6cb90482363188d645';
const treasuryUsdc = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const buyDestination = '0x000000000000000000000000000000000000beef';
const certifiedBase = (block, at, bins, latest, dates, daily) => {
  const min = t => Math.floor(t / 60000) * 60;
  const minutes = bins.map(([time, total]) => [min(time), total]);
  const total = minutes.filter(([time]) => time > min(at) - 86400).reduce((a, b) => a + b[1], 0);
  return { treasury: { as_of: iso(at), index: null, chain: 'arbitrum', explorer: 'https://arbiscan.io', address: treasuryWallet,
    usdc: treasuryUsdc, coverage: { from: Date.parse('2026-12-01T00:00:00Z') / 1000, hash: txHash(block) }, block,
    minutes, minutes_48h: true, prev_24h: 0, change_24h: null, inflow_24h: total, minutes_from: min(at) - 2879 * 60,
    hours: [], today: daily.at(-1), day: dates.at(-1), latest, buy_to: [], outs: [] }, treasury_daily: { dates, inflow: daily } };
};
const listed = (tx, ts, usd) => ({ tx: txHash(tx), ts: iso(ts), usd });
const cashHead = (n, t, chain = 'arbitrum') => ({ treasury: { chain, n, ts: t / 1000, processed: true } });
const transfer = (seq, kind, block, tx, at, usd) => [seq, kind, { ...listed(tx, at, usd), block, index: 0, ...(kind === 'tout' ? { to: buyDestination } : {}) }];
const launchParts = { launch: { at: iso(NOW - 7200000), venues: [{ venue: 'bybit', symbol: 'VARUSDT' }] }, first: { trade: iso(NOW - 7200000), launch_price: null } };
const inbound = (seq, block, tx, at, usd, n = 1, index = 0) =>
  [seq, 'tin', { ...listed(tx, at, usd), block, index, n }];

test('cold Buyback shows completed retained transactions through the processed head without bridging cash totals', async t => {
  t.mock.method(Date, 'now', () => NOW + 120000);
  const at = NOW - 60000, prior = listed(1, at, 20), dates = ['2026-12-06'];
  const initial = certifiedBase(145, at, [[at, 20]], [prior], dates, [20]);
  const grouped = treasuryEvents([6254900, 13744900].map((value, index) => ({
    kind: 'in', ts: NOW / 1000, log: { blockNumber: '0xa0', logIndex: '0x' + index, data: '0x' + value.toString(16), transactionHash: txHash(2) }
  })))[0];
  assert.deepEqual(grouped[1], { block: 160, index: 0, ts: '2026-12-06T00:05:00Z', usd: 19.9998, n: 2, tx: txHash(2) });
  const recent = inbound(3, 172, 3, NOW + 12000, 53.988846);
  const missing = { treasury: 154 }, head = cashHead(180, NOW + 20000);
  const s = await open(t, { file: initial, strict: true,
    fetch: async () => ({ status: 200, ok: true, json: async () => snap({ ...launchParts, cover: missing, events: [recent], heads: head }) }) });
  const T = s.file.treasury, socket = WS.all.at(-1);
  assert.match(socket.url, /treasury=145/);
  assert.doesNotMatch(socket.url, /seq=|snap=edge/, 'the cold HTTP recent copy cannot establish the receipt window');
  assert.equal(treasuryReceiptTail(T), undefined);
  socket.push(snap({ ...launchParts, seq: 3, cover: missing, gap: missing, heads: head, more: 1,
    events: [inbound(1, 153, 88, NOW - 6000, 500), [2, ...grouped]] }));
  assert.equal(treasuryReceiptTail(T), undefined, 'a snapshot still receiving catch packets shows no tail');
  socket.push({ t: 'catch', ev: [recent] });
  assert.deepEqual(treasuryReceiptTail(T).latest.map(r => [r.tx, r.usd, r.n]), [[txHash(3), 53.988846, 1], [txHash(2), 19.9998, 2]]);
  assert.deepEqual([treasuryReceiptTail(T).from, treasuryReceiptTail(T).to, treasuryReceiptTail(T).as_of], [154, 180, '2026-12-06T00:05:20Z']);
  assert.deepEqual(T.latest, [prior], 'the verified base list used for rebase remains untouched');
  assert.deepEqual([T.today, T.inflow_24h, T.block, Date.parse(T.as_of), ...s.file.treasury_daily.inflow], [20, 20, 145, at, 20]);
  assert.equal(s.treasuryLiveUntil(), null, 'a verified list does not make aggregate cash live');
  const next = inbound(5, 192, 4, NOW + 30000, 0.000001);
  socket.push({ t: 'd', seq: 4, ev: [[4, 'transfer', { block: 184, index: 5, ts: iso(NOW), tokens: 0 }]] });
  socket.push({ t: 'd', seq: 5, ver: 2, ev: [next], heads: head });
  assert.equal(treasuryReceiptTail(T).latest[0].tx, txHash(3), 'a delta cannot show the transaction before its processed block');
  socket.push({ t: 'd', seq: 4, ver: 3, ev: [], heads: cashHead(192, NOW + 30000) });
  assert.equal(treasuryReceiptTail(T).to, 180, 'an older event sequence cannot advance the clock');
  socket.push({ t: 'd', seq: 5, ver: 4, ev: [inbound(5, 192, 4, NOW + 30000, 1000)], heads: cashHead(192, NOW + 30000) });
  assert.equal(treasuryReceiptTail(T).to, 180, 'a replayed event sequence cannot confirm a new head');
  socket.push({ t: 'd', seq: 5, ver: 5, ev: [], heads: cashHead(192, NOW + 30000) });
  assert.deepEqual(treasuryReceiptTail(T).latest.map(r => r.tx), [txHash(4), txHash(3), txHash(2)]);
  assert.equal(treasuryReceiptTail(T).latest[0].usd, 0.000001);
  socket.push({ t: 'd', seq: 7, ver: 6, ev: [inbound(7, 198, 5, NOW + 40000, 99)], heads: cashHead(198, NOW + 40000) });
  assert.equal(treasuryReceiptTail(T).to, 192, 'a sequence hole, including a noncash event, cannot advance the receipt watermark');
  assert.equal(T.today, 20);
});

test('cold Buyback refuses malformed, conflicting and unprocessed retained receipts', async t => {
  t.mock.method(Date, 'now', () => NOW + 120000);
  const at = NOW - 60000, original = listed(1, at, 20);
  const file = certifiedBase(145, at, [[at, 20]], [original], ['2026-12-06'], [20]);
  const { file: doc } = await open(t, { file, strict: true });
  const w = WS.all.at(-1), cover = { treasury: 154 }, heads = cashHead(180, NOW + 20000);
  const good = inbound(2, 170, 2, NOW, 19.9998), bad = (field, value) => [3, 'tin', { ...good[2], [field]: value }];
  const invalid = [
    [good, inbound(3, 175, 3, NOW, 40, 0)],
    [good, inbound(3, 175, 3, NOW, 40, null)],
    [good, inbound(3, 175, 3, NOW, 40.0000001)],
    [good, bad('block', null)],
    [good, bad('tx', 'not-a-transaction')],
    [good, bad('usd', 22)],
    [good, bad('tx', txHash(3))],
    [good, inbound(3, 173, 3, NOW + 40000, 40)],
    [good, inbound(3, 180, 3, NOW + 19000, 40)],
    [good, inbound(3, 170, 3, NOW + 1000, 40, 1, 1)],
    [good, inbound(3, 173, 3, NOW - 1000, 40)],
    [inbound(2, 170, 2, at - 1000, 20)],
    [good, [2, ...good.slice(1)]],
    [good, inbound(4, 175, 3, NOW, 40)]
  ];
  for (const [i, events] of invalid.entries()) {
    w.push(snap({ ...launchParts, ver: i + 1, seq: 3, cover, gap: cover, heads, events }));
    assert.equal(treasuryReceiptTail(doc.treasury), undefined, 'malformed delivery ' + i);
  }
  const six = Array.from({ length: 6 }, (_, i) => inbound(i + 7, 172 + i, i + 7, NOW + i * 1000, i + 1));
  const future = inbound(13, 181, 13, NOW + 21000, 50);
  w.push(snap({ ...launchParts, ver: 20, seq: 13, cover, gap: cover, heads, events: [...six, future] }));
  assert.deepEqual(treasuryReceiptTail(doc.treasury).latest.map(r => r.tx), [12, 11, 10, 9, 8].map(txHash));
  assert.equal(treasuryReceiptTail(doc.treasury).to, 180);
  w.push({ t: 'd', seq: 13, ev: [], heads: cashHead(181, NOW + 21000), ver: 21 });
  assert.equal(treasuryReceiptTail(doc.treasury).latest[0].tx, txHash(13));
  w.push({ t: 'd', seq: 13, ev: [], heads: cashHead(179, NOW + 19000), ver: 22 });
  assert.equal(treasuryReceiptTail(doc.treasury), undefined, 'a verified clock rollback retracts the prior suffix');
  assert.deepEqual(doc.treasury.latest, [original]);
  w.push(snap({ ...launchParts, epoch: 'replacement', ver: 1, seq: 3, cover, gap: cover, heads,
    events: [inbound(3, 178, 66, NOW + 10000, 7)] }));
  assert.deepEqual(treasuryReceiptTail(doc.treasury).latest.map(r => r.tx), [txHash(66)]);
  w.push(snap({ ...launchParts, epoch: 'e', ver: 30, seq: 2, cover, gap: cover, heads, events: [good] }));
  assert.deepEqual(treasuryReceiptTail(doc.treasury).latest.map(r => r.tx), [txHash(66)], 'a retired epoch cannot restore an old receipt');
  assert.equal(doc.treasury.today, 20);
});

test('cold Buyback joins a newer verified base without duplicating the independent tape', async t => {
  const poll = basePoll(t);
  t.mock.method(Date, 'now', () => NOW + 120000);
  const at = NOW - 60000, original = listed(1, at, 20), dates = ['2026-12-06'];
  const file = certifiedBase(145, at, [[at, 20]], [original], dates, [20]);
  const forged = { from: 154, to: 180, as_of: iso(NOW), latest: [listed(990, NOW, 1234.567891)] };
  file.treasury.receipt_tail = structuredClone(forged);
  assert.equal(validTreasuryBase(file, NOW + 120000, true), true);
  assert.equal(treasuryReceiptTail(file.treasury), undefined, 'JSON alone cannot mark a first-paint receipt as verified');
  const preRange = listed(2, NOW - 12000, 30);
  const hourly = certifiedBase(159, NOW - 6000, [[at, 50]], [preRange, original], dates, [50]);
  hourly.treasury.receipt_tail = structuredClone(forged);
  let replacement;
  const s = await open(t, { file, strict: true, watch: true, reread: async () => replacement && structuredClone(replacement) });
  assert.equal(treasuryReceiptTail(s.file.treasury), undefined, 'strict start takes no socket authority from the certified base');
  const r = inbound(3, 172, 3, NOW, 40);
  const cover = { treasury: 154 }, head = cashHead(180, NOW + 20000);
  const gap = snap({ ...launchParts, seq: 3, cover, gap: cover, heads: head, events: [r] });
  WS.all.at(-1).push(gap);
  assert.deepEqual(treasuryReceiptTail(s.file.treasury).latest.map(row => row.tx), [txHash(3)]);
  replacement = file;
  await poll();
  assert.equal(s.file.treasury.block, 145);
  assert.equal(treasuryReceiptTail(s.file.treasury).to, 180);
  replacement = hourly;
  await poll();
  assert.equal(s.file.treasury.block, 159);
  assert.equal(treasuryReceiptTail(s.file.treasury), undefined, 'a new financial source requires rebuilding the receipt-only proof');
  const w = WS.all.at(-1);
  assert.match(w.url, /treasury=153/);
  w.push(snap({ ...launchParts, seq: 3, cover, heads: head, events: [r] }));
  w.push({ t: 'd', seq: 3, ev: [r], heads: head });
  const T = s.file.treasury;
  assert.equal(treasuryReceiptTail(T), undefined);
  assert.deepEqual(T.latest.map(row => row.tx), [txHash(3), txHash(2), txHash(1)]);
  assert.deepEqual(T.receipt_tail, forged, 'the adversarial wire field can exist but is irrelevant to renderer authority');
  assert.deepEqual([T.today, T.inflow_24h, T.block], [90, 90, 180]);
});

test('cold Buyback rebuilds receipt proof when a newer socket snapshot replaces the retained range', async t => {
  const poll = basePoll(t);
  t.mock.method(Date, 'now', () => NOW + 120000);
  const at = NOW - 60000, original = listed(1, at, 20), dates = ['2026-12-06'];
  const file = certifiedBase(145, at, [[at, 20]], [original], dates, [20]);
  const hourly = certifiedBase(159, NOW - 6000, [[at, 20]], [original], dates, [20]);
  let replacement;
  const s = await open(t, { file, strict: true, watch: true, reread: async () => replacement && structuredClone(replacement) });
  const first = { treasury: 154 };
  WS.all.at(-1).push(snap({ ...launchParts, ver: 3, seq: 3, cover: first, gap: first, heads: cashHead(180, NOW + 20000),
    events: [inbound(3, 179, 15, NOW + 18000, 53.988846)] }));
  assert.deepEqual(treasuryReceiptTail(s.file.treasury).latest.map(row => row.tx), [txHash(15)]);
  replacement = hourly;
  await poll();
  assert.equal(treasuryReceiptTail(s.file.treasury), undefined);
  const second = { treasury: 170 };
  const w = WS.all.at(-1);
  w.push(snap({ ...launchParts, ver: 4, seq: 5, cover: second, gap: second, heads: cashHead(175, NOW + 5000),
    events: [inbound(5, 174, 16, NOW + 2000, 1)] }));
  assert.deepEqual(treasuryReceiptTail(s.file.treasury).latest.map(row => row.tx), [txHash(16)]);
  assert.equal(treasuryReceiptTail(s.file.treasury).to, 175);
  assert.equal(s.file.treasury.today, 20);
  const third = { treasury: 178 };
  w.push(snap({ ...launchParts, ver: 5, seq: 7, cover: third, gap: third, heads: cashHead(184, NOW + 27000), events: [] }));
  assert.deepEqual(treasuryReceiptTail(s.file.treasury).latest, [], 'the superseded suffix cannot fill a later complete empty range');
  assert.deepEqual(s.file.treasury.latest, [original], 'only the older verified aggregate receipts remain');
});

test('two outgoing logs keep the full Spent amount over an incoming-only hourly refresh and replay', async t => {
  const poll = basePoll(t);
  t.mock.method(Date, 'now', () => NOW + 120000);
  const at = NOW - 120000, earlier = listed(1, at, 60), dates = ['2026-12-06'];
  const initial = certifiedBase(100, at, [[at, 60]], [earlier], dates, [60]);
  initial.treasury.buy_to = [buyDestination];
  initial.treasury_daily.spend = [0];
  const next = certifiedBase(150, NOW + 60000, [[at, 60]], [earlier], dates, [60]);
  const s = await open(t, { file: initial, watch: true, strict: true, reread: async () => next });
  const ws = WS.all.at(-1), doc = s.file;
  const first = transfer(1, 'tout', 110, 2, NOW - 60000, 6.2549);
  const second = transfer(2, 'tout', 110, 2, NOW - 60000, 13.7449);
  second[2].index = 1;
  ws.push(snap({ ...launchParts, seq: 1, events: [first], heads: {} }));
  assert.deepEqual(doc.treasury_daily.spend, [6.2549]);
  await poll();
  assert.equal(doc.treasury.block, 150);
  assert.deepEqual(doc.treasury_daily.spend, [6.2549], 'the incoming-only base retains observed spend at full precision');
  ws.push({ t: 'd', seq: 2, ev: [first, second] });
  ws.push({ t: 'd', seq: 3, ev: [[3, ...second.slice(1)]] });
  assert.equal(s.file, doc);
  assert.deepEqual(doc.treasury_daily.spend, [19.9998]);
  assert.equal(fmt(doc.treasury_daily.spend[0], 'usd'), '$20.00');
  assert.deepEqual(doc.treasury.outs.map(r => [r.tx, r.index]), [[txHash(2), 1], [txHash(2), 0]]);
});

test('daily inflow carries exact covered minute totals through cent rounding and late receipts', () => {
  const at = NOW - 60000, previous = NOW - 10 * 60000;
  const file = certifiedBase(100, at, [[previous, 75.0049], [at, 100.0049]],
    [listed(2, at, 100.0049), listed(1, previous, 75.0049)], ['2026-12-05', '2026-12-06'], [75, 100]);
  const ledger = new Ledger(file);
  ledger.treasuryIn(transfer(1, 'tin', 110, 3, NOW, 0.0002)[2]);
  assert.equal(file.treasury.today, 100.01);
  assert.equal(file.treasury_daily.inflow.at(-1), 100.01);
  ledger.treasuryIn(transfer(2, 'tin', 111, 4, previous + 60000, 0.0002)[2]);
  assert.deepEqual(file.treasury_daily.inflow, [75.0051, 100.01]);
  assert.equal(Date.parse(file.treasury.as_of), NOW);
});

test('public cash accepts only coherent Arbitrum Treasury evidence and preserves the independent outgoing cursor', async t => {
  const poll = basePoll(t), readAt = NOW + 90000;
  t.mock.method(Date, 'now', () => readAt);
  const initialAt = NOW - 20 * 60000, cachedReceipt = listed(1, initialAt, 60);
  const initial = certifiedBase(100, initialAt, [[initialAt, 60]], [cachedReceipt], ['2026-12-05'], [60]);
  initial.treasury.buy_to = [buyDestination];
  const paid = NOW - 8 * 60000, latestAt = NOW + 60000;
  const actual = certifiedBase(180, latestAt, [[initialAt, 60], [paid, 5], [latestAt, 125]],
    [listed(5, latestAt, 125), listed(3, paid, 5), cachedReceipt], ['2026-12-05', '2026-12-06'], [65, 125]);
  const broken = [
    b => b.treasury.minutes.push([latestAt / 1000, '9000']),
    b => b.treasury.hours.push({ n: 1 }),
    b => b.treasury.address = '0x0000000000000000000000000000000000000001',
    b => b.treasury.usdc = '0x0000000000000000000000000000000000000002',
    b => b.treasury.chain = 'ethereum',
    b => b.treasury.coverage = null,
    b => { b.treasury.as_of = iso(NOW + 300000); },
    b => { b.treasury.latest.splice(1, 1); },
  ];
  const supplied = broken.map(change => { const b = structuredClone(actual); change(b); return b; });
  supplied.push(actual);
  assert.equal(validTreasuryBase(initial, readAt, true), true);
  const s = await open(t, { file: initial, watch: true, strict: true, reread: async () => structuredClone(supplied.shift()) });
  const ws = WS.all.at(-1);
  ws.push(snap({ ...launchParts, events: [transfer(1, 'tout', 110, 2, NOW - 600000, 7), transfer(2, 'tin', 111, 3, paid, 5)], heads: cashHead(120, NOW - 420000) }));
  assert.equal(s.file.treasury.today, 65);
  assert.deepEqual(s.file.treasury_daily.spend, [7]);
  assert.equal(s.relay.reader.treasury.block, 120);
  for (const h of [cashHead(99999, NOW + 240000), cashHead(99999, NOW + 30000, 'ethereum')]) {
    ws.push({ t: 'd', seq: 2, ev: [], heads: h });
    assert.equal(s.treasuryLiveUntil(), null);
    assert.equal(s.relay.reader.treasury.block, 120, 'an invalid head cannot move the stream cursor');
  }
  for (const _ of broken) {
    await poll();
    assert.equal(s.file.treasury.block, 120);
    assert.equal(s.file.treasury.today, 65);
  }
  await poll();
  assert.equal(s.file.treasury.block, 180);
  assert.equal(s.file.treasury.today, 125);
  assert.deepEqual(s.file.treasury.latest.map(x => x.tx), [txHash(5), txHash(3), txHash(1)]);
  assert.deepEqual(s.file.treasury.buy_to, [buyDestination]);
  assert.deepEqual(s.file.treasury.outs.map(x => x.tx), [txHash(2)]);
  assert.deepEqual(s.file.treasury_daily.spend, [7, null], 'an incoming-only base proves no spend in the new day');
  assert.equal(s.relay.reader.treasury.block, 120, 'hourly cash cannot move through incomplete outgoing events');
  ws.push({ t: 'd', seq: 5, ev: [
    transfer(3, 'tout', 175, 4, NOW + 30000, 13),
    transfer(4, 'tin', 178, 5, latestAt, 125),
    transfer(5, 'tin', 181, 6, latestAt + 1000, 11),
  ], heads: cashHead(181, latestAt + 1000) });
  assert.equal(s.treasuryLiveUntil(), latestAt + 41000);
  assert.equal(s.file.treasury.today, 136, 'covered receipt counts once and newer observed money adds');
  assert.deepEqual(s.file.treasury_daily.spend, [7, 13]);
  assert.deepEqual(s.file.treasury.outs.map(x => x.tx), [txHash(4), txHash(2)]);
  assert.equal(WS.all.length, 1);
});

test('a dated legacy Treasury seed stays readable without letting the relay certify its figures', async t => {
  const poll = basePoll(t), readAt = NOW + 90000, at = NOW - 20 * 60000;
  t.mock.method(Date, 'now', () => readAt);
  const checked = certifiedBase(100, at, [[at, 60]], [listed(1, at, 60)], ['2026-12-05'], [60]);
  const legacy = structuredClone(checked);
  delete legacy.treasury.coverage;
  delete legacy.treasury.chain;
  const s = await open(t, { file: legacy, watch: true, strict: true, reread: async () => checked });
  WS.all.at(-1).push(snap({ ...launchParts, events: [], cover: {}, heads: cashHead(149, NOW + 30000) }));
  assert.equal(s.file.treasury.today, 60, 'legacy output remains visible at its own date');
  assert.equal(s.file.treasury.as_of, legacy.treasury.as_of);
  assert.equal(s.treasuryLiveUntil(), null, 'a newer relay cannot certify the older base');
  assert.equal(s.relay.reader.treasury, null);
  await poll();
  assert.ok(s.file.treasury.coverage, 'an independently checked copy of the same old height upgrades the seed');
  assert.match(WS.all.at(-1).url, /treasury=100/);
  WS.all.at(-1).push(snap({ ...launchParts, events: [], heads: cashHead(149, NOW + 65000) }));
  assert.equal(s.treasuryLiveUntil(), NOW + 105000);
});

for (const retainedByRelay of [true, false]) test(`the same Buyback tab withholds incomplete spending and keeps only observed receipts (${retainedByRelay ? 'payment retained' : 'payment out of retention'})`, async t => {
  let now = NOW + 120000, resolveBase;
  t.mock.method(Date, 'now', () => now);
  const yesterday = [NOW - 3600000, 1080];
  const dates = ['2026-12-05', '2026-12-06'];
  const initial = certifiedBase(145, NOW - 60000, [yesterday, [NOW - 60000, 20]], [listed(1, NOW - 60000, 20)], dates, [1080, 20]);
  initial.treasury.buy_to = [buyDestination];
  const checkpoint = certifiedBase(180, NOW + 60000, [yesterday, [NOW - 60000, 20], [NOW + 60000, 105]],
    [listed(4, NOW + 60000, 105), listed(1, NOW - 60000, 20)], dates, [1080, 125]);
  const s = await open(t, { file: initial, watch: true, strict: true, reread: () => new Promise(resolve => { resolveBase = resolve; }) });
  const doc = s.file;
  const old = WS.all.at(-1);
  const known = transfer(1, 'tout', 150, 2, NOW, 70);
  old.push(snap({ ...launchParts, events: [known], heads: cashHead(150, NOW) }));
  assert.deepEqual(doc.treasury_daily.spend, [null, 70]);
  old.close();
  await wait(10);
  const gap = WS.all.at(-1);
  assert.match(gap.url, /treasury=150\b/);
  const retained = transfer(2, 'tout', 155, 3, NOW + 30000, 30);
  const covered = transfer(3, 'tin', 178, 4, NOW + 60000, 105);
  const suffix = retainedByRelay ? [retained, covered] : [covered];
  const observed = retainedByRelay ? [30, 70] : [70];
  gap.push(snap({ ...launchParts, seq: 3, more: 1, cover: { treasury: 154 }, gap: { treasury: 154 },
    events: [], heads: cashHead(180, NOW + 60000) }));
  assert.deepEqual(doc.treasury_daily.spend, [null, null], 'the hole withdraws the daily spend figure as soon as it is known');
  assert.deepEqual(doc.treasury.outs.map(r => r.usd), [70], 'a partial snapshot changes no receipts');
  gap.push({ t: 'catch', ev: suffix });
  assert.deepEqual(doc.treasury.outs.map(r => r.usd), observed, 'only fully delivered outgoing receipts are kept');
  assert.ok(doc.treasury.outs.every(r => r.to === buyDestination));
  assert.equal(doc.treasury.today, 20, 'the retained tail cannot bridge incoming money by itself');
  assert.equal(s.treasuryLiveUntil(), null);
  await Promise.resolve();
  resolveBase(checkpoint);
  await wait(10);
  const joined = WS.all.at(-1);
  assert.notEqual(joined, gap);
  assert.match(joined.url, /treasury=153\b/, 'the incoming-only checkpoint does not skip the retained outgoing tail');
  assert.equal(s.file, doc, 'the page keeps its original document');
  joined.push(snap({ ...launchParts, seq: 4, cover: { treasury: 154 }, events: [known, ...suffix,
    transfer(4, 'tin', 181, 5, NOW + 90000, 11)], heads: cashHead(181, NOW + 90000) }));
  assert.deepEqual(doc.treasury.outs.map(r => r.usd), observed, 'already observed transfers are not listed twice');
  assert.equal(doc.treasury.today, 136);
  assert.equal(doc.treasury.inflow_24h, 1216);
  assert.equal(s.treasuryLiveUntil(), NOW + 130000);
  joined.push({ t: 'd', seq: 5, ev: [transfer(5, 'tout', 182, 6, NOW + 100000, 15)] });
  assert.deepEqual(doc.treasury.outs.map(r => r.usd), [15, ...observed]);
  assert.deepEqual(doc.treasury_daily.spend, [null, null], 'another payment cannot make an incomplete day complete');
  const nextDay = Date.parse('2026-12-07T00:00:02Z');
  now = nextDay + 1000;
  joined.push({ t: 'd', seq: 6, ev: [transfer(6, 'tout', 192, 7, nextDay, 20)], heads: cashHead(192, nextDay) });
  assert.deepEqual(doc.treasury_daily.dates, ['2026-12-05', '2026-12-06', '2026-12-07']);
  assert.deepEqual(doc.treasury_daily.spend, [null, null, 20]);
});

test('cold opening preserves an exact-origin verified Treasury amount; changed origins need covered evidence', async t => {
  const launch = { venues: [{ venue: 'bybit', symbol: 'VARUSDT' }], at: iso(NOW - 7200000) };
  for (const mode of ['same', 'covered', 'unknown']) {
    const f = base(); f.treasury.since_launch = 951.51;
    f.treasury.minutes_from = NOW / 1000 - 5400;
    const origin = mode === 'same' ? NOW - 7200000 : mode === 'covered' ? NOW - 3600000 : NOW - 10800000;
    const s = await open(t, { file: f });
    WS.all.at(-1).push(snap({ events: [], launch, first: { trade: iso(origin), launch_price: null } }));
    assert.equal(s.file.treasury.since_launch, mode === 'same' ? 951.51 : mode === 'covered' ? 1000 : null, mode);
  }
});
