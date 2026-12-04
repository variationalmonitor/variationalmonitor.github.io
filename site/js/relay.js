// The relay's stream, read by the $VAR page (spec 36). One Cloudflare Durable Object (relay/, `variational-monitor-relay`)
// reads every venue, the token's chain and the Protocol Treasury once and sends every open page the same events over one
// WebSocket on the site's own origin, `/live/stream` (relay/hub.js has the wire format, AGENTS.md "The relay" the
// reasons). The page talks to no venue and no chain endpoint itself.
//
// StreamReader is relay/reader.js lifted: it keeps the page's place (epoch, seq, the last chain and treasury event it
// applied by block and log index, the last closed minute) and hands each event on exactly once, in order, whether it came
// in a snapshot, a resume or a live frame. relaySource drives it: it connects with the base's place, resumes after a
// drop, takes a fresh snapshot when the relay says the place is too old (`gap`: the page then reads its base again), and
// while no socket opens it tries again quietly with backoff and reads `/live/state.json` at most every 30 seconds.

const CHAIN = new Set(['transfer', 'claim']), TREASURY = new Set(['tin', 'tout']);
// `lg` (relay4, spec 48): the ledger's figures, whole in a snapshot and in state.json, by part (its top-level keys) in a
// `d` frame, merged here as relay/reader.js does (a part gone comes as null; `"lg": null` clears it)
// `lgl` (the two lists) the same way; `lgs` (the hourly series) whole in a snapshot and by its tail in a `d` frame
// ({at, each array from index at}), put in place here
const STATE = ['tk', 'bar', 'heads', 'src', 'launch', 'market', 'lg', 'lgl', 'lgs'], PARTS = new Set(['lg', 'lgl']), TAILS = new Set(['lgs']);
const tail = (cur, t) => { const out = { ...cur }; for (const [k, v] of Object.entries(t)) if (k !== 'at') out[k] = Array.isArray(v) ? (cur[k] || []).slice(0, t.at).concat(v) : v; return out; };
const gt = (e, p) => e.block > p.block || (e.block === p.block && e.index > p.index);
const place = p => {
  if (p == null || p === '') return null;
  if (typeof p === 'object') return Number.isFinite(p.block) ? { block: p.block, index: Number.isFinite(p.index) ? p.index : Infinity } : null;
  const [b, i] = String(p).split('.'), block = parseInt(b, 10), index = i === undefined ? Infinity : parseInt(i, 10);
  return Number.isFinite(block) ? { block, index: Number.isFinite(index) ? index : Infinity } : null;
};

export class StreamReader {
  /** base: the page's place as its base file holds it, {chain, treasury, bar}: a block, `block.index` or {block, index},
   *  and the start (ms) of its last closed minute (all optional: a page without a base starts from the relay's first) */
  constructor(base = {}, on = {}) {
    this.epoch = null; this.seq = 0;
    this.chain = place(base.chain);
    this.treasury = place(base.treasury);
    this.lastBar = Number.isFinite(base.bar) ? base.bar : -Infinity;
    this.state = {};
    this.gap = {};
    this.on = on;          // {event(kind, data), state(field, value), snapshot(msg)}
  }

  /** The stream's address with this reader's place in it. */
  url(base) {
    const p = new URLSearchParams();
    if (this.epoch) { p.set('epoch', this.epoch); p.set('seq', String(this.seq)); }
    const pos = x => (x ? (x.index === Infinity ? String(x.block) : `${x.block}.${x.index}`) : null);
    if (pos(this.chain)) p.set('chain', pos(this.chain));
    if (pos(this.treasury)) p.set('treasury', pos(this.treasury));
    if (Number.isFinite(this.lastBar)) p.set('bar', String(this.lastBar));
    const q = p.toString();
    return q ? `${base}?${q}` : base;
  }

  /** One frame (the text as received, or parsed). Returns the events applied. */
  frame(text) {
    const m = typeof text === 'string' ? JSON.parse(text) : text, applied = [];
    if (m.t === 'snap') {
      this.epoch = m.epoch; this.seq = m.seq; this.gap = m.gap || {};
      this.state = {};
      if (this.on.snapshot) this.on.snapshot(m);
      for (const f of STATE) if (f in m) this.setState(f, m[f]);
      for (const b of m.bars || []) this.apply(['', 'bar', b], applied);
      for (const e of m.events || []) this.apply(e, applied);
    } else if (m.t === 'catch') {
      for (const e of m.ev) this.apply(e, applied);
    } else if (m.t === 'resume') {
      this.epoch = m.epoch;
    } else if (m.t === 'd') {
      for (const e of m.ev || []) this.apply(e, applied);
      this.seq = Math.max(this.seq, m.seq);
      for (const f of STATE) if (f in m) this.setState(f, PARTS.has(f) && m[f] && this.state[f] ? { ...this.state[f], ...m[f] }
        : TAILS.has(f) && m[f] && this.state[f] && Number.isFinite(m[f].at) ? tail(this.state[f], m[f]) : m[f]);
    }
    return applied;
  }

  setState(f, v) {
    this.state[f] = v;
    if (this.on.state) this.on.state(f, v);
  }

  apply([, kind, data], applied) {
    if (CHAIN.has(kind)) {
      if (this.chain && !gt(data, this.chain)) return;
      this.chain = { block: data.block, index: data.index };
    } else if (TREASURY.has(kind)) {
      if (this.treasury && !gt(data, this.treasury)) return;
      this.treasury = { block: data.block, index: data.index };
    } else if (kind === 'bar') {
      if (data.start <= this.lastBar) return;
      this.lastBar = data.start;
    }
    applied.push([kind, data]);
    if (this.on.event) this.on.event(kind, data);
  }
}

/** The relay's stream on the page's own origin (`wss://varmonitor.xyz/live/stream`), and its snapshot over plain HTTP; with
 *  a rehearsal's secret (rehearsal.js) the rehearsal object's own two, `/live/r/<secret>/...`, and never the real ones. */
export const relayUrls = (loc, secret = null) => {
  const o = loc || (typeof location !== 'undefined' ? location : null);
  if (!o || !/^https?:$/.test(o.protocol)) return null;
  if (secret !== null && !/^[A-Za-z0-9_-]{24,128}$/.test(String(secret))) return null;
  const at = secret ? `/live/r/${secret}` : '/live';
  return { stream: `${o.protocol === 'https:' ? 'wss' : 'ws'}://${o.host}${at}/stream`, state: `${o.protocol}//${o.host}${at}/state.json`, rehearsal: !!secret };
};

/** Whether a state.json's events (the last 100) join the reader's place with no hole: for each domain, the reader has a
 *  place and the first event held of that domain is at or before it, or none of that domain is held. A reader with no
 *  place takes none of a domain's events this way: a partial history read from zero would be false. */
export function joins(reader, doc) {
  const first = {};
  for (const [, kind, d] of doc.events || []) {
    const dom = CHAIN.has(kind) ? 'chain' : TREASURY.has(kind) ? 'treasury' : null;
    if (dom && !first[dom]) first[dom] = d;
  }
  return ['chain', 'treasury'].every(dom => !first[dom] || (reader[dom] && !gt(first[dom], reader[dom])));
}

/** Read the relay: `urls` {stream, state}, `base` the base's place, `on` the reader's callbacks plus `gap()` (the place is
 *  older than the relay holds: the page reads its base again and calls `restart(newPlace)`), `up()`, `down()`.
 *  `WS` and `fetchImpl` for tests. Returns { stop, restart(base), reader }. */
export function relaySource(urls, base, on, { WS = typeof WebSocket === 'function' ? WebSocket : null, fetchImpl = typeof fetch === 'function' ? fetch : null,
  first = 15000, quiet = 75000, polls = 30000 } = {}) {
  let reader = new StreamReader(base, on), ws = null, dead = false, wait = 2000, timer = 0, watchdog = 0, pollTimer = 0, fails = 0, opened = 0;
  const clear = () => { clearTimeout(timer); clearTimeout(watchdog); };
  const down = () => { if (on.down) on.down(); };
  // nothing heard for `quiet` ms (the relay sends a heartbeat after 30 s of nothing): the socket is dead
  const alive = () => { clearTimeout(watchdog); watchdog = setTimeout(() => { try { ws && ws.close(); } catch { /* gone */ } }, quiet); };
  const open = () => {
    if (dead || !WS || !urls || !urls.stream) { schedulePoll(); return; }
    let greeted = false;
    try { ws = new WS(reader.url(urls.stream)); } catch { retry(); return; }
    opened = Date.now();
    // a socket that opens and never greets is no relay: closed after `first` ms
    clearTimeout(watchdog); watchdog = setTimeout(() => { if (!greeted) { try { ws.close(); } catch { /* gone */ } } }, first);
    ws.onmessage = e => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (!greeted) { greeted = true; fails = 0; wait = 2000; stopPoll(); if (on.missing) on.missing(false); if (on.up) on.up(); }
      alive();
      reader.frame(m);
      if (m.t === 'snap' && m.gap && (m.gap.chain || m.gap.treasury) && on.gap) on.gap(m.gap);
    };
    ws.onerror = () => {};
    ws.onclose = () => { ws.onmessage = ws.onclose = null; clearTimeout(watchdog); down(); retry(); };
  };
  const retry = () => {
    if (dead) return;
    fails++;
    if (fails >= 2) schedulePoll();
    timer = setTimeout(open, wait);
    wait = Math.min(60000, wait * 2);
  };
  // no socket: the snapshot over HTTP, at most every `polls` ms, applied only where it joins the page's place
  const poll = async () => {
    pollTimer = 0;
    if (dead || !fetchImpl || !urls || !urls.state) return;
    try {
      const r = await fetchImpl(urls.state, { cache: 'no-store' });
      // a rehearsal's path that answers 404 (its secret wrong or removed): not running; nothing else is asked instead
      if (on.missing) on.missing(r.status === 404);
      // neither the socket nor the snapshot answers: the page may fall back to the hourly copy of the relay's figures
      if (!r.ok && on.unreachable) on.unreachable();
      if (r.ok) {
        const doc = await r.json();
        if (doc && doc.t === 'snap') {
          for (const f of STATE) if (f in doc) reader.setState(f, doc[f]);
          if (joins(reader, doc)) {
            for (const b of doc.bars || []) reader.apply(['', 'bar', b], []);
            for (const e of doc.events || []) reader.apply(e, []);
          }
        }
      }
    } catch { if (on.unreachable) on.unreachable(); /* quiet: the files stay on the page with their As of */ }
    schedulePoll();
  };
  // the first poll as soon as the socket has failed twice (a rehearsal's missing path is then said within seconds), then
  // every `polls` ms
  let polled = false;
  const schedulePoll = () => { if (!pollTimer && !dead) { pollTimer = setTimeout(poll, polled ? polls : 0); polled = true; } };
  const stopPoll = () => { clearTimeout(pollTimer); pollTimer = 0; };
  open();
  return {
    get reader() { return reader; },
    /** A new base: a fresh reader from its place, and a fresh snapshot (no epoch: nothing is resumed past the base). */
    restart(next) {
      // a place may be given as {block, index} (a reader's own) or as the base names it
      reader = new StreamReader(next || {}, on);
      clear(); stopPoll();
      if (ws) { ws.onclose = null; ws.onmessage = null; try { ws.close(); } catch { /* gone */ } ws = null; }
      wait = 2000; fails = 0;
      open();
    },
    stop() { dead = true; clear(); stopPoll(); if (ws) { ws.onclose = null; try { ws.close(); } catch { /* gone */ } } },
  };
}
