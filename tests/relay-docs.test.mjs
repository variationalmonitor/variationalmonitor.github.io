// relay/docs.js and the relay's docs round: a copy of Variational's docs without an address (the real $VAR page of
// 2 Dec 2026, relay/fixtures/docs/llms-excerpt.txt) and with one added; an address accepted only once a chain shows a VAR
// ERC-20 there; the owner told once through the watch Worker; a second, different address kept as a conflict and
// never switched to; the operator's facts over the docs'. The relay object runs on fakes: no network, no Cloudflare.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sectionOf, candidates, order, isVar, decide, SECTIONS } from "../relay/docs.js";
import { CHAINS } from "../relay/chain.js";
import { Relay, factsOf } from "../relay/worker.js";
import { recordedChain } from "./relay-stub.mjs";

const DOCS = readFileSync(new URL("../relay/fixtures/docs/llms-excerpt.txt", import.meta.url), "utf8");
const TOKEN = "0x" + "7a".repeat(20), OTHER = "0x" + "7b".repeat(20), NOTVAR = "0x" + "7c".repeat(20);
const withLine = (docs, line) => docs.replace("We intend to use 100% of revenue", `${line}\n\nWe intend to use 100% of revenue`);
const WITH = withLine(DOCS, `* Contract address: [${TOKEN}](https://arbiscan.io/token/${TOKEN})`);

test("the $VAR section as the docs had it on 2 Dec 2026 holds no address; the contracts page's four are elsewhere", () => {
  const sec = sectionOf(DOCS, "$VAR");
  assert.match(sec, /Genesis Distribution \\\[32%\]/);
  assert.ok(!sec.includes("Airdrop Program Terms"), "the section stops at the next page");
  assert.deepEqual(candidates({ $VAR: sec }, CHAINS), []);
  const contracts = candidates({ "Mainnet Contracts": sectionOf(DOCS, "Mainnet Contracts") }, CHAINS);
  assert.equal(contracts.length, 4);
  assert.deepEqual(contracts[0], { address: "0x5e91b40467fb8902c46a7b6cb90482363188d645", chains: ["arbitrum"], section: "Mainnet Contracts",
    line: "* Protocol Treasury: [0x5e91b40467fb8902c46a7b6cb90482363188d645](https://arbiscan.io/address/0x5e91b40467fb8902c46a7b6cb90482363188d645)" });
  assert.equal(sectionOf("nothing here", "$VAR"), null);
  assert.deepEqual(SECTIONS, ["$VAR", "Mainnet Contracts"]);
});

test("an address in the $VAR section, with the chain its explorer link names asked first", () => {
  const [c] = candidates({ $VAR: sectionOf(WITH, "$VAR") }, CHAINS);
  assert.equal(c.address, TOKEN);
  assert.deepEqual(c.chains, ["arbitrum"]);
  assert.equal(order(c, CHAINS)[0], "arbitrum");
  const bare = candidates({ $VAR: `The token: ${TOKEN.toUpperCase().replace("0X", "0x")}` }, CHAINS)[0];
  assert.deepEqual(bare.chains, []);
  assert.equal(bare.address, TOKEN, "lower case");
  assert.deepEqual(order(bare, CHAINS), Object.keys(CHAINS));
});

test("only a contract whose symbol is exactly VAR, with decimals, is the token", () => {
  assert.equal(isVar({ code: true, symbol: "VAR", decimals: 18 }), true);
  assert.equal(isVar({ code: true, symbol: "wVAR", decimals: 18 }), false);
  assert.equal(isVar({ code: false, symbol: "VAR", decimals: 18 }), false);
  assert.equal(isVar({ code: true, symbol: "VAR", decimals: null }), false);
});

test("decide: the first VAR contract is accepted; a second, different one is a conflict, told once, never switched to", () => {
  const at = "2026-12-10T12:00:00Z", url = "https://docs.variational.io/llms-full.txt";
  const a = decide({ token: null, conflicts: [] }, [{ address: TOKEN, chain: "arbitrum", decimals: 18, section: "$VAR", line: "l" }], at, url);
  assert.equal(a.accept.token, TOKEN);
  assert.deepEqual(a.accept.where, { url, section: "$VAR", line: "l", at });
  assert.equal(a.notes.length, 1);
  assert.match(a.notes[0].text, /the \$VAR contract is in Variational's docs, 0x7a7a.* on arbitrum \(ERC-20, symbol VAR, 18 decimals\), found 2026-12-10 12:00 UTC/);
  const facts = { token: TOKEN, chain: "arbitrum", conflicts: [] };
  assert.deepEqual(decide(facts, [{ address: TOKEN, chain: "arbitrum", decimals: 18 }], at, url), { accept: null, conflicts: [], notes: [] });
  const b = decide(facts, [{ address: TOKEN, chain: "arbitrum", decimals: 18 }, { address: OTHER, chain: "arbitrum", decimals: 18, line: "m" }], at, url);
  assert.equal(b.accept, null);
  assert.equal(b.conflicts.length, 1);
  assert.match(b.notes[0].text, /a second \$VAR contract .* 0x7b7b.* beside the one in use, 0x7a7a.*Nothing was switched/);
  assert.deepEqual(decide({ ...facts, conflicts: b.conflicts }, [{ address: OTHER, chain: "arbitrum", decimals: 18 }], at, url).notes, [], "told once");
});

// ---------- the relay object on fakes ----------
// the docs host answers 304 when the request's If-None-Match is its ETag (validators: {etag, last_modified}, sent when set)
function fakes({ docs, kv = {}, sent = [], env: extra = { DOCS_SLOW_MS: "60000" }, validators = {} }) {
  const store = new Map();
  const ctx = {
    storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => store.get("alarm") ?? null, setAlarm: async (t) => { store.set("alarm", t); } },
    blockConcurrencyWhile: (fn) => fn(),
    acceptWebSocket() {}, getWebSockets: () => [],
  };
  const s = (str) => "0x" + (32).toString(16).padStart(64, "0") + str.length.toString(16).padStart(64, "0") + Buffer.from(str).toString("hex").padEnd(64, "0");
  const erc = (sym) => ({ "0x95d89b41": s(sym), "0x313ce567": "0x" + "0".repeat(62) + "12", "0x06fdde03": s(sym) });
  const chain = recordedChain({ logs: [], head: 1000, headTs: 1796346960, code: { [TOKEN]: erc("VAR"), [OTHER]: erc("VAR"), [NOTVAR]: erc("NOT") } });
  const env = {
    DOCS_URL: "https://docs.example/llms-full.txt", TREASURY: "off",
    CHAIN_RPC: JSON.stringify(Object.fromEntries(Object.keys(CHAINS).map((k) => [k, [`https://${k}.rpc.example`]]))),
    OPS: { get: async (k) => (k in kv ? kv[k] : null) },
    WATCH: { send: async (text) => { sent.push(text); return true; } },
    ...extra,
  };
  const state = { docs, reads: 0, bodies: 0, asked: [], validators, rpc: 0 };
  globalThis.fetch = async (url, init) => {
    if (String(url) === env.DOCS_URL) {
      state.reads++;
      const h = new Headers(init && init.headers);
      state.asked.push({ inm: h.get("if-none-match"), ims: h.get("if-modified-since") });
      const v = state.validators, out = {};
      if (v.etag) out.ETag = v.etag;
      if (v.last_modified) out["Last-Modified"] = v.last_modified;
      if (v.etag && h.get("if-none-match") === v.etag) return new Response(null, { status: 304, headers: out });
      state.bodies++;
      return new Response(state.docs, { status: 200, headers: out });
    }
    if (String(url).includes(".rpc.example")) state.rpc++;
    if (String(url).includes(".rpc.example")) return chain(url, init);
    throw new Error(`unexpected fetch ${url}`);
  };
  return { ctx, env, store, state, sent, kv };
}

test("the relay's docs round: nothing without an address; the address once a chain shows VAR; the owner told once; a second address kept apart", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  t.mock.method(console, "log", () => {});
  const f = fakes({ docs: DOCS });
  const relay = new Relay(f.ctx, f.env);
  await relay.ready;
  let now = Date.parse("2026-12-10T12:00:00Z");
  await relay.tick(now);
  assert.equal(relay.hub.launch.token, null);
  assert.equal(relay.docs.status, "read");
  assert.equal(relay.seen.length, 3, "the contracts page's addresses are not VAR ERC-20s (three a minute are checked)");
  assert.deepEqual(f.sent, []);

  f.state.docs = WITH;
  now += 61e3; await relay.tick(now);
  assert.equal(relay.hub.launch.token, TOKEN);
  assert.equal(relay.hub.launch.chain, "arbitrum");
  assert.equal(relay.hub.launch.source.token, "docs");
  assert.equal(relay.hub.launch.found.where.section, "$VAR");
  assert.equal(relay.hub.launch.found.found_at, "2026-12-10T12:01:01Z");
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0], /^varmonitor relay: the \$VAR contract is in Variational's docs, 0x7a7a/);
  assert.ok(relay.token && relay.token.key.startsWith(`arbitrum:${TOKEN}`), "the chain reader starts on it");

  now += 61e3; await relay.tick(now);
  assert.equal(f.sent.length, 1, "told once");

  f.state.docs = withLine(WITH, `* New contract: ${OTHER}`);
  now += 61e3; await relay.tick(now);
  assert.equal(relay.hub.launch.token, TOKEN, "never switched by itself");
  assert.equal(relay.hub.launch.conflicts.length, 1);
  assert.equal(relay.hub.launch.conflicts[0].address, OTHER);
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1], /a second \$VAR contract/);
  now += 61e3; await relay.tick(now);
  assert.equal(f.sent.length, 2, "the conflict is told once");

  // the owner decides: the operator's facts (KV `launch`) win over the docs'
  f.kv.launch = JSON.stringify({ token: OTHER, chain: "arbitrum", at: "2026-12-10T13:00:00Z", venues: [{ venue: "bybit", symbol: "VARUSDT" }] });
  now += 61e3; await relay.tick(now);
  assert.equal(relay.hub.launch.token, OTHER);
  assert.equal(relay.hub.launch.source.token, "operator");
  assert.deepEqual(relay.hub.launch.venues, [{ venue: "bybit", symbol: "VARUSDT" }]);
  assert.equal(relay.links.size, 0, "the venues open ten minutes before `at`, not before");

  // what was found survives a restart
  const again = new Relay(f.ctx, f.env);
  await again.ready;
  assert.equal(again.found.token, TOKEN);
  assert.deepEqual(again.conflicts.map((c) => c.address), [OTHER, TOKEN], "once the owner chose the other, the docs' first address is the one apart");
  assert.ok(again.notified[`found:arbitrum:${TOKEN}`].ok);
});

test("a failed message to the owner is tried again on the next rounds, at most five times", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  t.mock.method(console, "log", () => {});
  const f = fakes({ docs: WITH });
  let tries = 0;
  f.env.WATCH = { send: async () => { tries++; throw new Error("watch unreachable"); } };
  const relay = new Relay(f.ctx, f.env);
  await relay.ready;
  let now = Date.parse("2026-12-10T12:00:00Z");
  await relay.tick(now); now += 61e3;
  assert.equal(tries, 1, "one try a round");
  for (let i = 1; i < 8; i++) { await relay.tick(now); now += 61e3; }
  assert.equal(relay.hub.launch.token, TOKEN, "the address is used whether or not the owner could be told");
  assert.equal(tries, 5);
});

test("the launch facts: the operator's over the docs', venues only for venues with an adapter", () => {
  const found = { token: TOKEN, chain: "arbitrum", decimals: 18 };
  assert.deepEqual(factsOf(null, found).source, { token: "docs" });
  assert.equal(factsOf(null, found).chain, "arbitrum");
  const op = { token: OTHER.toUpperCase().replace("0X", "0x"), chain: "base", venues: [{ venue: "bybit", symbol: "VARUSDT" }, { venue: "nowhere", symbol: "X" }], burn: "0x000000000000000000000000000000000000dEaD" };
  const f = factsOf(op, found);
  assert.equal(f.token, OTHER);
  assert.equal(f.chain, "base");
  assert.deepEqual(f.venues, [{ venue: "bybit", symbol: "VARUSDT" }]);
  assert.deepEqual(f.burn, ["0x000000000000000000000000000000000000dead"]);
  assert.equal(f.decimals, null, "the docs' decimals belong to the docs' token");
});

test("an object that hibernated between alarms keeps its cadences: the docs once a minute, not on every wake", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  t.mock.method(console, "log", () => {});
  const f = fakes({ docs: DOCS });                  // the docs every minute here
  let now = Date.parse("2026-12-10T12:00:00Z");
  for (let i = 0; i < 6; i++) {                     // six 20 s alarms, each on a freshly woken object
    const relay = new Relay(f.ctx, f.env);
    await relay.ready;
    await relay.tick(now);
    now += 20e3;
  }
  assert.equal(f.state.reads, 2, "two minutes, two reads");
  const woken = new Relay(f.ctx, f.env);
  await woken.ready;
  assert.equal(woken.ticks.n, 6, "and its tick count");
});

// ---------- how often, and how cheaply, the docs are read ----------
async function run(f, from, minutes, each = () => {}) {
  const relay = new Relay(f.ctx, f.env);
  await relay.ready;
  const reads = [];
  for (let i = 0; i < minutes; i++) {
    const now = from + i * 60e3, before = f.state.reads;
    each(i, now, relay);
    await relay.tick(now);
    if (f.state.reads > before) reads.push(i);
  }
  return { relay, reads };
}
const gaps = (xs) => xs.slice(1).map((x, i) => x - xs[i]);

test("the docs are asked for conditionally; a 304 changes nothing and costs no check", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  t.mock.method(console, "log", () => {});
  const f = fakes({ docs: DOCS, env: {}, validators: { etag: '"v1"', last_modified: "Wed, 02 Dec 2026 08:00:00 GMT" } });
  const from = Date.parse("2026-12-10T12:00:00Z");
  const { relay, reads } = await run(f, from, 31);
  assert.deepEqual(reads, [0, 10, 20, 30], "every ten minutes without an `at`");
  assert.deepEqual(f.state.asked[0], { inm: null, ims: null });
  assert.deepEqual(f.state.asked[1], { inm: '"v1"', ims: "Wed, 02 Dec 2026 08:00:00 GMT" });
  assert.equal(f.state.bodies, 1, "one copy downloaded, three 304s");
  assert.equal(relay.docs.status, "not modified");
  const rpcAfterFirst = f.state.rpc;
  // the docs change: a new ETag, a full answer, the address read and accepted
  f.state.docs = WITH; f.state.validators = { etag: '"v2"' };
  await relay.tick(from + 40 * 60e3);
  assert.equal(f.state.bodies, 2);
  assert.equal(relay.hub.launch.token, TOKEN);
  assert.equal(relay.docs.validators, "etag");
  assert.ok(f.state.rpc > rpcAfterFirst);
  assert.ok(rpcAfterFirst > 0, "the first copy's addresses were checked once");
});

test("a host that sends no validators: no conditional headers, a hash of the two sections tells a change, then an hour of minute reads", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  t.mock.method(console, "log", () => {});
  const f = fakes({ docs: DOCS, env: {} });
  const from = Date.parse("2026-12-10T12:00:00Z");
  const { relay, reads } = await run(f, from, 120, (i) => {
    if (i === 15) f.state.docs = DOCS.replace("Audit completed", "Audit done").replace("first lines", "first lines!");   // outside the watched sections
    if (i === 25) f.state.docs = withLine(DOCS, "* Contracts will be listed here at TGE.");                               // inside $VAR
  });
  assert.ok(f.state.asked.every((a) => a.inm === null && a.ims === null), "nothing to ask conditionally with");
  assert.equal(relay.docs.validators, "none");
  assert.deepEqual(reads.filter((i) => i <= 30), [0, 10, 20, 30], "the edit outside the sections did not count; the one inside is seen at 30");
  assert.deepEqual(reads.filter((i) => i >= 30 && i < 90), Array.from({ length: 60 }, (_, k) => 30 + k), "every minute for the hour after the change");
  assert.deepEqual(reads.filter((i) => i >= 90), [99, 109, 119], "then every ten minutes again");
  assert.equal(f.state.bodies, f.state.reads, "each read is a whole copy");
});

test("every minute from 24 hours before `at` until a token is accepted; ten minutes with no `at`", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  t.mock.method(console, "log", () => {});
  const at = Date.parse("2026-12-11T12:00:00Z");
  const f = fakes({ docs: DOCS, env: {}, kv: { launch: JSON.stringify({ at: "2026-12-11T12:00:00Z", venues: [] }) } });
  const from = at - 24 * 3600e3 - 40 * 60e3;                     // 24 h 40 min before `at`
  const { relay, reads } = await run(f, from, 140, (i) => { if (i === 100) f.state.docs = WITH; });
  assert.deepEqual(reads.filter((i) => i < 40), [0, 10, 20, 30], "before the last 24 hours: every ten minutes");
  assert.deepEqual(gaps(reads.filter((i) => i >= 40 && i <= 100)), Array(60).fill(1), "from 24 hours before: every minute");
  assert.equal(relay.hub.launch.token, TOKEN, "accepted at minute 100");
  assert.deepEqual(gaps(reads.filter((i) => i >= 100)), Array(39).fill(1), "and its address was a change: every minute for the hour after");
  const later = await run(fakes({ docs: WITH, env: {}, kv: { launch: JSON.stringify({ at: "2026-12-11T12:00:00Z" }) } }), at - 3600e3, 30);
  assert.deepEqual(later.reads, [0, 10, 20], "a token accepted on the first read and no change since: back to ten minutes, `at` or not");
  const none = await run(fakes({ docs: DOCS, env: {} }), at, 30);
  assert.deepEqual(none.reads, [0, 10, 20]);
});
