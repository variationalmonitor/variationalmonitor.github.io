// Work a deadline cuts (round 4, the class): every call a tick awaits outside the object is made slow in turn, answering
// just inside its bound and just outside it, for ten ticks, at the deployed cadence (5 s) and at the preview's (1 s, idle
// 2 s). The rule the tick holds (relay/worker.js duties()): a bounded step that runs out of time
//   (i)   leaves nothing saying it happened: nothing marked told, recorded, rejected or opened;
//   (ii)  keeps what it finished and resumes there;
//   (iii) starves no other duty: each duty of the tick that is due (the venues' upkeep, the treasury's reader, the
//         token's reader with the ledger's feed, the docs, the hourly checks) has its turn within two ticks, each venue's
//         upkeep and the alerts every tick, whatever any other duty costs;
// and the tick stays inside its period. Twelve calls, two speeds, two cadences: 48 relays, each with its own stand-in
// hosts, run side by side. No network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Relay } from "../relay/worker.js";
import { CHAINS, TRANSFER } from "../relay/chain.js";
import { VenueLink, OPENING } from "../relay/venues.js";
import { sqlStorage } from "./relay-sql.mjs";
import { cfSocket } from "./relay-cf-socket.mjs";

const DOCS = readFileSync(new URL("../relay/fixtures/docs/llms-excerpt.txt", import.meta.url), "utf8");
const A = (n) => "0x" + n.toString(16).padStart(40, "0"), TOKEN = A(0xe0), DIST = A(0xd1), R1 = A(0x71);
const hex = (n) => "0x" + n.toString(16), pad = (a) => "0x" + "0".repeat(24) + a.slice(2);
const amountWord = n => "0x" + n.toString(16).padStart(64, "0");
const CANDIDATES = /0x5e91b40467fb8902c46a7b6cb90482363188d645|0x74bbbb0e7f0bad6938509dd4b556a39a4db1f2cd/i;
const POINTS = ["ops", "docs", "erc20", "decimals", "treasury", "token", "socket", "coinbase", "kucoin", "watch", "check", "code"];
// each call's delay just inside and just outside what the tick allows it (its own bound, or a venue's upkeep's 150 ms
// for the venues' requests, which go on in the background with their own timeouts). In this run every duty is due every
// tick (the tick's own time moves a minute a tick), so each has its share of the tick: the token's reader reads a range
// with three requests one after another (the heads, the logs, an empty list's confirmation), inside is a third of it
const REAL = { ops: [800, 1300], docs: [1000, 4500], erc20: [300, 900], decimals: [700, 1700], treasury: [600, 2700], token: [400, 2700], socket: [100, 2000],
  coinbase: [100, 2000], kucoin: [100, 6000], watch: [300, 2500], check: [700, 1700], code: [500, 1700] };
const PREVIEW = Object.fromEntries(POINTS.map((p) => [p, p === "kucoin" ? [100, 6000] : ["socket", "coinbase"].includes(p) ? [100, 2000] : [150, 900]]));
const CADENCES = { real: { env: { CHAIN_MS: "5000", TICK_MS: "5000", IDLE_TICK_MS: "5000", DOCS_SLOW_MS: "60000" }, delays: REAL },
  preview: { env: { CHAIN_MS: "1000", TICK_MS: "1000", IDLE_TICK_MS: "2000", TREASURY_MS: "2000", DOCS_MS: "2000", DOCS_SLOW_MS: "2000", OPS_MS: "2000", FRAME_MS: "250" }, delays: PREVIEW } };

const rigs = new Map();
let nextId = 1;
const late = (ms, init, make) => new Promise((ok, no) => {
  const x = setTimeout(() => ok(make()), ms);
  if (init && init.signal) init.signal.addEventListener("abort", () => { clearTimeout(x); no(init.signal.reason); });
});
function dispatch(url, init = {}) {
  const u = String(url), m = u.match(/[.\/](?:r|v|docs)(\d+)\.example/);
  const g = m && rigs.get(+m[1]);
  if (!g) throw new Error(`unexpected fetch ${u}`);
  return g.fetch(u, init);
}

function rig(point, speed, cadence) {
  const id = nextId++, delay = CADENCES[cadence].delays[point][speed === "inside" ? 0 : 1];
  const st = sqlStorage(), store = new Map(), sockets = [], seen = { sends: [], bullets: 0, bulletsMax: 0, opening: 0, openingMax: 0, upgrades: 0 };
  const T0 = Date.now(), head = () => 1200 + Math.floor((Date.now() - T0) / 250);
  const slow = (p, init, make) => (point === p ? late(delay, init, make) : make());
  const rpc = (chain, body) => [].concat(body).map(({ id: q, method, params }) => {
    if (method === "eth_getBlockByNumber") { const n = params[0] === "latest" ? head() : parseInt(params[0], 16); return { id: q, result: n > head() ? null : { number: hex(n), timestamp: hex(1796346960 + n), hash: "0x" + n.toString(16).padStart(64, "0") } }; }
    if (method === "eth_getLogs") {
      const f = params[0], a = parseInt(f.fromBlock, 16), b = Math.min(parseInt(f.toBlock, 16), head()), out = [];
      if (chain === "ethereum" && String(f.address).toLowerCase() === TOKEN) for (let k = Math.max(a, 1000); k <= b; k++) {
        out.push({ address: TOKEN, blockNumber: hex(k), logIndex: "0x0", blockHash: "0x" + k.toString(16).padStart(64, "0"), removed: false, blockTimestamp: hex(1796346960 + k),
          transactionHash: "0x" + (k * 7).toString(16).padStart(64, "0"), topics: [TRANSFER, pad(k === 1000 ? A(0) : DIST), pad(k === 1000 ? DIST : A(0x7000 + (k % 40)))], data: amountWord(k === 1000 ? 1e9 : 1) });
      }
      return { id: q, result: out };
    }
    if (method === "eth_getCode") return { id: q, result: "0x" };
    if (method === "eth_call" && params[0].data === "0x313ce567") return { id: q, result: hex(18) };
    if (method === "eth_call") return { id: q, result: "0x" + "0".repeat(64) };
    return { id: q, error: { code: -32601, message: "no such method" } };
  });
  const g = { id, point, speed, cadence, seen, store, st, delay };
  g.fetch = async (u, init) => {
    if (u.includes(`docs${id}.example`)) return slow("docs", init, () => new Response(DOCS));
    if (init.headers && (init.headers.Upgrade || init.headers.upgrade)) {
      seen.upgrades++; seen.opening++; seen.openingMax = Math.max(seen.openingMax, seen.opening);
      // (the socket as Cloudflare gives it: torn down whenever the request's signal aborts, round 14)
      try { return await slow("socket", init, () => ({ status: 101, webSocket: cfSocket(init) })); } finally { seen.opening--; }
    }
    if (u.includes("/stats")) return slow("coinbase", init, () => new Response("{}", { status: 200 }));
    if (u.includes("bullet")) {
      seen.bullets++; seen.bulletsMax = Math.max(seen.bulletsMax, seen.bullets);
      try { return await slow("kucoin", init, () => new Response(JSON.stringify({ data: { token: "t", instanceServers: [{ endpoint: `wss://ku.v${id}.example/endpoint`, pingInterval: 18000 }] } }))); }
      finally { seen.bullets--; }
    }
    const m = u.match(/https:\/\/(\w+)-[ab]\.r\d+\.example/);
    if (m) {
      const body = JSON.parse(init.body), text = init.body, make = () => new Response(JSON.stringify(rpc(m[1], body)));
      if (m[1] === "arbitrum") return slow("treasury", init, make);
      if (m[1] === "ethereum" && text.includes("eth_getLogs")) return slow("token", init, make);
      if (CANDIDATES.test(text)) return slow("erc20", init, make);
      if (text.includes(TOKEN.slice(2)) && text.includes("0x313ce567")) return slow("decimals", init, make);
      if (text.includes("0x70a08231")) return slow("check", init, make);
      if (m[1] === "ethereum" && text.includes("eth_getCode")) return slow("code", init, make);
      return make();
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const kv = { launch: JSON.stringify({ chain: "ethereum", token: TOKEN, distributor: DIST, ...(point === "decimals" ? {} : { decimals: 18 }), from_block: 1000, token_block: 1000, supply: 1e9,
    exclude: [], exchange: [], pools: [], vesting: {}, burn: [], venues: [{ venue: "bybit", symbol: "VARUSDT" }, { venue: "coinbase", symbol: "VAR-USD" }, { venue: "kucoin", symbol: "VAR-USDT" }] }) };
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => 1, setAlarm: async () => {},
    deleteAlarm: async () => {}, delete: async (k) => store.delete(k), sql: st.sql, transactionSync: st.transactionSync },
    blockConcurrencyWhile: (fn) => fn(), acceptWebSocket(w) { sockets.push(w); }, getWebSockets: () => sockets };
  g.env = { ...CADENCES[cadence].env, DOCS_URL: `https://docs${id}.example/llms-full.txt`, LEDGER_LAG_S: "1",
    CHAIN_RPC: JSON.stringify(Object.fromEntries(Object.keys(CHAINS).map((k) => [k, [`https://${k}-a.r${id}.example`, `https://${k}-b.r${id}.example`]]))),
    VENUE_URLS: JSON.stringify({ bybit: `wss://bybit.v${id}.example/ws`, coinbase: `wss://cb.v${id}.example/ws` }),
    VENUE_REST: JSON.stringify({ kucoin: `https://ku.v${id}.example/bullet-public`, coinbase: `https://cb.v${id}.example` }),
    OPS: { get: (k) => (point === "ops" ? late(delay, null, () => (k in kv ? kv[k] : null)) : Promise.resolve(k in kv ? kv[k] : null)) },
    WATCH: { send: (x) => { const s = { at: Date.now(), done: null }; seen.sends.push(s); return late(point === "watch" ? delay : 0, null, () => { s.done = Date.now() - s.at; return true; }); } } };
  g.ctx = ctx;
  rigs.set(id, g);
  return g;
}

async function run(point, speed, cadence) {
  const g = rig(point, speed, cadence), r = new Relay(g.ctx, g.env);
  await r.ready;
  const period = () => r.period(), out = { ticks: [], starvedRun: {}, worstStarved: {}, ensure: {}, alerts: 0, told: 0 };
  const ca = r.checkAlerts.bind(r);
  r.checkAlerts = async (now) => { out.alerts++; return ca(now); };
  const t0 = Date.now();
  for (let k = 0; k < 10; k++) {
    const now = t0 + k * 60e3;                                 // the tick's own time: a minute a tick (the per-minute duties due each tick)
    if (k === 3 && (point === "code" || point === "check")) { r.next.code = 0; r.next.audit = 0; }
    for (const l of r.links.values()) if (!l.counted) { const e = l.ensure.bind(l); l.counted = 0; l.ensure = (n) => { l.counted++; return e(n); }; }
    const ready = r.duties(now).filter((d) => d.ready).map((d) => d.name), before = { ...(r.turns || {}) }, alertsBefore = out.alerts;
    const counts = Object.fromEntries([...r.links].map(([key, l]) => [key, l.counted]));
    const w0 = Date.now(), p = period();
    await r.tick(now);
    out.ticks.push({ ms: Date.now() - w0, period: p });
    for (const name of ready) {
      const ran = (r.turns[name] || 0) > (before[name] || 0);
      out.starvedRun[name] = ran ? 0 : (out.starvedRun[name] || 0) + 1;
      out.worstStarved[name] = Math.max(out.worstStarved[name] || 0, out.starvedRun[name]);
    }
    for (const [key, l] of r.links) if (key in counts && l.counted === counts[key]) out.ensure[key] = (out.ensure[key] || 0) + 1;
    if (out.alerts === alertsBefore) out.noAlerts = (out.noAlerts || 0) + 1;
  }
  out.told = Object.values(r.alerts.open).filter((x) => x.told).length;
  out.alertKeys = Object.keys(r.alerts.sent).length + Object.keys(r.alerts.open).length;
  out.r = r; out.g = g;
  return out;
}

for (const cadence of ["real", "preview"]) {
  test(`work a deadline cuts, at the ${cadence === "real" ? "deployed 5 s" : "preview's 1 s"} cadence: each of 12 calls slow in turn, just inside and just outside its bound, ten ticks: (i) nothing marked that did not happen, (ii) cut work resumes, (iii) every duty has its turn within two ticks, the tick inside its period`, { timeout: 600000 }, async (t) => {
    t.mock.method(console, "log", () => {});
    const real = globalThis.fetch, alive = setInterval(() => {}, 1000);
    globalThis.fetch = dispatch;
    t.after(() => { globalThis.fetch = real; clearInterval(alive); });
    const cases = POINTS.flatMap((p) => ["inside", "outside"].map((s) => [p, s]));
    const began = Date.now(), runs = await Promise.all(cases.map(([p, s]) => run(p, s, cadence)));
    const bad = [];
    runs.forEach((o, i) => {
      const [point, speed] = cases[i], label = `${point} ${speed}`, r = o.r, g = o.g;
      // the tick inside its period
      for (const [k, x] of o.ticks.entries()) if (x.ms > x.period) bad.push(`${label}: tick ${k} took ${x.ms} ms of a ${x.period} ms period`);
      // (iii) every due duty within two ticks; each venue's upkeep and the alerts every tick
      for (const [name, n] of Object.entries(o.worstStarved)) if (n > 1) bad.push(`${label}: ${name} went ${n} ticks without its turn`);
      for (const [key, n] of Object.entries(o.ensure)) bad.push(`${label}: ${key}'s upkeep skipped in ${n} ticks`);
      if (o.noAlerts) bad.push(`${label}: the alerts skipped in ${o.noAlerts} ticks`);
      // (i) and (ii), call by call
      if (point === "watch") {
        const inTime = g.seen.sends.filter((s) => s.done !== null && s.done <= 2000).length;
        // (round 6: a message handed to the watch is told even when it outlasts the wait, since the watch delivers it;
        // round 4 counted it as not gone and it was sent again every tick. Told never exceeds what was handed over, and
        // no alert is handed over twice within its cooldown)
        if (o.told > g.seen.sends.length) bad.push(`${label}: ${o.told} alerts marked told, ${g.seen.sends.length} handed to the watch`);
        if (speed === "outside" && g.seen.sends.length > o.alertKeys) bad.push(`${label}: ${g.seen.sends.length} messages handed over for ${o.alertKeys} alerts`);
        if (speed === "inside" && !o.told && g.seen.sends.length) bad.push(`${label}: sent in time (${inTime}) but nothing marked told`);
      }
      if (point === "erc20" && speed === "outside" && r.seen.length) bad.push(`${label}: ${r.seen.length} addresses recorded as not VAR from checks the bound cut`);
      if (point === "erc20" && speed === "outside" && !Object.values(r.checked).some((c) => c.done)) bad.push(`${label}: nothing kept of the cut checks`);
      if (point === "docs" && speed === "outside" && r.docs.status === "read") bad.push(`${label}: a cut read recorded as read`);
      if (point === "decimals" && speed === "inside" && !r.token) bad.push(`${label}: the token never followed`);
      if (point === "decimals" && speed === "outside" && r.token && !Number.isInteger(r.token.decimals)) bad.push(`${label}: followed without its decimals`);
      if (point === "kucoin" && g.seen.bulletsMax > 1) bad.push(`${label}: ${g.seen.bulletsMax} connect-token requests at once`);
      if (point === "socket" && g.seen.openingMax > OPENING) bad.push(`${label}: ${g.seen.openingMax} sockets opening at once (at most ${OPENING})`);
      // (round 14) a socket that opened stays open: the stand-in tears it down when its request's signal aborts, as
      // Cloudflare does, so a bound left on the open socket would close it here; nothing else closes these
      for (const [key, l] of r.links) if (l.stats.closes.venue + l.stats.closes.error > 0) bad.push(`${label}: ${key}'s socket closed ${l.stats.closes.venue + l.stats.closes.error} times (last: ${JSON.stringify(l.stats.last_close)})`);
      if (point === "code" && speed === "inside" && r.codeMemo) bad.push(`${label}: the hourly code check never finished`);
      if (point === "check" && speed === "outside" && (r.lgc.unverified || 0) > 0) bad.push(`${label}: a cut balance read counted as unverified`);
      // (a logs request slower than the whole of its bound can never finish: only inside is it asked to)
      if (point === "token" && speed === "inside" && !(r.ledger && r.ledger.cursor >= 1000)) bad.push(`${label}: the ledger never applied`);
      if (point === "ops" && speed === "inside" && !r.token) bad.push(`${label}: the operator's facts never read`);
    });
    process.stdout.write(`# tick-slow ${cadence}: the runs lasted ${Math.round((Date.now() - began) / 1e3)} s\n`);
    for (const g of runs.map((o) => o.g)) rigs.delete(g.id);
    assert.deepEqual(bad, []);
  });
}
