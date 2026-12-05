// Round 14: every venue socket on the token-side rehearsal (Cloudflare, deployed 91af126) closed about every 16 s.
// openSocket passed AbortSignal.timeout(10000) to the upgrade fetch, and on Cloudflare that signal stays tied to the
// upgraded connection. The bound must end with the handshake. Offline: the stand-in fetch is tests/relay-cf-socket.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { openSocket } from "../relay/worker.js";
import { VenueLink } from "../relay/venues.js";
import { cfUpgrade } from "./relay-cf-socket.mjs";

// AbortSignal.timeout on the mocked clock (the runtime's own timer is out of the mock's reach)
function clocked(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-05T05:49:00Z") });
  const orig = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => { const c = new AbortController(); setTimeout(() => c.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms); return c.signal; };
  t.after(() => { AbortSignal.timeout = orig; });
}
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

test("round 14: a venue socket opened through openSocket against a Cloudflare-like fetch is open and receiving 60 s later, on one connect", async (t) => {
  clocked(t);
  const socks = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { const res = await cfUpgrade(init, 300); socks.push(res.webSocket); return res; };
  t.after(() => { globalThis.fetch = origFetch; });
  const l = new VenueLink({ key: "binance", venue: "binance", symbol: "HYPEUSDT", open: openSocket, fetchImpl: null, onUpdates: () => {} });
  l.adapter = { legs: () => [{ url: "wss://binance.example/ws", subscribe: [{ method: "SUBSCRIBE" }], sides: true }], parse: (d) => JSON.parse(d) };
  l.ensure(Date.now());
  await flush(); t.mock.timers.tick(300); await flush();
  assert.equal(socks.length, 1);
  assert.equal(l.status(Date.now()).up, true, "open once the handshake ends");
  for (let s = 1; s <= 60; s++) {
    t.mock.timers.tick(1000); await flush();
    if (!socks[0].closed) socks[0].emit("message", { data: JSON.stringify([{ k: "tick", price: 59.2, vq: 1e8, ts: Date.now() }]) });
    if (s % 5 === 0) { l.ensure(Date.now()); await flush(); }
  }
  const st = l.status(Date.now());
  assert.equal(socks[0].closed, null, `the first socket still open 60 s on (closed: ${JSON.stringify(socks[0].closed)})`);
  assert.equal(st.up, true);
  assert.equal(st.connects, 1);
  assert.equal(st.messages, 60);
  assert.deepEqual(st.closes, { venue: 0, error: 0, quiet: 0 });
  l.stop();
});

test("round 14: a handshake that outlasts its bound is a failed attempt; a socket that arrives after the bound was given up is closed, not kept", async (t) => {
  clocked(t);
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  // a fetch that honours its signal: rejected at the bound
  globalThis.fetch = (url, init) => cfUpgrade(init, 12000);
  let p = openSocket("wss://slow.example/ws"), err = null;
  p.catch((e) => { err = e; });
  t.mock.timers.tick(10000); await flush();
  assert.ok(err, "given up at 10 s");
  // a fetch that answers after its signal aborted anyway (a response already on its way): the socket is closed
  let late = null;
  globalThis.fetch = (url, init) => new Promise((ok) => setTimeout(() => { late = { status: 101, webSocket: { accept() {}, close(c) { this.closed = c; }, addEventListener() {} } }; ok(late); }, 10500));
  err = null; p = openSocket("wss://late.example/ws"); p.catch((e) => { err = e; });
  t.mock.timers.tick(10500); await flush();
  assert.ok(err, "no socket handed on past its bound");
  assert.ok(late && late.webSocket.closed, "and the one that came is closed");
});
