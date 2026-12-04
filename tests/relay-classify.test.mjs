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
import { kindsOf, publishedOn, isWallet, SEL, POOL_MANAGER } from "../relay/classify.js";
import { Ledger, ZERO } from "../relay/ledger.js";
import { Rpc, TRANSFER } from "../relay/chain.js";
import { Relay, factsOf } from "../relay/worker.js";
import { recordedChain } from "./relay-stub.mjs";
import { sqlStorage } from "./relay-sql.mjs";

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
