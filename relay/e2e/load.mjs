#!/usr/bin/env node
// Many readers at once (spec 49): the relay under `wrangler dev` (workerd on this Mac, never deployed) with the ledger on,
// fed EDGE's busiest hour at real speed by stand-ins, and N reader sockets held open. Measures what one object does as
// readers grow: its CPU time per second of wall time and memory (the workerd process), the delay from a venue message's
// send to a reader receiving the frame that carries it (a ticker price that encodes a sequence number, ten a second),
// and the bytes and frames a reader receives a minute. Then a reconnect storm: every socket closed and reopened at once,
// as after a deploy, first the old way (a snapshot built per reader) and then reading the edge's snapshot (`snap=edge`).
//
//   node relay/e2e/load.mjs --readers 2000 [--seconds 60] [--port 9470] [--sample 200] [--out <json>] [--storm] [--work <dir>]
//
// Stand-ins, all on 127.0.0.1:<port>: /bybit (Bybit's v5 spot protocol: a ticker every 100 ms, twenty trades a second,
// the minute's candle), /rpc and /rpc2 (JSON-RPC serving EDGE's transfers from relay/fixtures/ledger/edge.json.gz in the
// busiest hour of 31 Mar 2026, block by block at the pace their own times give), /docs (Variational's docs excerpt).
// workerd's numbers are this Mac's, not Cloudflare's: a guide to where the limits are, measured the same way each time.
import { loopback } from "./loopback.mjs";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { loadFixture } from "../../tests/relay-ledger-fixture.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const N = +arg("readers", 500), SECONDS = +arg("seconds", 60), PORT = +arg("port", 9470), SAMPLE = +arg("sample", 200), OUT = arg("out", null);
const STORM = process.argv.includes("--storm");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const t0 = Date.now(), say = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)} s] ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => "0x" + n.toString(16), pad = (a) => "0x" + "0".repeat(24) + a.slice(2);

// ---------- EDGE's busiest hour ----------
const fx = loadFixture(path.join(ROOT, "relay/fixtures/ledger/edge.json.gz"));
const TOKEN = "0xb0076de78dc50581770bba1d211ddc0ad4f2a241";
const byHour = new Map();
for (const t of fx.list) if (t.ts > 0) byHour.set(Math.floor(t.ts / 3600), (byHour.get(Math.floor(t.ts / 3600)) || 0) + 1);
const busiest = [...byHour].sort((a, b) => b[1] - a[1])[0][0];
const hourList = fx.list.filter((t) => Math.floor(t.ts / 3600) === busiest);
const H0 = busiest * 3600, B0 = hourList[0].block;
say(`busiest hour ${new Date(H0 * 1000).toISOString().slice(0, 13)}:00Z: ${hourList.length} transfers from block ${B0}`);
const START = Date.now() + 20000;                                  // the market clock: the hour's first second, 20 s from now
const nowSec = () => H0 + Math.max(0, (Date.now() - START) / 1000);
const blocks = hourList.map((t) => t.block);
const headAt = () => { const s = nowSec(); let lo = 0, hi = hourList.length; while (lo < hi) { const m = (lo + hi) >> 1; if (hourList[m].ts <= s) lo = m + 1; else hi = m; } return lo ? hourList[lo - 1].block : B0 - 1; };
const lower = (b) => { let lo = 0, hi = blocks.length; while (lo < hi) { const m = (lo + hi) >> 1; if (blocks[m] < b) lo = m + 1; else hi = m; } return lo; };
const log = (t) => ({ address: TOKEN, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", pad(t.from), pad(t.to)],
  data: "0x" + t.amount.toString(16).padStart(64, "0"), blockNumber: hex(t.block), logIndex: hex(t.index), transactionHash: "0x" + crypto.createHash("sha256").update(`${t.block}.${t.index}`).digest("hex"),
  blockHash: "0x" + t.block.toString(16).padStart(64, "0"), blockTimestamp: hex(t.ts), removed: false });
function rpc({ id, method, params }) {
  const head = headAt();
  if (method === "eth_getBlockByNumber") {
    const n = params[0] === "latest" ? head : parseInt(params[0], 16);
    const i = lower(n + 1) - 1, ts = i >= 0 ? hourList[i].ts : H0;
    return { id, jsonrpc: "2.0", result: n > head ? null : { number: hex(n), timestamp: hex(ts), hash: "0x" + n.toString(16).padStart(64, "0") } };
  }
  if (method === "eth_getLogs") {
    const f = params[0], a = parseInt(f.fromBlock, 16), b = Math.min(parseInt(f.toBlock, 16), head);
    if (String(f.address).toLowerCase() !== TOKEN) return { id, jsonrpc: "2.0", result: [] };
    return { id, jsonrpc: "2.0", result: hourList.slice(lower(a), lower(b + 1)).map(log) };
  }
  if (method === "eth_getCode") return { id, jsonrpc: "2.0", result: String(params[0]).toLowerCase() === TOKEN ? "0x6080" : "0x" };
  if (method === "eth_call") return { id, jsonrpc: "2.0", error: { code: 3, message: "execution reverted" } };
  return { id, jsonrpc: "2.0", error: { code: -32601, message: `stand-in: no ${method}` } };
}

// ---------- a minimal WebSocket server for /bybit ----------
const frame = (text) => {
  const p = Buffer.from(text), n = p.length;
  const h = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x81, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
  return Buffer.concat([h, p]);
};
function readFrames(buf, on) {
  while (buf.length >= 2) {
    let len = buf[1] & 127, off = 2;
    if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; } else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
    const masked = buf[1] & 128, need = off + (masked ? 4 : 0) + len;
    if (buf.length < need) break;
    let data = buf.subarray(off + (masked ? 4 : 0), need);
    if (masked) { const k = buf.subarray(off, off + 4); data = Buffer.from(data.map((x, i) => x ^ k[i % 4])); }
    if ((buf[0] & 15) === 1) on(data.toString());
    buf = buf.subarray(need);
  }
  return buf;
}
const venue = new Set(), sent = new Map();
let seq = 0, tradeId = 0;
const send = (o) => { const f = frame(JSON.stringify(o)); for (const s of venue) s.write(f); };
setInterval(() => {                                                // a ticker every 100 ms, its price the sequence number
  if (!venue.size) return;
  seq++;
  const price = (1 + seq / 1e6).toFixed(6), ts = Date.now();
  sent.set(price, ts);
  send({ topic: "tickers.EDGEUSDT", ts, type: "snapshot", data: { symbol: "EDGEUSDT", lastPrice: price, turnover24h: "146800000", volume24h: "300000000" } });
}, 100);
setInterval(() => {                                                // twenty trades a second, half bought, half sold
  if (!venue.size) return;
  const ts = Date.now();
  send({ topic: "publicTrade.EDGEUSDT", ts, type: "snapshot", data: Array.from({ length: 20 }, (_, i) => ({ i: String(++tradeId), T: ts, p: (1 + seq / 1e6).toFixed(6), v: "100", S: i % 2 ? "Buy" : "Sell" })) });
}, 1000);
setInterval(() => {                                                // the minute's candle, closed at its end
  if (!venue.size) return;
  const ts = Date.now(), m = Math.floor(ts / 60000) * 60000, p = (1 + seq / 1e6).toFixed(6);
  send({ topic: "kline.1.EDGEUSDT", ts, type: "snapshot", data: [{ start: m, end: m + 59999, interval: "1", open: p, close: p, high: p, low: p, volume: "1000", turnover: "1000", confirm: ts - m > 58000, timestamp: ts }] });
}, 1000);

const DOCS = readFileSync(path.join(ROOT, "relay/fixtures/docs/llms-excerpt.txt"), "utf8");
const { server, close } = await loopback(PORT, (req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/rpc" || u.pathname === "/rpc2") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => { const q = JSON.parse(body); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(Array.isArray(q) ? q.map(rpc) : rpc(q))); });
    return;
  }
  if (u.pathname === "/docs") { res.writeHead(200, { "content-type": "text/markdown" }); res.end(DOCS); return; }
  res.writeHead(404); res.end();
});
server.on("upgrade", (req, sock) => {
  if (new URL(req.url, "http://x").pathname !== "/bybit") { sock.destroy(); return; }
  const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  venue.add(sock);
  let buf = Buffer.alloc(0);
  sock.on("data", (d) => { buf = readFrames(Buffer.concat([buf, d]), (text) => sock.write(frame(JSON.stringify(text.includes("ping") ? { op: "pong", success: true, ret_msg: "pong" } : { success: true, ret_msg: "subscribe", op: "subscribe" })))); });
  sock.on("close", () => venue.delete(sock)); sock.on("error", () => venue.delete(sock));
});


// ---------- the relay under wrangler dev, from a copy (its local state stays out of the repository) ----------
const work = path.join(arg("work", os.tmpdir()), `vm-load-${PORT}`), RP = PORT + 1;
rmSync(work, { recursive: true, force: true });
mkdirSync(path.join(work, "pipeline/config"), { recursive: true });
cpSync(path.join(ROOT, "relay"), path.join(work, "relay"), { recursive: true });
cpSync(path.join(ROOT, "watch"), path.join(work, "watch"), { recursive: true });
cpSync(path.join(ROOT, "pipeline/config/exchange_addresses.json"), path.join(work, "pipeline/config/exchange_addresses.json"));
const launch = { venues: [{ venue: "bybit", symbol: "EDGEUSDT" }], chain: "ethereum", token: TOKEN, distributor: fx.inputs.distributor, decimals: 18, from_block: B0,
  token_block: B0, supply: 1e9, exclude: [], exchange: [], pools: [], vesting: {}, burn: [] };
const vars = { VENUE_URLS: { bybit: `ws://127.0.0.1:${PORT}/bybit` }, CHAIN_RPC: { ethereum: [`http://source-a.localhost:${PORT}/rpc`, `http://source-b.localhost:${PORT}/rpc2`] },
  DOCS_URL: `http://127.0.0.1:${PORT}/docs`, TREASURY: "off", LAUNCH: launch, PUBLIC_VAR_AUTH_REQUIRED: "off" };
const args = ["dev", "-c", "relay/wrangler.toml", "-c", "watch/wrangler.toml", "--port", String(RP), "--inspector-port", String(RP + 500), "--persist-to", path.join(work, "persist"),
  ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${typeof v === "string" ? v : JSON.stringify(v)}`])];
const wr = spawn("wrangler", args, { cwd: work, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
let wlog = "";
wr.stdout.on("data", (d) => { wlog += d; }); wr.stderr.on("data", (d) => { wlog += d; });
const stop = () => { try { writeFileSync(path.join(work, "wrangler.log"), wlog.replace(/[0-9a-f]{32}/g, "<MASKED>")); } catch { /* none */ } try { process.kill(-wr.pid, "SIGTERM"); } catch { /* gone */ } };
process.on("exit", stop);
const base = `http://127.0.0.1:${RP}`;
for (let i = 0; i < 90; i++) { await sleep(1000); try { if ((await fetch(`${base}/live/state.json`)).ok) break; } catch { /* not yet */ } }
say(`relay up on ${base}`);
// workerd's processes, the children of this wrangler: their CPU time and memory
const pids = () => { try { return execFileSync("pgrep", ["-g", String(wr.pid)]).toString().trim().split("\n").filter(Boolean); } catch { return []; } };
const usage = () => {
  let cpu = 0, rss = 0;
  for (const p of pids()) {
    try {
      const [time, r, comm] = execFileSync("ps", ["-o", "time=,rss=,comm=", "-p", p]).toString().trim().split(/\s+/);
      if (!/workerd/.test(comm || "")) continue;
      const parts = time.split(":").map(Number);
      cpu += parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
      rss += +r * 1024;
    } catch { /* gone */ }
  }
  return { cpu, rss };
};

// ---------- readers ----------
const readers = [];
function reader(i, query = "", tries = 3) {
  const r = { i, bytes: 0, frames: 0, delays: [], open: false, first: null };
  r.ready = new Promise((done) => { r.done = done; });
  const ws = new WebSocket(`ws://127.0.0.1:${RP}/live/stream${query}`);
  r.ws = ws;
  ws.onopen = () => { r.open = true; };
  ws.addEventListener("message", () => r.done(true), { once: true });
  ws.addEventListener("close", () => {
    if (r.first || r.retried) return;
    r.retried = true;
    if (tries > 1) setTimeout(() => { const n = reader(i, query, tries - 1); Object.assign(r, { ws: n.ws }); n.ready.then(r.done); n.ws.onmessage = r.ws.onmessage; }, 1000);
    else r.done(false);
  }, { once: true });
  ws.onmessage = (e) => {
    const now = Date.now();
    r.bytes += e.data.length; r.frames++;
    if (r.first === null) r.first = { at: now, t: e.data.slice(0, 40) };
    if (i < SAMPLE && measuring) {
      const m = /"tk":\{"price":([\d.]+)/.exec(e.data);
      if (m && sent.has(m[1])) r.delays.push(now - sent.get(m[1]));
    }
  };
  ws.onerror = () => { r.err = (r.err || 0) + 1; }; ws.onclose = () => { r.open = false; };
  return r;
}
let measuring = false;
// sockets opened at most 50 waiting at a time: wrangler dev's local proxy drops upgrades that arrive by the hundred
// (Cloudflare's edge does not sit in this path), and a page retries anyway
async function openAll(list, n, query) {
  let next = 0;
  const lane = async () => { while (next < n) { const i = next++; const r = reader(i, query); list[i] = r; await Promise.race([r.ready, sleep(20000)]); } };
  await Promise.all(Array.from({ length: 50 }, lane));
}
await sleep(Math.max(0, START - Date.now() + 5000));             // the market clock running, the ledger reading
await openAll(readers, N, "");
say(`${readers.filter((r) => r.open).length} of ${N} readers open`);
await sleep(10000);
const u0 = usage(), b0 = readers.map((r) => [r.bytes, r.frames]), w0 = Date.now();
measuring = true;
let peak = 0;
for (let s = 0; s < SECONDS; s += 5) { await sleep(5000); peak = Math.max(peak, usage().rss); }
measuring = false;
const u1 = usage(), wall = (Date.now() - w0) / 1000;
const delays = readers.slice(0, SAMPLE).flatMap((r) => r.delays).sort((a, b) => a - b), q = (p) => delays[Math.min(delays.length - 1, Math.floor(p * delays.length))];
const perMin = (k) => readers.reduce((a, r, j) => a + (r[k === 0 ? "bytes" : "frames"] - b0[j][k]), 0) / readers.length / (wall / 60);
let st = null;
try { st = await (await fetch(`${base}/live/state.json`)).json(); } catch { /* none */ }
const result = { readers: N, open: readers.filter((r) => r.open).length, wall_s: Math.round(wall), cpu_per_s: +((u1.cpu - u0.cpu) / wall).toFixed(3), rss_mb: Math.round(peak / 1e6),
  delay_ms: { p50: q(0.5), p99: q(0.99), n: delays.length }, bytes_per_reader_min: Math.round(perMin(0)), frames_per_reader_min: +perMin(1).toFixed(1),
  relay: st && { readers: st.src && st.src.readers, ticks: st.src && st.src.ticks, ledger: st.src && st.src.ledger && { block: st.src.ledger.block, status: st.src.ledger.status } } };
say(JSON.stringify(result));

// ---------- the reconnect storm ----------
if (STORM) {
  for (const mode of ["", "?snap=edge"]) {
    for (const r of readers) { try { r.ws.close(); } catch { /* gone */ } }
    await sleep(3000);
    const c0 = usage(), s0 = Date.now(), again = [];
    await openAll(again, N, mode);
    let edgeReads = 0;
    if (mode) {
      // each `stale` reader reads the snapshot over HTTP (the edge's copy: one per two seconds reaches the object) and resumes
      let snap = null;
      for (let k = 0; k < 10 && !snap; k++) { try { snap = await (await fetch(`${base}/live/state.json`)).json(); } catch { await sleep(1000); } }
      edgeReads = 1;
      await sleep(1500);
      for (const r of again) { try { r.ws.close(); } catch { /* gone */ } }
      again.length = 0;
      await openAll(again, N, `?snap=edge&epoch=${snap.epoch}&seq=${snap.seq}&ver=${snap.ver}`);
    }
    for (let i = 0; i < 120 && again.filter((r) => r.first).length < N; i++) await sleep(250);
    const c1 = usage(), took = (Date.now() - s0) / 1000, greeted = again.filter((r) => r.first);
    const bytes = again.reduce((a, r) => a + r.bytes, 0) / again.length;
    result[mode ? "storm_edge" : "storm_object"] = { greeted: greeted.length, errors: again.filter((r) => r.err).length, seconds: +took.toFixed(1), cpu_s: +(c1.cpu - c0.cpu).toFixed(2), bytes_per_reader: Math.round(bytes),
      first: [...new Set(greeted.map((r) => (/"t":"(\w+)"/.exec(r.first.t) || [])[1]))], edge_reads: edgeReads };
    say(`storm ${mode || "(snapshot per reader)"}: ${JSON.stringify(result[mode ? "storm_edge" : "storm_object"])}`);
    readers.splice(0, readers.length, ...again);
  }
}
if (OUT) writeFileSync(OUT, JSON.stringify(result, null, 1));
for (const r of readers) { try { r.ws.close(); } catch { /* gone */ } }
stop();
close();
setTimeout(() => process.exit(0), 1500);
