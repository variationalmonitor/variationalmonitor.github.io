#!/usr/bin/env node
// The operator's launch tool (spec 49 part C): turns a chain and a token address (and a symbol) into a proposed `launch`
// value for the relay, from public sources only, each fact with its evidence (a transaction or a call a person can open on
// the explorer) and a confidence word. It proposes and never writes: it prints the JSON, a diff against what OPS holds
// (read with wrangler, when asked), and the `wrangler kv key put` line for the operator to run. A guess is printed as a
// guess and left out of the proposed JSON. Run on the owner's Mac:
//
//   node relay/tools/facts.mjs --chain ethereum --token 0x… [--symbol VAR] [--at 2026-12-10T13:00:00Z] [--ops] [--rpc <url> …]
//
// What it finds on the chain (relay/chain.js endpoints, or --rpc):
//   decimals, supply      the token's decimals() and totalSupply() (supply in whole tokens)
//   token_block           the block its code appeared in, by a search on eth_getCode (needs an endpoint with old state)
//   distributor           the contract that pays the most distinct addresses while funded by few (claims look like that;
//                         a DEX pool pays many but is paid by many): its funding and first payment
//   from_block            ten blocks before the distributor's first payment (the rehearsal reader's window)
//   claim_topics          the event the distributor logs most around its first payments
//   pools, vesting        none to add when the largest holders' contracts are DEX pools answering token0() or OpenZeppelin
//                         vesting contracts (the relay finds those itself); any other contract is listed to identify
//   burn                  where tokens were burned so far (0x…dead always counts; the zero address when tokens went there)
// What it leaves to the issuer's own pages, said each time: exclude, exchange, names, at; and the venues to confirm.
// For each of the eleven exchanges (--symbol): whether a spot market with that base exists, since when where the
// exchange says, its last price and 24-hour volume in USD; a market whose price stands apart from the others' median is
// flagged as perhaps another token. A venue enters the proposal only as "to confirm against its listing announcement".
import { execFileSync } from "node:child_process";
import { CHAINS, Rpc, TRANSFER, addrOf, abiString } from "../chain.js";
import { kindsOf } from "../classify.js";

const ZERO = "0x0000000000000000000000000000000000000000", DEAD = "0x000000000000000000000000000000000000dead";
const lc = (a) => String(a || "").toLowerCase();
const hex = (n) => "0x" + n.toString(16);

/** The chain's half: {facts, evidence: [{fact, value, confidence, evidence}], notes} */
export async function chainFacts({ rpc, chain, token, explorer = (CHAINS[chain] && CHAINS[chain].explorer && CHAINS[chain].explorer[0]) || "etherscan.io",
  span = (CHAINS[chain] && CHAINS[chain].span) || 500, maxRequests = 3000 }) {
  const t = lc(token), ev = [], notes = [], facts = { chain, token: t };
  const tx = (h) => `https://${explorer}/tx/${h}`, call = (what) => `${what} on https://${explorer}/token/${t}#readContract`;
  const say = (fact, value, confidence, evidence) => { ev.push({ fact, value, confidence, evidence }); if (confidence !== "guess") facts[fact] = value; };
  // decimals and supply
  const [dec, sup, sym] = await rpc.batch([["eth_call", [{ to: t, data: "0x313ce567" }, "latest"]], ["eth_call", [{ to: t, data: "0x18160ddd" }, "latest"]],
    ["eth_call", [{ to: t, data: "0x95d89b41" }, "latest"]]], { tolerant: true });
  const decimals = typeof dec === "string" && dec.length > 2 ? Number(BigInt(dec)) : null;
  if (decimals !== null) say("decimals", decimals, "certain", call("decimals()"));
  if (decimals !== null && typeof sup === "string" && sup.length > 2) {
    const raw = BigInt(sup), one = 10n ** BigInt(decimals);
    say("supply", raw % one === 0n ? Number(raw / one) : Number(raw) / Number(one), "certain", call("totalSupply()"));
  }
  facts._symbol = abiString(sym);
  // the creation block: the first block with code
  const head = parseInt(await rpc.call("eth_blockNumber", []), 16);
  let lo = 0, hi = head, deployBlock = null;
  const hasCodeAt = async block => {
    const code = await rpc.call("eth_getCode", [t, hex(block)]);
    if (typeof code !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(code)) throw new Error("invalid bytecode response");
    return code.length > 2;
  };
  try {
    if (!Number.isSafeInteger(head) || head < 0 || !await hasCodeAt(head)) throw new Error("no contract code at the reported head");
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (await hasCodeAt(mid)) hi = mid; else lo = mid + 1;
    }
    if (!await hasCodeAt(lo) || (lo > 0 && await hasCodeAt(lo - 1))) throw new Error("deployment boundary not confirmed");
    deployBlock = lo;
    const before = lo > 0 ? `empty at block ${lo - 1} and present at block ${lo}` : "present at chain genesis";
    say("token_block", lo, "certain", `eth_getCode(${t}) is ${before}: https://${explorer}/block/${lo}`);
  } catch (e) {
    notes.push(`token_block: creation block unverified (${String(e.message || e).slice(0, 80)}); check the creation receipt on https://${explorer}/address/${t}`);
  }
  // every Transfer from there to the head
  const logs = [];
  let from = deployBlock ?? Math.max(0, head - 100000), s = span, asked = 0;
  while (from <= head && asked < maxRequests) {
    const to = Math.min(head, from + s - 1);
    asked++;
    let got;
    try { got = await rpc.call("eth_getLogs", [{ address: t, topics: [TRANSFER], fromBlock: hex(from), toBlock: hex(to) }]); } catch (e) {
      if (s > 1) { s = Math.max(1, Math.floor(s / 2)); continue; }
      throw e;
    }
    for (const l of got) if (l.topics && l.topics.length === 3) logs.push({ block: parseInt(l.blockNumber, 16), index: parseInt(l.logIndex, 16), from: addrOf(l.topics[1]), to: addrOf(l.topics[2]), amount: BigInt(l.data), tx: l.transactionHash });
    from = to + 1;
    if (got.length < 1000) s = Math.min(span * 20, s * 2);
  }
  if (from <= head) notes.push(`read the transfers to block ${from - 1} only (${maxRequests} requests); the rest is not in what follows`);
  logs.sort((a, b) => a.block - b.block || a.index - b.index);
  // the distributor: pays the most distinct addresses, paid by few
  const pays = new Map(), paid = new Map(), firstOut = new Map(), firstIn = new Map(), bal = new Map();
  for (const l of logs) {
    if (!pays.has(l.from)) pays.set(l.from, new Set());
    pays.get(l.from).add(l.to);
    if (!paid.has(l.to)) paid.set(l.to, new Set());
    paid.get(l.to).add(l.from);
    if (!firstOut.has(l.from)) firstOut.set(l.from, l);
    if (!firstIn.has(l.to)) firstIn.set(l.to, l);
    bal.set(l.from, (bal.get(l.from) || 0n) - l.amount); bal.set(l.to, (bal.get(l.to) || 0n) + l.amount);
  }
  const cand = [...pays].filter(([a, set]) => a !== ZERO && set.size >= 50 && (paid.get(a) || new Set()).size <= 3).sort((a, b) => b[1].size - a[1].size);
  const withCode = [];
  for (const [a, set] of cand.slice(0, 5)) { const c = await rpc.call("eth_getCode", [a, "latest"]); if (typeof c === "string" && c.length > 2) withCode.push([a, set.size]); }
  if (withCode.length) {
    const [d, n] = withCode[0], next = withCode[1] ? withCode[1][1] : 0, f = firstIn.get(d), p = firstOut.get(d);
    const sure = n >= 5 * Math.max(1, next);
    say("distributor", d, sure ? "likely" : "guess", `a contract that paid ${n.toLocaleString("en-US")} addresses while paid by ${(paid.get(d) || new Set()).size}: funded in ${tx(f.tx)}, first payment ${tx(p.tx)}`);
    if (sure) {
      say("from_block", p.block - 10, "likely", `ten blocks before the distributor's first payment (block ${p.block}, ${tx(p.tx)}), the rehearsal reader's window`);
      // its own event around its first payments
      try {
        const own = await rpc.call("eth_getLogs", [{ address: d, fromBlock: hex(p.block), toBlock: hex(p.block + 100) }]);
        const count = new Map();
        for (const l of own) if (l.topics && l.topics[0]) count.set(l.topics[0], (count.get(l.topics[0]) || 0) + 1);
        const top = [...count].sort((a, b) => b[1] - a[1])[0];
        if (top) say("claim_topics", [top[0]], "likely", `the distributor's most frequent event in blocks ${p.block} to ${p.block + 100} (${top[1]} logs), e.g. ${tx(own.find((l) => l.topics[0] === top[0]).transactionHash)}`);
        else notes.push("claim_topics: the distributor logged nothing of its own around its first payments; leave it out (every log of it is read)");
      } catch { notes.push("claim_topics: the distributor's own logs could not be read; leave it out"); }
    }
  } else notes.push("distributor: no contract pays many addresses while paid by few yet (claims not open?); add it from the issuer's pages");
  // the largest holders: pools and vesting the relay finds itself; other contracts to identify
  const top = [...bal].filter(([a, b]) => a !== ZERO && a !== DEAD && b > 0n).sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0)).slice(0, 100).map(([a]) => a);
  const kinds = top.length ? await kindsOf(rpc, t, top) : {};
  const pools = top.filter((a) => kinds[a] && kinds[a].kind === "pool"), vest = top.filter((a) => kinds[a] && kinds[a].kind === "vesting");
  const other = top.filter((a) => kinds[a] && kinds[a].kind === "contract" && a !== facts.distributor);
  say("pools", [], "likely", `${pools.length} of the 100 largest holders answer token0() or token1() with the token (the relay finds such pools itself)${pools.length ? ": " + pools.join(", ") : ""}`);
  say("vesting", {}, "likely", `${vest.length} OpenZeppelin vesting contracts among the 100 largest holders (the relay finds them, with their owners and ends)${vest.length ? ": " + vest.join(", ") : ""}`);
  if (other.length) notes.push(`${other.length} other contracts among the 100 largest holders to identify on the explorer (an exchange's own contract goes in \`exchange\`, a pool of another kind in \`pools\`, a vesting contract of another shape in \`vesting\`): ${other.join(", ")}`);
  // burns so far
  const burnZero = logs.filter((l) => l.to === ZERO && l.from !== ZERO), burnDead = logs.filter((l) => l.to === DEAD);
  say("burn", burnZero.length ? [ZERO] : [], "likely", `${burnDead.length} transfers to 0x…dead (always counted)${burnZero.length ? `, ${burnZero.length} to the zero address, e.g. ${tx(burnZero[0].tx)}` : ", none to the zero address"}`);
  notes.push("exclude, exchange, names: from the issuer's own pages (where unclaimed tokens are swept; an exchange's own contracts; what the largest holders are called); give `exclude: []` and `exchange: []` once checked, or the claim figures stay hidden");
  return { facts, evidence: ev, notes, transfers: logs.length, head };
}

// ---------- the exchanges ----------
const usd = (x) => (Number.isFinite(x) ? x : null);
/** Each exchange's public market list and ticker for `base`: [{venue, symbol, exists, since, price_usd, volume_24h_usd}] */
export const VENUES = {
  bybit: async (b, get) => { const s = `${b}USDT`, i = await get(`https://api.bybit.com/v5/market/instruments-info?category=spot&symbol=${s}`); if (!i.result || !i.result.list || !i.result.list.length) return null;
    const tk = (await get(`https://api.bybit.com/v5/market/tickers?category=spot&symbol=${s}`)).result.list[0]; return { symbol: s, price: +tk.lastPrice, vol: +tk.turnover24h, quote: "USDT" }; },
  binance: async (b, get) => { const s = `${b}USDT`, tk = await get(`https://api.binance.com/api/v3/ticker/24hr?symbol=${s}`); if (!tk || !tk.lastPrice) return null; return { symbol: s, price: +tk.lastPrice, vol: +tk.quoteVolume, quote: "USDT" }; },
  okx: async (b, get) => { const s = `${b}-USDT`, i = await get(`https://www.okx.com/api/v5/public/instruments?instType=SPOT&instId=${s}`); if (!i.data || !i.data.length) return null;
    const tk = (await get(`https://www.okx.com/api/v5/market/ticker?instId=${s}`)).data[0]; return { symbol: s, price: +tk.last, vol: +tk.volCcy24h, quote: "USDT", since: +i.data[0].listTime || null }; },
  upbit: async (b, get) => { const s = `KRW-${b}`, tk = await get(`https://api.upbit.com/v1/ticker?markets=${s}`); if (!Array.isArray(tk) || !tk.length) return null; return { symbol: s, price: +tk[0].trade_price, vol: +tk[0].acc_trade_price_24h, quote: "KRW" }; },
  bithumb: async (b, get) => { const s = `KRW-${b}`, tk = await get(`https://api.bithumb.com/v1/ticker?markets=${s}`); if (!Array.isArray(tk) || !tk.length) return null; return { symbol: s, price: +tk[0].trade_price, vol: +tk[0].acc_trade_price_24h, quote: "KRW" }; },
  coinbase: async (b, get) => { const s = `${b}-USD`, p = await get(`https://api.exchange.coinbase.com/products/${s}`); if (!p || !p.id) return null;
    const st = await get(`https://api.exchange.coinbase.com/products/${s}/stats`); return { symbol: s, price: +st.last, vol: +st.volume * +st.last, quote: "USD" }; },
  kucoin: async (b, get) => { const s = `${b}-USDT`, tk = await get(`https://api.kucoin.com/api/v1/market/stats?symbol=${s}`); if (!tk.data || !tk.data.last) return null; return { symbol: s, price: +tk.data.last, vol: +tk.data.volValue, quote: "USDT" }; },
  gate: async (b, get) => { const s = `${b}_USDT`, p = await get(`https://api.gateio.ws/api/v4/spot/currency_pairs/${s}`); if (!p || !p.id) return null;
    const tk = (await get(`https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${s}`))[0]; return { symbol: s, price: +tk.last, vol: +tk.quote_volume, quote: "USDT", since: p.buy_start ? +p.buy_start * 1000 : null }; },
  bitget: async (b, get) => { const s = `${b}USDT`, tk = await get(`https://api.bitget.com/api/v2/spot/market/tickers?symbol=${s}`); if (!tk.data || !tk.data.length) return null; return { symbol: s, price: +tk.data[0].lastPr, vol: +tk.data[0].usdtVolume, quote: "USDT" }; },
  mexc: async (b, get) => { const s = `${b}USDT`, tk = await get(`https://api.mexc.com/api/v3/ticker/24hr?symbol=${s}`); if (!tk || !tk.lastPrice) return null; return { symbol: s, price: +tk.lastPrice, vol: +tk.quoteVolume, quote: "USDT" }; },
  hyperliquid: async (b, get) => { const [meta, ctx] = await get("https://api.hyperliquid.xyz/info", { type: "spotMetaAndAssetCtxs" });
    const tok = meta.tokens.find((x) => x.name === b); if (!tok) return null; const u = meta.universe.find((x) => x.tokens[0] === tok.index && x.tokens[1] === 0); if (!u) return null;
    const c = ctx[u.index]; return { symbol: u.name, price: +c.markPx, vol: +c.dayNtlVlm, quote: "USDC" }; },
};

export async function venueFacts({ symbol, get }) {
  const b = String(symbol).toUpperCase(), out = [];
  let krw = null;
  for (const [venue, f] of Object.entries(VENUES)) {
    try { const r = await f(b, get); out.push(r ? { venue, exists: true, ...r } : { venue, exists: false }); } catch (e) {
      // an exchange that answers a symbol it does not list with 400 or 404 (Binance, MEXC, Coinbase, Gate, Bitget, Upbit)
      const m = String(e.message || e);
      out.push(/HTTP 40[04]/.test(m) ? { venue, exists: false } : { venue, exists: null, error: m.slice(0, 80) });
    }
  }
  // KRW at the KRW venues' own USDT rate, as the relay converts it
  try { const u = await get("https://api.upbit.com/v1/ticker?markets=KRW-USDT"); krw = +u[0].trade_price; } catch { /* without it KRW stays unconverted */ }
  for (const v of out) if (v.exists) {
    const fx = v.quote === "KRW" ? (krw ? 1 / krw : null) : 1;
    v.price_usd = fx === null ? null : usd(v.price * fx); v.volume_24h_usd = fx === null ? null : usd(v.vol * fx);
  }
  const prices = out.filter((v) => v.exists && v.price_usd).map((v) => v.price_usd).sort((a, c) => a - c), med = prices.length ? prices[Math.floor(prices.length / 2)] : null;
  for (const v of out) if (v.exists && med && v.price_usd) v.apart = Math.abs(v.price_usd / med - 1) > 0.2;
  return { venues: out, median_usd: med };
}

/** What differs between two launch values, key by key. */
export function diffFacts(old, next) {
  const out = [];
  for (const k of [...new Set([...Object.keys(old || {}), ...Object.keys(next)])].sort()) {
    const a = JSON.stringify((old || {})[k]), b = JSON.stringify(next[k]);
    if (a !== b) out.push(`${k}: ${a === undefined ? "(none)" : a} -> ${b === undefined ? "(kept)" : b}`);
  }
  return out;
}

async function main() {
  const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
  const chain = arg("chain"), token = arg("token"), symbol = arg("symbol"), at = arg("at");
  if (!chain || !CHAINS[chain] || !/^0x[0-9a-fA-F]{40}$/.test(token || "")) { console.error("usage: --chain <ethereum|arbitrum|base|optimism|bsc|hyperevm> --token 0x… [--symbol S] [--at ISO] [--ops]"); process.exit(2); }
  const urls = process.argv.flatMap((x, i) => (x === "--rpc" ? [process.argv[i + 1]] : []));
  const rpc = new Rpc(urls.length ? urls : CHAINS[chain].rpc);
  const c = await chainFacts({ rpc, chain, token });
  const proposal = { ...c.facts };
  delete proposal._symbol;
  if (at) proposal.at = at;
  console.log(`# ${c.facts._symbol || "?"} on ${chain}: ${c.transfers} transfers read to block ${c.head}\n`);
  for (const e of c.evidence) console.log(`${e.confidence.padEnd(8)} ${e.fact}: ${JSON.stringify(e.value)}\n         ${e.evidence}`);
  for (const n of c.notes) console.log(`note     ${n}`);
  if (symbol) {
    const get = async (url, body) => { const r = await fetch(url, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };
    const v = await venueFacts({ symbol, get });
    console.log(`\n# spot markets with base ${symbol.toUpperCase()} (median price $${v.median_usd}); each to confirm against its listing announcement`);
    for (const x of v.venues) console.log(x.exists ? `${x.venue.padEnd(12)} ${x.symbol.padEnd(12)} $${x.price_usd} vol $${Math.round(x.volume_24h_usd || 0).toLocaleString("en-US")}${x.since ? ` since ${new Date(x.since).toISOString().slice(0, 10)}` : ""}${x.apart ? "  STANDS APART: perhaps another token" : ""}` : `${x.venue.padEnd(12)} ${x.exists === false ? "no market" : `not read (${x.error})`}`);
    console.log("venues are left out of the proposal: add those you confirmed as {\"venue\", \"symbol\"}");
  }
  let current = null;
  if (process.argv.includes("--ops")) {
    try { current = JSON.parse(execFileSync("wrangler", ["kv", "key", "get", "launch", "--binding", "OPS", "--remote"], { cwd: new URL("..", import.meta.url).pathname, encoding: "utf8" })); } catch (e) { console.log(`\n(OPS could not be read: ${String(e.message || e).slice(0, 80)})`); }
  }
  const next = { ...(current || {}), ...proposal };
  console.log(`\n# proposed launch value\n${JSON.stringify(next)}`);
  if (current) console.log(`\n# against OPS now\n${diffFacts(current, next).join("\n") || "(the same)"}`);
  console.log(`\n# to put it (run it yourself)\nwrangler kv key put launch '${JSON.stringify(next)}' --binding OPS --remote`);
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], "file://").href) main();
