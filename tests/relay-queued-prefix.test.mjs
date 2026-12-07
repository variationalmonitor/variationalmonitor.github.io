import test from 'node:test';
import assert from 'node:assert/strict';
import { stampRig, FROM, TO, RECIPIENT } from './relay-stamp-kit.mjs';
import { chain, object, tr, A, ZERO, DIST, hashOf, TS0 } from './relay-audit-kit.mjs';
import { stampLogs } from '../relay/chain.js';

async function backlog(t, options = {}) {
  const s = await stampRig({ mode: 'warm', native: true, ...options });
  t.after(() => s.close());
  const [whole] = s.r.lgQueue;
  const ranges = [];
  for (let from = FROM; from <= TO; from += 10) {
    const to = Math.min(TO, from + 9);
    const raw = whole.raw.filter(log => Number(log.blockNumber) >= from && Number(log.blockNumber) <= to);
    const headerTimes = new Map(raw.map(log => {
      const key = Number(log.blockNumber) + ':' + log.blockHash;
      return [key, whole.headerTimes.get(key)];
    }).filter(([, value]) => value));
    ranges.push({ ...whole, from, to, toHash: hashOf(to), toTs: TS0 + to * 12,
      raw, headerTimes });
  }
  s.r.lgQueue.splice(0, 1, ...ranges);
  s.r.ticks.n++;
  const calls = [], rpc = s.r.token.rpc, original = rpc.fetchImpl;
  const refusals = { answer: null };
  rpc.fetchImpl = (url, init) => {
    const batch = [].concat(JSON.parse(init.body));
    const logs = batch.find(call => call.method === 'eth_getLogs');
    if (logs) {
      const [p] = logs.params;
      const request = { host: new URL(url).hostname, from: Number(p.fromBlock), to: Number(p.toBlock) };
      calls.push(request);
      if (refusals.answer) {
        const response = refusals.answer(request, batch);
        if (response) return response;
      }
    }
    return original(url, init);
  };
  return { ...s, calls, ranges, refusals, end: 59 };
}

function interceptHeaders(s, fault) {
  const rpc = s.r.token.rpc, original = rpc.fetchImpl;
  rpc.fetchImpl = (url, init) => {
    const calls = [].concat(JSON.parse(init.body));
    if (calls.every(c => c.method === 'eth_getBlockByNumber')) {
      fault(new URL(url).hostname, calls.map(c => Number(c.params[0])));
    }
    return original(url, init);
  };
}

async function finish(s) {
  for (let i = 0; i < 12 && s.r.ledger.cursor < TO; i++) await s.feed();
  assert.equal(s.r.ledger.cursor, TO);
  assert.equal(s.r.ledger.s.transfers, 201);
  assert.equal(BigInt(s.o.st.db.prepare('SELECT bal FROM lg_addr WHERE a = ?').get(RECIPIENT).bal), 201n * 10n ** 18n);
  const rows = s.o.st.db.prepare('SELECT block, ts FROM lg_log ORDER BY block, idx').all();
  assert.deepEqual(rows.map(r => [r.block, r.ts]), Array.from({ length: 201 }, (_, i) => [FROM + i, TS0 + (FROM + i) * 12]));
}

test('an older adjacent prefix uses two fresh lists while preserving the original queue through a partial commit', async t => {
  const s = await backlog(t, { env: { LEDGER_CAP: '25' } });
  const first = await s.feed();
  assert.equal(first.cursor, 34);
  assert.equal(first.transfers, 25);
  assert.deepEqual(s.calls.map(({ from, to }) => [from, to]), [[FROM, s.end], [FROM, s.end]]);
  assert.equal(new Set(s.calls.map(r => r.host)).size, 2);
  assert.deepEqual(s.r.lgQueue, s.ranges, 'fresh proof is separate from the original queued lists');
  assert.deepEqual([s.r.lgStamp.range.from, s.r.lgStamp.range.to], [35, s.end]);
  await finish(s);
  assert.ok(s.calls.slice(2).every(r => r.from > s.end && r.to - r.from < 10), 'near-head ranges retain their ordinary path');
});

test('a provider width refusal or split list leaves small queued proofs available without repeating the wider probe', async t => {
  for (const variant of ['width', 'split']) {
    const s = await backlog(t, { env: { LEDGER_CAP: '25' } });
    s.refusals.answer = (r, calls) => {
      if (r.to-r.from < 10) return null;
      if (variant === 'width') {
        return new Response(JSON.stringify(calls.map(c => ({ id: c.id, error: { code: -32000, message: 'query returned too many results' } }))));
      }
      if (r.host === 'e2.example') {
        return new Response(JSON.stringify(calls.map(c => ({ id: c.id, error: { code: -32602, message: 'archive data unavailable' } }))));
      }
      if (r.host === 'e0.example') return null;
      return new Response(JSON.stringify(calls.map(c => ({ id:c.id, result: c.method === 'eth_getLogs' ? [] : {
        number:c.params[0], hash:hashOf(Number(c.params[0])), timestamp:'0x'+(TS0+Number(c.params[0])*12).toString(16)
      } }))));
    };
    await s.feed();
    assert.equal(s.r.ledger.cursor, FROM - 1, variant);
    assert.equal(s.o.st.db.prepare('SELECT count(*) AS n FROM lg_log').get().n, 0, variant);
    assert.deepEqual(s.r.lgQueue, s.ranges, variant);
    const wider = s.calls.filter(r => r.to-r.from >= 10).length;
    assert.ok(wider > 0, variant);
    await finish(s);
    assert.equal(s.calls.filter(r => r.to-r.from >= 10).length, wider, variant);
  }
});

test('one fresh wider vote is kept across feeds without retiring the original raw queue', async t => {
  const s = await backlog(t, { env: { LEDGER_CAP: '25' } });
  let secondSourceAvailable = false;
  s.refusals.answer = ({ host, from, to }) => to - from >= 10 && host !== 'e0.example' && !secondSourceAvailable ?
    new Response(null, { status: 503 }) : null;
  await s.feed();
  assert.equal(s.r.ledger.cursor, FROM - 1);
  assert.equal(s.r.lgProof.wide, true);
  assert.equal(s.r.lgProof.votes.length, 1);
  assert.deepEqual(s.r.lgQueue, s.ranges);
  secondSourceAvailable = true;
  await s.feed();
  assert.equal(s.r.ledger.cursor, 34);
  assert.deepEqual(s.r.lgQueue, s.ranges);
  assert.equal(s.calls.filter(r => r.host === 'e0.example' && r.to === s.end).length, 1);
  await finish(s);
});

test('a lost wider proof after partial application keeps the overlapping original list until its suffix is proved', async t => {
  const s = await backlog(t, { env: { LEDGER_CAP: '25' } });
  await s.feed();
  assert.equal(s.r.ledger.cursor, 34);
  const partial = s.ranges.find(r => r.from === 30);
  s.w.hashes[s.end] = hashOf(s.end, 'aa');
  await s.feed();
  assert.equal(s.r.ledger.cursor, 34);
  assert.equal(s.r.lgStamp, null);
  assert.equal(s.r.lgQueue[0], partial);
  s.w.hashes[s.end] = hashOf(s.end);
  await finish(s);
  assert.ok(s.calls.some(r => r.from === 35 && r.to === 39), 'the original whole list is never treated as a smaller vote');
});

test('wider timestamp outages fall back to valid original evidence and hold when small ranges lack it', async t => {
  for (const keepWarm of [true, false]) {
    const s = await backlog(t, { native:false });
    if (!keepWarm) for (const r of s.ranges) r.headerTimes.clear();
    const ends = new Set([FROM - 1, ...s.ranges.map(r => r.to)]);
    let outage = true;
    interceptHeaders(s, (_, blocks) => {
      if (outage && blocks.some(n => !ends.has(n))) throw new Error('timeout');
    });
    await s.feed();
    assert.equal(s.r.ledger.cursor, FROM - 1);
    assert.equal(s.r.lgStamp.wideStalls, 1);
    await s.feed();
    assert.equal(s.r.lgStamp, null, 'two feeds with no verified height give the original queue its turn');
    assert.equal(s.r.ledger.cursor, FROM - 1);
    assert.deepEqual(s.r.lgQueue, s.ranges);
    await s.feed();
    assert.equal(s.r.ledger.cursor, keepWarm ? TO : FROM - 1);
    assert.equal(s.o.st.db.prepare('SELECT count(*) AS n FROM lg_log').get().n, keepWarm ? 201 : 0);
    outage = false;
    await finish(s);
    assert.equal(s.calls.filter(r => r.from === FROM && r.to === s.end).length, 2, 'the unproductive width was not retried');
  }
});

test('verified timestamp progress and the configured supplemental retry keep a useful wider prefix', async t => {
  const s = await backlog(t, { corroborator: true, lie: (i, method, _, result) =>
    i === 1 && method === 'eth_getLogs' ? result.map(log => ({ ...log, blockTimestamp: '0x0' })) : result });
  const supplement = 'arbitrum-one-rpc.publicnode.com';
  const ends = new Set([FROM - 1, ...s.ranges.map(r => r.to)]);
  let misses = 0;
  interceptHeaders(s, (host, blocks) => {
    if (blocks.some(n => !ends.has(n)) && (host !== supplement || misses++ === 0)) throw new Error('timeout');
  });
  for (let i = 1; i <= 3; i++) {
    await s.feed();
    assert.equal(s.r.ledger.cursor, FROM - 1);
    assert.equal(s.r.lgStamp.wideStalls, i);
  }
  const stamped = s.r.lgStamp.times.size;
  await s.feed();
  assert.equal(s.r.ledger.cursor, FROM - 1);
  assert.equal(s.r.lgStamp.wideStalls, 0);
  assert.ok(s.r.lgStamp.times.size > stamped);
  assert.deepEqual(s.r.lgQueue, s.ranges);
  await finish(s);
  assert.ok(s.calls.every(r => r.from === FROM || r.from > s.end));
});

test('a stalled wider end boundary yields to the earlier original ranges without advancing past the unknown boundary', async t => {
  const s = await backlog(t, { env: { LEDGER_CAP: '25' } });
  await s.feed();
  assert.equal(s.r.ledger.cursor, 34);
  let outage = true;
  interceptHeaders(s, (_, blocks) => { if (outage && blocks.includes(s.end)) throw new Error('timeout'); });
  await s.feed();
  assert.equal(s.r.ledger.cursor, 34);
  await s.feed();
  assert.equal(s.r.ledger.cursor, 34);
  assert.equal(s.r.lgStamp, null);
  for (let i = 0; i < 5; i++) await s.feed();
  assert.equal(s.r.ledger.cursor, 49);
  assert.equal(s.r.ledger.s.transfers, 40);
  outage = false;
  await finish(s);
});

test('wider classification calls that cannot fit the source fall back without fabricating categories', async t => {
  const blocks = Array.from({ length: TO - FROM + 1 }, (_, i) => FROM + i);
  const transfers = blocks.flatMap(n => [tr(n, 0, ZERO, DIST, 1), tr(n, 1, DIST, A(1200+n), 1)]);
  const w = chain(transfers, { head: TO });
  const o = object(w, { launch: { token_block: 1, from_block: 1 }, env: { LEDGER_LAG_S: '36' } });
  const r = await o.start();
  t.after(() => o.st.db.close());
  r.ledger.apply({ from: 1, to: FROM - 1, ts: TS0 + (FROM - 1) * 12, hash: hashOf(FROM - 1), transfers: [] });
  const token = r.token;
  token.reader.next = TO + 1;
  token.rpc.alive = [0, 1, 2];
  token.rpc.headOf = new Map([[0, TO], [1, TO], [2, TO]]);
  const raw = await token.rpc.call('eth_getLogs', [{ address: token.key.split(':')[1],
    fromBlock:'0x'+FROM.toString(16), toBlock:'0x'+TO.toString(16) }]);
  const stamped = await stampLogs(token.rpc, raw.map(log => ({ kind:'transfer', log })));
  token.reader.ranges = blocks.filter((_, i) => i % 10 === 0).map(from => {
    const to = Math.min(TO, from + 9);
    return { from, to, toHash:hashOf(to), toTs: TS0 + to*12, at:0 };
  });
  await r.toLedger(FROM, TO, null, stamped, { feed:false });
  r.ticks.n++;
  const prior = [...r.lgQueue], original = token.rpc.fetchImpl, widths = [];
  token.rpc.fetchImpl = (url, init) => {
    const calls = [].concat(JSON.parse(init.body));
    if (calls.every(c => c.method === 'eth_getCode')) {
      widths.push(calls.length);
      if (calls.length > 4) return new Response(null, { status:413 });
    }
    return original(url, init);
  };
  for (let i = 0; i < 3; i++) await r.feedLedger();
  assert.ok(widths.length > 0 && widths.every(width => width > 4));
  assert.equal(r.lgStamp, null, 'repeated classification failures give the small original ranges their turn');
  assert.deepEqual(r.lgQueue, prior);
  assert.equal(r.ledger.cursor, FROM - 1);
  assert.equal(o.st.db.prepare('SELECT count(*) AS n FROM lg_log').get().n, 0);
  const failed = widths.length;
  for (let i = 0; i < 8 && r.ledger.cursor < TO; i++) await r.feedLedger();
  const result = r.ledger.wire().genesis;
  assert.equal(r.ledger.cursor, TO);
  assert.equal(r.ledger.s.transfers, 402);
  assert.deepEqual([result.claimed, result.recipients, result.held], [201, 201, 201]);
  assert.ok(widths.slice(failed).every(width => width <= 4));
});

test('a current predecessor disagreement stops before applying a wider prefix, holding all original entries', async t => {
  const s = await backlog(t);
  s.w.hashes[FROM - 1] = hashOf(FROM - 1, 'aa');
  await s.feed();
  assert.equal(s.r.ledger.cursor, FROM - 1);
  assert.equal(s.r.lgc.status, 'stopped');
  assert.match(s.r.ledgerErr, /reorganisation/);
  assert.deepEqual(s.r.lgQueue, s.ranges);
});

test('a reset while two fresh votes are in flight cannot apply to the replacement ledger', async t => {
  const s = await backlog(t);
  let reset = false;
  s.w.after = async kind => {
    if (kind === 'agreement' && !reset) { reset = true; await s.r.reset('offline-fixture'); }
  };
  await s.feed();
  assert.equal(reset, true);
  assert.equal(s.r.lgStamp, null);
  assert.equal(s.r.ledger, null);
  assert.equal(s.o.st.db.prepare('SELECT count(*) AS n FROM lg_log').get().n, 0);
});
