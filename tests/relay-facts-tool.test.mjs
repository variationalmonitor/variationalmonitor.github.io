// The operator's launch tool (spec 49 part C, relay/tools/facts.mjs), on fixtures only: a dry run on EDGE from the
// agreement fixture's stand-in chain proposes exactly the facts the agreement tests use, where the chain can say them;
// the exchanges' recorded answers for base EDGE flag the four markets of another token called EDGE; the diff against OPS;
// and it never writes (no `put` is run, only printed). No venue, chain endpoint or Omni API is called.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chainFacts, venueFacts, diffFacts } from "../relay/tools/facts.mjs";
import { Rpc } from "../relay/chain.js";
import { loadFixture } from "./relay-ledger-fixture.mjs";
import { edgeChain, TOKEN } from "./relay-edge-chain.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

test("a dry run on EDGE: the chain's facts, each with its evidence, equal to the agreement tests' where the chain can say them", { timeout: 120000 }, async () => {
  const fx = loadFixture(path.join(HERE, "..", "relay", "fixtures", "ledger", "edge.json.gz")), I = fx.inputs, chain = edgeChain(fx), S = chain.serve;
  chain.state.head = fx.bases[0].block + 2;
  const rpc = new Rpc(["https://a.example", "https://b.example"], { fetchImpl: chain.fetchImpl });
  const r = await chainFacts({ rpc, chain: "ethereum", token: TOKEN });
  // the facts tests/relay-ledger-worker.test.mjs opens the relay with
  const agreed = { chain: "ethereum", token: TOKEN, decimals: 18, supply: I.supply, token_block: fx.list[0].block, distributor: S(I.distributor), from_block: I.flows_from,
    pools: [], vesting: {}, burn: [] };
  const { _symbol, ...facts } = r.facts;
  assert.equal(_symbol, "EDGE");
  assert.deepEqual(facts, agreed);
  const by = Object.fromEntries(r.evidence.map((e) => [e.fact, e]));
  assert.equal(by.token_block.confidence, "certain");
  assert.match(by.distributor.evidence, /^a contract that paid 92,3\d\d addresses while paid by \d: funded in https:\/\/etherscan\.io\/tx\/0x[0-9a-f]{64}, first payment https:\/\/etherscan\.io\/tx\//);
  assert.equal(by.distributor.confidence, "likely");
  assert.match(by.pools.evidence, /^\d+ of the 100 largest holders answer token0\(\)/);
  assert.match(by.vesting.evidence, /OpenZeppelin vesting contracts among the 100 largest holders/);
  // where it differs from the agreement tests' facts: what only the issuer's pages say, and the claim event the stand-in does not log
  assert.ok(r.notes.some((n) => n.startsWith("exclude, exchange, names: from the issuer's own pages")));
  assert.ok(r.notes.some((n) => n.startsWith("claim_topics: the distributor logged nothing")));
  assert.ok(r.notes.some((n) => /other contracts among the 100 largest holders to identify/.test(n) && n.includes(S(I.exchange[0]))), "edgeX's spot contract is among those to identify");
});

test("the exchanges for base EDGE: nine list one, and the four whose price stands apart are another token's", async () => {
  const rec = JSON.parse(readFileSync(path.join(HERE, "..", "relay", "fixtures", "tools", "venues_EDGE.json"), "utf8")).answers;
  const get = async (url, body) => {
    const a = rec[url + (body ? " " + JSON.stringify(body) : "")];
    if (!a) throw new Error(`not recorded: ${url}`);
    if (a.status >= 400) throw new Error(`HTTP ${a.status}`);
    return JSON.parse(a.text);
  };
  const v = await venueFacts({ symbol: "edge", get });
  const by = Object.fromEntries(v.venues.map((x) => [x.venue, x]));
  assert.deepEqual(v.venues.filter((x) => x.exists).map((x) => x.venue), ["bybit", "okx", "upbit", "bithumb", "coinbase", "kucoin", "gate", "bitget", "mexc"]);
  assert.deepEqual(v.venues.filter((x) => x.exists === false).map((x) => x.venue), ["binance", "hyperliquid"]);
  assert.deepEqual(v.venues.filter((x) => x.apart).map((x) => x.venue), ["upbit", "bithumb", "coinbase", "gate"], "edgeX's EDGE is about $0.21; theirs about $0.07");
  assert.ok(Math.abs(v.median_usd - 0.2058) < 0.01);
  assert.ok(by.okx.since > 0, "OKX gives its listing time");
  assert.ok(by.upbit.price_usd < 0.1 && by.upbit.volume_24h_usd > 0, "KRW at Upbit's own USDT rate");
});

test("the diff against OPS, and nothing is written: the tool only prints the put", () => {
  assert.deepEqual(diffFacts({ token: "0xa", pools: [] }, { token: "0xa", pools: ["0xb"], supply: 5 }), ["pools: [] -> [\"0xb\"]", "supply: (none) -> 5"]);
  const src = readFileSync(path.join(HERE, "..", "relay", "tools", "facts.mjs"), "utf8");
  assert.ok(!/execFileSync\("wrangler", \["kv", "key", "put"/.test(src) && !/"put", "launch"/.test(src), "no put is run");
  assert.match(src, /wrangler kv key put launch '\$\{JSON\.stringify\(next\)\}' --binding OPS --remote/);
});


test("deployment-block evidence needs contract code at the boundary", async () => {
  const t = '0x' + 'ab'.repeat(20);
  async function propose(codeAt) {
    const rpc = {
      batch: async () => [null, null, null],
      async call(method, params) {
        if (method === 'eth_blockNumber') return '0x14';
        if (method === 'eth_getCode') return codeAt(Number(params[1]));
        if (method === 'eth_getLogs') return [];
        throw new Error(method);
      },
    };
    return chainFacts({ rpc, chain: 'arbitrum', token: t, maxRequests: 0 });
  }
  const missing = await propose(() => '0x');
  assert.equal(missing.facts.token_block, undefined);
  assert.ok(missing.notes.some(n => n.includes('creation block unverified')));
  assert.equal((await propose(n => n < 20 ? '0x' : '0x6000')).facts.token_block, 20);
  assert.equal((await propose(() => '0x6000')).facts.token_block, 0);
  let atBoundary = 0;
  const changed = await propose(n => n === 12 && ++atBoundary >= 2 ? '0x' : n >= 12 ? '0x6000' : '0x');
  assert.equal(changed.facts.token_block, undefined);
});
