// The relay: one Worker routed at varmonitor.xyz/live/*, with one Durable Object (`Relay`, one instance named "live")
// that reads the venues' public streams, an EVM chain and the Protocol Treasury, and fans the events out to every open
// page over one WebSocket each, so every reader sees the same numbers. AGENTS.md, "The relay", says why and how.
//
//   GET /live/stream       WebSocket (Hibernation API): a snapshot or a resume, then frames (relay/hub.js has the format)
//   GET /live/state.json   the same snapshot with the last 100 events, cacheable for two seconds
//   anything else          404
//
// The object runs on its alarm: every tick it reads the operator's launch facts (KV namespace OPS, key `launch`, written
// from the owner's Mac with wrangler; there is no public write path), Variational's docs (every ten minutes; every
// minute from 24 hours before `at` until a token is accepted and for an hour after the sections it reads change), the treasury
// every 20 s (it is paid about once a minute, a few transactions at a time), the token's chain every 5 s once there is a
// token, and it keeps the venues' sockets open from ten minutes before `at`. Venue messages arrive between ticks and go
// out at most every FRAME_MS. Before the venues open (no outbound socket, no timer) the object may hibernate between
// alarms; its state is saved before each frame is sent, so a reader's place survives that.
//
// The operator's reset: a new value in the KV key `reset` (any text, once per value) makes the object drop its ticker,
// bars, events and venue state, close every reader's socket and start a new epoch, so a rehearsal never needs the Worker
// deleted. Only the KV namespace can set it; nothing reachable from varmonitor.xyz writes there.
//
// Local runs only (wrangler dev --var ...): VENUE_URLS {"bybit": "ws://..."}, VENUE_REST {"kucoin": "http://.../bullet-
// public", "coinbase": "http://..."} (a venue's REST address: KuCoin's connect token, Coinbase's stats), CHAIN_RPC
// {"arbitrum": ["http://..."]}, DOCS_URL, LAUNCH (launch facts, as the operator's KV value), TREASURY=off, and the
// cadences TICK_MS, IDLE_TICK_MS, CHAIN_MS, TREASURY_MS, DOCS_MS, DOCS_SLOW_MS, FRAME_MS, LOOKBACK (blocks). The deployed
// Worker sets none of them.

import { Hub } from "./hub.js";
import { Market, VenueLink, ADAPTERS } from "./venues.js";
import { CHAINS, TREASURY, Rpc, LogReader, tokenFilters, tokenEvents, treasuryFilters, treasuryEvents, erc20 } from "./chain.js";
import { DOCS_URL, SECTIONS, sectionOf, candidates, order, isVar, decide } from "./docs.js";

const UA = "variational-monitor-relay (+https://varmonitor.xyz)";
const DEFAULTS = { TICK_MS: 5000, IDLE_TICK_MS: 20000, CHAIN_MS: 5000, TREASURY_MS: 20000, DOCS_MS: 60000, DOCS_SLOW_MS: 600000,
  DOCS_LEAD_MS: 86400000, DOCS_HOT_MS: 3600000, OPS_MS: 60000, FRAME_MS: 500,
  HB_MS: 30000, SAVE_MS: 30000, STATUS_MS: 10000, VENUE_LEAD_MS: 600000 };
const iso = (ms) => new Date(ms).toISOString().slice(0, 19) + "Z";
const lc = (a) => String(a || "").toLowerCase();
const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const short = (e) => String((e && e.message) || e).slice(0, 160);
async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The relay's settings: the constants, and in a local run the overrides wrangler dev passes. */
export function settings(env = {}) {
  const s = {};
  for (const [k, v] of Object.entries(DEFAULTS)) s[k] = Number.isFinite(+env[k]) && +env[k] > 0 ? +env[k] : v;
  const rpc = parse(env.CHAIN_RPC) || {};
  s.chains = Object.fromEntries(Object.entries(CHAINS).map(([k, c]) => [k, { ...c, rpc: rpc[k] || c.rpc, lookback: Number.isFinite(+env.LOOKBACK) && env.LOOKBACK !== undefined ? +env.LOOKBACK : c.lookback }]));
  s.venueUrls = parse(env.VENUE_URLS) || {};
  s.venueRest = parse(env.VENUE_REST) || {};
  s.docsUrl = env.DOCS_URL || DOCS_URL;
  s.treasury = env.TREASURY === "off" ? null : TREASURY;
  s.launchVar = parse(env.LAUNCH);
  return s;
}

/** The launch facts readers are sent: the operator's (KV) over what the docs watcher found. */
export function factsOf(operator, found, extra = {}) {
  const op = operator || {}, f = found || {};
  const token = op.token ? lc(op.token) : f.token || null;
  const out = {
    at: op.at || null,
    venues: Array.isArray(op.venues) ? op.venues.filter((v) => v && ADAPTERS[v.venue] && v.symbol).map((v) => ({ venue: v.venue, symbol: String(v.symbol) })) : [],
    chain: op.chain || (op.token ? null : f.chain) || null,
    token,
    distributor: op.distributor ? lc(op.distributor) : null,
    burn: op.burn ? [].concat(op.burn).map(lc) : [],
    decimals: Number.isInteger(op.decimals) ? op.decimals : (!op.token && Number.isInteger(f.decimals) ? f.decimals : null),
    from_block: Number.isInteger(op.from_block) ? op.from_block : null,
    claim_topics: Array.isArray(op.claim_topics) ? op.claim_topics.map(lc) : null,
    source: { token: op.token ? "operator" : f.token ? "docs" : null },
    found: f.token ? f : null,
    ...extra,
  };
  if (!out.chain && token && f.token === token) out.chain = f.chain;
  return out;
}

/** A WebSocket to a venue from inside the Worker: fetch with Upgrade (the runtime's outbound socket). */
export async function openSocket(url) {
  const res = await fetch(url.replace(/^ws(s?):\/\//, "http$1://"), { headers: { Upgrade: "websocket", "User-Agent": UA } });
  const ws = res.webSocket;
  if (!ws) throw new Error(`${new URL(url).host} refused the WebSocket: HTTP ${res.status}`);
  ws.accept();
  return ws;
}

export class Relay {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.cfg = settings(env);
    this.market = new Market();
    this.links = new Map();
    this.rpcs = new Map();
    this.next = {};
    this.timer = 0; this.lastSent = 0; this.lastSave = 0; this.lastStatus = 0;
    this.operator = this.cfg.launchVar; this.found = null; this.conflicts = []; this.seen = []; this.notified = {}; this.checked = {};
    this.docs = { at: null, status: null };
    this.resetDone = null; this.resetAt = null;
    // the last copy of the docs: its validators, if the host sends any, and a hash of the sections watched
    this.docsMeta = { read_at: 0, etag: null, last_modified: null, hash: null, changed_at: 0 };
    this.ticks = { n: 0, last_ms: 0, max_ms: 0, total_ms: 0 };    // wall time per tick: what an object that hibernates between alarms is billed for
    this.token = null; this.treasury = null;
    this.ready = ctx.blockConcurrencyWhile(() => this.load());
  }

  // ---------- storage ----------
  async load() {
    const saved = (await this.ctx.storage.get("state")) || null;
    const keep = !!(saved && saved.clean);
    this.hub = Hub.restore(saved && saved.hub, {}, keep);
    if (saved) {
      this.market.restore(saved.market);
      const f = saved.facts || {};
      if (!this.cfg.launchVar) this.operator = f.operator || null;
      this.found = f.found || null; this.conflicts = f.conflicts || []; this.seen = f.seen || []; this.notified = f.notified || {};
      this.cursors = saved.cursors || {};
      // an object that hibernated between alarms keeps its cadences: the docs once a minute, not on every wake
      this.next = saved.next || {}; this.checked = saved.checked || {}; if (saved.ticks) this.ticks = saved.ticks;
      if (saved.docsMeta) this.docsMeta = saved.docsMeta;
      // the docs' last read, so src.docs carries its time and status across a wake (it read null after each hibernation)
      if (saved.docs) this.docs = saved.docs;
      this.resetDone = saved.reset || null; this.resetAt = saved.reset_at || null;
    } else this.cursors = {};
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  async save(now) {
    const clean = this.links.size === 0;
    const cursors = {
      chain: this.token ? { key: this.token.key, next: this.token.reader.next } : this.cursors.chain || null,
      treasury: this.treasury ? { next: this.treasury.reader.next } : this.cursors.treasury || null,
    };
    await this.ctx.storage.put("state", {
      v: 1, clean, saved_at: iso(now), hub: this.hub.save(clean ? 600 : 1000), market: this.market.toJSON(), cursors,
      facts: { operator: this.cfg.launchVar ? null : this.operator, found: this.found, conflicts: this.conflicts, seen: this.seen.slice(-20), notified: this.notified },
      next: this.next, ticks: this.ticks, docsMeta: this.docsMeta, docs: this.docs, reset: this.resetDone, reset_at: this.resetAt,
      checked: Object.fromEntries(Object.entries(this.checked).filter(([, v]) => v.var || now - v.at < 3600e3).slice(-50)),
    });
    this.lastSave = now;
  }

  // ---------- requests ----------
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/live/stream" && request.headers.get("Upgrade") === "websocket") {
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      const q = Object.fromEntries(url.searchParams);
      for (const f of this.hub.greet(q)) server.send(f);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/state") {
      return new Response(this.hub.state(), { headers: { "Content-Type": "application/json; charset=utf-8" } });
    }
    return new Response("Not found", { status: 404 });
  }

  // readers send nothing; whatever they send is ignored
  webSocketMessage() {}
  webSocketClose(ws, code) { try { ws.close(code === 1005 ? 1000 : code, "closed"); } catch { /* gone */ } }
  webSocketError() {}

  broadcast(frames) {
    if (!frames.length) return;
    for (const ws of this.ctx.getWebSockets()) {
      for (const f of frames) { try { ws.send(f); } catch { break; } }
    }
    this.lastSent = Date.now();
  }

  // ---------- the clock ----------
  async alarm() {
    const now = Date.now();
    await this.ctx.storage.setAlarm(now + this.period());      // first, so a failed tick never stops the clock
    try {
      await this.tick(now);
    } catch (e) {
      console.log(`tick failed: ${short(e)}`);
    }
  }

  period() {
    if (this.token) return this.cfg.CHAIN_MS;
    if (this.links.size) return this.cfg.TICK_MS;
    return this.cfg.IDLE_TICK_MS;
  }

  due(name, ms, now) {
    if (this.next[name] !== undefined && now < this.next[name]) return false;
    this.next[name] = now + ms - 1000;      // a tick that comes a little early still counts
    return true;
  }

  async tick(now) {
    if (this.due("ops", this.cfg.OPS_MS, now)) await this.readOperator(now);
    if (now - this.docsMeta.read_at >= this.docsEvery(now, factsOf(this.operator, this.found)) - 1000) await this.watchDocs(now);
    const facts = factsOf(this.operator, this.found, { conflicts: this.conflicts.slice(-10), seen: this.seen.slice(-10) });
    this.hub.set("launch", facts);
    await this.arrange(facts, now);
    if (this.treasury && this.due("treasury", this.cfg.TREASURY_MS, now)) await this.pollTreasury();
    if (this.token && this.due("chain", this.cfg.CHAIN_MS, now)) await this.pollChain();
    for (const link of this.links.values()) await link.ensure(Date.now());
    const ms = Date.now() - now, t = this.ticks;
    t.n++; t.last_ms = ms; t.max_ms = Math.max(t.max_ms, ms); t.total_ms += ms;
    this.toHub(Date.now(), true);
    const clean = this.links.size === 0;
    if (clean || now - this.lastSave >= this.cfg.SAVE_MS) await this.save(now);
    this.flush();
  }

  flush() {
    clearTimeout(this.timer); this.timer = 0;
    const frames = this.hub.frames();
    if (frames.length) this.broadcast(frames);
    else if (Date.now() - this.lastSent >= this.cfg.HB_MS) this.broadcast([this.hub.heartbeat()]);
  }

  // the market's figures into the hub: ticker, forming bar, closed minutes; status at most every STATUS_MS
  toHub(now, withStatus = false) {
    for (const b of this.market.close(this.market.clock(now))) this.hub.event("bar", b);
    const forming = this.market.forming(now), tk = this.market.ticker(now);
    this.hub.set("tk", tk && { ...tk, ...this.net24(now, forming) });
    this.hub.set("bar", forming);
    if (withStatus || now - this.lastStatus >= this.cfg.STATUS_MS) {
      this.lastStatus = now;
      const s = this.market.summary(now);
      this.hub.set("market", this.links.size || s.counted ? s : null);
      this.hub.set("src", this.status(now));
    }
  }

  /** The rolling 24 hours of taker buys and sells, from the closed bars held (saved with them, so a restart keeps them)
   *  and the forming one: {net_24h, buy_24h, sell_24h, net_from (the first minute counted, ms), sides (the venues
   *  reporting sides now), side_gaps_24h (venue-minutes that lost trades)}, or {} when no venue reports sides. */
  net24(now, forming) {
    const live = [...this.market.venues.entries()].filter(([, v]) => v.reportsSides).map(([k]) => k);
    if (!live.length) return {};
    const cut = this.market.clock(now) - 1440 * 60e3;
    let buy = 0, sell = 0, from = null, gaps = 0;
    const bars = this.hub.bars.filter((b) => b.start >= cut && Number.isFinite(b.buy));
    for (const b of forming && Number.isFinite(forming.buy) && forming.start >= cut ? bars.concat([forming]) : bars) {
      buy += b.buy; sell += b.sell; gaps += b.gaps || 0;
      if (from === null || b.start < from) from = b.start;
    }
    const r = (v) => Math.round(v * 100) / 100;
    return { net_24h: r(buy - sell), buy_24h: r(buy), sell_24h: r(sell), net_from: from, sides: live.filter((k) => !this.market.down.has(k)), side_gaps_24h: gaps };
  }

  status(now) {
    const venues = {};
    for (const [k, l] of this.links) venues[k] = l.status(now);
    const rs = (r) => r && { up: r.ok, endpoint: r.rpc.stats.endpoint, requests: r.rpc.stats.requests, failures: r.rpc.stats.failures, last_error: r.rpc.stats.last_error, next: r.reader.next };
    return { venues, chain: rs(this.token), treasury: rs(this.treasury), docs: this.docs, reset: this.resetAt ? { at: this.resetAt } : null, ticks: { n: this.ticks.n, last_ms: this.ticks.last_ms, max_ms: this.ticks.max_ms, mean_ms: this.ticks.n ? Math.round(this.ticks.total_ms / this.ticks.n) : null } };
  }

  // ---------- facts ----------
  async readOperator(now = Date.now()) {
    if (!this.env.OPS) return;
    try {
      const r = await this.env.OPS.get("reset");
      if (r !== null && r !== this.resetDone) await this.reset(r, now);
    } catch (e) {
      console.log(`operator reset could not be read: ${short(e)}`);
    }
    if (this.cfg.launchVar) return;
    try {
      const v = await this.env.OPS.get("launch");
      const op = parse(v);
      if (v !== null && !op) { console.log("operator facts: the KV value `launch` is not JSON; ignored"); return; }
      if (JSON.stringify(op) !== JSON.stringify(this.operator)) console.log(`operator facts changed: ${v === null ? "none" : v.slice(0, 300)}`);
      this.operator = op;
    } catch (e) {
      console.log(`operator facts could not be read: ${short(e)}`);
    }
  }

  /** The operator's reset (KV key `reset`, once per value): the ticker, bars, events and venue state dropped, every
   *  reader's socket closed (it reconnects to a snapshot of the new epoch), the venues opened afresh. The treasury reader
   *  carries on from its block (so nothing old is sent again); the token's is started again from the facts. */
  async reset(value, now = Date.now()) {
    console.log(`operator reset (${String(value).slice(0, 60)}): a new epoch`);
    clearTimeout(this.timer); this.timer = 0;
    for (const l of this.links.values()) l.stop();
    this.links.clear();
    this.market = new Market();
    this.hub = new Hub();
    if (this.treasury) this.cursors.treasury = { next: this.treasury.reader.next };
    this.treasury = null; this.token = null; this.cursors.chain = null;
    this.resetDone = value; this.resetAt = iso(now);
    for (const ws of this.ctx.getWebSockets()) { try { ws.close(1012, "reset"); } catch { /* gone */ } }
    await this.save(now);
  }

  rpcFor(chain) {
    if (!this.rpcs.has(chain)) this.rpcs.set(chain, new Rpc(this.cfg.chains[chain].rpc, { ua: UA }));
    return this.rpcs.get(chain);
  }

  /** How often the docs are read: every DOCS_SLOW_MS (ten minutes); every DOCS_MS (a minute) from DOCS_LEAD_MS (24 hours)
   *  before `at` until a token is accepted, and for DOCS_HOT_MS (an hour) after the sections watched change. */
  docsEvery(now, facts) {
    const at = Date.parse(facts.at || "");
    const soon = Number.isFinite(at) && now >= at - this.cfg.DOCS_LEAD_MS && !facts.token;
    const changed = this.docsMeta.changed_at > 0 && now - this.docsMeta.changed_at < this.cfg.DOCS_HOT_MS;
    return soon || changed ? this.cfg.DOCS_MS : this.cfg.DOCS_SLOW_MS;
  }

  async watchDocs(now) {
    const at = iso(now), m = this.docsMeta;
    m.read_at = now;
    const every = Math.round(this.docsEvery(now, factsOf(this.operator, this.found)) / 1000);
    // asked conditionally: a 304 costs nothing and changes nothing. Variational's host (GitBook) sent neither an ETag
    // nor a Last-Modified for llms-full.txt and answered If-Modified-Since with a full 200 (4 Dec 2026), so there the
    // copy is read whole and only a hash of the watched sections tells a change.
    const headers = { "User-Agent": UA };
    if (m.etag) headers["If-None-Match"] = m.etag;
    if (m.last_modified) headers["If-Modified-Since"] = m.last_modified;
    let text, res;
    try {
      res = await fetch(this.cfg.docsUrl, { headers, signal: AbortSignal.timeout(15000) });
      if (res.status === 304) {
        this.docs = { ...this.docs, at, status: "not modified", every_s: every };
        await this.retryNotices(new Set(), at);
        return;
      }
      if (!res.ok) { this.docs = { at, status: `HTTP ${res.status}`, every_s: every }; return; }
      text = await res.text();
    } catch (e) {
      this.docs = { at, status: short(e), every_s: every };
      return;
    }
    m.etag = res.headers.get("etag") || null;
    m.last_modified = res.headers.get("last-modified") || null;
    const validators = [m.etag && "etag", m.last_modified && "last-modified"].filter(Boolean).join(", ") || "none";
    const sections = {};
    for (const h of SECTIONS) { const t = sectionOf(text, h); if (t !== null) sections[h] = t; }
    if (!("$VAR" in sections)) { this.docs = { at, status: "no $VAR section", validators, every_s: every }; return; }
    const hash = await sha256(JSON.stringify(sections));
    if (m.hash && m.hash !== hash) { m.changed_at = now; console.log("docs: the watched sections changed"); }
    m.hash = hash;
    const cands = candidates(sections, this.cfg.chains), found = [];
    let asked = 0;
    for (const c of cands) {
      const prev = this.checked[c.address];
      if (prev && prev.var) { found.push({ ...prev.var, section: c.section, line: c.line }); continue; }
      if (prev && now - prev.at < 60 * 60e3) continue;           // not a VAR ERC-20 within the hour
      if (asked >= 3) break;                                     // at most three new addresses a minute
      asked++;
      let hit = null;
      for (const chain of order(c, this.cfg.chains)) {
        try {
          const f = await erc20(this.rpcFor(chain), c.address);
          if (isVar(f)) { hit = { address: c.address, chain, decimals: f.decimals, name: f.name }; break; }
        } catch { /* that chain did not answer: the next */ }
      }
      this.checked[c.address] = { at: now, var: hit };
      if (hit) found.push({ ...hit, section: c.section, line: c.line });
      else if (!this.seen.some((s) => s.address === c.address)) this.seen.push({ address: c.address, seen_at: at, section: c.section, why: "not a VAR ERC-20 on any configured chain" });
    }
    const facts = factsOf(this.operator, this.found);
    const d = decide({ token: facts.token, chain: facts.chain, conflicts: this.conflicts }, found, at, this.cfg.docsUrl);
    if (d.accept) { this.found = d.accept; console.log(`docs: found ${d.accept.token} on ${d.accept.chain}`); }
    if (d.conflicts.length) { this.conflicts.push(...d.conflicts); console.log(`docs: second address ${d.conflicts.map((c) => c.address).join(", ")}`); }
    for (const n of d.notes) await this.notify(n.key, n.text, at);
    await this.retryNotices(new Set(d.notes.map((n) => n.key)), at);
    this.docs = { at, status: "read", validators, every_s: Math.round(this.docsEvery(now, factsOf(this.operator, this.found)) / 1000),
      changed_at: m.changed_at ? iso(m.changed_at) : null, addresses: cands.length, found: this.found ? this.found.token : null, conflicts: this.conflicts.length };
  }

  // a message the owner could not be sent is tried again on the next docs rounds, at most five times in all
  async retryNotices(skip, at) {
    for (const [key, v] of Object.entries(this.notified)) if (!skip.has(key) && !v.ok && v.tries < 5 && v.text) await this.notify(key, v.text, at);
  }

  /** The owner is told through the watch Worker's Telegram path (service binding WATCH, entrypoint Notify). Once per
   *  key; a failed send is tried again on the next few docs rounds. */
  async notify(key, text, at) {
    const prev = this.notified[key];
    if (prev && (prev.ok || prev.tries >= 5)) return;
    let ok = false;
    try {
      ok = !!(this.env.WATCH && (await this.env.WATCH.send(text)));
    } catch (e) {
      console.log(`notify failed: ${short(e)}`);
    }
    this.notified[key] = { at, ok, tries: (prev ? prev.tries : 0) + 1, text: ok ? undefined : text };
    console.log(`${ok ? "told the owner" : "could not tell the owner"}: ${text}`);
  }

  // ---------- sources ----------
  async arrange(facts, now) {
    // the treasury: always (it is the live part before the launch)
    if (this.cfg.treasury && !this.treasury) {
      const t = this.cfg.treasury, c = this.cfg.chains[t.chain];
      const from = this.cursors.treasury && Number.isFinite(this.cursors.treasury.next) ? this.cursors.treasury.next : null;
      this.treasury = { rpc: this.rpcFor(t.chain), ok: null, reader: new LogReader({ rpc: this.rpcFor(t.chain), filters: treasuryFilters(t), from, confirm: c.confirm, span: c.span, lookback: 0 }) };
    }
    // the token: once it and its chain are known
    const key = facts.token && facts.chain && this.cfg.chains[facts.chain] ? `${facts.chain}:${facts.token}:${facts.distributor || ""}` : null;
    if ((this.token && this.token.key) !== key) {
      if (this.token) console.log(`chain reader for ${this.token.key} stopped`);
      this.token = null;
      if (key) {
        const c = this.cfg.chains[facts.chain], rpc = this.rpcFor(facts.chain);
        const saved = this.cursors.chain && this.cursors.chain.key === key ? this.cursors.chain.next : null;
        const from = Number.isFinite(saved) ? saved : facts.from_block;
        let decimals = facts.decimals;
        if (!Number.isInteger(decimals)) { try { decimals = (await erc20(rpc, facts.token)).decimals; } catch { decimals = null; } }
        if (!Number.isInteger(decimals)) { console.log(`chain reader for ${key}: decimals unknown yet`); return; }
        this.token = { key, rpc, ok: null, decimals, burn: facts.burn, reader: new LogReader({ rpc, filters: tokenFilters(facts), from, confirm: c.confirm, span: c.span, lookback: c.lookback }) };
        this.hub.cover.chain = null;
        console.log(`chain reader for ${key} from ${from === null || from === undefined ? `the head less ${c.lookback} blocks` : `block ${from}`}`);
      }
    }
    // the venues: from VENUE_LEAD_MS before `at` (or at once when there is no `at`)
    const at = Date.parse(facts.at || "");
    const want = Number.isFinite(at) && now < at - this.cfg.VENUE_LEAD_MS ? [] : facts.venues;
    const keys = new Set();
    for (const v of want) {
      let k = v.venue;
      if (keys.has(k)) k = `${v.venue}:${v.symbol}`;
      keys.add(k);
      if (this.links.has(k)) continue;
      const a = ADAPTERS[v.venue];
      this.market.add(k, v.venue, v.symbol, v.quote || a.quote(v.symbol), { sides: !!a.sides, now });
      // a local run's stub address in place of the venue's own (a venue with two sockets takes one per socket, in order)
      const override = this.cfg.venueUrls[v.venue];
      const pick = (url) => {
        const list = [].concat(override), i = a.legs ? a.legs(v.symbol).findIndex((l) => l.url === url) : 0;
        return list[Math.max(0, i)] || list[0];
      };
      const open = override ? (url) => openSocket(pick(url)) : openSocket;
      this.links.set(k, new VenueLink({ key: k, venue: v.venue, symbol: v.symbol, open, fetchImpl: (...x) => fetch(...x), rest: this.cfg.venueRest[v.venue] || null,
        onUpdates: (kk, ups, t) => this.onVenue(kk, ups, t), onState: (kk, up, t) => this.market.setUp(kk, up, t), log: (s) => console.log(s) }));
      console.log(`venue ${k} ${v.symbol} on`);
    }
    for (const [k, l] of this.links) if (!keys.has(k)) { l.stop(); this.links.delete(k); this.market.remove(k); console.log(`venue ${k} off`); }
    // a venue restored from storage that is no longer configured is not counted (its sides would be)
    for (const k of [...this.market.venues.keys()]) if (!keys.has(k)) this.market.remove(k);
  }

  onVenue(key, ups, now) {
    let changed = false;
    for (const u of ups) changed = this.market.apply(key, u, now) || changed;
    if (!changed || this.timer) return;
    this.timer = setTimeout(() => { this.timer = 0; this.toHub(Date.now()); this.flush(); }, this.cfg.FRAME_MS);
  }

  async pollTreasury() {
    const t = this.treasury;
    try {
      const { head, logs } = await t.reader.poll();
      this.hub.begin("treasury", t.reader.start);
      for (const [kind, e] of treasuryEvents(logs, this.cfg.treasury)) this.hub.event(kind, e);
      this.hub.set("heads", { ...this.hub.heads, treasury: { chain: this.cfg.treasury.chain, n: head.n, ts: head.ts } });
      t.ok = true;
    } catch (e) {
      t.ok = false;
      console.log(`treasury: ${short(e)}`);
    }
  }

  async pollChain() {
    const t = this.token;
    try {
      const { head, logs } = await t.reader.poll();
      this.hub.begin("chain", t.reader.start);
      for (const [kind, e] of tokenEvents(logs, { decimals: t.decimals, burn: t.burn })) this.hub.event(kind, e);
      this.hub.set("heads", { ...this.hub.heads, chain: { chain: t.key.split(":")[0], n: head.n, ts: head.ts } });
      t.ok = true;
    } catch (e) {
      t.ok = false;
      console.log(`chain: ${short(e)}`);
    }
  }
}

function relayOf(env) {
  const id = env.RELAY.idFromName("live");
  return env.LOCATION_HINT ? env.RELAY.get(id, { locationHint: env.LOCATION_HINT }) : env.RELAY.get(id);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/live/stream") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
      return relayOf(env).fetch(request);
    }
    if (url.pathname === "/live/state.json" && (request.method === "GET" || request.method === "HEAD")) {
      const key = new Request(`${url.origin}/live/state.json`);
      const cache = typeof caches !== "undefined" ? caches.default : null;
      const hit = cache && (await cache.match(key));
      if (hit) return hit;
      const res = await relayOf(env).fetch(new Request(`${url.origin}/state`));
      const out = new Response(res.body, { status: res.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=2" } });
      if (cache && res.ok) ctx.waitUntil(cache.put(key, out.clone()));
      return out;
    }
    return new Response("Not found", { status: 404 });
  },
};
