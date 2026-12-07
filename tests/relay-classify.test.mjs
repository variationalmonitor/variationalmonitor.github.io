// What an address is, from the chain (spec 48 step 4, relay/classify.js), through the JSON-RPC stand-in: a wallet (no
// code, or only an EIP-7702 delegation), a DEX pool (token0 or token1 is the token), a vesting contract (start,
// duration, end that agree, and its owner), another contract; an endpoint that fails leaves the range to wait. The
// published exchange addresses for a chain. And in the ledger: a vesting contract whose end passes stops counting as
// locked; the object holds its queued ranges while a lookup fails and applies them, in order, once it answers; the
// hourly re-reading of the largest wallets' code. No live endpoint is called.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import EXCHANGES from "../pipeline/config/exchange_addresses.json" with { type: "json" };
import { kindsOf, kindsMemo, publishedOn, isWallet, SEL, POOL_MANAGER } from "../relay/classify.js";
import { Ledger, ZERO } from "../relay/ledger.js";
import { Rpc, TRANSFER } from "../relay/chain.js";
import { Relay, factsOf } from "../relay/worker.js";
import { recordedChain } from "./relay-stub.mjs";
import { sqlStorage } from "./relay-sql.mjs";
import { chain, object, TOKEN as CHAIN_TOKEN, DIST, tr as transfer } from "./relay-audit-kit.mjs";

const A = (n) => "0x" + String(n).padStart(40, "0");
const TOKEN = A("70ce"), w = (x) => "0x" + BigInt(x).toString(16).padStart(64, "0"), padA = (a) => "0x" + "0".repeat(24) + a.slice(2);
const CODE = {
  [A(2)]: { code: "0xef0100" + "ab".repeat(20) },                                     // a wallet with a delegation
  [A(3)]: { [SEL.token1]: padA(TOKEN), [SEL.token0]: padA(A(99)) },                   // a pool
  [A(4)]: { [SEL.start]: w(1774900000), [SEL.duration]: w(31536000), [SEL.end]: w(1774900000 + 31536000), [SEL.owner]: padA(A(44)) },
  [A(5)]: { [SEL.start]: w(5), [SEL.duration]: w(6), [SEL.end]: w(12) },              // start + duration is not end
  [A(6)]: {},                                                                          // reverts everything
};

test("kindsOf: wallet, delegated wallet, pool, vesting with its owner and end, contract; a failed endpoint throws", async () => {
  const rpc = new Rpc(["https://c.example"], { fetchImpl: recordedChain({ logs: [], head: 1, headTs: 1, code: CODE }) });
  const k = await kindsOf(rpc, TOKEN, [A(1), A(2), A(3), A(4), A(5), A(6)], 4);
  assert.deepEqual(k, { [A(1)]: { kind: "wallet" }, [A(2)]: { kind: "wallet" }, [A(3)]: { kind: "pool" },
    [A(4)]: { kind: "vesting", until: 1774900000 + 31536000, owner: A(44) }, [A(5)]: { kind: "contract" }, [A(6)]: { kind: "contract" } });
  assert.equal(isWallet("0xef0100" + "ab".repeat(20) + "00"), false, "a delegation is exactly 23 bytes");
  const down = new Rpc(["https://d.example"], { fetchImpl: async () => new Response("busy", { status: 503 }) });
  await assert.rejects(kindsOf(down, TOKEN, [A(1)]));
});

test("code width recovery survives a delayed body, a clean RPC width refusal, and a signaled pause", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const fault of ["body", "rpc", "pause"]) {
    const widths = [], memo = kindsMemo(), addresses = [A(1), A(2), A(3), A(4)];
    const rpc = new Rpc(["https://code.example"], { timeoutMs: 20, fetchImpl: async (_, init) => {
      const calls = [].concat(JSON.parse(init.body)); widths.push(calls.length);
      if (calls.length > 2 && fault === "body") return { ok: true, json: () => new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      }) };
      if (calls.length > 2 && fault === "rpc") return Response.json({ jsonrpc: "2.0", id: null,
        error: { code: -32600, message: "too many batch requests, max is 2" } });
      if (calls.length > 2) return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
      return Response.json(calls.map(({ id }) => ({ jsonrpc: "2.0", id, result: "0x" })));
    } });
    // Keep the test event loop open while Node's AbortSignal timer alone is waiting for the response body.
    const timer = setTimeout(() => {}, 1000);
    try { await assert.rejects(kindsOf(rpc, TOKEN, addresses, 100, { memo })); }
    finally { clearTimeout(timer); }
    assert.equal(memo.kind.size, 0);
    if (fault === "pause") {
      await assert.rejects(kindsOf(rpc, TOKEN, addresses, 100, { memo }));
      assert.deepEqual(widths, [4]);
      now += 120001;
    }
    await assert.rejects(kindsOf(rpc, TOKEN, addresses, 100, { memo }));
    assert.equal(memo.kind.size, 2);
    const all = await kindsOf(rpc, TOKEN, addresses, 100, { memo });
    assert.deepEqual(widths, [4, 2, 2]);
    assert.equal(Object.keys(all).length, 4);
    assert.ok(Object.values(all).every(({ kind }) => kind === "wallet"));
  }
});

test("successful narrow code slots recover throughput without adding requests or exceeding a declared limit", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const declared of [false, true]) {
    const widths = [], memo = kindsMemo(), fixed = Array.from({ length: 8 }, (_, i) => A(80 + i));
    const rpc = new Rpc(["https://code.example"], { fetchImpl: async (_, init) => {
      const calls = [].concat(JSON.parse(init.body)); widths.push(calls.length);
      if (widths.length === 1) return declared ? Response.json({ jsonrpc: "2.0", id: null,
        error: { code: -32600, message: "too many batch requests, max is 4" } }) : new Response(null, { status: 429 });
      return Response.json(calls.map(({ id }) => ({ jsonrpc: "2.0", id, result: "0x" })));
    } });
    await assert.rejects(kindsOf(rpc, TOKEN, fixed, 100, { memo }));
    await assert.rejects(kindsOf(rpc, TOKEN, fixed, 100, { memo }));
    assert.equal(Object.keys(await kindsOf(rpc, TOKEN, fixed, 100, { memo })).length, 8);
    const added = Array.from({ length: 8 }, (_, i) => A(100 + i));
    await assert.rejects(kindsOf(rpc, TOKEN, added, 100, { memo }));
    assert.deepEqual(widths, [8, 4, 4, declared ? 4 : 6]);
    now += 60001;
    const fresh = Array.from({ length: 8 }, (_, i) => A(120 + i));
    if (declared) await assert.rejects(kindsOf(rpc, TOKEN, fresh, 100, { memo }));
    else await kindsOf(rpc, TOKEN, fresh, 100, { memo });
    assert.equal(widths.at(-1), declared ? 4 : 8, "soft width expiry retains an explicit upper bound");
  }
});

test("an advertised code batch cap survives a relay wake and a wide range without soft adaptation", async t => {
  let now = Date.now(), host;
  t.mock.method(Date, "now", () => now);
  const w = chain([]);
  const calls = [];
  w.rpc = () => new Rpc([host], { fetchImpl: async (_, init) => {
    const body = [].concat(JSON.parse(init.body));
    calls.push(body.length);
    if (body.length > 2) return Response.json({ jsonrpc: "2.0", id: null,
      error: { code: -32600, message: "too many batch requests, max is 2" } });
    return Response.json(body.map(({ id }) => ({ jsonrpc: "2.0", id, result: "0x" })));
  } });
  const o = object(w);
  t.after(() => o.st.db.close());
  host = o.r.cfg.chains.arbitrum.rpc[0];
  const first = await o.start();
  const addresses = [A(81), A(82), A(83), A(84)];
  await assert.rejects(kindsOf(first.token.rpc, TOKEN, addresses, 100, { adaptCode: false }));
  assert.equal(first.saveDue, true);
  await first.save(now);
  now += 120000;
  const next = await o.again().start(), memo = kindsMemo();
  await assert.rejects(kindsOf(next.token.rpc, TOKEN, addresses, 100, { adaptCode: false, memo }));
  assert.equal(Object.keys(await kindsOf(next.token.rpc, TOKEN, addresses, 100, { adaptCode: false, memo })).length, 4);
  assert.deepEqual(calls, [4, 2, 2]);
});

test("large parallel lookups pace shared sources that asked for a retry delay", async t => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const memo = kindsMemo(), attempts = [], addresses = Array.from({ length: 60 }, (_, i) => A(100 + i));
  let throttled = true;
  const rpc = new Rpc(["https://a.example/first", "https://a.example/alias", "https://b.example"], { fetchImpl: async (url, init) => {
    const calls = [].concat(JSON.parse(init.body));
    attempts.push({ source: new URL(url).hostname, width: calls.length });
    assert.ok(calls.every(c => c.method === "eth_getCode" && c.params[1] === "latest"));
    if (throttled) return new Response(null, { status: 429, headers: { "Retry-After": "2" } });
    return Response.json(calls.map(({ id, params }) => ({ id, result: params[0] === addresses[0] ? CODE[A(2)].code : "0x" })));
  } });
  rpc.alive = [0, 2, 1];
  const run = () => kindsOf(rpc, TOKEN, addresses, 24, { deadline: Date.now() + 1000, memo, par: 2 });
  await assert.rejects(run(), /HTTP 429/);
  assert.deepEqual(attempts, [{ source: "a.example", width: 24 }, { source: "b.example", width: 24 }]);
  assert.equal(memo.kind.size, 0);
  attempts.length = 0;
  now += 2001;
  throttled = false;
  // Both lanes now want the same provider because the first lane is retrying there.
  memo.retry.clear();
  for (const a of addresses.slice(0, 30)) memo.retry.set(a, { peers: [2, 0] });

  await assert.rejects(run(), /classification calls remain unresolved/);
  assert.deepEqual(attempts, [{ source: "b.example", width: 5 }], "two parallel lanes picked the same source");
  assert.equal(memo.kind.size, 5);
  assert.deepEqual(memo.kind.get(addresses[0]), { kind: "wallet" }, "delegation code remains wallet evidence");
  for (let i = 0; i < 12 && memo.kind.size < addresses.length; i++) {
    await run().catch(error => assert.match(error.message, /classification calls remain unresolved/));
  }
  const all = await run();
  assert.equal(Object.keys(all).length, addresses.length);
  assert.ok(Object.values(all).every(({ kind }) => kind === "wallet"));
});

test("dependent code and selector batches narrow in whole canonical address bundles", async t => {
  let now = Date.now(), height = 1;
  t.mock.method(Date, "now", () => now);
  const attempts = [], memo = kindsMemo(), addresses = [A(3), A(4), A(6)];
  const rpc = new Rpc(["https://code.example"], { fetchImpl: (url, init) => {
    const calls = [].concat(JSON.parse(init.body));
    if (calls.some(c => c.method === "eth_call")) {
      attempts.push(calls.length);
      assert.ok(calls.every(c => c.params[1].blockHash === w(height) && c.params[1].requireCanonical));
      if (calls.length > 7) return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
    }
    return recordedChain({ logs: [], head: height, headTs: height, code: CODE })(url, init);
  } });
  const run = () => kindsOf(rpc, TOKEN, addresses, 100, { memo });
  await assert.rejects(run(), /HTTP 429/);
  await assert.rejects(run(), /classification/);
  assert.equal(memo.kind.size, 0);
  assert.deepEqual(attempts, [21], "a provider cooldown stops further reads from that host");
  now += 120001;
  for (height = 2; height < 4; height++) await assert.rejects(run(), /classification/);
  assert.deepEqual(await run(), { [A(3)]: { kind: "pool" }, [A(4)]: { kind: "vesting", until: 1806436000, owner: A(44) },
    [A(6)]: { kind: "contract" } });
  assert.deepEqual(attempts, [21, 7, 7, 7]);
});

test("the published exchange addresses: the reader's, for the token's chain", () => {
  const fx = JSON.parse(gunzipSync(readFileSync(new URL("../relay/fixtures/ledger/edge.json.gz", import.meta.url))).toString());
  const short = (a) => "0x" + a.slice(2, 8) + "0".repeat(28) + a.slice(-6);
  assert.deepEqual(publishedOn(EXCHANGES, "ethereum").map(short), fx.inputs.published, "the addresses the reader classified EDGE with (17,690 since Binance's and OKX's archives, 5 Dec 2026)");
  for (const a of publishedOn(EXCHANGES, "ethereum")) assert.match(a, /^0x[0-9a-f]{40}$/);
  assert.deepEqual(publishedOn({ exchanges: { X: { addresses: [{ chain: "base", address: A(7), source: "https://x.example/por.csv" },
    { chain: "base", address: A(8), source: "a forum post" }] } } }, "base"), [A(7)], "only with the exchange's own https source");
  assert.equal(POOL_MANAGER.ethereum, "0x000000000004444c5dc75cb358380d2e3de08a90");
});

const ONE = 10n ** 18n;
const tr = (block, ts, from, to, tokens) => ({ block, index: 0, ts, from, to, amount: BigInt(tokens) * ONE, tx: null });

test("a per-selector HTTP 200 throttle cannot book a DEX transfer as moved elsewhere", async () => {
  const pool = A(3), origin = A(44), distributor = A("d1"), wallet = A(1), generic = A(6);
  const honest = recordedChain({ logs: [], head: 1, headTs: 1, code: CODE });
  const requests = [], memo = kindsMemo();
  let throttled = true;
  const rpc = new Rpc(["https://c.example"], { fetchImpl: async (url, init) => {
    const calls = JSON.parse(init.body), fixture = await (await honest(url, init)).json();
    const out = [].concat(fixture).map((r, i) => {
      const call = [].concat(calls)[i];
      if (call.method !== "eth_call" || call.params[0].to !== pool) return r;
      const selector = call.params[0].data;
      requests.push(selector);
      return throttled && selector === SEL.token1 ? { id: r.id, error: { code: -32005, message: "rate limit exceeded" } } : r;
    });
    return new Response(JSON.stringify(Array.isArray(fixture) ? out : out[0]));
  } });
  const st = sqlStorage(), L = new Ledger(st, { key: "v", decimals: 18, distributor, flows_from: 0, supply: 1000 });
  try {
    L.apply({ from: 1, to: 1, ts: 1774900000, transfers: [tr(1, 1774900000, ZERO, distributor, 100)] });
    L.apply({ from: 2, to: 2, ts: 1774900100, transfers: [tr(2, 1774900100, distributor, origin, 100)] });
    await assert.rejects(kindsOf(rpc, TOKEN, [pool, wallet, generic], 100, { memo }), /classification/);
    assert.equal(memo.kind.has(pool), false);
    assert.deepEqual(memo.kind.get(wallet), { kind: "wallet" });
    assert.deepEqual(memo.kind.get(generic), { kind: "contract" }, "other addresses with genuine reverts still complete");
    assert.equal(L.cursor, 2);
    assert.equal(L.exact().did[3].tokens, 0);
    throttled = false;
    requests.length = 0;
    const kinds = await kindsOf(rpc, TOKEN, [pool], 100, { memo });
    assert.deepEqual(requests, Object.values(SEL), "incomplete addresses are resolved against a fresh pinned block");
    assert.deepEqual(kinds, { [pool]: { kind: "pool" } });
    const range = { from: 3, to: 3, ts: 1774900200, transfers: [tr(3, 1774900200, origin, pool, 60)], kinds };
    L.apply(range); L.apply(range);
    assert.deepEqual(L.exact().did.map((r) => r.tokens), [40, 0, 0, 60, 0]);
    assert.equal(st.db.prepare("SELECT kind FROM lg_kind WHERE a = ?").get(pool).kind, "pool");
  } finally { st.db.close(); }
});

test("a transient vesting owner response stays unknown until all dependent probes share a fresh anchor", async () => {
  const vesting = A(4), memo = kindsMemo(), requested = [];
  const honest = recordedChain({ logs: [], head: 1, headTs: 1, code: CODE });
  let withheld = true;
  const rpc = new Rpc(["https://c.example"], { fetchImpl: async (url, init) => {
    const calls = JSON.parse(init.body), fixture = await (await honest(url, init)).json();
    const selectors = [].concat(calls).map(c => c.method === "eth_call" ? c.params[0].data : null);
    requested.push(...selectors.filter(Boolean));
    if (withheld && selectors.includes(SEL.owner)) {
      return new Response(JSON.stringify([].concat(fixture).map((r, i) => selectors[i] === SEL.owner ? { id: r.id, result: null } : r)));
    }
    return new Response(JSON.stringify(fixture));
  } });
  await assert.rejects(kindsOf(rpc, TOKEN, [vesting], 100, { memo }), /classification/);
  assert.equal(memo.kind.has(vesting), false);
  withheld = false;
  requested.length = 0;
  const kinds = await kindsOf(rpc, TOKEN, [vesting], 100, { memo });
  assert.deepEqual(requested, Object.values(SEL));
  assert.deepEqual(kinds[vesting], { kind: "vesting", until: 1774900000 + 31536000, owner: A(44) });
});

test("an omitted getCode member cannot erase good addresses or a definitive pool match", async () => {
  const pool = A(3), missing = A(1), wallet = A(8), memo = kindsMemo(), codeReads = [];
  const honest = recordedChain({ logs: [], head: 1, headTs: 1, code: CODE });
  let omit = true;
  const rpc = new Rpc(["https://c.example"], { fetchImpl: async (url, init) => {
    const req = JSON.parse(init.body), calls = [].concat(req), fixture = await (await honest(url, init)).json();
    const values = [].concat(fixture).flatMap((result, i) => {
      const { method, params } = calls[i];
      if (method === "eth_getCode" && params[1] === "latest") {
        codeReads.push(params[0]);
        if (omit && params[0] === missing) return [];
      } else if (method === "eth_call" && params[0].to === pool && params[0].data === SEL.end) {
        return [{ id: result.id, error: { code: -32603, message: "upstream request timed out" } }];
      }
      return [result];
    });
    return new Response(JSON.stringify(Array.isArray(req) ? values : values[0]));
  } });
  await assert.rejects(kindsOf(rpc, TOKEN, [missing, wallet, pool], 100, { memo }), /classification/);
  assert.equal(memo.kind.has(missing), false);
  assert.deepEqual(memo.kind.get(wallet), { kind: "wallet" });
  assert.deepEqual(memo.kind.get(pool), { kind: "pool" }, "a positive token match settles the pool regardless of a vesting probe");
  omit = false;
  codeReads.length = 0;
  await kindsOf(rpc, TOKEN, [missing, wallet, pool], 100, { memo });
  assert.deepEqual(codeReads, [missing]);
  assert.deepEqual(memo.kind.get(missing), { kind: "wallet" });
});

test("an incomplete group rotates through distinct configured peers despite fresh headers and a first hint", async () => {
  const pool = A(3), generic = A(6), wallet = A(1), memo = kindsMemo(), attempts = [];
  const honest = recordedChain({ logs: [], head: 2, headTs: 2, code: CODE });
  const rpc = new Rpc(["https://a.example/first", "https://a.example/alias", "https://b.example", "https://c.example"], {
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body), calls = [].concat(body), host = new URL(url).hostname;
      if (!calls.some(c => c.method === "eth_call")) return honest(url, init);
      const fixture = await (await honest(url, init)).json();
      if (calls.some(c => c.params[0] === pool || c.params[0]?.to === pool)) attempts.push(host);
      assert.equal(new Set(calls.map(c => JSON.stringify(c.params[1]))).size, 1);
      assert.equal(calls[0].params[1].requireCanonical, true);
      const replies = fixture.flatMap((r, i) => {
        const c = calls[i];
        if (host === "b.example") {
          if (c.method === "eth_call" && c.params[0].data === SEL.token1) {
            return [{ id: c.id, result: padA(TOKEN) }, { id: c.id, result: "0x" }];
          }
          return [{ id: c.id + 100, result: "0x" }];
        }
        if (host === "a.example" && c.method === "eth_call" && c.params[0].to === pool) {
          return [{ id: c.id, error: { code: -32602, message: "unsupported block identifier" } }];
        }
        return [r];
      });
      return new Response(JSON.stringify(replies));
    }
  });
  const run = () => kindsOf(rpc, TOKEN, [pool, generic, wallet], 100, { memo, first: 0, par: 2, blockHash: w(1) });
  await assert.rejects(run(), /classification/);
  assert.deepEqual(memo.kind.get(generic), { kind: "contract" });
  assert.deepEqual(memo.kind.get(wallet), { kind: "wallet" });
  assert.deepEqual(attempts, ["a.example"]);
  await assert.rejects(run(), /classification/);
  assert.equal(rpc.at, 0, "a healthy header can still re-elect the former peer for ordinary reads");
  assert.deepEqual(attempts, ["a.example", "b.example"]);
  assert.deepEqual(await run(), { [pool]: { kind: "pool" }, [generic]: { kind: "contract" }, [wallet]: { kind: "wallet" } });
  assert.deepEqual(attempts, ["a.example", "b.example", "c.example"]);
});

test("a selector Retry-After pauses its host and alias without retrying a failed peer in the same round", async (t) => {
  t.mock.method(Date, "now", () => 1000);
  const pool = A(3), memo = kindsMemo(), attempts = [];
  const honest = recordedChain({ logs: [], head: 2, headTs: 2, code: CODE });
  let recovered = false;
  const rpc = new Rpc(["https://a.example", "https://b.example/live", "https://b.example/other"], {
    fetchImpl: async (url, init) => {
      const calls = [].concat(JSON.parse(init.body));
      if (!calls.some(c => c.method === "eth_call")) return honest(url, init);
      const host = new URL(url).hostname;
      attempts.push(host);
      if (host === "b.example") {
        if (recovered) return honest(url, init);
        return new Response("busy", { status: 429, headers: { "Retry-After": "7" } });
      }
      return new Response(JSON.stringify(calls.map(c => c.method === "eth_getCode" ? { id: c.id, result: "0x6080" } : { id: c.id })));
    }
  });
  const run = () => kindsOf(rpc, TOKEN, [pool], 100, { memo, first: 1 });
  await assert.rejects(run(), /classification/);
  assert.deepEqual(attempts, ["b.example"], "an HTTP failure only issues one classified request in this feed");
  await assert.rejects(run(), /classification/);
  await assert.rejects(run(), /classification/);
  assert.deepEqual(attempts, ["b.example", "a.example", "a.example"]);
  assert.equal(rpc.paused(1), true);
  assert.equal(rpc.paused(2), true);
  assert.equal(memo.kind.has(pool), false);
  recovered = true;
  Date.now.mock.mockImplementation(() => 8000);
  assert.deepEqual(await run(), { [pool]: { kind: "pool" } });
  assert.deepEqual(attempts, ["b.example", "a.example", "a.example", "b.example"]);
});

test("eligible peers keep rotating while an untried peer is paused", async (t) => {
  t.mock.method(Date, "now", () => 1000);
  const pool = A(3), memo = kindsMemo(), attempts = [];
  const honest = recordedChain({ logs: [], head: 2, headTs: 2, code: CODE });
  let recovered = false;
  const rpc = new Rpc(["https://a.example", "https://b.example", "https://c.example"], {
    fetchImpl: async (url, init) => {
      const calls = [].concat(JSON.parse(init.body)), host = new URL(url).hostname;
      if (!calls.some(c => c.method === "eth_call")) return honest(url, init);
      attempts.push(host);
      if (host === "b.example") return new Response("down", { status: 503 });
      if (recovered) return honest(url, init);
      return new Response(JSON.stringify(calls.map(c => c.method === "eth_getCode" ? { id: c.id, result: "0x6080" } : { id: c.id })));
    }
  });
  rpc.noteHttp(2, new Response("busy", { status: 429, headers: { "Retry-After": "45" } }));
  const run = (m = memo) => kindsOf(rpc, TOKEN, [pool], 100, { memo: m, first: 0 });
  await assert.rejects(run(), /classification/);
  await assert.rejects(run(), /classification/);
  recovered = true;
  assert.deepEqual(await run(), { [pool]: { kind: "pool" } });
  assert.deepEqual(attempts, ["a.example", "b.example", "a.example"], "the paused host does not block healthy peers");
  recovered = false;
  const next = kindsMemo();
  await assert.rejects(run(next), /classification/);
  await assert.rejects(run(next), /classification/);
  await assert.rejects(run(next), /classification/);
  Date.now.mock.mockImplementation(() => 46000);
  recovered = true;
  assert.deepEqual(await run(next), { [pool]: { kind: "pool" } });
  assert.deepEqual(attempts.slice(3), ["a.example", "b.example", "a.example", "c.example"], "first retry uses the formerly paused peer");
});

test("the relay keeps an incomplete payout block out of SQLite until another peer proves its pool", async (t) => {
  t.mock.method(console, "log", () => {});
  const recipient = A(44), pool = A(3);
  const w = chain([transfer(10, 0, ZERO, DIST, 100), transfer(10, 1, DIST, recipient, 100),
    transfer(11, 0, recipient, pool, 60)], { head: 210 });
  const rpc = w.rpc(), fetchImpl = rpc.fetchImpl, attempts = [];
  w.rpc = () => rpc;
  rpc.fetchImpl = async (url, init) => {
    const req = JSON.parse(init.body), calls = [].concat(req), host = new URL(url).hostname;
    const fixture = await (await fetchImpl(url, init)).json();
    if (calls.some(c => c.method === "eth_call")) attempts.push(host);
    const out = [].concat(fixture).map((r, i) => {
      const c = calls[i];
      if (c.method === "eth_getCode" && c.params[0] === pool) return { id: c.id, result: "0x6080" };
      if (c.method !== "eth_call" || c.params[0].to !== pool) return r;
      if (host === "e2.example") return { id: c.id, error: { code: -32602, message: "unsupported block identifier" } };
      if (c.params[0].data === SEL.token0) return { id: c.id, result: padA(CHAIN_TOKEN) };
      return r;
    });
    return new Response(JSON.stringify(Array.isArray(req) ? out : out[0]));
  };
  const o = object(w, { launch: { token_block: 10, from_block: 10 } });
  const r = await o.start();
  t.after(() => o.st.db.close());
  r.token.reader.next = 211;
  await r.feedLedger();
  assert.deepEqual(attempts, ["e2.example"]);
  assert.equal(r.ledger.cursor, 10);
  assert.equal(r.ledger.exact().transfers, 2);
  assert.deepEqual(r.ledger.exact().did.map(x => x.tokens), [100, 0, 0, 0, 0]);
  assert.equal(o.st.db.prepare("SELECT kind FROM lg_kind WHERE a = ?").get(pool), undefined);
  rpc.at = 2;
  await r.feedLedger();
  assert.deepEqual(attempts, ["e2.example", "e0.example"]);
  assert.equal(r.ledger.cursor, 210);
  assert.equal(r.ledger.exact().transfers, 3);
  assert.deepEqual(r.ledger.exact().did.map(x => x.tokens), [40, 0, 0, 60, 0]);
  assert.equal(o.st.db.prepare("SELECT kind FROM lg_kind WHERE a = ?").get(pool).kind, "pool");
  await r.feedLedger();
  assert.equal(r.ledger.exact().transfers, 3);
  assert.deepEqual(attempts, ["e2.example", "e0.example"]);
});

test("hourly code proof is reused only against the same canonical hash and provider", async () => {
  let height = 1;
  const pool = A(3), memo = kindsMemo(), attempts = [];
  const rpc = new Rpc(["https://a.example", "https://b.example"], {
    fetchImpl: async (url, init) => {
      const req = JSON.parse(init.body), calls = [].concat(req), host = new URL(url).hostname;
      if (calls.some(c => c.method === "eth_getCode" || c.method === "eth_call")) {
        assert.deepEqual(calls.map(c => c.params[1]), calls.map(() => ({ blockHash: w(height), requireCanonical: true })));
        attempts.push([host, height, calls.map(c => c.method)]);
      }
      const fixture = await (await recordedChain({ logs: [], head: height, headTs: height, code: CODE })(url, init)).json();
      const out = [].concat(fixture).map((r, i) => {
        if (host === "a.example" && calls[i].method === "eth_call") return { id: r.id, error: { code: -32005, message: "rate limit exceeded" } };
        if (host === "b.example" && calls[i].method === "eth_getCode") return { id: r.id, result: "0x" };
        return r;
      });
      return new Response(JSON.stringify(Array.isArray(req) ? out : out[0]));
    }
  });
  const run = () => kindsOf(rpc, TOKEN, [pool], 100, { memo, pinInitialCode: true });
  await assert.rejects(run(), /classification/);
  assert.deepEqual(attempts, [["a.example", 1, ["eth_getCode"]], ["a.example", 1, Array(6).fill("eth_call")]]);
  height = 2;
  assert.deepEqual(await run(), { [pool]: { kind: "wallet" } });
  assert.deepEqual(attempts[2], ["b.example", 2, ["eth_getCode", ...Array(6).fill("eth_call")]]);
});

test("an infrastructure claim or malformed error message is never an EVM revert", async () => {
  const address = A(6), honest = recordedChain({ logs: [], head: 1, headTs: 1, code: CODE });
  for (const error of [
    { code: -32005, message: ["execution reverted"] },
    { code: 3, message: { upstream: "unavailable" } },
    { code: -32005, message: "execution reverted: rate limit exceeded" },
    { code: -32603, message: "execution reverted: internal server error" },
  ]) {
    const memo = kindsMemo();
    const rpc = new Rpc(["https://c.example"], { fetchImpl: (url, init) => {
      const calls = JSON.parse(init.body);
      if (![].concat(calls).some(c => c.method === "eth_call")) return honest(url, init);
      return new Response(JSON.stringify([].concat(calls).map(c => c.method === "eth_call" ? { id: c.id, error } : { id: c.id, result: "0x6080" })));
    } });
    await assert.rejects(kindsOf(rpc, TOKEN, [address], 100, { memo }), /classification/);
    assert.equal(memo.kind.has(address), false);
  }
});

test("a malformed primitive error cannot validate empty wallet code", async () => {
  const address = A(1);
  for (const error of [false, 0, "", null]) {
    const memo = kindsMemo();
    const rpc = new Rpc(["https://c.example"], { fetchImpl: () => new Response(JSON.stringify({ id: 0, error, result: "0x" })) });
    if (error === null) assert.deepEqual(await kindsOf(rpc, TOKEN, [address], 100, { memo }), { [address]: { kind: "wallet" } });
    else {
      await assert.rejects(kindsOf(rpc, TOKEN, [address], 100, { memo }), /classification/);
      assert.equal(memo.kind.has(address), false);
    }
  }
});

test("a timed-out vesting selector cannot be combined with values from a prior latest state", async () => {
  const address = A(6), memo = kindsMemo();
  const honest = recordedChain({ logs: [], head: 1, headTs: 1, code: CODE });
  const start = 1774900000;
  let earlier = true;
  const rpc = new Rpc(["https://c.example"], { fetchImpl: (url, init) => {
    const calls = JSON.parse(init.body);
    if (![].concat(calls).some(c => c.method === "eth_call")) return honest(url, init);
    const values = earlier ? [start, 20, start + 30] : [start + 100, 30, start + 20];
    const selectors = new Map([[SEL.start, w(values[0])], [SEL.duration, w(values[1])], [SEL.end, w(values[2])], [SEL.owner, padA(A(44))]]);
    const replies = [].concat(calls).map(c => {
      if (c.method === "eth_getCode") return { id: c.id, result: "0x6080" };
      const selector = c.params[0].data;
      if (earlier && selector === SEL.end) return { id: c.id, error: { code: -32005, message: "rate limit exceeded" } };
      return selectors.has(selector) ? { id: c.id, result: selectors.get(selector) } : { id: c.id, error: { code: 3, message: "execution reverted" } };
    });
    return new Response(JSON.stringify(Array.isArray(calls) ? replies : replies[0]));
  } });
  await assert.rejects(kindsOf(rpc, TOKEN, [address], 100, { memo }), /classification/);
  assert.equal(memo.kind.has(address), false);
  earlier = false;
  assert.deepEqual(await kindsOf(rpc, TOKEN, [address], 100, { memo }), { [address]: { kind: "contract" } });
});

test("a stale or reorged pin cannot finalize a newly deployed contract and a later pin recovers", async () => {
  const pool = A(3), generic = A(6), staleHash = w(1), freshHash = w(2);
  const honest = recordedChain({ logs: [], head: 2, headTs: 2, code: CODE });
  for (const rejected of [false, true]) {
    const memo = kindsMemo(), pinned = [];
    const rpc = new Rpc(["https://c.example"], { fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body), calls = [].concat(body), fixture = await (await honest(url, init)).json();
      const responses = [].concat(fixture).map((r, i) => {
        const { method, params } = calls[i];
        if (method !== "eth_call" && method !== "eth_getCode" || params[1] === "latest") return r;
        const address = method === "eth_call" ? params[0].to : params[0];
        assert.equal(params[1].requireCanonical, true);
        pinned.push([address, params[1].blockHash]);
        if (address !== pool || params[1].blockHash !== staleHash) return r;
        return rejected ? { id: r.id, error: { code: -32000, message: "block is not canonical" } } : { id: r.id, result: "0x" };
      });
      return new Response(JSON.stringify(Array.isArray(body) ? responses : responses[0]));
    } });
    await assert.rejects(kindsOf(rpc, TOKEN, [pool, generic], 100, { memo, blockHash: staleHash }), /classification/);
    assert.equal(memo.kind.has(pool), false);
    assert.deepEqual(memo.kind.get(generic), { kind: "contract" });
    assert.deepEqual([...new Set(pinned.map(([, h]) => h))], [staleHash]);
    pinned.length = 0;
    const recovered = await kindsOf(rpc, TOKEN, [pool, generic], 100, { memo, blockHash: staleHash });
    assert.deepEqual(recovered[pool], { kind: "pool" });
    assert.equal(pinned.length, 7, "code and all dependent selectors are confirmed together");
    assert.deepEqual([...new Set(pinned.map(([a, h]) => `${a}:${h}`))], [`${pool}:${freshHash}`]);
  }
});

test("nonzero address padding cannot establish a monitored pool or a vesting owner", async () => {
  const malformed = a => "0x" + "ff".repeat(12) + a.slice(2);
  const code = { ...CODE, [A(3)]: { ...CODE[A(3)], [SEL.token1]: malformed(TOKEN) },
    [A(4)]: { ...CODE[A(4)], [SEL.owner]: malformed(A(44)) } };
  const rpc = new Rpc(["https://c.example"], { fetchImpl: recordedChain({ logs: [], head: 1, headTs: 1, code }) });
  const memo = kindsMemo();
  await assert.rejects(kindsOf(rpc, TOKEN, [A(3), A(4)], 100, { memo }), /classification/);
  assert.equal(memo.kind.size, 0);
});

test("a vesting contract whose end passes: what its owner locked in it is no longer locked, and it is a contract", () => {
  const D = A("d1"), O = A(44), V = A(4), end = 1774900000 + 31536000;
  const L = new Ledger(sqlStorage(), { key: "v", decimals: 18, distributor: D, flows_from: 0, supply: 1e9 });
  L.apply({ from: 1, to: 1, ts: 1774900000, transfers: [tr(1, 1774900000, ZERO, D, 1000)] });
  L.apply({ from: 2, to: 2, ts: 1774900100, transfers: [tr(2, 1774900100, D, O, 100), tr(2, 1774900100, O, V, 60)], kinds: { [V]: { kind: "vesting", owner: O, until: end } } });
  assert.deepEqual(L.exact().did.map((r) => r.tokens), [40, 60, 0, 0, 0]);
  assert.equal(L.listsExact(1774900200).holders.find((r) => r.address === V).what, "Vesting contract");
  L.apply({ from: 3, to: 3, ts: end - 1, transfers: [] });
  assert.equal(L.exact().did[1].tokens, 60, "not yet");
  L.apply({ from: 4, to: 4, ts: end, transfers: [] });
  assert.deepEqual(L.exact().did.map((r) => r.tokens), [40, 0, 0, 0, 60], "at its end: moved elsewhere");
  assert.equal(L.listsExact(end).holders.find((r) => r.address === V).what, "Contract");
  L.apply({ from: 5, to: 5, ts: end + 10, transfers: [tr(5, end + 10, O, V, 10)] });
  assert.deepEqual(L.exact().did.map((r) => r.tokens), [30, 0, 0, 0, 70], "and later transfers to it are elsewhere");
});

test("the object: a lookup that fails holds its ranges; they are applied in order once it answers; the largest wallets' code read again", async () => {
  const d = JSON.parse(readFileSync(new URL("../relay/fixtures/chain/ethereum-edge.json", import.meta.url), "utf8"));
  const [transfers, dist] = d.calls[0].res.map((x) => x.result);
  const times = Object.fromEntries(d.calls[1].res.map((x) => [x.result.number, x.result.timestamp]));
  const strip = (l) => { const { blockTimestamp, ...rest } = l; return rest; };
  const code = {};
  const good = recordedChain({ logs: [...transfers, ...dist].map(strip), head: d.to + 2, headTs: 1774960000, times, code, hashes: {} });
  let refuse = true;
  // the logs answer; every eth_getCode fails while `refuse` holds
  const fetchImpl = async (url, init) => (refuse && init.body.includes("eth_getCode") ? new Response("busy", { status: 503 }) : good(url, init));
  const st = sqlStorage(), store = new Map();
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => 1,
    setAlarm: async () => {}, deleteAlarm: async () => {}, sql: st.sql, transactionSync: st.transactionSync }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const r = new Relay(ctx, { TREASURY: "off", LAUNCH: JSON.stringify({ chain: "ethereum", token: d.token, distributor: d.distributor, decimals: 18, from_block: d.from, token_block: d.from, supply: 1e9, exclude: [], exchange: [], pools: [], vesting: {}, burn: [] }) });
  await r.ready;
  r.rpcs.set("ethereum", new Rpc(["https://e.example"], { fetchImpl }));
  await r.arrange(factsOf(r.operator, null), Date.parse("2026-03-31T18:00:00Z"));
  r.token.reader.span = r.token.reader.maxSpan = 2; r.token.reader.maxRanges = 1;     // a range of two blocks a poll
  await r.pollChain();
  await r.pollChain();
  assert.equal(r.ledger.cursor, null, "nothing applied while the kinds are unknown");
  assert.equal(r.lgQueue.length, 2);
  assert.match(r.status(Date.now()).ledger.error, /no endpoint answered|HTTP 503/);
  refuse = false;
  await r.pollChain();
  assert.equal(r.ledger.cursor, d.to, `all three ranges, in order (${r.status(Date.now()).ledger.error}; queue ${r.lgQueue.length})`);
  assert.equal(r.lgQueue.length, 0);
  assert.equal(r.ledger.exact().transfers, 201);
  const known = st.db.prepare("SELECT count(*) n FROM lg_addr WHERE kind = 'wallet'").get().n;
  assert.ok(known > 50, "every destination classified");
  // a candidate that has code now: a contract from the hourly re-reading on
  const cand = r.ledger.walletTop(true);
  code[cand[0]] = {};
  await r.recheckWallets();
  assert.equal(st.db.prepare("SELECT kind FROM lg_addr WHERE a = ?").get(cand[0]).kind, "contract");
  assert.ok(!r.ledger.walletTop(true).includes(cand[0]));
});
