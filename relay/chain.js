// The chain: public JSON-RPC endpoints, at least two per chain, tried in turn; a reader that follows logs from a block
// onward; and what its logs become for readers (the token's transfers, the distributor's own logs, the Protocol
// Treasury's USDC in and out). Nothing here classifies an address: the page applies the transfers to its base.

export const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const ZERO = "0x0000000000000000000000000000000000000000";
export const DEAD = "0x000000000000000000000000000000000000dead";

// Public endpoints only, no key (each answered eth_chainId and a batch on 4 Dec 2026). `confirm`: blocks held back from
// the head (Ethereum reorganises a block or two; the rollups' sequencers do not). `span`: blocks per eth_getLogs, halved
// when an endpoint refuses the range. `lookback`: about an hour of blocks, where a token found or set without a
// starting block is read from. `explorer`: the explorer whose links in Variational's docs name the chain. `slot`: seconds
// a block, for the time of a block the reader stopped at short of the head (the ledger's figures are as of that block).
export const CHAINS = {
  arbitrum: { id: 42161, rpc: ["https://arbitrum.gateway.tenderly.co", "https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"],
    confirm: 0, span: 7200, lookback: 14400, explorer: ["arbiscan.io"], slot: 0.25 },
  ethereum: { id: 1, rpc: ["https://ethereum-rpc.publicnode.com", "https://mainnet.gateway.tenderly.co", "https://eth.drpc.org"],
    confirm: 2, span: 500, lookback: 300, explorer: ["etherscan.io"], slot: 12 },
  base: { id: 8453, rpc: ["https://mainnet.base.org", "https://base-rpc.publicnode.com", "https://base.gateway.tenderly.co"],
    confirm: 0, span: 2000, lookback: 1800, explorer: ["basescan.org"], slot: 2 },
  optimism: { id: 10, rpc: ["https://mainnet.optimism.io", "https://optimism-rpc.publicnode.com"],
    confirm: 0, span: 2000, lookback: 1800, explorer: ["optimistic.etherscan.io"], slot: 2 },
  bsc: { id: 56, rpc: ["https://bsc-dataseed.bnbchain.org", "https://bsc-rpc.publicnode.com"],
    confirm: 2, span: 2000, lookback: 4800, explorer: ["bscscan.com"], slot: 0.75 },
  hyperevm: { id: 999, rpc: ["https://rpc.hyperliquid.xyz/evm", "https://hyperliquid.drpc.org"],
    confirm: 0, span: 1000, lookback: 3600, explorer: ["hyperevmscan.io", "purrsec.com"], slot: 1 },
};

// The Protocol Treasury (Variational's docs) and native USDC on Arbitrum
export const TREASURY = { chain: "arbitrum", address: "0x5e91b40467fb8902c46a7b6cb90482363188d645", usdc: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", decimals: 6 };

const lc = (a) => String(a || "").toLowerCase();
const hex = (n) => "0x" + n.toString(16);
const short = (e) => String((e && e.message) || e).slice(0, 160);
export const pad = (a) => "0x" + "0".repeat(24) + lc(a).slice(2);
export const addrOf = (topic) => "0x" + String(topic).slice(-40).toLowerCase();
export const isoS = (ms) => new Date(ms).toISOString().slice(0, 19) + "Z";

export class RangeRefused extends Error {}
const RANGE = /range|too many|more than|limit exceeded|response size|timed out|10000|query returned/i;
/** An endpoint that serves the head and recent ranges but refuses a range starting further back (item 10, 4 Dec 2026:
 *  publicnode's free tier answers "-32602 Archive requests require a personal token. Get one at: ..."). Not a lagging or
 *  a failing endpoint: how far back it serves is learned from its answers (`Rpc.reach`). */
export class ArchiveRefused extends Error {}
/** A range whose read outlasted its share of the poll (round 13: a backlog of thousands of logs took the whole poll and
 *  was halved only the next one): halved and read again within the poll, like a range refused. */
export class RangeSlow extends Error {}
const ARCHIVE = /archive|personal token|pruned|history is not available|historical state/i;
/** What may be shown of an endpoint's failure (S08): never its own text (a keyed provider may echo its key or more in
 *  an error), only a category and a code. A JSON-RPC error: its code and range, archive, revert or error. Anything else
 *  the request threw: HTTP and the status, timeout, or no answer. Errors made here carry `safe`. */
const safeRpc = (err) => { const m = String((err && err.message) || ""); return `${Number.isFinite(err && err.code) ? err.code : "?"} ${RANGE.test(m) ? "range" : ARCHIVE.test(m) ? "archive" : /revert/i.test(m) ? "revert" : "error"}`; };
const mark = (e) => { e.safe = true; return e; };
const safeText = (e) => {
  if (e && e.safe) return e.message;
  const m = String((e && e.message) || "");
  if ((e && e.name === "TimeoutError") || /timed? ?out|aborted/i.test(m)) return "timeout";
  if (/^HTTP \d{3}$/.test(m)) return m;
  return "no answer";
};
// Providers also use range-error responses for a timeout or a throttle. A different endpoint or a later poll may serve
// the very same width. Keep only the safe category and this distinction.
const rangeRefusal = (error) => {
  const e = mark(new RangeRefused(safeRpc(error)));
  e.throttled = /too many requests|rate[- ]limit/i.test(error.message || "");
  e.temporary = e.throttled || /timed out/i.test(error.message || "");
  return e;
};

/** No second endpoint holding a range's last block confirmed an empty list (the range waits, or is read shorter). */
export class Unconfirmed extends Error {}
// how long a refusal is remembered: the endpoint's reach may grow back (a plan, a load balancer's other server)
const REACH_MS = 600e3;
// the widest range a reader reads before it has read one (round 13: it learns the endpoints' pace from there)
const FIRST_SPAN = 1000;
// Recheck a provider's range limit after ten polls that actually handed over blocks.
const LIMIT_POLLS = 10;
// how far the second of the endpoints that surely serve a range may trail the second serving head and still end it
const SURE_GAP = 4;

// Some RPCs silently return the first 10,000 events. Even identical lists at that ceiling cannot prove that a
// range is complete. Count the original response, before removing or deduplicating any log.
const LOG_RESULT_CAP = 10000;
const cappedLogs = logs => Array.isArray(logs) && logs.length >= LOG_RESULT_CAP;
const logCapRefusal = () => Object.assign(mark(new RangeRefused("eth_getLogs reached the 10,000-log result cap")), {
  temporary: false,
  resultCap: true,
});

const HEADER_BATCH_LIMIT = /batch (?:size|limit|is not supported|not supported|too (?:large|long))|too many (?:batch (?:calls|requests)|(?:calls|requests) in (?:a |the )?batch)|response size limit/i;
const HEADER_BATCH_MAX = /\b(?:max(?:imum)?(?: batch size)?(?: is|:|=)?|limited to)\s*(\d{1,4})\b/i;
class HeaderBatchRefused extends Error {}

function headerBatchFailure(body) {
  const messages = [].concat(body).map(r => String(r?.error?.message || ""));
  const limited = messages.find(message => HEADER_BATCH_LIMIT.test(message));
  if (limited) return Object.assign(mark(new HeaderBatchRefused("block header batch limit")), {
    max: Number(limited.match(HEADER_BATCH_MAX)?.[1]) || null,
  });
  if (messages.some(message => /\brate[- ]limit|too many requests\b/i.test(message))) return mark(new Error("block header rate limit"));
  if (messages.some(message => /timed? ?out|request timeout/i.test(message))) return mark(new Error("timeout"));
  return null;
}

const failedHeaderReply = reply => reply && typeof reply === "object" && !("result" in reply) && typeof reply.error === "object" &&
  Number.isInteger(reply.error?.code) && typeof reply.error.message === "string" && headerBatchFailure(reply);

function strictHeaderWidthRefusal(body, count) {
  const replies = [].concat(body), ids = replies.map(reply => reply?.id);
  const whole = ids.length === 1 && ids[0] === null;
  const addressed = ids.length > 0 && new Set(ids).size === ids.length &&
    ids.every(id => Number.isInteger(id) && id >= 0 && id < count);
  if ((!whole && !addressed) || !replies.every(reply => failedHeaderReply(reply) instanceof HeaderBatchRefused)) return null;
  return headerBatchFailure(replies);
}

// A 400 is a width refusal only if its bounded JSON body explicitly describes the batch limit.
async function headerBatchBadRequest(response, strictCount = null) {
  const stream = response.body?.getReader();
  if (!stream) return null;
  const decoder = new TextDecoder();
  let size = 0, body = "";
  try {
    for (;;) {
      const { done, value } = await stream.read();
      if (done) {
        const reply = JSON.parse(body + decoder.decode());
        return strictCount === null ? headerBatchFailure(reply) : strictHeaderWidthRefusal(reply, strictCount);
      }
      size += value.byteLength;
      if (size > 4096) { void stream.cancel().catch(() => {}); return null; }
      body += decoder.decode(value, { stream: true });
    }
  } catch { return null; }
  finally { stream.releaseLock(); }
}

function classificationResult(method, reply) {
  if (reply?.error == null) return typeof reply?.result === "string" && /^0x(?:[a-f0-9]{2})*$/i.test(reply.result) ? reply.result : undefined;
  if (method !== "eth_call" || reply.result != null) return undefined;
  const { error } = reply;
  if (typeof error !== "object" || Array.isArray(error) || !Number.isInteger(error.code) || typeof error.message !== "string") return undefined;
  const { code, message } = error;
  if ([429, -32005, -32002, -32003, -32600, -32601, -32602, -32603].includes(code) ||
      HEADER_BATCH_LIMIT.test(message) ||
      /rate[- ]limit|throttl|time.?out|quota|overload|unavailable|too many requests|internal(?: server)? error|gateway|connection|limit exceeded/i.test(message)) return undefined;
  return code === 3 || /^execution reverted(?:$|[ :])/i.test(message) ? null : undefined;
}

function classificationReplies(calls, replies) {
  const members = new Map();
  for (const reply of replies) if (reply) members.set(reply.id, members.has(reply.id) ? undefined : reply);
  return calls.map(([method], id) => classificationResult(method, members.get(id)));
}

/** JSON-RPC over the endpoints of one chain: the last one that answered first, the next on any failure. */
export class Rpc {
  constructor(urls, { fetchImpl = (...a) => fetch(...a), timeoutMs = 8000, retryWindowMs = 0, ua = "variational-monitor-relay (+https://varmonitor.xyz)" } = {}) {
    if (!urls || !urls.length) throw new Error("no endpoints");
    this.urls = urls; this.fetchImpl = fetchImpl; this.timeoutMs = timeoutMs; this.retryWindowMs = retryWindowMs; this.ua = ua; this.at = 0;
    // `by`: per endpoint (its host only: a keyed endpoint's key is in its path or query, never shown), each request and
    // how it ended: ok, http_429, http_5xx, http (another status), timeout, empty (an empty eth_getLogs another endpoint
    // answered with logs), range (refused as too wide), other
    this.stats = { requests: 0, failures: 0, last_error: null, endpoint: null, by: {} };
    // per endpoint, how far back from its own head it serves eth_getLogs (item 10): `no` the shallowest depth refused as
    // an archive request (blocks from its head to the range's first block), `ok` the deepest served, `at` when refused
    this.reach = {};
    this.throttled = new Map();
    this.codeLimits = Object.create(null);
  }

  /** What endpoint i's answers to eth_getLogs say about how far back it serves (item 10), from its head this poll. */
  noteLogs(i, calls, answers, now = Date.now()) {
    const top = this.headOf instanceof Map ? (this.headOf.get(i) ?? Math.max(-Infinity, ...this.headOf.values())) : NaN;
    calls.forEach(([method, params], j) => {
      if (method !== "eth_getLogs" || !params || !params[0] || !Number.isFinite(top)) return;
      const a = answers[j], depth = top - parseInt(params[0].fromBlock, 16);
      if (!Number.isFinite(depth)) return;
      const r = this.reach[i] || (this.reach[i] = { no: Infinity, ok: -Infinity, at: 0 });
      if (a && a.error && ARCHIVE.test(a.error.message || "")) {
        r.no = Math.min(r.no, Math.max(0, depth)); r.at = now; this.count(i, "archive");
        // (after a refusal, sure only as deep as it has answered since: refusals that come and go make an endpoint no
        // sure second for a range's end; round 13)
        r.refusedAt = now; r.okAfter = -Infinity;
      }
      else if (a && Array.isArray(a.result)) { r.ok = Math.max(r.ok, depth); if (r.ok >= r.no) r.no = Infinity; r.okAfter = Math.max(r.okAfter ?? -Infinity, depth); }
    });
  }

  /** Whether endpoint i serves eth_getLogs from block `from`: unknown, or shallower than the depth it refused (within
   *  REACH_MS), counts as serving. */
  serves(i, from, top = this.headOf instanceof Map ? this.headOf.get(i) : undefined, now = Date.now()) {
    const r = this.reach[i];
    if (!r || r.no === Infinity || from === null || from === undefined) return true;
    if (now - r.at > REACH_MS) { r.no = Infinity; return true; }
    return top === undefined || top - from < r.no;
  }

  /** Whether endpoint i surely serves a range from block `from`: it has refused no range this deep or shallower within
   *  REACH_MS, or it has answered a range this deep since its last refusal (round 13: an endpoint whose refusals come and
   *  go, counted serving after one deeper answer, was taken as the second head and the range waited for a confirmation
   *  it refused). */
  servesSurely(i, from, top = this.headOf instanceof Map ? this.headOf.get(i) : undefined, now = Date.now()) {
    if (!this.serves(i, from, top, now)) return false;
    const r = this.reach[i];
    if (!r || !r.refusedAt || now - r.refusedAt > REACH_MS || from === null || from === undefined || top === undefined) return true;
    return top - from <= r.okAfter;
  }

  /** The depth endpoint i refused at (for a reader's line), or null. */
  refusedAt(i) { const r = this.reach[i]; return r && r.no !== Infinity ? r.no : null; }

  count(i, kind) {
    const host = new URL(this.urls[i]).host, b = this.stats.by[host] || (this.stats.by[host] = { requests: 0 });
    if (kind === "request") b.requests++; else b[kind] = (b[kind] || 0) + 1;
  }

  kindOf(e) {
    const m = String((e && e.message) || e);
    if (e instanceof RangeRefused) return "range";
    if (e instanceof ArchiveRefused) return "archive";
    if ((e && e.name === "TimeoutError") || /timed? ?out|aborted/i.test(m)) return "timeout";
    const st = m.match(/HTTP (\d{3})/);
    if (st) return st[1] === "429" ? "http_429" : st[1][0] === "5" ? "http_5xx" : "http";
    return "other";
  }

  /** calls: [[method, params], ...] -> results in order. One HTTP request (a batch) per endpoint tried. A range refused
   *  by the endpoint throws RangeRefused at once (the caller narrows the range); anything else moves to the next.
   *  `tolerant: true` maps errors to null. */
  async batch(calls, { tolerant = false, deadline = null, only = null, share = false, first = null, retry429 = true } = {}) {
    if (this.admit && !this.admit()) throw mark(new Error("public Treasury capacity is reserved"));
    let last = null, k = 0;
    // `only`: the endpoints to ask first (a reader's logs: those not known to refuse ranges this far back, item 10); the
    // others after them, last (round 3, defect 5: refusals come and go, and an endpoint never asked is never seen back)
    // (`first`: the endpoint to ask first, the others after it as usual: lookups split across endpoints, round 13)
    const ord = first !== null && first !== undefined ? [first, ...this.order().filter((i) => i !== first)] : this.order(), seq = only ? [...ord.filter((k) => only(k)), ...ord.filter((k) => !only(k))] : ord, again = [];
    // (an endpoint that answered HTTP 429 is asked once more at the end, after a short pause, while time is left: round 13,
    // two serving endpoints each throttled once left a range unread for a poll)
    for (let q = 0; q < seq.length + again.length; q++) {
      const i = q < seq.length ? seq[q] : again[q - seq.length];
      if (this.paused(i)) { last = mark(new Error("HTTP 429")); k++; continue; }
      if (q === seq.length) { const pause = Math.min(250, Math.floor(this.wait(deadline) / 4)); if (pause < 5) break; await new Promise((r) => setTimeout(r, pause)); }
      // a caller with a deadline (the ledger's share of a tick) waits no longer than it, however many endpoints are slow;
      // with `share`, each endpoint at most its share of what is left, so a hung first one leaves the others time (round 4)
      const left = this.urls.length - k++;
      const wait = share && deadline !== null ? Math.min(this.timeoutMs, Math.max(Math.min(300, deadline - Date.now()), (deadline - Date.now()) / left)) : this.wait(deadline);
      if (wait <= 0) throw mark(new Error(`no endpoint answered within the time left${last ? `: ${safeText(last)}` : ""}`));
      const url = this.urls[i];
      if (this.admit && !this.admit()) throw mark(new Error("public Treasury capacity is reserved"));
      this.stats.requests++; this.count(i, "request");
      try {
        const body = calls.map(([method, params], id) => ({ jsonrpc: "2.0", id, method, params }));
        const res = await this.fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", "user-agent": this.ua },
          body: JSON.stringify(calls.length === 1 ? body[0] : body), signal: AbortSignal.timeout(Math.max(1, Math.floor(wait))) });
        this.noteHttp(i, res, calls);
        if (!res.ok) throw mark(new Error(`HTTP ${res.status}`));
        let out;
        try { out = await res.json(); } catch { throw mark(new Error("no JSON answer")); }
        if (!Array.isArray(out)) out = [out];
        const byId = new Map(out.map((r) => [r && r.id, r]));
        const results = calls.map((_, id) => byId.get(id));
        if (results.some((r) => !r)) throw mark(new Error("missing answer"));
        this.noteLogs(i, calls, results);
        if (calls.some(([method], j) => method === "eth_getLogs" && cappedLogs(results[j].result))) throw logCapRefusal();
        if (tolerant) { this.at = i; this.stats.endpoint = new URL(url).host; this.count(i, "ok"); return results.map((r) => (r.error ? null : r.result)); }
        const bad = results.find((r) => r.error);
        if (bad) {
          const msg = safeRpc(bad.error);
          if (RANGE.test(bad.error.message || "")) throw rangeRefusal(bad.error);
          if (ARCHIVE.test(bad.error.message || "")) throw mark(new ArchiveRefused(msg));
          throw mark(new Error(msg));
        }
        if (results.some((r) => r.result === null || r.result === undefined)) throw mark(new Error("empty result"));
        this.at = i;
        this.stats.endpoint = new URL(url).host;
        this.count(i, "ok");
        return results.map((r) => r.result);
      } catch (e) {
        this.count(i, this.kindOf(e));
        if (e instanceof RangeRefused && !e.temporary) { this.stats.last_error = `${new URL(url).host}: ${safeText(e)}`; throw e; }
        last = e;
        this.stats.failures++;
        this.stats.last_error = `${new URL(url).host}: ${safeText(e)}`;
        if (retry429 && q < seq.length && /HTTP 429/.test(String(e && e.message))) again.push(i);
      }
    }
    if (last instanceof RangeRefused) throw last;
    throw mark(new Error(`no endpoint answered: ${last ? safeText(last) : "none asked"}`));
  }

  async call(method, params, { deadline = null } = {}) { return (await this.batch([[method, params]], { deadline }))[0]; }

  // Share a provider's throttle across every duty using this RPC. One unadvertised 429 still gets the existing
  // short retry. Repeated 429s or an explicit Retry-After defer only that provider, never its independent peers.
  paused(i, now = Date.now()) { return (this.throttled.get(sourceId(this, i))?.until || 0) > now; }

  explicitPauses(now) {
    return Object.fromEntries([...this.throttled].filter(([, v]) => Number.isSafeInteger(v.explicitUntil) && v.explicitUntil > now)
      .map(([host, v]) => [host, v.explicitUntil]));
  }

  restorePauses(saved, now = Date.now()) {
    for (const host of new Set(this.urls.map((_, i) => sourceId(this, i)))) {
      const until = saved[host], old = this.throttled.get(host);
      if (Number.isSafeInteger(until) && until > now && until > (old?.explicitUntil || 0))
        this.throttled.set(host, { strikes: old?.strikes || 1, at: now, until: Math.max(old?.until || 0, until), explicitUntil: until });
    }
  }

  codeBatchLimit(i) { return this.codeLimits[sourceId(this, i)] ?? Infinity; }

  rememberCodeLimit(i, max) {
    if (!Number.isSafeInteger(max) || max <= 0 || max >= this.codeBatchLimit(i)) return;
    this.codeLimits[sourceId(this, i)] = max;
    this.onCodeLimit?.();
  }

  noteHttp(i, res, calls) {
    const host = sourceId(this, i), old = this.throttled.get(host), now = Date.now();
    if (res.ok) {
      // A request sent before the 429 can answer after it. Its success cannot lift a provider's explicit delay.
      if (!(old?.explicitUntil > now)) this.throttled.delete(host);
      return;
    }
    if (res.status !== 429) return;
    this.onThrottle?.(host, now, calls);
    const raw = res.headers?.get("Retry-After");
    const hint = raw && (/^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now);
    const explicit = Number.isFinite(hint) && hint > 0;
    const strikes = (old && now - old.at < 60000 ? old.strikes : 0) + 1;
    const delay = explicit ? hint :
      Math.min(30000, strikes > 1 ? this.retryWindowMs * 2 ** Math.min(5, strikes - 2) : 0);
    const explicitUntil = Math.max(old?.explicitUntil || 0, explicit ? now + hint : 0);
    this.throttled.set(host, { strikes, at: now, until: Math.max(old?.until || 0, now + delay), explicitUntil });
    if (Number.isSafeInteger(explicitUntil) && explicitUntil > (old?.explicitUntil || 0)) this.onPause?.(explicitUntil);
  }

  /** The order endpoints are asked in: the last one that answered, then those that answered the last heads (the highest
   *  first), then the rest (an endpoint that did not answer its head in time, slow or down, is asked last). */
  order() {
    const out = [this.at];
    for (const i of this.alive || []) if (!out.includes(i)) out.push(i);
    for (let i = 0; i < this.urls.length; i++) if (!out.includes(i)) out.push(i);
    return out;
  }

  /** The host of endpoint i (its key, if any, is in its path or query, never shown). */
  host(i) { return new URL(this.urls[i]).host; }
  source(i) { return sourceId(this, i); }

  /** How long one request may wait: the endpoint timeout, or what is left before `deadline` (ms since the epoch). */
  wait(deadline) { return deadline === null || deadline === undefined ? this.timeoutMs : Math.min(this.timeoutMs, deadline - Date.now()); }

  /** Calls to endpoint `i` alone, no fallback: results in order, null for a call it answered with an error (a range it
   *  refuses throws RangeRefused; no answer at all throws). With execution classification, null is a confirmed
   *  EVM revert and undefined is an unresolved member. */
  async batchAt(i, calls, { deadline = null, again = true, execution = false, uniqueIds = false, optionalLast = false } = {}) {
    if (this.admit && !this.admit()) throw mark(new Error("public Treasury capacity is reserved"));
    const url = this.urls[i], wait = this.wait(deadline);
    if (this.paused(i)) throw mark(new Error("HTTP 429"));
    if (wait <= 0) throw mark(new Error("no time left"));
    // an endpoint that answers HTTP 429 is asked once more after a short pause while time is left (item 10: with one
    // endpoint refusing older ranges, two must serve every poll, and arb1 refused 11% of its requests on 4 Dec 2026)
    if (again) {
      try { return await this.batchAt(i, calls, { deadline, again: false, execution, uniqueIds, optionalLast }); } catch (e) {
        const left = this.wait(deadline), pause = Math.min(250, Math.floor(left / 4));
        if (this.paused(i) || !/HTTP 429/.test(String(e && e.message)) || pause < 5 || left - pause < 20) throw e;
        await new Promise((r) => setTimeout(r, pause));
        return await this.batchAt(i, calls, { deadline, again: false, execution, uniqueIds, optionalLast });
      }
    }
    this.stats.requests++; this.count(i, "request");
    try {
      const body = calls.map(([method, params], id) => ({ jsonrpc: "2.0", id, method, params }));
      const signal = AbortSignal.timeout(Math.max(1, Math.floor(wait)));
      const res = await this.fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", "user-agent": this.ua },
        body: JSON.stringify(calls.length === 1 ? body[0] : body), signal });
      this.noteHttp(i, res, calls);
      const headers = calls.every(([method]) => method === "eth_getBlockByNumber");
      const classification = execution && calls.length > 1;
      const refusedClassification = refusal => Object.assign(mark(new Error("classification batch width limit")), { max: refusal.max });
      if (!res.ok) {
        const error = calls.length > 1 && res.status === 400 && (headers || classification) ?
          await headerBatchBadRequest(res, uniqueIds || classification ? calls.length : null) : null;
        if (error) throw classification ? refusedClassification(error) : error;
        const http = mark(new Error(`HTTP ${res.status}`));
        if (res.status === 429 && this.throttled.get(sourceId(this, i))?.explicitUntil > Date.now()) http.throttled = true;
        throw http;
      }
      let out;
      try { out = await res.json(); } catch (e) {
        if ((uniqueIds || execution || headers) && signal.aborted) throw signal.reason;
        if ((uniqueIds || execution) && (e?.name === "TimeoutError" || e?.name === "AbortError")) throw e;
        throw mark(new Error("no JSON answer"));
      }
      if (!Array.isArray(out)) out = [out];
      if (execution) {
        const values = classificationReplies(calls, out);
        if (values.every(v => v === undefined)) {
          const refusal = classification ? strictHeaderWidthRefusal(out, calls.length) : null;
          if (refusal) throw refusedClassification(refusal);
          throw mark(new Error("no classification calls answered"));
        }
        this.count(i, "ok");
        return values;
      }
      const byId = new Map(out.map((r) => [r && r.id, r]));
      if (uniqueIds && (byId.size !== out.length || out.length !== calls.length ||
          calls.some((_, id) => !byId.get(id)) || out.some(r => !r || typeof r !== "object" || Array.isArray(r)))) {
        // Providers can refuse a whole JSON-RPC batch with one structured, unassociated width error.
        const refusal = headers && out.length === 1 && out[0]?.id === null ? failedHeaderReply(out[0]) : null;
        if (refusal instanceof HeaderBatchRefused) throw refusal;
        throw mark(new Error("unexpected header answer envelope"));
      }
      if (uniqueIds && out.some(r => r.error != null) && !(headers && out.every(failedHeaderReply))) {
        throw mark(new Error("unexpected header answer envelope"));
      }
      const error = headers && headerBatchFailure(out);
      if (error) throw error;
      this.noteLogs(i, calls, calls.map((_, id) => byId.get(id)));
      const got = calls.map(([method], id) => {
        const r = byId.get(id);
        if (optionalLast && id === calls.length - 1 && (!r || r.error != null || cappedLogs(r.result) ||
            out.filter(reply => reply?.id === id).length !== 1)) return null;
        if (!r) throw mark(new Error("missing answer"));
        if (method === "eth_getLogs" && cappedLogs(r.result)) throw logCapRefusal();
        if (r.error && RANGE.test(r.error.message || "")) throw rangeRefusal(r.error);
        return r.error || r.result === undefined ? null : r.result;
      });
      this.count(i, "ok");
      return got;
    } catch (e) {
      this.count(i, this.kindOf(e));
      if (!(e instanceof RangeRefused)) { this.stats.failures++; this.stats.last_error = `${new URL(url).host}: ${safeText(e)}`; }
      // (what it threw goes on as a category and a code: S08)
      if (e && e.safe) throw e;
      const out = mark(new Error(safeText(e)));
      if (e && e.name === "TimeoutError") out.name = "TimeoutError";
      throw out;
    }
  }

  /** An empty eth_getLogs answer asked again of another endpoint (a throttled endpoint, or one whose log index is behind
   *  its own head, can answer [] where the chain holds logs, and the reader would move past them for good). An answer
   *  counts, empty or not, only from an endpoint that returns the range's last block (`toBlock`) itself in the same
   *  request (spec 49, the reviewer's item 1): the first such list that is not empty, else [] once a second such endpoint
   *  has answered empty too. When no other endpoint can show the range's last block, it throws: the range is read again
   *  on the next poll rather than passed over. The page builder's treasury readers hold the same rule. `source`: the
   *  answer as {logs, i, toHash}, naming the endpoint whose list it is (B04: logs a confirmer supplied are its vote,
   *  never the first endpoint's), or null for an empty list confirmed. */
  async askOthers(method, params, { deadline = null, source = false, anchor = null } = {}) {
    const to = params[0].toBlock, n = parseInt(to, 16), from = parseInt(params[0].fromBlock, 16);
    // only endpoints whose head, read this poll, is at or past the range's end (a slow or down one is not waited for),
    // and that serve a range starting this far back (item 10: one that refuses it as an archive request is no vote)
    // (one known to refuse a range this far back is asked last, not never: round 3, defect 5)
    const held = this.order().filter((i) => i !== this.at && (!anchor || sourceId(this, i) !== sourceId(this, anchor.i)) &&
      (!this.headOf || (this.headOf.has(i) && this.headOf.get(i) >= n)));
    const others = [...held.filter((i) => this.servesSurely(i, from)), ...held.filter((i) => this.serves(i, from) && !this.servesSurely(i, from)), ...held.filter((i) => !this.serves(i, from))];
    let refused = null;
    for (const i of others) {
      this.stats.rechecks = (this.stats.rechecks || 0) + 1;
      let got;
      try { got = await this.batchAt(i, [[method, params], ["eth_getBlockByNumber", [to, false]]], { deadline }); }
      catch (e) { if (e?.resultCap) refused = e; continue; }
      if (!got[1] || !blockHash(got[1].hash) || blockNumber(got[1].number) !== n || !Array.isArray(got[0])) continue;          // it does not hold the range yet: no vote
      if (anchor && (blockHash(got[1].hash) !== anchor.hash || blockTime(got[1].timestamp) !== anchor.ts)) continue;
      if (got[0].length) { this.stats.recovered = (this.stats.recovered || 0) + 1; this.count(this.at, "empty"); return source ? { logs: got[0], i, toHash: got[1].hash, toTs: blockTime(got[1].timestamp) } : got[0]; }
      return source ? { logs: [], i: null, toHash: null } : [];                   // a second endpoint, holding the range, answered empty too
    }
    if (refused) throw refused;
    if (this.urls.length === 1) return source ? { logs: [], i: null, toHash: null } : [];
    const e = new Unconfirmed(`no second endpoint holds block ${n} yet: the range waits`);
    e.block = n;
    throw e;
  }

  /** {n, ts}: the head block's number and time (seconds) */
  async head() {
    const b = await this.call("eth_getBlockByNumber", ["latest", false]);
    return { n: parseInt(b.number, 16), ts: parseInt(b.timestamp, 16) };
  }

  /** Every endpoint's head at once: [{i, n, ts}] of those that answered, the highest first. Public endpoints are
   *  rarely at the same block (Arbitrum, 4 Dec 2026: the leader and the next apart by 1 block at the median, 4 at most,
   *  the same in 27 of 120 samples), so a reader that ends its ranges at one endpoint's head finds no second endpoint
   *  holding the range's last block (finding A); the readers end them at the second head instead. */
  async heads({ deadline = null, margin = Infinity, need = null, ok = null, observations = null, headAfter = null } = {}) {
    // on as soon as two endpoints have answered within `margin` blocks of each other with the lower of them at `need` or
    // past it (a range can be read: a stuck one answering first does not hold the reader back), or all have answered, or
    // the deadline passed: one endpoint that times out does not hold the poll for its whole timeout (the review's third
    // round: 8,014 ms a poll)
    const n = this.urls.length, got = [];
    let done = 0;
    await new Promise((resolve) => {
      let over = false;
      const end = () => { if (!over) { over = true; if (timer) clearTimeout(timer); resolve(); } };
      const timer = deadline !== null ? setTimeout(end, Math.max(0, deadline - Date.now())) : null;
      this.urls.forEach((_, i) => {
        const prior = observations?.get(i);
        // The other reader's recent observation is a lower bound for this exact host. Apply this reader's own
        // minimum height, range availability and time, and never carry a paused host into a new attempt.
        const reuse = prior && Date.now() - prior.at <= 1500 && !this.paused(i) &&
          (need === null || prior.head.n >= need) && (!ok || ok(i, prior.head.n)) && (headAfter === null || prior.head.ts >= headAfter);
        const query = reuse ? Promise.resolve(prior.head) : this.batchAt(i, [["eth_getBlockByNumber", ["latest", false]]], { deadline }).then(([b]) => {
          if (!b?.number) return null;
          const head = { i, n: parseInt(b.number, 16), ts: parseInt(b.timestamp, 16) };
          if (observations && Number.isInteger(blockNumber(b.number)) && blockTime(b.timestamp) !== null && blockHash(b.hash))
            observations.set(i, { at: Date.now(), head });
          return head;
        });
        query.then(head => { if (!over && head) got.push(head); })
          .catch(() => {})
          .finally(() => {
            done++;
            // (`ok`: only endpoints that serve the reader's range count towards the two: item 10)
            const two = got.some((a, x) => got.some((b, y) => x !== y && sourceId(this, a.i) !== sourceId(this, b.i) && (!ok || (ok(a.i, a.n) && ok(b.i, b.n))) && Math.abs(a.n - b.n) <= margin && (need === null || Math.min(a.n, b.n) >= need)));
            if (done === n || two || (n === 1 && got.length)) end();
          });
      });
    });
    const distinct = new Set();
    const out = [...got].sort((a, b) => b.n - a.n || a.i - b.i).filter(h => {
      const id = sourceId(this, h.i);
      if (distinct.has(id)) return false;
      distinct.add(id); return true;
    });
    this.alive = out.map((h) => h.i);
    this.headOf = new Map(out.map((h) => [h.i, h.n]));
    return out;
  }
}

/** Follows eth_getLogs for a set of filters from a block onward, a range at a time, whole blocks only, every log with
 *  its block's time. `filters`: [{kind, address, topics}]. poll() returns {head, logs: [{kind, log, ts}], to}. */
export class LogReader {
  /** readMs: what a poll may take in all (every request waits no longer than what is left of it); headMs: the heads'
   *  step; margin: how many blocks the second head may trail the leader before it is trouble; stuckMs: how long the
   *  range's end may stand while the leader's head moves before it is trouble; clock: ms, for the stuck rule. */
  constructor({ rpc, filters, from, confirm = 0, span = 2000, lookback = 0, maxRanges = 4, readMs = 2500, headMs = 1200, headReuseMs = 0, margin = Infinity, stuckMs = 60000, clock = () => Date.now() }) {
    this.rpc = rpc; this.filters = filters; this.next = Number.isFinite(from) ? from : null; this.start = this.next;
    this.confirm = confirm; this.span = span; this.maxSpan = span; this.lookback = lookback; this.maxRanges = maxRanges;
    Object.assign(this, { readMs, headMs, headReuseMs, margin, stuckMs, clock });
    this.head = null; this.trouble = null; this.endAt = null;
  }

  /** Retry the last width that worked, or half the width actually requested if that no longer works. An explicit
   *  range refusal or a second failed probe at the same width merits a longer hold. */
  narrow(n, { refused = false, timedOut = false } = {}) {
    const repeated = this.widthLimit && n === this.widthLimit.n;
    this.widthLimit = { n, polls: refused || repeated ? LIMIT_POLLS : 0, timedOut };
    if (this.lastGood && n <= this.lastGood.n) this.lastGood = null;
    this.span = this.lastGood ? this.lastGood.n : Math.max(1, Math.floor(n / 2));
    return this.span;
  }

  /** Record a range only after hand-over. A single failure permits growth on the next successful poll. An explicit
   *  or repeated limit expires after ten advancing polls. Idle and failed polls supply no evidence about range width. */
  recordRead(n, ms, previousLimit, first) {
    const good = this.lastGood, limit = this.widthLimit;
    this.lastRead = { n, ms };
    if (!good || n >= good.n) this.lastGood = this.lastRead;
    if (!this.paced) { this.paced = true; this.span = Math.min(this.span, n); }
    if (limit && n >= limit.n) this.widthLimit = null;
    else if (limit && limit === previousLimit && first && limit.polls > 0) limit.polls--;

    if (n < this.span) return;
    const wider = Math.min(this.maxSpan, this.span * 2);
    if (!this.widthLimit || wider < limit.n) { this.span = wider; return; }
    if (limit !== previousLimit || limit.polls > 0) return;
    this.span = limit.n;
    // A larger read used up a whole poll. While successful reads get slower with width, try the amount their measured
    // pace suggests can fit. A fast recovery or two widths at the same latency can retry the full width.
    if (limit.timedOut && !(good && n > good.n && ms <= good.ms)) {
      const fit = Math.floor(n * this.readMs * 0.9 / Math.max(1, ms));
      if (fit > n) this.span = Math.min(this.span, fit);
    }
  }

  /** The range it may read this poll ends at the highest block a second endpoint also holds (the second highest of the
   *  endpoints' heads, less the blocks held back), so the range's last block is one two endpoints can show and an empty
   *  list can be confirmed (finding A). It reads from the endpoint with the highest head first, except one more than
   *  `margin` ahead of two that agree (a wrong head: not used). One endpoint configured (a local run): its own head.
   *  Each poll takes at most `readMs` (the heads at most `headMs`): a range cut short by it waits for the next poll,
   *  halved. It fails (throws: counted, and the owner told after ALERT_*_FAILS in a row) when fewer than two endpoints
   *  answer their heads, or no range could be read; it reads but reports `trouble` (counted the same way) when the second
   *  head trails the leader by more than `margin` with no two endpoints agreeing, or when the range's end has not moved
   *  for `stuckMs` while the leader's head has. */
  async poll({ hand = null, headAfter = null, observations = null, headOnly = false, deferEmptyConfirmation = false } = {}) {
    const deadline = Date.now() + this.readMs, now = this.clock(), one = this.rpc.urls.length === 1;
    // the endpoints that serve a range starting at this reader's place (item 10): one that answers its head but refuses a
    // range starting this far back takes no part in choosing the range's end, nor in confirming it
    const from0 = this.next, serves = (i, n) => from0 === null || this.rpc.serves(i, from0, n);
    const cached = this.cachedHeads, backlog = from0 !== null && cached && Date.now() - cached.at < this.headReuseMs &&
      (headAfter === null || cached.heads[one ? 0 : 1]?.ts >= headAfter) &&
      cached.heads.filter(h => serves(h.i, h.n) && h.n - this.confirm >= from0).length >= (one ? 1 : 2) &&
      from0 + Math.max(this.maxSpan, 2 * FIRST_SPAN) <= cached.safe;
    const headRpc = await (backlog ? cached.heads : this.rpc.heads({ deadline: Math.min(deadline, Date.now() + this.headMs), margin: this.margin,
      need: this.next === null ? null : this.next + this.confirm, ok: one ? null : serves, observations, headAfter }));
    let heads = headRpc.slice(), observedAt = Date.now(), headShortfall = false;
    if (!backlog && this.headReuseMs > 0) {
      const at = observedAt, recent = this.headObservations || (this.headObservations = new Map());
      for (const head of heads) recent.set(head.i, { head, at });
      // A prior head is only a lower bound for an explicit historical query. If providers alternate at "latest",
      // two recent observations still let the range try for its independent same-block proof.
      if (heads.length < (one ? 1 : 2)) {
        headShortfall = true;
        const held = [...recent.values()].filter(v => at - v.at < this.headReuseMs);
        observedAt = Math.min(at, ...held.map(v => v.at));
        heads = held.map(v => v.head).sort((a, b) => b.n - a.n || a.i - b.i);
        this.rpc.alive = heads.map(h => h.i);
        this.rpc.headOf = new Map(heads.map(h => [h.i, h.n]));
      }
    }
    if (!heads.length) throw new Error(`no endpoint answered its head within ${this.headMs} ms`);
    const host = (h) => this.rpc.host(h.i);
    if (!one && heads.length < 2) throw new Error(`only ${host(heads[0])} answered its head (block ${heads[0].n}) within ${this.headMs} ms: a range waits for a second endpoint`);
    this.trouble = headShortfall ? `only ${headRpc.length} endpoints answered the current head poll; using recent heads to bound historical reads` : null;
    this.note = null;
    const outlier = !one && heads.length === 3 && heads[0].n - heads[1].n > this.margin && heads[1].n - heads[2].n <= this.margin;
    if (!outlier) this.leftOut = null;
    if (outlier) {
      // the leader alone, far ahead of two that agree: a wrong head, left out of this poll (said in the status, not counted)
      this.note = `${host(heads[0])} reports block ${heads[0].n}, ${heads[0].n - heads[1].n} ahead of ${host(heads[1])} and ${host(heads[2])}: left out`;
      // the same endpoint left out for stuckMs while its head moves: either it is wrong or the two are behind; the
      // figures may be that far behind, so it is trouble, told (the review's fourth round: 300 blocks behind for 280 s)
      const lo = this.leftOut && this.leftOut.i === heads[0].i ? this.leftOut : (this.leftOut = { i: heads[0].i, since: now, n: heads[0].n });
      if (now - lo.since > this.stuckMs && heads[0].n > lo.n) this.trouble = `${host(heads[0])} has been more than ${this.margin} blocks ahead of ${host(heads[1])} and ${host(heads[2])} for ${Math.max(1, Math.round((now - lo.since) / 60e3))} min while moving (${heads[0].n} against ${heads[1].n}), left out: if it is right, these figures are ${heads[0].n - heads[1].n} blocks behind`;
      this.rpc.headOf.delete(heads[0].i);
      this.rpc.alive = this.rpc.alive.filter((i) => i !== heads[0].i);
      heads = heads.slice(1);
    }
    const all = heads;
    // fewer than two left that serve: what was learned of their reach is forgotten and every endpoint asked again (round
    // 3, defect 5: refusals that come and go kept an endpoint out for ten minutes while another was down, and nothing
    // moved; a refusal that holds is learned again within the poll, and the poll re-aims)
    // (counted among those whose head could move the reader: a stuck or lagging one that serves is no second)
    if (!one && from0 !== null && all.filter((h) => serves(h.i, h.n) && h.n - this.confirm >= from0).length < 2) for (const h of all) if (this.rpc.reach[h.i]) this.rpc.reach[h.i].no = Infinity;
    heads = one ? heads : heads.filter((h) => serves(h.i, h.n));
    if (!one && heads.length < 2) {
      const out = all.filter((h) => !heads.includes(h)).map((h) => `${host(h)} refuses ranges starting more than ${this.rpc.refusedAt(h.i)} blocks back`);
      throw new Error(`only ${heads.length ? `${host(heads[0])} (block ${heads[0].n})` : "no endpoint"} serves blocks from ${from0} (${out.join(", ")}): a range waits for a second endpoint`);
    }
    if (all.length > heads.length) this.note = [this.note, `${all.filter((h) => !heads.includes(h)).map(host).join(", ")}: refuses ranges this far back, left out of this poll`].filter(Boolean).join("; ");
    // (the range's end one both endpoints that will read and confirm it hold: the two that surely serve a range from here
    // where two do, an endpoint whose refusals come and go only when they do not; round 13)
    const sure = one ? heads : heads.filter((x) => this.rpc.servesSurely(x.i, from0, x.n));
    // (but only while their second head is within a few blocks of the serving second head: a stuck or lagging sure
    // endpoint would hold the reader back where a serving one does not)
    const pick = !one && sure.length >= 2 && heads.length >= 2 && heads[1].n - sure[1].n <= SURE_GAP ? sure : heads;
    const lead = pick[0], second = one ? lead : pick[1];
    // the second head far behind the leader, and no two that agree: which is right cannot be told; ranges end at the lower
    if (!one && lead.n - second.n > this.margin) this.trouble = `the endpoints' heads are ${lead.n - second.n} blocks apart (${heads.map((h) => `${host(h)} at ${h.n}`).join(", ")}): ranges end at ${second.n}`;
    // the chain's head as the endpoints report it (an endpoint left out for its reach still reports an honest head)
    const head = { n: all[0].n, ts: all[0].ts };
    this.head = head;
    this.heads = heads;
    this.rpc.at = lead.i;
    let safe = second.n - this.confirm;
    // a reader with no place yet starts `lookback` blocks back from what it may read (lost in 82289f4, restored)
    if (this.next === null) this.next = this.start = Math.max(0, safe - this.lookback + 1);
    // the stuck rules: the range's end has stood for stuckMs while the leader's head moved (a second endpoint stuck), or
    // no endpoint's head has moved for stuckMs (every endpoint stuck, or the chain stopped)
    if (!one) {
      const k = this.track || (this.track = { end: safe, endAt: now, lead: heads[0].n, leadAt: now, leadAtEnd: heads[0].n });
      if (safe > k.end) { k.end = safe; k.endAt = now; k.leadAtEnd = heads[0].n; }
      if (heads[0].n > k.lead) { k.lead = heads[0].n; k.leadAt = now; }
      const list = heads.map((h) => `${host(h)} at ${h.n}`).join(", "), min = (ms) => Math.max(1, Math.round(ms / 60e3));
      if (!this.trouble && now - k.endAt > this.stuckMs) {
        if (k.lead > k.leadAtEnd) this.trouble = `no second endpoint has passed block ${second.n} for ${min(now - k.endAt)} min while ${host(heads[0])} moved on (${list})`;
        else if (now - k.leadAt > this.stuckMs) this.trouble = `no endpoint's head has moved past block ${k.lead} for ${min(now - k.leadAt)} min (${list})`;
      }
    }
    this.safe = safe;
    if (!backlog) this.cachedHeads = { at: observedAt, heads: all, safe };
    else {
      this.rpc.headOf = new Map(all.map(h => [h.i, h.n]));
      this.rpc.alive = all.map(h => h.i);
    }
    const logs = [];
    const previousLimit = this.widthLimit;
    let ranges = 0, aimed = false, retried = false;
    this.ranges = [];
    if (headOnly) return { head, logs, to: this.next - 1, processed: this.processed || null, trouble: this.trouble };
    // (round 13: this poll's ranges are as wide as the span learned, halved here for a range too slow for its share of the
    // poll and read again at once; the span itself is halved by a range slow on a fair share (a quarter of the poll's
    // bound or more) and grows back after a fast read of a whole span)
    // (before its first read a reader does not know the endpoints' pace nor how many logs a block holds: it starts at a
    // thousand blocks at most and grows from there, twice as wide after each fast read, within the poll too)
    let size = this.paced ? this.span : Math.min(this.span, FIRST_SPAN);
    while (this.next <= safe && ranges < this.maxRanges && Date.now() < deadline) {
      // (round 15, the review of 8cb351a: round 13 cut every range at two thirds of what was left of the poll and took the
      // time for a cost per block, so an endpoint whose answers take 70% of the poll, however few blocks, had every range
      // cut and halved to one block, and that one cut too: the reader never moved. Now a range is cut only to try wider
      // than what last worked, with room left to read that; the rest are read with the whole of what is left)
      const t0 = Date.now(), left = deadline - t0, first = ranges === 0, good = this.lastGood;
      const share = Math.floor(Math.max(Math.min(this.readMs / 8, left), (left * 2) / 3));
      // (a later range of the poll: no wider than the last read's pace says fits what is left, and never narrower than
      // the widest range read whole since, what last worked. The poll's first is as wide as the span: round 16, the pace
      // took an answer's latency for a cost per block and held a catch-up at the width it started with)
      const pace = !first && this.lastRead ? Math.floor((this.lastRead.n * share * 0.9) / Math.max(1, this.lastRead.ms)) : Infinity;
      const fit = Math.max(1, good ? good.n : 1, pace);
      const from = this.next;
      const pending = this.treasuryRead;
      const n = pending?.from === from && pending.to <= safe ? pending.to - from + 1 : Math.min(size, fit, safe - from + 1);
      let mainBy = deadline;
      // read with the whole of what is left: one block (nothing narrower to try); the poll's first range when it is no
      // wider than what last worked, or before anything has (91af126's way); any range with no time left for a halved
      // retry after it. Else its logs by a part of the poll, so one too slow is read again halved within it. The poll's
      // first range wider than what last worked keeps room to read that after it, when its own part is still as long as
      // that read took. A later range as wide as the last success waits for a fresh poll if that read would no longer fit.
      if (!first && good && n >= good.n && left < good.ms) break;
      if (!pending?.pair && n > 1 && !(first && (!good || n <= good.n))) {
        if (first && good) {
          const probe = Math.min(share, left - good.ms * 1.25);
          if (probe >= good.ms && probe >= this.readMs / 8) mainBy = t0 + Math.floor(probe);
        } else if (share >= this.readMs / 8 && left - share >= this.readMs / 5) mainBy = t0 + share;
      }
      const to = from + n - 1, budget = mainBy - t0;
      let range;
      try {
        // every await of a range (its logs, the confirmations of empty lists, its blocks' times), then its hand-over to
        // the caller (the hub's events): all of it, or the range is read again next poll
        range = await this.readRange(from, to, deadline, mainBy, deferEmptyConfirmation);
        if (hand) await hand(range);
      } catch (e) {
        // A hand-over is retried from the same cursor. Only the provider's reads supply evidence about range sizes.
        if (range) {
          if (ranges) break;
          throw e;
        }
        // A partial transcript or verified timestamps are useful on the next poll. Do not throw away that range
        // merely because a peer needs a later turn. A split vote or a real width refusal can still narrow it.
        if (e.rangePending && !(e instanceof Unconfirmed)) {
          if (ranges) break;
          throw e;
        }
        if (e instanceof RangeRefused && !e.temporary && n > 1) {
          size = this.narrow(n, { refused: true });
          retried = true;
          continue;
        }
        // A provider can report overload before its deadline, even on a probe given the entire poll. Try a smaller
        // range once if time remains. Otherwise the smaller width is already selected for the next poll.
        if ((first || (good && n > good.n)) && n > 1 && !(e instanceof RangeSlow) && !(e instanceof Unconfirmed)) {
          const left = deadline - Date.now();
          if ((first && !retried) || left > 0) size = this.narrow(n, { timedOut: left <= 0 });
          if (!retried && left >= Math.max(this.lastGood?.ms || 0, this.readMs / 5)) { retried = true; continue; }
        }
        // too slow for its part of the poll: halved, never below what last worked, and read again now while a fifth of
        // the poll is left (round 13; round 15: the floor)
        if (e instanceof RangeSlow && n > 1) {
          const floor = good ? Math.min(good.n, n - 1) : 1;
          size = Math.max(1, Math.floor(n / 2), floor);
          if (first && good && n > good.n) size = this.narrow(n);
          // (what this read showed: n blocks take longer than its part)
          if (!this.lastRead || this.lastRead.n / Math.max(1, this.lastRead.ms) > n / budget) this.lastRead = { n, ms: budget * 1.25 };
          if (budget >= this.readMs / 5) this.span = Math.max(floor, Math.min(this.span, size));
          if (deadline - Date.now() >= this.readMs / 5) { retried = true; continue; }
          if (ranges) break;
        }
        // no second endpoint confirmed the range's end, and this poll found one of them refusing ranges this far back
        // (item 10): the range is read again, once, to the highest block two endpoints that serve it hold
        if (e instanceof Unconfirmed && !aimed && !one) {
          aimed = true;
          const sv = this.heads.filter((h) => this.rpc.servesSurely(h.i, from, h.n));
          const alt = sv.length >= 2 ? sv[1].n - this.confirm : null;
          if (alt !== null && alt >= from && alt < to) { safe = alt; retried = true; continue; }
        }
        // the ranges handed over before this one stand; this one is read again next poll
        if (ranges) break;
        if (e instanceof RangeRefused) throw e;
        throw new Error(`blocks ${from} to ${to} (to the second head, ${host(second)}'s) could not be read: ${short(e)}`);
      }
      // the reader's place: it moves here and nowhere else, once the range has been handed over whole (the review's
      // fourth round: a block-time request failing after earlier ranges had moved the place lost their payments)
      this.next = to + 1;
      this.processed = { n: to, ts: range.toTs };
      if (this.treasuryRead?.to === to) {
        this.anchor = { block: to, hash: range.toHash };
        this.treasuryRead = null;
      }
      logs.push(...range.logs);
      this.ranges.push({ from, to, toHash: range.toHash, toTs: range.toTs, at: range.at });
      ranges++;
      this.recordRead(n, Date.now() - t0, previousLimit, first);
      size = this.span;
    }
    if (!ranges && this.next <= safe && Date.now() >= deadline) throw new Error(`no range from block ${this.next} (to the second head, ${host(second)}'s) was read before the poll deadline`);
    logs.sort((a, b) => parseInt(a.log.blockNumber, 16) - parseInt(b.log.blockNumber, 16) || parseInt(a.log.logIndex, 16) - parseInt(b.log.logIndex, 16));
    return { head, logs, to: this.next - 1, processed: this.processed || null, trouble: this.trouble };
  }

  /** One range, read whole: its logs with the range's last block from one endpoint, each empty list confirmed by a second
   *  endpoint holding that block, each log's block time. {from, to, toHash, at (the endpoint), logs: [{kind, log, ts}]}
   *  sorted by block and log index. Throws if any of it fails; nothing is kept from a range that throws. */
  async readRange(from, to, deadline, mainBy = deadline, deferEmptyConfirmation = false) {
    // Treasury totals are exposed directly, unlike token logs which the financial ledger independently votes on.
    // Read its incoming/outgoing lists as one agreed range: empty and partially indexed nonempty lists both matter.
    if (this.filters.length && this.filters.every(f => f.kind === "in" || f.kind === "out")) return this.readTreasuryRange(from, to, deadline, mainBy);
    const params = this.filters.map((f) => [{ address: f.address, topics: f.topics, fromBlock: hex(from), toBlock: hex(to) }]);
    // When a wider probe is throttled, spend its retry on the known working width. That read gets the normal second
    // pass over throttled endpoints for both its logs and its confirmations.
    const retry429 = !this.lastGood || to - from + 1 <= this.lastGood.n;
    // the range's last block in the same request: an endpoint that does not hold it yet answers it null, which counts as
    // no answer (the next endpoint is asked), so an empty list from an endpoint behind the head never counts
    // (asked only of endpoints not known to refuse a range starting this far back: item 10; those that surely serve it
    // first, round 13); its logs by `mainBy` (a part of the poll), else RangeSlow: read again halved
    // the lists that are mostly empty (every filter but the token's transfers: the distributor's claim events) asked of a
    // second endpoint that surely serves the range and holds its last block, at the same time as the range itself, so an
    // empty one is confirmed without a second round trip (round 13: the confirmation came after a read of thousands of
    // logs had taken the poll, and the range waited)
    const kT = Math.max(0, this.filters.findIndex((f) => f.kind === "transfer")), rest = params.map((_, j) => j).filter((j) => j !== kT && this.filters.length > 1);
    let conf = null;
    if (!deferEmptyConfirmation && rest.length && this.rpc.urls.length > 1) {
      // (one whose head this poll did not wait for is asked too: it answers block `to` null if it does not hold it)
      const held = (i) => !(this.rpc.headOf instanceof Map) || !this.rpc.headOf.has(i) || this.rpc.headOf.get(i) >= to;
      const cand = this.rpc.order().filter((i) => this.rpc.servesSurely(i, from) && held(i));
      // (every one at once, the first too: the range may come from another after a refusal or a throttle, and one throttled
      // is not waited on; the answer used is one from an endpoint that did not send the range)
      if (cand.length >= 2) conf = cand.map((j2) => this.rpc.batchAt(j2, [...rest.map((j) => ["eth_getLogs", params[j]]), ["eth_getBlockByNumber", [hex(to), false]]], { deadline, again: retry429 })
        .then((r) => ({ i: j2, r })).catch(() => null));
    }
    let got;
    try {
      got = await this.rpc.batch([...params.map((p) => ["eth_getLogs", p]), ["eth_getBlockByNumber", [hex(to), false]]],
        { deadline: Math.min(deadline, mainBy), only: (i) => this.rpc.servesSurely(i, from), retry429 });
    } catch (e) {
      if (!(e instanceof RangeRefused) && Date.now() >= Math.min(deadline, mainBy) - 5 && mainBy < deadline) throw new RangeSlow(`blocks ${from} to ${to} took longer than their share of the poll`);
      throw e;
    }
    const header = got.pop(), first = this.rpc.at;
    const toTs = blockTime(header && header.timestamp);
    if (!header || blockNumber(header.number) !== to || !blockHash(header.hash) || toTs === null) {
      throw new Error(`block ${to} did not supply its own usable header and time`);
    }
    // (the first usable answer from another endpoint than the range's; one still pending is not waited on past it)
    const ok = (x) => x && x.i !== first && blockNumber(x.r[rest.length]?.number) === to &&
      blockHash(x.r[rest.length]?.hash) === blockHash(header.hash);
    const early = conf ? await new Promise((resolve) => {
      let left = conf.length;
      if (!left) resolve(null);
      for (const p of conf) p.then((x) => { if (ok(x)) resolve(x); if (--left === 0) resolve(null); });
    }) : null;
    // who supplied each list, with its block `to` (B04): the first endpoint, unless its list was empty and another sent
    // the logs, which are then that endpoint's (the ledger's agreement must not count them as the first one's vote)
    const src = got.map(() => ({ i: first, toHash: header.hash, toTs }));
    const anchor = deferEmptyConfirmation ? { i: first, hash: blockHash(header.hash), ts: toTs } : null;
    // an empty list is kept only once a second endpoint holding the range answers empty too
    for (let j = 0; j < got.length; j++) {
      if (!Array.isArray(got[j]) || got[j].length || this.rpc.urls.length <= 1) continue;
      // the second endpoint's answer, asked at once, when it is another endpoint and holds the range (its block `to`)
      const k = rest.indexOf(j);
      if (early && k >= 0 && Array.isArray(early.r[k])) {
        got[j] = early.r[k];
        if (got[j].length) src[j] = { i: early.i, toHash: early.r[rest.length].hash, toTs: blockTime(early.r[rest.length].timestamp) };
        continue;
      }
      const o = await this.rpc.askOthers("eth_getLogs", params[j], { deadline, source: true, anchor });
      got[j] = o.logs;
      if (o.logs.length) src[j] = { i: o.i, toHash: o.toHash, toTs: o.toTs };
    }
    // the provenance the ledger votes with: the token's Transfer list (the first filter elsewhere)
    const k = Math.max(0, this.filters.findIndex((f) => f.kind === "transfer")), at = src[k].i, toHash = src[k].toHash;
    this.lastAt = at;                          // the endpoint that gave these logs (the ledger's agreement asks another)
    const batch = [];
    got.forEach((list, j) => list.forEach((log) => { if (!log.removed) batch.push({ kind: this.filters[j].kind, log }); }));
    await stampLogs(this.rpc, batch, { deadline: Math.max(deadline, Date.now() + (Number.isFinite(this.stampMs) ? this.stampMs : 500)) });
    if (batch.some((x) => !Number.isFinite(x.ts))) throw new Error(`a block time in blocks ${from} to ${to} was not answered`);
    batch.sort((a, b) => parseInt(a.log.blockNumber, 16) - parseInt(b.log.blockNumber, 16) || parseInt(a.log.logIndex, 16) - parseInt(b.log.logIndex, 16));
    // The public clock is the completed range end, including empty ranges, never the upstream tip.
    // If a recovered list names another fork, it cannot share this header's coverage watermark.
    if (src.some(x => blockHash(x.toHash) !== blockHash(header.hash))) throw new Error(`block ${to} changed while its lists were read`);
    return { from, to, toHash, toTs: src[k].toTs, at, logs: batch };
  }

  async readTreasuryRange(from, to, deadline, mainBy) {
    const rpc = this.rpc, end = Math.min(deadline, mainBy), prior = this.anchor;
    const prev = prior?.block === from - 1 ? prior : null;
    let p = this.treasuryRead;
    if (!p || p.from !== from || p.to !== to || p.anchor !== prev || p.rpc !== rpc || Date.now() >= p.expires) {
      p = this.treasuryRead = { from, to, rpc, anchor: prev, votes: [], expires: Date.now() + 60000, reader: {}, probe: {} };
    }
    const wait = message => Object.assign(new Error(message), { rangePending: true });
    let current = false;
    if (!p.pair) {
      const calls = this.filters.map(f => ["eth_getLogs", [{ address: f.address, topics: f.topics, fromBlock: hex(from), toBlock: hex(to) }]]);
      calls.push(["eth_getBlockByNumber", [hex(to), false]]);
      if (prev) calls.push(["eth_getBlockByNumber", [hex(prev.block), false]]);
      const priorVotes = p.votes;
      const { pair, votes, errors } = await rangeQuorum(rpc, sourceOrder(rpc, to, from), calls, (got, i) => {
        const h = got[this.filters.length], ts = blockTime(h?.timestamp), hash = blockHash(h?.hash);
        const before = prev ? got[this.filters.length + 1] : null, prevHash = blockHash(before?.hash);
        if (blockNumber(h?.number) !== to || !hash || ts === null ||
            (prev && (blockNumber(before?.number) !== prev.block || !prevHash))) return null;
        const lists = got.slice(0, this.filters.length).map((list, j) => canonicalLogs(list, from, to, hash, this.filters[j]));
        if (lists.length !== this.filters.length || lists.some(list => list === null)) return null;
        const key = JSON.stringify([hash, prevHash, ts, lists.map(logsKey)]);
        return { i, hash, prevHash, ts, lists, key };
      }, { deadline: end, retained: priorVotes, again: !this.lastGood || to - from + 1 <= this.lastGood.n });
      p.votes = votes;
      if (!pair) {
        const refused = errors.find(e => e instanceof RangeRefused && !e.temporary);
        if (refused || votes.length > 1 || !votes.length) this.treasuryRead = null;
        if (refused) throw refused;
        if (votes.length === 1) throw Object.assign(new Unconfirmed(`Treasury lists and block ${to} await a second source`), { rangePending: true });
        // An endpoint's transport cooldown says nothing about how many blocks fit once it can serve again.
        if (errors.length && errors.every(e => e.throttled)) throw wait(short(errors[0]));
        if (Date.now() >= end - 5 && mainBy < deadline) throw new RangeSlow(`blocks ${from} to ${to} took longer than their share of the poll`);
        if (errors.length) throw errors[0];
        throw new Unconfirmed(`Treasury lists and block ${to} lack independent agreement`);
      }
      const first = pair[0];
      if (prev && first.prevHash !== blockHash(prev.hash)) {
        this.treasuryRead = null;
        throw wait(`Treasury's preceding block ${prev.block} changed`);
      }
      p.pair = pair;
      current = !pair.some(v => priorVotes.includes(v));
      p.batch = [];
      first.lists.forEach((logs, j) => logs.forEach(log => p.batch.push({ kind: this.filters[j].kind, log })));
      // Native dates must agree for the exact block height and hash. Missing or disputed dates use the corresponding
      // header from a voter. The end time is independently observed, even if both lists are empty.
      const natives = pair.map(v => nativeTimes(v.lists.flat()));
      p.times = new Map();
      for (const [k, ts] of natives[0]) if (ts !== null && ts <= first.ts && natives.every(m => m.get(k) === ts)) p.times.set(k, ts);
      const dated = [...p.times].map(([k, ts]) => ({ k, b: Number(k.slice(0, k.indexOf(':'))), ts })).sort((a, b) => a.b - b.b);
      for (let j = 1; j < dated.length; j++) if (dated[j - 1].ts > dated[j].ts) {
        p.times.delete(dated[j - 1].k); p.times.delete(dated[j].k);
      }
      p.times.set(timeKey(to, first.hash), first.ts);
    }
    const first = p.pair[0], afterTs = this.processed?.n === from - 1 ? this.processed.ts : null;
    try {
      await stampLedgerLogs(rpc, p.batch, { from, to, toHash: first.hash, times: p.times, sources: p.pair.map(v => v.i), reader: p.reader,
        afterTs, financial: true, deadline });
    } catch (e) {
      if (e.stampInvalid) this.treasuryRead = null;
      throw wait(short(e));
    }
    if (!current) {
      let checked;
      try { checked = await checkLedgerRange(rpc, { to, prev, probe: p.probe }, { deadline }); }
      catch (e) { throw wait(short(e)); }
      if (checked.hash !== first.hash || (prev && checked.prevHash !== blockHash(prev.hash)) ||
          (checked.ts !== null && checked.ts !== first.ts)) {
        this.treasuryRead = null;
        throw wait(`Treasury's confirmed boundaries changed for blocks ${from} to ${to}`);
      }
    }
    const batch = p.batch;
    batch.sort((a, b) => blockNumber(a.log.blockNumber) - blockNumber(b.log.blockNumber) || blockNumber(a.log.logIndex) - blockNumber(b.log.logIndex));
    if (p.times.get(timeKey(to, first.hash)) !== first.ts) {
      this.treasuryRead = null;
      throw new Error("Treasury receipt dates contradict the verified range");
    }
    this.lastAt = first.i;
    return { from, to, toHash: first.hash, toTs: first.ts, at: first.i, logs: batch };
  }

  // the block's time: on the log where the endpoint puts it (blockTimestamp), else from the block, 100 to a batch
  async stamp(batch) { await stampLogs(this.rpc, batch); }
}

/** Each {log} its block's time (`ts`, seconds): the log's own blockTimestamp where the endpoint gives one, else from
 *  the block, 100 to a batch. */
export async function stampLogs(rpc, batch, { deadline = null } = {}) {
  if (!batch.length) return batch;
  // A warm range reaches the ledger after this reader. Apply the same hash/height/time checks here, before an
  // unchecked fallback header could be mistaken for an already-stamped financial value. Healthy native dates and
  // healthy fallback batches retain their request count. Native zero/malformed/future dates require a header.
  const times = new Map([...nativeTimes(batch.map(x => x.log))].filter(([, ts]) => ts !== null));
  const headerSources = new Map();
  let from = Infinity, to = -Infinity, toHash = null;
  for (const x of batch) {
    const b = blockNumber(x.log.blockNumber);
    from = Math.min(from, b);
    if (b > to) { to = b; toHash = x.log.blockHash; }
  }
  await stampLedgerLogs(rpc, batch, { from, to, toHash, times,
    sources: typeof rpc.order === "function" ? rpc.order() : null, headerSources, deadline });
  for (const x of batch) {
    const source = headerSources.get(timeKey(blockNumber(x.log.blockNumber), blockHash(x.log.blockHash)));
    if (Number.isInteger(source)) x.headerTimeSource = source;
  }
  return batch;
}

const blockHash = (h) => typeof h === "string" && /^0x[0-9a-f]{64}$/i.test(h) ? h.toLowerCase() : null;
const blockNumber = (v) => typeof v === "string" && /^0x[0-9a-f]+$/i.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : NaN;
// The reader formats four-digit years and fills elapsed hours/days. A milliseconds/seconds mistake must not create
// a huge future series. Five minutes tolerates ordinary host/source clock skew; historical seconds remain exact.
const blockTime = (v) => { const n = blockNumber(v); return n > 0 && n <= Math.min(253402300799, Math.floor(Date.now() / 1000) + 300) ? n : null; };
const timeKey = (b, h) => `${b}:${h}`;

// A native block time is reusable only when both voters actually supplied the same positive time for its exact
// number/hash. A missing or contradictory time in either source leaves that block for an explicit header read.
function nativeTimes(logs, positives = null, conflicts = null) {
  const out = new Map();
  for (const l of logs.filter(l => !l.removed)) {
    const b = blockNumber(l.blockNumber), h = blockHash(l.blockHash), ts = blockTime(l.blockTimestamp);
    if (!Number.isSafeInteger(b) || !h) continue;
    const k = timeKey(b, h);
    if (positives && ts !== null) {
      if (positives.has(k) && positives.get(k) !== ts) conflicts.add(k);
      else positives.set(k, ts);
    }
    out.set(k, out.has(k) && out.get(k) !== ts ? null : ts);
  }
  return out;
}

/** Current, independent agreement on a pending range's end and committed predecessor, without downloading logs
 *  again. A timed-out first source rotates on the next feed; each gets the remaining deadline, not an unusably small
 *  fixed slice. Two bounded requests run together so ordinary latency does not consume two round trips. Only a
 *  quorum can report a changed committed anchor. Votes do not survive this invocation. */
export async function checkLedgerRange(rpc, { to, prev, probe = {} }, { deadline = null } = {}) {
  const calls = [["eth_getBlockByNumber", [hex(to), false]]];
  if (prev) calls.push(["eth_getBlockByNumber", [hex(prev.block), false]]);
  const order = sourceOrder(rpc, to, null), n = order.length, start = n ? (probe.next || 0) % n : 0;
  probe.next = n ? (start + 1) % n : 0;
  const agreed = await rangeQuorum(rpc, order.slice(start).concat(order.slice(0, start)), calls, (got, i) => {
    const end = got[0], before = prev ? got[1] : null;
    const hash = blockHash(end?.hash), prevHash = blockHash(before?.hash);
    if (blockNumber(end?.number) !== to || !hash ||
      (prev && (blockNumber(before?.number) !== prev.block || !prevHash))) return null;
    return { i, hash, prevHash, ts: blockTime(end.timestamp), key: `${hash}:${prevHash}` };
  }, { deadline });
  if (!agreed.pair) throw new Error("no two endpoints confirm the pending ledger range within this feed");
  const [a, b] = agreed.pair;
  probe.next = order.indexOf(a.i);
  return { hash: a.hash, prevHash: a.prevHash, endpoints: b ? [a.i, b.i] : [a.i], ts: b?.ts === a.ts ? a.ts : null };
}

// A supplemental peer can confirm a positive native time carried by an original log voter.
// Its vote is scoped to this pending range and must match the original exact height, hash and time.
async function corroborateNativeTimes(rpc, blocks, times, native, voters, reader, source, deadline, validTime, widthLimit, oneGroup = false) {
  const retry = reader.corroborationRetry;
  if (retry?.skip > 0) { retry.skip--; return false; }
  const width = Math.min(widthLimit, retry?.width ?? 100);
  const eligible = blocks.filter(({ key, end }) => {
    const vote = native.get(key);
    return !end && !times.has(key) && vote && voters.has(sourceId(rpc, vote.source)) && validTime(vote.ts);
  });
  let retried = false;
  for (let i = 0; i < eligible.length && !rpc.paused(source); i += width) {
    // Cap a speculative read and leave half the remaining share available to the original voters.
    const wait = deadline === null ? 400 : Math.min(400, Math.floor((deadline - Date.now()) / 2));
    if (wait < 250) break;
    const part = eligible.slice(i, i + width);
    retried = !!retry;
    let received;
    try {
      received = await rpc.batchAt(source, part.map(({ block }) => ["eth_getBlockByNumber", [hex(block), false]]),
        { deadline: Date.now() + wait, again: false, uniqueIds: true });
    } catch (e) {
      if (e instanceof HeaderBatchRefused || e.name === "TimeoutError" ||
          /^(?:HTTP (?:408|413|429|5\d\d)|no answer|timeout|block header rate limit)$/.test(e.message)) {
        // Reuse one later header slot, after two intervening feeds and the provider's own cooldown.
        const cap = e instanceof HeaderBatchRefused && e.max > 0 ? e.max : Infinity;
        reader.corroborationRetry = { skip: 2, width: Math.min(cap, 32, Math.max(1, Math.floor(part.length / 2))) };
      } else reader.corroborationFailed = true;
      break;
    }
    if (!part.every(({ block, hash, key }, j) => blockNumber(received[j]?.number) === block &&
        blockHash(received[j]?.hash) === hash && blockTime(received[j]?.timestamp) === native.get(key).ts)) {
      reader.corroborationFailed = true;
      break;
    }
    const confirmed = new Map(part.map(({ key }) => [key, native.get(key).ts]));
    let last = null;
    for (const { key } of blocks) {
      const ts = confirmed.get(key) ?? times.get(key);
      if (ts === undefined) continue;
      if (last !== null && ts < last) {
        reader.corroborationFailed = true;
        return retried;
      }
      last = ts;
    }
    for (const [key, ts] of confirmed) times.set(key, ts);
    if (retried || oneGroup) break;
  }
  return retried;
}

/** Times for an already agreed ledger range. Only this pending range owns `times`. Header reads use the actual
 *  agreeing sources and rotate after a deadline; a response for a different number/hash is not an answer.
 *  An independent supplemental header may only corroborate the exact native time of an original voter. */
export async function stampLedgerLogs(rpc, batch, {
  from, to, toHash, times, sources = null, reader = {}, headerSources = null, afterTs = null, financial = false, deadline = null,
  native = null, corroborator = -1, widthLimit = 100, parallelHistory = false,
}) {
  const bad = (message, reorg = false) => { const e = new Error(message); e.stampInvalid = true; e.reorg = reorg; throw e; };
  const hash = blockHash, number = blockNumber;
  const expected = new Map(), key = (b, h) => `${b}:${h}`;
  const add = (b, h) => {
    h = hash(h);
    if (!Number.isSafeInteger(b) || b < 0 || !h || (expected.has(b) && expected.get(b) !== h)) bad("ledger timestamp block identity is invalid");
    expected.set(b, h);
  };
  if (!Number.isSafeInteger(from) || from < 0 || from > to) bad("ledger timestamp range is invalid");
  add(to, toHash);
  for (const x of batch) {
    const b = number(x.log.blockNumber);
    if (!(b >= from && b <= to)) bad("ledger timestamp block is outside its agreed range");
    add(b, x.log.blockHash);
  }
  const order = [...expected.keys()].sort((a, b) => a - b);
  const maxTime = financial ? Math.floor(Date.now() / 1000) : Infinity;
  const validTime = ts => Number.isSafeInteger(ts) && ts > 0 && ts <= maxTime && !(afterTs !== null && ts < afterTs);
  if (financial) {
    const retry = new Set();
    const endTime = times.get(key(to, expected.get(to)));
    let prior = null;
    for (const b of order) {
      const k = key(b, expected.get(b)), ts = times.get(k);
      if (!times.has(k)) continue;
      if (!validTime(ts) || (b !== to && validTime(endTime) && ts > endTime)) { retry.add(k); continue; }
      if (prior && ts < prior.ts) { retry.add(prior.k); if (b !== to) retry.add(k); }
      prior = { k, ts };
    }
    for (const k of retry) times.delete(k);
  }
  let fallbackCalls = Infinity;
  if (financial && native?.size && !reader.corroborationFailed && sources?.length === 2 && corroborator >= 0) {
    const voters = new Set(sources.map(i => sourceId(rpc, i)));
    if (voters.size === 2 && !voters.has(sourceId(rpc, corroborator))) {
      const blocks = order.map(block => ({ block, hash: expected.get(block), key: key(block, expected.get(block)), end: block === to }));
      const supplementalWidth = parallelHistory ? Math.min(12, widthLimit) : widthLimit;
      if (await corroborateNativeTimes(rpc, blocks, times, native, voters, reader, corroborator, deadline, validTime, supplementalWidth,
          parallelHistory)) fallbackCalls = 1;
    }
  }
  const check = (blocks, values) => blocks.map((b, j) => {
    const v = values[j], ts = v && blockTime(v.timestamp);
    if (!v || number(v.number) !== b || !hash(v.hash) || !validTime(ts)) bad("ledger timestamp header is incomplete or outside the verified time window");
    if (hash(v.hash) !== expected.get(b)) bad("ledger timestamp block hash changed");
    return ts;
  });
  const noteGood = (source, size) => {
    if (!parallelHistory || source === null || reader.widths?.get(source) !== size || size >= 12) return;
    const counts = reader.goodWidths ||= new Map(), successes = (counts.get(source) || 0) + 1;
    if (successes < 2) { counts.set(source, successes); return; }
    counts.delete(source);
    reader.widths.set(source, Math.min(12, size + Math.max(1, Math.ceil(size / 2))));
  };
  let need = order.filter(b => !times.has(key(b, expected.get(b))));
  const available = sources?.filter(i => !rpc.paused?.(i));
  if (parallelHistory && fallbackCalls > 1 && need.length >= 24 && available?.length === 2 &&
      sourceId(rpc, available[0]) !== sourceId(rpc, available[1]) && deadline - Date.now() >= 450) {
    // Both original voters already agreed on every transfer. Let them date different blocks in one round, with
    // one small group each, instead of queuing all old header lookups behind the same provider.
    let next = 0;
    const groups = available.map(source => {
      const blocks = need.slice(next, next + Math.min(12, reader.widths?.get(source) ?? 12));
      next += blocks.length;
      return { source, blocks };
    });
    const votes = await Promise.allSettled(groups.map(({source, blocks}) => rpc.batchAt(source,
      blocks.map(b => ["eth_getBlockByNumber", [hex(b), false]]), { deadline, again: false, uniqueIds: true })
      .then(values => check(blocks, values))));
    let error;
    for (let j = 0; j < groups.length; j++) {
      const { source, blocks } = groups[j], vote = votes[j];
      if (vote.status === "rejected") {
        error ||= vote.reason;
        reader.goodWidths?.delete(source);
        if (vote.reason.stampInvalid) throw vote.reason;
        if (blocks.length > 1 && (vote.reason instanceof HeaderBatchRefused || /^HTTP (?:413|429)$/.test(vote.reason.message))) {
          const widths = reader.widths ||= new Map();
          widths.set(source, Math.min(Math.floor(blocks.length / 2), vote.reason.max || Infinity));
        }
        continue;
      }
      noteGood(source, blocks.length);
      reader.usefulGroup = Math.max(reader.usefulGroup || 0, blocks.length);
      blocks.forEach((b, k) => {
        const id = key(b, expected.get(b));
        times.set(id, vote.value[k]);
        if (headerSources) headerSources.set(id, source);
      });
    }
    if (error) throw error;
    need = need.filter(b => !times.has(key(b, expected.get(b))));
  }
  for (let i = 0; i < need.length;) {
    // Validate the whole response before keeping any part of this batch. A timeout retains earlier good batches;
    // a contradictory header invalidates the pending proof instead of mixing its old logs with new block times.
    const eligible = sources || [null], start = (reader.next || 0) % eligible.length;
    const ordered = eligible.slice(start).concat(eligible.slice(0, start));
    const narrower = new Map();
    let part = null, got = null, provider = null, invalid = null, reservedTimeout = null;
    let error = new Error("no timestamp source answered within this feed");
    for (let j = 0; j < eligible.length && fallbackCalls > 0 && (deadline === null || Date.now() < deadline); j++) {
      const k = (start + j) % eligible.length; reader.next = (k + 1) % eligible.length;
      const source = eligible[k];
      if (source !== null && rpc.paused?.(source)) continue;
      const blocksToRead = need.slice(i, i + Math.min(widthLimit, reader.widths?.get(source) ?? 100));
      const calls = blocksToRead.map((b) => ["eth_getBlockByNumber", [hex(b), false]]);
      fallbackCalls--;
      // A stalled voter may otherwise consume the whole feed even when its independent peer can return the
      // exact header. Reserve up to 400 ms for that peer only if the preferred voter still gets at least
      // 650 ms. A single remaining attempt keeps the full deadline.
      const left = deadline === null ? 0 : deadline - Date.now();
      const fullWindow = reader.fullWindow === source;
      if (fullWindow) delete reader.fullWindow;
      const other = financial && source !== null && !fullWindow && fallbackCalls > 0 && left >= 900 &&
        ordered.slice(j + 1).some(i => !rpc.paused?.(i));
      const by = other ? deadline - Math.min(400, left - 650) : deadline;
      const issuedWindow = by === null ? Infinity : by - Date.now();
      try {
        const blocks = source === null ? await rpc.batch(calls, { deadline }) : await rpc.batchAt(source, calls, { deadline: by, again: !financial });
        got = check(blocksToRead, blocks);
        noteGood(source, blocksToRead.length);
        reader.usefulGroup = Math.max(reader.usefulGroup || 0, blocksToRead.length);
        part = blocksToRead;
        provider = source ?? rpc.at;
        reader.next = k; break;
      } catch (e) {
        error = e;
        if (other && e.name === "TimeoutError") reservedTimeout = source;
        if (e.stampInvalid) invalid ||= e;
        if (parallelHistory) reader.goodWidths?.delete(source);
        const constrained = e instanceof HeaderBatchRefused || /^(?:HTTP (?:413|429)|block header rate limit)$/.test(e.message) ||
          ((e.name === "TimeoutError" || e.message === "timeout") && (!parallelHistory || issuedWindow >= 650));
        if (financial && constrained && blocksToRead.length > 1) {
          const limit = e instanceof HeaderBatchRefused && e.max > 0 ? e.max : Infinity;
          narrower.set(source, Math.min(limit, Math.floor(blocksToRead.length / 2)));
        }
      }
    }
    if (!got && invalid) throw invalid;
    // Remember a constrained source even when its peer rescued this batch. If the peer is later unavailable,
    // the affected source does not have to rediscover the same refusal. Contradictory replies do not alter width.
    if (narrower.size) {
      const widths = reader.widths ||= new Map();
      for (const [source, width] of narrower) widths.set(source, width);
    }
    if (!got) {
      // The shortened request and its alternate both failed. On its next turn, let the timed-out voter
      // use the full bounded deadline once. This also covers two healthy but relatively slow voters.
      if (reservedTimeout !== null) { reader.fullWindow = reservedTimeout; reader.next = eligible.indexOf(reservedTimeout); }
      throw error;
    }
    part.forEach((b, j) => {
      const k = key(b, expected.get(b));
      times.set(k, got[j]);
      if (headerSources && Number.isInteger(provider)) headerSources.set(k, provider);
    });
    i += part.length;
  }
  if (financial) {
    let prev = afterTs;
    for (const b of order) {
      const ts = times.get(key(b, expected.get(b)));
      if (!validTime(ts) || (prev !== null && ts < prev)) bad("financial block times do not follow the verified predecessor");
      prev = ts;
    }
  }
  for (const x of batch) x.ts = times.get(key(number(x.log.blockNumber), hash(x.log.blockHash)));
  return times.get(key(to, hash(toHash)));
}

/** What identifies a list of logs for the agreement: each log's block, index and block hash, and its content (the
 *  contract, the topics: sender and recipient, the data: the amount, and the transaction), in order (B04: two answers
 *  that agree on the blocks but not on an amount or a recipient do not agree). */
export const logsKey = (logs) => logs.filter((l) => !l.removed).map((l) => [parseInt(l.blockNumber, 16), parseInt(l.logIndex, 16), l.blockHash || "",
  String(l.address || "").toLowerCase(), (l.topics || []).map((x) => String(x).toLowerCase()).join("/"), String(l.data || "").toLowerCase(),
  String(l.transactionHash || "").toLowerCase()].join(".")).join(",");

// A provider is identified by its configured host. Two paths, API keys or repeated URLs on that host do not
// provide independent evidence. Tests with a deliberate single source retain their single-source fixture behavior.
const sourceId = (rpc, i) => { try { return new URL(rpc.urls[i]).hostname.replace(/\.$/, ""); } catch { return rpc.urls[i]; } };
function sourceOrder(rpc, to, from, preferred = null, direct = false) {
  const all = (rpc.order?.() || Array.from({ length: rpc.urls.length }, (_, i) => i))
    .filter(i => direct || from === null || !rpc.headOf?.has(i) || rpc.headOf.get(i) >= to);
  const rank = i => from === null ? 0 : rpc.servesSurely?.(i, from) ? 0 : rpc.serves?.(i, from) ? 1 : 2;
  const seen = new Set();
  return all.sort((a, b) => rank(a) - rank(b) || Number(b === preferred) - Number(a === preferred)).filter(i => {
    const source = sourceId(rpc, i);
    if (seen.has(source)) return false;
    seen.add(source);
    return true;
  });
}

// Keep one bounded set of votes for the exact request. Ask only as many sources as needed initially, adding a
// fallback when a request fails, the answers split, or one request risks using the whole deadline. A range limit
// or timeout from one provider is not evidence that its independent peers cannot agree.
async function rangeQuorum(rpc, order, calls, read, { deadline = null, retained = [], again = true, match = (a, b) => a.key === b.key, optionalLast = false } = {}) {
  const need = rpc.urls.length === 1 ? 1 : 2, votes = [...retained], errors = [], used = new Set(votes.map(v => sourceId(rpc, v.i)));
  const queue = order.filter(i => !used.has(sourceId(rpc, i)) && !rpc.paused?.(i));
  return await new Promise(resolve => {
    let active = 0, timer, done = false;
    const finish = (pair = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ pair, votes, errors });
    };
    const launch = () => {
      if (done || !queue.length) return;
      const i = queue.shift();
      active++;
      rpc.batchAt(i, calls, { deadline, again, optionalLast }).then(got => {
        if (done) return;
        const v = read(got, i);
        if (!v) return;
        const a = votes.find(a => sourceId(rpc, a.i) !== sourceId(rpc, i) && match(a, v));
        votes.push(v);
        if (a || need === 1) finish(a ? [a, v] : [v]);
      }).catch(e => { if (!done) errors.push(e); }).finally(() => {
        if (done) return;
        active--;
        if (queue.length && (active === 0 || active + votes.length < need || votes.length >= need)) launch();
        else if (!active && !queue.length) finish();
      });
    };
    const initial = Math.max(1, need - votes.length);
    for (let j = 0; j < initial; j++) launch();
    if (!active) { finish(); return; }
    // A healthy pair normally finishes without asking a third host. Slow requests get a peer while time remains.
    if (queue.length && deadline !== null) timer = setTimeout(launch, Math.max(0, (deadline - Date.now()) / 2));
  });
}

const word = /^0x[0-9a-f]{64}$/i, addressTopic = /^0x0{24}[0-9a-f]{40}$/i;
const matches = (x, pattern) => typeof x === "string" && pattern.test(x);
const financialTransfer = (log, address) => lc(log.address) === lc(address) && matches(log.address, /^0x[0-9a-f]{40}$/i) &&
  Array.isArray(log.topics) && log.topics.length === 3 && typeof log.topics[0] === "string" && lc(log.topics[0]) === TRANSFER &&
  matches(log.topics[1], addressTopic) && matches(log.topics[2], addressTopic) && matches(log.data, word) && matches(log.transactionHash, word);

function canonicalLogs(list, from, to, endHash, filter) {
  if (!Array.isArray(list)) return null;
  if (cappedLogs(list)) throw logCapRefusal();
  const blocks = new Map(), ids = new Set(), ordered = [];
  for (const log of list) {
    if (!log || typeof log !== "object") return null;
    if (log.removed) continue;
    const block = blockNumber(log.blockNumber), index = blockNumber(log.logIndex), hash = blockHash(log.blockHash);
    const id = `${block}:${index}`;
    if (!(block >= from && block <= to) || !Number.isSafeInteger(index) || !hash || (block === to && hash !== endHash) ||
       (blocks.has(block) && blocks.get(block) !== hash) || ids.has(id)) return null;
    const valid = filter.kind === "claim" ? lc(log.address) === filter.address && matches(log.address, /^0x[0-9a-f]{40}$/i) &&
      Array.isArray(log.topics) && log.topics.length <= 4 && log.topics.every(topic => matches(topic, word)) &&
      matches(log.data, /^0x(?:[0-9a-f]{64})*$/i) && matches(log.transactionHash, word) &&
      (!filter.topics[0] || filter.topics[0].includes(lc(log.topics[0]))) :
      financialTransfer(log, filter.address) && !filter.topics.some((value, j) => value !== null && lc(value) !== lc(log.topics[j]));
    if (!valid) return null;
    blocks.set(block, hash); ids.add(id);
    ordered.push({ ...log, blockHash: hash, address: lc(log.address), topics: log.topics.map(lc), data: lc(log.data),
      transactionHash: lc(log.transactionHash) });
  }
  return ordered.sort((a, b) => blockNumber(a.blockNumber) - blockNumber(b.blockNumber) || blockNumber(a.logIndex) - blockNumber(b.logIndex));
}

function rangeVotes(progress, from, to, prev) {
  if (!progress) return [];
  if (progress.from !== from || progress.to !== to || progress.prev !== prev || Date.now() >= progress.expires) {
    Object.assign(progress, { from, to, prev, expires: Date.now() + 60000, votes: [], overloaded: 0 });
  }
  return progress.votes;
}

/** Two independent complete lists of transfers, bound to the same ending block. A reader's own list remains one
 *  source and can supply the first vote. The caller may retain incomplete work for this exact range; when proof
 *  spans feeds it must recheck the end and the committed predecessor independently before applying. */
export async function agreedRange(rpc, filter, from, to, { prev = null, have = null, deadline = null, progress = null, claim = null, direct = false } = {}) {
  const params = { address: filter.address, topics: filter.topics, fromBlock: hex(from), toBlock: hex(to) };
  const calls = [["eth_getLogs", [params]], ["eth_getBlockByNumber", [hex(to), false]]];
  if (prev !== null) calls.push(["eth_getBlockByNumber", [hex(prev), false]]);
  if (claim) calls.push(["eth_getLogs", [{ address: claim.address, topics: claim.topics, fromBlock: hex(from), toBlock: hex(to) }]]);
  const warmCapped = cappedLogs(have?.logs), cappedHost = warmCapped ? sourceId(rpc, have.i) : null;
  const retained = rpc.urls.length > 1 ? rangeVotes(progress, from, to, prev).filter(v => sourceId(rpc, v.i) !== cappedHost) : [];
  const toHash = blockHash(have?.toHash), own = toHash && !warmCapped ? canonicalLogs(have.logs, from, to, toHash, filter) : null;
  const seed = rpc.urls.length > 1 && own && Number.isInteger(have.i) && rpc.urls[have.i] && !retained.some(v => sourceId(rpc, v.i) === sourceId(rpc, have.i))
    ? [{ i: have.i, key: logsKey(own), logs: own, toHash, toTs: have.toTs, own: true }, ...retained] : retained;
  const match = (a, b) => a.key === b.key && a.toHash === b.toHash && (prev === null || a.own || a.prevHash === b.prevHash) &&
    !(a.toTs > 0 && b.toTs > 0 && a.toTs !== b.toTs);
  const eligible = sourceOrder(rpc, to, from, rpc.at, direct).filter(i => sourceId(rpc, i) !== cappedHost);
  if (warmCapped && Number.isInteger(have.i) && rpc.urls[have.i]) rpc.count?.(have.i, "range");
  const { pair, votes, errors } = await rangeQuorum(rpc, eligible, calls, (got, i) => {
    const hash = blockHash(got[1]?.hash), prevHash = blockHash(got[2]?.hash);
    if (!hash || blockNumber(got[1]?.number) !== to ||
        (prev !== null && (!prevHash || blockNumber(got[2]?.number) !== prev))) return null;
    const logs = canonicalLogs(got[0], from, to, hash, filter);
    if (!logs) return null;
    const claims = claim ? canonicalLogs(got.at(-1), from, to, hash, claim) : [];
    return { i, key: logsKey(logs), logs, toHash: hash, toTs: blockTime(got[1].timestamp), prevHash, claims };
  }, { deadline, retained: seed, match, optionalLast: !!claim });
  if (progress) {
    progress.votes = pair || votes.length < 2 ? votes.filter(v => !v.own) : [];
    progress.split = votes.length >= 2;
    if (!votes.length && errors.some(e => !String(e.message).includes("HTTP 429"))) progress.overloaded = (progress.overloaded || 0) + 1;
    // A pause is not a range refusal. Two independent throttles on the same wider attempt merely justify
    // trying the historical working width on a future turn, after the providers' explicit cooldowns.
    const declined = errors.filter(e => e.message === "HTTP 429").length;
    progress.quotaMisses = !votes.length && declined >= 2 ? (progress.quotaMisses || 0) + 1 : 0;
  }
  if (!pair) {
    const refused = warmCapped ? logCapRefusal() : errors.find(e => e instanceof RangeRefused);
    if (refused && (!progress || refused.temporary === false)) throw refused;
    return null;
  }
  const [a, b] = pair, v = b || a, times = new Map(), native = new Map();
  if (b) {
    // A positive value still disputes the other voter if a different log from its block has no timestamp.
    const conflicts = new Set(), positiveA = new Map(), positiveB = new Map();
    const na = nativeTimes(a.logs, positiveA, conflicts), nb = nativeTimes(b.logs, positiveB, conflicts);
    for (const [k, ts] of na) {
      const other = nb.get(k) ?? null;
      if (conflicts.has(k) || (positiveA.has(k) && positiveB.has(k) && positiveA.get(k) !== positiveB.get(k))) continue;
      if (ts !== null && ts === other) times.set(k, ts);
      else if ((ts === null) !== (other === null)) native.set(k, { ts: ts ?? other, source: ts === null ? b.i : a.i });
    }
    if (a.toTs > 0 && a.toTs === b.toTs) times.set(timeKey(to, v.toHash), v.toTs);
  } else if (v.toTs > 0) times.set(timeKey(to, v.toHash), v.toTs);
  const claims = b && claim && Array.isArray(a.claims) && Array.isArray(b.claims) &&
    logsKey(a.claims) === logsKey(b.claims) ? a.claims : null;
  const claimTimes = new Map();
  if (claims) {
    const second = nativeTimes(b.claims);
    for (const [key, stamp] of nativeTimes(claims)) if (stamp !== null && stamp === second.get(key)) claimTimes.set(key, stamp);
  }
  return { logs: a.own ? a.logs : v.logs, toHash: v.toHash, toTs: v.toTs, prevHash: v.prevHash, endpoints: pair.map(x => x.i),
    times, native, claims, claimTimes, same: !!a.own, prevAgreed: !a.own, retained: !!(b && (retained.includes(a) || (a.own && have?.older))) };
}

/** Fetch the distributor events for an already booked transfer range when the shared batch did not
 *  independently prove them. Older latest-head observations cannot disqualify an explicit exact end. */
export async function agreedClaimRange(rpc, filter, { from, to, toHash, ts, afterTs = null }, deadline) {
  const params = { address: filter.address, topics: filter.topics, fromBlock: hex(from), toBlock: hex(to) };
  const calls = [["eth_getLogs", [params]], ["eth_getBlockByNumber", [hex(to), false]]];
  const { pair } = await rangeQuorum(rpc, sourceOrder(rpc, to, from, rpc.at, true), calls, (rows, i) => {
    const end = rows[1];
    if (blockNumber(end?.number) !== to || blockHash(end.hash) !== toHash || blockTime(end.timestamp) !== ts) return null;
    const logs = canonicalLogs(rows[0], from, to, toHash, filter);
    return logs ? { i, key: logsKey(logs), logs } : null;
  }, { deadline });
  if (!pair || pair.length !== 2) throw new Error("no two endpoints confirm the distributor events");
  const [first, second] = pair, times = new Map([[timeKey(to, toHash), ts]]);
  const other = nativeTimes(second.logs);
  for (const [key, time] of nativeTimes(first.logs)) if (time !== null && time === other.get(key)) times.set(key, time);
  const batch = first.logs.map(log => ({ log, kind: "claim" }));
  await stampLedgerLogs(rpc, batch, { from, to, toHash, times, sources: pair.map(v => v.i), afterTs, financial: true, deadline });
  return batch;
}

/** Amount of a Transfer log in whole tokens, as the page computes it (Number(BigInt(data)) / 10^decimals). */
export const amountOf = (data, decimals) => Number(BigInt(data)) / 10 ** decimals;

/** The token's filters: its Transfer logs, and every log of the distributor (its claim events, whatever their shape;
 *  `claimTopics` narrows them when the distributor's event is known). */
export function tokenFilters({ token, distributor, claimTopics, claim_topics = claimTopics }) {
  const f = [{ kind: "transfer", address: lc(token), topics: [TRANSFER] }];
  if (!distributor) return f;
  // A malformed explicit configuration is not the documented unfiltered mode.
  if (claim_topics != null && (!Array.isArray(claim_topics) || claim_topics.some(t => typeof t !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(t)))) return f;
  f.push({ kind: "claim", address: lc(distributor), topics: claim_topics?.length ? [claim_topics.map(lc)] : [] });
  return f;
}

/** Where tokens are burned, one rule for the events, the ledger's totals, its list and its days (B05): the zero
 *  address, 0x…dead and the launch facts' `burn` list. */
export const burnSet = (list) => new Set([ZERO, DEAD, ...[].concat(list || []).map(lc)]);

/** Token logs -> reader events: transfer {block, index, ts, from, to, tokens, tx[, burn]} (burn when `to` is in
 *  burnSet(burn)) and claim {block, index, ts, tx, topics, data}. */
export function tokenEvents(logs, { token, decimals = 18, burn = [], claim = null, range = null }) {
  const burns = burnSet(burn);
  const out = [], now = Math.floor(Date.now() / 1000);
  for (const { kind, log, ts } of logs) {
    if (!log || log.removed) continue;
    const block = blockNumber(log.blockNumber), index = blockNumber(log.logIndex), hash = blockHash(log.blockHash);
    if (!Number.isSafeInteger(block) || !Number.isSafeInteger(index) || !hash ||
       (range && (block < range.from || block > range.to || (block === range.to && hash !== blockHash(range.toHash)))) ||
       !matches(log.transactionHash, word) || !Number.isSafeInteger(ts) || ts <= 0 || ts > now) continue;
    const base = { block, index, ts: isoS(ts * 1000) };
    if (kind === "transfer" && financialTransfer(log, token)) {
      const to = addrOf(log.topics[2]);
      const e = { ...base, from: addrOf(log.topics[1]), to, tokens: amountOf(log.data, decimals), tx: lc(log.transactionHash) };
      if (burns.has(to)) e.burn = true;
      out.push(["transfer", e]);
    } else if (kind === "claim" && claim && lc(log.address) === claim.address && matches(log.address, /^0x[0-9a-f]{40}$/i)) {
      if (!Array.isArray(log.topics) || log.topics.length > 4 || !log.topics.every(topic => matches(topic, word)) ||
        !matches(log.data, /^0x(?:[0-9a-f]{64})*$/i) || (claim.topics[0] && !claim.topics[0].includes(lc(log.topics[0])))) continue;
      out.push(["claim", { ...base, tx: lc(log.transactionHash), topics: log.topics.map(lc), data: lc(log.data) }]);
    }
  }
  return out;
}

/** Token logs -> what the ledger applies (relay/ledger.js): {block, index, ts (seconds), from, to, amount (base units,
 *  BigInt, exact), tx} for each ERC-20 Transfer. */
export function ledgerTransfers(logs) {
  const out = [];
  for (const { kind, log, ts } of logs) {
    if (kind !== "transfer" || !log.topics || log.topics.length !== 3 || log.topics[0] !== TRANSFER) continue;
    if (!financialTransfer(log, log.address)) throw new Error("invalid financial Transfer log");
    out.push({ block: parseInt(log.blockNumber, 16), index: parseInt(log.logIndex, 16), ts, from: addrOf(log.topics[1]), to: addrOf(log.topics[2]),
      amount: BigInt(log.data), tx: log.transactionHash, hash: log.blockHash || null });
  }
  return out;
}

export function treasuryFilters(t = TREASURY) {
  return [{ kind: "in", address: t.usdc, topics: [TRANSFER, null, pad(t.address)] }, { kind: "out", address: t.usdc, topics: [TRANSFER, pad(t.address)] }];
}

/** Treasury logs -> reader events. In: one event per transaction, its transfers summed (a settlement transaction
 *  carries one transfer per pool; the page lists a transaction as a row): tin {block, index, ts, usd, n, tx}. Out: each
 *  transfer, tout {block, index, ts, usd, tx, to}. */
export function treasuryEvents(logs, t = TREASURY) {
  const out = [], byTx = new Map();
  for (const { kind, log, ts } of logs) {
    const block = parseInt(log.blockNumber, 16), index = parseInt(log.logIndex, 16), usd = amountOf(log.data, t.decimals);
    if (kind === "in") {
      const k = log.transactionHash;
      if (!byTx.has(k)) { const e = { block, index, ts: isoS(ts * 1000), usd: 0, n: 0, tx: k }; byTx.set(k, e); out.push(["tin", e]); }
      const e = byTx.get(k);
      e.usd += usd; e.n++;
    } else if (kind === "out") {
      out.push(["tout", { block, index, ts: isoS(ts * 1000), usd, tx: log.transactionHash, to: addrOf(log.topics[2]) }]);
    }
  }
  for (const [, e] of out) if ("n" in e) e.usd = Math.round(e.usd * 1e6) / 1e6;
  return out;
}

// ---------- an ERC-20's identity, for the docs watcher ----------
const SEL = { symbol: "0x95d89b41", decimals: "0x313ce567", name: "0x06fdde03" };

/** A string returned by eth_call: ABI-encoded string, or bytes32 padded with zeros (old tokens). */
export function abiString(h) {
  if (typeof h !== "string" || h.length < 66) return null;
  const b = h.slice(2);
  try {
    if (b.length >= 128 && parseInt(b.slice(0, 64), 16) === 32) {
      const len = parseInt(b.slice(64, 128), 16);
      if (len > 256) return null;
      return new TextDecoder().decode(Uint8Array.from(b.slice(128, 128 + len * 2).match(/../g) || [], (x) => parseInt(x, 16)));
    }
    return new TextDecoder().decode(Uint8Array.from(b.slice(0, 64).match(/../g), (x) => parseInt(x, 16))).replace(/\0+$/, "");
  } catch { return null; }
}

/** {code, symbol, decimals, name} of an address on one chain, in one batch. */
export async function erc20(rpc, address, { deadline = null, share = false } = {}) {
  const a = lc(address);
  const [code, symbol, decimals, name] = await rpc.batch([
    ["eth_getCode", [a, "latest"]],
    ["eth_call", [{ to: a, data: SEL.symbol }, "latest"]],
    ["eth_call", [{ to: a, data: SEL.decimals }, "latest"]],
    ["eth_call", [{ to: a, data: SEL.name }, "latest"]],
  ], { tolerant: true, deadline, share });
  const d = typeof decimals === "string" && decimals.length > 2 ? parseInt(decimals, 16) : NaN;
  return { code: typeof code === "string" && code.length > 2, symbol: abiString(symbol), decimals: Number.isInteger(d) && d >= 0 && d <= 36 ? d : null, name: abiString(name) };
}
