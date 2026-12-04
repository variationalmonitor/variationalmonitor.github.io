// Buys and sells (spec 45): the taker's side each adapter assigns, proven per venue against a recorded sample of the
// venue's own trade messages (relay/fixtures/venues/<venue>_trades.jsonl, 4 Dec 2026, a few seconds to a minute each):
// the side must agree with the tick rule (a trade above the last different price is a buy) clearly more often than not.
// Then the minute's buys and sells over venues, KRW at the venue's own rate, the gaps a reconnect leaves, the bar and the
// rolling 24 hours. No venue is called.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ADAPTERS, VenueState, Market } from "../relay/venues.js";
import { fields, str, num } from "../relay/pb.js";

const FIX = new URL("../relay/fixtures/venues/", import.meta.url);
function sample(file) {
  const lines = readFileSync(new URL(`${file}.jsonl`, FIX), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { head: lines[0], msgs: lines.slice(1).map((l) => ({ at: l.at, data: l.text !== undefined ? l.text : Uint8Array.from(Buffer.from(l.b64, "base64")) })) };
}
// the pair each sample was recorded on (Hyperliquid's on HYPE/USDC: UBTC trades too thinly for the tick rule)
const PAIR = { bybit: "BTCUSDT", okx: "BTC-USDT", upbit: "KRW-BTC", bithumb: "KRW-BTC", coinbase: "BTC-USD", kucoin: "BTC-USDT",
  gate: "BTC_USDT", bitget: "BTCUSDT", hyperliquid: "@107" };

/** The tick rule over trades in time order: {n classified, agree, rate, z} (z: how many standard errors above a coin toss). */
function tickRule(trades) {
  let lastDiff = null, prev = null, n = 0, agree = 0;
  for (const t of trades) {
    if (prev !== null && t.px !== prev) lastDiff = prev;
    prev = t.px;
    if (lastDiff === null || t.px === lastDiff) continue;
    n++;
    if ((t.px > lastDiff) === (t.side === "buy")) agree++;
  }
  const rate = agree / n;
  return { n, agree, rate, z: (rate - 0.5) / Math.sqrt(0.25 / n) };
}
const inTime = (trades) => trades.map((t, i) => ({ ...t, i })).sort((a, b) => a.ts - b.ts || a.i - b.i);

test("every venue that reports sides agrees with the tick rule on its own trades, clearly more often than not", (t) => {
  const rates = {};
  for (const [venue, pair] of Object.entries(PAIR)) {
    const a = ADAPTERS[venue];
    assert.equal(a.sides, "trade", venue);
    const trades = [];
    for (const m of sample(`${venue}_trades`).msgs) for (const u of a.parse(m.data, pair)) if (u.k === "trade") trades.push(u);
    assert.ok(trades.length > 50, `${venue}: ${trades.length} trades`);
    assert.ok(trades.every((u) => u.side === "buy" || u.side === "sell"), `${venue}: every trade has a side`);
    const r = tickRule(inTime(trades));
    rates[venue] = `${(r.rate * 100).toFixed(1)}% of ${r.n}`;
    assert.ok(r.n >= 50 && r.rate >= 0.65 && r.z >= 3, `${venue}: ${r.agree} of ${r.n} (${(r.rate * 100).toFixed(1)}%)`);
  }
  t.diagnostic(JSON.stringify(rates));
});

test("Coinbase's side on a match is the maker's: the taker's is the other, and only that way round agrees", () => {
  const raw = sample("coinbase_trades").msgs.map((m) => JSON.parse(m.data)).filter((m) => m.type === "match" || m.type === "last_match");
  const ours = inTime(raw.flatMap((m) => ADAPTERS.coinbase.parse(JSON.stringify(m), "BTC-USD")));
  assert.ok(ours.every((u, i) => u.side !== undefined));
  const asSent = inTime(raw.map((m) => ({ ts: Date.parse(m.time), px: +m.price, side: m.side })));
  assert.ok(tickRule(ours).rate > 0.8, "the taker's side");
  assert.ok(tickRule(asSent).rate < 0.2, "the maker's side, read as it is sent, disagrees");
});

test("Binance's candle carries the taker buys: its Q grows by exactly the quote of its trades with m false", () => {
  const msgs = sample("binance_trades").msgs.map((m) => JSON.parse(m.data));
  const trades = msgs.filter((m) => m.stream.endsWith("@trade")).map((m) => m.data);
  const klines = msgs.filter((m) => m.stream.includes("@kline_")).map((m) => m.data.k);
  assert.ok(klines.length >= 3);
  let checked = 0;
  for (let i = 1; i < klines.length; i++) {
    const a = klines[i - 1], b = klines[i];
    if (a.t !== b.t) continue;
    const inRange = trades.filter((x) => x.t > a.L && x.t <= b.L);
    assert.equal(inRange.length, b.L - a.L, "every trade of the interval is in the sample");
    const takerBuys = inRange.filter((x) => !x.m).reduce((s, x) => s + +x.p * +x.q, 0);
    assert.ok(Math.abs(takerBuys - (+b.Q - +a.Q)) < 0.01, `${takerBuys} vs ${+b.Q - +a.Q}`);
    checked++;
  }
  assert.ok(checked >= 2);
  // and m false (the buyer took) agrees with the tick rule
  const r = tickRule(inTime(trades.map((x) => ({ ts: x.T, px: +x.p, side: x.m ? "sell" : "buy" }))));
  assert.ok(r.rate >= 0.8 && r.n > 500, `${r.agree} of ${r.n}`);
  // the adapter reads Q as the candle's taker buys
  const k = msgs.find((m) => m.stream.includes("@kline_"));
  const u = ADAPTERS.binance.parse(JSON.stringify(k), "BTCUSDT")[0];
  assert.equal(u.bq, +k.data.k.Q);
  assert.equal(ADAPTERS.binance.sides, "candle");
});

test("MEXC's aggregated deals do not agree with the tick rule: MEXC reports no sides and does not subscribe to them", () => {
  const trades = [];
  for (const m of sample("mexc_trades").msgs) {
    if (typeof m.data === "string") continue;
    const w = fields(m.data);
    if (!w[314]) continue;
    for (const it of fields(w[314][0])[1] || []) { const d = fields(it); trades.push({ ts: num(d, 4), px: +str(d, 1), side: num(d, 3) === 1 ? "buy" : "sell" }); }
  }
  const r = tickRule(inTime(trades));
  assert.ok(r.n > 300 && r.rate < 0.65, `${r.agree} of ${r.n}`);
  assert.equal(ADAPTERS.mexc.sides, undefined);
  assert.ok(!JSON.stringify(ADAPTERS.mexc.legs("BTCUSDT")).includes("deals"));
});

test("a minute's buys and sells: summed over venues in USD, KRW at the venue's own rate, each trade once", () => {
  const mk = new Market();
  mk.add("bybit", "bybit", "VARUSDT", "USDT", { sides: true, now: 0 });
  mk.add("upbit", "upbit", "KRW-VAR", "KRW", { sides: true, now: 0 });
  mk.add("mexc", "mexc", "VARUSDT", "USDT", { sides: false, now: 0 });
  const M = 1796374200000;
  mk.apply("upbit", { k: "fx", price: 1400, ts: M - 59e3 }, M - 59e3);
  // both streaming through the minute before (the minute a venue joins in is a gap: its earlier trades are unknown)
  mk.apply("bybit", { k: "kline", start: M - 60e3, o: 1, h: 1, l: 1, c: 1, vq: 1, closed: false, ts: M - 58e3 }, M - 58e3);
  mk.apply("upbit", { k: "kline", start: M - 60e3, o: 1400, h: 1400, l: 1400, c: 1400, vq: 1400, closed: false, ts: M - 58e3 }, M - 58e3);
  mk.close(M + 1);
  // candles build the bar; trades add to the sides only
  mk.apply("bybit", { k: "kline", start: M, o: 1, h: 1.1, l: 0.9, c: 1.05, vq: 300, closed: false, ts: M + 2e3 }, M + 2e3);
  mk.apply("bybit", { k: "trade", id: "1", ts: M + 3e3, px: 1.05, sz: 100, side: "buy", bar: false }, M + 3e3);
  mk.apply("bybit", { k: "trade", id: "1", ts: M + 3e3, px: 1.05, sz: 100, side: "buy", bar: false }, M + 3e3);   // the same trade again
  mk.apply("bybit", { k: "trade", id: "2", ts: M + 4e3, px: 1.0, sz: 50, side: "sell", bar: false }, M + 4e3);
  mk.apply("upbit", { k: "kline", start: M, o: 1400, h: 1400, l: 1400, c: 1400, vq: 140000, closed: false, ts: M + 5e3 }, M + 5e3);
  mk.apply("upbit", { k: "trade", id: "9", ts: M + 6e3, px: 1400, sz: 100, side: "buy", bar: false }, M + 6e3);
  mk.apply("mexc", { k: "kline", start: M, o: 1, h: 1, l: 1, c: 1, vq: 10, closed: false, ts: M + 7e3 }, M + 7e3);
  const f = mk.forming(M + 8e3);
  assert.deepEqual({ buy: f.buy, sell: f.sell, net: f.net, sides: f.sides, gaps: f.gaps }, { buy: 205, sell: 50, net: 155, sides: 2, gaps: 0 });
  const closed = mk.close(M + 66e3).find((b) => b.start === M);
  assert.equal(closed.closed, true);
  assert.deepEqual({ buy: closed.buy, sell: closed.sell, net: closed.net, sides: closed.sides }, { buy: 205, sell: 50, net: 155, sides: 2 });
  assert.equal(mk.summary(M + 8e3).venues.mexc.sides, false);
  assert.equal(mk.summary(M + 8e3).venues.bybit.sides, true);
});

test("Binance's candle gives the minute's buys and sells as they stand, replaced on each update", () => {
  const v = new VenueState("binance", "VARUSDT", "USDT", { sides: true });
  const M = 1796374200000;
  v.apply({ k: "kline", start: M, o: 1, h: 1, l: 1, c: 1, vq: 100, bq: 70, closed: false, ts: M + 1e3 }, M + 1e3);
  v.apply({ k: "kline", start: M, o: 1, h: 1, l: 1, c: 1, vq: 160, bq: 90, closed: false, ts: M + 2e3 }, M + 2e3);
  assert.deepEqual(v.sidesUsd(M), { b: 90, s: 70 });
});

test("a reconnect leaves a gap: the minutes a venue was down in are counted as gaps, never filled in", () => {
  const mk = new Market();
  const M = 1796374200000;
  mk.add("bybit", "bybit", "VARUSDT", "USDT", { sides: true, now: M - 120e3 });
  mk.add("okx", "okx", "VAR-USDT", "USDT", { sides: true, now: M - 120e3 });
  const tick = (key, t) => mk.apply(key, { k: "kline", start: Math.floor(t / 60e3) * 60e3, o: 1, h: 1, l: 1, c: 1, vq: 10, closed: false, ts: t }, t);
  tick("bybit", M - 100e3); tick("okx", M - 100e3);                   // both streaming from before M
  mk.close(M);
  mk.apply("bybit", { k: "trade", id: "a", ts: M + 1e3, px: 1, sz: 10, side: "buy", bar: false }, M + 1e3);
  mk.setUp("okx", false, M + 20e3);                                   // OKX drops for 70 s
  tick("bybit", M + 30e3);
  let f = mk.forming(M + 30e3);
  assert.deepEqual([f.sides, f.gaps], [1, 1], "OKX lost trades in this minute");
  mk.apply("okx", { k: "trade", id: "z", ts: M + 90e3, px: 1, sz: 5, side: "sell", bar: false }, M + 90e3);   // back, with a trade
  const closed = mk.close(M + 66e3)[0];
  assert.deepEqual([closed.buy, closed.sides, closed.gaps], [10, 1, 1]);
  tick("bybit", M + 95e3);
  f = mk.forming(M + 95e3);
  assert.deepEqual([f.sell, f.sides, f.gaps], [5, 1, 1], "the minute it came back in is a gap too");
  tick("bybit", M + 125e3); tick("okx", M + 125e3);
  mk.close(M + 126e3);
  f = mk.forming(M + 127e3);
  assert.deepEqual([f.sides, f.gaps], [2, 0], "a whole minute streaming: counted");
});

test("a venue that reports no sides adds no buys or sells and no coverage", () => {
  const mk = new Market();
  mk.add("mexc", "mexc", "VARUSDT", "USDT", { sides: false, now: 0 });
  mk.apply("mexc", { k: "kline", start: 0, o: 1, h: 1, l: 1, c: 1, vq: 10, closed: false, ts: 1e3 }, 1e3);
  const f = mk.forming(2e3);
  assert.equal(f.buy, undefined);
  assert.equal(f.sides, undefined);
});
