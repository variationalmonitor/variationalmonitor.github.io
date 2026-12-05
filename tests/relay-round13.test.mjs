// Round 13 (the token-side rehearsal of 5 Dec 2026, deployed 91af126): a share of the distribution above 1 (the stand-in
// paid out more than its counted total: it held tokens before the log's first block) is never sent; the owner is told
// once with the two numbers and what to check; a distributor funded again in tranches after the window opens reads at
// most 100%; and the last ten lines to the owner are in src.alerts. Offline.
import test from "node:test";
import assert from "node:assert/strict";
import { Ledger } from "../relay/ledger.js";
import { sqlStorage } from "./relay-sql.mjs";
import { chain, object, tr, A, DIST, ZERO } from "./relay-audit-kit.mjs";

const ONE = 10n ** 18n, R = Array.from({ length: 6 }, (_, i) => A(0x7001 + i));
const T = (b, i, f, to, n) => ({ block: b, index: i, ts: 1774900000 + b * 12, from: f, to, amount: BigInt(n) * ONE, tx: "0x" + b.toString(16) });
const cfg = { key: "t", decimals: 18, distributor: DIST, flows_from: 20, token_block: 10, holders: true, supply: 1e6, published: [], exclude: [], exchange: [], pools: [], vesting: {}, burn: [] };

test("round 13, item 3: the distributor funded again in tranches after the window opens: its total counts every tranche, the share never above 1", () => {
  const L = new Ledger(sqlStorage(), cfg);
  L.apply({ from: 10, to: 60, ts: 1774900000 + 60 * 12, transfers: [T(10, 0, ZERO, A(0x99), 10000), T(15, 0, A(0x99), DIST, 100), T(25, 0, DIST, R[0], 80),
    T(30, 0, A(0x99), DIST, 300), T(31, 0, DIST, R[1], 250), T(40, 0, A(0x99), DIST, 500), T(41, 0, DIST, R[2], 560)] });
  const g = L.wire().genesis;
  assert.equal(g.tokens, 900, "what it held as the window opened (100) and every tranche after (300, 500)");
  assert.equal(g.claimed, 890);
  assert.ok(g.share <= 1);
});

test("round 13, item 3: a distributor that pays out more than its counted total (it held tokens before the log's first block): the share and the total null, the owner told once with the two numbers and what to check", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  // the log starts at block 30 (token_block and from_block 30): the distributor's 1,000 from block 12 are before it
  const list = [tr(12, 0, ZERO, DIST, 1000), tr(31, 0, ZERO, DIST, 50), tr(32, 0, DIST, R[0], 300), tr(33, 0, DIST, R[1], 200)];
  const o = object(chain(list), { launch: { token_block: 30, from_block: 30, supply: 1e6 } });
  await o.start();
  for (let i = 0; i < 20 && !(o.r.ledger && o.r.ledger.s.cursor === 100); i++) await o.step();
  await o.step(); await o.step();
  const g = o.r.hub.lg.genesis;
  assert.equal(g.claimed, 500);
  assert.equal(g.share, null, "never above 1");
  assert.equal(g.tokens, null, "a total it paid out more than is no total");
  const lines = o.sent.filter((x) => /paid out/.test(x));
  assert.equal(lines.length, 1, "told once");
  assert.match(lines[0], /500/); assert.match(lines[0], /50\b/); assert.match(lines[0], /token_block|first block/);
  assert.ok(o.r.status(Date.now()).ledger.overpaid, "in src.ledger");
});

test("round 13, item 5: the last ten lines to the owner in src.alerts.recent (time, kind, the first 120 characters), nothing secret", async (t) => {
  t.mock.method(console, "log", () => {});
  const o = object(chain([]), {});
  await o.r.ready;
  o.r.cfg.ALERT_CAP = 100;
  for (let i = 0; i < 12; i++) await o.r.alert(`k${i}`, `line ${i} ` + "x".repeat(200), Date.now() + i);
  const rec = o.r.status(Date.now()).alerts.recent;
  assert.equal(rec.length, 10);
  assert.deepEqual(rec.map((x) => x.kind), ["k2", "k3", "k4", "k5", "k6", "k7", "k8", "k9", "k10", "k11"]);
  assert.ok(rec.every((x) => x.text.length <= 120 && typeof x.at === "string"));
});

test("round 13, item 2: lookups split across endpoints give the same kinds, and src.ledger.step says what the ledger's share went on", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const { kindsOf } = await import("../relay/classify.js");
  const contract = (a) => parseInt(a.slice(-2), 16) % 3 === 0;
  const w = chain([], { lie: (i, method, params) => (method === "eth_getCode" && contract(String(params[0])) ? "0x6080604052" : undefined) });
  const addrs = Array.from({ length: 250 }, (_, i) => A(0x30000 + i));
  const one = await kindsOf(w.rpc(), A(0xe0), addrs, 100, { par: 1 }), three = await kindsOf(w.rpc(), A(0xe0), addrs, 100, { par: 3 });
  assert.deepEqual(three, one);
  assert.ok(Object.values(one).some((k) => k.kind === "contract") && Object.values(one).some((k) => k.kind === "wallet"));
  const list = [tr(10, 0, ZERO, DIST, 1e6), ...Array.from({ length: 40 }, (_, i) => tr(30 + i, 0, DIST, A(0x40000 + i), 1))];
  const o = object(chain(list), { launch: { token_block: 10, from_block: 20, supply: 1e6 } });
  await o.start();
  for (let i = 0; i < 10 && !(o.r.ledger && o.r.ledger.s.cursor === 100); i++) await o.step();
  const st = o.r.status(Date.now()).ledger;
  assert.ok(st.step && st.steps, "src.ledger.step and steps");
  for (const k of ["ms", "share", "transfers", "read_ms", "read_req", "lookup_ms", "lookup_req", "addresses", "apply_ms"]) assert.ok(k in st.step, k);
  assert.ok(st.steps.addresses >= 40 && st.steps.lookup_req >= 1, JSON.stringify(st.steps));
});

// Item 6: the rehearsal's false "Binance stopped sending" (05:49:44 UTC, 44 s after the venues opened at 05:49:00). The
// eleven venues in their configured order (src.venues), at most OPENING sockets opening at once as the adapters connect,
// a tick every 2.75 s (the rehearsal's 444 ticks in 20 minutes) or 5 s; every socket closed by the far end after about
// 15 s (the rehearsal: 72 connects a venue in 18.5 minutes) and reconnected 2 s later; each venue's 24-hour volume as in
// the final state (Hyperliquid the largest, Binance second; Hyperliquid joins last).
const ORDER = ["bybit", "binance", "okx", "upbit", "bithumb", "coinbase", "kucoin", "gate", "bitget", "mexc", "hyperliquid"];
const VOL = { bybit: 111456828.81, binance: 144994214.9, okx: 79045962.73, upbit: 8084953.35, bithumb: 4780868.84, coinbase: 112258393.27,
  kucoin: 12620326.29, gate: 54276445.62, bitget: 24717128.67, mexc: 30329293.67, hyperliquid: 192982974.73 };
async function venuesOpen({ seed, tickMs, lifeMs = 15400, minutes = 20, quiet = {} }) {
  const { Relay } = await import("../relay/worker.js");
  const { VenueLink } = await import("../relay/venues.js");
  const { CHAINS } = await import("../relay/chain.js");
  const store = new Map(), sent = [];
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => store.get("alarm") ?? null,
    setAlarm: async (t) => { store.set("alarm", t); }, deleteAlarm: async () => { store.delete("alarm"); } }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const env = { TREASURY: "off", DOCS_SLOW_MS: "86400000", DOCS_URL: "https://docs.example/llms-full.txt",
    CHAIN_RPC: JSON.stringify(Object.fromEntries(Object.keys(CHAINS).map((k) => [k, [`https://${k}.rpc.example`]]))),
    OPS: { get: async () => null }, WATCH: { send: async (text) => { sent.push(text); return true; } } };
  const r = new Relay(ctx, env);
  await r.ready;
  const t0 = Date.parse("2026-12-05T05:49:00Z"), sim = { now: t0 }, pending = [], socks = [];
  r.docsMeta.ok_at = t0;
  let x = seed;
  const rnd = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
  const flush = () => new Promise((res) => setImmediate(res));
  const silent = (k) => quiet[k] !== undefined && sim.now >= t0 + quiet[k];
  for (const k of ORDER) {
    r.market.add(k, k, "HYPEUSDT", "USDT", { sides: true, now: t0 });
    const l = new VenueLink({ key: k, venue: k, symbol: "HYPEUSDT", clock: () => sim.now, fetchImpl: null,
      open: () => new Promise((res, rej) => pending.push({ at: sim.now + (silent(k) ? 10000 : 400 + rnd() * 1600), res, rej, k })),
      onUpdates: (kk, ups, t) => { for (const u of ups) r.market.apply(kk, u, t); }, onState: (kk, up, t) => r.market.setUp(kk, up, t) });
    const legs = k === "okx" ? 2 : 1;
    l.adapter = { legs: () => Array.from({ length: legs }, (_, i) => ({ url: `wss://${k}.example/${i}`, subscribe: [{ op: "subscribe" }], sides: i === 0 })), parse: (d) => JSON.parse(d) };
    r.links.set(k, l);
  }
  let nextTick = t0, turn = 0;
  for (; sim.now <= t0 + minutes * 60e3; sim.now += 100) {
    for (const p of pending.splice(0).filter((p) => (p.at <= sim.now ? true : (pending.push(p), false)))) {
      if (silent(p.k)) { p.rej(new Error(`${p.k}: no answer in 10 s`)); continue; }
      const s = { k: p.k, l: {}, subbed: false, closed: false, next: 0, dies: sim.now + lifeMs * (0.9 + 0.2 * rnd()),
        addEventListener(t, fn) { (this.l[t] ||= []).push(fn); }, send() { if (!this.subbed) { this.subbed = true; this.next = sim.now + 300 + rnd() * 600; } },
        close() { this.closed = true; }, emit(t, e) { for (const fn of this.l[t] || []) fn(e); } };
      socks.push(s); p.res(s);
    }
    await flush();
    for (const s of socks) {
      if (s.closed) continue;
      if (sim.now >= s.dies || silent(s.k)) { s.closed = true; s.emit("close", { code: 1006 }); continue; }
      if (s.subbed && sim.now >= s.next) { s.emit("message", { data: JSON.stringify([{ k: "tick", price: 59.2, vq: VOL[s.k], ts: sim.now }]) }); s.next += 1000; }
    }
    if (sim.now >= nextTick) {
      const links = [...r.links.values()];
      for (let j = 0; j < links.length; j++) { links[(turn + j) % links.length].ensure(sim.now).catch(() => {}); await flush(); }
      turn = (turn + 1) % links.length;
      await r.checkAlerts(sim.now);
      nextTick += tickMs;
    }
  }
  for (const l of r.links.values()) l.stop();
  for (const p of pending.splice(0)) p.rej(new Error("over"));
  await flush(); await flush();
  return { sent: sent.filter((s) => /follows/.test(s)), ref: r.market.summary(sim.now).ref };
}

test("round 13, item 6: the eleven venues joining as on the rehearsal, every socket replaced every ~15 s: nothing about the reference is told while they join, nor when a larger venue's figures arrive", { timeout: 300000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const told = [];
  for (const tickMs of [2750, 5000]) for (const seed of [1, 2, 3, 4, 5, 6]) {
    const { sent, ref } = await venuesOpen({ seed, tickMs });
    assert.equal(ref, "hyperliquid", "the largest holds the reference");
    if (sent.length) told.push(`tick ${tickMs} ms, seed ${seed}: ${sent.join(" | ")}`);
  }
  assert.deepEqual(told, []);
});

test("round 13, item 6: a change of reference is told when the venue that held it went quiet past its bound while it was the largest, naming the venue it follows, \"next largest\" only when it is", { timeout: 300000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  // Hyperliquid, the largest and the reference, goes quiet for good 3 minutes in: told once its figures pass the
  // market's 10-minute bound, Binance being the next largest
  let { sent } = await venuesOpen({ seed: 1, tickMs: 5000, minutes: 16, quiet: { hyperliquid: 3 * 60e3 } });
  assert.deepEqual(sent, ["Hyperliquid stopped sending, so the price now follows Binance, the next largest exchange."]);
  // Binance goes quiet first (not the reference: nothing about the reference), then Hyperliquid: the price follows
  // Coinbase, the largest still sending, not the next largest (Binance's last figures are larger)
  ({ sent } = await venuesOpen({ seed: 2, tickMs: 5000, minutes: 16, quiet: { binance: 2 * 60e3, hyperliquid: 3 * 60e3 } }));
  assert.deepEqual(sent, ["Hyperliquid stopped sending, so the price now follows Coinbase, the largest exchange still sending."]);
});

test("round 13, item 6: src.venues.<venue> says why its sockets closed (the rehearsal's 70 to 73 gaps a venue: one per socket replaced, the cause not kept)", async () => {
  const { VenueLink } = await import("../relay/venues.js");
  let now = 1796449740000;
  const socks = [];
  const l = new VenueLink({ key: "binance", venue: "binance", symbol: "HYPEUSDT", clock: () => now, fetchImpl: null, onUpdates: () => {},
    open: async () => { const s = { l: {}, addEventListener(t, fn) { (this.l[t] ||= []).push(fn); }, send() {}, close() {}, emit(t, e) { for (const fn of this.l[t] || []) fn(e); } }; socks.push(s); return s; } });
  l.adapter = { legs: () => [{ url: "wss://binance.example/0", subscribe: [{}], sides: true }], parse: (d) => JSON.parse(d) };
  await l.ensure(now);
  socks[0].emit("message", { data: JSON.stringify([{ k: "tick", price: 1, vq: 1, ts: now }]) });
  now += 15400;
  socks[0].emit("close", { code: 1006, reason: "" });
  const st = l.status(now);
  assert.equal(st.gaps, 1, "a socket that had sent trades, dropped");
  assert.deepEqual(st.closes, { venue: 1, error: 0, quiet: 0 });
  assert.deepEqual(st.last_close, { at: "2026-12-05T05:49:15Z", by: "venue", code: 1006, reason: "", lived_s: 15 });
  now += 3000; await l.ensure(now);
  now += 91e3; await l.ensure(now);                                   // the second socket sent nothing for 91 s
  assert.equal(l.status(now).closes.quiet, 1);
  assert.equal(l.status(now).last_close.by, "quiet");
});
