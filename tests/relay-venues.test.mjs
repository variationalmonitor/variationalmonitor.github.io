// relay/venues.js: every adapter against a recorded sample of its venue's real public messages (BTC, 4 Dec 2026,
// relay/fixtures/venues/), the USD conversion with the venue's own USDT market, the sum over venues and the reference
// venue, the one-minute bar, and a venue's connection (subscribe, keep alive, reconnect with backoff) on fake sockets.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ADAPTERS, VENUE_NAMES, VenueState, Market, VenueLink } from "../relay/venues.js";

const FIX = new URL("../relay/fixtures/venues/", import.meta.url);
const SYMBOL = { bybit: "BTCUSDT", binance: "BTCUSDT", okx: "BTC-USDT", upbit: "KRW-BTC", bithumb: "KRW-BTC", coinbase: "BTC-USD",
  kucoin: "BTC-USDT", gate: "BTC_USDT", bitget: "BTCUSDT", mexc: "BTCUSDT", hyperliquid: "@142" };

// every message of a sample, as the socket gave it: text, or the bytes of a binary frame
function sample(file) {
  const lines = readFileSync(new URL(`${file}.jsonl`, FIX), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { head: lines[0], msgs: lines.slice(1).map((l) => ({ at: l.at, data: l.text !== undefined ? l.text : Uint8Array.from(Buffer.from(l.b64, "base64")) })) };
}
function run(venue, files = [venue]) {
  const a = ADAPTERS[venue], s = SYMBOL[venue], st = new VenueState(venue, s, a.quote(s)), ups = [];
  for (const f of files) for (const m of sample(f).msgs) for (const u of a.parse(m.data, s)) { ups.push(u); st.apply(u, m.at); }
  const kinds = {};
  for (const u of ups) kinds[u.k] = (kinds[u.k] || 0) + 1;
  return { st, ups, kinds, first: (k) => ups.find((u) => u.k === k) };
}
const near = (x, y, tol, msg) => assert.ok(Math.abs(x - y) <= tol, `${msg}: ${x} vs ${y}`);

test("there is an adapter, a sample and a symbol for each of the eleven venues", () => {
  assert.deepEqual(VENUE_NAMES.sort(), Object.keys(SYMBOL).sort());
  for (const v of VENUE_NAMES) assert.ok(sample(v).msgs.length > 5, v);
});

// the first ticker of each sample, as the venue printed it (the fixture's own text)
const FIRST_TICK = {
  bybit: { price: 53252.2, vq: 2434334106.17275068 },
  binance: { price: 53245.31, vq: 6963898099.2658161 },
  okx: { price: 53251.2, vq: 2735027015.946654048 },
  upbit: { price: 72531000, vq: 852966914724.4799 },
  bithumb: { price: 72463000, vq: 335298799767.8971 },
  coinbase: { price: 53145.36, vb: 74283.94693975 },
  kucoin: { price: 53249.6, vq: 1331582369.8905585 },
  gate: { price: 53251.4, vq: 2870118700.1512921 },
  bitget: { price: 53260, vq: 1077138455.44738 },
  mexc: { price: 53246.8, vq: 1175072102.61 },
  hyperliquid: { vq: 273548701.6534602642 },
};

for (const venue of VENUE_NAMES) {
  test(`${venue}: the sample's ticker, its minute and its USD figures`, () => {
    const r = run(venue, venue === "okx" ? ["okx", "okx_business"] : [venue]);
    const t = r.first("tick"), want = FIRST_TICK[venue];
    for (const [k, v] of Object.entries(want)) near(t[k], v, Math.abs(v) * 1e-12, `${venue} first tick ${k}`);
    assert.ok(r.kinds.kline || r.kinds.trade, `${venue} gives its minute (${JSON.stringify(r.kinds)})`);
    // BTC traded near $53,250 on every venue in these samples; KRW venues convert with their own KRW-USDT (about 1,360)
    near(r.st.priceUsd(), 53250, 200, `${venue} price in USD`);
    const bar = r.st.barUsd();
    assert.equal(bar.start, 1796346960000, `${venue} minute start`);
    assert.ok(bar.l <= bar.c && bar.c <= bar.h && bar.v > 0, `${venue} bar ${JSON.stringify(bar)}`);
    assert.ok(r.st.volUsd() > 1e8, `${venue} 24-hour volume in USD`);
  });
}

test("a KRW venue converts its price and volume with its own KRW-USDT trade, never another rate", () => {
  const { st } = run("upbit");
  assert.equal(st.quote, "KRW");
  assert.ok(st.fx >= 1355 && st.fx <= 1365, `KRW-USDT ${st.fx}`);
  near(st.volUsd(), st.vq / st.fx, 1e-6, "volume / fx");
  const fresh = new VenueState("upbit", "KRW-BTC", "KRW");
  fresh.apply({ k: "tick", price: 72e6, vq: 1e9, ts: 1 }, 1);
  assert.equal(fresh.priceUsd(), undefined, "no USD figure before the venue's own USDT price arrives");
  assert.equal(fresh.volUsd(), undefined);
});

test("Coinbase's 24-hour volume is in BTC only: its USD figure is that times its own last price, marked as such", () => {
  const { st } = run("coinbase");
  assert.equal(st.basis(), "base");
  near(st.volUsd(), st.vb * st.price, 1e-6, "base x last");
});

test("a trade-built minute: replayed trades (same id) count once, a late trade of an earlier minute not at all", () => {
  const st = new VenueState("bithumb", "KRW-BTC", "KRW");
  st.apply({ k: "fx", price: 1000 }, 0);
  const t0 = Date.parse("2026-12-04T01:00:10Z");
  st.apply({ k: "trade", id: "1", ts: t0, px: 100000, sz: 1 }, t0);
  st.apply({ k: "trade", id: "1", ts: t0, px: 100000, sz: 1 }, t0);
  st.apply({ k: "trade", id: "2", ts: t0 + 5e3, px: 101000, sz: 2 }, t0 + 5e3);
  assert.deepEqual(st.barUsd(), { start: Date.parse("2026-12-04T01:00:00Z"), o: 100, h: 101, l: 100, c: 101, v: 302, closed: false,
    close_kind: 'trades', source_ts: t0 + 5e3, activation_at: null, volume_evidence: 'positive' });
  st.apply({ k: "trade", id: "3", ts: t0 + 60e3, px: 99000, sz: 1 }, t0 + 60e3);
  assert.equal(st.apply({ k: "trade", id: "4", ts: t0 + 1e3, px: 1, sz: 1 }, t0 + 61e3), false, "a trade of the closed minute");
  assert.equal(st.barUsd().v, 99);
});

test("Bithumb's trade id past 2^53 is read as text, so two trades never share one", () => {
  const raw = '{"type":"trade","code":"KRW-BTC","trade_price":1,"trade_volume":1,"trade_timestamp":1,"sequential_id":1288441992191174068}';
  const raw2 = raw.replace("1288441992191174068", "1288441992191174069");
  assert.notEqual(ADAPTERS.bithumb.parse(raw, "KRW-BTC")[0].id, ADAPTERS.bithumb.parse(raw2, "KRW-BTC")[0].id);
});

test("the market: the sum over fresh venues, the reference venue has the most volume, and its last trade is the price", () => {
  const m = new Market({ freshMs: 60e3 }), now = 1_000_000;
  m.add("bybit", "bybit", "VARUSDT", "USDT");
  m.add("upbit", "upbit", "KRW-VAR", "KRW");
  m.add("gate", "gate", "VAR_USDT", "USDT");
  m.apply("bybit", { k: "tick", price: 1.0, vq: 5e6, ts: now }, now);
  m.apply("upbit", { k: "fx", price: 1400 }, now);
  m.apply("upbit", { k: "tick", price: 1428, vq: 14e9, ts: now }, now);      // 10M USD at 1,400 KRW per USDT
  m.apply("gate", { k: "tick", price: 0.99, vq: 1e6, ts: now - 120e3 }, now - 120e3);
  const s = m.summary(now);
  assert.equal(s.ref, "upbit");
  assert.equal(s.price, 1.02);
  assert.equal(s.volume_24h_usd, 15e6, "gate is stale (heard from two minutes ago) and left out");
  assert.equal(s.venues.gate.fresh, false);
  assert.deepEqual(m.ticker(now), { price: 1.02, turnover: 15e6, ts: now, ref: "upbit", venues: { bybit: [1, 5e6], upbit: [1.02, 1e7] } });
});

test("the one-minute bar: the reference venue's prices, every venue's volume; closed by the reference or by the clock", () => {
  const m = new Market({ graceMs: 5e3 }), M = Date.parse("2026-03-31T12:35:00Z");
  m.add("a", "bybit", "X", "USDT"); m.add("b", "gate", "X", "USDT");
  m.apply("a", { k: "tick", price: 1, vq: 9e6, ts: M }, M);
  m.apply("b", { k: "tick", price: 1, vq: 1e6, ts: M }, M);
  m.apply("a", { k: "kline", start: M, o: 1, h: 1.2, l: 0.9, c: 1.1, vq: 1000, closed: false, ts: M + 20e3 }, M + 20e3);
  m.apply("b", { k: "kline", start: M, o: 1, h: 1.5, l: 0.5, c: 1.0, vq: 300, closed: false, ts: M + 21e3 }, M + 21e3);
  assert.deepEqual(m.forming(M), { start: M, o: 1, h: 1.2, l: 0.9, c: 1.1, v: 1300, ref: "a", closed: false,
    close_kind: 'clock', source_ts: M + 20e3, activation_at: null, volume_evidence: 'positive' });
  assert.deepEqual(m.close(M + 30e3), [], "not yet");
  m.apply("a", { k: "kline", start: M, o: 1, h: 1.2, l: 0.9, c: 1.15, vq: 1100, closed: true, ts: M + 60e3 }, M + 60e3);
  assert.deepEqual(m.close(M + 60e3), [{ start: M, o: 1, h: 1.2, l: 0.9, c: 1.15, v: 1400, ref: "a", closed: true,
    close_kind: 'exchange', source_ts: M + 60e3, activation_at: null, volume_evidence: 'positive' }], "the reference venue closed it");
  m.apply("b", { k: "kline", start: M + 60e3, o: 1, h: 1, l: 1, c: 1, vq: 50, closed: false, ts: M + 61e3 }, M + 61e3);
  assert.equal(m.close(M + 100e3).length, 0);
  assert.equal(m.close(M + 125e3)[0].v, 50, "the clock passed the minute's end and its grace");
  assert.equal(m.apply("b", { k: "kline", start: M + 60e3, o: 1, h: 1, l: 1, c: 1, vq: 70, ts: M + 126e3 }, M + 126e3) && m.forming(M), null, "a late update of a closed minute opens nothing");
});

// ---------- the connection, on fake sockets ----------
class FakeSocket {
  constructor(url) { this.url = url; this.sent = []; this.l = {}; this.closed = false; }
  addEventListener(t, f) { (this.l[t] = this.l[t] || []).push(f); }
  send(s) { if (this.closed) throw new Error("closed"); this.sent.push(s); }
  close() { this.closed = true; }
  emit(t, data) { for (const f of this.l[t] || []) f({ data }); }
}

test("a venue link subscribes on open, pings on time, hands updates on, reconnects after a drop with a growing pause", async () => {
  let now = 0;
  const opened = [], got = [];
  const link = new VenueLink({ key: "bybit", venue: "bybit", symbol: "BTCUSDT", clock: () => now,
    open: async (url) => { const s = new FakeSocket(url); opened.push(s); return s; }, onUpdates: (k, ups) => got.push(...ups) });
  await link.ensure(now);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].url, "wss://stream.bybit.com/v5/public/spot");
  assert.deepEqual(JSON.parse(opened[0].sent[0]), { op: "subscribe", args: ["tickers.BTCUSDT", "kline.1.BTCUSDT", "publicTrade.BTCUSDT"] });
  for (const m of sample("bybit").msgs.slice(0, 5)) opened[0].emit("message", m.data);
  assert.ok(got.some((u) => u.k === "tick") && got.some((u) => u.k === "kline"));
  now = 20e3; await link.ensure(now);
  assert.deepEqual(JSON.parse(opened[0].sent.at(-1)), { op: "ping" }, "the ping every 20 s");
  assert.equal(link.status(now).up, true);
  opened[0].emit("close");
  assert.equal(link.status(now).up, false);
  now = 21e3; await link.ensure(now);
  assert.equal(opened.length, 1, "2 s pause before the first reconnect");
  now = 22.5e3; await link.ensure(now);
  assert.equal(opened.length, 2);
  opened[1].emit("close");                         // fails again before any data: the pause doubles
  now = 25e3; await link.ensure(now);
  assert.equal(opened.length, 2, "4 s pause");
  now = 26.6e3; await link.ensure(now);
  assert.equal(opened.length, 3);
});

test("a venue link re-sends its subscription while a symbol not yet trading sends nothing, and drops a socket that went quiet", async () => {
  let now = 0;
  const opened = [];
  const link = new VenueLink({ key: "gate", venue: "gate", symbol: "VAR_USDT", clock: () => now, staleMs: 90e3, resubMs: 60e3,
    open: async (url) => { const s = new FakeSocket(url); opened.push(s); return s; }, onUpdates: () => {} });
  await link.ensure(now);
  const subs = () => opened[0].sent.filter((s) => JSON.parse(s).event === "subscribe").length;
  assert.equal(subs(), 3, "the ticker, the candle and the trades");
  opened[0].emit("message", JSON.stringify({ channel: "spot.pong", event: "", result: null }));   // alive, but no data
  now = 61e3; opened[0].emit("message", JSON.stringify({ channel: "spot.pong" })); await link.ensure(now);
  assert.equal(subs(), 6, "subscribed again after a minute without data");
  now = 200e3; await link.ensure(now);
  assert.equal(opened[0].closed, true, "quiet past 90 s: closed");
});

test("KuCoin asks for a public connect token before each connection, and never shows it", async () => {
  const fetchImpl = async (url, init) => {
    assert.equal(url, "https://api.kucoin.com/api/v1/bullet-public");
    assert.equal(init.method, "POST");
    return new Response(JSON.stringify({ code: "200000", data: { token: "SECRET-LOOKING", instanceServers: [{ endpoint: "wss://ws-api-spot.kucoin.com/", pingInterval: 18000 }] } }));
  };
  const opened = [];
  const link = new VenueLink({ key: "kucoin", venue: "kucoin", symbol: "BTC-USDT", fetchImpl, clock: () => 0,
    open: async (url) => { opened.push(url); throw new Error(`could not reach ${url}`); }, onUpdates: () => {} });
  await link.ensure(0);
  assert.match(opened[0], /^wss:\/\/ws-api-spot\.kucoin\.com\/\?token=SECRET-LOOKING&connectId=/);
  assert.ok(!link.status(0).last_error.includes("SECRET-LOOKING"), link.status(0).last_error);
});

test("OKX keeps its candles on a second socket; both are opened, one at a time", async () => {
  const opened = [];
  const link = new VenueLink({ key: "okx", venue: "okx", symbol: "BTC-USDT", clock: () => 0,
    open: async (url) => { const s = new FakeSocket(url); opened.push(s); return s; }, onUpdates: () => {} });
  await link.ensure(0);
  assert.deepEqual(opened.map((s) => s.url), ["wss://ws.okx.com/ws/v5/public", "wss://ws.okx.com/ws/v5/business"]);
});
