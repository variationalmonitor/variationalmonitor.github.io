// The docs watcher: once a minute the relay reads Variational's docs (the address pipeline/sources/docs.py reads) and
// looks in the `$VAR` section for a contract address, and in `Mainnet Contracts`, the page that lists the protocol's
// other contracts, in case the token is added there instead. An address is accepted only after a chain shows an ERC-20
// there whose symbol is VAR; it is stored with where and when it was found, and the owner is told through the watch
// Worker. The addresses already on Mainnet Contracts (the treasury, the vault, the factory, the oracle) are not VAR
// ERC-20s and are checked again once an hour.
//
// A second, different address later: the relay never switches by itself. The first accepted address stays in use; the
// new one, once its chain shows a VAR ERC-20 too, is kept as a conflict with where and when it was seen, the owner is
// told once, and the page keeps reading the first until the owner sets the token by hand (wrangler kv, the operator
// path). A docs edit, a mistake or a takeover of the docs, must not be able to point the live page at another contract.
// An address that is not a VAR ERC-20 (the distributor, a vesting contract, a wallet) is only listed as seen.

export const DOCS_URL = "https://docs.variational.io/llms-full.txt";
export const SECTIONS = ["$VAR", "Mainnet Contracts"];
const ADDR = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
const lc = (a) => String(a || "").toLowerCase();

/** Lines of the page that starts with `# <heading>`, up to the next page (pipeline/sources/docs.py `_section`), or null. */
export function sectionOf(text, heading = "$VAR") {
  const lines = String(text || "").split("\n");
  const start = lines.findIndex((l) => l.trim() === `# ${heading}`);
  if (start < 0) return null;
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (l.startsWith("# ")) break;
    out.push(l);
  }
  return out.join("\n");
}

/** Every address in the sections ({heading: text}): {address, chains (named by an explorer link holding it, else []),
 *  section, line}, the `$VAR` section's first. */
export function candidates(sections, chains) {
  const found = new Map();
  const rows = [];
  for (const [heading, text] of Object.entries(typeof sections === "string" ? { $VAR: sections } : sections)) {
    for (const line of String(text || "").split("\n")) rows.push([heading, line]);
  }
  for (const [section, line] of rows) {
    for (const m of line.matchAll(ADDR)) {
      const a = lc(m[0]);
      const hint = Object.entries(chains).filter(([, c]) => (c.explorer || []).some((host) => new RegExp(`${host.replace(/\./g, "\\.")}/[^\\s)]*${m[0]}`, "i").test(line))).map(([k]) => k);
      const prev = found.get(a);
      if (!prev) found.set(a, { address: a, chains: hint, section, line: line.trim().slice(0, 200) });
      else prev.chains = [...new Set([...prev.chains, ...hint])];
    }
  }
  return [...found.values()];
}

/** The chains to ask about an address: those its link names first, then every other configured one. */
export function order(cand, chains) {
  return [...cand.chains, ...Object.keys(chains).filter((k) => !cand.chains.includes(k))];
}

/** Whether an address's ERC-20 facts make it the token: code, symbol exactly VAR, sane decimals. */
export const isVar = (f) => !!(f && f.code && f.symbol && f.symbol.trim() === "VAR" && Number.isInteger(f.decimals));

/** What a round of checks means for the launch facts. `facts` is the current state {token, chain, source: {token}},
 *  `found` the list of verified VAR contracts this round [{address, chain, decimals, name, line}], `seen` the other
 *  addresses. Returns {accept?, conflicts: [...new], notes: [{key, text}]} — the caller stores and notifies, once per key. */
export function decide(facts, found, at, url) {
  const out = { accept: null, conflicts: [], notes: [] };
  const known = new Set((facts.conflicts || []).map((c) => `${c.chain}:${lc(c.address)}`));
  for (const f of found) {
    const where = { url, section: f.section, line: f.line, at };
    if (!facts.token && !out.accept) {
      out.accept = { token: lc(f.address), chain: f.chain, decimals: f.decimals, name: f.name, symbol: "VAR", found_at: at, where };
      out.notes.push({ key: `found:${f.chain}:${lc(f.address)}`, text: `varmonitor relay: the $VAR contract is in Variational's docs, ${lc(f.address)} on ${f.chain} (ERC-20, symbol VAR, ${f.decimals} decimals), found ${at.slice(0, 16).replace("T", " ")} UTC. The relay now reads it.` });
      continue;
    }
    const inUse = out.accept ? out.accept : facts;
    if (lc(f.address) === lc(inUse.token) && (!inUse.chain || f.chain === inUse.chain)) continue;
    const key = `${f.chain}:${lc(f.address)}`;
    if (known.has(key)) continue;
    known.add(key);
    out.conflicts.push({ address: lc(f.address), chain: f.chain, decimals: f.decimals, seen_at: at, where });
    out.notes.push({ key: `conflict:${key}`, text: `varmonitor relay: a second $VAR contract in Variational's docs, ${lc(f.address)} on ${f.chain} (symbol VAR), beside the one in use, ${lc(inUse.token)} on ${inUse.chain}. Nothing was switched. If the new one is right, set it by hand: wrangler kv key put launch ... --binding OPS --remote.` });
  }
  return out;
}
