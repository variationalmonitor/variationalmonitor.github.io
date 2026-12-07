import test from "node:test";
import assert from "node:assert/strict";
import { Rpc, LogReader, RangeRefused, TRANSFER, TREASURY, agreedRange, tokenFilters, treasuryEvents, treasuryFilters, stampLogs, pad } from "../relay/chain.js";
import { A, TOKEN, DIST, ZERO, TS0, chain, hashOf, object, tr } from "./relay-audit-kit.mjs";
import { stampRig, TO } from "./relay-stamp-kit.mjs";

const urls = ["https://a.example", "https://b.example", "https://c.example"];
const hex = n => "0x" + n.toString(16);
const amountWord = n => "0x" + n.toString(16).padStart(64, "0");
const current = () => Math.floor(Date.now() / 1000);

function rpcWorld() {
  const calls = [], w = { head: 100, fork: false, phase: 0, down: null };
  const made = current() - 100;
  const hash = b => hashOf(b, w.fork && b <= 100 ? "ff" : "");
  const fetchImpl = async (url, init) => {
    const i = urls.indexOf(new URL(url).origin), body = JSON.parse(init.body), reqs = [].concat(body);
    const lists = reqs.filter(x => x.method === "eth_getLogs"), head = reqs[0].params[0] === "latest";
    calls.push({ phase: w.phase, i, lists: lists.length, head, reqs });
    if (w.down?.(i, lists, head)) return new Response("busy", { status: 429, headers: { "Retry-After": "0" } });
    const out = reqs.map(({ id, method, params }) => {
      if (method === "eth_getLogs") {
        if (i === 2) return { id, error: { code: -32602, message: "Archive requests require a personal token" } };
        const f = params[0], from = Number(f.fromBlock), to = Number(f.toBlock);
        const incoming = f.address === TREASURY.usdc && f.topics[2] === pad(TREASURY.address);
        const isToken = f.address === TOKEN;
        const logs = from <= 99 && 99 <= to && (incoming || isToken) ? [{
          address: f.address, blockNumber: hex(99), logIndex: "0x0", blockHash: hash(99),
          transactionHash: hashOf(1000), topics: [TRANSFER, pad(A(1)), pad(incoming ? TREASURY.address : DIST)],
          data: amountWord(2500000), blockTimestamp: hex(made + 99), removed: false,
        }] : [];
        return { id, result: w.transform ? logs.map(w.transform) : logs };
      }
      const n = params[0] === "latest" ? w.head : Number(params[0]);
      return { id, result: n <= w.head ? { number: hex(n), hash: hash(n), timestamp: hex(made + n) } : null };
    });
    return new Response(JSON.stringify(Array.isArray(body) ? out : out[0]));
  };
  return { w, calls, make: (sources = urls) => new Rpc(sources, { fetchImpl, timeoutMs: 275 }) };
}

test("a reader failure leaves the independent scheduled financial duty able to read and apply a complete gap", async t => {
  t.mock.method(console, "log", () => {});
  const w = chain([tr(10, 0, ZERO, DIST, 200), tr(11, 0, DIST, A(0x99), 23)], { head: 11 });
  const obj = object(w, { launch: { token_block: 10, from_block: 10 }, env: { LEDGER_LAG_S: "36" } });
  t.after(() => obj.st.db.close());
  const relay = await obj.start();
  relay.next.ops = Date.now() + 10000;
  relay.docsMeta.read_at = Date.now();
  let readerPolls = 0;
  relay.token.reader.poll = async () => {
    readerPolls++;
    relay.token.reader.safe = 11;
    throw new Error("the distributor event query timed out");
  };
  await relay.tick(Date.now());
  assert.equal(readerPolls, 1);
  assert.equal(relay.token.reader.next, 10);
  assert.equal(relay.token.ok, false);
  assert.equal(relay.turns.ledger, 1);
  assert.equal(relay.ledger.cursor, 11);
  assert.equal(relay.ledger.exact().transfers, 2);
  assert.equal(relay.ledger.log.hash.hash, hashOf(11));
  assert.equal(relay.hub.lg.genesis.claimed, 23);
  assert.equal(relay.hub.lg.status, "behind", "historical verified coverage does not become live");
});

test("the 36 second freshness check uses the actual ledger block even while the reader reports a current tip", async t => {
  t.mock.method(console, "log", () => {});
  const w = chain([], { head: 100 });
  const obj = object(w, { launch: { token_block: 100, from_block: 100 }, env: { LEDGER_LAG_S: "36" } });
  t.after(() => obj.st.db.close());
  const relay = await obj.start();
  relay.ticks.last_at = Date.now();
  relay.token.reader.next = 101;
  relay.token.reader.safe = 100;
  relay.token.reader.head = { n: 100, ts: current() };
  assert.equal(relay.lgStatus().status, "behind");
  relay.ledger.apply({ from: 100, to: 100, ts: current() - 45, transfers: [], hash: hashOf(100) });
  assert.equal(relay.lgStatus().status, "behind");
  relay.token.reader.head = null;
  assert.equal(relay.lgStatus().status, "behind", "eviction must not relabel yesterday's figures");
  relay.ledger.apply({ from: 101, to: 101, ts: current() - 1, transfers: [], hash: hashOf(101) });
  assert.equal(relay.lgStatus().status, "live");
});

test("a successful historical reader poll does not strand an independently caught-up ledger", async t => {
  let now = (TS0 + 100 * 12) * 1000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "log", () => {});
  let deny = true;
  const w = chain([tr(101, 0, DIST, A(0x99), 23)], { head: 101, lie: (i, method, [f], value) => {
    if (method === "eth_getLogs" && Number(f.fromBlock) >= 101 && (deny || i === 2)) {
      if (i !== 0) return { error: { code: -32602, message: "Archive requests require a personal token" } };
    }
    return value;
  } });
  const obj = object(w, { launch: { token_block: 10, from_block: 10 }, env: { LEDGER_LAG_S: "36", CHAIN_MS: "5000" } });
  t.after(() => obj.st.db.close());
  const relay = await obj.start();
  relay.next.ops = now + 60000;
  relay.docsMeta.read_at = now;
  relay.ledger.apply({ from: 10, to: 100, ts: TS0 + 100 * 12, hash: hashOf(100), transfers: [
    { block: 10, index: 0, ts: TS0 + 120, hash: hashOf(10), tx: hashOf(10000), from: ZERO, to: DIST, amount: 200n * 10n ** 18n }
  ] });
  relay.token.reader.span = 5;
  relay.token.reader.maxRanges = 1;
  relay.token.ok = false;
  now += 12000;
  await relay.tick(now);
  assert.equal(relay.token.ok, true, 'the raw reader succeeds at an older range');
  assert.equal(relay.token.reader.next, 15);
  assert.equal(relay.token.reader.safe, 101);
  assert.equal(relay.ledger.cursor, 100, 'one fresh financial source cannot move the cursor');
  deny = false;
  now += 5000;
  await relay.tick(now);
  assert.equal(relay.token.ok, true);
  assert.ok(relay.token.reader.next < 100);
  assert.equal(relay.ledger.cursor, 101, 'two votes at the observed safe head advance the ledger');
  assert.equal(relay.ledger.exact().transfers, 2);
  assert.equal(relay.ledger.log.hash.hash, hashOf(101));
  assert.equal(relay.hub.lg.genesis.claimed, 23);
  assert.equal(relay.hub.lg.status, 'live');
});

test("an independently caught-up ledger refreshes the raw reader's old head cache", async t => {
  const at = (TS0 + 10000 * 12) * 1000;
  let now = at;
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "log", () => {});
  const w = chain([], { head: 10000 });
  const obj = object(w, { launch: { token_block: 10, from_block: 10 }, env: { LEDGER_LAG_S: "36", CHAIN_MS: "5000" } });
  t.after(() => obj.st.db.close());
  const r = await obj.start();
  r.next.ops = now + 60000;
  r.docsMeta.read_at = now;
  r.ledger.apply({ from: 10, to: 10000, ts: at / 1000, hash: hashOf(10000), transfers: [] });
  r.token.reader.span = 5;
  r.token.reader.maxRanges = 1;
  await r.tick(now);
  assert.equal(r.token.reader.safe, 10000);
  now += 24000;
  w.head = 10002;
  await r.tick(now);
  assert.ok(r.token.reader.next < 32, "the raw events are still being read, from their old cursor");
  assert.equal(r.token.reader.safe, 10002, "30-second cache retention would leave the financial read at block 10000");
  assert.equal(r.ledger.cursor, 10002);
  assert.equal(r.ledger.log.ts, at / 1000 + 24);
});

test("one tick can reuse only sufficiently recent, eligible independent head observations", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const w = chain([], { head: 100 });
  const rpc = w.rpc(), observations = new Map();
  await rpc.heads({ observations });
  assert.equal(w.calls.length, 3);
  assert.equal(observations.size, 3);
  now += 800;
  await rpc.heads({ observations, need: 100 });
  assert.equal(w.calls.length, 3, "another range can use the same physical observations");
  w.head = 101;
  rpc.noteHttp(0, new Response(null, { status: 429, headers: { "Retry-After": "2" } }));
  assert.deepEqual((await rpc.heads({ observations, need: 101 })).map(h => h.i).sort(), [1, 2]);
  assert.deepEqual(w.calls.slice(3).sort(), [1, 2], "neither the lower height nor a paused host satisfies the replacement read");
  now += 2100;
  w.head = 102;
  assert.equal((await rpc.heads({ observations, need: 102 }))[0].n, 102);
  assert.equal(w.calls.length, 8);
});

test("queued raw history leaves head-only turns, with the next actual range preserved", async t => {
  t.mock.method(console, "log", () => {});
  const w = chain([], { head: 1002 });
  const obj = object(w, { launch: { token_block: 10, from_block: 1001 }, env: { LEDGER_LAG_S: "36" } });
  t.after(() => obj.st.db.close());
  const r = await obj.start();
  r.ledger.apply({ from: 10, to: 10, ts: TS0 + 120, hash: hashOf(10), transfers: [] });
  r.token.ok = true;
  r.lgQueue = Array.from({ length: 16 }, (_, i) => ({ from: i * 60 + 11, to: (i + 1) * 60 + 10 }));
  r.lgStep = { ranges: 0, share: 1500, read_ms: 1300, stamp_ms: 0 };
  for (let i = 0; i < 2; i++) {
    await r.pollChain({ feed: false });
    assert.equal(r.token.reader.safe, 1002);
    assert.equal(r.token.reader.next, 1001, "the historical raw event range is still owed");
    assert.equal(r.hub.cover.chain?.through, undefined);
  }
  await r.pollChain({ feed: false });
  assert.equal(r.token.reader.next, 1003, 'every third turn reads the next actual range');
  assert.equal(r.ledger.cursor, 10, 'head-only and raw reads never count as ledger votes on their own');
});

test("the scheduled ledger can use its assigned idle time without taking other duties' time", async t => {
  t.mock.method(console, "log", () => {});
  const w = chain([], { head: 2000 });
  const obj = object(w, { launch: { token_block: 10, from_block: 10 }, env: { LEDGER_LAG_S: "36" } });
  t.after(() => obj.st.db.close());
  const r = await obj.start();
  const at = Date.now();
  t.mock.method(Date, "now", () => at);
  r.token.reader.next = 2001;
  r.token.reader.safe = 2000;
  r.tickEnd = at + 3500;
  r.dutyEnd = at + 2200;
  await r.serviceLedger();
  assert.equal(r.ledger.cursor, 2000);
  assert.equal(r.lgStep.share, 2200, "an idle part of the finance duty is available during a catch-up");
  await r.serviceLedger();
  assert.equal(r.lgStep.share, 1500, "an up-to-date ledger retains the ordinary allowance");
});

test("range quorum outvotes a range refusal and never counts two URLs on the same provider host", async () => {
  const { make, w, calls } = rpcWorld();
  w.down = (i, l) => i === 0 && l.length;
  const proof = await agreedRange(make(), tokenFilters({ token: TOKEN })[0], 98, 100, { deadline: Date.now() + 220 });
  assert.equal(proof, null, "archive refusal and one usable source cannot establish agreement");
  w.down = null;
  const rpc = make(["https://a.example/path", "https://a.example:444/other"]);
  assert.equal(await agreedRange(rpc, tokenFilters({ token: TOKEN })[0], 98, 100), null);
  assert.equal(calls.at(-1).i, 0);
  const two = make([urls[2], urls[0], urls[1]]);
  const agree = await agreedRange(two, tokenFilters({ token: TOKEN })[0], 98, 100);
  assert.deepEqual(agree.endpoints.sort(), [1, 2]);
  assert.equal(agree.logs.length, 1);
});

test("Treasury retains an exact list vote through alternating 429s and rechecks headers before handing it over", async () => {
  const { make, w, calls } = rpcWorld();
  w.down = (i, lists) => lists.length && (w.phase === 0 ? i === 1 : i === 0);
  const reader = new LogReader({ rpc: make(), filters: treasuryFilters(), from: 98, maxRanges: 1,
    readMs: 125, headMs: 50, headReuseMs: 30000 });
  const receipts = [];
  const poll = () => reader.poll({ hand: g => receipts.push(...treasuryEvents(g.logs)) });
  await assert.rejects(poll(), /second source/);
  assert.equal(reader.next, 98);
  assert.equal(reader.treasuryRead.votes.length, 1);
  assert.equal(receipts.length, 0);
  w.phase = 1;
  await poll();
  assert.equal(reader.next, 101);
  assert.equal(reader.anchor.hash, hashOf(100));
  assert.deepEqual(receipts.map(([kind, x]) => [kind, x.block, x.usd]), [["tin", 99, 2.5]]);
  assert.ok(calls.filter(c => c.phase === 1 && c.lists).every(c => c.i !== 0), "the retained complete list was not downloaded again");
  assert.ok(calls.filter(c => c.phase === 1 && !c.lists && !c.head).length >= 2, "current independent headers corroborate a cross-poll vote");
  w.head = 101; w.phase = 2; w.fork = true; w.down = null;
  await assert.rejects(poll(), /preceding block 100 changed/);
  assert.equal(reader.next, 101);
  assert.equal(receipts.length, 1);
});

test("an advertised 429 cooldown suppresses redundant requests to its host while the independent peers agree", async () => {
  let blocked = 0;
  const { make } = rpcWorld();
  const transport = make().fetchImpl;
  const rpc = new Rpc(urls, { fetchImpl: (url, init) => {
    if (new URL(url).origin === urls[2]) {
      blocked++;
      return new Response("slow down", { status: 429, headers: { "Retry-After": "10" } });
    }
    return transport(url, init);
  } });
  await assert.rejects(rpc.batchAt(2, [["eth_getBlockByNumber", ["latest", false]]]), /429/);
  const proof = await agreedRange(rpc, tokenFilters({ token: TOKEN })[0], 98, 100, { deadline: Date.now() + 150 });
  assert.deepEqual(proof.endpoints.sort(), [0, 1]);
  assert.equal(blocked, 1);
});

test("alternating ledger voters retain a provisional list and cannot apply it after the agreed end changes", async t => {
  t.mock.method(console, "log", () => {});
  const s = await stampRig();
  t.after(() => s.close());
  s.w.down = new Set([1, 2]);
  await s.feed();
  assert.equal(s.r.ledger.cursor, 9);
  assert.equal(s.r.lgProof.votes.length, 1);
  s.w.down = new Set([0, 2]);
  await s.feed();
  assert.equal(s.r.ledger.cursor, 9, "two lists read on separate feeds still need current independent headers");
  assert.equal(s.r.lgStamp.ready, true);
  s.w.down.clear();
  s.w.hashes[TO] = hashOf(TO, "ab");
  await s.feed();
  assert.equal(s.r.ledger.cursor, 9);
  assert.equal(s.r.lgStamp, null);
  await s.feed();
  assert.equal(s.r.ledger.cursor, TO);
  assert.equal(s.r.ledger.log.hash.hash, s.w.hashes[TO]);
  assert.equal(s.r.ledger.exact().transfers, 201);
});

test("an optional date from only the warm source uses the block's verified header", async t => {
  t.mock.method(console, "log", () => {});
  const wrong = TS0 + 115;
  const s = await stampRig({ mode: "warm", native: true, lie: (i, method, _params, value) =>
    method !== "eth_getLogs" ? value : value.map(log => {
      if (Number(log.blockNumber) !== 10) return log;
      if (i === 0) return { ...log, blockTimestamp: hex(wrong) };
      const { blockTimestamp, ...unextended } = log;
      return unextended;
    }) });
  t.after(() => s.close());
  assert.equal(Number(s.r.lgQueue[0].raw[0].blockTimestamp), wrong);
  assert.equal(s.r.lgQueue[0].headerTimes.size, 0);
  await s.feed();
  assert.equal(s.r.ledger.cursor, TO);
  assert.equal(s.o.st.db.prepare("SELECT ts FROM lg_log WHERE block = 10").get().ts, TS0 + 120);
  assert.ok(s.requests.some(x => x.type === "timestamps" && x.blocks.includes(10)));
});

test("even matching financial dates must stay between the verified predecessor and now", async t => {
  t.mock.method(console, "log", () => {});
  for (const wrong of [TS0 + 10, current() + 120]) {
    const s = await stampRig({ native: true, lie: (_i, method, params, value) => {
      if (method === "eth_getLogs") return value.map(log => Number(log.blockNumber) === 10 ? { ...log, blockTimestamp: hex(wrong) } : log);
      if (method === "eth_getBlockByNumber" && Number(params[0]) === 10) return { ...value, timestamp: hex(wrong) };
      return value;
    } });
    t.after(() => s.close());
    await s.feed();
    assert.equal(s.r.ledger.cursor, 9);
    assert.equal(s.r.ledger.s.transfers, 0);
    s.w.lie = null;
    await s.feed();
    assert.equal(s.r.ledger.cursor, TO);
  }
});

test("malformed ERC20 Transfers never form a valid financial vote or advance the ledger", async t => {
  t.mock.method(console, "log", () => {});
  const mutations = [
    { data: undefined }, { data: "0x1" }, { data: "0x" + "00".repeat(33) }, { address: A(0xab) },
    { transactionHash: "0x1" }, { topics: ["0x1", pad(ZERO), pad(DIST)] },
    { topics: [TRANSFER, "0x" + "1".repeat(64), pad(DIST)] },
  ];
  for (const change of mutations) {
    const s = await stampRig({ native: true, lie: (_i, method, _p, value) =>
      method === "eth_getLogs" ? value.map(log => ({ ...log, ...change })) : value });
    t.after(() => s.close());
    await s.feed();
    assert.equal(s.r.ledger.cursor, 9, JSON.stringify(change));
    assert.equal(s.r.ledger.s.transfers, 0);
    s.w.lie = null;
    await s.feed();
    assert.equal(s.r.ledger.cursor, TO);
  }
});

test("Treasury rejects an unrelated in-list Transfer and accepts a canonically encoded zero", async () => {
  const { make, w } = rpcWorld();
  const reader = new LogReader({ rpc: make(), filters: treasuryFilters(), from: 98, maxRanges: 1 });
  w.transform = log => ({ ...log, topics: [TRANSFER, pad(A(1)), pad(A(2))] });
  await assert.rejects(reader.poll(), /independent agreement/);
  assert.equal(reader.next, 98);
  assert.equal(reader.processed, undefined);
  w.transform = log => ({ ...log, data: amountWord(0) });
  const accepted = await reader.poll();
  assert.deepEqual(treasuryEvents(accepted.logs).map(([kind, event]) => [kind, event.usd]), [["tin", 0]]);
  assert.equal(reader.next, 101);
});

test("the winning log voters supply the header date when a nonvoter's cached date crosses midnight", async t => {
  t.mock.method(console, "log", () => {});
  const midnight = Date.parse("2026-03-31T00:00:00Z") / 1000;
  const time = block => midnight - 2 + (block - 10) * 12;
  let collecting = true;
  const s = await stampRig({ native: true, lie: (i, method, params, value) => {
    if (method === "eth_getLogs") return value.map(log => {
      const block = Number(log.blockNumber), { blockTimestamp, ...bare } = log;
      return block === 10 ? bare : { ...log, blockTimestamp: hex(time(block)) };
    });
    if (method === "eth_getBlockByNumber" && value) {
      const block = Number(value.number);
      if (collecting && block === 10 && i !== 2) return null;
      return { ...value, timestamp: hex(time(block) + (block === 10 && i === 2 ? 4 : 0)) };
    }
    return value;
  } });
  t.after(() => s.close());
  const calls = [["eth_getLogs", [{ address: TOKEN, topics: [TRANSFER], fromBlock: hex(10), toBlock: hex(TO) }]]];
  const [raw] = await s.r.token.rpc.batchAt(0, calls);
  const batch = await stampLogs(s.r.token.rpc, raw.map(log => ({ kind: "transfer", log })));
  s.r.token.reader.ranges = [{ from: 10, to: TO, toHash: hashOf(TO), toTs: time(TO), at: 0 }];
  await s.r.toLedger(10, TO, null, batch, { feed: false });
  assert.deepEqual(s.r.lgQueue[0].headerTimes.get(`10:${hashOf(10)}`), { ts: midnight + 2, provider: 2 });
  collecting = false;
  await s.feed();
  assert.equal(s.r.ledger.cursor, TO);
  assert.equal(s.o.st.db.prepare("SELECT ts FROM lg_log WHERE block = 10").get().ts, midnight - 2);
});

test("the raw Hub does not emit a foreign token payment while SQLite cannot open", async t => {
  t.mock.method(console, "log", () => {});
  const w = chain([tr(10, 0, DIST, A(0x99), 75), tr(11, 0, DIST, A(0x99), 23)],
    { head: 11, lie: (i, method, params, value) => method === "eth_getLogs" && i === 0 && params[0].address === TOKEN ?
      value.map(log => Number(log.blockNumber) === 10 ? { ...log, address: A(0xab) } : log) : value });
  const o = object(w, { launch: { token_block: 10, from_block: 10 }, sql: { exec() { throw new Error("SQLite unavailable"); } } });
  t.after(() => o.st.db.close());
  const r = o.r;
  await r.ready;
  let response = await r.fetch(new Request("https://relay.example/state"));
  const before = await response.json();
  assert.equal(before.launch.claims_source, "ledger");
  assert.equal(before.lg, null);
  await o.start();
  await r.pollChain();
  response = await r.fetch(new Request("https://relay.example/state"));
  const state = await response.json();
  assert.equal(state.launch.claims_source, "ledger");
  assert.equal(r.ledger, null);
  assert.deepEqual(state.events.filter(([, k]) => k === "transfer").map(([, , e]) => [e.block, e.tokens]), [[11, 23]]);
});

function denseWorld(kind, oneBlock = false) {
  const filter = kind === "transfer" ? tokenFilters({ token: TOKEN })[0] : treasuryFilters().find(f => f.kind === kind);
  const origin = current() - 200, wants = f => f.address === filter.address &&
    filter.topics.every((topic, i) => topic === f.topics[i]);
  const logs = Array.from({ length: 10001 }, (_, j) => {
    const n = oneBlock || j < 5000 ? 99 : 100;
    return { address: filter.address, topics: [TRANSFER, pad(kind === "out" ? TREASURY.address : A(1)),
      pad(kind === "in" ? TREASURY.address : DIST)], data: amountWord(j + 1),
      logIndex: hex(j), blockNumber: hex(n), blockHash: hashOf(n), blockTimestamp: hex(origin + n),
      transactionHash: hashOf(j + 12000), removed: false };
  });
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    const answer = ({ id, method, params }) => {
      if (method === "eth_getLogs") {
        const f = params[0], from = Number(f.fromBlock), to = Number(f.toBlock);
        return { id, result: wants(f) ? logs.filter(l => Number(l.blockNumber) >= from && Number(l.blockNumber) <= to).slice(0, 10000) : [] };
      }
      if (method === "eth_getCode") return { id, result: "0x" };
      const n = params[0] === "latest" ? 101 : Number(params[0]);
      return { id, result: { number: hex(n), hash: hashOf(n), timestamp: hex(origin + n) } };
    };
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)));
  };
  const rpc = new Rpc(urls.slice(0, 2), { fetchImpl, timeoutMs: 1500 });
  return { filter, logs, rpc };
}

test("matching 10,000-log lists are bisected for token and both Treasury directions without losing the extra log", async () => {
  for (const kind of ["transfer", "in", "out"]) {
    const { filter, logs, rpc } = denseWorld(kind);
    const reader = new LogReader({ rpc, filters: kind === "transfer" ? [filter] : treasuryFilters(),
      from: 98, span: 4, readMs: 5000, maxRanges: 4 });
    const got = await reader.poll();
    assert.equal(reader.next, 102, kind);
    assert.equal(got.logs.length, 10001, kind);
    assert.deepEqual(got.logs.map(x => x.log.transactionHash), logs.map(l => l.transactionHash), kind);
    const [first, second] = reader.ranges;
    assert.deepEqual([first.from, first.to, second.from, second.to], [98, 99, 100, 101], kind);
    assert.ok(rpc.stats.by["a.example"].range > 0, kind);
  }
});

test("the cursor stays at a single capped block and cannot cover the following empty blocks", async () => {
  for (const kind of ["transfer", "in", "out"]) {
    const { filter, rpc } = denseWorld(kind, true);
    const reader = new LogReader({ rpc, filters: kind === "transfer" ? [filter] : treasuryFilters(),
      from: 98, span: 4, readMs: 5000, maxRanges: 4 });
    const got = await reader.poll();
    assert.equal(got.logs.length, 0, kind);
    assert.equal(reader.processed.n, 98, kind);
    await assert.rejects(reader.poll(), RangeRefused);
    assert.equal(reader.next, 99, kind);
    assert.equal(reader.processed.n, 98, kind);
  }
});

test("a capped warm vote contributes nothing while two other complete votes can still settle a range", async () => {
  const { filter, logs, rpc } = denseWorld("transfer");
  const capped = { i: 0, logs: logs.slice(0, 10000), toHash: hashOf(101) };
  await assert.rejects(agreedRange(rpc, filter, 98, 101, { have: capped, progress: {} }), RangeRefused);
  const complete = rpcWorld().make(urls);
  // B and C independently return the same short list. The known capped A must not be read again.
  const two = new Rpc(urls, { fetchImpl: (url, init) => complete.fetchImpl(url === urls[2] ? urls[1] : url, init) });
  const otherPair = await agreedRange(two, filter, 98, 100, { have: { ...capped, toHash: hashOf(100) } });
  assert.deepEqual(otherPair.endpoints.sort(), [1, 2]);
  assert.equal(otherPair.logs.length, 1);
  assert.equal(two.stats.by["a.example"].requests, 0);
});

test("the financial ledger bisects a capped vote and holds at the first indivisible block", async t => {
  t.mock.method(console, "log", () => {});
  const { filter, rpc } = denseWorld("transfer", true);
  await assert.rejects(agreedRange(rpc, filter, 98, 101, { progress: {} }), RangeRefused);
  const obj = object({ rpc: () => rpc }, { launch: { token_block: 98, from_block: 98 } });
  t.after(() => obj.st.db.close());
  const relay = await obj.start();
  relay.token.reader.next = 102;
  for (let i = 0; i < 3; i++) await relay.feedLedger();
  assert.equal(relay.ledger.cursor, 98);
  assert.equal(relay.ledger.s.transfers, 0);
  assert.match(relay.ledgerErr, /10,000-log result cap/);
});

test("the financial ledger applies the 10,001st transfer once after bisecting a dense range", async t => {
  t.mock.method(console, "log", () => {});
  const { rpc } = denseWorld("transfer");
  const obj = object({ rpc: () => rpc }, { launch: { token_block: 98, from_block: 98 } });
  t.after(() => obj.st.db.close());
  const relay = await obj.start();
  relay.token.reader.next = 102;
  for (let i = 0; i < 8 && relay.ledger.cursor !== 101; i++) await relay.feedLedger();
  assert.equal(relay.ledger.cursor, 101, relay.ledgerErr);
  assert.equal(relay.ledger.s.transfers, 10001);
  const { n, last } = obj.st.db.prepare("SELECT COUNT(*) AS n, MAX(idx) AS last FROM lg_log").get();
  assert.deepEqual([n, last], [10001, 10000]);
});
