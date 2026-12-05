// The exchanges' published addresses as bulk lists (item 9, 5 Dec 2026): Binance's and OKX's own proof-of-reserves
// archives read into pipeline/config/exchange_addresses.json by tools/exchange_archives.py, beside the per-address
// entries. No live endpoint is called.
import test from "node:test";
import assert from "node:assert/strict";
import EXCHANGES from "../pipeline/config/exchange_addresses.json" with { type: "json" };
import { publishedOn, publishersOn } from "../relay/classify.js";
import { CHAINS } from "../relay/chain.js";
import { Ledger, Replay } from "../relay/ledger.js";
import { sqlStorage } from "./relay-sql.mjs";

const A = (n) => "0x" + String(n).padStart(40, "0");

test("publishedOn takes the per-address entries and the bulk lists, each only with the exchange's own https source", () => {
  const doc = { exchanges: {
    X: { addresses: [{ chain: "ethereum", address: A(1), source: "https://x.example/por.csv" }],
      lists: [{ chain: "ethereum", source: "https://x.example/por.zip", snapshot: "2026-11-01", addresses: [A(2), A(3)] },
        { chain: "base", source: "https://x.example/por.zip", snapshot: "2026-11-01", addresses: [A(4)] }] },
    Y: { addresses: [], lists: [{ chain: "eth", source: "https://y.example/por.zip", snapshot: "2026-11-12", addresses: [A(5).toUpperCase().replace("0X", "0x")] },
      { chain: "ethereum", source: "a forum post", addresses: [A(6)] }] },
  } };
  assert.deepEqual(publishedOn(doc, "ethereum"), [A(1), A(2), A(3), A(5)]);
  assert.deepEqual(publishedOn(doc, "base"), [A(4)]);
  assert.deepEqual(publishersOn(doc, "ethereum"), [{ exchange: "X", addresses: 3, snapshot: "2026-11-01" }, { exchange: "Y", addresses: 1, snapshot: "2026-11-12" }]);
  assert.deepEqual(publishersOn(doc, "arbitrum"), []);
});

test("the config's bulk lists: Binance and OKX from their archives, on the relay's chains, each list with its label and source", () => {
  const lists = Object.entries(EXCHANGES.exchanges).flatMap(([ex, e]) => (e.lists || []).map((l) => ({ ex, ...l })));
  assert.deepEqual([...new Set(lists.map((l) => l.ex))].sort(), ["Binance", "OKX"]);
  for (const l of lists) {
    assert.ok(l.chain in CHAINS, `${l.ex} ${l.chain}: a chain the relay reads`);
    assert.match(l.source, /^https:\/\/(public\.bnbstatic\.com|static\.okx\.com)\//, "the exchange's own server");
    assert.match(l.snapshot, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(l.sha256_16, /^[0-9a-f]{16}$/);
    assert.ok(l.as_published && l.file && l.network);
    assert.ok(l.addresses.length > 0);
    assert.deepEqual(l.addresses, [...new Set(l.addresses)].sort(), "sorted, each once");
    for (const a of l.addresses) assert.match(a, /^0x[0-9a-f]{40}$/);
  }
  // OKX's Okcoin-signed addresses are filed under OKX with that label; Binance's custodian under its own
  assert.ok(lists.some((l) => l.ex === "OKX" && l.as_published === "I am an Okcoin address"));
  assert.ok(lists.some((l) => l.ex === "Binance" && /third party custodian name: Ceffu/.test(l.as_published)));
  // the per-address entries stay as they were: Bybit, KuCoin, MEXC and Hyperliquid's bridge
  assert.deepEqual(Object.entries(EXCHANGES.exchanges).filter(([, e]) => e.addresses.length).map(([n]) => n), ["Bybit", "KuCoin", "MEXC", "Hyperliquid"]);
  // the coverage the page's line is made from (its info texts never type the exchanges)
  assert.deepEqual(publishersOn(EXCHANGES, "ethereum").map((p) => p.exchange), ["OKX", "Bybit", "Binance", "KuCoin", "MEXC"]);
  assert.deepEqual(publishersOn(EXCHANGES, "base").map((p) => [p.exchange, p.snapshot]), [["OKX", "2026-11-01"], ["Binance", "2026-11-12"]]);
});

test("a deploy that changes the published list under a running ledger is noticed and the log replayed with it; a first open or the same list is not", () => {
  const D = A(9), W = A(10), cfg = (published) => ({ key: "k", decimals: 0, distributor: D, flows_from: 1, exclude: [], exchange: [], pools: [], vesting: {}, burn: [], holders: true, supply: 1000, published });
  const st = sqlStorage();
  const a = new Ledger(st, cfg([A(1)]));
  assert.equal(a.pubChanged, null, "a first open");
  a.apply({ from: 1, to: 1, ts: 60, transfers: [{ block: 1, index: 0, ts: 60, from: "0x" + "0".repeat(40), to: W, amount: 5n }] });
  assert.equal(new Ledger(st, cfg([A(1)])).pubChanged, null, "the same list");
  const b = new Ledger(st, cfg([A(1), A(2)]));
  assert.deepEqual(b.pubChanged, { was: 1, now: 2 });
  // round 5: the published addresses classify transfers, so the derivation's are replaced only by a replay of the log
  assert.deepEqual(b.setLists(cfg([A(1), A(2)])), { replay: true });
  b.apply({ from: 2, to: 2, ts: 120, transfers: [], derive: false });
  assert.deepEqual(new Ledger(st, cfg([A(1), A(2)])).pubChanged, { was: 1, now: 2 }, "until the replay has swapped");
  const rp = new Replay(st, cfg([A(1), A(2)])); assert.equal(rp.step(Infinity), true); rp.swap(b);
  const c = new Ledger(st, cfg([A(1), A(2)]));
  assert.equal(c.pubChanged, null, "the live figures were derived with the new list");
  assert.equal(c.s.cursor, 2);
});

test("the relay tells the owner once that the published list changed under its ledger", async (t) => {
  t.mock.method(console, "log", () => {});
  const { Relay } = await import("../relay/worker.js");
  const sent = [], store = new Map(), st = sqlStorage();
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => store.set(k, v), getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {},
    sql: st.sql, transactionSync: st.transactionSync }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const r = new Relay(ctx, { TREASURY: "off", WATCH: { send: async (x) => { sent.push(x); return true; } } });
  await r.ready;
  r.token = { key: "ethereum:0xt" };
  r.ledger = { pubChanged: { was: 196, now: 17690 }, setLists: () => ({ added: 0, dropped: [] }), cfg: { supply: 1 } };
  await r.ledgerFacts({ lists: {}, supply: 1 }, Date.now());
  await r.ledgerFacts({ lists: {}, supply: 1 }, Date.now() + 60e3);
  assert.equal(sent.filter((x) => x.includes("published addresses changed with this deploy (196 on the token's chain before, 17690 now)")).length, 1);
});
