#!/usr/bin/env node
// The upgrade and the way back, on one persisted storage directory under `wrangler dev` (stand-ins only, no network):
// the old relay (a checkout of the deployed code, `--old`) runs, a reader stays connected; it stops; this checkout's
// relay starts on the same storage and must wake, keep or cleanly replace the epoch, tick, serve /live/state.json and
// resume the old relay's reader from its epoch and seq; it stops; the old relay starts again on what the new one saved
// (`wrangler rollback`) and must do the same for the new relay's reader. Any uncaught exception in a log fails it.
//
//   git archive b50897b relay watch pipeline | tar -x -C <dir>      (the deployed relay3)
//   node relay/e2e/upgrade.mjs --old <dir> [--port 9720] [--work <dir>] [--old-s 120] [--new-s 60]
//
// The stand-in is the Protocol Treasury's chain as the deployed relay sees it before a launch (Arbitrum, a block every
// quarter second, a payment every 10 s; three endpoints) and the docs; no launch facts, no venues, no token: the state
// production holds tonight. The cadences are quickened (treasury and idle ticks every 2 s) so minutes are seconds.
import http from "node:http";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const OLD = arg("old", null), PORT = +arg("port", 9720), OLD_S = +arg("old-s", 120), NEW_S = +arg("new-s", 60);
if (!OLD) { console.error("--old <checkout of the deployed relay> is needed"); process.exit(2); }
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const t0 = Date.now(), say = (s) => console.error(`[${((Date.now() - t0) / 1000).toFixed(1)} s] ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const USDC = "0xaf88d065e77c8cc2239327c5edb3a432268e5831", TREASURY = "0x5e91b40467fb8902c46a7b6cb90482363188d645";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const hex = (n) => "0x" + n.toString(16), pad = (a) => "0x" + "0".repeat(24) + a.slice(2);

// ---- the stand-in: Arbitrum's head moves with the wall clock; a payment into the treasury every 40 blocks ----
const B0 = 530_000_000, TS0 = Math.floor(Date.now() / 1000);
const head = () => B0 + Math.floor((Date.now() / 1000 - TS0) * 4);
const tsOf = (b) => TS0 + Math.floor((b - B0) / 4);
const header = (b) => ({ number: hex(b), timestamp: hex(tsOf(b)), hash: "0x" + b.toString(16).padStart(64, "0") });
const logsIn = (f, from, to) => {
  const out = [];
  const inflow = f.topics && f.topics[2] && String(f.address).toLowerCase() === USDC;
  if (!inflow) return out;
  for (let b = Math.ceil(from / 40) * 40; b <= to; b += 40) {
    out.push({ address: USDC, topics: [TRANSFER, pad("0x" + "11".repeat(20)), pad(TREASURY)], data: hex(25_000_000), blockNumber: hex(b), logIndex: "0x0",
      transactionHash: "0x" + (b * 3).toString(16).padStart(64, "0"), blockHash: header(b).hash, blockTimestamp: hex(tsOf(b)), removed: false });
  }
  return out;
};
const answer = ({ id, method, params }) => {
  const h = head();
  if (method === "eth_getBlockByNumber") { const n = params[0] === "latest" ? h : parseInt(params[0], 16); return { jsonrpc: "2.0", id, result: n <= h ? header(n) : null }; }
  if (method === "eth_blockNumber") return { jsonrpc: "2.0", id, result: hex(h) };
  if (method === "eth_getLogs") { const f = params[0]; return { jsonrpc: "2.0", id, result: logsIn(f, parseInt(f.fromBlock, 16), Math.min(parseInt(f.toBlock, 16), h)) }; }
  if (method === "eth_getCode") return { jsonrpc: "2.0", id, result: "0x" };
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "no such method" } };
};
const DOCS = readFileSync(path.join(ROOT, "relay/fixtures/docs/llms-excerpt.txt"), "utf8");
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url === "/docs") { res.writeHead(200); res.end(DOCS); return; }
    const b = JSON.parse(body || "{}");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(Array.isArray(b) ? b.map(answer) : answer(b)));
  });
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

// ---- a relay from a source tree, on the shared storage ----
const work = path.join(arg("work", os.tmpdir()), `vm-upgrade-${PORT}`), persist = path.join(work, "persist"), RP = PORT + 1;
rmSync(work, { recursive: true, force: true });
mkdirSync(persist, { recursive: true });
const vars = { CHAIN_RPC: { arbitrum: ["a", "b", "c"].map((x) => `http://127.0.0.1:${PORT}/${x}`) }, DOCS_URL: `http://127.0.0.1:${PORT}/docs`,
  TREASURY_MS: "2000", IDLE_TICK_MS: "2000", OPS_MS: "2000", DOCS_MS: "60000" };
function start(label, src) {
  const dir = path.join(work, label);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, "pipeline/config"), { recursive: true });
  cpSync(path.join(src, "relay"), path.join(dir, "relay"), { recursive: true });
  cpSync(path.join(src, "watch"), path.join(dir, "watch"), { recursive: true });
  if (existsSync(path.join(src, "pipeline/config/exchange_addresses.json"))) cpSync(path.join(src, "pipeline/config/exchange_addresses.json"), path.join(dir, "pipeline/config/exchange_addresses.json"));
  const args = ["dev", "-c", "relay/wrangler.toml", "-c", "watch/wrangler.toml", "--port", String(RP), "--inspector-port", String(RP + 500), "--persist-to", persist,
    "--show-interactive-dev-session=false", ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${typeof v === "string" ? v : JSON.stringify(v)}`])];
  const p = spawn("wrangler", args, { cwd: dir, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const run = { label, p, log: "" };
  p.stdout.on("data", (d) => { run.log += d; }); p.stderr.on("data", (d) => { run.log += d; });
  run.stop = async () => {
    try { process.kill(-p.pid, "SIGTERM"); } catch { /* gone */ }
    for (let i = 0; i < 40 && p.exitCode === null && p.signalCode === null; i++) await sleep(250);
    try { process.kill(-p.pid, "SIGKILL"); } catch { /* gone */ }
    await sleep(1000);
    writeFileSync(path.join(work, `${label}.log`), run.log.replace(/[0-9a-f]{32}/g, "<MASKED>"));
  };
  return run;
}
const rel = `http://127.0.0.1:${RP}`;
const state = async () => { try { const r = await fetch(`${rel}/live/state.json`); return r.ok ? await r.json() : null; } catch { return null; } };
async function up() { for (let i = 0; i < 90; i++) { const s = await state(); if (s && s.t === "snap") return s; await sleep(1000); } return null; }
/** A reader on the socket: its epoch and seq as frames come; `first` the type of its first frame. */
function reader(q = "") {
  // `tin`: the blocks of the treasury payments it was sent (snapshot, catch-up and d frames), to tell a gap
  const r = { epoch: null, seq: null, first: null, frames: 0, closed: null, tin: [] };
  const ws = new WebSocket(`ws://127.0.0.1:${RP}/live/stream${q}`);
  ws.onmessage = (m) => {
    const x = JSON.parse(m.data);
    r.frames++;
    if (!r.first) r.first = x.t;
    if (x.t === "snap" || x.t === "resume" || x.t === "stale") { r.epoch = x.epoch; if (Number.isFinite(x.seq)) r.seq = x.seq; }
    if (x.t === "d" && Number.isFinite(x.seq)) r.seq = Math.max(r.seq || 0, x.seq);
    for (const e of [].concat(x.events || [], x.ev || [])) {
      const [, kind, data] = typeof e === "string" ? JSON.parse(e) : e;
      if (kind === "tin" && data && Number.isFinite(data.block)) r.tin.push(data.block);
    }
  };
  ws.onclose = (e) => { r.closed = e.code; };
  r.close = () => { try { ws.close(); } catch { /* gone */ } };
  return r;
}
const faults = (log) => log.split("\n").filter((l) => /Uncaught|✘ \[ERROR\]|TypeError|ReferenceError|SyntaxError|RangeError|exception/i.test(l) && !/source map/i.test(l)).slice(0, 10);

const report = { checks: {} };
const check = (k, ok, detail) => { report.checks[k] = { ok: !!ok, detail }; say(`${ok ? "ok  " : "FAIL"} ${k}: ${JSON.stringify(detail)}`); };

// 1. the deployed relay, a reader connected
let run = start("old", OLD);
let s = await up();
check("old relay up", s, s && { epoch: s.epoch, seq: s.seq });
const r1 = reader();
await sleep(OLD_S * 1000);
const before = await state();
check("old relay ticks and reads the treasury", before && before.src && before.src.treasury && before.src.treasury.up, before && { seq: before.seq, ticks: before.src.ticks && before.src.ticks.n, treasury: before.src.treasury });
check("old relay's reader holds a place", r1.epoch && Number.isFinite(r1.seq), { epoch: r1.epoch, seq: r1.seq, frames: r1.frames });
r1.close();
await run.stop();
check("old relay's log has no exception", !faults(run.log).length, faults(run.log));

// 2. this checkout on the same storage: wakes, the epoch, ticks, state.json, the old relay's reader resumed
run = start("new", ROOT);
s = await up();
check("new relay wakes on the old relay's storage", s, s && { epoch: s.epoch, seq: s.seq, ver: s.ver });
// (the brief of 4 Dec 2026, item 9: the epoch must be kept, not replaced: the old relay saves each tick before a launch)
check("new relay keeps the epoch and goes on from the old relay's seq", s && s.epoch === before.epoch && s.seq >= before.seq, s && { old: before.epoch, now: s.epoch, old_seq: before.seq, seq: s.seq });
const r2 = reader(`?epoch=${r1.epoch}&seq=${r1.seq}&snap=edge`);
await sleep(NEW_S * 1000);
const mid = await state();
check("new relay resumes the old relay's reader", r2.first === "resume", { first: r2.first, frames: r2.frames, seq: r2.seq });
// the treasury reader starts at the cursor the old relay saved, not at the head: the payments (one every 40 blocks) the
// old relay's reader was sent and those the new relay sent the resumed reader leave no multiple of 40 out between them
{
  const seen = [...new Set([...r1.tin, ...r2.tin])].sort((a, b) => a - b), miss = [];
  for (let i = 1; i < seen.length; i++) for (let b = seen[i - 1] + 40; b < seen[i]; b += 40) miss.push(b);
  check("new relay's treasury reader starts at the saved cursor (no payment between the two relays left out)", r1.tin.length && r2.tin.length && !miss.length,
    { old_last: Math.max(...r1.tin), new_first: Math.min(...r2.tin.filter((b) => b > Math.max(...r1.tin))), missing: miss.slice(0, 10) });
}
check("new relay ticks and reads the treasury", mid && mid.src && mid.src.ticks && mid.src.ticks.n > 0 && mid.src.treasury && mid.src.treasury.up && mid.src.treasury.next > before.src.treasury.next,
  mid && { ticks: mid.src.ticks.n, treasury: mid.src.treasury, ledger: mid.src.ledger, chain: mid.src.chain });
r2.close();
await run.stop();
check("new relay's log has no exception", !faults(run.log).length, faults(run.log));

// 3. the way back: the deployed relay on what the new one saved
run = start("back", OLD);
s = await up();
check("old relay wakes on the new relay's storage", s, s && { epoch: s.epoch, seq: s.seq });
const r3 = reader(`?epoch=${r2.epoch}&seq=${r2.seq}`);
await sleep(Math.min(OLD_S, 30) * 1000);
const after = await state();
check("old relay resumes the new relay's reader, or gives it a snapshot", r3.first === "resume" || r3.first === "snap", { first: r3.first, epoch_kept: s && s.epoch === mid.epoch });
check("old relay ticks and reads the treasury again", after && after.src && after.src.treasury && after.src.treasury.up && after.src.treasury.next > mid.src.treasury.next, after && { ticks: after.src.ticks.n, treasury: after.src.treasury });
r3.close();
await run.stop();
check("old relay's log has no exception after the way back", !faults(run.log).length, faults(run.log));

report.ok = Object.values(report.checks).every((c) => c.ok);
console.log(JSON.stringify(report));
server.close();
setTimeout(() => process.exit(report.ok ? 0 : 1), 500);
