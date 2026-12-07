// Exact, covered distributor payouts. The site artifact publishes only counts.
export const PAYOUTS_PATH = "/live/genesis-payouts.json";
export const PAYOUT_PAGE_SIZE = 2500;

const UINT = /^(?:0|[1-9]\d{0,14})$/;
const POINTER = /^(?:0|[1-9]\d{0,14}):(?:0|[1-9]\d{0,14}):(?:0|[1-9]\d{0,14})$/;
const PROOF = /^[a-zA-Z0-9_-]{1,128}$/;

export function payoutQuery(params) {
  const names = [...params.keys()];
  if (names.length > 4 || names.length !== new Set(names).size ||
      names.some(name => !["until", "since", "after", "proof"].includes(name))) return null;
  const until = params.get("until"), since = params.get("since"), after = params.get("after"), proof = params.get("proof");
  if (!UINT.test(until || "") || !UINT.test(since || "") || +since > +until) return null;
  if (after === null ? proof !== null : !POINTER.test(after) || !PROOF.test(proof || "")) return null;
  const cursor = after ? after.split(":").map(Number) : [+since, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER];
  if (after && (cursor[0] <= +since || cursor[0] > +until)) return null;
  return { until: +until, since: +since, after: cursor, proof };
}

export function payoutHistory(ledger, facts) {
  const exclude = facts?.lists?.exclude;
  if (!ledger || !facts?.token || !facts.chain || !facts.distributor || !Array.isArray(exclude) ||
      ledger.cfg.key !== `${facts.chain}:${facts.token}` || ledger.s.key !== ledger.cfg.key ||
      !ledger.parts.claims || ledger.stale || ledger.flowsFrom !== facts.from_block || ledger.dist !== facts.distributor ||
      exclude.some(a => !ledger.exclude.has(a)) || new Set(exclude).size !== ledger.exclude.size) return null;
  const generation = ledger.log.generation;
  return generation && !ledger.log.payoutInvalid ? [generation, facts.distributor.slice(2), facts.from_block,
    ...[...new Set(exclude)].sort().map(address => address.slice(2))].join(".") : null;
}

export function payoutSlice(ledger, facts, epoch, query) {
  // A prior generation can still be displayed briefly while a replay or rebuild is in progress.
  const history = payoutHistory(ledger, facts);
  if (!history || ledger.s.cursor !== ledger.cursor || ledger.s.ts <= query.until) return null;
  const first = ledger.s.first_claim;
  const proof = [epoch, ledger.log.generation, query.since, query.until].join("-");
  if (query.proof !== null && query.proof !== proof) return null;
  const key = JSON.stringify([facts.chain, facts.token, facts.distributor, facts.from_block, [...new Set(facts.lists.exclude)].sort(), history]);
  const accepted = ledger.payoutPage(query.after, query.until, PAYOUT_PAGE_SIZE + 1);
  const rows = accepted.slice(0, PAYOUT_PAGE_SIZE).map(r => [r.ts, r.block, r.idx, r.a]);
  const next = accepted.length > PAYOUT_PAGE_SIZE ? rows.at(-1).slice(0, 3).join(":") : null;
  return { token: { address: facts.token, chain: facts.chain, payout_history: history }, key, proof, first_at: first?.ts ?? null,
    since: query.since, until: query.until, rows, next };
}
