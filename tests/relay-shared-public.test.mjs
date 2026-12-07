import test from "node:test";
import assert from "node:assert/strict";
import { LogReader, tokenFilters } from "../relay/chain.js";
import { A, chain, DIST, hashOf, object, TOKEN, tr, TS0, ZERO } from "./relay-audit-kit.mjs";

test("shared public raw claims are confirmed on demand and keep the exact end anchor", async () => {
  const requests = [], hex = n => `0x${n.toString(16)}`;
  const filter = tokenFilters({ token: TOKEN, distributor: DIST });
  const claim = { address: DIST, topics: [hashOf(5)], data: hashOf(6), blockNumber: hex(10),
    logIndex: hex(2), blockHash: hashOf(10), blockTimestamp: hex(TS0 + 120), transactionHash: hashOf(11) };
  let state = "present";
  const w = chain([tr(10, 1, ZERO, DIST, 10)], { head: 10, lie: (i, method, params, response) => {
    requests.push([i, method, params[0]]);
    if (method === "eth_getLogs" && params[0].address === DIST) return state === "present" || i === 2 && state === "recover" ? [claim] : [];
    if (method === "eth_getBlockByNumber" && params[0] === hex(10) && i !== 0 && state !== "present") {
      if (i === 1 || state === "forked") return { ...response, hash: hashOf(10, "ff") };
      if (state === "wrong time") return { ...response, timestamp: hex(TS0 + 119) };
    }
  } });
  const reader = new LogReader({ rpc: w.rpc(), filters: filter, from: 10 });
  const read = () => reader.readRange(10, 10, Date.now() + 2000, undefined, true);
  assert.equal((await read()).logs.filter(x => x.kind === "claim").length, 1);
  assert.deepEqual(requests.filter(([, m]) => m === "eth_getLogs").map(([i]) => i), [0, 0]);

  for (state of ["forked", "wrong time"]) {
    reader.rpc.at = 0;
    await assert.rejects(read(), /no second endpoint holds block 10/);
  }
  state = "recover";
  reader.rpc.at = 0;
  const recovered = await read();
  assert.deepEqual(recovered.logs.map(x => x.kind), ["transfer", "claim"]);
  assert.equal(recovered.logs[1].log.transactionHash, claim.transactionHash);
  assert.equal(recovered.toHash, hashOf(10));
});

test("shared public financial turn finishes a useful partial classification before applying the whole block", async t => {
  t.mock.method(console, "log", () => {});
  const now = (TS0 + 12 * 12) * 1000;
  t.mock.method(Date, "now", () => now);
  const classified = [];
  const w = chain([tr(10, 1, ZERO, A(10), 1), tr(10, 2, ZERO, A(11), 2)], { head: 12,
    lie: (i, method, params) => { if (method === "eth_getCode") classified.push([i, params[0]]); } });
  const o = object(w, { launch: { from_block: 10, token_block: 10 }, env: { TREASURY: "on", LEDGER_LOOKUP_PAR: "1" } });
  t.after(() => o.st.db.close());
  const r = await o.start();
  assert.equal(r.token.rpc, r.treasury.rpc);
  for (let i = 0; i < r.token.rpc.urls.length; i++) r.token.rpc.rememberCodeLimit(i, 1);
  await r.pollChain({ feed: false });
  assert.equal(r.ledger.cursor, null);
  await r.feedLedger(now, { scanHead: true });
  assert.deepEqual(classified.map(([, address]) => address), [A(10), A(11)]);
  assert.equal(r.ledger.cursor, 12);
  assert.equal(r.ledger.s.transfers, 2);
  assert.equal(r.ledger.wire().holders.count, 2);
  await r.feedLedger(now, { scanHead: true });
  assert.equal(r.ledger.s.transfers, 2);
  assert.equal(classified.length, 2);
});
