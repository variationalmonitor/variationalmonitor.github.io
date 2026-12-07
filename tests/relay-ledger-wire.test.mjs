// The ledger's figures on the wire (spec 48 step 2): `lg` in the snapshot, in state.json and in the frames, where a "d"
// frame carries only the parts that changed and the reader merges them; and the object applying what its chain reader
// reads (EDGE's recorded blocks, relay/fixtures/chain/ethereum-edge.json, through the JSON-RPC stand-in) to its ledger
// in its own SQLite, exactly, with the operator's reset emptying it. No live endpoint is called.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hub } from "../relay/hub.js";
import { StreamReader } from "../relay/reader.js";
import { Relay, factsOf } from "../relay/worker.js";
import { Rpc, ledgerTransfers, TRANSFER } from "../relay/chain.js";
import { recordedChain } from "./relay-stub.mjs";
import { sqlStorage } from "./relay-sql.mjs";

const LG = (o = {}) => ({ block: 10, ts: "2026-03-31T18:00:00Z", genesis: { claimed: 5, recipients: 2 }, did: { at: "x", rows: [1, 2] }, bands: { rows: [] },
  holders: { count: 3 }, burn: { tokens: 0 }, ...o });

test("lg: whole in a snapshot and in state.json, by part in a d frame, merged by the reader", () => {
  const hub = new Hub({ epoch: "e1", clock: () => 1 });
  const states = [];
  const reader = new StreamReader({}, { state: (f, v) => { if (f === "lg") states.push(structuredClone(v)); } });
  reader.frame(hub.greet()[0]);
  assert.equal(reader.state.lg, null, "nothing before the ledger has applied a range");
  hub.set("lg", LG());
  let [f] = hub.frames();
  assert.deepEqual(JSON.parse(f).lg, LG(), "the first figures go whole");
  reader.frame(f);
  hub.set("lg", LG({ block: 11, genesis: { claimed: 7, recipients: 3 } }));
  [f] = hub.frames();
  assert.deepEqual(JSON.parse(f).lg, { block: 11, genesis: { claimed: 7, recipients: 3 } }, "only what changed");
  reader.frame(f);
  assert.deepEqual(reader.state.lg, LG({ block: 11, genesis: { claimed: 7, recipients: 3 } }));
  hub.set("lg", LG({ block: 11, genesis: { claimed: 7, recipients: 3 } }));
  assert.deepEqual(hub.frames(), [], "nothing changed, nothing sent");
  const snap = JSON.parse(hub.greet()[0]);
  assert.deepEqual(snap.lg, reader.state.lg, "a new reader gets it whole");
  assert.deepEqual(JSON.parse(hub.state()).lg, reader.state.lg, "state.json too (the hourly fallback file is written from it)");
  const back = Hub.restore(hub.save(), {}, true);
  assert.deepEqual(back.lg, reader.state.lg, "kept across a restart, so a state.json that wakes the object has it");
  const r = hub.resume({ epoch: "e1", seq: "0" });
  assert.deepEqual(JSON.parse(r.at(-1)).lg, reader.state.lg, "a resume's last frame carries it whole");
  const { burn, ...noBurn } = LG({ block: 12, genesis: { claimed: 7, recipients: 3 } });
  hub.set("lg", noBurn);
  [f] = hub.frames();
  assert.deepEqual(JSON.parse(f).lg, { block: 12, burn: null }, "a part gone is sent as null");
  hub.set("lg", null);
  [f] = hub.frames();
  assert.equal(JSON.parse(f).lg, null);
  reader.frame(f);
  assert.equal(reader.state.lg, null);
});

test("lgs: whole in a snapshot, by its tail in a d frame; lgl by part", () => {
  const hub = new Hub({ epoch: "e2", clock: () => 1 });
  const reader = new StreamReader({});
  reader.frame(hub.greet()[0]);
  const S = (n, last) => ({ ts: Array.from({ length: n }, (_, i) => `h${i}`), holders: Array.from({ length: n }, (_, i) => (i === n - 1 ? last : i)) });
  hub.set("lgs", S(3, 2));
  let [f] = hub.frames();
  assert.deepEqual(JSON.parse(f).lgs, S(3, 2));
  reader.frame(f);
  hub.set("lgs", S(3, 9));
  [f] = hub.frames();
  assert.deepEqual(JSON.parse(f).lgs, { at: 2, ts: ["h2"], holders: [9] }, "the hour in progress changed: its point only");
  reader.frame(f);
  hub.set("lgs", S(4, 7));
  [f] = hub.frames();
  assert.deepEqual(JSON.parse(f).lgs, { at: 2, ts: ["h2", "h3"], holders: [2, 7] }, "an hour closed and a new one");
  reader.frame(f);
  assert.deepEqual(reader.state.lgs, S(4, 7));
  assert.deepEqual(JSON.parse(hub.greet()[0]).lgs, S(4, 7));
  hub.set("lgl", { at: "a", recipients: [1], holders: [2] });
  hub.frames();
  hub.set("lgl", { at: "b", recipients: [1], holders: [3] });
  [f] = hub.frames();
  assert.deepEqual(JSON.parse(f).lgl, { at: "b", holders: [3] });
});

function edge() {
  const d = JSON.parse(readFileSync(new URL("../relay/fixtures/chain/ethereum-edge.json", import.meta.url), "utf8"));
  const [transfers, dist] = d.calls[0].res.map((x) => x.result);
  const times = Object.fromEntries(d.calls[1].res.map((x) => [x.result.number, x.result.timestamp]));
  return { d, transfers, dist, times };
}

test("ledgerTransfers: each Transfer's amount exact in base units, nothing else", () => {
  const { transfers } = edge();
  const got = ledgerTransfers(transfers.map((l) => ({ kind: "transfer", log: l, ts: parseInt(l.blockTimestamp, 16) })));
  assert.equal(got.length, 201);
  assert.ok(got.every((t, i) => t.amount === BigInt(transfers[i].data) && typeof t.amount === "bigint"));
  assert.deepEqual(ledgerTransfers([{ kind: "claim", log: transfers[0], ts: 1 }, { kind: "transfer", ts: 1, log: { ...transfers[0], topics: [TRANSFER, "0x1", "0x2", "0x3"] } }]), []);
});

test("the object applies its chain reader's range to its ledger, sends lg, and the reset empties it", async () => {
  const { d, transfers, dist, times } = edge();
  const store = new Map(), st = sqlStorage();
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => 1,
    setAlarm: async () => {}, deleteAlarm: async () => {}, sql: st.sql, transactionSync: st.transactionSync },
    blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const facts = { chain: "ethereum", token: d.token, distributor: d.distributor, decimals: 18, from_block: d.from, token_block: d.from, supply: 1e9, exclude: [], exchange: [], pools: [], vesting: {}, burn: [] };
  const r = new Relay(ctx, { TREASURY: "off", LAUNCH: JSON.stringify(facts) });
  await r.ready;
  const strip = (l) => { const { blockTimestamp, ...rest } = l; return rest; };
  r.rpcs.set("ethereum", new Rpc(["https://e.example"], { fetchImpl: recordedChain({ logs: [...transfers, ...dist].map(strip), head: d.to + 2, headTs: 1774960000, times, hashes: {} }) }));
  const now = Date.parse("2026-03-31T18:00:00Z");
  await r.arrange(factsOf(r.operator, null), now);
  assert.ok(r.ledger, "opened with the token");
  await r.pollChain();
  const lg = r.hub.lg, ex = r.ledger.exact();
  // the figures, from the raw logs independently: the distributor's payments are the claims
  const claims = transfers.filter((l) => "0x" + l.topics[1].slice(-40) === d.distributor);
  const sum = claims.reduce((a, l) => a + BigInt(l.data), 0n);
  assert.equal(lg.block, d.to);
  assert.equal(ex.genesis.claimed, Number(sum) / 1e18);
  assert.equal(lg.genesis.claimed, Math.round((Number(sum) / 1e18) * 100) / 100);
  assert.equal(lg.genesis.recipients, new Set(claims.map((l) => l.topics[2])).size);
  const bal = new Map();
  for (const l of transfers) {
    const f = "0x" + l.topics[1].slice(-40), t = "0x" + l.topics[2].slice(-40), x = BigInt(l.data);
    bal.set(f, (bal.get(f) || 0n) - x); bal.set(t, (bal.get(t) || 0n) + x);
  }
  assert.equal(lg.holders.count, [...bal.entries()].filter(([a, v]) => v * 1000000n > 10n ** 18n && a !== "0x000000000000000000000000000000000000dead").length);
  assert.equal(lg.ts, new Date(parseInt(times[transfers.at(-1).blockNumber], 16) * 1000).toISOString().slice(0, 19) + "Z", "as of the range's last block");
  assert.deepEqual(Object.keys(lg), ["block", "ts", "genesis", "did", "bands", "holders", "burn", "genesis_distribution", "status", "note"]);
  assert.equal(lg.genesis_distribution.genesis.claimed, Number(sum) / 1e18);
  assert.equal(lg.genesis_distribution.genesis.held, null, "incomplete token origin cannot certify original-wallet holdings");
  assert.equal(lg.status, "live"); assert.equal(lg.note, null);
  assert.deepEqual(lg.did.rows.map((x) => x.key), ["held", "locked", "exchange", "pool", "elsewhere"]);
  assert.equal(lg.bands.rows.reduce((a, b) => a + b.recipients, 0), lg.genesis.recipients);
  const state = JSON.parse(r.hub.state());
  assert.equal(state.lg.block, d.to, "in state.json");
  assert.equal(r.status(now).ledger.block, d.to);
  assert.equal(r.hub.lgl.recipients.length, Math.min(100, lg.genesis.recipients), "the lists on the first range");
  assert.deepEqual(r.hub.lgs.ts, ["2026-03-31T12:00Z"], "the hour of these five blocks");
  assert.equal(r.hub.lgs.holders.at(-1), lg.holders.count);
  assert.equal(r.status(now).ledger.error, null);
  // read again from an older block (a restart from an older saved place): nothing applied twice
  r.token.reader.next = d.from;
  await r.pollChain();
  assert.deepEqual(r.ledger.exact(), ex);
  await r.reset("again", now);
  assert.equal(r.ledger, null);
  assert.equal(st.db.prepare("SELECT count(*) n FROM lg_addr").get().n, 0, "the reset empties the ledger");
  assert.equal(r.hub.lg, null);
});
