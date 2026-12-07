// The ledger's agreement through the door production uses (spec 48, the coordinator's bar of 4 Dec 2026): the relay
// object's own openLedger(), opened from the launch facts as the operator would write them for EDGE (lists in the facts,
// the token's first block, the supply, edgeX's names), the exchanges' published addresses from the bundled
// pipeline/config/exchange_addresses.json, pools and vesting contracts found by the relay's own chain lookups, every range
// read by the chain reader and taken only when two endpoints agree, at most 3,000 transfers a tick. The chain is a
// stand-in serving EDGE from the agreement fixture (tests/relay-edge-chain.mjs); the figures are compared with the
// rehearsal reader's, unrounded, at 31 Mar 2026 24:00 UTC and 14 Apr 2026 00:00 UTC. And the wallet lookup's rows against
// the fixture's own transfers. No live endpoint is called.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Relay, factsOf } from "../relay/worker.js";
import { Rpc } from "../relay/chain.js";
import { MOVES } from "../relay/ledger.js";
import { sqlStorage } from "./relay-sql.mjs";
import { loadFixture, disagreements, forwarders, selfMoves } from "./relay-ledger-fixture.mjs";
import { edgeChain, TOKEN } from "./relay-edge-chain.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

test("agreement through the deployed path: openLedger, the bundled published list, the chain's own classification, at both blocks", { timeout: 600000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const fx = loadFixture(path.join(HERE, "..", "relay", "fixtures", "ledger", "edge.json.gz")), I = fx.inputs, chain = edgeChain(fx), S = chain.serve;
  // the launch facts, as the operator would set them for EDGE from public sources
  const facts = { chain: "ethereum", token: TOKEN, distributor: S(I.distributor), decimals: 18, from_block: I.flows_from, token_block: fx.list[0].block,
    supply: I.supply, exclude: I.exclude.map(S), exchange: I.exchange.map(S), pools: [], vesting: {}, burn: [],
    names: { [S(I.distributor)]: "Airdrop Contract", [S(I.exchange[0])]: "edgeX Spot Contract" } };
  const st = sqlStorage(), store = new Map();
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => 1,
    setAlarm: async () => {}, deleteAlarm: async () => {}, sql: st.sql, transactionSync: st.transactionSync }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const r = new Relay(ctx, { TREASURY: "off", LAUNCH: JSON.stringify(facts) });
  await r.ready;
  r.rpcs.set("ethereum", new Rpc(["https://a.example", "https://b.example"], { fetchImpl: chain.fetchImpl }));
  let polls = 0;
  for (const base of fx.bases) {
    chain.state.head = base.block + 2;                                    // Ethereum: two blocks held back
    while (!(r.ledger && r.ledger.cursor === base.block) && polls++ < 1000) {
      const f = factsOf(r.operator, null);
      await r.arrange(f, Date.now());
      // the reader's clock stands still: this stand-in's head moves only between the two bases, and on a busy machine the
      // replay outran a minute of wall time, so the stuck rule (no endpoint's head moved for STUCK_MS) counted every
      // poll after it as failed and from the twelfth the ledger read "behind" (round 2, item 6); that rule has its own
      // tests on a clock they move (relay-endpoint-states)
      if (r.token && !r.token.reader.fixed) { const t0 = Date.now(); r.token.reader.clock = () => t0; r.token.reader.fixed = true; }
      await r.ledgerFacts(f, Date.now());
      await r.pollChain();
    }
    assert.equal(r.ledger.cursor, base.block, `${base.as_of}: the ledger reached the reader's block (${polls} polls, ${r.ledgerErr})`);
    assert.equal(r.hub.lg.status, "live");
    assert.deepEqual(disagreements(r.ledger, { ...base, forwarders: forwarders(fx, base.block), self: selfMoves(fx, base.block) }, st, chain.canon), [], base.as_of);
  }
  const x = r.ledger.exact(fx.bases[1].as_of_ts);
  assert.equal(x.genesis.recipients, 213808); assert.equal(x.holders.count, 18544);
  // the wallet lookup: the largest recipients' rows against the lists, their movements against the fixture's transfers
  const last = fx.bases[1], lists = r.ledger.listsExact(last.as_of_ts);
  for (const rec of lists.recipients.slice(0, 10)) {
    const w = r.ledger.walletRow(rec.address), mine = fx.list.filter((m) => m.block >= I.flows_from && m.block <= last.block &&
      ((m.to === chain.canon(rec.address) && m.from === I.distributor) || (m.from === chain.canon(rec.address) && m.from !== I.distributor)));
    assert.equal(w.row[1], Math.round(rec.tokens * 100) / 100);
    assert.equal(w.row[2], Math.round(rec.held * 100) / 100);
    assert.equal(w.row[4], mine.length, `${rec.address}: its claims and its transfers out`);
    assert.deepEqual(w.row[5].map((m) => m[0]), mine.slice(-MOVES).reverse().map((m) => chain.tsOf(m.block)));
  }
  assert.equal(r.ledger.walletRow(lists.recipients[0].address).row[0], 1);
});
