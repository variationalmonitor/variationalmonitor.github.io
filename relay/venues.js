// The venues: one adapter per exchange's public spot stream (no key), the state each venue's messages build, the sum
// over venues, and the connection that keeps a venue's stream open.
//
// An adapter says where to connect (one socket or two: OKX keeps candles on a second endpoint), what to send to subscribe
// to the ticker and the one-minute candle of one symbol, how to keep the socket alive, and how to read a message into
// updates:
//   {k: 'tick', price?, vq?, vb?, ts}     last trade price; the venue's own rolling 24-hour volume in the quote currency
//                                          (vq) or, where it gives none, in the base asset (vb)
//   {k: 'kline', start, o, h, l, c, vq, bq?, closed}   the one-minute candle, volume in the quote currency; `bq` the
//                                          taker buys' quote volume where the candle carries it (Binance)
//   {k: 'trade', id, ts, px, sz, side?, bar?}   a trade: the minute is built from a venue's trades where it has no
//                                          one-minute candle stream (Bithumb, Coinbase, Hyperliquid); `side` is the
//                                          taker's ('buy' or 'sell'); `bar: false` where the trade only adds to the
//                                          minute's buys and sells (the venue's candle builds the bar)
//   {k: 'fx', price, ts}                   the venue's own USDT market in the quote currency (KRW per USDT): what a KRW
//                                          volume and price are converted with, never an outside rate
//   {k: 'alive'}                           a pong, an acknowledgement or a heartbeat
// Every adapter is tested against a recorded sample of the venue's real messages (relay/fixtures/venues/).
//
// Buys and sells: `sides` names how an adapter knows the taker's side ('trade': its public trades; 'candle': the
// candle's taker-buy volume). Each was proven against a recorded sample of the venue's own trades (tests/relay-sides.
// test.mjs): the side assigned agrees with the tick rule (a trade above the last different price is a buy) on 77 to 98%
// of trades. Coinbase's `side` on a match is the maker's, so the taker's is the other. MEXC's aggregated deals agree on
// 44 to 58% (BTC, SOL, PEPE): not proven, so MEXC reports no sides and is not counted in the coverage.
//
// USD: USDT, USDC and the other dollar stablecoins listed in PAR count one for one; KRW is converted with the venue's
// own KRW-USDT market. Coinbase's ticker gives its 24-hour volume in the base asset only, so its USD figure is that
// volume times its own last price (`basis: 'base'` in the venue's entry); every other venue gives its quote volume.

import { fields, str, num } from "./pb.js";

export const PAR = ["USDT", "USDC", "USD", "USDH", "USDT0", "USDE", "FDUSD"];
const MIN = 60e3;
// Use the same outer clock-skew limit as the chain reader. A published quote also stops at its receipt time.
const plausibleStamp = (stamp, now) => Number.isFinite(stamp) && stamp >= 0 && stamp <= now + 5 * MIN;
export function plausibleMarketTime(u, now) {
  if (u.ts != null && (!(u.ts > 0) || !plausibleStamp(u.ts, now))) return false;
  const minute = Math.floor(now / MIN) * MIN;
  if (u.k === 'trade') return Number.isFinite(u.ts) && u.ts < minute + MIN;
  if (u.k !== 'kline') return true;
  // A venue near the boundary may certify its close a few seconds early. Publishing still waits for the minute's end.
  return Number.isFinite(u.start) && u.start >= 0 && u.start <= minute && (!u.closed || u.start + MIN <= now + 5000);
}
// These native minute feeds omit a final flag. A contiguous successor on the same successful socket is the closing
// observation; a gap, reconnect or another venue's clock is not. Keep this provenance distinct from an explicit flag.
const ROLLOVER_CANDLES = new Set(['upbit', 'kucoin', 'bitget', 'mexc']);
const dec = new TextDecoder();
const text = (data) => (typeof data === "string" ? data : dec.decode(data instanceof ArrayBuffer ? new Uint8Array(data) : data));
const json = (s) => { try { return JSON.parse(s); } catch { return null; } };
const fin = (v) => (Number.isFinite(v) ? v : undefined);
const n = (v) => fin(v === null || v === undefined || v === "" ? NaN : +v);
const suffixQuote = (sym) => PAR.concat(["KRW", "EUR", "BTC", "ETH"]).sort((a, b) => b.length - a.length).find((q) => sym.toUpperCase().endsWith(q));

/** A table's own entry for a name from outside (the launch facts, a path, a query, the docs), never one every object
 *  inherits (`constructor`, `toString`, `__proto__`: round 2, item 3). */
export const own = (table, name) => (table && typeof name === "string" && Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined);
/** What a venue's symbol may be (round 2, item 3; the page mirrors it): letters, digits and `-` `_` `/` `.` `:` `@`, 1 to
 *  40 of them with at least one letter or digit. Enough for the eleven adapters (Bybit, Binance, Bitget, MEXC
 *  `HYPEUSDT`; OKX, KuCoin `HYPE-USDT`; Gate `HYPE_USDT`; Upbit, Bithumb `KRW-HYPE`; Coinbase `HYPE-USD`; Hyperliquid
 *  `@107` or `HYPE/USDC`), never free text. */
export const SYMBOL = /^(?=[^]*[A-Za-z0-9])[A-Za-z0-9@._:\/-]{1,40}$/;

// sockets opening at once across every venue link (round 4): the tick no longer waits for each to open
export const OPENING = 2;
let opening = 0;

export const ADAPTERS = {
  // Bybit v5 public spot: tickers.<SYMBOL> pushed as it trades, kline.1.<SYMBOL> with `confirm` once the minute closed
  bybit: {
    legs: (s) => [{ url: "wss://stream.bybit.com/v5/public/spot", subscribe: [{ op: "subscribe", args: [`tickers.${s}`, `kline.1.${s}`, `publicTrade.${s}`] }],
      ping: { every: 20e3, msg: { op: "ping" } } }],
    quote: (s) => suffixQuote(s),
    sides: "trade",      // publicTrade `S`: the taker's side, Buy or Sell
    parse(raw) {
      const m = json(text(raw));
      if (!m) return [];
      if (m.op === "pong" || m.op === "ping" || m.op === "subscribe" || m.ret_msg === "pong") return [{ k: "alive", error: m.success === false ? m.ret_msg : undefined }];
      if (typeof m.topic !== "string" || !m.data) return [];
      if (m.topic.startsWith("tickers.")) return [{ k: "tick", price: n(m.data.lastPrice), vq: n(m.data.turnover24h), ts: +m.ts }];
      if (m.topic.startsWith("publicTrade.") && Array.isArray(m.data)) {
        return m.data.map((d) => ({ k: "trade", id: String(d.i), ts: +d.T, px: +d.p, sz: +d.v, side: d.S === "Buy" ? "buy" : d.S === "Sell" ? "sell" : undefined, bar: false }));
      }
      if (m.topic.startsWith("kline.") && Array.isArray(m.data)) {
        return m.data.map((d) => ({ k: "kline", start: +d.start, o: +d.open, h: +d.high, l: +d.low, c: +d.close, vq: n(d.turnover), closed: !!d.confirm, ts: +d.timestamp || +m.ts }));
      }
      return [];
    },
  },
  // Binance spot combined streams: <symbol>@ticker (24-hour rolling window, every second) and <symbol>@kline_1m. Binance
  // pings every 20 s at the protocol level; the runtime answers.
  binance: {
    legs: (s) => [{ url: `wss://stream.binance.com:443/stream?streams=${s.toLowerCase()}@ticker/${s.toLowerCase()}@kline_1m`, subscribe: [], ping: null }],
    quote: (s) => suffixQuote(s),
    sides: "candle",     // kline `Q`: the taker buys' quote volume of the minute so far (equal to its trades with m false)
    parse(raw) {
      const m = json(text(raw));
      if (!m || !m.data || typeof m.stream !== "string") return m && "result" in m ? [{ k: "alive" }] : [];
      const d = m.data;
      if (m.stream.endsWith("@ticker")) return [{ k: "tick", price: n(d.c), vq: n(d.q), ts: +d.E }];
      if (m.stream.includes("@kline_")) { const k = d.k; return [{ k: "kline", start: +k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, vq: n(k.q), bq: n(k.Q), closed: !!k.x, ts: +d.E }]; }
      return [];
    },
  },
  // OKX v5: tickers on the public endpoint, candle1m on the business endpoint (OKX moved candles there); text "ping"
  // every 25 s, answered "pong"
  okx: {
    legs: (s) => [
      { url: "wss://ws.okx.com/ws/v5/public", subscribe: [{ op: "subscribe", args: [{ channel: "tickers", instId: s }, { channel: "trades", instId: s }] }], ping: { every: 25e3, msg: "ping" }, sides: true },
      { url: "wss://ws.okx.com/ws/v5/business", subscribe: [{ op: "subscribe", args: [{ channel: "candle1m", instId: s }] }], ping: { every: 25e3, msg: "ping" } },
    ],
    quote: (s) => s.split("-")[1],
    sides: "trade",      // trades `side`: the taker's
    parse(raw) {
      const t = text(raw);
      if (t === "pong") return [{ k: "alive" }];
      const m = json(t);
      if (!m) return [];
      if (m.event) return [{ k: "alive", error: m.event === "error" ? m.msg : undefined }];
      const ch = m.arg && m.arg.channel;
      if (ch === "tickers" && Array.isArray(m.data)) return m.data.map((d) => ({ k: "tick", price: n(d.last), vq: n(d.volCcy24h), ts: +d.ts }));
      if (ch === "trades" && Array.isArray(m.data)) return m.data.map((d) => ({ k: "trade", id: String(d.tradeId), ts: +d.ts, px: +d.px, sz: +d.sz, side: side(d.side), bar: false }));
      if (ch === "candle1m" && Array.isArray(m.data)) {
        return m.data.map((a) => ({ k: "kline", start: +a[0], o: +a[1], h: +a[2], l: +a[3], c: +a[4], vq: n(a[7]), closed: a[8] === "1", ts: +a[0] }));
      }
      return [];
    },
  },
  // Upbit: one socket, binary JSON frames; ticker of the symbol and of KRW-USDT (the conversion), candle.1m of the
  // symbol; text "PING" answered {"status":"UP"}
  upbit: {
    legs: (s) => [{ url: "wss://api.upbit.com/websocket/v1", subscribe: () => [[{ ticket: rid() }, { type: "ticker", codes: krwCodes(s) }, { type: "candle.1m", codes: [s] }, { type: "trade", codes: [s] }, { format: "DEFAULT" }]],
      ping: { every: 60e3, msg: "PING" } }],
    quote: (s) => s.split("-")[0],
    fx: (s) => (s.startsWith("KRW-") && s !== "KRW-USDT" ? "KRW-USDT" : null),
    sides: "trade",      // trade `ask_bid`: BID a taker buy, ASK a taker sell
    parse(raw, s) {
      const t = text(raw), m = json(t);
      if (!m) return [];
      if (m.status === "UP" || m.error) return [{ k: "alive", error: m.error && m.error.message }];
      if (m.type === "ticker") {
        if (m.code === s) return [{ k: "tick", price: n(m.trade_price), vq: n(m.acc_trade_price_24h), ts: +m.trade_timestamp || +m.timestamp }];
        if (m.code === "KRW-USDT") return [{ k: "fx", price: n(m.trade_price), ts: +m.timestamp }];
        return [];
      }
      if (m.type === "candle.1m" && m.code === s) {
        return [{ k: "kline", start: Date.parse(m.candle_date_time_utc + "Z"), o: +m.opening_price, h: +m.high_price, l: +m.low_price, c: +m.trade_price,
          vq: n(m.candle_acc_trade_price), closed: false, ts: +m.timestamp }];
      }
      if (m.type === "trade" && m.code === s) return [{ ...upbitTrade(t, m), bar: false }];
      return [];
    },
  },
  // Bithumb (API v2, Upbit's message shapes): ticker of the symbol and of KRW-USDT, and its trades (Bithumb's stream has
  // no candle type: "candle.1m 은 지원하지 않는 타입입니다"), from which the minute is built
  bithumb: {
    legs: (s) => [{ url: "wss://ws-api.bithumb.com/websocket/v1", subscribe: () => [[{ ticket: rid() }, { type: "ticker", codes: krwCodes(s) }, { type: "trade", codes: [s] }, { format: "DEFAULT" }]],
      ping: { every: 60e3, msg: "PING" } }],
    quote: (s) => s.split("-")[0],
    fx: (s) => (s.startsWith("KRW-") && s !== "KRW-USDT" ? "KRW-USDT" : null),
    sides: "trade",      // trade `ask_bid`, as Upbit's
    parse(raw, s) {
      const t = text(raw), m = json(t);
      if (!m) return [];
      if (m.status === "UP" || m.error) return [{ k: "alive", error: m.error && m.error.message }];
      if (m.type === "ticker") {
        if (m.code === s) return [{ k: "tick", price: n(m.trade_price), vq: n(m.acc_trade_price_24h), ts: +m.trade_timestamp || +m.timestamp }];
        if (m.code === "KRW-USDT") return [{ k: "fx", price: n(m.trade_price), ts: +m.timestamp }];
        return [];
      }
      if (m.type === "trade" && m.code === s) return [upbitTrade(t, m)];
      return [];
    },
  },
  // Coinbase Exchange feed: matches (every trade, from which the minute is built), heartbeat (one a second, the
  // liveness) and ticker (24-hour volume in the base asset only), each channel its own subscription so a refused one names
  // itself (Coinbase answers {"type":"error","message":"Failed to subscribe","reason":...} per channel). From Cloudflare
  // (4 Dec 2026) the ticker was refused while matches flowed: Coinbase rejects a subscription past ten per product per
  // channel per account, and an unauthenticated connection from a Worker leaves from addresses Cloudflare shares (our
  // inference; the reason was not kept then). So the 24-hour volume also comes from the public REST stats (`rest`, every
  // 10 s: a launch's first hour moves fast, and the dress rehearsal of 4 Dec 2026 read Coinbase 0.76% behind its own
  // ticker at once a minute) whenever the socket has given none for 30 s.
  coinbase: {
    legs: (s) => [{ url: "wss://ws-feed.exchange.coinbase.com", subscribe: ["matches", "heartbeat", "ticker"].map((c) => ({ type: "subscribe", product_ids: [s], channels: [c] })), ping: null }],
    quote: (s) => s.split("-")[1],
    sides: "trade",      // a match's `side` is the maker's order: the taker's is the other
    rest: { every: 10e3, after: 30e3, url: (s, base) => `${base || "https://api.exchange.coinbase.com"}/products/${encodeURIComponent(s)}/stats`,
      parse: (d) => (d && Number.isFinite(n(d.volume)) ? [{ k: "tick", vb: n(d.volume), price: n(d.last), ts: undefined }] : []) },
    parse(raw, s) {
      const m = json(text(raw));
      if (!m || (m.product_id && m.product_id !== s)) return [];
      if (m.type === "ticker") return [{ k: "tick", price: n(m.price), vb: n(m.volume_24h), ts: Date.parse(m.time) }];
      if (m.type === "match" || m.type === "last_match") {
        return [{ k: "trade", id: String(m.trade_id), ts: Date.parse(m.time), px: +m.price, sz: +m.size, side: m.side === "buy" ? "sell" : m.side === "sell" ? "buy" : undefined }];
      }
      if (m.type === "heartbeat" || m.type === "subscriptions") return [{ k: "alive" }];
      if (m.type === "error") return [{ k: "alive", error: m.reason ? `${m.message}: ${m.reason}` : m.message }];
      return [];
    },
  },
  // KuCoin: a public connect token first (POST bullet-public, no key), then /market/snapshot (every 2 s: last price and
  // 24-hour quote volume) and /market/candles <symbol>_1min; {"type":"ping"} at the interval the token names
  kucoin: {
    // `rest`: a local run's stand-in for the bullet-public address (VENUE_REST in relay/worker.js)
    async prepare(s, fetchImpl, rest) {
      // (its own timeout: a request never left pending, round 2 item 4)
      const r = await fetchImpl(rest || "https://api.kucoin.com/api/v1/bullet-public", { method: "POST", signal: AbortSignal.timeout(8000) });
      const d = await r.json();
      const srv = d && d.data && d.data.instanceServers && d.data.instanceServers[0];
      if (!srv || !d.data.token) throw new Error("kucoin: no connect token");
      return [{ url: `${srv.endpoint}?token=${d.data.token}&connectId=${rid()}`, shown: srv.endpoint,
        subscribe: () => [{ id: rid(), type: "subscribe", topic: `/market/snapshot:${s}`, response: true }, { id: rid(), type: "subscribe", topic: `/market/candles:${s}_1min`, response: true },
          { id: rid(), type: "subscribe", topic: `/market/match:${s}`, response: true }],
        ping: { every: Math.min(+srv.pingInterval || 18e3, 30e3), msg: () => ({ id: rid(), type: "ping" }) } }];
    },
    quote: (s) => s.split("-")[1],
    sides: "trade",      // /market/match `side`: the taker's
    parse(raw, s) {
      const m = json(text(raw));
      if (!m) return [];
      if (m.type === "pong" || m.type === "welcome" || m.type === "ack") return [{ k: "alive" }];
      if (m.type === "error") return [{ k: "alive", error: m.data }];
      if (m.subject === "trade.snapshot" && m.data && m.data.data) {
        const d = m.data.data;
        return d.symbol === s ? [{ k: "tick", price: n(d.lastTradedPrice), vq: n(d.volValue), ts: +d.datetime }] : [];
      }
      if (m.subject === "trade.l3match" && m.data && m.data.symbol === s) {
        const d = m.data;
        return [{ k: "trade", id: String(d.tradeId), ts: Math.floor(+d.time / 1e6), px: +d.price, sz: +d.size, side: side(d.side), bar: false }];
      }
      if ((m.subject === "trade.candles.update" || m.subject === "trade.candles.add") && m.data && Array.isArray(m.data.candles)) {
        const c = m.data.candles;
        return [{ k: "kline", start: +c[0] * 1000, o: +c[1], c: +c[2], h: +c[3], l: +c[4], vq: n(c[6]), closed: false, ts: Math.floor(+m.data.time / 1e6) }];
      }
      return [];
    },
  },
  // Gate v4: spot.tickers and spot.candlesticks (1m; `v` is the quote volume, `w` true once the window closed)
  gate: {
    legs: (s) => [{ url: "wss://api.gateio.ws/ws/v4/", subscribe: () => {
      const time = Math.floor(Date.now() / 1000);
      return [{ time, channel: "spot.tickers", event: "subscribe", payload: [s] }, { time, channel: "spot.candlesticks", event: "subscribe", payload: ["1m", s] },
        { time, channel: "spot.trades", event: "subscribe", payload: [s] }];
    }, ping: { every: 20e3, msg: () => ({ time: Math.floor(Date.now() / 1000), channel: "spot.ping" }) } }],
    quote: (s) => s.split("_")[1],
    sides: "trade",      // spot.trades `side`: the taker's
    parse(raw, s) {
      const m = json(text(raw));
      if (!m) return [];
      if (m.channel === "spot.pong" || m.event === "subscribe") return [{ k: "alive", error: m.error ? m.error.message : undefined }];
      if (m.event !== "update" || !m.result) return [];
      const r = m.result;
      if (m.channel === "spot.tickers" && r.currency_pair === s) return [{ k: "tick", price: n(r.last), vq: n(r.quote_volume), ts: +m.time_ms }];
      if (m.channel === "spot.trades" && r.currency_pair === s) return [{ k: "trade", id: String(r.id), ts: Math.floor(+r.create_time_ms), px: +r.price, sz: +r.amount, side: side(r.side), bar: false }];
      if (m.channel === "spot.candlesticks" && r.n === `1m_${s}`) return [{ k: "kline", start: +r.t * 1000, o: +r.o, h: +r.h, l: +r.l, c: +r.c, vq: n(r.v), closed: !!r.w, ts: +m.time_ms }];
      return [];
    },
  },
  // Bitget v2: SPOT ticker and candle1m; text "ping" every 25 s, answered "pong". The candle snapshot carries recent
  // history; only its latest minute is taken.
  bitget: {
    legs: (s) => [{ url: "wss://ws.bitget.com/v2/ws/public", subscribe: [{ op: "subscribe", args: [{ instType: "SPOT", channel: "ticker", instId: s }, { instType: "SPOT", channel: "candle1m", instId: s },
      { instType: "SPOT", channel: "trade", instId: s }] }], ping: { every: 25e3, msg: "ping" } }],
    quote: (s) => suffixQuote(s),
    sides: "trade",      // trade `side`: the taker's (a push lists its trades newest first; the subscription's snapshot repeats recent ones, kept once by id)
    parse(raw) {
      const t = text(raw);
      if (t === "pong") return [{ k: "alive" }];
      const m = json(t);
      if (!m) return [];
      if (m.event) return [{ k: "alive", error: m.event === "error" ? m.msg : undefined }];
      const ch = m.arg && m.arg.channel;
      if (!Array.isArray(m.data)) return [];
      if (ch === "ticker") return m.data.map((d) => ({ k: "tick", price: n(d.lastPr), vq: n(d.quoteVolume), ts: +d.ts }));
      if (ch === "trade") return m.data.map((d) => ({ k: "trade", id: String(d.tradeId), ts: +d.ts, px: +d.price, sz: +d.size, side: side(d.side), bar: false })).reverse();
      if (ch === "candle1m" && m.data.length) {
        const a = m.data.reduce((x, y) => (+y[0] > +x[0] ? y : x));
        return [{ k: "kline", start: +a[0], o: +a[1], h: +a[2], l: +a[3], c: +a[4], vq: n(a[6]), closed: false, ts: +m.ts || +a[0] }];
      }
      return [];
    },
  },
  // MEXC spot v3 (protocol buffers since 2025): miniTicker over the rolling 24 hours (@24H: its `volume` is the quote
  // volume, equal to the REST 24hr quoteVolume) and kline Min1; {"method":"PING"} every 20 s. No sides: its aggregated
  // deals' tradeType agreed with the tick rule on 44 to 58% of trades (BTC, SOL, PEPE, 4 Dec 2026), and the plain deals
  // stream answers "Blocked", so it is not subscribed.
  mexc: {
    legs: (s) => [{ url: "wss://wbs-api.mexc.com/ws", subscribe: [{ method: "SUBSCRIPTION", params: [`spot@public.miniTicker.v3.api.pb@${s}@24H`, `spot@public.kline.v3.api.pb@${s}@Min1`] }],
      ping: { every: 20e3, msg: { method: "PING" } } }],
    quote: (s) => suffixQuote(s),
    parse(raw, s) {
      if (typeof raw === "string") return json(raw) ? [{ k: "alive" }] : [];
      let w;
      try { w = fields(raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw); } catch { return []; }
      if (str(w, 3) !== s) return [];
      const sent = num(w, 6) || num(w, 5);
      if (w[309]) {      // PublicMiniTickerV3Api: 1 symbol, 2 price, 7 volume (quote), 8 quantity (base)
        const t = fields(w[309][0]);
        return [{ k: "tick", price: num(t, 2), vq: num(t, 7), ts: sent }];
      }
      if (w[308]) {      // PublicSpotKlineV3Api: 1 interval, 2 window start (s), 3 open, 4 close, 5 high, 6 low, 7 volume, 8 amount
        const k = fields(w[308][0]);
        if (str(k, 1) !== "Min1") return [];
        return [{ k: "kline", start: num(k, 2) * 1000, o: num(k, 3), c: num(k, 4), h: num(k, 5), l: num(k, 6), vq: n(str(k, 8) ?? num(k, 8)), closed: false, ts: sent }];
      }
      return [];
    },
  },
  // Hyperliquid spot: activeAssetCtx (dayNtlVlm, the 24-hour notional in the quote) and trades (the price and the
  // minute; its candle carries only base volume). The coin is the spot pair's name as Hyperliquid's info API gives it
  // ("@142" for UBTC/USDC).
  hyperliquid: {
    legs: (s) => [{ url: "wss://api.hyperliquid.xyz/ws", subscribe: [{ method: "subscribe", subscription: { type: "activeAssetCtx", coin: s } }, { method: "subscribe", subscription: { type: "trades", coin: s } }],
      ping: { every: 30e3, msg: { method: "ping" } } }],
    quote: () => "USDC",
    sides: "trade",      // trades `side`: B a taker buy, A a taker sell (proven on HYPE/USDC, @107: UBTC trades too thinly)
    parse(raw, s) {
      const m = json(text(raw));
      if (!m) return [];
      if (m.channel === "pong" || m.channel === "subscriptionResponse") return [{ k: "alive" }];
      if (m.channel === "error") return [{ k: "alive", error: String(m.data) }];
      if ((m.channel === "activeSpotAssetCtx" || m.channel === "activeAssetCtx") && m.data && m.data.coin === s) return [{ k: "tick", vq: n(m.data.ctx.dayNtlVlm), ts: undefined }];
      if (m.channel === "trades" && Array.isArray(m.data)) return m.data.filter((t) => t.coin === s).map((t) => ({ k: "trade", id: String(t.tid), ts: +t.time, px: +t.px, sz: +t.sz, side: t.side === "B" ? "buy" : t.side === "A" ? "sell" : undefined }));
      return [];
    },
  },
};
export const VENUE_NAMES = Object.keys(ADAPTERS);

function krwCodes(s) { return s.startsWith("KRW-") && s !== "KRW-USDT" ? [s, "KRW-USDT"] : [s]; }
function side(x) { const v = String(x || "").toLowerCase(); return v === "buy" ? "buy" : v === "sell" ? "sell" : undefined; }
/** Upbit's and Bithumb's trade: `sequential_id` past 2^53 read as text; ask_bid BID a taker buy, ASK a taker sell. */
function upbitTrade(t, m) {
  const id = (t.match(/"sequential_id":\s*(\d+)/) || [])[1] || `${m.trade_timestamp}:${m.trade_price}:${m.trade_volume}`;
  return { k: "trade", id, ts: +m.trade_timestamp, px: +m.trade_price, sz: +m.trade_volume, side: m.ask_bid === "BID" ? "buy" : m.ask_bid === "ASK" ? "sell" : undefined };
}
function rid() { return (globalThis.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Math.random()).slice(2); }

/** What one venue's messages add up to: its last price, its own 24-hour volume, the conversion, the forming minute, and
 *  each recent minute's taker buys and sells in the quote currency (`sides`: minute start -> {b, s}). */
export class VenueState {
  constructor(venue, symbol, quote, { sides = false } = {}) {
    this.venue = venue; this.symbol = symbol; this.quote = (quote || "").toUpperCase();
    this.price = undefined; this.vq = undefined; this.vb = undefined; this.fx = undefined;
    this.volumeAt = 0; this.fxAt = 0; this.marketAt = 0;
    this.bar = null; this.ts = 0; this.seen = 0; this.ids = new Set(); this.prevIds = new Set();
    this.reportsSides = !!sides; this.sides = new Map(); this.sideIds = new Set(); this.sidePrevIds = new Set(); this.sideMinute = -Infinity;
    this.touched = null;       // the minute whose sides the last update changed
    this.msgs = 0; this.updates = 0;
  }

  /** A trade's quote volume into its minute's buys or sells, once per trade id. */
  addSide(u) {
    if (!this.reportsSides || (u.side !== "buy" && u.side !== "sell")) return false;
    const m = Math.floor(u.ts / MIN) * MIN;
    if (m < this.sideMinute - MIN) return false;                       // two minutes behind: long since closed
    if (u.id !== undefined) {
      if (this.sideIds.has(u.id) || this.sidePrevIds.has(u.id)) return false;
      if (m > this.sideMinute) { this.sidePrevIds = this.sideIds; this.sideIds = new Set(); }
      this.sideIds.add(u.id);
    }
    this.sideMinute = Math.max(this.sideMinute, m);
    const x = this.sides.get(m) || { b: 0, s: 0 };
    if (u.side === "buy") x.b += u.px * u.sz; else x.s += u.px * u.sz;
    this.sides.set(m, x);
    this.touched = m;
    for (const k of this.sides.keys()) if (k < this.sideMinute - 5 * MIN) this.sides.delete(k);
    return true;
  }

  // A price and the rolling volume often come on different streams. Only a dated price can refresh its own clock.
  recordPrice(price, stamp, now) {
    if (!Number.isFinite(price) || price <= 0) return false;
    if (stamp == null) {
      if (this.price !== undefined) return false;
    } else {
      const at = Math.min(stamp, now);
      if (at < this.ts) return false;
      this.ts = at;
    }
    this.price = price;
    return true;
  }

  /** One update received at `now` (the relay's clock); returns true when anything a reader sees changed. `ts` is the
   *  venue's own time of the update (the market's clock); `seen` when the relay last heard from the venue. */
  apply(u, now) {
    const has = Number.isFinite(u.ts) && u.ts > 0, ts = has ? Math.min(u.ts, now) : now;
    this.touched = null;
    this.rollover = null;
    if (!plausibleMarketTime(u, now)) return false;
    switch (u.k) {
      case "tick": {
        const priceChanged = this.recordPrice(u.price, has ? ts : null, now);
        const quoteVolume = Number.isFinite(u.vq) && u.vq >= 0, baseVolume = Number.isFinite(u.vb) && u.vb >= 0;
        if ((quoteVolume || baseVolume) && ts >= this.volumeAt) {
          if (quoteVolume) this.vq = u.vq;
          if (baseVolume) this.vb = u.vb;
          this.volumeAt = ts;
        } else if (!priceChanged) return false;
        break;
      }
      case "fx":
        if (Number.isFinite(u.price) && u.price > 0 && ts >= this.fxAt) { this.fx = u.price; this.fxAt = ts; }
        return false;
      case "kline": {
        if (![u.start, u.o, u.h, u.l, u.c].every(Number.isFinite)) return false;
        if (this.bar && u.start < this.bar.start) return false;            // a minute already behind us
        if (this.bar?.origin === 'kline' && u.start === this.bar.start &&
            (ts < this.bar.source_ts || (this.bar.closed && !u.closed) ||
             (ts === this.bar.source_ts && !u.closed && Number.isFinite(u.vq) && u.vq < this.bar.vq))) return false;
        if (ROLLOVER_CANDLES.has(this.venue) && this.bar && this.bar.origin === 'kline' && !this.bar.closed &&
            u.start === this.bar.start + MIN && Number.isFinite(u.session_at) && u.session_at === this.bar.session_at) {
          this.rollover = { ...this.bar, closed: true, rollover: true, source_ts: ts };
        }
        this.bar = { start: u.start, o: u.o, h: u.h, l: u.l, c: u.c, vq: Number.isFinite(u.vq) ? u.vq : 0, closed: !!u.closed,
          origin: 'kline', source_ts: ts, activation_at: u.activation_at, session_at: u.session_at,
          volume_evidence: Number.isFinite(u.vq) && u.vq >= 0 ? u.vq > 0 ? 'positive' : 'zero' : 'unknown' };
        this.recordPrice(u.c, has ? ts : null, now);
        // the candle's own taker buys (Binance): the minute's buys and sells so far, replaced on each update
        if (this.reportsSides && Number.isFinite(u.bq) && u.bq >= 0 && Number.isFinite(u.vq)) {
          this.sides.set(u.start, { b: u.bq, s: Math.max(0, u.vq - u.bq) });
          this.sideMinute = Math.max(this.sideMinute, u.start);
          this.touched = u.start;
          for (const k of this.sides.keys()) if (k < this.sideMinute - 5 * MIN) this.sides.delete(k);
        }
        break;
      }
      case "trade": {
        if (!Number.isFinite(u.px) || u.px <= 0 || !Number.isFinite(u.sz) || u.sz < 0 || !Number.isFinite(u.ts)) return false;
        if (u.bar === false) {
          // a venue whose candle builds the bar: the trade adds to the minute's buys and sells, and is the latest price
          if (!this.addSide(u)) return false;
          this.recordPrice(u.px, u.ts, now);
          break;
        }
        if (u.id !== undefined && (this.ids.has(u.id) || this.prevIds.has(u.id))) return false;   // a replayed trade
        const m = Math.floor(u.ts / MIN) * MIN;
        if (this.bar && m < this.bar.start) return false;
        if (!this.bar || m > this.bar.start) {
          this.prevIds = this.ids; this.ids = new Set();
          this.bar = { start: m, o: u.px, h: u.px, l: u.px, c: u.px, vq: 0, closed: false,
            origin: 'trades', source_ts: ts, open_ts: ts, activation_at: u.activation_at, volume_evidence: 'unknown' };
        }
        const b = this.bar;
        b.h = Math.max(b.h, u.px); b.l = Math.min(b.l, u.px); b.vq += u.px * u.sz;
        if (u.sz > 0) b.volume_evidence = 'positive';
        if (ts >= b.source_ts) { b.c = u.px; b.source_ts = ts; }
        if (ts < b.open_ts) { b.o = u.px; b.open_ts = ts; }
        if (u.id !== undefined) this.ids.add(u.id);
        this.addSide(u);
        this.recordPrice(u.px, u.ts, now);
        break;
      }
      default:
        return false;
    }
    this.seen = Math.max(this.seen, now);
    if (has) this.marketAt = Math.max(this.marketAt, ts);
    this.updates++;
    return true;
  }

  /** The factor from the quote currency to USD, or undefined while a KRW venue has no USDT price yet. */
  usd() {
    if (PAR.includes(this.quote)) return 1;
    if (this.quote === "KRW") return this.fx > 0 ? 1 / this.fx : undefined;
    return undefined;
  }
  priceUsd() { const f = this.usd(); return f && this.price > 0 ? this.price * f : undefined; }
  volUsd() {
    const f = this.usd();
    if (!f) return undefined;
    if (Number.isFinite(this.vq)) return this.vq * f;
    if (Number.isFinite(this.vb) && this.price > 0) return this.vb * this.price * f;
    return undefined;
  }
  basis() { return Number.isFinite(this.vq) ? "quote" : Number.isFinite(this.vb) ? "base" : null; }
  barUsd(b = this.bar) {
    const f = this.usd();
    if (!f || !b) return null;
    return { start: b.start, o: b.o * f, h: b.h * f, l: b.l * f, c: b.c * f, v: b.vq * f, closed: b.closed,
      close_kind: b.origin === 'trades' ? 'trades' : b.rollover ? 'rollover' : b.closed ? 'exchange' : 'clock', source_ts: b.source_ts, activation_at: b.activation_at ?? null,
      volume_evidence: b.volume_evidence };
  }
  /** A minute's buys and sells in USD, or null (no sides, or a KRW venue without its USDT price yet). */
  sidesUsd(m) {
    const f = this.usd(), x = this.sides.get(m);
    return f && x ? { b: x.b * f, s: x.s * f } : null;
  }
}

const r2 = (v) => Math.round(v * 100) / 100;
const sig = (v) => (Number.isFinite(v) ? +v.toPrecision(10) : null);

/** Every venue together: the sum of their spot volume, the reference venue (the most volume at the moment, whose last
 *  trade is the price) and the one-minute bar (the reference venue's prices, every venue's volume in the minute). */
export class Market {
  constructor({ freshMs = 10 * MIN, graceMs = 5e3 } = {}) {
    this.venues = new Map();
    this.minutes = new Map();      // minute start -> Map(venue key -> bar in USD)
    this.sideMin = new Map();      // minute start -> Map(venue key -> {b, s} in USD): taker buys and sells
    this.down = new Map();         // venue key -> since when a venue that reports sides has not been streaming
    this.gapMin = new Map();       // minute start -> Set(venue key): venues that lost trades in the minute
    this.closedUpTo = -Infinity;   // the last minute emitted as closed
    this.freshMs = freshMs; this.graceMs = graceMs;
  }

  /** `sides`: the venue reports the taker's side (its adapter's `sides`, proven). Until its first message it counts as
   *  down, so the minute it joins in is not counted as whole. */
  add(key, venue, symbol, quote, { sides = false, now } = {}) {
    if (!this.venues.has(key)) {
      this.venues.set(key, new VenueState(venue, symbol, quote, { sides }));
      if (sides) this.down.set(key, Number.isFinite(now) ? now : -Infinity);
    }
    return this.venues.get(key);
  }

  remove(key) { this.venues.delete(key); this.down.delete(key); }

  /** A venue's stream stopped (`up` false: a dropped socket, a reconnect) or carries on: every minute it was down in is a
   *  gap for its buys and sells; trades in between are lost, not filled in. */
  setUp(key, up, now) {
    const v = this.venues.get(key);
    if (!v || !v.reportsSides) return;
    if (!up) { if (!this.down.has(key)) this.down.set(key, now); return; }
    if (!this.down.has(key)) return;
    const since = this.down.get(key);
    this.down.delete(key);
    const cur = Math.floor(now / MIN) * MIN;
    // from the minute it went down (no further back than the minutes still open, nor a day)
    const from = Math.max(Number.isFinite(since) ? Math.floor(since / MIN) * MIN : cur, Number.isFinite(this.closedUpTo) ? this.closedUpTo + MIN : -Infinity, cur - 1440 * MIN);
    for (let m = from; m <= now; m += MIN) {
      if (!this.gapMin.has(m)) this.gapMin.set(m, new Set());
      this.gapMin.get(m).add(key);
    }
  }

  gapIn(key, start) {
    return (this.gapMin.has(start) && this.gapMin.get(start).has(key)) || (this.down.has(key) && this.down.get(key) < start + MIN);
  }

  /** One venue update; true when what readers see may have changed. */
  apply(key, u, now) {
    const v = this.venues.get(key);
    if (!v || !v.apply(u, now)) return false;
    if (v.rollover && v.rollover.start > this.closedUpTo) {
      const closed = v.barUsd(v.rollover);
      // A native KRW candle may roll before its own KRW/USDT reference arrives. It is not a USD observation yet.
      if (closed) {
        if (!this.minutes.has(v.rollover.start)) this.minutes.set(v.rollover.start, new Map());
        this.minutes.get(v.rollover.start).set(key, closed);
      }
    }
    if (v.reportsSides && this.down.has(key)) this.setUp(key, true, now);
    const b = v.barUsd();
    if (b && b.start > this.closedUpTo) {
      if (!this.minutes.has(b.start)) this.minutes.set(b.start, new Map());
      this.minutes.get(b.start).set(key, b);
    }
    const m = v.touched;
    if (m !== null && m > this.closedUpTo) {
      const x = v.sidesUsd(m);
      if (x) {
        if (!this.sideMin.has(m)) this.sideMin.set(m, new Map());
        this.sideMin.get(m).set(key, x);
      }
    }
    return true;
  }

  /** The minute's taker buys and sells over the venues that report sides: {buy, sell, net, sides, gaps} (USD; `sides` the
   *  venues counted, streaming the whole minute; `gaps` those that lost trades in it, their trades kept but not counted
   *  as whole), or {} when no venue reports sides. */
  sidesOf(start) {
    const keys = [...this.venues.entries()].filter(([, v]) => v.reportsSides).map(([k]) => k);
    if (!keys.length) return {};
    const m = this.sideMin.get(start) || new Map();
    let buy = 0, sell = 0, counted = 0, gaps = 0;
    for (const k of keys) {
      const x = m.get(k);
      if (x) { buy += x.b; sell += x.s; }
      if (this.gapIn(k, start)) gaps++; else counted++;
    }
    return { buy: r2(buy), sell: r2(sell), net: r2(buy - sell), sides: counted, gaps };
  }

  /** The market's clock: the newest time any venue stamped a message with (a recording plays on its own clock). */
  clock(fallback) {
    let t = 0;
    for (const v of this.venues.values()) t = Math.max(t, v.marketAt);
    return t || fallback;
  }

  summary(now) {
    let total = 0, ref = null, best = -1, counted = 0;
    const venues = {};
    for (const [key, v] of this.venues) {
      const fresh = v.seen > 0 && now - v.seen <= this.freshMs, vol = v.volUsd(), px = v.priceUsd();
      venues[key] = { venue: v.venue, symbol: v.symbol, quote: v.quote, price: sig(v.price), price_usd: sig(px), volume_24h: sig(v.basis() === "base" ? v.vb : v.vq),
        volume_24h_usd: Number.isFinite(vol) ? r2(vol) : null, basis: v.basis(), fx: sig(v.fx), ts: v.ts || null, fresh, sides: v.reportsSides };
      if (!fresh || !Number.isFinite(vol)) continue;
      total += vol; counted++;
      if (px > 0 && vol > best) { best = vol; ref = key; }
    }
    const rv = ref && this.venues.get(ref);
    return { price: ref ? sig(rv.priceUsd()) : null, ref, ts: rv?.ts || null, volume_24h_usd: counted ? r2(total) : null, counted, venues };
  }

  /** The reader's ticker: {price, turnover, ts, ref, venues: {key: [price_usd, volume_24h_usd]}} */
  ticker(now) {
    const s = this.summary(now);
    if (s.price === null) return null;
    const venues = {};
    for (const [k, v] of Object.entries(s.venues)) if (v.fresh) venues[k] = [v.price_usd, v.volume_24h_usd];
    return { price: s.price, turnover: s.volume_24h_usd, ts: s.ts, ref: s.ref, venues };
  }

  barOf(start, ref) {
    const m = this.minutes.get(start);
    if (!m || !m.size) return null;
    let src = (ref && m.get(ref)) || null;
    if (!src) for (const b of m.values()) if (!src || b.v > src.v) src = b;
    let v = 0;
    for (const b of m.values()) v += b.v;
    // Execution and proved absence are decided before display rounding. Zero requires a confirmed zero from every
    // configured venue; a missing native volume, unconfirmed candle, or absent venue is not a zero-trade minute.
    const rows = [...m.values()];
    const volume_evidence = rows.some(b => b.volume_evidence === 'positive') ? 'positive' :
      rows.length === this.venues.size && rows.every(b => b.volume_evidence === 'zero' && ['exchange', 'rollover'].includes(b.close_kind)) ? 'zero' : 'unknown';
    return { start, o: sig(src.o), h: sig(src.h), l: sig(src.l), c: sig(src.c), v: r2(v), ref: ref && m.has(ref) ? ref : [...m.entries()].find(([, b]) => b === src)[0],
      close_kind: src.close_kind || 'unknown', source_ts: src.source_ts ?? null, activation_at: src.activation_at ?? null, volume_evidence, ...this.sidesOf(start) };
  }

  /** The minute still forming, as the reader's kline: {start, o, h, l, c, v, closed: false, ref} */
  forming(now) {
    const open = [...this.minutes.keys()].filter((s) => s > this.closedUpTo);
    if (!open.length) return null;
    const b = this.barOf(Math.max(...open), this.summary(now).ref);
    return b && { ...b, closed: false };
  }

  /** Minutes that have ended: the clock is past their end plus a grace, or the reference venue closed them. */
  close(now, received = now) {
    const ref = this.summary(now).ref, rv = ref && this.venues.get(ref);
    const refClosed = rv?.bar?.closed && rv.bar.start + MIN <= received ? rv.bar.start : -Infinity;
    const out = [];
    for (const start of [...this.minutes.keys()].sort((a, b) => a - b)) {
      if (start <= this.closedUpTo) { this.minutes.delete(start); this.sideMin.delete(start); this.gapMin.delete(start); continue; }
      if (start + MIN + this.graceMs <= now || start <= refClosed) {
        const b = this.barOf(start, ref);
        if (b) out.push({ ...b, closed: true });
        this.closedUpTo = start;
        this.minutes.delete(start); this.sideMin.delete(start); this.gapMin.delete(start);
      }
    }
    for (const m of [...this.sideMin.keys(), ...this.gapMin.keys()]) if (m <= this.closedUpTo) { this.sideMin.delete(m); this.gapMin.delete(m); }
    return out;
  }

  toJSON() {
    return [...this.venues.entries()].map(([k, v]) => ({ k, venue: v.venue, symbol: v.symbol, quote: v.quote, price: v.price, vq: v.vq, vb: v.vb, fx: v.fx,
      ts: v.ts, seen: v.seen, volumeAt: v.volumeAt, fxAt: v.fxAt, marketAt: v.marketAt, sides: v.reportsSides || undefined }));
  }

  restore(rows) {
    for (const r of rows || []) {
      const v = this.add(r.k, r.venue, r.symbol, r.quote, { sides: !!r.sides });
      // Older records have one source clock. Never promote a saved impossible future observation on upgrade.
      const seen = r.seen || 0, held = r.ts || 0, when = seen || Date.now();
      const volumeAt = r.volumeAt ?? (held || seen), fxAt = r.fxAt ?? (held || seen);
      if (Number.isFinite(r.price) && r.price > 0 && plausibleStamp(held, when)) {
        v.price = r.price; v.ts = Math.min(held, when);
      }
      if ((Number.isFinite(r.vq) || Number.isFinite(r.vb)) && plausibleStamp(volumeAt, when)) {
        v.vq = r.vq; v.vb = r.vb; v.volumeAt = Math.min(volumeAt, when);
      }
      if (r.fx > 0 && Number.isFinite(r.fx) && plausibleStamp(fxAt, when)) { v.fx = r.fx; v.fxAt = Math.min(fxAt, when); }
      v.marketAt = plausibleStamp(r.marketAt ?? held, when) ? Math.min(r.marketAt ?? held, when) : 0;
      v.seen = seen;
    }
  }
}

/** A venue's connection: open each socket (one at a time, so never more than one waits for its headers), subscribe,
 *  keep it alive, reconnect with a growing pause (2 s doubling to 60 s), and re-send the subscription while a symbol
 *  that does not trade yet sends nothing. `open(url)` returns a socket with send, close and addEventListener. */
export class VenueLink {
  /** `onState(key, up, now)`: the leg that carries the venue's trades stopped streaming (false) or streams again (true),
   *  for the gaps in buys and sells. `rest`: a local run's stand-in for the venue's REST address (VENUE_REST). */
  constructor({ key, venue, symbol, open, fetchImpl, onUpdates, onState = () => {}, rest = null, log = () => {}, staleMs = 90e3, resubMs = 60e3, clock = Date.now }) {
    this.key = key; this.venue = venue; this.symbol = symbol; this.adapter = own(ADAPTERS, venue);
    if (!this.adapter) throw new Error(`no adapter for venue ${venue}`);
    this.open = open; this.fetchImpl = fetchImpl; this.onUpdates = onUpdates; this.onState = onState; this.rest = rest; this.log = log; this.clock = clock;
    this.staleMs = staleMs; this.resubMs = resubMs;
    this.legs = null; this.stopped = false; this.planAttempts = 0; this.planRetryAt = 0;
    this.volAt = 0; this.startedAt = null; this.restNext = 0;
    // (round 13) `gaps`: sockets dropped after their trades had begun (one per socket replaced); `closes`: what closed
    // each socket (the venue's close, a socket error, or the relay's own drop of one quiet past staleMs); `last_close`
    this.stats = { connects: 0, messages: 0, updates: 0, errors: 0, last_error: null, gaps: 0, rest: null, closes: { venue: 0, error: 0, quiet: 0 }, last_close: null };
  }

  noteClose(leg, by, e, now) {
    this.stats.closes[by]++;
    this.stats.last_close = { at: new Date(now).toISOString().slice(0, 19) + "Z", by, code: e && Number.isFinite(e.code) ? e.code : null,
      reason: String((e && e.reason) || "").slice(0, 80), lived_s: Math.round((now - (leg.openedAt || now)) / 1e3) };
  }

  status(now) {
    const legs = this.legs || [];
    const up = legs.length > 0 && legs.every((l) => l.ws && l.state === "open" && now - l.lastMsg <= this.staleMs);
    return { up, legs: legs.map((l) => l.state), sides: this.adapter.sides || null, ...this.stats };
  }

  async plan() {
    const a = this.adapter, legs = a.prepare ? await a.prepare(this.symbol, this.fetchImpl, this.rest) : a.legs(this.symbol);
    // the leg whose trades give the sides: the one marked so, else the first
    const sidesLeg = Math.max(0, legs.findIndex((l) => l.sides));
    return legs.map((l, i) => ({ ...l, sides: i === sidesLeg, ws: null, state: "closed", attempts: 0, retryAt: 0, lastMsg: 0, lastPing: 0, lastSub: 0, gotData: false }));
  }

  /** Called on every tick: connects what is closed and due, pings what is due, drops what went quiet. */
  async ensure(now) {
    if (this.stopped) return;
    if (this.startedAt === null) this.startedAt = now;
    // what needs no request first: a quiet socket dropped, a ping, a subscription sent again (round 4: a venue's slow
    // request kept its own and the others' pings waiting)
    for (const leg of this.legs || []) {
      if (leg.state !== "open") continue;
      if (now - leg.lastMsg > this.staleMs) { this.log(`${this.key}: quiet for ${Math.round((now - leg.lastMsg) / 1e3)} s, reconnecting`); this.noteClose(leg, "quiet", null, now); this.drop(leg, now); continue; }
      if (leg.ping && now - leg.lastPing >= leg.ping.every) { this.send(leg, typeof leg.ping.msg === "function" ? leg.ping.msg() : leg.ping.msg); leg.lastPing = now; }
      if (!leg.gotData && now - leg.lastSub >= this.resubMs) { this.subscribe(leg, now); }
    }
    // then the requests, each one at a time: a REST read still in flight is not started again
    if (this.adapter.rest && !this.restBusy) {
      this.restBusy = this.restRead(now);
      try { await this.restBusy; } finally { this.restBusy = null; }
    }
    // a venue whose connect token comes from a request (KuCoin) asks again for each new connection: one plan at a time
    // (round 4: a token request slower than a tick started a second plan, and two sockets stayed open, one never pinged)
    const replan = this.adapter.prepare && this.legs && this.legs.every((l) => l.state === "closed");
    if (!this.legs || replan) {
      if (this.planning) return;
      const due = this.legs ? Math.max(...this.legs.map((l) => l.retryAt)) : this.planRetryAt;
      if (now < due) return;
      const attempts = this.legs ? this.legs[0].attempts : this.planAttempts;
      this.planning = true;
      try {
        const legs = await this.plan();
        if (this.stopped) return;
        this.legs = legs;
        this.legs.forEach((l) => { l.attempts = attempts; });
      } catch (e) {
        this.planAttempts = attempts + 1;
        this.planRetryAt = now + Math.min(60e3, 2e3 * 2 ** attempts);
        this.legs = null;
        this.fail(null, e, now);
        return;
      } finally {
        this.planning = false;
      }
    }
    // a socket to open: at most OPENING opening at once across the venues (Cloudflare counts six connections waiting
    // for headers, the chain's requests among them), the rest on a later upkeep
    for (const leg of this.legs) {
      if (leg.state !== "closed" || now < leg.retryAt) continue;
      if (opening >= OPENING) break;
      opening++;
      try { await this.connect(leg, now); } finally { opening--; }
    }
  }

  async connect(leg, now) {
    leg.state = "connecting";
    this.stats.connects++;
    try {
      const ws = await this.open(leg.url);
      if (this.stopped) { try { ws.close(1000, "stopped"); } catch { /* gone */ } return; }
      // (its life counted from its own opening, not from the tick that asked for it: round 15)
      leg.ws = ws; leg.state = "open"; leg.lastMsg = now; leg.lastPing = now; leg.gotData = false; leg.openedAt = this.clock();
      ws.addEventListener("message", (e) => this.message(leg, e.data));
      ws.addEventListener("close", (e) => { if (leg.ws === ws) { const t = this.clock(); this.noteClose(leg, "venue", e, t); this.drop(leg, t, true); } });
      ws.addEventListener("error", (e) => { if (leg.ws === ws) { const t = this.clock(); this.noteClose(leg, "error", e, t); this.drop(leg, t, true); } });
      this.subscribe(leg, now);
    } catch (e) {
      this.fail(leg, e, now);
    }
  }

  subscribe(leg, now) {
    const msgs = typeof leg.subscribe === "function" ? leg.subscribe() : leg.subscribe;
    for (const m of msgs) this.send(leg, m);
    leg.lastSub = now;
  }

  send(leg, m) {
    try { leg.ws.send(typeof m === "string" ? m : JSON.stringify(m)); } catch { /* the close event follows */ }
  }

  message(leg, data) {
    const now = this.clock();
    leg.lastMsg = now;
    this.stats.messages++;
    let ups;
    try { ups = this.adapter.parse(data, this.symbol); } catch { ups = []; }
    const real = ups.filter((u) => u.k !== "alive");
    for (const u of ups) if (u.error) { this.stats.last_error = String(u.error).slice(0, 160); this.stats.errors++; }
    if (real.length) {
      if (!leg.gotData) { leg.gotData = true; leg.attempts = 0; if (leg.sides) this.onState(this.key, true, now); }
      if (real.some((u) => u.k === "tick" && (Number.isFinite(u.vq) || Number.isFinite(u.vb)))) this.volAt = now;
      this.stats.updates += real.length;
      // Only an actual successful socket carrying data provides this session proof. A failed handshake, REST ticker,
      // or a different leg's connection never establishes when this execution/candle feed began.
      this.onUpdates(this.key, real, now, { session_at: leg.openedAt, feed: this.legs.indexOf(leg) });
    }
  }

  /** The 24-hour volume from the venue's public REST address (Coinbase's stats) while its socket gives none: once every
   *  `every`, from `after` past the start or the socket's last volume. */
  async restRead(now) {
    const r = this.adapter.rest;
    if (now < this.restNext || now - Math.max(this.volAt, this.startedAt) < r.after) return;
    this.restNext = now + r.every;
    const url = r.url(this.symbol, this.rest);
    try {
      const res = await this.fetchImpl(url, { headers: { "User-Agent": "variational-monitor-relay (+https://varmonitor.xyz)", Accept: "application/json" }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ups = r.parse(await res.json(), this.symbol);
      this.stats.rest = { at: new Date(now).toISOString().slice(0, 19) + "Z", ok: ups.length > 0 };
      if (ups.length) this.onUpdates(this.key, ups, now);
    } catch (e) {
      this.stats.rest = { at: new Date(now).toISOString().slice(0, 19) + "Z", ok: false, error: String((e && e.message) || e).slice(0, 120) };
    }
  }

  drop(leg, now, remote = false) {
    const ws = leg.ws;
    if (leg.sides && leg.gotData) { this.stats.gaps++; this.onState(this.key, false, now); }
    // (one gap a socket that had sent trades: the failed reconnects after it are the same gap, round 15)
    leg.gotData = false;
    leg.ws = null; leg.state = "closed";
    if (ws && !remote) { try { ws.close(1000, "reconnect"); } catch { /* gone */ } }
    leg.retryAt = now + Math.min(60e3, 2e3 * 2 ** leg.attempts);
    leg.attempts++;
  }

  fail(leg, e, now) {
    this.stats.errors++;
    this.stats.last_error = String((e && e.message) || e).replace(/token=[^&\s]+/g, "token=<hidden>").slice(0, 160);
    this.log(`${this.key}: ${this.stats.last_error}`);
    if (leg) this.drop(leg, now, true);
  }

  stop() {
    this.stopped = true;
    for (const l of this.legs || []) if (l.ws) { try { l.ws.close(1000, "stopped"); } catch { /* gone */ } }
  }
}
