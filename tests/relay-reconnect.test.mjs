// A restart (a deploy) under 1,000 live readers, on a recorded stream: EDGE's busiest minutes (31 Mar 2026 from 19:10
// UTC: up to 2,921 transfers in 40 s, relay/fixtures/ledger/edge.json.gz) and the Protocol Treasury's recorded payments
// (relay/fixtures/chain/arbitrum-treasury.json, one transaction every 25 s, as the deployed relay sees them), a closed bar
// a minute. The object before saves its state every 30 s (SAVE_MS, venues open), stops 17 s after a save, and the new
// instance starts 3 s later from that state; its readers re-read from their saved cursors at once. Every reader was live
// (its last frame up to 2 s before the stop) and comes back within 5 s, reading /live/state.json (the edge's copy,
// two seconds old at most) and acting on it by the page's own rule (edgePlan, below). Counted: served from the copy,
// resumed by the object from its ring, or a snapshot built for it. Before (3a1aead): a new epoch on every restart.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Hub } from "../relay/hub.js";
import { treasuryEvents, TREASURY } from "../relay/chain.js";
import { loadFixture } from "./relay-ledger-fixture.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---- the page's rule, as site/js/relay.js has it on the page's branch (tge2 at e3d7de5), unchanged ----
const CHAIN = new Set(["transfer", "claim"]), TREASURY_K = new Set(["tin", "tout"]);
const gt = (e, p) => e.block > p.block || (e.block === p.block && e.index > p.index);
const domOf = (kind) => (CHAIN.has(kind) ? "chain" : TREASURY_K.has(kind) ? "treasury" : null);
function edgePlan(reader, doc) {
  const evs = (doc && doc.events) || [], none = { state: false, take: [], resume: null };
  if (!doc || doc.t !== "snap") return none;
  if (reader.epoch && reader.epoch === doc.epoch && Number.isFinite(reader.seq)) {
    const newer = doc.seq >= reader.seq && !(Number.isFinite(reader.ver) && Number.isFinite(doc.ver) && doc.ver < reader.ver);
    if (!newer) return { state: false, take: [], resume: "own" };
    const first = evs.length ? evs[0][0] : doc.seq + 1;
    if (reader.seq >= first - 1) return { state: true, take: evs.filter((e) => e[0] > reader.seq), resume: "edge" };
    return { state: true, take: [], resume: "own" };
  }
  const firsts = {};
  for (const e of evs) { const d = domOf(e[1]); if (d && !firsts[d]) firsts[d] = e[2]; }
  const at = (d, p) => !!p && !!firsts[d] && !gt(firsts[d], p);
  const bars = doc.bars || [], b0 = bars.length ? bars[0].start : null, la = doc.launch && Date.parse(doc.launch.at);
  const ok = {
    chain: at("chain", reader.chain), treasury: at("treasury", reader.treasury),
    bar: b0 === null || (Number.isFinite(reader.lastBar) && reader.lastBar >= b0 - 60000) || (Number.isFinite(la) && b0 <= la - 60000),
  };
  const take = evs.filter((e) => { const d = e[1] === "bar" ? "bar" : domOf(e[1]); return d && ok[d]; });
  return { state: true, take, bars: ok.bar, resume: ok.chain && ok.treasury && ok.bar ? "edge" : null };
}

// ---- the recorded stream ----
function stream() {
  const fx = loadFixture(path.join(HERE, "..", "relay", "fixtures", "ledger", "edge.json.gz"));
  const T0 = Date.parse("2026-03-31T19:10:00Z") / 1000, END = T0 + 360;
  const out = [];
  for (const t of fx.list) if (t.ts >= T0 && t.ts < END) {
    out.push({ at: t.ts * 1000, kind: "transfer", data: { block: t.block, index: t.index, ts: new Date(t.ts * 1000).toISOString().slice(0, 19) + "Z", from: t.from, to: t.to,
      tokens: Number(t.amount) / 1e18, tx: "0x" + createHash("sha256").update(`${t.block}.${t.index}`).digest("hex") } });      // (a hash as random as a real one)
  }
  // the treasury's recorded payments, one transaction every 25 s (their own blocks and indices, in order)
  const tf = JSON.parse(readFileSync(path.join(HERE, "..", "relay", "fixtures", "chain", "arbitrum-treasury.json"), "utf8"));
  const logs = tf.calls[1].res[0].result.map((log) => ({ kind: "in", log, ts: parseInt(log.blockNumber, 16) }));
  const tins = treasuryEvents(logs, TREASURY).filter(([k]) => k === "tin").map(([, e]) => e);
  tins.forEach((e, i) => { const at = (T0 + 5 + i * 25) * 1000; if (at < END * 1000) out.push({ at, kind: "tin", data: { ...e, ts: new Date(at).toISOString().slice(0, 19) + "Z" } }); });
  for (let m = T0 + 60; m <= END; m += 60) out.push({ at: m * 1000, kind: "bar", data: { start: (m - 60) * 1000, o: 1, h: 1, l: 1, c: 1, v: 1, closed: true, ref: "bybit" } });
  out.sort((a, b) => a.at - b.at);
  return { out, T0 };
}

function measure(after) {
  const { out, T0 } = stream();
  let now = 0;
  const clock = () => now;
  const old = new Hub({ clock });
  old.set("launch", { at: "2026-03-31T12:30Z" });
  const SAVE = (T0 + 300) * 1000, STOP = SAVE + 17e3, START = STOP + 3e3;
  let saved = null, i = 0;
  const live = [];                              // what a reader holds after each event: [time, seq, ver, chain, treasury, lastBar]
  let chain = null, treasury = null, lastBar = -Infinity;
  for (; i < out.length && out[i].at <= STOP; i++) {
    const e = out[i];
    if (!saved && e.at > SAVE) { now = SAVE; saved = JSON.parse(JSON.stringify(old.save(1000))); }
    now = e.at;
    old.event(e.kind, e.data);
    if (e.kind === "bar") { lastBar = e.data.start; old.set("bar", e.data); } else if (CHAIN.has(e.kind)) chain = { block: e.data.block, index: e.data.index }; else treasury = { block: e.data.block, index: e.data.index };
    live.push([e.at, old.seq, old.version, chain, treasury, lastBar]);
  }
  const savedAt = SAVE, epoch = old.epoch;
  // the new instance: from the state saved at SAVE; its readers re-read everything after it at once
  now = START;
  const hub = after ? Hub.restore(saved, { clock }, true, { skip: true }) : Hub.restore(saved, { clock }, false);
  let j = out.findIndex((e) => e.at > savedAt);
  const feed = (t) => { now = t; while (j < out.length && out[j].at <= t) { hub.event(out[j].kind, out[j].data); j++; } };
  feed(START + 1000);
  // 1,000 readers, each live up to 2 s before the stop, back between 0 and 5 s after the start
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const readers = Array.from({ length: 1000 }, () => {
    const last = STOP - rnd() * 2000, k = live.findLastIndex((x) => x[0] <= last), x = live[k];
    return { back: START + rnd() * 5000, epoch, seq: x[1], ver: x[2], chain: x[3], treasury: x[4], lastBar: x[5] };
  }).sort((a, b) => a.back - b.back);
  const count = { edge: 0, own: 0, snapshot: 0 }, sizes = [];
  let copy = null, copyAt = -Infinity;
  for (const r of readers) {
    if (r.back > now) feed(Math.max(now, Math.min(r.back, START + 1000 + Math.floor((r.back - START - 1000) / 5000) * 5000)));    // the readers poll every 5 s
    if (r.back - copyAt >= 2000) { now = Math.max(now, r.back); copy = JSON.parse(hub.state()); copyAt = r.back; sizes.push(hub.state().length); }
    const plan = edgePlan(r, copy);
    if (plan.resume === "edge") {
      assert.ok(hub.resume({ epoch: copy.epoch, seq: String(copy.seq), snap: "edge", ver: String(copy.ver) }), "the copy's place resumes");
      count.edge++;
    } else if (plan.resume === "own" && hub.resume({ epoch: r.epoch, seq: String(r.seq), snap: "edge" })) count.own++;
    else {
      // told stale (or no plan): the copy again without an epoch, by place; else a snapshot built for it
      const again = edgePlan({ ...r, epoch: null }, copy);
      if (again.resume === "edge") count.edge++; else count.snapshot++;
    }
  }
  return { count, copyBytes: Math.max(...sizes), copyGzip: gzipSync(Buffer.from(hub.state())).length, events: copy.events.length };
}

test("a deploy under 1,000 live readers: nearly all resume from the edge's copy, none needs a snapshot built", () => {
  const before = measure(false), after = measure(true);
  console.log(`# before (a new epoch on restart): ${JSON.stringify(before)}`);
  console.log(`# after (the epoch kept, seqs skipped, the copy carries what came since the restore): ${JSON.stringify(after)}`);
  assert.ok(before.count.snapshot > 900, "before: most readers needed a snapshot built");
  assert.ok(after.count.edge >= 990, `after: served from the edge: ${JSON.stringify(after.count)}`);
  assert.equal(after.count.snapshot, 0);
});
