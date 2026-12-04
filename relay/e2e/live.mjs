#!/usr/bin/env node
// A local run against the real public streams: one reader on a relay started with `wrangler dev` (venues and treasury
// real, no stub), counting per minute what arrived: frames, ticker changes, closed bars, treasury transactions and their
// USD, and, from state.json, each venue's messages and each source's requests. Prints one line a minute and a summary.
//
//   node relay/e2e/live.mjs --relay http://127.0.0.1:8791 --minutes 5 [--out <json>]
import { writeFileSync } from "node:fs";
import { StreamReader } from "../reader.js";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const BASE = arg("relay", "http://127.0.0.1:8791"), MINUTES = +arg("minutes", 5), OUT = arg("out", null);
const state = async () => (await fetch(`${BASE}/live/state.json`)).json();
let cur = { frames: 0, tk: 0, bars: 0, tin: 0, tin_usd: 0, tin_transfers: 0, tout: 0, heads: 0 };
const rows = [];
let lastTk = null, lastHeads = null;
const r = new StreamReader({}, {
  event: (k, d) => {
    if (k === "bar") cur.bars++;
    if (k === "tin") { cur.tin++; cur.tin_usd += d.usd; cur.tin_transfers += d.n; }
    if (k === "tout") cur.tout++;
  },
  state: (f, v) => {
    if (f === "tk" && JSON.stringify(v) !== lastTk) { lastTk = JSON.stringify(v); cur.tk++; }
    if (f === "heads" && JSON.stringify(v) !== lastHeads) { lastHeads = JSON.stringify(v); cur.heads++; }
  },
});
const ws = new WebSocket(r.url(BASE.replace(/^http/, "ws") + "/live/stream"));
ws.onmessage = (e) => { cur.frames++; r.frame(e.data); };
await new Promise((res) => { ws.onopen = res; });
let prev = await state();
const msgs = (s) => Object.fromEntries(Object.entries((s.src && s.src.venues) || {}).map(([k, v]) => [k, v.messages]));
const reqs = (s, k) => (s.src && s.src[k] ? s.src[k].requests : 0);
for (let m = 1; m <= MINUTES; m++) {
  await new Promise((res) => setTimeout(res, 60e3));
  const s = await state();
  const venueMsgs = Object.fromEntries(Object.entries(msgs(s)).map(([k, v]) => [k, v - (msgs(prev)[k] || 0)]));
  const row = { minute: m, at: new Date().toISOString().slice(0, 19) + "Z", ...cur, tin_usd: Math.round(cur.tin_usd * 100) / 100, venue_messages: venueMsgs,
    treasury_requests: reqs(s, "treasury") - reqs(prev, "treasury"), price: s.tk && s.tk.price, ref: s.tk && s.tk.ref, volume_24h_usd: s.tk && s.tk.turnover,
    venues: s.tk && s.tk.venues, treasury_head: s.heads && s.heads.treasury && s.heads.treasury.n, ticks: s.src && s.src.ticks };
  rows.push(row);
  console.log(JSON.stringify(row));
  cur = { frames: 0, tk: 0, bars: 0, tin: 0, tin_usd: 0, tin_transfers: 0, tout: 0, heads: 0 };
  prev = s;
}
ws.close();
const end = await state();
const out = { rows, src: end.src, market: end.market, launch: { venues: end.launch.venues, token: end.launch.token }, bars: end.bars.slice(-MINUTES) };
if (OUT) writeFileSync(OUT, JSON.stringify(out, null, 1));
console.log(JSON.stringify({ src: end.src }));
