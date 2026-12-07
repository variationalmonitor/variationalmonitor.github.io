// relay/worker.js, the Worker in front of the object: /live/stream goes to the one object (only as a WebSocket),
// /live/state.json is the object's snapshot cacheable for two seconds, anything else is 404; the settings a local run
// may override; and watch/worker.js's relayNotice, the Telegram path the relay reaches through its service binding.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { Relay, settings } from "../relay/worker.js";
import { relayNotice } from "../watch/worker.js";
import { CHAINS, TREASURY } from "../relay/chain.js";

function env() {
  const seen = [];
  const stub = { fetch: async (req) => { seen.push(new URL(req.url).pathname); return new Response('{"t":"snap"}', { status: 200 }); } };
  return { seen, RELAY: { idFromName: (n) => { seen.push(`id:${n}`); return n; }, get: () => stub } };
}
const ctx = { waitUntil() {} };

test("only /live/stream and /live/state.json answer; everything else under /live/ and beyond is 404", async () => {
  const e = env();
  for (const path of ["/live/", "/live/other", "/live/state", "/", "/data/meta.json"]) {
    assert.equal((await worker.fetch(new Request(`https://varmonitor.xyz${path}`), e, ctx)).status, 404, path);
  }
  assert.equal((await worker.fetch(new Request("https://varmonitor.xyz/live/stream"), e, ctx)).status, 426, "a stream is a WebSocket");
  assert.deepEqual(e.seen, [], "the object is not woken for any of these");
});

test("a WebSocket on /live/stream goes to the one object, named live; state.json is its snapshot for two seconds", async () => {
  const e = env();
  const up = await worker.fetch(new Request("https://varmonitor.xyz/live/stream?epoch=a&seq=3", { headers: { Upgrade: "websocket" } }), e, ctx);
  assert.equal(up.status, 200);
  const s = await worker.fetch(new Request("https://varmonitor.xyz/live/state.json"), e, ctx);
  assert.equal(s.headers.get("Cache-Control"), "public, max-age=2");
  assert.equal(s.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.equal(await s.text(), '{"t":"snap"}');
  assert.deepEqual(e.seen, ["id:live", "/live/stream", "id:live", "/state"]);
  const post = await worker.fetch(new Request("https://varmonitor.xyz/live/state.json", { method: "POST", body: "{}" }), e, ctx);
  assert.equal(post.status, 404, "no write path");
});

test("the settings: the constants unless a local run overrides them", () => {
  const s = settings({});
  assert.equal(s.TREASURY_MS, 5000, "check the public Treasury every five seconds");
  assert.equal(s.CHAIN_MS, 5000);
  assert.equal(s.IDLE_TICK_MS, 20000);
  assert.equal(s.docsUrl, "https://docs.variational.io/llms-full.txt");
  assert.deepEqual(s.treasury, TREASURY);
  assert.deepEqual(s.chains.arbitrum.rpc, CHAINS.arbitrum.rpc);
  for (const [name, c] of Object.entries(CHAINS)) assert.ok(c.rpc.length >= 2 && c.rpc.every((u) => u.startsWith("https://")), `${name}: two public endpoints at least`);
  const l = settings({ CHAIN_MS: "2000", CHAIN_RPC: '{"arbitrum":["http://127.0.0.1:1/rpc"]}', TREASURY: "off", LAUNCH: '{"venues":[]}', LOOKBACK: "0" });
  assert.equal(l.CHAIN_MS, 2000);
  assert.deepEqual(l.chains.arbitrum.rpc, ["http://127.0.0.1:1/rpc"]);
  assert.equal(l.chains.arbitrum.lookback, 0);
  assert.equal(l.treasury, null);
  assert.deepEqual(l.launchVar, { venues: [] });
});

test("the public Treasury checks every five seconds with no token or exchange connection", async () => {
  const relay = Object.create(Relay.prototype);
  Object.assign(relay, { role: 'live', cfg: settings({}), links: new Map(), next: {} });
  const polls = [];
  relay.pollTreasury = async () => polls.push(now);
  let now = 100000;
  for (let tick = 0; tick < 4; tick++) {
    if (relay.isDue('treasury', now)) await relay.serviceTreasury(now);
    now += relay.period();
  }
  assert.deepEqual(polls, [100000, 105000, 110000, 115000]);
  relay.cfg = settings({ TREASURY: "off" });
  assert.equal(relay.period(), relay.cfg.IDLE_TICK_MS);
});

test("an idle Treasury recovers a slow second verification without slowing healthy polls or a live token reader", async () => {
  const relay = Object.create(Relay.prototype), rpc = {};
  const limits = [];
  const reader = { async poll() { limits.push(this.readMs); return {}; } };
  Object.assign(relay, { role: "live", cfg: settings({}), links: new Map(), next: {}, treasuryRpc: rpc,
    treasury: { rpc, reader, ok: false }, hub: { begin() {} } });
  relay.tickEnd = Date.now() + 3500;
  await relay.pollTreasury();
  await relay.pollTreasury();
  relay.treasury.ok = false;
  relay.token = {};
  await relay.pollTreasury();
  assert.equal(limits[0], 6000);
  assert.ok(limits[1] > 0 && limits[1] <= 3500);
  assert.ok(limits[2] > 0 && limits[2] <= 3500);
});

test("the watch sends the relay's line as it is, capped, and nothing empty", async (t) => {
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => { sent.push(JSON.parse(init.body).text); return new Response("{}", { status: 200 }); });
  const e = { TELEGRAM_BOT_TOKEN: "x", TELEGRAM_CHAT_ID: "1" };
  assert.equal(await relayNotice(e, "varmonitor relay: found"), true);
  assert.equal(await relayNotice(e, "plain"), true);
  assert.equal(await relayNotice(e, "x".repeat(2000)), true);
  assert.equal(await relayNotice(e, "  "), false);
  assert.equal(await relayNotice(e, 42), false);
  assert.deepEqual(sent.slice(0, 2), ["varmonitor relay: found", "varmonitor relay: plain"]);
  assert.equal(sent[2].length, "varmonitor relay: ".length + 600);
  t.mock.method(console, "log", () => {});
  assert.equal(await relayNotice({}, "no secrets"), false, "without the Telegram secrets it is only logged");
});
