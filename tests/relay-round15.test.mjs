// Round 15 (the review of 8cb351a): the overpaid line told once and never again (B: the flag kept through a reset, a
// rebuild and the overpay clearing), and two notes on the venue sockets: `last_close.lived_s` counted from the tick's
// time rather than the socket's opening, and `gaps` counting each failed reconnect of a socket already replaced.
// Offline. Defect A (the reader's pace) is in tests/relay-endpoint-states.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { chain, object, tr, A, DIST, ZERO } from "./relay-audit-kit.mjs";
import { VenueLink } from "../relay/venues.js";

const R = Array.from({ length: 4 }, (_, i) => A(0x7101 + i));
const overpaidLines = (o) => o.sent.filter((x) => /paid out as claims/.test(x));
async function settle(o) { for (let i = 0; i < 20 && !(o.r.ledger && o.r.ledger.s.cursor === 100); i++) await o.step(); await o.step(); }

test("round 15, B: the overpaid line is told again after a rebuild that leaves token_block still wrong, and after the overpay clears and comes back", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  // the log starts at block 30: the distributor's 1,000 from block 12 are before it (round 13's case)
  const list = [tr(12, 0, ZERO, DIST, 1000), tr(31, 0, ZERO, DIST, 50), tr(32, 0, DIST, R[0], 300), tr(33, 0, DIST, R[1], 200)];
  const o = object(chain(list), { launch: { token_block: 30, from_block: 30, supply: 1e6 } });
  await o.start();
  await settle(o);
  assert.equal(overpaidLines(o).length, 1, "told once");
  await o.step(); await o.step();
  assert.equal(overpaidLines(o).length, 1, "and once only while it lasts");
  // the operator rebuilds, token_block still 30: the same overpay, told again
  o.kv.ledger = "rebuild 1";
  await settle(o);
  assert.equal(o.r.hub.lg.genesis.share, null);
  assert.equal(overpaidLines(o).length, 2, "told again after the rebuild");
  // token_block corrected (12) and rebuilt: the overpay clears; set wrong again and rebuilt: told a third time
  o.setFacts({ token_block: 12, from_block: 12 }); o.kv.ledger = "rebuild 2";
  await settle(o);
  assert.ok(o.r.hub.lg.genesis.share !== null && o.r.hub.lg.genesis.share <= 1, `cleared: ${JSON.stringify(o.r.hub.lg.genesis)}`);
  assert.equal(o.r.lgc.overpaid_told, false, "the flag cleared with the overpay");
  o.setFacts({ token_block: 30, from_block: 30 }); o.kv.ledger = "rebuild 3";
  await settle(o);
  assert.equal(overpaidLines(o).length, 3, "told again when it comes back");
});

test("round 15, B: the operator's reset clears the overpaid flag and its cooldown", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const list = [tr(12, 0, ZERO, DIST, 1000), tr(31, 0, ZERO, DIST, 50), tr(32, 0, DIST, R[0], 300), tr(33, 0, DIST, R[1], 200)];
  const o = object(chain(list), { launch: { token_block: 30, from_block: 30, supply: 1e6 } });
  await o.start();
  await settle(o);
  assert.equal(overpaidLines(o).length, 1);
  await o.r.reset("r1", Date.now());
  assert.equal(o.r.lgc.overpaid_told, false);
  assert.equal(o.r.alerts.sent["ledger:overpaid"], undefined);
});

function link(open) {
  let now = 1796449740000;
  const l = new VenueLink({ key: "binance", venue: "binance", symbol: "HYPEUSDT", clock: () => now, fetchImpl: null, onUpdates: () => {}, open });
  l.adapter = { legs: () => [{ url: "wss://binance.example/0", subscribe: [{}], sides: true }], parse: (d) => JSON.parse(d) };
  return { l, at: (ms) => { now += ms; return now; }, now: () => now };
}
const sock = () => { const s = { l: {}, addEventListener(t, fn) { (s.l[t] ||= []).push(fn); }, send() {}, close() {}, emit(t, e) { for (const fn of s.l[t] || []) fn(e); } }; return s; };

test("round 15, note: last_close.lived_s counts from the socket's own opening, not from the tick that asked for it", async () => {
  let release;
  const s = sock(), c = link(() => new Promise((ok) => { release = () => ok(s); }));
  const p = c.l.ensure(c.now());
  await new Promise((r) => setImmediate(r));
  c.at(4000); release(); await p;                                   // the handshake took 4 s
  s.emit("message", { data: JSON.stringify([{ k: "tick", price: 1, vq: 1, ts: c.now() }]) });
  c.at(10000);
  s.emit("close", { code: 1006, reason: "" });
  assert.equal(c.l.status(c.now()).last_close.lived_s, 10, "open 10 s (14 s since the tick asked)");
});

test("round 15, note: gaps counts a socket replaced after its trades began once, however many reconnects fail after it", async () => {
  let n = 0;
  const socks = [], c = link(async () => { n++; if (n >= 2) throw new Error("refused"); const s = sock(); socks.push(s); return s; });
  await c.l.ensure(c.now());
  socks[0].emit("message", { data: JSON.stringify([{ k: "tick", price: 1, vq: 1, ts: c.now() }]) });
  socks[0].emit("close", { code: 1006 });
  for (let i = 0; i < 4; i++) await c.l.ensure(c.at(70e3));       // four failed reconnects
  const st = c.l.status(c.now());
  assert.equal(st.connects, 5);
  assert.equal(st.gaps, 1);
});
