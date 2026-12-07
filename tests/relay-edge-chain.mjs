// A JSON-RPC stand-in serving EDGE from the ledger's agreement fixture (relay/fixtures/ledger/edge.json.gz), fast enough
// to play a fortnight through the relay's own code: the token's Transfer logs by block range (with block times and
// hashes), block headers, and what each address answers to the classification calls (relay/classify.js) as the reader
// classified it. Addresses are the fixture's short forms, except the exchanges' published addresses and Uniswap's pool
// contract, served in full, as the chain has them, so the relay's bundled list and its constant meet them. Not a test.
import EXCHANGES from "../pipeline/config/exchange_addresses.json" with { type: "json" };
import { publishedOn, POOL_MANAGER, SEL } from "../relay/classify.js";
import { TRANSFER } from "../relay/chain.js";

export const TOKEN = "0xb0076de78dc50581770bba1d211ddc0ad4f2a241";
const hex = (n) => "0x" + n.toString(16);
const short = (a) => "0x" + a.slice(2, 8) + "0".repeat(28) + a.slice(-6);
const pad = (a) => "0x" + "0".repeat(24) + a.slice(2);
const word = (x) => "0x" + BigInt(x).toString(16).padStart(64, "0");
const hashOf = (b) => "0x" + b.toString(16).padStart(64, "0");
// the vesting contracts' end, which the fixture does not keep: after both of its as-of times, as their real ends are
export const VEST_END = 1806513119;

export function edgeChain(fx) {
  const full = new Map([...publishedOn(EXCHANGES, "ethereum"), POOL_MANAGER.ethereum].map((a) => [short(a), a]));
  const serve = (a) => full.get(a) || a;
  const list = fx.list, I = fx.inputs, blocks = list.map((t) => t.block);
  const code = new Map();
  for (const [a, w] of Object.entries(I.wallet)) if (!w) code.set(serve(a), {});
  for (const [a, k] of Object.entries(I.kind)) if (k !== "wallet") code.set(serve(a), {});
  for (const a of I.pools) code.set(serve(a), a === short(POOL_MANAGER.ethereum) ? {} : { [SEL.token0]: pad(TOKEN) });
  for (const [c, o] of Object.entries(I.vesting)) code.set(serve(c), { [SEL.start]: word(VEST_END - 31536000), [SEL.duration]: word(31536000), [SEL.end]: word(VEST_END), [SEL.owner]: pad(serve(o)) });
  for (const a of [I.distributor, ...I.exchange]) if (!code.has(serve(a))) code.set(serve(a), {});
  // the token's own calls: decimals, totalSupply, symbol, name
  const abi = (t) => "0x" + (32).toString(16).padStart(64, "0") + t.length.toString(16).padStart(64, "0") + Buffer.from(t).toString("hex").padEnd(64, "0");
  code.set(TOKEN, { "0x313ce567": word(18), "0x18160ddd": word(BigInt(I.supply) * 10n ** 18n), "0x95d89b41": abi("EDGE"), "0x06fdde03": abi("Edge") });
  const lower = (b) => { let lo = 0, hi = blocks.length; while (lo < hi) { const m = (lo + hi) >> 1; if (blocks[m] < b) lo = m + 1; else hi = m; } return lo; };
  // The archival base also uses estimated dates for some transfers. Its consecutive logs can name different
  // dates for one block, and some estimates overlap the next block. A JSON-RPC stand-in must instead return one
  // chronological timestamp per block through both its headers and its optional log metadata.
  const blockTimes = new Map();
  let lastTime = 0;
  for (const t of list) {
    lastTime = Math.max(lastTime, t.ts);
    blockTimes.set(t.block, lastTime);
  }
  const tsOf = (b) => { const i = lower(b + 1) - 1; return i >= 0 ? blockTimes.get(blocks[i]) : 0; };
  const state = { head: null, calls: 0 };
  const log = (t) => ({ address: TOKEN, topics: [TRANSFER, pad(serve(t.from)), pad(serve(t.to))], data: word(t.amount), blockNumber: hex(t.block), logIndex: hex(t.index),
    transactionHash: hashOf(t.block * 10000 + t.index), blockHash: hashOf(t.block), blockTimestamp: hex(blockTimes.get(t.block)), removed: false });
  const answer = ({ id, method, params }) => {
    state.calls++;
    if (method === "eth_getBlockByNumber") {
      const n = params[0] === "latest" ? state.head : parseInt(params[0], 16);
      return { id, result: { number: hex(n), timestamp: hex(tsOf(n)), hash: hashOf(n) } };
    }
    if (method === "eth_getLogs") {
      const f = params[0];
      if (String(f.address).toLowerCase() !== TOKEN || !f.topics || f.topics[0] !== TRANSFER) return { id, result: [] };
      const a = parseInt(f.fromBlock, 16), b = parseInt(f.toBlock, 16);
      return { id, result: list.slice(lower(a), lower(b + 1)).map(log) };
    }
    // the token has code from its first block on (a search for its creation block finds it)
    if (method === "eth_getCode" && params[0] === TOKEN) return { id, result: params[1] === "latest" || parseInt(params[1], 16) >= list[0].block ? "0x6080" : "0x" };
    if (method === "eth_getCode") return { id, result: code.has(params[0]) ? "0x6080" : "0x" };
    if (method === "eth_blockNumber") return { id, result: hex(state.head) };
    if (method === "eth_call") {
      const c = code.get(params[0].to), v = c && c[params[0].data];
      return v ? { id, result: v } : { id, error: { code: 3, message: "execution reverted" } };
    }
    return { id, error: { code: -32601, message: "no such method" } };
  };
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, state, serve, tsOf, canon: (a) => (full.has(short(a)) && full.get(short(a)) === a ? short(a) : a) };
}
