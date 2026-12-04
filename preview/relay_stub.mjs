#!/usr/bin/env node
// A preview's stand-ins for the relay's sources, fed from a recorded launch (preview/rehearsal.py --replay-until), so the
// relay (relay/worker.js under `wrangler dev`) and through it the page run on the shipped path. Builder R's
// relay/e2e/stub.mjs is the model; this one gives the chain's own places: every transfer at its real block and log index,
// each block at its real time, so a base the reader wrote (its chain.block) and the relay's events share one numbering.
// Never part of anything deployed; nothing here is real except what the recording holds.
//
//   node preview/relay_stub.mjs --replay <var-replay.json> [--port 9191] [--speed <the replay's>] [--lead 4]
//        [--docs-token-at <market minute>] [--treasury <fixture.json.gz>]
//
//   /bybit   Bybit's v5 spot protocol: tickers and kline.1 from the recording, a ticker and a closed candle at second 59
//            of each market minute, as the page's own player plays them
//   /rpc     Ethereum JSON-RPC from the recording: the head is the last block whose time has come on the market clock,
//            the token's Transfer logs, symbol() "VAR" and decimals() for the token; /rpc2 the same (the second endpoint)
//   /arb     with --treasury: Arbitrum JSON-RPC from the treasury agreement fixture (tests/fixtures/var_treasury_agree.json.gz):
//            its USDC transfers into the Protocol Treasury at their blocks, the head moving from its first base's block
//            to its second's over the replay; without it the relay reads the real treasury
//   /docs    Variational's docs excerpt (relay/fixtures/docs) with no address, or from --docs-token-at on with the
//            token's address in its $VAR section (the relay's docs watcher then finds it)
//   /clock   where the replay is: {market, head, minute, played, minutes}
// The market clock starts --lead seconds after the stub, so the relay is connected first.
import http from 'node:http';
import crypto from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const doc = JSON.parse(readFileSync(arg('replay'), 'utf8'));
const PORT = +arg('port', 9191), SPEED = +arg('speed', doc.speed || 60), LEAD = +arg('lead', 4), TOKEN_AT = arg('docs-token-at', null);
const TOKEN = String(doc.token || '0xb0076de78dc50581770bba1d211ddc0ad4f2a241').toLowerCase();
const DECIMALS = doc.decimals || 18;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831', TREASURY = '0x5e91b40467fb8902c46a7b6cb90482363188d645';
const F = Object.fromEntries(doc.fields.map((f, i) => [f, i]));
const TF = Object.fromEntries((doc.transfer || []).map((f, i) => [f, i]));
if (TF.block === undefined) { console.error('stub: this replay has no block numbers (preview/rehearsal.py writes them since spec 36)'); process.exit(2); }
const START = Date.parse(doc.minutes[0][F.minute]), END = START + doc.minutes.length * 60e3;
const T0 = Date.now() + LEAD * 1000;
const market = (now = Date.now()) => START + Math.max(0, now - T0) * SPEED;
const hex = n => '0x' + BigInt(n).toString(16);
const pad = a => '0x' + '0'.repeat(24) + a.slice(2);
const DOCS = readFileSync(new URL('../relay/fixtures/docs/llms-excerpt.txt', import.meta.url), 'utf8');

// every transfer at its own block and log index, at the time the recording gives it
const logs = [], blockTs = new Map();
for (const r of doc.minutes) {
  const m = Date.parse(r[F.minute]);
  for (const x of r[F.transfers] || []) {
    const t = m + x[TF.second] * 1000, block = x[TF.block], index = x[TF.index];
    blockTs.set(block, Math.floor(t / 1000));
    const wei = BigInt(Math.round(x[TF.tokens] * 1e4)) * 10n ** BigInt(DECIMALS - 4);
    logs.push({ address: TOKEN, topics: [TRANSFER, pad(doc.addrs[x[TF.from]]), pad(doc.addrs[x[TF.to]])], data: '0x' + wei.toString(16).padStart(64, '0'),
      blockNumber: hex(block), logIndex: hex(index), transactionHash: x[TF.tx] || '0x' + crypto.createHash('sha256').update(`${block}:${index}`).digest('hex'),
      blockTimestamp: hex(Math.floor(t / 1000)), removed: false, _block: block, _t: t });
  }
}
// the token's history before the recording (--history, preview/rehearsal.py --history): every transfer from the
// distributor's funding, so the relay's ledger reads the token from its first block, as at the real launch (spec 48)
if (arg('history')) {
  const h = JSON.parse(gunzipSync(readFileSync(arg('history'))).toString());
  const have = new Set(logs.map(l => `${l._block}.${parseInt(l.logIndex, 16)}`));
  for (const [block, index, from, to, tokens, tx, ts] of h.logs) {
    if (have.has(`${block}.${index}`)) continue;
    if (!blockTs.has(block)) blockTs.set(block, ts);
    const wei = BigInt(Math.round(tokens * 1e6)) * 10n ** BigInt(DECIMALS - 6);
    logs.push({ address: TOKEN, topics: [TRANSFER, pad(from), pad(to)], data: '0x' + wei.toString(16).padStart(64, '0'), blockNumber: hex(block), logIndex: hex(index),
      transactionHash: tx, blockTimestamp: hex(ts), removed: false, _block: block, _t: ts * 1000 });
  }
  console.log(`stub: history of ${h.logs.length} transfers from block ${h.from_block}`);
}
logs.sort((a, b) => a._block - b._block || parseInt(a.logIndex, 16) - parseInt(b.logIndex, 16));
// blocks with no transfer: their time between their neighbours' (Ethereum makes one every 12 s)
const known = [...blockTs.keys()].sort((a, b) => a - b);
const B0 = known[0] - 300, B1 = known[known.length - 1] + 10;
const tsOf = n => {
  if (blockTs.has(n)) return blockTs.get(n);
  let lo = 0, hi = known.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (known[mid] < n) lo = mid + 1; else hi = mid; }
  const after = known[lo], before = known[Math.max(0, lo - 1)];
  if (after < n) return blockTs.get(after) + (n - after) * 12;
  if (before >= n) return blockTs.get(before) - (before - n) * 12;
  return blockTs.get(before) + Math.round((blockTs.get(after) - blockTs.get(before)) * (n - before) / (after - before));
};
// the head: the last block whose time has come; past the recording's last block, one every 12 s
const headAt = t => {
  const lastB = known[known.length - 1], lastT = blockTs.get(lastB) * 1000;
  if (t >= lastT) return lastB + Math.floor((t - lastT) / 12000);
  let n = B0;
  for (const b of known) { if (blockTs.get(b) * 1000 <= t) n = b; else break; }
  return n;
};
console.log(`stub: ${doc.minutes.length} minutes from ${doc.minutes[0][F.minute]}, ${logs.length} transfers, blocks ${known[0]} to ${known[known.length - 1]}; market clock in ${LEAD} s at ${SPEED}x`);

// the treasury from the agreement fixture: its transfers into the treasury, the head from base_a's block to base_b's
let arb = null;
if (arg('treasury')) {
  const t = JSON.parse(gunzipSync(readFileSync(arg('treasury'))).toString());
  const a = t.base_a.treasury.block, b = t.base_b.treasury.block, ta = Date.parse(t.base_a.treasury.as_of), tb = Date.parse(t.base_b.treasury.as_of);
  const rows = t.transfers.map(e => ({ block: e.block, index: e.index, ts: Math.floor(Date.parse(e.ts) / 1000), usd: e.usd, tx: e.tx }));
  // the fixture's ten real minutes laid over the replay's span: a block's place in one is its place in the other
  const span = END - START, at = n => START + (n - a) / (b - a) * span;
  arb = { a, b, ta, tb, rows, head: t0 => Math.min(b, a + Math.floor((t0 - START) / span * (b - a))), at };
  console.log(`stub: treasury from the fixture, blocks ${a} to ${b}, ${rows.length} transfers in`);
}

// ---------- JSON-RPC ----------
// The chain's answers to what an address is, kept in a file across runs (--chain-cache): read from a public Ethereum
// endpoint the first time an address is asked (the rehearsal reader's own source), at the latest block as the reader read
// them. A request with answers not yet kept waits for them (fill()).
const CACHE_FILE = arg('chain-cache', null);
// the relay's own public Ethereum endpoints (relay/chain.js CHAINS), tried in turn: a throttled one answers the batch
// with one error, and the next is asked
const UPSTREAMS = ['https://ethereum-rpc.publicnode.com', 'https://mainnet.gateway.tenderly.co', 'https://eth.drpc.org'];
const chainCache = (() => { try { return CACHE_FILE ? JSON.parse(readFileSync(CACHE_FILE, 'utf8')) : {}; } catch { return {}; } })();
const keyOf = (method, params) => method === 'eth_getCode' ? `code:${String(params[0]).toLowerCase()}` : `call:${String(params[0].to).toLowerCase()}:${params[0].data}`;
const cached = (id, method, params) => {
  const v = chainCache[keyOf(method, params)];
  if (v === undefined) return { id, jsonrpc: '2.0', error: { code: -32000, message: 'stub: not kept yet' } };
  return v && v.error ? { id, jsonrpc: '2.0', error: v.error } : { id, jsonrpc: '2.0', result: v };
};
let saveTimer = 0;
async function fill(reqs) {
  const need = reqs.filter(q => (q.method === 'eth_getCode' && String(q.params[0]).toLowerCase() !== TOKEN) || (q.method === 'eth_call' && String(q.params[0].to).toLowerCase() !== TOKEN))
    .filter(q => chainCache[keyOf(q.method, q.params)] === undefined);
  for (let i = 0; i < need.length; i += 20) {
    const part = need.slice(i, i + 20);
    let got = null;
    for (const up of UPSTREAMS) {
      try {
        const res = await fetch(up, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(8000), body: JSON.stringify(part.map((q, k) => ({ jsonrpc: '2.0', id: k, method: q.method, params: [q.params[0], 'latest'] }))) });
        const j = await res.json();
        if (Array.isArray(j)) { got = j; break; }
      } catch { /* the next endpoint */ }
    }
    try {
      for (const a of Array.isArray(got) ? got : []) {
        const q = part[a.id];
        if (!q) continue;
        // a reverted call is an answer (no); anything else unanswered is asked again next time
        if (a.result !== undefined) chainCache[keyOf(q.method, q.params)] = a.result;
        else if (a.error && /revert/i.test(String(a.error.message || ''))) chainCache[keyOf(q.method, q.params)] = { error: { code: 3, message: 'execution reverted' } };
      }
    } catch { /* the relay asks again */ }
  }
  if (CACHE_FILE && need.length && !saveTimer) saveTimer = setTimeout(() => { saveTimer = 0; try { writeFileSync(CACHE_FILE, JSON.stringify(chainCache)); } catch { /* kept in memory */ } }, 2000);
}
// a recorded block's hash, made from its number (the recording keeps no headers; one block, one hash)
const hashOf = n => '0x' + n.toString(16).padStart(64, '0');
const abiStr = s => '0x' + (32).toString(16).padStart(64, '0') + s.length.toString(16).padStart(64, '0') + Buffer.from(s).toString('hex').padEnd(64, '0');
function ethRpc({ id, method, params }) {
  const head = headAt(market());
  if (method === 'eth_chainId') return { id, jsonrpc: '2.0', result: '0x1' };
  if (method === 'eth_blockNumber') return { id, jsonrpc: '2.0', result: hex(head) };
  if (method === 'eth_getBlockByNumber') {
    const n = params[0] === 'latest' ? head : parseInt(params[0], 16);
    if (n > head) return { id, jsonrpc: '2.0', result: null };
    // a header carries its hash (relay4's chain reader counts a range only from an endpoint that returns its last block)
    return { id, jsonrpc: '2.0', result: { number: hex(n), timestamp: hex(tsOf(n)), hash: hashOf(n) } };
  }
  if (method === 'eth_getLogs') {
    const f = params[0], a = parseInt(f.fromBlock, 16), b = Math.min(parseInt(f.toBlock, 16), head);
    if (String(f.address).toLowerCase() !== TOKEN) return { id, jsonrpc: '2.0', result: [] };
    return { id, jsonrpc: '2.0', result: logs.filter(l => l._block >= a && l._block <= b).map(({ _block, _t, ...l }) => l) };
  }
  // what an address is (the relay's classify.js: its code, token0/token1, a vesting schedule and owner): the chain's own
  // answers, read once from Ethereum and kept (chainCache); the token itself answers as the recording's token
  if (method === 'eth_getCode' && String(params[0]).toLowerCase() !== TOKEN) return cached(id, method, params);
  if (method === 'eth_getCode') return { id, jsonrpc: '2.0', result: '0x6080' };
  if (method === 'eth_call') {
    if (String(params[0].to).toLowerCase() !== TOKEN) return cached(id, method, params);
    const d = params[0].data;
    if (d === '0x95d89b41') return { id, jsonrpc: '2.0', result: abiStr('VAR') };
    if (d === '0x313ce567') return { id, jsonrpc: '2.0', result: '0x' + DECIMALS.toString(16).padStart(64, '0') };
    if (d === '0x06fdde03') return { id, jsonrpc: '2.0', result: abiStr('Recording of EDGE named VAR') };
  }
  return { id, jsonrpc: '2.0', error: { code: -32601, message: `stub: no ${method}` } };
}
function arbRpc({ id, method, params }) {
  const head = arb.head(market());
  if (method === 'eth_chainId') return { id, jsonrpc: '2.0', result: '0xa4b1' };
  if (method === 'eth_blockNumber') return { id, jsonrpc: '2.0', result: hex(head) };
  if (method === 'eth_getBlockByNumber') {
    const n = params[0] === 'latest' ? head : parseInt(params[0], 16);
    if (n > head) return { id, jsonrpc: '2.0', result: null };
    const t = arb.rows.find(r => r.block === n);
    return { id, jsonrpc: '2.0', result: { number: hex(n), timestamp: hex(t ? t.ts : Math.floor((arb.ta + (n - arb.a) / (arb.b - arb.a) * (arb.tb - arb.ta)) / 1000)), hash: hashOf(n) } };
  }
  if (method === 'eth_getLogs') {
    const f = params[0], a = parseInt(f.fromBlock, 16), b = Math.min(parseInt(f.toBlock, 16), head);
    if (String(f.address).toLowerCase() !== USDC || !f.topics || f.topics[2] !== pad(TREASURY)) return { id, jsonrpc: '2.0', result: [] };
    return { id, jsonrpc: '2.0', result: arb.rows.filter(r => r.block >= a && r.block <= b).map(r => ({ address: USDC, topics: [TRANSFER, pad('0x' + '1'.repeat(40)), pad(TREASURY)],
      data: '0x' + BigInt(Math.round(r.usd * 1e6)).toString(16).padStart(64, '0'), blockNumber: hex(r.block), logIndex: hex(r.index), transactionHash: r.tx, blockTimestamp: hex(r.ts), removed: false })) };
  }
  return { id, jsonrpc: '2.0', error: { code: -32601, message: `stub: no ${method}` } };
}

// ---------- a minimal WebSocket server (RFC 6455: text frames out, masked frames in) ----------
const sockets = { bybit: new Set(), bitget: new Set() };
function frame(text) {
  const b = Buffer.from(text), n = b.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x81, 127]), (() => { const x = Buffer.alloc(8); x.writeBigUInt64BE(BigInt(n)); return x; })()]);
  return Buffer.concat([head, b]);
}
function readFrames(sock, buf, onText) {
  while (buf.length >= 2) {
    const op = buf[0] & 15, masked = buf[1] & 128;
    let len = buf[1] & 127, off = 2;
    if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; } else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
    const need = off + (masked ? 4 : 0) + len;
    if (buf.length < need) break;
    let data = buf.subarray(off + (masked ? 4 : 0), need);
    if (masked) { const k = buf.subarray(off, off + 4); data = Buffer.from(data.map((x, i) => x ^ k[i % 4])); }
    if (op === 1) onText(data.toString());
    else if (op === 9) sock.write(Buffer.concat([Buffer.from([0x8a, data.length]), data]));
    else if (op === 8) { try { sock.end(Buffer.from([0x88, 0])); } catch { /* gone */ } }
    buf = buf.subarray(need);
  }
  return buf;
}
const send = (obj, venue = 'bybit') => { const f = frame(JSON.stringify(obj)); for (const s of sockets[venue]) { try { s.write(f); } catch { /* gone */ } } };

// ---------- the venue, played on the market clock ----------
const sym = { v: doc.symbol || 'EDGEUSDT' };
function playMinute(i) {
  const r = doc.minutes[i], m = Date.parse(r[F.minute]);
  if (r[F.close] === null || r[F.close] === undefined) return;
  const ts = m + 59e3, [o, h, l, c, v, v24] = [F.open, F.high, F.low, F.close, F.volume, F.volume_24h].map(k => r[k]);
  // the minute's taker buys and sells from Bybit's own trade archive (the recording's `sides`), as two publicTrade
  // prints in the middle of the minute: the relay sums them into its bar's buy, sell and net as it does the venue's own
  const sd = F.sides !== undefined ? r[F.sides] : null;
  if (Array.isArray(sd) && c > 0) {
    const data = [['Buy', sd[0]], ['Sell', sd[1]]].filter(([, u]) => u > 0).map(([S, u], k) => ({ T: m + 30e3, s: sym.v, S, v: String(u / c), p: String(c), i: `${m}-${k}`, BT: false }));
    if (data.length) send({ topic: `publicTrade.${sym.v}`, ts: m + 30e3, type: 'snapshot', data });
  }
  send({ topic: `tickers.${sym.v}`, ts, type: 'snapshot', data: { symbol: sym.v, lastPrice: String(c), turnover24h: String(v24), volume24h: String(v24 / c) } });
  send({ topic: `kline.1.${sym.v}`, ts, type: 'snapshot', data: [{ start: m, end: m + 59999, interval: '1', open: String(o), close: String(c), high: String(h), low: String(l), volume: String(v / c), turnover: String(v), confirm: true, timestamp: ts }] });
  // Bitget (spec 42), its v2 public protocol: the ticker with its rolling 24-hour quote volume, the minute candle
  const g = F.bitget !== undefined ? r[F.bitget] : null;
  if (g) {
    const [go, gh, gl, gc, gv, g24] = g, arg = { instType: 'SPOT', channel: 'ticker', instId: 'EDGEUSDT' };
    send({ action: 'snapshot', arg, data: [{ instId: 'EDGEUSDT', lastPr: String(gc), quoteVolume: String(g24), baseVolume: String(g24 / gc), ts: String(ts) }], ts }, 'bitget');
    send({ action: 'update', arg: { ...arg, channel: 'candle1m' }, data: [[String(m), String(go), String(gh), String(gl), String(gc), String(gv / gc), String(gv), String(gv)]], ts }, 'bitget');
  }
}
let played = 0;
setInterval(() => { const t = market(); while (played < doc.minutes.length && Date.parse(doc.minutes[played][F.minute]) + 59e3 <= t) playMinute(played++); }, 20);

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/rpc' || url.pathname === '/rpc2' || url.pathname === '/arb') {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const fn = url.pathname === '/arb' ? (arb ? arbRpc : ({ id }) => ({ id, jsonrpc: '2.0', error: { code: -32601, message: 'no treasury fixture' } })) : ethRpc;
      const q = JSON.parse(body);
      (url.pathname === '/arb' ? Promise.resolve() : fill(Array.isArray(q) ? q : [q])).then(() => {
        const out = Array.isArray(q) ? q.map(fn) : fn(q);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(out));
      });
    });
    return;
  }
  if (url.pathname === '/docs') {
    const minute = Math.floor((market() - START) / 60e3);
    const text = TOKEN_AT !== null && minute >= +TOKEN_AT ? DOCS.replace('We intend to use 100% of revenue', `* Token contract: [${TOKEN}](https://etherscan.io/token/${TOKEN})\n\nWe intend to use 100% of revenue`) : DOCS;
    res.writeHead(200, { 'content-type': 'text/markdown' });
    res.end(text);
    return;
  }
  if (url.pathname === '/clock') {
    const t = market();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ market: new Date(t).toISOString(), head: headAt(t), arb: arb ? arb.head(t) : null, minute: Math.floor((t - START) / 60e3), played, minutes: doc.minutes.length, transfers: logs.length, last_block: known[known.length - 1] }));
    return;
  }
  res.writeHead(404); res.end();
});
server.on('upgrade', (req, sock) => {
  const venue = new URL(req.url, 'http://x').pathname.slice(1);
  if (!sockets[venue]) { sock.destroy(); return; }
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  sockets[venue].add(sock);
  let buf = Buffer.alloc(0);
  sock.on('data', d => {
    buf = readFrames(sock, Buffer.concat([buf, d]), text => {
      if (venue === 'bitget') {
        if (text === 'ping') sock.write(frame('pong'));
        else { try { for (const a of JSON.parse(text).args || []) sock.write(frame(JSON.stringify({ event: 'subscribe', arg: a }))); } catch { /* not ours */ } }
        return;
      }
      if (text.includes('"ping"')) sock.write(frame(JSON.stringify({ op: 'pong', success: true, ret_msg: 'pong' })));
      else { try { const m = JSON.parse(text); if (m.args) sym.v = m.args[0].split('.').pop(); } catch { /* not ours */ } sock.write(frame(JSON.stringify({ success: true, ret_msg: 'subscribe', op: 'subscribe' }))); }
    });
  });
  sock.on('close', () => sockets[venue].delete(sock));
  sock.on('error', () => sockets[venue].delete(sock));
});
server.listen(PORT, '127.0.0.1', () => console.log(`stub: listening on 127.0.0.1:${PORT}`));
