// relay/chain.js: the reader against recorded logs (relay/fixtures/chain/: the Protocol Treasury's USDC on Arbitrum over
// 480 blocks on 4 Dec 2026, and EDGE's transfers and airdrop-contract logs over five Ethereum blocks of 31 Mar 2026),
// served by a stub that answers JSON-RPC from the recording; endpoint fallback; a range an endpoint refuses; ERC-20
// identity. No live endpoint is called.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { recordedChain } from "./relay-stub.mjs";
import { Rpc, LogReader, TRANSFER, TREASURY, tokenFilters, tokenEvents, treasuryFilters, treasuryEvents, abiString, erc20, amountOf } from "../relay/chain.js";

const load = (f) => JSON.parse(readFileSync(new URL(`../relay/fixtures/chain/${f}`, import.meta.url), "utf8"));
const hex = (n) => "0x" + n.toString(16);

function treasuryRecording() {
  const d = load("arbitrum-treasury.json");
  const [inn, out] = d.calls[1].res.map((r) => r.result);
  return { d, logs: [...inn, ...out], head: d.head, headTs: parseInt(d.calls[0].res.timestamp, 16) };
}

test("the treasury: every USDC transfer in, summed per transaction (a settlement carries one transfer per pool)", async () => {
  const { d, logs, head, headTs } = treasuryRecording();
  const times = Object.fromEntries(logs.map(l => [l.blockNumber, l.blockTimestamp]));
  const rpc = new Rpc(["https://a.example"], { fetchImpl: recordedChain({ logs, head, headTs, hashes: {}, times }) });
  const r = new LogReader({ rpc, filters: treasuryFilters(), from: d.from, confirm: 0, span: 7200 });
  const got = await r.poll();
  assert.equal(got.logs.length, 307);
  assert.equal(r.next, head + 1);
  const ev = treasuryEvents(got.logs);
  assert.deepEqual(ev.map(([k, e]) => [k, e.tx.slice(0, 10), e.n, e.usd]), [
    ["tin", "0xc5c470ca", 100, 144.3516], ["tin", "0x7e57f66c", 50, 11.170409], ["tin", "0xa11d7dac", 100, 59.940259], ["tin", "0x7758e192", 57, 21.817506]]);
  assert.equal(ev[0][1].block, 529949281);
  assert.match(ev[0][1].ts, /^2026-12-04T01:\d\d:\d\dZ$/);
  assert.equal(ev[0][1].ts, new Date(parseInt(logs.find((l) => l.transactionHash === ev[0][1].tx).blockTimestamp, 16) * 1000).toISOString().slice(0, 19) + "Z");
  assert.deepEqual(treasuryFilters()[0].topics, [TRANSFER, null, "0x0000000000000000000000005e91b40467fb8902c46a7b6cb90482363188d645"]);
  assert.equal(TREASURY.address, "0x5e91b40467fb8902c46a7b6cb90482363188d645");
});

test("a transfer out of the treasury is its own event, with where it went", () => {
  const log = { blockNumber: "0x10", logIndex: "0x2", transactionHash: "0xab", data: hex(2_500_000), topics: [TRANSFER, "0x" + "0".repeat(24) + TREASURY.address.slice(2), "0x" + "0".repeat(24) + "11".repeat(20)] };
  assert.deepEqual(treasuryEvents([{ kind: "out", log, ts: 1796346960 }]), [["tout", { block: 16, index: 2, ts: "2026-12-04T01:16:00Z", usd: 2.5, tx: "0xab", to: "0x" + "11".repeat(20) }]]);
});

test("a range the endpoint refuses is halved until it answers, and every log still arrives once", async () => {
  const { d, logs, head, headTs } = treasuryRecording();
  const rpc = new Rpc(["https://a.example"], { fetchImpl: recordedChain({ logs, head, headTs, refuseOver: 100, hashes: {} }) });
  const r = new LogReader({ rpc, filters: treasuryFilters(), from: d.from, span: 7200, maxRanges: 50 });
  const got = await r.poll();
  assert.equal(got.logs.length, 307);
  assert.equal(new Set(got.logs.map((x) => x.log.transactionHash + x.log.logIndex)).size, 307);
  assert.ok(r.span < 7200, `narrowed, and grows back after each answer: span ${r.span}`);
});

test("an endpoint that fails passes the call to the next; the one that answered is asked first next time", async () => {
  const { logs, head, headTs } = treasuryRecording();
  const good = recordedChain({ logs, head, headTs, hashes: {} });
  const asked = [];
  const fetchImpl = async (url, init) => { asked.push(new URL(url).host); return url.includes("down") ? new Response("busy", { status: 503 }) : good(url, init); };
  const rpc = new Rpc(["https://down.example", "https://up.example"], { fetchImpl });
  assert.deepEqual(await rpc.head(), { n: head, ts: headTs });
  await rpc.head();
  assert.deepEqual(asked, ["down.example", "up.example", "up.example"]);
  assert.equal(rpc.stats.failures, 1);
  assert.match(rpc.stats.last_error, /down\.example: HTTP 503/);
  const dead = new Rpc(["https://down.example"], { fetchImpl });
  await assert.rejects(dead.head(), /no endpoint answered/);
});

test("the token: its transfers and the distributor's own logs, from block times when the endpoint gives none", async () => {
  const d = load("ethereum-edge.json");
  const [transfers, dist] = d.calls[0].res.map((r) => r.result);
  const times = Object.fromEntries(d.calls[1].res.map((r) => [r.result.number, r.result.timestamp]));
  const strip = (l) => { const { blockTimestamp, ...rest } = l; return rest; };
  const calls = [];
  const fetchImpl = recordedChain({ logs: [...transfers, ...dist].map(strip), head: d.to + 2, headTs: 1774960000, times, calls, hashes: {} });
  const rpc = new Rpc(["https://e.example"], { fetchImpl });
  const r = new LogReader({ rpc, filters: tokenFilters({ token: d.token, distributor: d.distributor }), from: d.from, confirm: 2, span: 500 });
  const got = await r.poll();
  assert.equal(r.next, d.to + 1, "two blocks held back from the head");
  assert.ok(calls.includes("eth_getBlockByNumber"), "block times asked for");
  const ev = tokenEvents(got.logs, { token: d.token, claim: r.filters.find(f => f.kind === "claim"), decimals: 18 });
  const tr = ev.filter(([k]) => k === "transfer").map(([, e]) => e), cl = ev.filter(([k]) => k === "claim").map(([, e]) => e);
  assert.equal(tr.length, 201);
  assert.equal(cl.length, 38);
  assert.equal(tr.filter((e) => e.from === d.distributor).length, 38, "38 claims paid by the distributor in these blocks");
  const total = transfers.reduce((a, l) => a + amountOf(l.data, 18), 0);
  assert.ok(Math.abs(tr.reduce((a, e) => a + e.tokens, 0) - total) < 1e-6);
  assert.ok(Math.abs(total - 423642.5045) < 1e-3);
  for (let i = 1; i < ev.length; i++) {
    const [a, b] = [ev[i - 1][1], ev[i][1]];
    assert.ok(a.block < b.block || (a.block === b.block && a.index < b.index), "in chain order");
  }
  const withTimes = tokenEvents(transfers.map((l) => ({ kind: "transfer", log: l, ts: parseInt(l.blockTimestamp, 16) })), { token: d.token, decimals: 18 });
  assert.deepEqual(tr.map((e) => e.ts), withTimes.map(([, e]) => e.ts), "the same times either way");
  assert.equal(tr[0].ts, new Date(parseInt(times[transfers[0].blockNumber], 16) * 1000).toISOString().slice(0, 19) + "Z");
});

test("a transfer to the burn address or to zero is marked burn; an ERC-721 Transfer (4 topics, no data) is not a token transfer", () => {
  const token = "0x" + "33".repeat(20), hash = "0x" + "ab".repeat(32);
  const t = (to, extra = {}) => ({ kind: "transfer", ts: 1774960000, log: { address: token, blockHash: hash, blockNumber: "0x1", logIndex: "0x0",
    transactionHash: hash, data: "0x" + (10n ** 18n).toString(16).padStart(64, "0"),
    topics: [TRANSFER, "0x" + "0".repeat(24) + "aa".repeat(20), "0x" + "0".repeat(24) + to], ...extra } });
  const [[, dead]] = tokenEvents([t("000000000000000000000000000000000000dEaD".toLowerCase())], { token });
  assert.equal(dead.burn, true);
  assert.equal(dead.tokens, 1);
  assert.equal(tokenEvents([t("0".repeat(40))], { token })[0][1].burn, true);
  assert.equal(tokenEvents([t("bb".repeat(20))], { token, burn: ["0x" + "bb".repeat(20)] })[0][1].burn, true, "the launch facts' own burn address");
  assert.equal(tokenEvents([t("cc".repeat(20))], { token })[0][1].burn, undefined);
  assert.deepEqual(tokenEvents([{ kind: "transfer", ts: 0, log: { blockNumber: "0x1", logIndex: "0x0", data: "0x", topics: [TRANSFER, "0x1"] } }], {}), []);
});

test("an ERC-20's symbol as an ABI string or as bytes32; a contract that reverts is not one", async () => {
  const s = (str) => "0x" + (32).toString(16).padStart(64, "0") + str.length.toString(16).padStart(64, "0") + Buffer.from(str).toString("hex").padEnd(64, "0");
  assert.equal(abiString(s("VAR")), "VAR");
  assert.equal(abiString("0x" + Buffer.from("MKR").toString("hex").padEnd(64, "0")), "MKR");
  assert.equal(abiString("0x"), null);
  const T = "0x" + "ab".repeat(20), W = "0x" + "cd".repeat(20);
  const code = { [T]: { "0x95d89b41": s("VAR"), "0x313ce567": hex(18).replace("0x", "0x" + "0".repeat(62)), "0x06fdde03": s("Variational") } };
  const rpc = new Rpc(["https://x.example"], { fetchImpl: recordedChain({ logs: [], head: 1, headTs: 1, code }) });
  assert.deepEqual(await erc20(rpc, T), { code: true, symbol: "VAR", decimals: 18, name: "Variational" });
  assert.deepEqual(await erc20(rpc, W), { code: false, symbol: null, decimals: null, name: null });
});


test("a distributor log must match the configured emitting contract and first event topic", () => {
  const distributor = '0x' + '12'.repeat(20), token = '0x' + '34'.repeat(20);
  const claim = '0x' + 'a1'.repeat(32), other = '0x' + 'b2'.repeat(32);
  const filter = tokenFilters({ token, distributor, claim_topics: [claim] })[1];
  assert.deepEqual(filter.topics, [[claim]]);
  const log = { blockNumber: '0x10', logIndex: '0x0', topics: [claim], address: distributor, data: '0x', blockHash: '0x' + '01'.repeat(32), transactionHash: '0x' + 'ab'.repeat(32) };
  const rows = [log, { ...log, topics: [other, claim] }, { ...log, topics: [] }, { ...log, address: token },
    { ...log, data: '0x01' }, { ...log, topics: [claim, '0x01'] }, { ...log, transactionHash: '0xaa' }];
  assert.deepEqual(tokenEvents(rows.map(log => ({ kind: 'claim', log, ts: 1796346960 })), { claim: filter }).map(([,v]) => v.topics), [[claim]]);
  assert.equal(tokenEvents(rows.map(log => ({ kind: 'claim', log, ts: 1796346960 })), { claim: null }).length, 0);
  const unfiltered = tokenFilters({ token, distributor })[1];
  assert.equal(tokenEvents(rows.map(log => ({ kind: 'claim', log, ts: 1796346960 })), { claim: unfiltered }).length, 3);
});
