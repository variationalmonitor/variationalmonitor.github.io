#!/usr/bin/env node
// The local end-to-end run's stand-ins, fed from a recorded launch (the page's replay of edgeX's EDGE, day one: per
// market minute Bybit's spot candle and rolling 24 hours, and every token transfer at its own second), played at sixty
// times speed. Never part of the deployed relay; nothing here is real except what the recording holds.
//
//   node relay/e2e/stub.mjs --replay <var-replay.json> [--port 9191] [--speed 60] [--lead 8] [--address-at 2]
//
//   /bybit   a WebSocket that speaks Bybit's v5 spot protocol: tickers and kline.1 from the recording, one ticker and one
//            closed candle at second 59 of each market minute, as the page's own replay plays them
//   /upbit   a second venue, Upbit's protocol, SYNTHETIC: a quarter of Bybit's volume, priced in KRW at 1,360 per USDT,
//            with a KRW-USDT ticker at 1,360, so the sum over venues and the KRW conversion are exercised
//   /rpc     JSON-RPC answering from the recording: one synthetic block per market second from block B0, the token's
//            Transfer logs, symbol() "VAR" for the token, empty USDC logs; every seventh request answers 503, so the
//            relay's second endpoint (/rpc2, always good) is exercised
//   /docs    Variational's docs excerpt (relay/fixtures/docs), with the token's address added to the $VAR section from
//            market minute --address-at on
//   /clock   {market, head, minute}: where the replay is
// The market clock starts --lead seconds after launch, so the relay and the readers are connected first.
import http from "node:http";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const doc = JSON.parse(readFileSync(arg("replay"), "utf8"));
const PORT = +arg("port", 9191), SPEED = +arg("speed", doc.speed || 60), LEAD = +arg("lead", 8), ADDRESS_AT = +arg("address-at", 2);
const TOKEN = "0xb0076de78dc50581770bba1d211ddc0ad4f2a241";        // EDGE's own address (the recording's token)
const DIST = "0x12f2375dc85aaf8b76e8c9411855915ca25dffad";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const FX = 1360, UPBIT_SHARE = 0.25, B0 = 24_800_000;
const F = Object.fromEntries(doc.fields.map((f, i) => [f, i]));
const START = Date.parse(doc.minutes[0][F.minute]);
const T0 = Date.now() + LEAD * 1000;
const market = (now = Date.now()) => START + Math.max(0, now - T0) * SPEED;
const blockAt = (t) => B0 + Math.floor((t - START) / 1000);
const hex = (n) => "0x" + BigInt(n).toString(16);
const pad = (a) => "0x" + "0".repeat(24) + a.slice(2);
const DOCS = readFileSync(new URL("../fixtures/docs/llms-excerpt.txt", import.meta.url), "utf8");

// every transfer, with its synthetic block and log index (the recording's order within a second)
const logs = [];
for (const r of doc.minutes) {
  const m = Date.parse(r[F.minute]), per = new Map();
  for (const x of r[F.transfers] || []) {
    const t = m + x[0] * 1000, block = blockAt(t), index = per.get(block) || 0;
    per.set(block, index + 1);
    const wei = BigInt(Math.round(x[3] * 1e4)) * 10n ** 14n;
    logs.push({ address: TOKEN, topics: [TRANSFER, pad(doc.addrs[x[1]]), pad(doc.addrs[x[2]])], data: "0x" + wei.toString(16).padStart(64, "0"),
      blockNumber: hex(block), logIndex: hex(index), transactionHash: x[5] || "0x" + crypto.createHash("sha256").update(`${block}:${index}`).digest("hex"),
      blockTimestamp: hex(Math.floor(t / 1000)), removed: false, _block: block });
  }
}
console.log(`stub: ${doc.minutes.length} minutes from ${doc.minutes[0][F.minute]}, ${logs.length} transfers, blocks ${B0} to ${blockAt(START + doc.minutes.length * 60e3)}; market clock starts in ${LEAD} s at ${SPEED}x`);

// ---------- JSON-RPC ----------
let rpcCount = 0;
const abiStr = (s) => "0x" + (32).toString(16).padStart(64, "0") + s.length.toString(16).padStart(64, "0") + Buffer.from(s).toString("hex").padEnd(64, "0");
function rpc({ id, method, params }) {
  const head = blockAt(market());
  if (method === "eth_chainId") return { id, jsonrpc: "2.0", result: "0x1" };
  if (method === "eth_blockNumber") return { id, jsonrpc: "2.0", result: hex(head) };
  if (method === "eth_getBlockByNumber") {
    const n = params[0] === "latest" ? head : parseInt(params[0], 16);
    if (n > head) return { id, jsonrpc: "2.0", result: null };
    return { id, jsonrpc: "2.0", result: { number: hex(n), timestamp: hex(Math.floor((START + (n - B0) * 1000) / 1000)) } };
  }
  if (method === "eth_getLogs") {
    const f = params[0], a = parseInt(f.fromBlock, 16), b = Math.min(parseInt(f.toBlock, 16), head);
    if (String(f.address).toLowerCase() !== TOKEN) return { id, jsonrpc: "2.0", result: [] };
    return { id, jsonrpc: "2.0", result: logs.filter((l) => l._block >= a && l._block <= b).map(({ _block, ...l }) => l) };
  }
  if (method === "eth_getCode") return { id, jsonrpc: "2.0", result: String(params[0]).toLowerCase() === TOKEN ? "0x6080" : "0x" };
  if (method === "eth_call") {
    if (String(params[0].to).toLowerCase() !== TOKEN) return { id, jsonrpc: "2.0", error: { code: 3, message: "execution reverted" } };
    const d = params[0].data;
    if (d === "0x95d89b41") return { id, jsonrpc: "2.0", result: abiStr("VAR") };
    if (d === "0x313ce567") return { id, jsonrpc: "2.0", result: "0x" + "12".padStart(64, "0") };
    if (d === "0x06fdde03") return { id, jsonrpc: "2.0", result: abiStr("Stub of EDGE named VAR") };
  }
  return { id, jsonrpc: "2.0", error: { code: -32601, message: `stub: no ${method}` } };
}

// ---------- a minimal WebSocket server (RFC 6455: text frames out, masked frames in) ----------
const sockets = { bybit: new Set(), upbit: new Set() };
function frame(text) {
  const b = Buffer.from(text), n = b.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x81, 127]), (() => { const x = Buffer.alloc(8); x.writeBigUInt64BE(BigInt(n)); return x; })()]);
  return Buffer.concat([head, b]);
}
function readFrames(sock, buf, onText) {
  while (buf.length >= 2) {
    const op = buf[0] & 15, masked = buf[1] & 128;
    let len = buf[1] & 127, off = 2;
    if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
    const need = off + (masked ? 4 : 0) + len;
    if (buf.length < need) break;
    let data = buf.subarray(off + (masked ? 4 : 0), need);
    if (masked) { const k = buf.subarray(off, off + 4); data = Buffer.from(data.map((x, i) => x ^ k[i % 4])); }
    if (op === 1) onText(data.toString());
    else if (op === 9) sock.write(Buffer.concat([Buffer.from([0x8a, data.length]), data]));       // ping -> pong
    else if (op === 8) { try { sock.end(Buffer.from([0x88, 0])); } catch {} }
    buf = buf.subarray(need);
  }
  return buf;
}

const send = (venue, obj) => { const f = frame(JSON.stringify(obj)); for (const s of sockets[venue]) { try { s.write(f); } catch {} } };

// ---------- the venues, played on the market clock ----------
const bybitSym = { v: "EDGEUSDT" }, upbitSym = { v: "KRW-EDGE" };
function playMinute(i) {
  const r = doc.minutes[i], m = Date.parse(r[F.minute]);
  if (r[F.close] === null || r[F.close] === undefined) return;
  const ts = m + 59e3, [o, h, l, c, v, v24] = [F.open, F.high, F.low, F.close, F.volume, F.volume_24h].map((k) => r[k]);
  send("bybit", { topic: `tickers.${bybitSym.v}`, ts, type: "snapshot", data: { symbol: bybitSym.v, lastPrice: String(c), turnover24h: String(v24), volume24h: String(v24 / c) } });
  send("bybit", { topic: `kline.1.${bybitSym.v}`, ts, type: "snapshot", data: [{ start: m, end: m + 59999, interval: "1", open: String(o), close: String(c), high: String(h), low: String(l), volume: String(v / c), turnover: String(v), confirm: true, timestamp: ts }] });
  send("upbit", { type: "ticker", code: "KRW-USDT", trade_price: FX, acc_trade_price_24h: 1e10, timestamp: ts, trade_timestamp: ts, stream_type: "REALTIME" });
  send("upbit", { type: "ticker", code: upbitSym.v, trade_price: c * FX, acc_trade_price_24h: v24 * UPBIT_SHARE * FX, timestamp: ts, trade_timestamp: ts, stream_type: "REALTIME" });
  send("upbit", { type: "candle.1m", code: upbitSym.v, candle_date_time_utc: new Date(m).toISOString().slice(0, 19), opening_price: o * FX, high_price: h * FX, low_price: l * FX,
    trade_price: c * FX, candle_acc_trade_price: v * UPBIT_SHARE * FX, candle_acc_trade_volume: v * UPBIT_SHARE / c, timestamp: ts, stream_type: "REALTIME" });
}
let played = 0;
setInterval(() => {
  const t = market();
  while (played < doc.minutes.length && Date.parse(doc.minutes[played][F.minute]) + 59e3 <= t) playMinute(played++);
}, 20);

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/rpc" || url.pathname === "/rpc2") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      rpcCount++;
      if (url.pathname === "/rpc" && rpcCount % 7 === 0) { res.writeHead(503); res.end("stub: busy"); return; }
      const q = JSON.parse(body), out = Array.isArray(q) ? q.map(rpc) : rpc(q);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
    return;
  }
  if (url.pathname === "/docs") {
    const minute = Math.floor((market() - START) / 60e3);
    const text = minute >= ADDRESS_AT ? DOCS.replace("We intend to use 100% of revenue", `* Token contract: [${TOKEN}](https://etherscan.io/token/${TOKEN})\n\nWe intend to use 100% of revenue`) : DOCS;
    res.writeHead(200, { "content-type": "text/markdown" });
    res.end(text);
    return;
  }
  if (url.pathname === "/clock") {
    const t = market();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ market: new Date(t).toISOString(), head: blockAt(t), minute: Math.floor((t - START) / 60e3), played, minutes: doc.minutes.length, transfers: logs.length, last_block: logs.length ? logs[logs.length - 1]._block : null }));
    return;
  }
  res.writeHead(404); res.end();
});
server.on("upgrade", (req, sock) => {
  const venue = new URL(req.url, "http://x").pathname.slice(1);
  if (!sockets[venue]) { sock.destroy(); return; }
  const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  sockets[venue].add(sock);
  let buf = Buffer.alloc(0);
  sock.on("data", (d) => {
    buf = readFrames(sock, Buffer.concat([buf, d]), (text) => {
      if (venue === "bybit") {
        if (text.includes('"ping"')) sock.write(frame(JSON.stringify({ op: "pong", success: true, ret_msg: "pong" })));
        else { const m = JSON.parse(text); if (m.args) bybitSym.v = m.args[0].split(".").pop(); sock.write(frame(JSON.stringify({ success: true, ret_msg: "subscribe", op: "subscribe" }))); }
      } else if (venue === "upbit") {
        if (text === "PING") sock.write(frame(JSON.stringify({ status: "UP" })));
        else { const m = JSON.parse(text); const t = m.find && m.find((x) => x.type === "candle.1m"); if (t) upbitSym.v = t.codes[0]; }
      }
    });
  });
  sock.on("close", () => sockets[venue].delete(sock));
  sock.on("error", () => sockets[venue].delete(sock));
});
server.listen(PORT, "127.0.0.1", () => console.log(`stub: listening on 127.0.0.1:${PORT}`));
