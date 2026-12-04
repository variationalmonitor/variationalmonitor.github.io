#!/usr/bin/env node
// The local end-to-end run's readers: two pages on the relay's stream (A stays; B drops at --drop seconds and comes back
// --away seconds later with its place, epoch and sequence), and C, a page that opens late with no base. Each applies the
// frames with relay/reader.js, as a page would. At the end each prints a digest of what it holds (every transfer by
// block and log index, every closed bar, the last ticker), and the run fails unless the digests are identical and the
// transfers equal the recording's.
//
//   node relay/e2e/readers.mjs --relay ws://127.0.0.1:8791/live/stream --clock http://127.0.0.1:9191/clock --replay <file>
//        [--drop 120] [--away 15] [--late 200] [--out <json>]
import crypto from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { StreamReader } from "../reader.js";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const RELAY = arg("relay", "ws://127.0.0.1:8791/live/stream"), CLOCK = arg("clock", "http://127.0.0.1:9191/clock");
const DROP = +arg("drop", 120), AWAY = +arg("away", 15), LATE = +arg("late", 200), OUT = arg("out", null);
const doc = JSON.parse(readFileSync(arg("replay"), "utf8"));
const t0 = Date.now(), el = () => ((Date.now() - t0) / 1000).toFixed(1);
const say = (s) => console.log(`[${el()} s] ${s}`);

function page(name) {
  const p = { name, transfers: [], bars: new Map(), frames: 0, greetings: [], ws: null };
  p.r = new StreamReader({}, {
    event: (kind, d) => {
      if (kind === "transfer") p.transfers.push([d.block, d.index, d.from, d.to, d.tokens]);
      else if (kind === "bar") p.bars.set(d.start, [d.start, d.o, d.h, d.l, d.c, d.v, d.ref]);
    },
  });
  p.open = () => new Promise((resolve) => {
    const url = p.r.url(RELAY);
    const ws = new WebSocket(url);
    p.ws = ws;
    let first = true;
    ws.onmessage = (e) => {
      p.frames++;
      if (first) { first = false; const m = JSON.parse(e.data); p.greetings.push({ at: el(), t: m.t, seq: m.seq, from: m.from, url: url.replace(RELAY, "") }); say(`${name}: ${m.t} (seq ${m.seq}${m.from !== undefined ? `, from ${m.from}` : ""}) via ${url.replace(RELAY, "") || "(no place)"}`); resolve(); }
      p.r.frame(e.data);
    };
    ws.onerror = (e) => say(`${name}: error ${e.message || ""}`);
    ws.onclose = () => { if (p.ws === ws) say(`${name}: closed`); };
  });
  p.drop = () => { const ws = p.ws; p.ws = null; ws.close(); say(`${name}: dropped at seq ${p.r.seq}, chain ${JSON.stringify(p.r.chain)}`); };
  p.digest = () => {
    const tr = p.transfers, bars = [...p.bars.values()].sort((a, b) => a[0] - b[0]);
    const h = (x) => crypto.createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, 16);
    const tk = p.r.state.tk;
    return { transfers: tr.length, tokens: Math.round(tr.reduce((a, x) => a + x[4], 0) * 1e4) / 1e4, transfers_sha: h(tr), bars: bars.length, bars_sha: h(bars),
      tk: tk && { price: tk.price, turnover: tk.turnover, ref: tk.ref, ts: tk.ts }, launch_token: p.r.state.launch && p.r.state.launch.token, seq: p.r.seq, frames: p.frames, greetings: p.greetings };
  };
  return p;
}

const clock = async () => (await fetch(CLOCK)).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const truth = (() => {
  const F = Object.fromEntries(doc.fields.map((f, i) => [f, i]));
  let n = 0, tokens = 0;
  for (const m of doc.minutes) for (const x of m[F.transfers] || []) { n++; tokens += Math.round(x[3] * 1e4) / 1e4; }
  return { transfers: n, tokens: Math.round(tokens * 1e4) / 1e4, minutes: doc.minutes.length };
})();

const A = page("A"), B = page("B");
await A.open(); await B.open();
let C = null, perMinute = [];
const tick = setInterval(async () => {
  try { const c = await clock(); perMinute.push({ at: el(), minute: c.minute, A: A.transfers.length, B: B.transfers.length, A_seq: A.r.seq }); } catch {}
}, 30e3);
await sleep(DROP * 1000);
B.drop();
await sleep(AWAY * 1000);
await B.open();
await sleep(Math.max(0, LATE * 1000 - (Date.now() - t0)));
C = page("C"); await C.open();
// wait for the replay to end and the last blocks and minute to settle
for (;;) {
  const c = await clock();
  if (c.played >= c.minutes && A.transfers.length >= truth.transfers && A.bars.size >= c.minutes) break;
  if (c.minute > c.minutes + 30) { say("the replay ended 30 market minutes ago; stopping"); break; }
  await sleep(2000);
}
await sleep(3000);
clearInterval(tick);
const d = { A: A.digest(), B: B.digest(), C: C.digest(), truth, perMinute };
for (const p of [A, B, C]) p.ws && p.ws.close();
const same = (x, y) => ["transfers", "tokens", "transfers_sha", "bars", "bars_sha"].every((k) => x[k] === y[k]) && JSON.stringify(x.tk) === JSON.stringify(y.tk);
d.verdict = {
  A_equals_B: same(d.A, d.B), A_equals_C: same(d.A, d.C),
  A_equals_recording: d.A.transfers === truth.transfers && Math.abs(d.A.tokens - truth.tokens) < 1e-3 && d.A.bars === truth.minutes,
  B_resumed: d.B.greetings.length === 2 && d.B.greetings[1].t === "resume",
};
console.log(JSON.stringify({ A: { ...d.A, greetings: undefined }, B: { ...d.B, greetings: undefined }, C: { ...d.C, greetings: undefined }, truth, verdict: d.verdict }, null, 1));
if (OUT) writeFileSync(OUT, JSON.stringify(d, null, 1));
process.exit(Object.values(d.verdict).every(Boolean) ? 0 : 1);
