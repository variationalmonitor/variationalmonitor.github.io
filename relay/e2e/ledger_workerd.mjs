#!/usr/bin/env node
// The ledger on workerd's own SQLite (spec 49, the coordinator's first item): EDGE from the token's first block to a base
// of the agreement fixture, through the relay object under `wrangler dev` (its ctx.storage.sql and transactionSync, not
// Node's SQLite), at the deployed cadence. Compares every figure with the rehearsal reader's, unrounded, through the
// object's local debug door (LEDGER_DEBUG=on, given only here), and reports what the runtime counted: rows read and
// written (the cursors' rowsRead and rowsWritten, what Cloudflare bills), the schema statement's cost on a wake, the
// database's size, the wall time of each tick and workerd's CPU.
//
//   node relay/e2e/ledger_workerd.mjs [--base 2026-04-01T00:00Z] [--port 9480] [--work <dir>] [--out <json>] [--blocks a-b]
//        [--realtime <seconds>]
//
// --realtime plays EDGE's busiest hour (31 Mar 2026 18:00 UTC) at its own pace for that many seconds, from the hour's first
// block (balances from there only: for the ticks' cost, not the figures), and reports each tick's wall time, the ledger's
// share of it, workerd's CPU per tick and the rows the runtime counted per transfer as a live poll applies them.
//
// --blocks plays only that range (the five recorded blocks of relay/fixtures/chain, say) and prints the figures, for the
// suite's quick check (tests/relay-workerd.test.mjs). The chain is the stand-in of tests/relay-edge-chain.mjs over HTTP.
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { loadFixture, compareView, forwarders, selfMoves } from "../../tests/relay-ledger-fixture.mjs";
import { edgeChain, TOKEN } from "../../tests/relay-edge-chain.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const PORT = +arg("port", 9480), OUT = arg("out", null), BLOCKS = arg("blocks", null);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const t0 = Date.now(), say = (s) => console.error(`[${((Date.now() - t0) / 1000).toFixed(1)} s] ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fx = loadFixture(path.join(ROOT, "relay/fixtures/ledger/edge.json.gz")), I = fx.inputs, chain = edgeChain(fx), S = chain.serve;
const base = fx.bases.find((b) => b.as_of === arg("base", "2026-04-01T00:00Z"));
let first = fx.list[0].block, last = base.block;
if (BLOCKS) { [first, last] = BLOCKS.split("-").map(Number); }
chain.state.head = last + 2;
const REALTIME = +arg("realtime", 0);
let startAt = null, hour = null;
if (REALTIME) {
  const byHour = new Map();
  for (const t of fx.list) if (t.ts > 0) byHour.set(Math.floor(t.ts / 3600), (byHour.get(Math.floor(t.ts / 3600)) || 0) + 1);
  hour = [...byHour].sort((a, b) => b[1] - a[1])[0][0];
  const inHour = fx.list.filter((t) => Math.floor(t.ts / 3600) === hour);
  first = inHour[0].block; last = inHour[inHour.length - 1].block;
  chain.state.head = first + 2;
  // the head moves with the wall clock once the relay is up: each block when its own time comes
  setInterval(() => { if (startAt === null) return; const s = hour * 3600 + (Date.now() - startAt) / 1000; let h = first; for (const t of inHour) { if (t.ts > s) break; h = t.block; } chain.state.head = h + 2; }, 500);
}
const facts = { chain: "ethereum", token: TOKEN, distributor: S(I.distributor), decimals: 18, from_block: BLOCKS || REALTIME ? first : I.flows_from, token_block: first,
  supply: I.supply, exclude: I.exclude.map(S), exchange: I.exchange.map(S), pools: [], vesting: {}, burn: [],
  names: { [S(I.distributor)]: "Airdrop Contract", [S(I.exchange[0])]: "edgeX Spot Contract" } };
const DOCS = readFileSync(path.join(ROOT, "relay/fixtures/docs/llms-excerpt.txt"), "utf8");
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    if (req.url === "/docs") { res.writeHead(200); res.end(DOCS); return; }
    const r = await chain.fetchImpl("http://stand-in/", { body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(await r.text());
  });
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

const work = path.join(arg("work", os.tmpdir()), `vm-workerd-${PORT}`), RP = PORT + 1;
rmSync(work, { recursive: true, force: true });
mkdirSync(path.join(work, "pipeline/config"), { recursive: true });
cpSync(path.join(ROOT, "relay"), path.join(work, "relay"), { recursive: true });
cpSync(path.join(ROOT, "watch"), path.join(work, "watch"), { recursive: true });
cpSync(path.join(ROOT, "pipeline/config/exchange_addresses.json"), path.join(work, "pipeline/config/exchange_addresses.json"));
const vars = { CHAIN_RPC: { ethereum: [`http://127.0.0.1:${PORT}/a`, `http://127.0.0.1:${PORT}/b`] }, DOCS_URL: `http://127.0.0.1:${PORT}/docs`, TREASURY: "off",
  LAUNCH: facts, LEDGER_DEBUG: "on" };
const args = ["dev", "-c", "relay/wrangler.toml", "-c", "watch/wrangler.toml", "--port", String(RP), "--inspector-port", String(RP + 500), "--persist-to", path.join(work, "persist"),
  ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${typeof v === "string" ? v : JSON.stringify(v)}`])];
const wr = spawn("wrangler", args, { cwd: work, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
let wlog = "";
wr.stdout.on("data", (d) => { wlog += d; }); wr.stderr.on("data", (d) => { wlog += d; });
const stop = () => { try { writeFileSync(path.join(work, "wrangler.log"), wlog.replace(/[0-9a-f]{32}/g, "<MASKED>")); } catch { /* none */ } try { process.kill(-wr.pid, "SIGTERM"); } catch { /* gone */ } };
process.on("exit", stop);
const rel = `http://127.0.0.1:${RP}`;
const cpu = () => {
  let s = 0;
  try {
    for (const p of execFileSync("pgrep", ["-g", String(wr.pid)]).toString().trim().split("\n").filter(Boolean)) {
      const [time, comm] = execFileSync("ps", ["-o", "time=,comm=", "-p", p]).toString().trim().split(/\s+/);
      if (!/workerd/.test(comm || "")) continue;
      const q = time.split(":").map(Number);
      s += q.length === 3 ? q[0] * 3600 + q[1] * 60 + q[2] : q[0] * 60 + q[1];
    }
  } catch { /* gone */ }
  return s;
};
let st = null;
for (let i = 0; i < 90 && !st; i++) { await sleep(1000); try { st = await (await fetch(`${rel}/live/state.json`)).json(); } catch { /* not yet */ } }
if (!st) { say("the relay did not start"); stop(); process.exit(2); }
say(`relay up; reading blocks ${first} to ${last}`);
const c0 = cpu(), w0 = Date.now();
if (REALTIME) {
  startAt = Date.now();
  let t1 = null;
  for (let i = 0; i < 30 && !t1; i++) { try { const x = (await (await fetch(`${rel}/live/state.json`)).json()).src; t1 = x && x.ticks && x.ticks.n ? x.ticks : null; } catch { /* not yet */ } if (!t1) await sleep(1000); }
  t1 = t1 || { n: 0, total_ms: 0 };
  await sleep(REALTIME * 1000);
  const v = await (await fetch(`${rel}/live/debug/ledger`)).json(), src = (await (await fetch(`${rel}/live/state.json`)).json()).src;
  const n = v.transfers, ticks = v.ticks.n - t1.n, used = cpu() - c0;
  const out = { realtime_s: REALTIME, hour: new Date(hour * 3600e3).toISOString().slice(0, 13), transfers: n, ticks, tick_wall: { mean_ms: Math.round(v.ticks.total_ms / v.ticks.n), max_ms: v.ticks.max_ms },
    ledger_share: { last_ms: src.ledger.tick_ms, max_ms: src.ledger.tick_max_ms }, cpu_per_tick_ms: Math.round((used / ticks) * 1000),
    runtime: { per_transfer_written: +(v.stats.rt_written / n).toFixed(2), per_transfer_read: +(v.stats.rt_read / n).toFixed(2), written: v.stats.rt_written, read: v.stats.rt_read } };
  console.log(JSON.stringify(out));
  if (OUT) writeFileSync(OUT, JSON.stringify(out, null, 1));
  stop(); server.close();
  setTimeout(() => process.exit(0), 1500);
  await sleep(1e9);
}
let lastSeen = null;
for (let i = 0; i < 3000; i++) {
  await sleep(2000);
  try { st = await (await fetch(`${rel}/live/state.json`)).json(); } catch { continue; }
  const lg = st.src && st.src.ledger;
  if (lg && lg.block !== lastSeen) { lastSeen = lg.block; if (i % 10 === 0) say(`ledger at ${lg.block} (${lg.transfers} transfers, ${lg.status})`); }
  if (lg && lg.block === last) break;
}
const wall = (Date.now() - w0) / 1000, used = cpu() - c0;
const view = await (await fetch(`${rel}/live/debug/ledger?now=${base.as_of_ts}`)).json();
const s = view.stats, n = view.transfers;
const src = (await (await fetch(`${rel}/live/state.json`)).json()).src || {};
const out = { blocks: [first, last], transfers: n, wall_s: Math.round(wall), cpu_s: +used.toFixed(1), ticks: view.ticks,
  ledger_share: src.ledger ? { last_ms: src.ledger.tick_ms, max_ms: src.ledger.tick_max_ms } : null,
  runtime: { rows_written: s.rt_written, rows_read: s.rt_read, per_transfer_written: +(s.rt_written / n).toFixed(2), per_transfer_read: +(s.rt_read / n).toFixed(2),
    schema_on_wake: s.schema, statements: s.statements }, ledger_own: { rows_written: s.rows_written, rows_read: s.rows_read }, database_mb: +(view.size / 1e6).toFixed(1) };
if (!BLOCKS) out.disagreements = compareView(view, { ...base, forwarders: forwarders(fx, base.block), self: selfMoves(fx, base.block) }, chain.canon);
else out.view = view;
console.log(JSON.stringify(out));
if (OUT) writeFileSync(OUT, JSON.stringify(out, null, 1));
stop(); server.close();
setTimeout(() => process.exit(0), 1500);
