// The relay before launch (spec 45): src.docs keeps its time and status across a wake; the operator's reset (KV key
// `reset`, once per value, nothing public reaches it); the rolling 24 hours of buys and sells held with the bars across a
// restart; Coinbase's refused channel named and its 24-hour volume from the REST stats; a local run's REST stand-ins
// (KuCoin's connect token); MEXC's frames for a stub; and the chain reader asking every endpoint before it keeps an empty
// answer. No venue, chain or docs host is called.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { Relay, settings } from "../relay/worker.js";
import { ADAPTERS, VenueLink } from "../relay/venues.js";
import { Rpc, LogReader, treasuryFilters, TREASURY, TRANSFER, CHAINS } from "../relay/chain.js";
import { mexcTicker, mexcKline } from "../relay/e2e/mexc_pb.mjs";
import { recordedChain } from "./relay-stub.mjs";

const DOCS = readFileSync(new URL("../relay/fixtures/docs/llms-excerpt.txt", import.meta.url), "utf8");
const STATS = readFileSync(new URL("../relay/fixtures/venues/coinbase_stats.json", import.meta.url), "utf8");

class Sock {
  constructor() { this.sent = []; this.closed = null; }
  send(f) { this.sent.push(f); }
  close(code, why) { this.closed = [code, why]; }
}

function fakes({ kv = {}, extra = {} } = {}) {
  const store = new Map(), sockets = [];
  const ctx = {
    storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => store.get("alarm") ?? null, setAlarm: async (t) => { store.set("alarm", t); } },
    blockConcurrencyWhile: (fn) => fn(),
    acceptWebSocket(ws) { sockets.push(ws); }, getWebSockets: () => sockets,
  };
  const env = {
    DOCS_URL: "https://docs.example/llms-full.txt", TREASURY: "off",
    CHAIN_RPC: JSON.stringify(Object.fromEntries(Object.keys(CHAINS).map((k) => [k, [`https://${k}.rpc.example`]]))),
    OPS: { get: async (k) => (k in kv ? kv[k] : null) },
    ...extra,
  };
  const chain = recordedChain({ logs: [], head: 1000, headTs: 1796346960 });
  globalThis.fetch = async (url, init) => {
    if (String(url) === env.DOCS_URL) return new Response(DOCS, { status: 200 });
    if (String(url).includes(".rpc.example")) return chain(url, init);
    throw new Error(`unexpected fetch ${url}`);
  };
  return { ctx, env, store, sockets, kv };
}

test("src.docs carries the last read's time and status across a wake (it read null after each hibernation)", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  t.mock.method(console, "log", () => {});
  const f = fakes();
  const relay = new Relay(f.ctx, f.env);
  await relay.ready;
  const now = Date.parse("2026-12-04T08:45:00Z");
  await relay.tick(now);
  assert.equal(relay.status(now).docs.status, "read");
  assert.equal(relay.status(now).docs.at, "2026-12-04T08:45:00Z");
  // the object is evicted between alarms and built again from its storage: the docs are not due for ten minutes
  const woken = new Relay(f.ctx, f.env);
  await woken.ready;
  await woken.tick(now + 20e3);
  assert.equal(woken.docsMeta.read_at, now, "not read again on waking");
  assert.deepEqual({ at: woken.status(now + 20e3).docs.at, status: woken.status(now + 20e3).docs.status }, { at: "2026-12-04T08:45:00Z", status: "read" });
  assert.equal(JSON.parse(woken.hub.state()).src.docs.status, "read");
});

test("the operator's reset: a new value in OPS `reset` drops ticker, bars, events and venues and starts a new epoch, once per value", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  t.mock.method(console, "log", () => {});
  const f = fakes({ extra: { DOCS_SLOW_MS: "86400000" } });
  const relay = new Relay(f.ctx, f.env);
  await relay.ready;
  let now = Date.parse("2026-12-04T09:00:00Z");
  await relay.tick(now);
  // a rehearsal's leftovers: events, a closed bar, a ticker, a venue, a reader on the socket
  relay.hub.event("bar", { start: 1, o: 1, h: 1, l: 1, c: 1, v: 1, closed: true, ref: "bybit" });
  relay.hub.event("tin", { block: 5, index: 0, ts: "2026-12-04T09:00:00Z", usd: 1, n: 1, tx: "0x1" });
  relay.hub.set("tk", { price: 1 });
  relay.market.add("bybit", "bybit", "BTCUSDT", "USDT", { sides: true, now });
  relay.treasury = { reader: { next: 777 } };
  const reader = new Sock();
  f.sockets.push(reader);
  const epoch = relay.hub.epoch;
  f.kv.reset = "2026-12-04T09:01Z rehearsal over";
  now += 61e3;
  await relay.tick(now);
  assert.notEqual(relay.hub.epoch, epoch, "a new epoch");
  assert.equal(relay.hub.ring.length, 0);
  assert.deepEqual(relay.hub.bars, []);
  assert.equal(relay.hub.tk, null);
  assert.equal(relay.market.venues.size, 0);
  assert.deepEqual(reader.closed, [1012, "reset"], "every reader reconnects to a snapshot of the new epoch");
  assert.deepEqual(relay.cursors.treasury, { next: 777 }, "the treasury reads on from its block: nothing old sent again");
  assert.equal(relay.status(now).reset.at, "2026-12-04T09:01:01Z");
  // the same value again: nothing; after a restart, still nothing (the value applied is kept)
  const after = relay.hub.epoch;
  now += 61e3;
  await relay.tick(now);
  assert.equal(relay.hub.epoch, after);
  const restarted = new Relay(f.ctx, f.env);
  await restarted.ready;
  await restarted.tick(now + 61e3);
  assert.equal(restarted.resetDone, f.kv.reset);
  // a new value: again
  f.kv.reset = "second";
  await restarted.tick(now + 122e3);
  assert.equal(restarted.resetDone, "second");
});

test("nothing reachable from the public address resets: the Worker answers two paths and never touches OPS", async () => {
  let opsRead = 0;
  const env = { OPS: { get: async () => { opsRead++; return "x"; } }, RELAY: { idFromName: (n) => n, get: () => ({ fetch: async () => new Response("{}") }) } };
  for (const [path, method] of [["/live/state.json?reset=1", "POST"], ["/live/reset", "GET"], ["/live/ops", "PUT"], ["/live/state.json", "DELETE"]]) {
    const r = await worker.fetch(new Request(`https://varmonitor.xyz${path}`, { method, body: method === "GET" ? undefined : "x" }), env, { waitUntil() {} });
    assert.equal(r.status, 404, `${method} ${path}`);
  }
  assert.equal(opsRead, 0);
  // and the object's own fetch has no write path either
  const f = fakes();
  const relay = new Relay(f.ctx, f.env);
  await relay.ready;
  assert.equal((await relay.fetch(new Request("https://x/reset", { method: "POST" }))).status, 404);
});

test("the rolling 24 hours of buys and sells come from the bars held, so a restart does not empty them", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  t.mock.method(console, "log", () => {});
  const f = fakes({ extra: { DOCS_SLOW_MS: "86400000", LAUNCH: JSON.stringify({ venues: [{ venue: "bybit", symbol: "VARUSDT" }, { venue: "mexc", symbol: "VARUSDT" }] }) } });
  const relay = new Relay(f.ctx, f.env);
  await relay.ready;
  relay.arrange = async function arrangeOnlyMarket() {
    for (const [k, v] of [["bybit", "bybit"], ["mexc", "mexc"]]) this.market.add(k, v, "VARUSDT", "USDT", { sides: !!ADAPTERS[v].sides, now: 0 });
  };
  const M = Date.parse("2026-12-05T10:00:00Z");
  await relay.arrange();
  // 25 hours of closed bars: the oldest hour falls outside the window
  for (let i = 0; i < 1500; i++) relay.hub.event("bar", { start: M - (1500 - i) * 60e3, o: 1, h: 1, l: 1, c: 1, v: 10, closed: true, ref: "bybit", buy: 3, sell: 1, net: 2, sides: 1, gaps: i === 1499 ? 1 : 0 });
  relay.market.apply("bybit", { k: "tick", price: 1, vq: 1e6, ts: M + 500 }, M + 500);
  relay.market.apply("bybit", { k: "kline", start: M, o: 1, h: 1, l: 1, c: 1, vq: 5, closed: false, ts: M + 1e3 }, M + 1e3);
  relay.market.apply("bybit", { k: "trade", id: "t", ts: M + 2e3, px: 1, sz: 4, side: "buy", bar: false }, M + 2e3);
  relay.toHub(M + 3e3, true);
  const tk = relay.hub.tk;
  // the hub keeps 1440 bars: 1439 closed in the window (the oldest at M - 24 h falls just outside) and the forming one
  assert.equal(relay.hub.bars.length, 1440);
  assert.equal(tk.net_24h, 1439 * 2 + 4);
  assert.equal(tk.buy_24h, 1439 * 3 + 4);
  assert.equal(tk.sell_24h, 1439);
  assert.deepEqual(tk.sides, ["bybit"], "MEXC reports no sides");
  assert.equal(tk.side_gaps_24h, 2, "the last closed minute's, and the forming one: Bybit joined in it");
  assert.equal(tk.net_from, M - 1439 * 60e3);
  await relay.save(M + 3e3);
  const again = new Relay(f.ctx, f.env);
  await again.ready;
  again.arrange = relay.arrange;
  await again.arrange();
  again.toHub(M + 4e3, true);
  assert.equal(again.hub.tk.net_24h, 1439 * 2, "the closed minutes held: the 24 hours did not empty");
  again.market.apply("bybit", { k: "tick", price: 1, vq: 1e6, ts: M + 4500 }, M + 4500);
  again.market.apply("bybit", { k: "kline", start: M, o: 1, h: 1, l: 1, c: 1, vq: 5, closed: false, ts: M + 5e3 }, M + 5e3);
  again.toHub(M + 6e3, true);
  assert.equal(again.hub.tk.net_24h, 1439 * 2, "the closed minutes' net survived the restart (the forming minute's trade did not: a gap)");
  assert.equal(again.hub.bar.gaps, 1, "the minute the restart cut through is a gap");
});

test("Coinbase: each channel subscribed on its own, a refusal named with its reason, the volume from the REST stats while the socket gives none", async () => {
  const subs = ADAPTERS.coinbase.legs("BTC-USD")[0].subscribe;
  assert.deepEqual(subs.map((m) => m.channels), [["matches"], ["heartbeat"], ["ticker"]]);
  const err = ADAPTERS.coinbase.parse(JSON.stringify({ type: "error", message: "Failed to subscribe", reason: "subscription limit for BTC-USD ticker exceeded" }), "BTC-USD");
  assert.equal(err[0].error, "Failed to subscribe: subscription limit for BTC-USD ticker exceeded");
  let now = 0;
  const asked = [], got = [];
  const link = new VenueLink({ key: "coinbase", venue: "coinbase", symbol: "BTC-USD", clock: () => now,
    open: async () => { const s = new Sock(); s.addEventListener = () => {}; return s; },
    fetchImpl: async (url) => { asked.push(String(url)); return new Response(STATS, { status: 200 }); }, onUpdates: (k, ups) => got.push(...ups) });
  await link.ensure(now);
  now = 20e3; await link.ensure(now);
  assert.equal(asked.length, 0, "not before 30 s");
  now = 31e3; await link.ensure(now);
  assert.deepEqual(asked, ["https://api.exchange.coinbase.com/products/BTC-USD/stats"]);
  assert.equal(got.at(-1).vb, +JSON.parse(STATS).volume);
  now = 36e3; await link.ensure(now);
  assert.equal(asked.length, 1, "every 10 s");
  now = 41e3; await link.ensure(now);
  assert.equal(asked.length, 2);
  assert.equal(link.status(now).rest.ok, true);
  // once the socket's ticker gives the volume, the REST read stops
  link.message(link.legs[0], JSON.stringify({ type: "ticker", product_id: "BTC-USD", price: "51000", volume_24h: "69000", time: "2026-12-04T09:00:00Z" }));
  now = 60e3; await link.ensure(now);
  assert.equal(asked.length, 2, "the socket's volume is 19 s old: no REST read");
});

test("a local run's REST stand-ins: KuCoin's connect token and Coinbase's stats from VENUE_REST", async () => {
  const s = settings({ VENUE_REST: '{"kucoin":"http://127.0.0.1:9191/kucoin/bullet-public","coinbase":"http://127.0.0.1:9191/coinbase"}' });
  assert.deepEqual(s.venueRest, { kucoin: "http://127.0.0.1:9191/kucoin/bullet-public", coinbase: "http://127.0.0.1:9191/coinbase" });
  assert.deepEqual(settings({}).venueRest, {});
  const asked = [], opened = [];
  const link = new VenueLink({ key: "kucoin", venue: "kucoin", symbol: "VAR-USDT", rest: s.venueRest.kucoin, clock: () => 0,
    fetchImpl: async (url) => { asked.push(String(url)); return new Response(JSON.stringify({ code: "200000", data: { token: "t", instanceServers: [{ endpoint: "ws://127.0.0.1:9191/kucoin", pingInterval: 18000 }] } })); },
    open: async (url) => { opened.push(url); const so = new Sock(); so.addEventListener = () => {}; return so; }, onUpdates: () => {} });
  await link.ensure(0);
  assert.deepEqual(asked, ["http://127.0.0.1:9191/kucoin/bullet-public"]);
  assert.match(opened[0], /^ws:\/\/127\.0\.0\.1:9191\/kucoin\?token=t&connectId=/);
  assert.equal(ADAPTERS.coinbase.rest.url("BTC-USD", s.venueRest.coinbase), "http://127.0.0.1:9191/coinbase/products/BTC-USD/stats");
});

test("MEXC's frames for a stub read back through the adapter as the venue's own", () => {
  const ts = 1796374200123;
  assert.deepEqual(ADAPTERS.mexc.parse(mexcTicker({ symbol: "VARUSDT", price: 0.4213, volume: 1234567.8, ts }), "VARUSDT"), [{ k: "tick", price: 0.4213, vq: 1234567.8, ts }]);
  assert.deepEqual(ADAPTERS.mexc.parse(mexcKline({ symbol: "VARUSDT", start: 1796374200000, o: 0.41, h: 0.43, l: 0.4, c: 0.4213, amount: 98765.4, ts }), "VARUSDT"),
    [{ k: "kline", start: 1796374200000, o: 0.41, c: 0.4213, h: 0.43, l: 0.4, vq: 98765.4, closed: false, ts }]);
  assert.deepEqual(ADAPTERS.mexc.parse(mexcTicker({ symbol: "OTHERUSDT", price: 1, volume: 1, ts }), "VARUSDT"), [], "another symbol");
});

test("Treasury waits on a one-to-one disagreement, then hands over the payment once complete lists agree", async () => {
  const pad = (a) => "0x" + "0".repeat(24) + a.slice(2);
  const log = { address: TREASURY.usdc, topics: [TRANSFER, pad("0x" + "11".repeat(20)), pad(TREASURY.address)], data: "0x" + (5e6).toString(16).padStart(64, "0"),
    blockNumber: "0x64", blockHash: "0x" + "64".padStart(64, "0"), logIndex: "0x0", transactionHash: "0x" + "aa".repeat(32), blockTimestamp: "0x6a1b2c00", removed: false };
  const full = recordedChain({ logs: [log], head: 110, headTs: 1796346960, hashes: {} });
  const empty = recordedChain({ logs: [], head: 110, headTs: 1796346960, hashes: {} });
  // Both hold the end block, but one indexer answers empty. Neither list may be treated as the complete truth yet.
  let indexed = false;
  const rpc = new Rpc(["https://a.example", "https://b.example"], { fetchImpl: (url, init) => (String(url).startsWith("https://a.") && !indexed ? empty(url, init) : full(url, init)) });
  const r = new LogReader({ rpc, filters: treasuryFilters(), from: 90, confirm: 0, span: 7200 });
  const handed = [];
  await assert.rejects(r.poll({ hand: range => handed.push(range) }), /independent agreement/);
  assert.equal(r.next, 90, "a one-to-one disagreement never advances the cursor");
  assert.equal(r.processed, undefined); assert.deepEqual(handed, []);
  indexed = true;
  const got = await r.poll();
  assert.equal(got.logs.length, 1, "the payment is not missed");
  assert.equal(got.logs[0].log.transactionHash, log.transactionHash);
  assert.equal(BigInt(got.logs[0].log.data), 5000000n);
  assert.equal(r.next, 111);
  assert.equal((await r.poll()).logs.length, 0, "the confirmed payment is delivered only once");
  // Two complete matching lists outvote one empty indexer without waiting for it to catch up.
  const majority = new Rpc(["https://a.example", "https://b.example", "https://c.example"], { fetchImpl: (url, init) => (String(url).startsWith("https://a.") ? empty(url, init) : full(url, init)) });
  const rMajority = new LogReader({ rpc: majority, filters: treasuryFilters(), from: 90, confirm: 0, span: 7200 });
  const positive = await rMajority.poll();
  assert.equal(positive.logs.length, 1); assert.equal(BigInt(positive.logs[0].log.data), 5000000n);
  assert.equal(rMajority.next, 111);
  // every endpoint empty: the range is empty, and the reader moves on
  const rpc2 = new Rpc(["https://a.example", "https://c.example"], { fetchImpl: empty });
  const r2 = new LogReader({ rpc: rpc2, filters: treasuryFilters(), from: 90, confirm: 0, span: 7200 });
  assert.equal((await r2.poll()).logs.length, 0);
  assert.equal(r2.next, 111);
  // one endpoint alone: nothing to ask
  const rpc3 = new Rpc(["https://a.example"], { fetchImpl: empty });
  await new LogReader({ rpc: rpc3, filters: treasuryFilters(), from: 90, confirm: 0, span: 7200 }).poll();
  assert.equal(rpc3.stats.rechecks || 0, 0);
});
