import test from 'node:test';
import assert from 'node:assert/strict';
import { Rpc, LogReader, treasuryFilters, treasuryEvents, TREASURY, TRANSFER, pad } from '../relay/chain.js';
import { object, chain, hashOf, TS0 } from './relay-audit-kit.mjs';
import { recordedChain } from './relay-stub.mjs';

const hex = n => '0x' + n.toString(16);
const amountWord = n => "0x" + n.toString(16).padStart(64, "0");
async function rig(t) {
  const ts = b => TS0 + b * 12, payment = { address: TREASURY.usdc, topics: [TRANSFER, pad('0x' + '11'.repeat(20)), pad(TREASURY.address)],
    data: amountWord(37500000), blockNumber: hex(110), blockHash: hashOf(110), logIndex: hex(0), transactionHash: '0x' + 'aa'.repeat(32), blockTimestamp: hex(ts(110)) };
  const w = { bad: false };
  const fake = recordedChain({ head: 120, headTs: ts(120), logs: [payment], hashes: {},
    times: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [hex(100 + i), hex(ts(100 + i))])) });
  const rpc = new Rpc(['https://a.example', 'https://b.example', 'https://c.example'], { fetchImpl: (...args) => w.bad ? Promise.reject(new Error('fixture outage')) : fake(...args), timeoutMs: 100 });
  const o = object(chain([]), { env: { TREASURY: 'enabled' } }); t.after(() => o.st.db.close());
  const r = await o.start();
  r.treasury = { rpc, ok: null, reader: new LogReader({ rpc, filters: treasuryFilters(), from: 100, confirm: 0, span: 5, maxRanges: 1, readMs: 1200, headMs: 200 }) };
  return { o, r, w, ts };
}

test('Treasury announces only completed blocks, including empty ranges before a receipt', async t => {
  const { r, ts } = await rig(t);
  for (let poll = 0; poll < 3; poll++) {
    await r.pollTreasury();
    const end = r.treasury.reader.next - 1;
    assert.ok(end < 120);
    assert.deepEqual(r.hub.heads.treasury, { chain: 'arbitrum', n: end, ts: ts(end), processed: true });
    const payments = JSON.parse(r.hub.snapshot({ treasury: '99' })[0]).events.filter(x => x[1] === 'tin');
    assert.equal(payments.reduce((s, x) => s + x[2].usd, 0), end < 110 ? 0 : 37.5);
  }
});

test('handover or source failure cannot advance the Treasury watermark', async t => {
  const { r, w } = await rig(t);
  await r.pollTreasury(); const held = structuredClone(r.hub.heads.treasury), cursor = r.treasury.reader.next;
  const events = r.hub.events; r.hub.events = () => { throw new Error('handover refused'); };
  await r.pollTreasury();
  assert.deepEqual(r.hub.heads.treasury, held); assert.equal(r.treasury.reader.next, cursor); assert.equal(r.treasury.ok, false);
  r.hub.events = events; w.bad = true; await r.pollTreasury();
  assert.deepEqual(r.hub.heads.treasury, held); assert.equal(r.treasury.reader.next, cursor);
});

test('Treasury keeps its working range width during transport cooldown', async t => {
  let now = Date.now(), throttle = true;
  t.mock.method(Date, 'now', () => now);
  const widths = [], source = recordedChain({ head: 199, headTs: midnight + 80, logs: [], hashes: {} });
  const rpc = new Rpc(['https://a.example', 'https://b.example'], { timeoutMs: 100, fetchImpl: (url, init) => {
    const f = [].concat(JSON.parse(init.body)).find(c => c.method === 'eth_getLogs')?.params[0];
    if (f) {
      widths.push(Number(f.toBlock) - Number(f.fromBlock) + 1);
      if (throttle) return new Response(null, { status: 429, headers: { 'Retry-After': '20' } });
    }
    return source(url, init);
  } });
  const reader = new LogReader({ rpc, filters: treasuryFilters(), from: 100, span: 100, maxRanges: 1 });
  await assert.rejects(reader.poll(), /HTTP 429/);
  assert.deepEqual(widths, [100, 100]);
  assert.equal(reader.next, 100);
  assert.equal(reader.span, 100);
  now += 20001;
  throttle = false;
  await reader.poll();
  assert.deepEqual(widths, [100, 100, 100, 100]);
  assert.equal(reader.next, 200, 'both sources can prove the full empty range once available');
});

test('an advertised pause survives a relay checkpoint and expiry permits the provider again', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const urls = ['https://a.example/first', 'https://b.example', 'https://c.example'];
  const w = chain([], { head: 100, urls: urls.map(url => new URL(url).origin) });
  w.rpc = () => new Rpc(urls, { fetchImpl: w.fetchImpl });
  const o = object(w, { env: { TREASURY: 'on', CHAIN_RPC: JSON.stringify({ arbitrum: urls }) } });
  t.after(() => o.st.db.close());
  const first = await o.start();
  first.treasury.rpc.noteHttp(0, new Response(null, { status: 429, headers: { 'Retry-After': '120' } }));
  assert.equal(first.saveDue, true);
  await first.save(now);
  const resumed = await o.again().start(), rpc = resumed.treasury.rpc;
  assert.equal(rpc.paused(0), true);
  w.calls.length = 0;
  assert.deepEqual((await rpc.heads()).map(h => h.i).sort(), [1, 2]);
  assert.deepEqual(w.calls.sort(), [1, 2]);
  now += 120001;
  assert.equal(rpc.paused(0), false);
  w.calls.length = 0;
  await rpc.heads();
  assert.ok(w.calls.includes(0));
});

test('restart discards a legacy provider-tip clock before serving state, retaining a certified cursor', async t => {
  const { o, r } = await rig(t);
  await r.pollTreasury(); await r.save(Date.now());
  const saved = o.store.get('state');
  saved.hub.heads.treasury = { chain: 'arbitrum', n: 120, ts: TS0 + 1440 };
  const next = object(chain([]), { env: { TREASURY: 'enabled' }, store: o.store }); t.after(() => next.st.db.close());
  await next.r.ready;
  assert.equal(next.r.hub.heads.treasury, null);
  saved.hub.heads.treasury = { chain: 'arbitrum', n: saved.cursors.treasury.next - 1, ts: TS0 + 1248, processed: true };
  const good = object(chain([]), { env: { TREASURY: 'enabled' }, store: o.store }); t.after(() => good.st.db.close());
  await good.r.ready;
  assert.deepEqual(good.r.hub.heads.treasury, saved.hub.heads.treasury);
});

const midnight = Date.parse('2026-12-04T00:00:00Z') / 1000;
const funding = (block, index, time, hash) => ({ address: TREASURY.usdc, topics: [TRANSFER, pad('0x' + '11'.repeat(20)), pad(TREASURY.address)],
  data: amountWord(37500000), blockNumber: hex(block), blockHash: hash, logIndex: hex(index), transactionHash: hashOf(1000 + index), blockTimestamp: hex(time) });
for (const mode of ['empty', 'funding', 'minority-empty', 'minority-money', 'minority-omits', 'partial', 'native-date', 'interior-date', 'no-quorum']) {
  test(`Treasury agreement covers complete lists, the end clock and event dates (${mode})`, async t => {
    const urls = ['https://a.example', 'https://b.example', 'https://c.example'], split = mode.startsWith('minority');
    const recordings = urls.map((_, i) => {
      const fork = split && i === 0, hash = hashOf(105, fork ? 'a' : 'b'), endTime = midnight + (fork ? -1 : 1);
      const n = mode === 'empty' || mode === 'minority-empty' ? 0 : mode === 'minority-money' ? (i === 0 ? 1 : 0) :
        mode === 'minority-omits' ? (i === 0 ? 0 : 1) : mode === 'partial' ? (i === 0 ? 1 : 2) : mode === 'no-quorum' ? i : 1;
      const block = mode === 'interior-date' ? 104 : 105, ownHash = block === 105 ? hash : hashOf(104);
      const native = mode.endsWith('date') && i === 0 ? midnight - 1 : endTime;
      return recordedChain({ logs: Array.from({ length: n }, (_, j) => funding(block, j, native, ownHash)), head: i === 0 ? 113 : 112,
        headTs: midnight + 12, hashes: { [hex(105)]: hash, [hex(104)]: hashOf(104) }, times: { [hex(105)]: hex(endTime), [hex(104)]: hex(midnight) } });
    });
    const rpc = new Rpc(urls, { timeoutMs: 100, fetchImpl: (url, init) => recordings[urls.indexOf(url)](url, init) });
    const o = object(chain([]), { env: { TREASURY: 'enabled' } }); t.after(() => o.st.db.close());
    const r = await o.start(), from = mode === 'interior-date' ? 104 : 105;
    r.treasury = { rpc, ok: null, reader: new LogReader({ rpc, filters: treasuryFilters(), from, confirm: 0, span: 106 - from, maxRanges: 1, readMs: 1500, headMs: 200 }) };
    await r.pollTreasury();
    const events = JSON.parse(r.hub.snapshot({ treasury: String(from - 1) })[0]).events.filter(e => e[1] === 'tin');
    if (mode === 'no-quorum') {
      assert.equal(r.treasury.reader.next, from); assert.equal(r.hub.heads.treasury, undefined); assert.equal(events.length, 0); return;
    }
    assert.equal(r.hub.heads.treasury.n, 105); assert.equal(r.hub.heads.treasury.ts, midnight + 1);
    const expected = ['empty', 'minority-empty', 'minority-money'].includes(mode) ? 0 : mode === 'partial' ? 75 : 37.5;
    assert.equal(events.reduce((v, e) => v + e[2].usd, 0), expected);
    for (const [, , e] of events) assert.equal(Date.parse(e.ts) / 1000, mode === 'interior-date' ? midnight : midnight + 1);
  });
}

test('a missing receipt header holds the entire range when native time is unavailable', async t => {
  const hash = hashOf(104), logs = [funding(104, 0, midnight, hash)];
  delete logs[0].blockTimestamp;
  const source = recordedChain({ head: 110, headTs: midnight + 5, logs, hashes: {}, times: { [hex(105)]: hex(midnight + 1) } });
  const rpc = new Rpc(['https://a.example', 'https://b.example'], { timeoutMs: 100, fetchImpl: async (url, init) => {
    const got = await source(url, init), body = await got.json(), raw = JSON.parse(init.body), calls = [].concat(raw), data = [].concat(body);
    for (let j = 0; j < calls.length; j++) if (calls[j].method === 'eth_getBlockByNumber' && calls[j].params[0] === hex(104)) data[j].result = null;
    return new Response(JSON.stringify(Array.isArray(body) ? data : data[0]), { status: 200 });
  } });
  const reader = new LogReader({ rpc, filters: treasuryFilters(), from: 104, span: 2, maxRanges: 1, readMs: 100, headMs: 20 });
  await assert.rejects(reader.poll()); assert.equal(reader.next, 104); assert.equal(reader.processed, undefined);
});

test('matching native dates keep the fast path; missing, conflicting and out-of-range dates require actual headers', async () => {
  for (const mode of ['matching', 'missing', 'conflicting', 'beyond-end']) {
    const urls = ['https://a.example', 'https://b.example', 'https://c.example'];
    let headers = 0;
    const sources = urls.map((_, i) => {
      const log = funding(104, 0, mode === 'beyond-end' ? midnight + 100 : mode === 'conflicting' && i === 0 ? midnight - 2 : midnight, hashOf(104));
      if (mode === 'missing' && i === 0) delete log.blockTimestamp;
      return recordedChain({ logs: [log], head: 105, headTs: midnight + 1, hashes: {}, times: { [hex(104)]: hex(midnight), [hex(105)]: hex(midnight + 1) } });
    });
    const rpc = new Rpc(urls, { fetchImpl: (url, init) => {
      const calls = [].concat(JSON.parse(init.body));
      if (calls.some(c => c.method === 'eth_getBlockByNumber' && c.params[0] === hex(104))) headers++;
      return sources[urls.indexOf(url)](url, init);
    } });
    const r = new LogReader({ rpc, filters: treasuryFilters(), from: 104, span: 2, maxRanges: 1 });
    const got = await r.poll();
    assert.equal(got.logs[0].ts, midnight, mode); assert.equal(r.processed.ts, midnight + 1);
    assert.equal(headers, mode === 'matching' ? 0 : 1, mode);
    assert.equal(rpc.stats.requests, mode === 'matching' ? 5 : 6, mode);
  }
});

test('duplicate endpoint URLs cannot self-vote, while explicit single-source local fixtures remain supported', async () => {
  const a = 'https://a.example', b = 'https://b.example', log = funding(105, 0, midnight, hashOf(105));
  const source = logs => recordedChain({ head: 105, headTs: midnight, logs, hashes: {}, times: { [hex(105)]: hex(midnight) } });
  const yes = source([log]), no = source([]);
  for (const urls of [[a, a], [a, a + '/'], [a, a, b]]) {
    const rpc = new Rpc(urls, { fetchImpl: (url, init) => (url === b ? no : yes)(url, init) });
    const r = new LogReader({ rpc, filters: treasuryFilters(), from: 105, maxRanges: 1 });
    await assert.rejects(r.poll(), /independent agreement|a range waits for a second endpoint/);
    assert.equal(r.next, 105); assert.equal(r.processed, undefined);
  }
  for (const urls of [[a], [a, a, b]]) {
    const r = new LogReader({ rpc: new Rpc(urls, { fetchImpl: yes }), filters: treasuryFilters(), from: 105, maxRanges: 1 });
    assert.equal((await r.poll()).logs.length, 1); assert.equal(r.next, 106);
  }
});

test('both Treasury directions vote amounts and use corrected dates despite source order or optional-time differences', async () => {
  for (const mode of ['minority-amount', 'incorrect-native', 'order', 'missing-native']) {
    const urls = ['https://a.example', 'https://b.example', 'https://c.example'];
    const sources = urls.map((_, i) => {
      const logs = [105, 106, 107].map((b, j) => funding(b, j, midnight + b - 104, hashOf(b)));
      logs[0].data = amountWord((mode === 'minority-amount' && i === 0 ? 4 : 3) * 1e6);
      logs[1].data = amountWord(1125000); logs[1].topics = [TRANSFER, pad(TREASURY.address), pad('0x' + '22'.repeat(20))];
      logs[2].data = amountWord(13e6);
      if (mode === 'incorrect-native' && i === 0) for (const l of logs) l.blockTimestamp = hex(midnight - 1);
      if (mode === 'missing-native' && i === 0) for (const l of logs) delete l.blockTimestamp;
      if (i === 1) logs.reverse();
      return recordedChain({ logs, head: 108, headTs: midnight + 4, hashes: {}, times: Object.fromEntries([105, 106, 107, 108].map(b => [hex(b), hex(midnight + b - 104)])) });
    });
    const rpc = new Rpc(urls, { fetchImpl: (url, init) => sources[urls.indexOf(url)](url, init) });
    const r = new LogReader({ rpc, filters: treasuryFilters(), from: 105, span: 4, maxRanges: 1 });
    const got = await r.poll(), events = treasuryEvents(got.logs, TREASURY);
    assert.equal(events.filter(([k]) => k === 'tin').reduce((sum, [, e]) => sum + e.usd, 0), 16, mode);
    assert.equal(events.filter(([k]) => k === 'tout').reduce((sum, [, e]) => sum + e.usd, 0), 1.125, mode);
    assert.deepEqual(got.logs.map(x => x.ts), [midnight + 1, midnight + 2, midnight + 3], mode);
    assert.equal(r.next, 109);
  }
});
