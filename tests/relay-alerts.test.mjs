import { signIn, cookieOf, privateState } from './rehearsal-session.mjs';
// The relay's own alerts (spec 47) through the watch's Notify entrypoint, and the dress rehearsal's second object:
// a venue down five minutes and back, a flapping venue held to one message per half hour, the reference exchange
// changing because the larger one stopped, the readers failing, the docs unread, the hourly cap; the rehearsal path
// (a secret in OPS, 404 otherwise, never cached or indexed) and the rehearsal object's own keys, tag and sleep.
// Nothing is sent anywhere: Notify is a stand-in.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { Relay, ROLES, forgetSecret } from "../relay/worker.js";
import { CHAINS } from "../relay/chain.js";

class Sock { constructor() { this.closed = null; } send() {} close(c, w) { this.closed = [c, w]; } }

function fakes({ kv = {}, name, extra = {} } = {}) {
  const store = new Map(), sockets = [], sent = [];
  const ctx = {
    id: name ? { name } : undefined,
    storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => store.get("alarm") ?? null,
      setAlarm: async (t) => { store.set("alarm", t); }, deleteAlarm: async () => { store.delete("alarm"); } },
    blockConcurrencyWhile: (fn) => fn(),
    acceptWebSocket(ws) { sockets.push(ws); }, getWebSockets: () => sockets,
  };
  const reads = [];
  const env = {
    TREASURY: "off", DOCS_SLOW_MS: "86400000", DOCS_URL: "https://docs.example/llms-full.txt",
    CHAIN_RPC: JSON.stringify(Object.fromEntries(Object.keys(CHAINS).map((k) => [k, [`https://${k}.rpc.example`]]))),
    OPS: { get: async (k) => { reads.push(k); return k in kv ? kv[k] : null; } },
    WATCH: { send: async (text) => { sent.push(text); return true; } },
    ...extra,
  };
  return { ctx, env, store, sockets, sent, reads, kv };
}
// a venue link that only says whether it is up
const link = (up, last_error = null) => ({ up, status: () => ({ up: link.state[up] !== undefined ? link.state[up] : up, last_error }), stop() {} });
link.state = {};
function fakeLink(state) { return { status: () => ({ up: state.up, last_error: state.err || null }), stop() {} }; }

async function relayWith(f) {
  const r = new Relay(f.ctx, f.env);
  await r.ready;
  r.docsMeta.ok_at = Date.parse("2026-12-04T12:00:00Z");
  return r;
}

test("a venue down five minutes: one line a non-engineer can act on, then one when it is back", async () => {
  const f = fakes(), r = await relayWith(f);
  const bybit = { up: true };
  r.links.set("bybit", fakeLink(bybit));
  let now = Date.parse("2026-12-04T12:00:00Z");
  await r.checkAlerts(now);
  bybit.up = false; bybit.err = "HTTP 451";
  for (let s = 0; s <= 6 * 60; s += 5) { now += 5e3; await r.checkAlerts(now); }
  assert.deepEqual(f.sent, ["Bybit's feed has been down for 5 minutes (last error: HTTP 451); the 24h volume leaves it out from 10 minutes, and buys and sells skip it."]);
  bybit.up = true;
  now += 60e3; await r.checkAlerts(now);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1], "Bybit's feed is back after 7 minutes.");
});

test("a flapping venue sends no fifty: one start per half hour, and no back for a start held back", async () => {
  const f = fakes(), r = await relayWith(f);
  const v = { up: true };
  r.links.set("okx", fakeLink(v));
  let now = Date.parse("2026-12-04T12:00:00Z");
  // down six minutes, up a minute, fifty times over (about six hours)
  for (let i = 0; i < 50; i++) {
    v.up = false; for (let s = 0; s < 6 * 60; s += 5) { now += 5e3; await r.checkAlerts(now); }
    v.up = true; now += 60e3; await r.checkAlerts(now);
  }
  const starts = f.sent.filter((x) => x.includes("has been down")), backs = f.sent.filter((x) => x.includes("is back"));
  assert.ok(starts.length <= 6 * 2 + 1 && starts.length >= 6, `${starts.length} starts in about six hours`);
  assert.equal(backs.length, starts.length, "each start told has its back, and only those");
  assert.ok(f.sent.length < 30);
});

test("before a launch is in sight a reader's trouble is counted and shown, told to nobody; within 24 hours of `at`, or with the venues open, it is told", async () => {
  const f = fakes(), r = await relayWith(f);
  const now = Date.parse("2026-12-04T12:00:00Z");
  r.treasury = { fails: 20, err: "HTTP 429" };
  r.docsMeta.ok_at = 1;
  await r.checkAlerts(now);
  assert.deepEqual(f.sent, [], "no launch facts: nobody told");
  r.hub.launch = { at: "2026-12-06T12:00:00Z" };
  await r.checkAlerts(now);
  assert.deepEqual(f.sent, [], "a launch 48 hours away: nobody told");
  r.hub.launch = { at: "2026-12-05T11:00:00Z" };
  await r.checkAlerts(now);
  assert.deepEqual(f.sent, ["The Protocol Treasury reader has not read cleanly 20 times in a row: HTTP 429. Buyback and burn figures lag or pause until it does."], "within 24 hours of the launch");
  r.treasury.fails = 0;
  await r.checkAlerts(now + 300e3);
  assert.equal(f.sent[1], "The Protocol Treasury reader is reading again.");
  assert.equal(f.sent.length, 2, "the docs unread before the venues open: nothing");
});

test("the readers failing again and again, and the docs unread for an hour", async () => {
  const f = fakes(), r = await relayWith(f);
  r.links.set("bybit", fakeLink({ up: true }));
  const now = Date.parse("2026-12-04T12:00:00Z");
  r.treasury = { fails: 5, err: "HTTP 429" };
  r.token = { key: "ethereum:0xabc:", fails: 12, err: "no endpoint answered: HTTP 503" };
  r.docsMeta.ok_at = now - 59 * 60e3; r.docs = { status: "HTTP 503" };
  await r.checkAlerts(now);
  assert.deepEqual(f.sent, ["The token's ethereum reader has not read cleanly 12 times in a row: no endpoint answered: HTTP 503. Transfers, claims and the ledger lag or pause until it does."]);
  r.treasury.fails = 6;
  await r.checkAlerts(now + 120e3);
  assert.equal(f.sent[1], "The Protocol Treasury reader has not read cleanly 6 times in a row: HTTP 429. Buyback and burn figures lag or pause until it does.");
  assert.equal(f.sent[2], "Variational's docs have not been read for 1 h 1 min (last try: HTTP 503); a token address published there would not be picked up.");
  r.treasury.fails = 0; r.token.fails = 0; r.docsMeta.ok_at = now + 150e3;
  await r.checkAlerts(now + 180e3);
  assert.deepEqual(f.sent.slice(3).sort(), ["The Protocol Treasury reader is reading again.", "The token's chain reader is reading again.", "Variational's docs are being read again."]);
});

test("the reference exchange changing because the larger one stopped is told; one growing past the other is not", async () => {
  const f = fakes(), r = await relayWith(f);
  const b = { up: true }, y = { up: true };
  r.links.set("binance", fakeLink(b)); r.links.set("bybit", fakeLink(y));
  r.market.add("binance", "binance", "VARUSDT", "USDT"); r.market.add("bybit", "bybit", "VARUSDT", "USDT");
  let now = Date.parse("2026-12-04T12:00:00Z");
  r.market.apply("binance", { k: "tick", price: 1, vq: 900, ts: now }, now);
  r.market.apply("bybit", { k: "tick", price: 1, vq: 500, ts: now }, now);
  await r.checkAlerts(now);
  r.market.apply("bybit", { k: "tick", price: 1, vq: 1000, ts: now + 1e3 }, now + 1e3);   // Bybit grows past Binance
  await r.checkAlerts(now + 2e3);
  assert.deepEqual(f.sent, []);
  // now Bybit stops: its socket down (a reconnect alone is not a stop: round 13, the rehearsal's false line) and nothing
  // from it past the market's bound while Binance carries on: the price follows Binance
  y.up = false;
  await r.checkAlerts(now + 3e3);
  assert.deepEqual(f.sent, []);
  const quiet = now + 1e3 + r.market.freshMs + 1e3;
  r.market.apply("binance", { k: "tick", price: 1, vq: 900, ts: quiet }, quiet);
  await r.checkAlerts(quiet);
  assert.deepEqual(f.sent.filter((x) => /follows/.test(x)), ["Bybit stopped sending, so the price now follows Binance, the next largest exchange."]);
});

test("at most ten alerts an hour: the eleventh says the rest are held, then silence until the hour is out", async () => {
  const f = fakes(), r = await relayWith(f);
  const now = Date.parse("2026-12-04T12:00:00Z");
  for (let i = 0; i < 14; i++) await r.alert(`test:${i}`, `alert ${i}`, now + i * 1e3);
  assert.equal(f.sent.length, 11);
  assert.match(f.sent[10], /^More than 10 relay alerts within the hour; the rest are held until 13:00 UTC/);
  await r.alert("test:late", "after the hour", now + 3601e3);
  assert.equal(f.sent.at(-1), "after the hour");
});

test("the rehearsal path: a secret in OPS, the same 404 as any unknown path otherwise, never cached or indexed", async () => {
  forgetSecret();
  const SECRET = "Zq3v9-wE_7kR2mP8xL4nT6yB";
  const seen = [];
  let opsReads = 0;
  const env = (secret) => ({
    OPS: { get: async (k) => { opsReads++; return k === "rehearsal" ? secret : null; } },
    RELAY: { idFromName: (n) => { seen.push(`id:${n}`); return n; },
      get: (id) => ({ fetch: async (req) => { seen.push(`${id} ${new URL(req.url).pathname} ${req.headers.get("X-Relay-Role")}`); return new Response('{"t":"snap"}'); } }) },
  });
  const go = (path, e, init = {}) => worker.fetch(new Request(`https://varmonitor.xyz${path}`, init), e, { waitUntil() {} });
  assert.equal((await go("/live/rehearsal/state.json", env(SECRET))).status, 404);
  assert.equal(opsReads, 0);
  assert.equal((await signIn(env(null), SECRET)).status, 404);
  forgetSecret();
  assert.equal((await signIn(env(SECRET), "x".repeat(24))).status, 404);
  const login = await signIn(env(SECRET), SECRET), Cookie = cookieOf(login);
  assert.equal(login.status, 204);
  assert.equal(Cookie.includes(SECRET), false);
  assert.match(login.headers.get("Set-Cookie"), /Path=\/live\/rehearsal\/; Secure; HttpOnly; SameSite=Strict/);
  const right = await go("/live/rehearsal/state.json", env(SECRET), { headers: { Cookie } });
  assert.equal(right.status, 200);
  assert.equal(right.headers.get("Cache-Control"), "no-store");
  assert.equal(right.headers.get("X-Robots-Tag"), "noindex, nofollow");
  assert.equal(right.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal((await go("/live/rehearsal/stream", env(SECRET), { headers: { Cookie } })).status, 426);
  assert.equal((await go("/live/rehearsal/stream?epoch=a&seq=1", env(SECRET), { headers: { Upgrade: "websocket", Cookie } })).status, 200);
  assert.equal((await go("/live/rehearsal/state.json", env(SECRET), { method: "POST", body: "x", headers: { Cookie } })).status, 404);
  assert.equal((await go("/live/rehearsal/other", env(SECRET), { headers: { Cookie } })).status, 404);
  assert.deepEqual(seen.filter((x) => !x.startsWith("id:")), ["rehearsal /state rehearsal", "rehearsal /live/stream rehearsal"]);
  assert.equal(opsReads, 2, "the secret read at most once a minute per isolate (after the cache was cleared once)");
  // the real object's paths say which object they are for
  forgetSecret(); seen.length = 0;
  await go("/live/state.json", env(SECRET));
  assert.deepEqual(seen, ["id:live", "live /state live"]);
});

test("the rehearsal object: its own launch facts and reset keys, its lines tagged, asleep without its secret", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  t.mock.method(console, "log", () => {});
  globalThis.fetch = async (url) => { if (String(url).startsWith("https://docs.example")) return new Response("no docs here", { status: 200 }); throw new Error(`unexpected ${url}`); };
  const f = fakes({ name: "rehearsal", kv: { rehearsal: "Zq3v9-wE_7kR2mP8xL4nT6yB", rehearsal_launch: JSON.stringify({ venues: [] }), launch: JSON.stringify({ venues: [{ venue: "bybit", symbol: "REALUSDT" }] }) } });
  const r = new Relay(f.ctx, f.env);
  await r.ready;
  assert.equal(r.role, "rehearsal");
  const now = Date.parse("2026-12-04T12:00:00Z");
  await r.tick(now);
  assert.deepEqual(r.operator, { venues: [] }, "the rehearsal's facts, never the launch's");
  assert.ok(f.reads.includes("rehearsal_launch") && f.reads.includes("rehearsal_reset") && !f.reads.includes("launch") && !f.reads.includes("reset"));
  assert.equal(r.status(now).role, "rehearsal");
  await r.alert("x", "a venue is down", now);
  assert.equal(f.sent.at(-1), "(rehearsal) a venue is down");
  // the secret removed: within a minute the object closes everything and stops its clock
  const reader = new Sock(); f.sockets.push(reader);
  delete f.kv.rehearsal;
  await r.tick(now + 61e3);
  assert.equal(r.dormant, true);
  assert.equal(f.store.has("alarm"), false, "no further alarm");
  assert.deepEqual(reader.closed, [1001, "rehearsal over"]);
  // woken again only by a request, which the Worker forwards only with the secret
  const again = new Relay(f.ctx, f.env);
  await again.ready;
  assert.equal(f.store.has("alarm"), false, "a sleeping rehearsal sets no alarm when built again");
  f.kv.rehearsal = "Zq3v9-wE_7kR2mP8xL4nT6yB";
  forgetSecret();
  const env = { OPS: f.env.OPS, RELAY: { idFromName: n => n, get: () => ({ fetch: req => again.fetch(req) }) } };
  const Cookie = cookieOf(await signIn(env, f.kv.rehearsal));
  assert.equal((await worker.fetch(new Request(privateState, { headers: { Cookie } }), env, { waitUntil() {} })).status, 200);
  assert.equal(again.dormant, false);
  assert.ok(f.store.has("alarm"));
});

test("the live object keeps its keys, reads no rehearsal secret, and tags nothing", async (t) => {
  t.mock.method(console, "log", () => {});
  const f = fakes({ kv: { launch: JSON.stringify({ venues: [] }) } });
  const r = new Relay(f.ctx, f.env);
  await r.ready;
  assert.equal(r.keys, ROLES.live);
  await r.readOperator(Date.parse("2026-12-04T12:00:00Z"));
  assert.deepEqual(f.reads.sort(), ["launch", "ledger", "ledger_rows_day", "reset"]);
  await r.alert("x", "plain", Date.parse("2026-12-04T12:00:00Z"));
  assert.equal(f.sent.at(-1), "plain");
});
