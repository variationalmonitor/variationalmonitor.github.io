import test from 'node:test';
import assert from 'node:assert/strict';
import { stampRig, TO, RECIPIENT } from './relay-stamp-kit.mjs';
import { stampLedgerLogs, agreedRange, agreedClaimRange, checkLedgerRange, Rpc, tokenFilters } from '../relay/chain.js';
import { factsOf } from '../relay/worker.js';
import { A, hashOf, TS0, TOKEN } from './relay-audit-kit.mjs';
import { recordedChain } from './relay-stub.mjs';

const requests = (s, type) => s.requests.filter(x => x.type === type);
const completedBlocks = (s) => requests(s, 'timestamps').filter(x => x.completed).flatMap(x => x.blocks);
const paused = async (t, opts = {}) => {
  const s = await stampRig({ interrupt: true, ...opts }); t.after(() => s.close());
  await s.feed();
  assert.equal(s.r.ledger.cursor, 9);
  assert.equal(s.r.lgStamp.times.size, 101);
  s.w.interrupt = false;
  return s;
};

test('400 ms calls: cold quorum and timestamp batches finish within one 1500 ms feed', async (t) => {
  const s = await stampRig({ delay: 400 }); t.after(() => s.close());
  assert.equal(s.r.cfg.LEDGER_MS, 1500);
  const first = await s.feed();
  assert.equal(first.cursor, TO);
  assert.equal(requests(s, 'agreement').length, 2);
  assert.ok(first.step.read_ms >= 375, 'the catch-up agreement is included in stage timing');
  assert.equal(s.r.ledger.s.transfers, 201);
  assert.equal(s.r.lgStamp, null);
  assert.equal(requests(s, 'agreement').length, 2, 'the agreed logs are not fetched again');
  for (let b = 10; b < 110; b++) assert.equal(completedBlocks(s).filter(x => x === b).length, 1);
  assert.equal(requests(s, 'classification').length, 0);
  const n = s.requests.length; await s.feed(); assert.equal(s.requests.length, n);
});

test('warm queued ranges keep their existing one-confirmation path and do not restamp', async (t) => {
  const s = await stampRig({ mode: 'warm' }); t.after(() => s.close()); await s.feed();
  assert.equal(s.r.ledger.cursor, TO); assert.equal(s.r.ledger.s.transfers, 201);
  assert.equal(requests(s, 'agreement').length, 1); assert.equal(requests(s, 'timestamps').length, 0);
});

test('a queued minority replaced by the two agreeing sources resumes only the accepted logs', async (t) => {
  const s = await paused(t, { mode: 'replacement' });
  assert.equal(requests(s, 'agreement').length, 2);
  await s.feed();
  assert.equal(s.r.ledger.cursor, TO); assert.equal(s.r.ledger.s.transfers, 201);
  const row = s.o.st.db.prepare('SELECT bal FROM lg_addr WHERE a = ?').get(RECIPIENT);
  assert.equal(BigInt(row.bal), 201n * 10n ** 18n, 'the minority source double amount is never applied');
  assert.equal(requests(s, 'agreement').length, 2);
  assert.equal(completedBlocks(s).filter(x => x === 10).length, 1);
});

test('a changed committed anchor stops instead of committing the retained range', async (t) => {
  const s = await paused(t); s.w.hashes[9] = hashOf(9, 'aa');
  await s.feed();
  assert.equal(s.r.ledger.cursor, 9); assert.equal(s.r.lgc.status, 'stopped');
  assert.equal(s.r.lgStamp, null); assert.match(s.r.ledgerErr, /hash was/);
});

test('a changed range-end hash discards pending work; only a fresh two-source agreement can apply it', async (t) => {
  const s = await paused(t); s.w.hashes[TO] = hashOf(TO, 'aa');
  await s.feed(); assert.equal(s.r.ledger.cursor, 9); assert.equal(s.r.lgStamp, null);
  await s.feed(); assert.equal(s.r.ledger.cursor, TO);
  assert.equal(requests(s, 'agreement').length, 4);
  assert.equal(s.r.ledger.log.hash.hash, s.w.hashes[TO]);
});

test('a header for another block hash, even with a plausible timestamp, cannot stamp an agreed log', async (t) => {
  const s = await paused(t);
  s.w.header = (b, v) => parseInt(b, 16) === 110 ? { ...v, hash: hashOf(110, 'aa') } : v;
  await s.feed(); assert.equal(s.r.ledger.cursor, 9); assert.equal(s.r.lgStamp, null);
  s.w.header = null; await s.feed(); assert.equal(s.r.ledger.cursor, TO);
  assert.equal(requests(s, 'agreement').length, 4);
});

test('accepted launch-fact replacement invalidates the unfinished source proof', async (t) => {
  const s = await paused(t);
  s.o.setFacts({ names: { [RECIPIENT]: 'Updated fixture name' } });
  await s.r.readOperator(Date.now());
  await s.r.ledgerFacts(factsOf(s.r.operator, null), Date.now());
  await s.feed(); assert.equal(s.r.ledger.cursor, TO);
  assert.equal(requests(s, 'agreement').length, 4);
  assert.equal(completedBlocks(s).filter(x => x === 10).length, 2);
});

test('a different chain with the same numeric block range never inherits the timestamp memo', async (t) => {
  const s = await paused(t);
  const old = s.r.ledger;
  s.o.setFacts({ chain: 'ethereum' }); s.r.rpcs.set('ethereum', s.w.rpc());
  await s.r.readOperator(Date.now()); await s.r.arrange(factsOf(s.r.operator, null), Date.now());
  s.readyReader(); s.r.ledger.setKinds({ [RECIPIENT]: { kind: 'wallet' } });
  await s.feed();
  assert.notEqual(s.r.ledger, old); assert.match(s.r.ledger.cfg.key, /^ethereum:/);
  assert.equal(s.r.ledger.cursor, TO); assert.equal(requests(s, 'agreement').length, 4);
  assert.equal(completedBlocks(s).filter(x => x === 10).length, 2);
});

test('a changed in-memory cursor/anchor cannot reuse proof for its old range', async (t) => {
  const s = await paused(t);
  s.r.ledger.apply({ from: 10, to: 10, ts: 1774900120, transfers: [], hash: hashOf(10) });
  await s.feed();
  assert.equal(s.r.ledger.cursor, TO); assert.equal(s.r.ledger.s.transfers, 200);
  assert.equal(requests(s, 'agreement').length, 4);
});

test('an eviction re-reads unfinished work, keeping only committed history', async (t) => {
  const s = await paused(t); await s.r.save(Date.now());
  const again = s.o.again(); await again.start();
  assert.equal(again.r.lgStamp, null);
  again.r.token.reader.next = TO + 1;
  await again.r.feedLedger();
  assert.equal(again.r.ledger.cursor, TO); assert.equal(again.r.ledger.s.transfers, 201);
  assert.equal(requests(s, 'agreement').length, 4);
});

test('reset during an awaited timestamp response clears the pending range and cannot commit into the replacement ledger', async (t) => {
  const s = await paused(t);
  let reset = false;
  s.w.after = async type => {
    if (type === 'timestamps' && !reset) { reset = true; await s.r.reset('offline-fixture'); }
  };
  await s.feed();
  assert.equal(reset, true); assert.equal(s.r.lgStamp, null); assert.equal(s.r.ledger, null);
  assert.equal(s.o.st.db.prepare('SELECT count(*) AS n FROM lg_log').get().n, 0);
});

test('rows and transfer budgets still apply after resumption; no partial timestamp result enters the log', async (t) => {
  const s = await paused(t, { env: { LEDGER_CAP: '100' } });
  assert.equal(s.o.st.db.prepare('SELECT count(*) AS n FROM lg_log').get().n, 0);
  s.r.rowsDayOps = 1;
  const q = s.requests.length;
  await s.feed(); assert.equal(s.r.lgc.status, 'stopped'); assert.equal(s.requests.length, q);
  s.r.rowsDayOps = 0; s.r.lgc.retry_at = 0;
  await s.feed(); assert.equal(s.r.ledger.s.transfers, 100); assert.equal(s.r.ledger.cursor, 109);
  await s.feed(); assert.equal(s.r.ledger.s.transfers, 200);
  await s.feed(); assert.equal(s.r.ledger.s.transfers, 201);
  assert.ok(requests(s, 'timestamps').every(x => x.calls <= 100));
});

test('timestamp headers must have exact number/hash and a positive finite time; native timestamps are not trusted instead', async () => {
  for (const wrong of [{ number: '0xb' }, { number: '0xajunk' }, { hash: hashOf(10, 'aa') }, { timestamp: '0x0' },
    { timestamp: '0x' + Date.now().toString(16) }, { timestamp: '0x' + (Math.floor(Date.now() / 1000) + 600).toString(16) }, { timestamp: null }, { timestamp: 'junk' }, { timestamp: '0x1junk' }, { timestamp: '0x20000000000000' },
    { timestamp: '0x' + (253402300800).toString(16) }, { timestamp: '0x' + (8640000000001).toString(16) }]) {
    const batch = [{ kind: 'transfer', log: { blockNumber: '0xa', blockHash: hashOf(10), blockTimestamp: '0x999' } }];
    const rpc = { batch: async () => [{ number: '0xa', hash: hashOf(10), timestamp: '0x1', ...wrong }] };
    const times = new Map();
    await assert.rejects(stampLedgerLogs(rpc, batch, { from: 10, to: 10, toHash: hashOf(10), times }), e => e.stampInvalid === true);
    assert.equal(times.size, 0); assert.equal(batch[0].ts, undefined);
  }
});

test('conflicting hashes inside one range are rejected before any timestamp is authoritative', async () => {
  const log = { blockNumber: '0xa', blockHash: hashOf(10) };
  const rpc = { batch: async () => [] };
  await assert.rejects(stampLedgerLogs(rpc, [{ kind: 'transfer', log },
    { kind: 'transfer', log: { ...log, blockHash: hashOf(10, 'aa') } }], {
    from: 10, to: 10, toHash: hashOf(10), times: new Map(),
  }), /block identity is invalid/);
});

test('recorded RPC headers match recorded block identities unless a reorg is explicitly injected', async () => {
  const recorded = hashOf(10, 'aa'), changed = hashOf(10, 'bb');
  for (const override of [null, changed]) {
    const rpc = new Rpc(['https://fixture.example'], { fetchImpl: recordedChain({
      logs: [{ blockNumber: '0xa', blockHash: recorded }], head: 10, headTs: 1,
      hashes: override ? { '0xa': override } : {},
    }) });
    const header = await rpc.call('eth_getBlockByNumber', ['0xa', false]);
    assert.equal(header.hash, override || recorded);
  }
});

const balance = s => BigInt(s.o.st.db.prepare('SELECT bal FROM lg_addr WHERE a = ?').get(RECIPIENT)?.bal || 0) / 10n ** 18n;
const until = async (s, n = 5) => { for (let i = 0; i < n && s.r.ledger.cursor < TO && s.r.lgc.status !== 'stopped'; i++) await s.feed(); };
const fork = (method, params, result, { salt = 'aa', from = 10, value = 11 } = {}) => {
  if (method === 'eth_getLogs') return result.map(l => Number(l.blockNumber) >= from ? { ...l,
    blockHash: hashOf(Number(l.blockNumber), salt), data: '0x' + (BigInt(value) * 10n ** 18n).toString(16).padStart(64, '0') } : l);
  if (method === 'eth_getBlockByNumber' && Number(params[0]) >= from) return { ...result, hash: hashOf(Number(params[0]), salt) };
  return result;
};

test('ordinary 600 ms sources progress without repeatedly spending the share on pre-stamp probes', async t => {
  const s = await stampRig({ delay: 600 }); t.after(() => s.close());
  await until(s, 4);
  assert.equal(s.r.ledger.cursor, TO); assert.equal(balance(s), 201n);
  assert.equal(requests(s, 'agreement').length, 2);
  assert.ok(s.samples.every(x => x.step.ms < 1650));
});

test('a slow original timestamp voter leaves the independent voter time in the same ledger feed', async t => {
  const s = await stampRig(); t.after(() => s.close());
  s.w.delay = (i, type, calls) => type === 'timestamps' && calls.length > 2 ? (i === 0 ? 1800 : 40) : 0;
  const done = await s.feed();
  assert.equal(done.cursor, TO);
  assert.equal(done.transfers, 201);
  assert.equal(requests(s, 'agreement').filter(r => r.completed).length, 2);
  const accepted = requests(s, 'timestamps');
  assert.ok(accepted.some(r => r.endpoint === 'e0.example' && r.aborted));
  assert.ok(accepted.some(r => r.endpoint === 'e1.example' && r.completed));
  assert.equal(new Set(completedBlocks(s)).size, 200);
  assert.ok(done.step.ms < 1600);
  const rows = s.o.st.db.prepare('SELECT block,ts FROM lg_log ORDER BY block').all();
  assert.ok(rows.every(r => r.ts === TS0 + r.block * 12));
});

test('a slow valid timestamp voter gets its full next turn when the reserved alternate fails', async t => {
  const s = await stampRig(); t.after(() => s.close());
  for (const [i, row] of s.w.transfers.entries()) { row.block = 10; row.index = i; }
  const interior = calls => calls.length === 1 && calls[0].method === 'eth_getBlockByNumber' && Number(calls[0].params[0]) === 10;
  s.w.delay = (peer, type, calls) => type === 'timestamps' && peer === 0 && interior(calls) ? 1200 : 0;
  const rpc = s.r.token.rpc, fetch = rpc.fetchImpl;
  rpc.fetchImpl = async (url, init) => {
    if (new URL(url).hostname === 'e1.example' && interior([].concat(JSON.parse(init.body)))) {
      return new Response(null, { status: 503 });
    }
    return fetch(url, init);
  };
  const missed = await s.feed();
  assert.equal(missed.cursor, 9);
  const recovered = await s.feed();
  assert.equal(recovered.cursor, TO);
  assert.equal(recovered.transfers, 201);
  assert.equal(requests(s, 'agreement').filter(r => r.completed).length, 2);
  assert.ok(recovered.step.ms < 1600);
});

test('a wide code refusal narrows later reads without applying half a payout block', async t => {
  const s = await stampRig({ native: true, env: { LEDGER_LOOKUP_PAR: '1' } }); t.after(() => s.close());
  for (const [i, row] of s.w.transfers.slice(0, 24).entries()) {
    row.block = 10; row.index = i; row.to = A(0x4000 + i);
  }
  const rpc = s.r.token.rpc, fetch = rpc.fetchImpl, widths = [];
  rpc.fetchImpl = async (url, init) => {
    const calls = [].concat(JSON.parse(init.body));
    if (calls.every(r => r.method === 'eth_getCode')) {
      widths.push(calls.length);
      if (calls.length > 4) return new Response(null, { status: 413 });
    }
    return fetch(url, init);
  };
  for (let i = 0; i < 24 && s.r.ledger.cursor < TO; i++) {
    await s.feed();
    const n = s.o.st.db.prepare('SELECT count(*) AS n FROM lg_log WHERE block = 10').get().n;
    assert.ok(n === 0 || n === 24, 'the first payout block is atomic');
  }
  assert.equal(s.r.ledger.cursor, TO);
  assert.equal(s.r.ledger.s.transfers, 201);
  assert.ok(widths[0] > 4 && widths.some(n => n <= 4));
});

test('a resumed dense range commits the classified whole-block prefix before another slow lookup', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const s = await stampRig({ native: true, env: { LEDGER_KINDS_BATCH: '2', LEDGER_LOOKUP_PAR: '1' } });
  t.after(() => s.close());
  for (const [i, row] of s.w.transfers.entries()) row.to = A(0x3000 + i);
  s.w.transfers[2].block = 11;
  s.w.transfers[2].index = 1;
  const rpc = s.r.token.rpc, fetch = rpc.fetchImpl, events = [];
  let slow = true, calls = 0;
  rpc.fetchImpl = async (url, init) => {
    const requests = [].concat(JSON.parse(init.body));
    if (requests.every(x => x.method === 'eth_getCode')) {
      events.push('lookup');
      await Promise.resolve();
      if (slow && ++calls > 1) { now += 1500; throw new DOMException('The operation was timed out', 'TimeoutError'); }
    }
    if (requests.length === 2 && requests.every(x => x.method === 'eth_getBlockByNumber')) events.push('boundary');
    return fetch(url, init);
  };
  await s.feed();
  assert.equal(s.r.ledger.cursor, 9);
  assert.equal(s.r.lgKinds.m.kind.size, 2);
  assert.equal(s.o.st.db.prepare('SELECT count(*) AS n FROM lg_log').get().n, 0);
  events.length = 0;
  await s.feed();
  assert.equal(s.r.ledger.cursor, 10, 'block 11 waits for every transfer in it to be classified');
  assert.equal(s.r.ledger.s.transfers, 1);
  assert.equal(s.r.ledger.log.hash.hash, hashOf(10));
  assert.deepEqual(events.slice(0, 2), ['boundary', 'boundary'], 'a fresh two-source boundary vote runs before another lookup');
  assert.equal(s.r.lgStep.share, 1500);
  slow = false;
  await until(s, 8);
  assert.equal(s.r.ledger.cursor, TO);
  assert.equal(s.r.ledger.s.transfers, 201);
  assert.equal(requests(s, 'agreement').length, 2);
});

test('one-sided native times recover from oversized header batches without repeating the agreed logs', async t => {
  const s = await stampRig({ native: true, lie: (i, method, _p, value) => i === 0 && method === 'eth_getLogs'
    ? value.map(({ blockTimestamp, ...log }) => log) : value });
  t.after(() => s.close());
  const rpc = s.r.token.rpc, fetch = rpc.fetchImpl, refused = [];
  rpc.fetchImpl = (url, init) => {
    const calls = [].concat(JSON.parse(init.body));
    if (calls.length <= 8 || !calls.every(c => c.method === 'eth_getBlockByNumber')) return fetch(url, init);
    const host = new URL(url).host;
    refused.push([host, calls.length]);
    return host === 'e0.example' ? new Response(null, { status: 413 }) : new Response(JSON.stringify({ jsonrpc: '2.0', id: null,
      error: { code: -32600, message: 'Maximum batch size is eight requests' } }));
  };
  await s.feed();
  assert.equal(s.r.ledger.cursor, 9);
  assert.equal(s.o.st.db.prepare('SELECT count(*) AS n FROM lg_log').get().n, 0);
  assert.deepEqual([...s.r.lgStamp.times.values()], [TS0 + TO * 12], 'one provider alone cannot establish interior native dates');
  await until(s, 8);
  assert.equal(s.r.ledger.cursor, TO);
  assert.equal(balance(s), 201n);
  assert.equal(requests(s, 'agreement').length, 2);
  assert.equal(s.o.st.db.prepare('SELECT min(ts) AS ts FROM lg_log').get().ts, TS0 + 120);
  assert.deepEqual([...new Set(refused.map(([, width]) => width))], [100, 50, 25, 12]);
  assert.equal(refused.length, 8, 'one oversized request per source at each width');
  const stamped = completedBlocks(s).filter(b => b >= 10 && b < TO);
  assert.equal(stamped.length, 200);
  assert.equal(new Set(stamped).size, 200, 'accepted headers are read only once across feeds');
});

test('header reads wait through Retry-After, then can narrow to independently fetched single headers', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const requests = [];
  const rpc = new Rpc(['https://a.example', 'https://b.example'], { fetchImpl: async (url, { body }) => {
    const host = new URL(url).host, wire = JSON.parse(body), calls = [].concat(wire);
    requests.push([host, calls.length]);
    if (host === 'b.example') return new Response(null, { status: 503 });
    if (calls.length === 4) return new Response(null, { status: 429, headers: { 'Retry-After': '30' } });
    if (calls.length === 2) throw new DOMException('The operation was timed out', 'TimeoutError');
    const [call] = calls, n = Number(call.params[0]);
    assert.equal(Array.isArray(wire), false, 'a provider can require ordinary individual JSON-RPC calls');
    return new Response(JSON.stringify({ id: call.id, result: { number: call.params[0], hash: hashOf(n), timestamp: '0x' + (TS0 + n * 12).toString(16) } }));
  } });
  const batch = [10, 11, 12, 13].map(n => ({ log: { blockNumber: '0x' + n.toString(16), blockHash: hashOf(n) } }));
  const times = new Map(), reader = {};
  const stamp = () => stampLedgerLogs(rpc, batch, { from: 10, to: 13, toHash: hashOf(13), times, reader,
    sources: [0, 1], financial: true, deadline: now + 1500 });
  await assert.rejects(stamp());
  assert.deepEqual(requests, [['a.example', 4], ['b.example', 4]]);
  assert.equal(reader.widths.get(0), 2);
  now += 10000;
  await assert.rejects(stamp());
  assert.deepEqual(requests.slice(2), [['b.example', 4]], 'the throttled provider is untouched during Retry-After');
  assert.equal(reader.widths.has(1), false, 'an ordinary outage alone does not shrink the batch');
  now += 20001;
  await assert.rejects(stamp());
  assert.equal(reader.widths.get(0), 1);
  assert.equal(times.size, 0);
  await stamp();
  assert.deepEqual(batch.map(x => x.ts), [10, 11, 12, 13].map(n => TS0 + n * 12));
  assert.equal(requests.filter(([host, width]) => host === 'a.example' && width === 1).length, 4);
});

test('only an explicit header-batch 400 with a numeric cap narrows to that cap', async () => {
  let message = 'invalid block quantity';
  const rpc = new Rpc(['https://a.example'], { fetchImpl: async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 0,
    error: { code: -32600, message }, result: null }), { status: 400 }) });
  const batch = Array.from({ length: 100 }, (_, j) => ({ log: { blockNumber: '0x' + (j + 10).toString(16), blockHash: hashOf(j + 10) } }));
  const times = new Map(), reader = {};
  const stamp = () => stampLedgerLogs(rpc, batch, { from: 10, to: 109, toHash: hashOf(109), times, reader,
    sources: [0], financial: true });
  await assert.rejects(stamp(), /HTTP 400/);
  assert.equal(reader.widths, undefined);
  message = 'x'.repeat(4097) + ' too many batch requests, max is 1';
  await assert.rejects(stamp(), /HTTP 400/);
  assert.equal(reader.widths, undefined);
  message = 'too many batch requests, max is 40';
  await assert.rejects(rpc.batchAt(0, [['eth_getBlockByNumber', ['0xa', false]], ['eth_getLogs', [{}]]]), /HTTP 400/);
  await assert.rejects(stamp(), /block header batch limit/);
  assert.equal(reader.widths.get(0), 40);
  assert.equal(times.size, 0);
});

test('a conflicting header cannot turn a peer size refusal into smaller reads', async () => {
  const requests = [];
  const rpc = { batchAt: async (source, calls) => {
    requests.push(calls.length);
    if (source === 1) throw new Error('HTTP 413');
    return calls.map(([, [n]]) => ({ number: n, hash: hashOf(Number(n), 'aa'), timestamp: '0x' + TS0.toString(16) }));
  } };
  const batch = [10, 11].map(n => ({ log: { blockNumber: '0x' + n.toString(16), blockHash: hashOf(n) } }));
  const times = new Map(), reader = {};
  await assert.rejects(stampLedgerLogs(rpc, batch, { from: 10, to: 11, toHash: hashOf(11), times, reader,
    sources: [0, 1], financial: true }), e => e.stampInvalid === true);
  assert.deepEqual(requests, [2, 2]);
  assert.equal(reader.widths, undefined);
  assert.equal(times.size, 0);
});

test('an 800 ms resumed data round and final quorum can finish on different feeds', async t => {
  const s = await paused(t); s.w.delay = () => 800;
  await until(s, 4);
  assert.equal(s.r.ledger.cursor, TO); assert.equal(balance(s), 201n);
  assert.equal(requests(s, 'agreement').length, 2);
  assert.ok(s.samples.every(x => x.step.ms < 1650));
});

test('native positive times corroborated by both voters preserve the healthy single-feed fast path', async t => {
  const s = await stampRig({ native: true, delay: 600 }); t.after(() => s.close());
  await s.feed(); assert.equal(s.r.ledger.cursor, TO); assert.equal(balance(s), 201n);
  assert.equal(requests(s, 'agreement').length, 2); assert.equal(requests(s, 'timestamps').length, 0);
});

test('supplemental headers corroborate one positive original native vote after two full transfer lists agree', async t => {
  const s = await stampRig({ corroborator: true, native: true, lie: (i, method, _, result) =>
    method === 'eth_getLogs' && i === 1 ? result.map(log => ({ ...log, blockTimestamp: '0x0' })) : result });
  t.after(() => s.close());
  s.w.replies = (replies, i) => i === 2 ? replies.map(r => ({ ...r, error: null })) : replies;
  const first = await s.feed();
  assert.equal(first.cursor, TO);
  assert.equal(first.transfers, 201);
  assert.deepEqual(requests(s, 'agreement').map(r => r.endpoint).sort(), ['e0.example', 'e1.example']);
  const supplemental = requests(s, 'timestamps');
  assert.deepEqual(supplemental.map(r => [r.endpoint, r.blocks.length]), Array(2).fill(['arbitrum-one-rpc.publicnode.com', 100]));
  assert.deepEqual(supplemental.flatMap(r => r.blocks), Array.from({ length: 200 }, (_, i) => 10 + i));
  assert.equal(s.r.ledger.log.ts, TS0 + TO * 12);
});

test('a supplemental RPC never supplies missing or disputed voter time by itself', async t => {
  for (const variant of ['absent', 'disputed', 'same-host']) {
    const s = await stampRig({ corroborator: true, native: true, lie: (i, method, _, result) => {
      if (method !== 'eth_getLogs' || i === 2) return result;
      if (variant === 'absent') return result.map(log => ({ ...log, blockTimestamp: '0x0' }));
      if (variant === 'disputed' && i === 1) return result.map(log => ({ ...log, blockTimestamp: '0x' + (parseInt(log.blockTimestamp, 16) + 1).toString(16) }));
      if (variant === 'same-host') return result.map(log => ({ ...log, blockTimestamp: '0x0' }));
      if (i === 1) return result.map(log => ({ ...log, blockTimestamp: '0x0' }));
      return result;
    } });
    try {
      if (variant === 'same-host') {
        // Make the configured PublicNode endpoint one of the two full voters.
        s.r.token.rpc.at = 2;
        s.r.token.rpc.alive = [2, 1, 0];
      }
      await s.feed();
      assert.equal(s.r.ledger.cursor, TO, variant);
      const spentByPublic = requests(s, 'timestamps').filter(x => x.endpoint === 'arbitrum-one-rpc.publicnode.com');
      if (variant === 'same-host') {
        assert.ok(requests(s, 'agreement').some(x => x.endpoint === 'arbitrum-one-rpc.publicnode.com'));
        assert.ok(spentByPublic.every(x => x.completed), 'the same host may still supply ordinary voter headers');
      } else assert.deepEqual(spentByPublic, [], variant);
    } finally { s.close(); }
  }
});

test('contradictory positive times within a single original voter never become one-sided candidates', async () => {
  const logs = ['0x0', '0x1'].map(index => ({ address: TOKEN, blockNumber: '0xa', blockHash: hashOf(10), logIndex: index,
    transactionHash: hashOf(10), topics: tokenFilters({ token: TOKEN })[0].topics.concat(hashOf(0x11), hashOf(0x22)),
    data: hashOf(1), removed: false, blockTimestamp: '0x' + (TS0 + 120).toString(16) }));
  const rpc = new Rpc(['https://e0.example', 'https://e1.example'], { fetchImpl: (url, init) => {
    const originals = url.includes('e0') ? logs : [{ ...logs[0] }, { ...logs[1], blockTimestamp: '0x' + (TS0 + 121).toString(16) }];
    return recordedChain({ logs: originals, head: 11, headTs: TS0 + 132, hashes: {} })(url, init);
  } });
  const proof = await agreedRange(rpc, tokenFilters({ token: TOKEN })[0], 10, 11);
  assert.equal(proof.logs.length, 2);
  assert.equal(proof.native.size, 0);
  assert.equal(proof.times.has('10:' + hashOf(10)), false);
});

test('a missing log time cannot conceal a conflicting positive vote for the same block hash', async () => {
  const ts = '0x' + (TS0 + 120).toString(16);
  const logs = ['0x0', '0x1'].map(index => ({ address: TOKEN, blockNumber: '0xa', blockHash: hashOf(10), logIndex: index,
    transactionHash: hashOf(10), topics: tokenFilters({ token: TOKEN })[0].topics.concat(hashOf(0x11), hashOf(0x22)),
    data: hashOf(1), removed: false, blockTimestamp: ts }));
  const incomplete = [{ ...logs[0], blockTimestamp: '0x' + (TS0 + 121).toString(16) }, { ...logs[1], blockTimestamp: '0x0' }];
  for (const completeFirst of [true, false]) {
    const urls = ['https://e0.example', 'https://e1.example', 'https://arbitrum-one-rpc.publicnode.com'];
    const sends = [];
    const rpc = new Rpc(urls, { fetchImpl: (url, init) => {
      const endpoint = urls.indexOf(url), calls = [].concat(JSON.parse(init.body));
      sends.push({ endpoint, methods: calls.map(c => c.method) });
      const original = (endpoint === 0) === completeFirst ? logs : incomplete;
      return recordedChain({ logs: original, head: 11, headTs: TS0 + 132, times: { '0xa': ts }, hashes: {} })(url, init);
    } });
    const proof = await agreedRange(rpc, tokenFilters({ token: TOKEN })[0], 10, 11);
    assert.equal(proof.logs.length, 2);
    assert.equal(proof.native.size, 0);
    assert.equal(proof.times.has('10:' + hashOf(10)), false);
    const batch = proof.logs.map(log => ({ log, kind: 'transfer' }));
    await stampLedgerLogs(rpc, batch, { ...proof, from: 10, to: 11, sources: proof.endpoints, financial: true, corroborator: 2 });
    assert.deepEqual(batch.map(p => p.ts), [TS0 + 120, TS0 + 120]);
    assert.ok(sends.every(s => s.endpoint !== 2));
  }
});

test('corrupt, missing, paused, and timed-out supplemental headers fall back to original voters', async t => {
  const host = 'arbitrum-one-rpc.publicnode.com';
  for (const variant of ['hash', 'number', 'time', 'missing', 'paused', 'timeout', 'duplicate', 'wrong ID', false, 0, '']) {
    const s = await stampRig({ corroborator: true, native: true, lie: (i, method, _, result) =>
      method === 'eth_getLogs' && i === 1 ? result.map(log => ({ ...log, blockTimestamp: '0x0' })) : result });
    try {
      if (variant === 'paused') s.r.token.rpc.noteHttp(2, new Response('busy', { status: 429, headers: { 'Retry-After': '60' } }));
      else if (variant === 'timeout') s.w.delay = (i, type) => i === 2 && type === 'timestamps' ? 3000 : 0;
      else if (variant === 'duplicate' || variant === 'wrong ID') s.w.replies = (replies, i) =>
        i !== 2 ? replies : [replies[0], { ...replies[1], id: variant === 'duplicate' ? replies[0].id : 9000 }, ...replies.slice(2)];
      else if ([false, 0, ''].includes(variant)) s.w.replies = (replies, i) =>
        i !== 2 ? replies : replies.map(r => ({ ...r, error: variant }));
      else s.w.header = (_, h, i) => {
        if (i !== 2) return h;
        if (variant === 'missing') return null;
        if (variant === 'hash') return { ...h, hash: hashOf(3) };
        if (variant === 'number') return { ...h, number: '0x3' };
        return { ...h, timestamp: '0x' + (parseInt(h.timestamp, 16) + 1).toString(16) };
      };
      const first = await s.feed();
      assert.equal(first.cursor, TO, variant);
      assert.equal(first.transfers, 201, variant);
      const supplement = requests(s, 'timestamps').filter(x => x.endpoint === host);
      assert.equal(supplement.length, variant === 'paused' ? 0 : 1, variant);
      if (variant === 'timeout') assert.ok(supplement[0].aborted && supplement[0].ms < 550, 'optional timeout leaves time for original voters');
      assert.equal(requests(s, 'timestamps').filter(x => x.endpoint !== host).flatMap(x => x.blocks).length, 200, variant);
    } finally { s.close(); }
  }
});

test('a transient supplemental miss uses one narrower later slot and books the same complete ledger range', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const host = 'arbitrum-one-rpc.publicnode.com';
  const s = await stampRig({ corroborator: true, native: true, lie: (i, method, _, result) =>
    i === 1 && method === 'eth_getLogs' ? result.map(log => ({ ...log, blockTimestamp: '0x0' })) : result });
  t.after(() => s.close());
  const native = s.r.token.rpc.fetchImpl, attempts = [];
  let feed = 0, supplemental = 0;
  s.r.token.rpc.fetchImpl = (url, init) => {
    const calls = [].concat(JSON.parse(init.body));
    const heights = calls.map(c => Number(c.params[0]));
    if (!calls.every(c => c.method === 'eth_getBlockByNumber') || heights[0] < 10 || heights[0] >= TO) return native(url, init);
    const source = new URL(url).hostname;
    attempts.push({ feed, source, heights });
    if (source !== host) return new Response(null, { status: 503 });
    if (++supplemental === 2) return new Response(null, { status: 429, headers: { 'Retry-After': '30' } });
    if (heights.length > 32 && supplemental > 2) return new Response(null, { status: 413 });
    return native(url, init);
  };
  async function next(ms = 5000) { feed++; now += ms; await s.feed(); }
  await next();
  assert.equal(s.r.ledger.cursor, 9);
  assert.equal(s.r.lgStamp.times.size, 101, 'first verified chunk and the independently voted end survive');
  assert.equal(s.o.st.db.prepare('SELECT count(*) AS n FROM lg_log').get().n, 0);
  for (let i = 0; i < 5; i++) await next();
  assert.equal(supplemental, 2, 'no retry before the explicit cooldown');
  for (let i = 0; i < 4; i++) await next();
  const retries = attempts.filter(a => a.feed > 1 && a.source === host);
  assert.deepEqual(retries.map(a => a.heights.length), [32, 32, 32, 4]);
  assert.equal(retries[0].heights[0], 110, 'accepted progress is not re-read');
  assert.ok(retries.every(a => attempts.filter(b => b.feed === a.feed).length <= 2));
  assert.equal(requests(s, 'agreement').length, 2);
  assert.equal(s.r.ledger.cursor, TO);
  assert.equal(s.r.ledger.s.transfers, 201);
  assert.equal(balance(s), 201n);
  assert.equal(s.o.st.db.prepare('SELECT count(DISTINCT ts) AS n FROM lg_log').get().n, 201);
});

test('a recoverable supplemental width failure narrows but malformed proof cannot be retried', async t => {
  for (const issue of ['width', 'HTTP400 width', 'HTTP400 addressed width', 'clock', 'duplicate with timeout',
    'mixed corrupt and timeout', 'malformed timeout', 'HTTP400 mixed', 'HTTP400 message array', 'HTTP400 mixed member', 'HTTP400 wrong ID']) {
    const s = await stampRig({ corroborator: true, native: true, lie: (i, method, _, result) =>
      i === 1 && method === 'eth_getLogs' ? result.map(log => ({ ...log, blockTimestamp: '0x0' })) : result });
    try {
      const native = s.r.token.rpc.fetchImpl, attempts = [];
      let originals = false;
      s.r.token.rpc.fetchImpl = async (url, init) => {
        const calls = [].concat(JSON.parse(init.body)), first = Number(calls[0].params[0]);
        if (!calls.every(c => c.method === 'eth_getBlockByNumber') || first < 10 || first >= TO) return native(url, init);
        if (!url.includes('publicnode')) return originals ? native(url, init) : new Response(null, { status: 503 });
        attempts.push(calls.length);
        if (attempts.length !== 1) return native(url, init);
        const width = { code: -32600, message: 'too many batch requests, max is 8' };
        if (['width', 'HTTP400 width', 'HTTP400 addressed width'].includes(issue)) {
          const id = issue === 'HTTP400 addressed width' ? 0 : null;
          return new Response(JSON.stringify({ id, error: width }), { status: issue === 'width' ? 200 : 400 });
        }
        const answer = await (await native(url, init)).json();
        if (issue.startsWith('HTTP400')) {
          answer[0].result.hash = hashOf(9);
          const shapes = {
            'HTTP400 mixed': [answer[0], { id: 1, error: width }],
            'HTTP400 message array': { id: null, error: { ...width, message: [width.message] } },
            'HTTP400 mixed member': { id: null, result: answer[0].result, error: width },
            'HTTP400 wrong ID': { id: 10000, error: width },
          };
          return new Response(JSON.stringify(shapes[issue]), { status: 400 });
        }
        const error = { code: -32002, message: 'request timeout' };
        if (issue === 'clock') answer[0].result.timestamp = '0x1';
        else if (issue === 'mixed corrupt and timeout') {
          answer[0].result.hash = hashOf(9);
          answer[1] = { id: answer[1].id, error };
        } else {
          const id = issue === 'duplicate with timeout' ? answer[0].id : answer[1].id;
          const message = issue === 'malformed timeout' ? [error.message] : error.message;
          answer[1] = { id, error: { ...error, message } };
        }
        return new Response(JSON.stringify(answer));
      };
      for (let i = 0; i < 4; i++) await s.feed();
      const width = issue.endsWith('width');
      assert.equal(s.r.ledger.cursor, 9, issue);
      assert.deepEqual(attempts, width ? [100, 8] : [100], issue);
      assert.equal(s.r.lgStamp.times.size, width ? 9 : 1, issue);
      originals = true;
      await until(s, 4);
      assert.equal(s.r.ledger.cursor, TO, issue);
      assert.equal(balance(s), 201n, issue);
    } finally { s.close(); }
  }
});

test('an earlier in-flight head success cannot clear a later explicit Retry-After', async t => {
  let now = Date.now(), release, lateNoted;
  t.mock.method(Date, 'now', () => now);
  const late = new Promise(resolve => { release = resolve; });
  const seen = new Promise(resolve => { lateNoted = resolve; });
  const urls = ['https://e0.example', 'https://e1.example', 'https://arbitrum-one-rpc.publicnode.com'];
  let blockReads = 0;
  const rpc = new Rpc(urls, { fetchImpl: async (url, { body }) => {
    const i = urls.indexOf(url), call = JSON.parse(body);
    if (call.params[0] === 'latest' && i === 2) await late;
    if (call.params[0] !== 'latest' && ++blockReads === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    return new Response(JSON.stringify({ id: call.id, result: { number: '0xc8', hash: hashOf(200), timestamp: '0x' + TS0.toString(16) } }));
  } });
  const note = rpc.noteHttp.bind(rpc);
  rpc.noteHttp = (i, res) => { note(i, res); if (i === 2 && res.ok) lateNoted(); };
  const heads = await rpc.heads({ deadline: now + 1000 });
  assert.deepEqual(heads.map(h => h.i), [0, 1], 'the main poll did not wait for the optional latest');
  const block = () => rpc.batchAt(2, [['eth_getBlockByNumber', ['0xc8', false]]], { again: false, uniqueIds: true });
  await assert.rejects(block(), /HTTP 429/);
  release();
  await seen;
  now += 15000;
  assert.equal(rpc.paused(2), true);
  await assert.rejects(block(), /HTTP 429/);
  assert.equal(blockReads, 1, 'no physical request went to the paused host');
  now += 45001;
  assert.equal(rpc.paused(2), false);
  await block();
  assert.equal(blockReads, 2);
});

test('persistent supplemental timeouts wait between feeds, narrow and leave the agreed log proof intact', async t => {
  let now = Date.now(), feed = 0;
  t.mock.method(Date, 'now', () => now);
  const urls = ['https://e0.example', 'https://e1.example', 'https://arbitrum-one-rpc.publicnode.com'];
  const batch = Array.from({ length: 100 }, (_, j) => ({ log: { blockNumber: '0x' + (j + 10).toString(16), blockHash: hashOf(j + 10) } }));
  const native = new Map(batch.map((x, j) => [(j + 10) + ':' + x.log.blockHash, { source: 0, ts: TS0 + (j + 10) * 12 }]));
  const times = new Map([['110:' + hashOf(110), TS0 + 110 * 12]]);
  const attempts = [], reader = {};
  let originals = false;
  const rpc = new Rpc(urls, { fetchImpl: (url, init) => {
    const members = [].concat(JSON.parse(init.body)), i = urls.indexOf(url);
    attempts.push({ feed, i, count: members.length });
    if (i === 2) throw new DOMException('operation timed out', 'TimeoutError');
    if (!originals) return new Response(null, { status: 503 });
    const values = members.map(c => ({ id: c.id, result: { number: c.params[0], hash: hashOf(Number(c.params[0])),
      timestamp: '0x' + (TS0 + Number(c.params[0]) * 12).toString(16) } }));
    return new Response(JSON.stringify(values));
  } });
  const stamp = () => stampLedgerLogs(rpc, batch, { from: 10, to: 110, toHash: hashOf(110), times, sources: [0, 1],
    reader, native, corroborator: 2, financial: true, deadline: now + 1500 });
  for (feed = 1; feed <= 8; feed++) {
    await assert.rejects(stamp());
    now += 5000;
  }
  assert.deepEqual(attempts.filter(a => a.i === 2), [[1, 100], [4, 32], [7, 16]].map(([feed, count]) => ({ feed, i: 2, count })));
  assert.ok([4, 7].every(feed => attempts.filter(a => a.feed === feed).length === 2));
  assert.deepEqual([...times.values()], [TS0 + 110 * 12]);
  originals = true;
  await stamp();
  assert.equal(times.size, 101);
  assert.deepEqual(batch.map(x => x.ts), Array.from({ length: 100 }, (_, i) => TS0 + (i + 10) * 12));
});

test('missing, one-sided, zero or conflicting native times require exact header evidence', async t => {
  for (const kind of ['missing', 'one-sided', 'zero', 'conflict']) {
    const s = await stampRig({ native: true }); t.after(() => s.close());
    s.w.lie = (i, method, _p, result) => method !== 'eth_getLogs' ? result : result.map(l => {
      if (Number(l.blockNumber) !== 10) return l;
      if (kind === 'one-sided' && i === 0) return l;
      return { ...l, blockTimestamp: kind === 'zero' ? '0x0' : kind === 'conflict' && i === 0 ? '0x1' : kind === 'conflict' ? l.blockTimestamp : undefined };
    });
    await s.feed(); assert.equal(s.r.ledger.cursor, TO, kind);
    assert.ok(completedBlocks(s).includes(10), kind);
    assert.equal(s.r.ledger.s.ts, TS0 + TO * 12);
  }
});

test('a healthy minority fork never supplies timestamps for the majority log proof, cold or queued replacement', async t => {
  for (const mode of ['cold', 'replacement']) {
    const s = await stampRig({ mode }); t.after(() => s.close());
    s.w.lie = (i, m, p, v) => i === 0 ? fork(m, p, v) : v;
    await until(s);
    assert.equal(s.r.ledger.cursor, TO); assert.equal(balance(s), 201n);
    assert.ok(requests(s, 'timestamps').every(x => x.endpoint !== 'e0.example'));
  }
});

test('an unanswered preferred timestamp reader rotates; healthy alternatives finish within the same share', async t => {
  const s = await paused(t);
  s.w.delay = (i, type) => type === 'timestamps' && i === 0 ? 2200 : 0;
  await until(s, 5);
  assert.equal(s.r.ledger.cursor, TO); assert.equal(balance(s), 201n);
  assert.ok(requests(s, 'timestamps').some(x => x.endpoint === 'e1.example' && x.completed && x.calls === 100));
  assert.ok(s.samples.every(x => x.step.ms < 1650));
});

test('a majority suffix reorg cannot be overridden by an old matching preferred endpoint', async t => {
  const s = await paused(t);
  s.w.lie = (i, m, p, v) => i > 0 ? fork(m, p, v) : v;
  await until(s);
  assert.equal(s.r.ledger.cursor, TO); assert.equal(balance(s), 2211n);
  assert.equal(s.r.ledger.log.hash.hash, hashOf(TO, 'aa'));
});

test('a majority committed-anchor reorg stops, while one isolated changed anchor cannot stop the ledger', async t => {
  for (const majority of [true, false]) {
    const s = await paused(t);
    s.w.lie = (i, m, p, v) => (majority ? i > 0 : i === 0) ? fork(m, p, v, { from: 9 }) : v;
    await until(s);
    if (majority) { assert.equal(s.r.ledger.cursor, 9); assert.equal(s.r.lgc.status, 'stopped'); assert.equal(balance(s), 0n); }
    else { assert.equal(s.r.ledger.cursor, TO); assert.equal(balance(s), 201n); }
  }
});

test('a retained stamped suffix rechecks both current boundaries before applying on later ticks', async t => {
  const s = await stampRig({ native: true, env: { LEDGER_CAP: '100' } }); t.after(() => s.close());
  for (const row of s.w.transfers) row.amount = 7n * 10n ** 18n;
  await s.feed(); assert.equal(s.r.ledger.cursor, 109); assert.equal(balance(s), 700n);
  s.w.lie = (i, m, p, v) => i > 0 ? fork(m, p, v, { from: 209 }) : v;
  await until(s, 5);
  assert.equal(s.r.ledger.cursor, TO); assert.equal(balance(s), 1415n);
  assert.equal(s.r.lgc.status, 'live');
  assert.ok(requests(s, 'timestamps').filter(x => x.calls === 2).length >= 4);
});

test('a retained suffix stops on a corroborated change at its newly committed predecessor', async t => {
  const s = await stampRig({ native: true, env: { LEDGER_CAP: '100' } }); t.after(() => s.close());
  await s.feed(); assert.equal(s.r.ledger.cursor, 109);
  s.w.lie = (i, m, p, v) => i > 0 ? fork(m, p, v, { from: 109 }) : v;
  await s.feed(); assert.equal(s.r.ledger.cursor, 109); assert.equal(s.r.lgc.status, 'stopped');
  assert.equal(balance(s), 100n);
});

test('a freshly corroborated time contradicting the retained end hash invalidates rather than silently retimes history', async t => {
  const s = await paused(t);
  s.w.header = (b, v) => Number(b) === TO ? { ...v, timestamp: '0x' + (TS0 + TO * 12 + 1).toString(16) } : v;
  await s.feed(); assert.equal(s.r.ledger.cursor, 9); assert.equal(s.r.lgStamp, null);
  assert.match(s.r.ledgerErr, /timestamp changed for the same block hash/);
});

test('a late rejected timestamp await cannot clear or stop a replacement generation', async t => {
  const s = await paused(t); let replaced = false, newer;
  s.w.after = async type => {
    if (type !== 'timestamps' || replaced) return;
    replaced = true; await s.r.reset('offline-fixture');
    await s.r.readOperator(Date.now()); await s.r.arrange(factsOf(s.r.operator, null), Date.now());
    newer = { sentinel: 'replacement-generation', times: new Map() }; s.r.lgStamp = newer;
    throw new Error('old generation request rejected');
  };
  await s.feed();
  assert.ok(replaced); assert.equal(s.r.lgStamp, newer); assert.notEqual(s.r.lgc.status, 'stopped');
  assert.equal(s.r.ledger.cursor, null);
});

test('strict agreement headers cannot seed a time from a different height or malformed timestamp', async t => {
  for (const wrong of [{ number: '0xd1' }, { timestamp: '0x1junk' }, { timestamp: '0x0' },
    { timestamp: '0x' + (253402300800).toString(16) }, { timestamp: '0x' + (8640000000001).toString(16) }]) {
    const s = await stampRig(); t.after(() => s.close());
    s.w.lie = (_i, method, params, v) => method === 'eth_getBlockByNumber' && Number(params[0]) === TO ? { ...v, ...wrong } : v;
    const g = await agreedRange(s.r.token.rpc, tokenFilters({ token: TOKEN })[0], 10, TO, { prev: 9 });
    if (wrong.number) assert.equal(g, null);
    else { assert.equal(g.toTs, null); assert.ok(!g.times.has(`${TO}:${hashOf(TO)}`)); }
  }
});

test('ordinary UTC boundaries and the allowed clock-skew boundary are retained exactly', async () => {
  for (const ts of [1, Date.parse('2026-11-30T23:59:59Z') / 1000, Date.parse('2026-12-01T00:00:00Z') / 1000, Math.floor(Date.now() / 1000) + 300]) {
    const batch = [{ kind: 'transfer', log: { blockNumber: '0xa', blockHash: hashOf(10) } }];
    const rpc = { batch: async () => [{ number: '0xa', hash: hashOf(10), timestamp: '0x' + ts.toString(16) }] };
    await stampLedgerLogs(rpc, batch, { from: 10, to: 10, toHash: hashOf(10), times: new Map() });
    assert.equal(batch[0].ts, ts); assert.ok(new Date(ts * 1000).toISOString());
  }
});

test('warm native time conflicts use verified block headers before financial application', async t => {
  for (const kind of ['conflict', 'milliseconds']) {
    const s = await stampRig({ mode: 'warm', native: true, lie: (i, m, _p, v) => i === 0 && m === 'eth_getLogs' ? v.map(l => ({ ...l,
      blockTimestamp: '0x' + (kind === 'milliseconds' ? Number(l.blockTimestamp) * 1000 : Number(l.blockTimestamp) - 86400).toString(16) })) : v });
    t.after(() => s.close());
    if (kind === 'conflict') assert.notEqual(Number(s.r.lgQueue[0].raw[0].blockTimestamp), TS0 + 120);
    else assert.equal(s.r.lgQueue[0].headerTimes.get(`10:${hashOf(10)}`).ts, TS0 + 120, 'the reader already replaced an unsafe native date');
    await s.feed();
    assert.equal(s.r.ledger.cursor, TO); assert.equal(balance(s), 201n);
    assert.equal(s.o.st.db.prepare('SELECT min(ts) AS ts FROM lg_log').get().ts, TS0 + 120);
    assert.equal(requests(s, 'timestamps').length > 0, kind === 'conflict', 'already verified warm header dates may be reused');
  }
});

test('the normal reader-to-ledger entry validates fallback header height, hash and clock before handing over', async t => {
  for (const wrong of ['height', 'hash', 'future']) for (const all of [false, true]) {
    const s = await stampRig(); t.after(() => s.close());
    s.w.lie = (i, m, p, v) => m !== 'eth_getBlockByNumber' || Number(p[0]) !== 110 || (!all && i !== 0) ? v : {
      ...v, ...(wrong === 'height' ? { number: '0x6f' } : wrong === 'hash' ? { hash: hashOf(110, 'ff') } : { timestamp: '0x' + Date.now().toString(16) }),
    };
    const read = () => s.r.token.reader.readRange(10, TO, Date.now() + 1500);
    if (all) {
      await assert.rejects(read(), e => e.stampInvalid === true);
      assert.equal(s.r.ledger.cursor, 9); assert.equal(balance(s), 0n);
    } else {
      const got = await read(), n = requests(s, 'timestamps').length;
      s.r.token.reader.ranges = [{ from: 10, to: TO, toHash: got.toHash, at: got.at }];
      await s.r.toLedger(10, TO, { n: TO, ts: TS0 + TO * 12 }, got.logs);
      assert.equal(s.r.ledger.cursor, TO); assert.equal(balance(s), 201n);
      assert.equal(s.o.st.db.prepare('SELECT ts FROM lg_log WHERE block=110').get().ts, TS0 + 110 * 12);
      assert.equal(requests(s, 'timestamps').length, n, 'a validated warm fallback adds no financial header read');
    }
  }
});

test('urgent timestamp work uses bounded batches with unchanged source proof and exact dates', async () => {
  const widths = [], from = 20, to = 64;
  const batch = Array.from({ length: 44 }, (_, i) => ({ log: {
    blockNumber: '0x' + (from + i).toString(16), blockHash: hashOf(from + i) } }));
  const urls = ['https://e0.example', 'https://e1.example', 'https://arbitrum-one-rpc.publicnode.com'];
  const native = new Map(batch.map((x, i) => [`${from + i}:${x.log.blockHash}`, { source: 0, ts: TS0 + (from + i) * 12 }]));
  const rpc = new Rpc(urls, { fetchImpl: (url, init) => {
    const calls = [].concat(JSON.parse(init.body));
    widths.push([urls.indexOf(url), calls.length]);
    if (calls.length > 32) return new Response(null, { status: 429 });
    return Response.json(calls.map(c => ({ id: c.id, result: { number: c.params[0], hash: hashOf(Number(c.params[0])),
      timestamp: '0x' + (TS0 + Number(c.params[0]) * 12).toString(16) } })));
  } });
  const options = { from, to, toHash: hashOf(to), sources: [0, 1], native, corroborator: 2, financial: true };
  const pinnedEnd = () => new Map([[`${to}:${hashOf(to)}`, TS0 + to * 12]]);
  await assert.rejects(stampLedgerLogs(rpc, batch, { ...options, times: pinnedEnd() }), /429/);
  assert.deepEqual(widths, [[2, 44], [0, 44], [1, 44]]);
  widths.length = 0;
  assert.equal(await stampLedgerLogs(rpc, batch, { ...options, times: pinnedEnd(), widthLimit: 32, deadline: Date.now() + 1500 }),
    TS0 + to * 12);
  assert.deepEqual(widths, [[2, 32], [2, 12]]);
  assert.deepEqual(batch.map(x => x.ts), Array.from({ length: 44 }, (_, i) => TS0 + (from + i) * 12));
});

test('claim-only recovery needs the exact booked boundary and two eligible matching distributor lists', async () => {
  const oracle = { from: 10, to: 20, toHash: hashOf(20), ts: TS0 + 20 * 12 };
  const hex = n => '0x' + n.toString(16);
  const filter = { kind: 'claim', address: A(0x22), topics: [[hashOf(99)]] };
  const log = { address: filter.address, topics: filter.topics[0], data: hashOf(4), transactionHash: hashOf(101),
    blockNumber: hex(18), blockHash: hashOf(18), blockTimestamp: hex(TS0 + 18 * 12), logIndex: hex(2) };
  let failure;
  const urls = ['https://primary.example', 'https://peer.example'];
  const rpc = new Rpc(urls, { fetchImpl: async (url, init) => Response.json([].concat(JSON.parse(init.body)).map(c => {
    const bad = url === urls[1] && failure;
    const result = c.method === 'eth_getLogs' ? [bad === 'log' ? { ...log, data: hashOf(5) } : log] :
      { number: hex(oracle.to), hash: bad === 'hash' ? hashOf(oracle.to, 'aa') : oracle.toHash,
        timestamp: hex(bad === 'time' ? oracle.ts + 1 : oracle.ts) };
    return { id: c.id, result };
  })) });
  rpc.headOf = new Map([[0, 17], [1, 17]]);
  assert.deepEqual(await agreedClaimRange(rpc, filter, oracle, Date.now() + 1500),
    [{ kind: 'claim', log, ts: TS0 + 18 * 12 }]);
  for (failure of ['log', 'hash', 'time'])
    await assert.rejects(agreedClaimRange(rpc, filter, oracle, Date.now() + 1500), /no two endpoints/);
});

test('parallel historical stamps ask distinct original hosts for disjoint exact headers', async () => {
  const urls = ['https://e0.example', 'https://e1.example', 'https://other.example'];
  const hex = n => '0x' + n.toString(16), attempts = [];
  let release;
  const sent = new Promise(r => { release = r; });
  const batch = Array.from({ length: 24 }, (_, i) => ({ log: { blockNumber: hex(10 + i), blockHash: hashOf(10 + i) } }));
  const rpc = new Rpc(urls, { fetchImpl: async (url, init) => {
    const calls = [].concat(JSON.parse(init.body));
    const heights = calls.map(({ params }) => Number(params[0]));
    attempts.push([urls.indexOf(url), heights]);
    if (attempts.length === 2) release();
    await sent;
    return Response.json(calls.map((call, i) => ({ id: call.id, result: {
      number: hex(heights[i]), hash: hashOf(heights[i]), timestamp: hex(TS0 + heights[i] * 12)
    } })));
  } });
  const endTime = await stampLedgerLogs(rpc, batch, { from: 10, to: 34, toHash: hashOf(34),
    times: new Map([[`34:${hashOf(34)}`, TS0 + 34 * 12]]), sources: [0, 1], financial: true,
    parallelHistory: true, deadline: Date.now() + 1500 });
  assert.equal(endTime, TS0 + 34 * 12);
  assert.deepEqual(attempts, [[0, Array.from({ length: 12 }, (_, i) => i + 10)], [1, Array.from({ length: 12 }, (_, i) => i + 22)]]);
  assert.deepEqual(batch.map(x => x.ts), Array.from({ length: 24 }, (_, i) => TS0 + (i + 10) * 12));
});
