// relay/hub.js and relay/reader.js: the snapshot, the frames with their sequence numbers, a reader that drops and
// resumes ending on exactly what a reader that stayed has, a reader whose place has left the ring getting a snapshot
// from its own chain position, and what survives a restart.
import test from "node:test";
import assert from "node:assert/strict";
import { Hub, keyOf } from "../relay/hub.js";
import { StreamReader } from "../relay/reader.js";

const transfer = (block, index, tokens = 1) => ({ block, index, ts: "2026-03-31T12:35:00Z", from: "0xd", to: "0x" + block, tokens, tx: "0xt" + block });
const tin = (block, index, usd) => ({ block, index, ts: "2026-12-04T01:00:00Z", usd, n: 3, tx: "0xi" + block });
const bar = (m) => ({ start: m * 60e3, o: 1, h: 1, l: 1, c: 1, v: m, closed: true, ref: "bybit" });

// a reader that records everything applied to it, in order
function reader(base = {}) {
  const log = [];
  const r = new StreamReader(base, { event: (k, d) => log.push([k, d.block ?? d.start, d.index ?? null]) });
  r.log = log;
  return r;
}
const feed = (r, frames) => frames.forEach((f) => r.frame(f));

test("a position is a block, or a block and a log index", () => {
  assert.deepEqual(keyOf("100"), { block: 100, index: Infinity });
  assert.deepEqual(keyOf("100.7"), { block: 100, index: 7 });
  assert.equal(keyOf(""), null);
  assert.equal(keyOf("x"), null);
});

test("the snapshot carries the state and the events; frames carry only what changed, with the last sequence number", () => {
  const h = new Hub({ epoch: "e1", clock: () => 5 });
  h.begin("chain", 10);
  h.set("launch", { token: "0xt" });
  h.set("tk", { price: 1, turnover: 10, ts: 1, ref: "bybit", venues: {} });
  h.event("transfer", transfer(10, 0));
  h.frames();
  const snap = JSON.parse(h.snapshot()[0]);
  assert.equal(snap.t, "snap");
  assert.equal(snap.epoch, "e1");
  assert.equal(snap.seq, 1);
  assert.deepEqual(snap.launch, { token: "0xt" });
  assert.deepEqual(snap.events, [[1, "transfer", transfer(10, 0)]]);
  assert.deepEqual(snap.cover, { chain: 10, treasury: null });
  assert.deepEqual(h.frames(), [], "nothing changed, nothing sent");
  h.set("tk", { price: 1, turnover: 10, ts: 1, ref: "bybit", venues: {} });
  assert.deepEqual(h.frames(), [], "the same ticker again is not a change");
  h.set("tk", { price: 1.1, turnover: 11, ts: 2, ref: "bybit", venues: {} });
  h.event("transfer", transfer(11, 0));
  const [d] = h.frames().map((f) => JSON.parse(f));
  assert.deepEqual(d, { t: "d", seq: 2, ev: [[2, "transfer", transfer(11, 0)]], tk: { price: 1.1, turnover: 11, ts: 2, ref: "bybit", venues: {} }, ver: 3 }, "the state's version with it (spec 49)");
});

test("a reader that drops and resumes from its sequence ends on exactly what a reader that stayed has", () => {
  const h = new Hub({ epoch: "e1", chunk: 3 });
  h.begin("chain", 1); h.begin("treasury", 1);
  const a = reader(), b = reader();
  feed(a, h.greet({})); feed(b, h.greet({}));
  let block = 1;
  const step = (n) => {
    for (let i = 0; i < n; i++) { h.event("transfer", transfer(block, 0)); h.event("transfer", transfer(block, 1)); block++; }
    h.event("tin", tin(block, 5, block)); h.event("bar", bar(block));
    h.set("tk", { price: block, turnover: block * 10, ts: block, ref: "bybit", venues: {} });
    return h.frames();
  };
  for (let s = 0; s < 4; s++) { const f = step(2); feed(a, f); feed(b, f); }
  const at = b.url("wss://x/live/stream");
  for (let s = 0; s < 5; s++) feed(a, step(3));                       // b is away for five rounds
  const q = Object.fromEntries(new URL(at).searchParams);
  const back = h.greet(q);
  assert.equal(JSON.parse(back[0]).t, "resume");
  assert.ok(back.length > 3, "the missed events come in frames of at most three events");
  feed(b, back);
  for (let s = 0; s < 3; s++) { const f = step(1); feed(a, f); feed(b, f); }
  assert.deepEqual(b.log, a.log);
  assert.deepEqual(b.state, a.state);
  assert.equal(b.seq, a.seq);
  assert.equal(a.seq, h.seq);
});

test("a reader whose place has left the ring gets a snapshot, and from it only what comes after its own chain position", () => {
  const h = new Hub({ epoch: "e1", ringMax: 10 });
  h.begin("chain", 100);
  const a = reader();
  feed(a, h.greet({}));
  for (let i = 0; i < 6; i++) h.event("transfer", transfer(100 + i, 0));
  feed(a, h.frames());
  const away = Object.fromEntries(new URL(a.url("wss://x")).searchParams);
  for (let i = 6; i < 20; i++) h.event("transfer", transfer(100 + i, 0));
  const all = h.frames();
  const greet = h.greet(away);
  const snap = JSON.parse(greet[0]);
  assert.equal(snap.t, "snap", "seq 6 is no longer held (the ring keeps 10)");
  assert.deepEqual(snap.gap, { chain: 110 }, "held from block 110 only: the reader's block 105 is too old");
  feed(a, greet);
  const stayed = reader();
  feed(stayed, h.snapshot({}));
  assert.deepEqual(a.log.slice(-10), stayed.log, "the ten held transfers, once each");
  assert.equal(a.log.length, 16);
  const ok = h.snapshot({ chain: "112" });
  assert.deepEqual(JSON.parse(ok[0]).events.map((e) => e[2].block), [113, 114, 115, 116, 117, 118, 119]);
  assert.deepEqual(JSON.parse(ok[0]).gap, {});
  assert.ok(all.length);
});

test("a page with a base asks from its base's blocks: every chain event after it, the treasury's after its own", () => {
  const h = new Hub({ epoch: "e1" });
  h.begin("chain", 50); h.begin("treasury", 900);
  for (let i = 0; i < 10; i++) { h.event("transfer", transfer(50 + i, 0)); h.event("tin", tin(900 + i, 1, i)); }
  const r = reader({ chain: 54, treasury: 905 });
  feed(r, h.greet(Object.fromEntries(new URL(r.url("wss://x")).searchParams)));
  assert.deepEqual(r.log.filter(([k]) => k === "transfer").map(([, b]) => b), [55, 56, 57, 58, 59]);
  assert.deepEqual(r.log.filter(([k]) => k === "tin").map(([, b]) => b), [906, 907, 908, 909]);
  const fresh = reader();
  feed(fresh, h.greet({}));
  assert.equal(fresh.log.filter(([k]) => k === "transfer").length, 10, "no base: every chain event held, from the relay's first block");
});

test("closed bars after the reader's own minute; all held (a day's) when it has none", () => {
  const h = new Hub({ epoch: "e1", barsKept: 1440 });
  for (let m = 1; m <= 300; m++) h.event("bar", bar(m));
  const based = reader({ bar: 250 * 60e3 });
  feed(based, h.greet(Object.fromEntries(new URL(based.url("wss://x")).searchParams)));
  assert.deepEqual(based.log.map(([, s]) => s / 60e3), Array.from({ length: 50 }, (_, i) => 251 + i));
  const none = reader();
  feed(none, h.greet({}));
  assert.equal(none.log.length, 300);
  assert.equal(JSON.parse(h.state()).bars.length, 180, "state.json: the last three hours'");
});

test("a long catch-up arrives in frames of at most `chunk` events", () => {
  const h = new Hub({ epoch: "e1", chunk: 4 });
  for (let i = 0; i < 10; i++) h.event("transfer", transfer(i, 0));
  const g = h.snapshot({});
  assert.equal(g.length, 3);
  assert.equal(JSON.parse(g[0]).more, 2);
  assert.deepEqual(g.slice(1).map((f) => JSON.parse(f).ev.length), [4, 2]);
  const r = reader();
  feed(r, g);
  assert.equal(r.log.length, 10);
});

test("across a restart: a clean save (no venue socket, saved before sending) keeps the epoch and readers resume; otherwise a new epoch", () => {
  const h = new Hub({ epoch: "e1" });
  h.begin("treasury", 1);
  const r = reader();
  feed(r, h.greet({}));
  for (let i = 1; i <= 5; i++) h.event("tin", tin(i, 0, i));
  feed(r, h.frames());
  const saved = JSON.parse(JSON.stringify(h.save(600)));
  const h2 = Hub.restore(saved, {}, true);
  h2.event("tin", tin(6, 0, 6));
  h2.frames();
  const back = h2.greet(Object.fromEntries(new URL(r.url("wss://x")).searchParams));
  assert.equal(JSON.parse(back[0]).t, "resume");
  feed(r, back);
  assert.deepEqual(r.log.map(([, b]) => b), [1, 2, 3, 4, 5, 6]);
  const h3 = Hub.restore(saved, {}, false);
  assert.notEqual(h3.epoch, "e1");
  const snap = h3.greet(Object.fromEntries(new URL(r.url("wss://x")).searchParams));
  assert.equal(JSON.parse(snap[0]).t, "snap");
  const before = r.log.length;
  feed(r, snap);
  assert.equal(r.log.length, before, "the snapshot's events are ones the reader has: applied once, never twice");
});

test("a save keeps only the ring's tail and moves the coverage to match", () => {
  const h = new Hub({ epoch: "e1" });
  h.begin("chain", 1);
  for (let i = 1; i <= 10; i++) h.event("transfer", transfer(i, 0));
  const s = h.save(4);
  assert.deepEqual(s.ring.map((e) => e[2].block), [7, 8, 9, 10]);
  assert.equal(s.cover.chain, 7);
});

test("state.json: the same snapshot with the last events only", () => {
  const h = new Hub({ epoch: "e1" });
  for (let i = 0; i < 150; i++) h.event("transfer", transfer(i, 0));
  const s = JSON.parse(h.state());
  assert.equal(s.events.length, 100);
  assert.equal(s.events[0][2].block, 50);
  assert.equal(s.seq, 150);
});
