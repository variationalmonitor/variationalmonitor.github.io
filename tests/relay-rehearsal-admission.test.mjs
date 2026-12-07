import test from "node:test";
import assert from "node:assert/strict";
import { RehearsalAdmission } from "../relay/rehearsal-admission.js";
import { Rpc } from "../relay/chain.js";
import { A, chain, DIST, hashOf, object, tr, TS0, ZERO } from "./relay-audit-kit.mjs";
import { ROLES } from "../relay/worker.js";

const origin = TS0 * 1000;
const verified = (b, elapsed) => ({ n: b, ts: (origin + elapsed) / 1000 });
const checked = (at, fails = 0) => ({ at, fails, up: fails === 0 });

test("an aging or repeatedly unhealthy public Treasury closes private admission until two fresh advances", () => {
  const a = new RehearsalAdmission();
  assert.equal(a.allowed(origin, 0), false);
  a.observe(origin, verified(100, 0), true);
  assert.equal(a.allowed(origin + 18000, 0), true);
  a.observe(origin + 18000, verified(100, 0), false, checked(origin + 18000, 1));
  assert.equal(a.allowed(origin + 27999, 1), false);
  assert.equal(a.mode, "open", "a single public miss yields without starting recovery probation");
  a.observe(origin + 38000, verified(100, 0), false, checked(origin + 38000, 2));
  assert.equal(a.allowed(origin + 38000, 1), false);
  assert.equal(a.mode, "holding");
  a.observe(origin + 40000, verified(101, 40000), true, checked(origin + 40000));
  a.observe(origin + 45000, verified(101, 40000), true, checked(origin + 40000));
  assert.equal(a.allowed(origin + 45000, 2), false, "repeated receipt of the same head is not recovery");
  a.observe(origin + 60000, verified(102, 60000), true, checked(origin + 60000));
  assert.equal(a.allowed(origin + 60000, 3, true), true);
  assert.equal(a.allowed(origin + 61000, 3, true), true);
  assert.equal(a.allowed(origin + 62000, 4, true), false, "one recoverable turn per genuine public advance");
  assert.equal(a.allowed(origin + 65000, 3), false);
  for (let i = 1; i <= 4; i++) {
    const when = 60000 + i * 20000;
    a.observe(origin + when, verified(102 + i, when), true, checked(origin + when));
  }
  assert.equal(a.mode, "open");
  assert.equal(a.allowed(origin + 150000, 25), true);
  assert.equal(a.allowed(origin + 178000, 25), false, "silent loss of a previously good source also protects Treasury");
  assert.equal(a.mode, "open");
  assert.equal(a.allowed(origin + 196000, 25), false);
  assert.equal(a.mode, "holding");
});

test("private admission closes both RPC paths without making transports or changing a public reader", async t => {
  let now = origin;
  t.mock.method(Date, "now", () => now);
  const calls = [];
  const rpc = new Rpc(["https://a.example", "https://b.example"], { fetchImpl: (url, init) => {
    calls.push(url);
    const call = JSON.parse(init.body);
    return Response.json({ id: call.id, result: "0x" });
  } });
  const a = new RehearsalAdmission();
  rpc.admit = () => a.allowed(now, 0, true);
  await assert.rejects(rpc.batch([["eth_getCode", []]]), /capacity is reserved/);
  await assert.rejects(rpc.batchAt(0, [["eth_getCode", []]]), /capacity is reserved/);
  assert.equal(rpc.stats.requests, 0);
  assert.deepEqual(calls, []);

  a.observe(now, verified(100, 0), true);
  assert.deepEqual(await rpc.batch([["eth_getCode", []]]), ["0x"]);
  now += 38000;
  await assert.rejects(rpc.batchAt(1, [["eth_getCode", []]]), /capacity is reserved/);
  assert.deepEqual(calls, ["https://a.example"]);
  delete rpc.admit;
  assert.equal((await rpc.batchAt(0, [["eth_getCode", []]]))[0], "0x", "the public RPC path has no admission gate");
});

test("a lost canonical observation revokes a partly used recovery turn", () => {
  const a = new RehearsalAdmission();
  a.observe(origin, verified(100, 0), true);
  assert.equal(a.allowed(origin + 55000, 1), false);
  a.observe(origin + 60000, verified(101, 60000), true);
  a.observe(origin + 80000, verified(102, 80000), true);
  assert.equal(a.allowed(origin + 81000, 2, true), true);
  a.observe(origin + 82000);
  assert.equal(a.mode, "holding");
  assert.equal(a.allowed(origin + 83000, 2, true), false);
});

test("mirroring copies of one failed public check cannot create a sustained hold", () => {
  const a = new RehearsalAdmission();
  const old = verified(100, 0), missed = checked(origin + 21000, 1);
  a.observe(origin, old, true, checked(origin));
  for (const ms of [21000, 26000, 31000, 36000, 41000]) {
    a.observe(origin + ms, old, false, missed);
    assert.equal(a.allowed(origin + ms, 2), false);
    assert.equal(a.mode, "open");
  }
  a.observe(origin + 41500, old, true, checked(origin));
  assert.equal(a.allowed(origin + 41500, 2), false, "an older healthy packet cannot clear the newer failure");
  a.observe(origin + 41750, old, true, checked(origin + 21000));
  assert.equal(a.allowed(origin + 41750, 2), false, "the same check identifier cannot claim a conflicting result");
  a.observe(origin + 41800, old, true, checked(origin + 41800));
  assert.equal(a.allowed(origin + 41800, 2), false, "a later healthy check at the same head does not advance coverage");
  const resumed = new RehearsalAdmission(a.snapshot());
  resumed.observe(origin + 41900, old, true, checked(origin + 41800));
  assert.equal(resumed.allowed(origin + 41900, 2), false);
  a.observe(origin + 42000, verified(101, 41000), true, checked(origin + 42000));
  assert.equal(a.allowed(origin + 42000, 3), true);
  assert.equal(a.mode, "open");
});

test("repeated throttles across distinct hosts leave the next public check room before freshness expires", () => {
  const a = new RehearsalAdmission();
  a.observe(origin, verified(100, 0), true);
  for (let i = 0; i < 4; i++) a.throttle("a.example", origin + 14000 + i);
  assert.equal(a.allowed(origin + 15000, 2), true, "one host cannot trigger a shared capacity hold");
  a.throttle("b.example", origin + 15000);
  assert.equal(a.allowed(origin + 16000, 2), false);
  assert.equal(a.mode, "open", "one quiet interval does not invent a source outage");
  const restored = new RehearsalAdmission(a.snapshot());
  restored.observe(origin + 20000, verified(100, 0), true);
  assert.equal(restored.allowed(origin + 20000, 3), false, "the next isolate also waits for a distinct verified advance");
  assert.equal(a.allowed(origin + 26000, 3), false, "the quiet interval survives expiry of the original throttle burst");
  a.observe(origin + 28000, verified(101, 28000), true);
  assert.equal(a.allowed(origin + 28000, 3), true);
});

test("an aging ledger uses its verified target first when the raw cursor has not reached it", async t => {
  t.mock.method(console, "log", () => {});
  const now = (TS0 + 100 * 12 + 32) * 1000;
  t.mock.method(Date, "now", () => now);
  const w = chain([], { head: 102 });
  const o = object(w, { launch: { from_block: 10, token_block: 10 }, env: { LEDGER_LAG_S: "36" } });
  t.after(() => o.st.db.close());
  const live = await o.start();
  live.ledger.apply({ from: 10, to: 100, ts: TS0 + 100 * 12, hash: hashOf(100), transfers: [] });
  live.token.reader.safe = 102;
  for (const next of [20, 101]) {
    live.token.reader.next = next;
    const ready = live.duties(now).filter(x => x.ready).map(x => x.name);
    assert.ok(ready.indexOf("ledger") < ready.indexOf("chain"), "the ledger's independent higher target is eligible");
  }
  live.token.reader.next = 20;
  live.token.reader.safe = 100;
  const ready = live.duties(now).filter(x => x.ready).map(x => x.name);
  assert.ok(ready.includes("chain"));
  assert.equal(ready.includes("ledger"), true, "the ledger's saved local housekeeping still has a turn");
  assert.ok(ready.indexOf("chain") < ready.indexOf("ledger"), "a head still needs to be observed before an attempt");
});

test("a single financial turn can use the observed head after reaching the raw cursor", async t => {
  t.mock.method(console, "log", () => {});
  const w = chain([tr(100, 0, DIST, A(0x11), 10), tr(101, 0, DIST, A(0x12), 21)], { head: 102 });
  const o = object(w, { launch: { from_block: 10, token_block: 10 }, env: { LEDGER_LAG_S: "36" } });
  t.after(() => o.st.db.close());
  const r = await o.start();
  r.ledger.apply({ from: 10, to: 99, ts: TS0 + 99 * 12, hash: hashOf(99), transfers: [{ block: 10, index: 0,
    ts: TS0 + 120, hash: hashOf(10), tx: hashOf(999), from: ZERO, to: DIST, amount: 100n * 10n ** 18n }] });
  r.token.reader.next = 101;
  r.token.reader.safe = 102;
  r.token.ok = true;
  await r.serviceLedger();
  assert.equal(r.ledger.cursor, 102, "b100 first reaches the old frontier, b101–102 require a new two-source vote");
  assert.equal(r.ledger.log.hash.hash, hashOf(102));
  assert.equal(r.hub.lg.genesis.claimed, 31);
  assert.equal(r.hub.lg.genesis.recipients, 2);
});

test("a verified replacement reaches a connected reader before later duties consume the delivery margin", async t => {
  t.mock.method(console, "log", () => {});
  const now = (TS0 + 100 * 12 + 32) * 1000;
  t.mock.method(Date, "now", () => now);
  const w = chain([], { head: 102 });
  const o = object(w, { launch: { from_block: 10, token_block: 10 }, env: { LEDGER_LAG_S: "36" } });
  t.after(() => o.st.db.close());
  const r = await o.start();
  r.ledger.apply({ from: 10, to: 100, ts: TS0 + 100 * 12, hash: hashOf(100), transfers: [] });
  r.token.reader.safe = 102;
  r.token.reader.next = 101;
  r.toHubLedger(r.ledger);
  const got = [];
  o.ctx.getWebSockets = () => [{ send: x => got.push(JSON.parse(x)) }];
  assert.equal(r.hub.lg.status, "live");
  await r.serviceLedger();
  assert.equal(r.ledger.cursor, 102);
  assert.equal(got.find(x => x.lg)?.lg.block, 102);
  assert.equal(got.find(x => x.lg)?.lg.ts, new Date((TS0 + 102 * 12) * 1000).toISOString().replace(".000Z", "Z"));
});

test("hold leaves verified financial dates and local good state intact", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected external request in local replay"); });
  let now = (TS0 + 100 * 12) * 1000;
  t.mock.method(Date, "now", () => now);
  const w = chain([], { head: 100 });
  const o = object(w, { launch: { from_block: 10, token_block: 10 }, env: { LEDGER_LAG_S: "36", TREASURY: "on" } });
  t.after(() => o.st.db.close());
  const r = await o.start();
  r.role = "rehearsal";
  o.kv[ROLES.rehearsal.secret] = "test-private-rehearsal";
  o.kv[ROLES.rehearsal.launch] = o.kv.launch;
  await r.readOperator(now);
  r.rpcFor("arbitrum");
  r.rehearsalUpstream().observe(now, { n: 100, ts: now / 1000 }, true);
  r.docsMeta.read_at = now;
  r.ledger.apply({ from: 10, to: 100, ts: now / 1000, hash: hashOf(100), transfers: [] });
  r.rehearsalUpstream().verified();
  r.toHubLedger(r.ledger);
  assert.equal(r.hub.lg.status, "live");
  w.head = 103;
  now += 40000;
  r.rehearsalUpstream().observe(now, { n: 100, ts: (now - 40000) / 1000 }, false, checked(now, 2));
  await r.tick(now);
  assert.equal(r.ledger.cursor, 100);
  assert.equal(r.hub.lg.status, "behind");
  assert.equal(Date.parse(r.hub.lg.ts), now - 40000);
  assert.equal(r.status(now).arbitrum_admission, "holding");
  assert.deepEqual(w.calls, []);
  await r.save(now);
  const resumed = await o.again().start();
  assert.equal(resumed.rehearsalUpstream().mode, "holding");
  now += 1000;
  resumed.rehearsalUpstream().observe(now, { n: 101, ts: now / 1000 }, true, checked(now));
  assert.equal(resumed.tokenAdmission(), false, "a replacement isolate must also wait for two distinct advances");
  now += 20000;
  resumed.rehearsalUpstream().observe(now, { n: 102, ts: now / 1000 }, true, checked(now));
  assert.equal(resumed.rehearsalUpstream().mode, "probing");
  assert.equal(resumed.tokenAdmission(), true);
  assert.equal(resumed.rehearsalUpstream().awaitingBlock, true, "fresh public observations do not certify private financial figures");
  w.head = 104;
  resumed.token.reader.safe = 104;
  await resumed.serviceLedger();
  assert.equal(resumed.ledger.cursor, 104);
  assert.equal(resumed.rehearsalUpstream().awaitingBlock, false);
  assert.equal(resumed.hub.lg.status, "live");
});

test("the first aging financial delivery can defer a due audit only once across a wake", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected external request in local replay"); });
  let now = (TS0 + 100 * 12 + 40) * 1000;
  t.mock.method(Date, "now", () => now);
  const w = chain([], { head: 103 });
  const o = object(w, { launch: { from_block: 10, token_block: 10 }, env: { LEDGER_LAG_S: "36" } });
  t.after(() => o.st.db.close());
  let audits = 0;
  const turn = r => {
    r.docsMeta.read_at = now;
    r.pollChain = async () => {};
    r.auditLedger = async () => { audits++; };
    r.token.reader.safe = r.ledger.cursor + 1;
    r.feedLedger = async () => {
      const block = r.ledger.cursor + 1;
      r.ledger.apply({ from: block, to: block, ts: now / 1000 - 32, hash: hashOf(block), transfers: [] });
      r.toHubLedger(r.ledger);
    };
  };
  const first = await o.start();
  first.ledger.apply({ from: 10, to: 100, ts: now / 1000 - 40, hash: hashOf(100), transfers: [] });
  turn(first);
  first.next.audit = 0;
  first.toHubLedger(first.ledger);
  await first.tick(now);
  assert.equal(first.hub.lg.block, 101);
  assert.equal(first.hub.lg.status, "live");
  assert.equal(audits, 0, "the queued audit respects same-tick deferral");
  assert.equal(first.next.auditDeferred, true);
  await first.save(now);
  now += 5000;
  const resumed = await o.again().start();
  turn(resumed);
  await resumed.tick(now);
  assert.equal(resumed.hub.lg.block, 102);
  assert.equal(resumed.hub.lg.status, "live");
  assert.equal(audits, 1, "a later first-current frame after a wake cannot postpone the audit again");
  assert.equal(resumed.next.auditDeferred, undefined);
});

test("the approaching ledger can use unused duty time while Treasury and the raw reader keep their turns", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected external request in local replay"); });
  let now = (TS0 + 100 * 12 + 50) * 1000;
  t.mock.method(Date, "now", () => now);
  const w = chain([], { head: 300 });
  const o = object(w, { launch: { from_block: 10, token_block: 10 }, env: { TREASURY: "on", LEDGER_LAG_S: "36" } });
  t.after(() => o.st.db.close());
  const r = await o.start();
  r.ledger.apply({ from: 10, to: 100, ts: now / 1000 - 50, hash: hashOf(100), transfers: [] });
  r.token.reader.next = 300;
  r.token.reader.safe = 300;
  r.docsMeta.read_at = now;
  r.next.code = r.next.audit = now + 3600000;
  const turns = [];
  const tickTime = now;
  r.pollTreasury = async () => {
    turns.push(["treasury", r.left()]);
    now += 300;
  };
  r.feedLedger = async () => {
    const allowance = r.left();
    turns.push(["ledger", allowance]);
    now += allowance;
  };
  r.pollChain = async () => {
    turns.push(["chain", r.left()]);
    now += r.left();
  };
  await r.tick(tickTime);
  assert.deepEqual(turns, [["treasury", 1400], ["ledger", 1800], ["chain", 1400]]);
  assert.equal(now - tickTime, r.period() - r.spare(r.period()));
});

test("small repeated declines from distinct hosts admit fixed old segments and reserve the public turn", async t => {
  t.mock.method(console, "log", () => {});
  let now = (TS0 + 100 * 12 + 120) * 1000;
  t.mock.method(Date, "now", () => now);
  const w = chain([], { head: 150 });
  const o = object(w, { launch: { from_block: 10, token_block: 10 }, env: { TREASURY: "on", LEDGER_LAG_S: "36" } });
  t.after(() => o.st.db.close());
  const r = await o.start();
  r.role = "rehearsal";
  o.kv[ROLES.rehearsal.secret] = "scope-test";
  o.kv[ROLES.rehearsal.launch] = o.kv.launch;
  await r.readOperator(now);
  r.ledger.apply({ from: 10, to: 100, ts: now / 1000 - 120, hash: hashOf(100), transfers: [] });
  const calls = [["eth_getBlockByNumber", ["0x65", false]]];
  for (let i = 0; i < 3; i++) {
    r.ticks.n += 1; now += 5000;
    r.segmentPressure("a.example", now, calls);
    r.segmentPressure("b.example", now, [["eth_getBlockByNumber", ["latest", false]]]);
    assert.equal(r.useColdSegments(now), false, "latest polls and single-source history declines do not enter the mode");
  }
  r.segmentPressure("b.example", now, calls);
  assert.equal(r.useColdSegments(now), true);
  r.treasury.ok = true;
  r.treasury.publicCheckDue = now + 3000;
  assert.equal(r.reservePublicTurn(now), true);
  assert.equal(r.reservePublicTurn(now + 4700), false);
  r.treasury.publicCheckDue = null;
  assert.equal(r.reservePublicTurn(now), false, "an absent canonical schedule leaves ordinary admission in force");
});

test("claim recovery rejects a fork or clock inconsistent with booked transfers and reopens bounded failures normally", async t => {
  t.mock.method(console, "log", () => {});
  const w = chain([], { head: 20 });
  const o = object(w, { launch: { from_block: 10, token_block: 10 }, env: { LEDGER_LAG_S: "36" } });
  t.after(() => o.st.db.close());
  const r = await o.start(), tkn = r.token;
  const hex = n => "0x" + n.toString(16), stamp = n => TS0 + n * 12;
  const paid = { block: 18, index: 0, hash: hashOf(18), ts: stamp(18),
    from: DIST, to: A(77), amount: 100n, tx: hashOf(888) };
  const claim = { address: DIST, topics: [hashOf(99)], data: hashOf(12), transactionHash: hashOf(889),
    blockNumber: hex(18), blockHash: hashOf(18), blockTimestamp: hex(stamp(18)), logIndex: hex(1) };
  let failure, rawPolls = 0;
  const peers = ["https://one.example", "https://two.example"];
  tkn.rpc = tkn.reader.rpc = new Rpc(peers, { fetchImpl: async (_, init) => {
    const calls = [].concat(JSON.parse(init.body));
    if (failure === "outage") return new Response(null, { status: 503 });
    return Response.json(calls.map(c => ({ id: c.id, result: c.method === "eth_getLogs" ? [{
      ...claim,
      ...(failure === "hash" ? { blockHash: hashOf(18, "ff") } :
        failure === "time" ? { blockTimestamp: hex(stamp(18) + 1) } :
        failure === "index" ? { logIndex: "0x0" } :
        failure === "preceding" ? { blockNumber: "0xc", blockHash: hashOf(12), blockTimestamp: hex(stamp(8)) } : {}),
    }] : { number: c.params[0], hash: hashOf(Number(c.params[0])),
      timestamp: hex(stamp(failure === "preceding" && Number(c.params[0]) === 12 ? 8 : Number(c.params[0]))) } })));
  } });
  r.ledger.apply({ from: 10, to: 20, ts: stamp(20), hash: hashOf(20), transfers: [paid], kinds: { [paid.to]: { kind: "wallet" } } });
  tkn.reader.poll = async () => {
    rawPolls++;
    return { head: { n: 20, ts: stamp(20) }, logs: [], to: 9 };
  };
  const stage = () => {
    tkn.reader.next = tkn.reader.start = 10;
    tkn.reader.processed = { n: 9, ts: stamp(9) };
    tkn.rawClaims = [{ from: 10, to: 20, toHash: hashOf(20), ts: stamp(20), afterTs: stamp(9), misses: 0,
      scope: JSON.stringify(tkn.reader.filters), transfers: [paid] }];
  };
  for (failure of ["hash", "time", "index", "preceding"]) {
    stage();
    await r.pollChain({ feed: false });
    assert.equal(tkn.reader.next, 10, failure);
    assert.equal(r.hub.ring.length, 0, failure);
  }
  failure = "outage";
  stage();
  await r.pollChain({ feed: false });
  assert.equal(tkn.rawClaims.length, 1);
  assert.equal(rawPolls, 0);
  await r.pollChain({ feed: false });
  assert.equal(tkn.rawClaims.length, 0);
  assert.equal(rawPolls, 1);
  failure = null;
  stage();
  await r.pollChain({ feed: false });
  assert.equal(tkn.reader.next, 21);
  assert.deepEqual(r.hub.ring.map(x => x.kind), ["transfer", "claim"]);
});

test("financial staging and the protected ordinary reader refuse an impossible shared log position", async t => {
  t.mock.method(console, "log", () => {});
  const now = (TS0 + 80 * 12 + 6) * 1000;
  t.mock.method(Date, "now", () => now);
  const recipient = A(4), hex = n => "0x" + n.toString(16);
  for (const wrong of [true, false]) {
    const claim = { address: DIST, topics: [hashOf(11)], data: hashOf(15), blockNumber: "0x12",
      logIndex: wrong ? "0x4" : "0x5", blockHash: hashOf(18), blockTimestamp: hex(TS0 + 18 * 12), transactionHash: hashOf(111) };
    const w = chain([tr(18, 4, ZERO, recipient, 1)], { head: 80, lie: (_, method, params, result) =>
      method === "eth_getLogs" && params[0].address === DIST && Number(params[0].fromBlock) <= 18 &&
        Number(params[0].toBlock) >= 18 ? [claim] : result });
    const o = object(w, { launch: { from_block: 10, token_block: 10 }, env: { TREASURY: "on", LEDGER_LAG_S: "36" } });
    t.after(() => o.st.db.close());
    const r = await o.start();
    r.role = "rehearsal";
    o.kv[ROLES.rehearsal.secret] = "scope-test";
    o.kv[ROLES.rehearsal.launch] = o.kv.launch;
    await r.readOperator(now);
    r.token.reader.next = r.token.reader.start = 10;
    r.token.reader.safe = 80;
    r.token.segments = { width: 64 };
    r.ledger.apply({ from: 1, to: 9, ts: TS0 + 9 * 12, hash: hashOf(9), transfers: [] });
    r.ledger.setKinds({ [recipient]: { kind: "wallet" } });
    r.treasury.ok = true;
    const head = { n: 80, ts: TS0 + 80 * 12 };
    r.treasury.reader.processed = head;
    r.rehearsalUpstream().observe(now, head, true);
    await r.feedLedger(now, { scanHead: true });
    assert.equal(r.ledger.cursor, 80);
    assert.equal(r.ledger.s.transfers, 1);
    if (wrong) {
      assert.equal(r.token.reader.next, 10);
      assert.equal(r.hub.ring.length, 0);
      r.token.rawClaims = [];
      await r.pollChain({ feed: false });
      assert.equal(r.token.reader.next, 10);
      assert.equal(r.hub.ring.length, 0);
      assert.match(r.token.err, /could not be joined/);
    } else {
      assert.deepEqual(r.hub.ring.map(x => x.kind), ["transfer", "claim"]);
      assert.equal(r.token.reader.next, 81);
    }
  }
});
