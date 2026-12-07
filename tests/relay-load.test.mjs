// The relay on a viral day (spec 49): frames come less often as readers grow, by a stated rule; past a cap a new reader is
// refused cleanly (its page reads the edge-cached snapshot instead); a reader that takes its snapshot from the edge is
// told to (no snapshot built per reader in a reconnect storm) and resumes from its seq without a scan of the ring; the
// snapshot state.json serves is built once per change; each endpoint's requests and failures are counted by kind and
// kept across wakes; a keyed endpoint, given as a secret, is asked first and never shown. No live endpoint is called.
import test from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../relay/hub.js";
import { Relay, settings } from "../relay/worker.js";
import { Rpc, RangeRefused } from "../relay/chain.js";

class Sock { send() {} close() {} }
function fakes(env = {}, sockets = 0) {
  const store = new Map(), list = Array.from({ length: sockets }, () => new Sock());
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => 1, setAlarm: async () => {},
    deleteAlarm: async () => {} }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket(ws) { list.push(ws); }, getWebSockets: () => list };
  return { ctx, store, list, env: { TREASURY: "off", ...env } };
}

test("frames come every 500 ms up to 2,000 readers, 500 ms more for each 2,000 more, at most 5 s; past 20,000 a reader is refused with 503", async () => {
  const f = fakes({}, 0), r = new Relay(f.ctx, f.env);
  await r.ready;
  const at = (n) => { r.readers = n; return r.frameMs(); };
  assert.deepEqual([at(0), at(2000), at(2001), at(4000), at(6001), at(10000), at(50000)], [500, 500, 1000, 1000, 2000, 2500, 5000]);
  r.readers = 20000;
  const no = await r.fetch(new Request("https://relay/live/stream", { headers: { Upgrade: "websocket" } }));
  assert.equal(no.status, 503);
  assert.equal(no.headers.get("Retry-After"), "30");
  assert.equal(r.status(Date.now()).readers.refused, 1);
  assert.deepEqual(r.status(Date.now()).readers, { connected: 20000, frame_ms: 5000, refused: 1, send_ms: 0, send_max_ms: 0 });
  r.readers = 100; r.sendMs = 300;
  assert.equal(r.frameMs(), 1200, "a broadcast that took 300 ms: frames no oftener than every 1.2 s");
});

test("one rule for the first minute: bars and the 24-hour buys and sells start a minute before the launch time", async () => {
  const { Market } = await import("../relay/venues.js");
  const f = fakes({}, 0), r = new Relay(f.ctx, f.env);
  await r.ready;
  const at = Date.parse("2026-12-04T13:02:00Z");
  r.hub.set("launch", { at: "2026-12-04T13:02:00Z" });
  r.market = new Market();
  r.market.add("bybit", "bybit", "HYPEUSDT", "USDT", { sides: true, now: at - 600e3 });
  // each minute: a trade, then the venue's own closed candle for it
  const trade = (ts, side, px = 30) => {
    r.market.apply("bybit", { k: "trade", id: String(ts), ts, px, sz: 10, side, bar: false }, ts);
    const start = Math.floor(ts / 60e3) * 60e3;
    r.market.apply("bybit", { k: "kline", start, o: px, h: px, l: px, c: px, vq: 300, closed: true, ts: start + 59e3 }, start + 59e3);
  };
  r.market.apply("bybit", { k: "tick", price: 30, vq: 1e6, ts: at - 500e3 }, at - 500e3);
  trade(at - 300e3, "sell"); trade(at - 240e3, "sell");                    // the stand-in trading before the launch
  trade(at - 30e3, "buy"); trade(at + 30e3, "buy");
  r.market.apply("bybit", { k: "tick", price: 30, vq: 1e6, ts: at + 125e3 }, at + 125e3);
  r.toHub(at + 125e3, true);
  const bars = r.hub.bars.map((b) => b.start);
  assert.ok(bars.every((s) => s >= at - 60e3), "no bar before the minute before the launch time");
  assert.ok(bars.includes(at - 60e3));
  assert.equal(r.hub.tk.net_24h, 600, "the two buys after the minute before the launch, not the sells before it");
  assert.equal(r.hub.tk.net_from, at - 60e3);
});

test("a reader that reads its snapshot at the edge: told `stale` instead of a snapshot built for it; with that snapshot's seq it resumes", () => {
  const h = new Hub({ epoch: "e9", clock: () => 1 });
  for (let i = 0; i < 5000; i++) h.event("transfer", { block: 100 + i, index: 0, ts: "x", from: "a", to: "b", tokens: 1 });
  h.frames();
  assert.deepEqual(h.greet({ snap: "edge" }).map((x) => JSON.parse(x)), [{ t: "stale", epoch: "e9", seq: 5000 }]);
  assert.deepEqual(h.greet({ snap: "edge", epoch: "old", seq: "3" }).map((x) => JSON.parse(x).t), ["stale"], "an old epoch (a deploy): stale too");
  const snap = JSON.parse(h.state());
  for (let i = 0; i < 3; i++) h.event("transfer", { block: 9000 + i, index: 0, ts: "x", from: "a", to: "b", tokens: 1 });
  const r = h.greet({ snap: "edge", epoch: snap.epoch, seq: String(snap.seq) }).map((x) => JSON.parse(x));
  assert.equal(r[0].t, "resume");
  assert.deepEqual(r[1].ev.map((e) => e[0]), [5001, 5002, 5003], "exactly what it missed");
  // the resume finds its place by arithmetic: the same answer when the ring has lost its oldest
  h.ringMax = 4000; h.event("bar", { start: 1 });
  const r2 = h.greet({ epoch: "e9", seq: "5002" }).map((x) => JSON.parse(x));
  assert.deepEqual(r2[1].ev.map((e) => e[0]), [5003, 5004]);
});

test("state.json is built once per change", () => {
  const h = new Hub({ epoch: "e1", clock: () => 1 });
  h.set("tk", { price: 1 });
  const a = h.state();
  assert.equal(h.state(), a);
  assert.equal(h.stateCache.text, a);
  h.set("tk", { price: 2 });
  assert.notEqual(h.state(), a, "a state change rebuilds it");
  const b = h.state();
  h.event("bar", { start: 5 });
  assert.notEqual(h.state(), b, "and so does an event");
});

test("each endpoint's requests counted by how they ended, kept across a wake; the keyed endpoint first and never shown", async () => {
  const hosts = [];
  const fetchImpl = async (url, init) => {
    const h = new URL(url).host;
    hosts.push(h);
    if (h === "busy.example") return new Response("slow down", { status: 429 });
    if (h === "slow.example") { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; }
    const body = JSON.parse(init.body), one = (b) => ({ jsonrpc: "2.0", id: b.id, result: b.method === "eth_getLogs" ? (h === "lag.example" ? [] : [{ x: 1 }])
      : b.method === "eth_getBlockByNumber" ? { number: "0x10", hash: "0x" + "10".padStart(64, "0"), timestamp: "0x1" } : "0x1" });
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)), { status: 200 });
  };
  const rpc = new Rpc(["https://busy.example", "https://slow.example", "https://lag.example", "https://ok.example"], { fetchImpl });
  await rpc.call("eth_blockNumber", []);
  const empty = await rpc.call("eth_getLogs", [{ toBlock: "0x10" }]);
  assert.deepEqual(empty, []);
  assert.deepEqual(await rpc.askOthers("eth_getLogs", [{ toBlock: "0x10" }]), [{ x: 1 }]);
  const by = rpc.stats.by;
  assert.equal(by["busy.example"].http_429 >= 1, true);
  assert.equal(by["slow.example"].timeout >= 1, true);
  assert.equal(by["lag.example"].empty, 1, "its empty answer was another endpoint's logs");
  assert.equal(rpc.kindOf(new RangeRefused("x")), "range");
  assert.equal(rpc.kindOf(new Error("HTTP 503")), "http_5xx");
  // kept across a wake: saved with the state, restored into the chain's endpoints
  const f = fakes({ CHAIN_KEYED: JSON.stringify({ ethereum: "https://eth.keyed.example/v2/SECRETKEY", nochain: "https://x" }) });
  const r = new Relay(f.ctx, f.env);
  await r.ready;
  assert.equal(r.cfg.chains.ethereum.rpc[0], "https://eth.keyed.example/v2/SECRETKEY", "asked first");
  assert.deepEqual(r.cfg.keyed, ["ethereum"]);
  r.rpcFor("ethereum").stats.by = { "eth.keyed.example": { requests: 3, ok: 3 } };
  await r.save(Date.now());
  const saved = JSON.stringify(f.store.get("state")) + JSON.stringify(r.status(Date.now()));
  assert.ok(!saved.includes("SECRETKEY"), "the key is in no saved state and no status");
  const r2 = new Relay(f.ctx, f.env);
  await r2.ready;
  assert.deepEqual(r2.rpcFor("ethereum").stats.by["eth.keyed.example"], { requests: 3, ok: 3 });
  assert.deepEqual(r2.status(Date.now()).keyed, ["ethereum"]);
  assert.equal(settings({}).chains.ethereum.rpc[0], "https://ethereum-rpc.publicnode.com", "without it, nothing changes");
});
