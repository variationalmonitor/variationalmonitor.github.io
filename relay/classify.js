// What an address is, from the chain, as the rehearsal reader decides it (preview/rehearsal.py kinds(), vesting(),
// vesting_owners(), codes()): a wallet (no code, or only an EIP-7702 delegation: 0xef0100 and an address), a DEX pool (a
// contract whose token0() or token1() is the token), a vesting contract (OpenZeppelin's VestingWallet: start(),
// duration() and end() answer, start is set and end is start plus duration; its owner() is the beneficiary, and it locks
// tokens until `end`), or another contract. Asked at the latest block, 100 calls to a batch. And the addresses exchanges
// publish themselves (spec 42 rule (a), pipeline/config/exchange_addresses.json), for the token's chain.

export const SEL = { token0: "0x0dfe1681", token1: "0xd21220a7", start: "0xbe9a6555", duration: "0x0fb5a6b4", end: "0xefbe1c1c", owner: "0x8da5cb5b" };
// Uniswap v4's one pool contract, which holds every v4 pool's tokens (the reader's POOL_MANAGER, Ethereum). Another
// chain's is a launch fact (`pools`).
export const POOL_MANAGER = { ethereum: "0x000000000004444c5dc75cb358380d2e3de08a90" };
const lc = (a) => String(a || "").toLowerCase();
const word = (v) => typeof v === "string" && v.length === 66;

export const isWallet = (code) => !code || code.length <= 2 || (lc(code).startsWith("0xef0100") && code.length === 48);

/** {address: {kind: "wallet" | "pool" | "vesting" | "contract", owner?, until?}} for each address. Throws when an
 *  endpoint fails or leaves a code unanswered (the caller tries again later); a call that reverts is an answer (no). */
export async function kindsOf(rpc, token, addresses, batch = 100, { deadline = null } = {}) {
  const t = lc(token).slice(2), out = {}, contracts = [];
  const list = [...new Set(addresses.map(lc))];
  for (let i = 0; i < list.length; i += batch) {
    const part = list.slice(i, i + batch);
    const codes = await rpc.batch(part.map((a) => ["eth_getCode", [a, "latest"]]), { tolerant: true, deadline });
    part.forEach((a, j) => {
      if (typeof codes[j] !== "string") throw new Error(`no code answered for ${a}`);
      if (isWallet(codes[j])) out[a] = { kind: "wallet" }; else contracts.push(a);
    });
  }
  const per = Math.max(1, Math.floor(batch / 5)), vest = [];
  for (let i = 0; i < contracts.length; i += per) {
    const part = contracts.slice(i, i + per);
    const calls = part.flatMap((a) => ["token0", "token1", "start", "duration", "end"].map((k) => ["eth_call", [{ to: a, data: SEL[k] }, "latest"]]));
    const got = await rpc.batch(calls, { tolerant: true, deadline });
    part.forEach((a, j) => {
      const [t0, t1, s, d, e] = got.slice(j * 5, j * 5 + 5);
      if ([t0, t1].some((v) => word(v) && v.slice(-40).toLowerCase() === t)) { out[a] = { kind: "pool" }; return; }
      if ([s, d, e].every(word) && BigInt(s) > 0n && BigInt(e) === BigInt(s) + BigInt(d)) { out[a] = { kind: "vesting", until: Number(BigInt(e)) }; vest.push(a); return; }
      out[a] = { kind: "contract" };
    });
  }
  for (let i = 0; i < vest.length; i += batch) {
    const part = vest.slice(i, i + batch);
    const got = await rpc.batch(part.map((a) => ["eth_call", [{ to: a, data: SEL.owner }, "latest"]]), { tolerant: true, deadline });
    part.forEach((a, j) => { out[a].owner = word(got[j]) ? "0x" + got[j].slice(-40).toLowerCase() : null; });
  }
  return out;
}

/** The addresses an exchange publishes itself on `chain`, each with the exchange's own page or file it was read from
 *  (the reader's exchange_addresses(): an https source; Ethereum is also written "eth"). */
export function publishedOn(doc, chain) {
  const names = chain === "ethereum" ? ["ethereum", "eth"] : [lc(chain)];
  const out = new Set();
  for (const e of Object.values((doc && doc.exchanges) || {})) {
    for (const a of e.addresses || []) if (names.includes(lc(a.chain)) && String(a.source || "").startsWith("https://")) out.add(lc(a.address));
  }
  return [...out].sort();
}
