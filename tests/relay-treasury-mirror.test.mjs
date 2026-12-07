import test from "node:test";
import assert from "node:assert/strict";
import worker, { ROLES } from "../relay/worker.js";
import { Rpc, TREASURY, TRANSFER, pad } from "../relay/chain.js";
import { TREASURY_MIRROR_PATH } from "../relay/treasury-mirror.js";
import { A, chain, hashOf, object } from "./relay-audit-kit.mjs";
import { recordedChain } from "./relay-stub.mjs";

const hex = n => "0x" + n.toString(16);
const date = Math.floor(Date.now() / 1000) - 3600;
const payment = (b, i, tx, units, kind = "in", fork = "") => ({ address: TREASURY.usdc,
  topics: [TRANSFER, pad(kind === "in" ? A(8) : TREASURY.address), pad(kind === "in" ? TREASURY.address : A(8))],
  data: hashOf(units), blockNumber: hex(b), blockHash: hashOf(b, fork), logIndex: hex(i), transactionHash: hashOf(tx),
  blockTimestamp: hex(date + b), removed: false });
const exact = r => r.hub.ring.filter(x => x.kind === "tin" || x.kind === "tout").map(x => JSON.parse(x.s).slice(1));

async function pair(t) {
  t.mock.method(console, "log", () => {});
  const payments = [payment(101, 0, 1001, 10000001), payment(101, 1, 1001, 23750002), payment(102, 0, 1002, 1234567, "out")];
  const publicReads = [], privateReads = [], localReads = [];
  const urls = ["https://a.example", "https://b.example"];
  let head = 104, broken = false;
  const w = chain([]);
  w.rpc = () => new Rpc(urls, { fetchImpl: (url, init) => {
    publicReads.push(JSON.parse(init.body));
    if (broken) throw new Error("fixture outage");
    const times = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [hex(99 + i), hex(date + 99 + i)]));
    return recordedChain({ logs: payments, head, headTs: date + head, hashes: {}, times })(url, init);
  } });
  const pub = object(w, { launch: { token: null }, env: { TREASURY: "on" } });
  let live = await pub.start();
  live.treasury.reader.next = live.treasury.reader.start = 100;
  const relay = { idFromName: name => { assert.equal(name, "live"); return name; }, get: () => ({ fetch: async req => {
    localReads.push(req);
    return live.fetch(req);
  } }) };
  const x = chain([]);
  x.rpc = () => new Rpc(urls, { fetchImpl: (url, init) => { privateReads.push([url, init]); throw new Error("no duplicate upstream read"); } });
  const client = object(x, { launch: { token: null }, env: { TREASURY: "on", RELAY: relay },
    kv: { [ROLES.rehearsal.secret]: "fixture-session-key", [ROLES.rehearsal.launch]: JSON.stringify({ token: null }) } });
  const r = await client.start();
  r.role = "rehearsal";
  await r.readOperator(Date.now());
  t.after(() => { pub.st.db.close(); client.st.db.close(); });
  return { pub, get live() { return live; }, payments, client, r, relay, localReads, publicReads, privateReads,
    head(n) { head = n; }, fail(down) { broken = down; }, async wake() { live = await pub.again().start(); return live; } };
}

test("the private role mirrors only complete public ranges, including multi-log receipts and empty blocks", async t => {
  const p = await pair(t), { live, r } = p;
  await r.pollTreasury();
  assert.equal(r.hub.heads.treasury, undefined);
  assert.equal(r.treasury.ok, false);
  await live.pollTreasury();
  await r.pollTreasury();
  assert.equal(r.treasury.reader.anchor.hash, hashOf(104));
  assert.equal(r.hub.cover.treasury, 100);
  assert.deepEqual(exact(r), exact(live));
  assert.deepEqual(exact(r).map(([kind, x]) => [kind, x.usd, x.n ?? null]), [["tin", 33.750003, 2], ["tout", 1.234567, null]]);
  assert.ok(p.publicReads.some(body => [].concat(body).some(x => x.method === "eth_getLogs")));
  assert.deepEqual(p.privateReads, []);
  assert.ok(p.localReads.every(req => req.method === "GET" && new URL(req.url).pathname === TREASURY_MIRROR_PATH && !req.headers.has("Cookie")));

  p.head(106);
  await live.pollTreasury();
  await r.pollTreasury();
  assert.equal(r.hub.heads.treasury.n, 106);
  assert.equal(r.hub.heads.treasury.ts, date + 106);
  assert.equal(exact(r).length, 2);
  p.payments.push(payment(107, 0, 1003, 987654));
  p.head(107);
  await live.pollTreasury();
  await r.pollTreasury();
  await r.pollTreasury();
  assert.deepEqual(exact(r), exact(live));
  assert.equal(exact(r).length, 3);
  assert.equal(new URL(p.localReads.at(-1).url).searchParams.get("after"), "107");
  assert.equal(new URL(p.localReads.at(-1).url).searchParams.get("hash"), hashOf(107));
  await r.save(Date.now());
  const resumed = await p.client.again().start();
  await resumed.pollTreasury();
  assert.equal(resumed.keys, ROLES.rehearsal);
  assert.equal(resumed.treasury.sourceEpoch, live.hub.epoch);
  assert.deepEqual(exact(resumed), exact(live));

  await r.reset("private-rehearsal-reset");
  await r.arrange(p.client.facts(), Date.now());
  await r.pollTreasury();
  assert.equal(new URL(p.localReads.at(-1).url).searchParams.has("after"), false);
  assert.deepEqual(exact(r), exact(live), "a cold private ring needs the full retained public slice");
});

test("an unfinished public fork is replaced after a same-epoch wake without resetting token state", async t => {
  const p = await pair(t), { live, r } = p;
  p.payments.length = 0;
  p.head(100);
  await live.pollTreasury();
  await live.save(Date.now());
  const originalPublicEpoch = live.hub.epoch;
  p.head(101);
  p.payments.push(payment(101, 0, 1011, 11000000));
  await live.pollTreasury();
  await r.pollTreasury();
  assert.equal(exact(r)[0][1].usd, 11);
  const privateEpoch = r.hub.epoch;
  r.hub.set("tk", { last: 48 });
  r.hub.set("lg", { block: 77 });
  const resumed = await p.wake();
  assert.equal(resumed.hub.epoch, originalPublicEpoch);
  await r.pollTreasury();
  assert.equal(r.treasury.ok, false, "an older checkpoint does not advance the private cursor");
  assert.equal(exact(r)[0][1].usd, 11);
  p.payments.splice(0, 1, payment(101, 0, 1021, 21000000, "in", "f"), payment(102, 0, 1022, 22000000));
  p.head(102);
  await resumed.pollTreasury();
  await r.pollTreasury();
  assert.notEqual(r.hub.epoch, privateEpoch);
  assert.deepEqual(r.hub.tk, { last: 48 });
  assert.deepEqual(r.hub.lg, { block: 77 });
  assert.deepEqual(exact(r), exact(resumed));
  assert.deepEqual(exact(r).map(([, receipt]) => receipt.usd), [21, 22]);
  assert.equal(r.hub.heads.treasury.n, 102);
});

test("an older public health checkpoint cannot readmit a private mirror at the same verified block", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const p = await pair(t), { live, r } = p;
  await live.pollTreasury();
  await live.save(now);
  await r.pollTreasury();
  assert.equal(r.treasury.ok, true);
  now += 20000;
  p.fail(true);
  await live.pollTreasury();
  assert.equal(live.saveDue, true, "a failed public check dirties its ordinary checkpoint");
  await r.pollTreasury();
  assert.equal(r.treasury.ok, false);
  await r.save(now);
  const privateWake = await p.client.again().start();
  const resumed = await p.wake();
  assert.equal(resumed.hub.epoch, live.hub.epoch);
  await privateWake.pollTreasury();
  assert.equal(privateWake.treasury.ok, false);
  assert.match(privateWake.treasury.err, /health check regressed/);
  assert.equal(privateWake.treasury.reader.anchor.hash, hashOf(104));
  assert.deepEqual(exact(privateWake), exact(live));
  now += 8000;
  p.fail(false);
  p.head(105);
  await resumed.pollTreasury();
  await privateWake.pollTreasury();
  assert.equal(privateWake.treasury.ok, true);
  assert.equal(privateWake.treasury.reader.anchor.hash, hashOf(105));
});

test("a private wake refills certified Treasury receipts evicted by unrelated events in its saved tail", async t => {
  const p = await pair(t), { live, r } = p;
  await live.pollTreasury();
  await r.pollTreasury();
  r.hub.events(Array.from({ length: 601 }, (_, i) => ["transfer", { block: 1000 + i, index: 0, ts: new Date().toISOString(),
    from: A(1), to: A(2), tokens: 1, tx: hashOf(i + 100) }]));
  await r.save(Date.now());
  const resumed = await p.client.again().start();
  assert.deepEqual(exact(resumed), [], "the durable mixed tail dropped both earlier receipts");
  const epoch = resumed.hub.epoch;
  await resumed.pollTreasury();
  assert.notEqual(resumed.hub.epoch, epoch);
  assert.deepEqual(exact(resumed), exact(live));
  assert.equal(resumed.hub.ring.filter(x => x.kind === "transfer").length, 600);
  assert.equal(resumed.hub.heads.treasury.n, live.hub.heads.treasury.n);
});

test("only the live role binding serves the fixed route and a closed private generation cannot write", async t => {
  const p = await pair(t), { live, r } = p;
  const url = new URL(TREASURY_MIRROR_PATH, "https://varmonitor.xyz");
  const forbidden = { RELAY: { idFromName: () => assert.fail("public requests must not reach the binding") } };
  assert.equal((await worker.fetch(new Request(url), forbidden)).status, 404);
  assert.equal((await r.fetch(new Request(url))).status, 404);
  await live.pollTreasury();
  let release;
  p.relay.get = () => ({ fetch: async () => new Promise(resolve => { release = resolve; }) });
  const pending = r.pollTreasury();
  r.dormant = true;
  release(await live.fetch(new Request(url)));
  await pending;
  assert.equal(r.hub.heads.treasury, undefined);
  assert.deepEqual(exact(r), []);
});

test("an out-of-horizon public schedule hint does not invalidate canonical Treasury receipts", async t => {
  const p = await pair(t), { live, r } = p;
  await live.pollTreasury();
  live.next.treasury = Date.now() + 89000;
  await r.pollTreasury();
  assert.equal(r.treasury.ok, true);
  assert.equal(r.treasury.publicCheckDue, null);
  assert.deepEqual(exact(r), exact(live));
  assert.equal(r.hub.heads.treasury.n, 104);
  live.next.treasury = Date.now() + 3000;
  await r.pollTreasury();
  assert.equal(r.treasury.publicCheckDue, live.next.treasury);
});
