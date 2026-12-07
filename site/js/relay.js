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
// `first` (relay5, audit B06): the launch's first trade and launch price, whole; relay4 sends none
// the state fields, as relay/reader.js lists them (its FIELDS; tests/var-relay5.test.mjs holds them equal, entry 20)
export const STATE = ['tk', 'bar', 'heads', 'src', 'launch', 'market', 'lg', 'lgl', 'lgs', 'first'];
// Identity/state precedes retained history; forming candles and the quote come last.
const BEFORE_HISTORY = STATE.filter(f => f !== 'tk' && f !== 'bar');
const revisionOf = (epoch, ver) => typeof epoch === 'string' && epoch && Number.isSafeInteger(ver) && ver >= 0 ? { epoch, ver } : null;
const orderedBars = xs => [...(xs || [])].sort((a, b) => a.start - b.start); // stable: first source for a minute wins
const PARTS = new Set(['lg', 'lgl']), TAILS = new Set(['lgs']);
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
    this.epoch = null; this.seq = 0; this.ver = null; this.edge = false;
    this.chain = place(base.chain);
    this.treasury = place(base.treasury);
    this.lastBar = Number.isFinite(base.bar) ? base.bar : -Infinity;
    this.state = {};
    this.gap = {};
    this.on = on;          // {event(kind, data), state(field, value), snapshot(msg)}
    this.guardTreasury = typeof on.coverage === 'function';
    this.treasuryComplete = false;
    this.treasurySequence = false;
    this.receipts = null;
    this.pending = null;
    this.observedEpoch = null; this.retiredEpochs = new Set();
    this.baseBar = this.lastBar; this.seenBars = new Set();
  }

  /** The stream's address with this reader's place in it. */
  url(base, { snapshot = false } = {}) {
    const p = new URLSearchParams();
    if (!snapshot && this.epoch && !this.pending) { p.set('epoch', this.epoch); p.set('seq', String(this.seq)); }
    // resuming from the edge's snapshot (spec 49): the relay sends only what changed since its state version
    if (!snapshot && this.edge && this.epoch && !this.pending) { p.set('snap', 'edge'); if (Number.isFinite(this.ver)) p.set('ver', String(this.ver)); }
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
      if (this.retiredEpochs.has(m.epoch) || ((this.observedEpoch || this.epoch) === m.epoch && Number.isFinite(this.ver) && Number.isFinite(m.ver) && m.ver < this.ver)) return applied;
      const was = this.observedEpoch || this.epoch;
      if (was && m.epoch && m.epoch !== was) this.renew(m.epoch, was);
      this.observedEpoch = m.epoch; this.frameRevision = revisionOf(m.epoch, m.ver);
      if (was !== m.epoch) this.seq = 0;
      this.epoch = m.epoch; this.gap = m.gap || {}; this.cover = m.cover || {};
      const joined = !!this.treasury && !this.gap.treasury &&
        Number.isFinite(this.cover.treasury) && this.treasury.block + (this.treasury.index === Infinity ? 1 : 0) >= this.cover.treasury;
      const retained = this.treasury && Number.isSafeInteger(this.cover.treasury) &&
        (this.gap.treasury == null || this.gap.treasury === this.cover.treasury) &&
        this.treasury.block + (this.treasury.index === Infinity ? 1 : 0) < this.cover.treasury ? this.cover.treasury : null;
      const receiptVersion = revisionOf(m.epoch, m.ver) && (was !== m.epoch || m.seq >= this.seq) ? m.ver : null;
      this.beginDelivery({ seq: m.seq, more: Math.max(0, m.more || 0), joined, retained, receiptVersion, kind: 'snap' });
      if (Number.isFinite(m.ver)) this.ver = m.ver;
      this.state = {};
      if (this.on.snapshot) this.on.snapshot(m);
      if (!joined && Number.isFinite(this.cover.treasury)) this.gap.treasury = this.cover.treasury;
      if ((this.gap.chain || this.gap.treasury) && this.on.gap) this.on.gap(this.gap);
      for (const f of BEFORE_HISTORY) if (f in m) this.setState(f, m[f]);
      for (const b of orderedBars(m.bars)) this.apply(['', 'bar', b], applied);
      for (const e of m.events || []) this.apply(e, applied);
      for (const f of ['bar', 'tk']) if (f in m) this.setState(f, m[f]);
      if (!this.pending.more) this.endDelivery(applied);
    } else if (m.t === 'catch') {
      if (!this.pending || this.pending.kind !== 'snap') return applied;
      for (const e of m.ev) this.apply(e, applied);
      if (--this.pending.more <= 0) this.endDelivery(applied);
    } else if (m.t === 'resume') {
      this.epoch = m.epoch;
      this.beginDelivery({ seq: m.seq, joined: this.treasurySequence, kind: 'resume' });
    } else if (m.t === 'd') {
      this.frameRevision = revisionOf(this.observedEpoch || this.epoch, m.ver);
      const olderState = Number.isFinite(this.ver) && Number.isFinite(m.ver) && m.ver < this.ver;
      const receiptFrame = !this.pending && !olderState && this.receipts && this.receiveReceipts(m.ev || [], m.seq);
      for (const e of m.ev || []) this.apply(e, applied);
      if (!this.pending) this.seq = Math.max(this.seq, m.seq);
      if (Number.isFinite(m.ver) && !olderState) this.ver = m.ver;
      // what changed is handed on with the merged state (audit E01, E04): a part frame's parts, a tail's first index, so
      // the page applies those alone (a frame that moves only the ledger's time redraws no card; a new hour is one hour)
      for (const f of STATE) {
        if (!(f in m) || olderState) continue;
        if (PARTS.has(f) && m[f] && this.state[f]) this.setState(f, { ...this.state[f], ...m[f] }, { parts: Object.keys(m[f]) });
        else if (TAILS.has(f) && m[f] && this.state[f] && Number.isFinite(m[f].at)) this.setState(f, tail(this.state[f], m[f]), { at: m[f].at });
        else this.setState(f, m[f]);
      }
      if (this.pending && this.pending.kind === 'resume' && m.seq >= this.pending.seq) this.endDelivery(applied);
      if (receiptFrame && m.heads?.treasury && Number.isSafeInteger(m.ver) && m.ver > this.receipts.ver) {
        this.receipts.ver = m.ver;
        this.finishReceipts(m.heads.treasury);
      }
    }
    return applied;
  }

  // A snapshot may have several catch packets. Its final sequence and Treasury clock are authoritative only after
  // every declared packet arrived. A disconnect requests a new snapshot from the last applied positions.
  beginDelivery(p) {
    this.pending = { ...p, events: [] };
    this.treasuryComplete = false;
    if (this.on.coverage) this.on.coverage(false);
  }

  endDelivery(applied = []) {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    this.treasuryComplete = p.joined;
    if (!p.retainProof) this.treasurySequence = p.joined;
    for (const e of p.events) this.apply(e, applied);
    // A complete snapshot can show individual retained transfers even when the older interval cannot join.
    // These observations do not move the reader's cursor or certify the missing interval.
    if (!p.joined && p.retained !== null && p.kind === 'snap' && this.on.treasuryRetained) {
      for (const [, kind, d] of p.events) {
        if (d?.block >= p.retained && this.on.treasuryEvent?.(d, kind)) this.on.treasuryRetained(kind, d);
      }
    }
    if (p.kind === 'snap' && p.receiptVersion !== null && this.on.treasuryReceipts) {
      this.on.treasuryReceiptReset?.();
      this.receipts = !p.joined && p.retained !== null && this.gap.treasury === p.retained &&
        Number.isSafeInteger(p.seq) && p.seq >= 0 ? this.retainReceipts(p) : null;
      if (this.receipts) this.finishReceipts(this.state.heads?.treasury);
    }
    this.seq = p.seq;
    if (this.on.coverage) this.on.coverage(this.treasuryComplete);
    // Events are dated in their own order before the completed range's clock rolls the day forward.
    if (this.treasuryComplete && this.state.heads) this.setState('heads', this.state.heads);
  }

  retainReceipts(p) {
    const waiting = [];
    let seq = 0;
    for (const [n, kind, data] of p.events) {
      if (!Number.isSafeInteger(n) || n <= seq || n > p.seq) return null;
      seq = n;
      if (kind !== 'tin') continue;
      if (!Number.isSafeInteger(data?.block)) return null;
      if (data.block >= p.retained) waiting.push(data);
    }
    return waiting.length <= 10000 ? { from: p.retained, seq: p.seq, ver: p.receiptVersion, head: null, latest: [], waiting } : null;
  }

  /** A gapped Treasury base can still show transactions from a complete retained range. This cursor never joins the
   *  aggregate, and a delta may extend it only when every intervening event sequence has arrived. */
  receiveReceipts(events, seq) {
    const tail = this.receipts;
    if (!Number.isSafeInteger(seq) || seq < tail.seq || (seq === tail.seq && events.length)) return false;
    for (const [n, kind, data] of events) {
      if (n !== tail.seq + 1 || n > seq) { this.receipts = null; return false; }
      tail.seq = n;
      if (kind === 'tin') tail.waiting.push(data);
    }
    if (tail.seq !== seq || tail.waiting.length > 10000) { this.receipts = null; return false; }
    return true;
  }

  finishReceipts(head) {
    const tail = this.receipts;
    if (!this.on.treasuryHead?.(head)) return;
    const last = tail.head;
    const base = this.on.treasuryBase?.();
    if (last && (head.n < last.n || head.ts < last.ts || (head.n === last.n && head.ts !== last.ts))) {
      this.receipts = null;
      this.on.treasuryReceiptReset?.();
      return;
    }
    if (head.n < tail.from || (base && (head.n <= base.n || head.ts < base.ts)) ||
        (tail.head?.n === head.n && !tail.waiting.length)) return;
    const rows = new Map(tail.latest.map(r => [r.tx.toLowerCase(), r]));
    const positions = new Map(tail.latest.map(r => [r.block + ':' + r.index, r.tx.toLowerCase()]));
    const waiting = [];
    let clock = last || base;
    for (const d of [...tail.waiting].sort((a, b) => a?.block - b?.block || a?.index - b?.index)) {
      if (!this.on.treasuryEvent?.(d, 'tin') || !Number.isSafeInteger(d.n) || d.n < 1 || d.block < tail.from ||
          Number(d.usd.toFixed(6)) !== d.usd || (last && d.block <= last.n)) {
        this.receipts = null;
        return;
      }
      const ts = Date.parse(d.ts) / 1000;
      if (!Number.isSafeInteger(ts) || (clock && (ts < clock.ts || (d.block === clock.n && ts !== clock.ts)))) {
        this.receipts = null;
        return;
      }
      clock = { n: d.block, ts };
      if (d.block > head.n && ts >= head.ts) { waiting.push(d); continue; }
      if (d.block > head.n) { this.receipts = null; return; }
      if (ts > head.ts || (d.block === head.n && ts !== head.ts)) { this.receipts = null; return; }
      const key = d.tx.toLowerCase(), prior = rows.get(key);
      const pos = d.block + ':' + d.index, tx = positions.get(pos);
      if ((tx && tx !== key) || (prior && (prior.block !== d.block || prior.index !== d.index ||
          prior.n !== d.n || prior.usd !== d.usd || prior.ts !== d.ts))) {
        this.receipts = null; return;
      }
      positions.set(pos, key);
      rows.set(key, d);
    }
    tail.waiting = waiting;
    tail.head = head;
    tail.latest = [...rows.values()].filter(r => r.usd > 0).sort((a, b) => b.block - a.block || b.index - a.index).slice(0, 5);
    this.on.treasuryReceipts(tail.latest, { from: tail.from, head });
  }

  /** A new epoch (the operator's reset, audit B08): the relay dropped its bars and the page replaces everything it holds
   *  (`on.epoch`), so the new epoch's minutes are taken from its first; the treasury's place stands (its reader is not
   *  reset), and the token's transfers come again from the facts' first block (Latest claims only reads them). */
  renew(epoch, was) {
    // once per epoch: the copy read before the socket and the socket's snapshot of the same new epoch renew once
    if (was && was !== epoch) this.retiredEpochs.add(was);
    this.observedEpoch = epoch;
    // Versions and delivery sequences belong to one epoch. A reset may begin with a recent HTTP copy
    // that cannot join the cash cursor, so it need not establish a new socket version.
    this.epoch = null; this.seq = 0; this.ver = null;
    this.pending = null; this.state = {};
    this.lastBar = this.baseBar = -Infinity; this.seenBars.clear();
    this.receipts = null;
    if (this.on.epoch) this.on.epoch(epoch, was);
  }

  /** A state field, whole (`delta` undefined) or merged from a frame's part (`delta`: {parts} or {at}). */
  setState(f, v, delta) {
    const now = this.on.now ? this.on.now() : Date.now(), ceiling = now + 5 * 60000;
    if (v && ((f === 'tk' && v.ts > ceiling) || (f === 'bar' && (v.start > Math.floor(now / 60000) * 60000 || v.source_ts > ceiling)))) return;
    if (f === 'tk' && Number.isFinite(v?.ts) && v.ts > now) v = { ...v, ts: now };
    this.state[f] = v;
    const h = f === 'heads' && v && v.treasury;
    if (this.treasuryComplete && h && h.processed === true && Number.isSafeInteger(h.n) &&
        (!this.on.treasuryHead || this.on.treasuryHead(h)) && (!this.treasury || h.n >= this.treasury.block)) {
      this.treasury = { block: h.n, index: Infinity };
    }
    if (this.on.state) this.on.state(f, v, this.frameRevision ? { ...delta, revision: this.frameRevision } : delta);
  }

  apply(e, applied) {
    const [, kind, data] = e;
    if (CHAIN.has(kind)) {
      if (this.chain && !gt(data, this.chain)) return;
      this.chain = { block: data.block, index: data.index };
    } else if (TREASURY.has(kind)) {
      if (this.guardTreasury) {
        if (this.pending) { this.pending.events.push(e); return; }
        if (!this.treasuryComplete) return;
      }
      if (this.on.treasuryEvent && !this.on.treasuryEvent(data, kind)) {
        this.treasuryComplete = this.treasurySequence = false;
        this.on.coverage?.(false);
        return;
      }
      if (this.treasury && !gt(data, this.treasury)) return;
      this.treasury = { block: data.block, index: data.index };
    } else if (kind === 'bar') {
      const now = this.on.now ? this.on.now() : Date.now(), ceiling = now + 5 * 60000;
      if (!Number.isFinite(data.start) || data.start + 60000 > now || data.source_ts > ceiling || data.start <= this.baseBar || this.seenBars.has(data.start) || data.start < this.lastBar - 1500 * 60000) return;
      this.seenBars.add(data.start);
      if (data.start > this.lastBar) {
        this.lastBar = data.start;
        for (const t of this.seenBars) if (t < this.lastBar - 1500 * 60000) this.seenBars.delete(t);
      }
    }
    applied.push([kind, data]);
    if (this.on.event) this.on.event(kind, data);
  }
}

/** Both relays have fixed same-origin addresses. Private reads and WebSocket handshakes carry the HttpOnly cookie. */
export const relayUrls = (loc, rehearsal = false) => {
  const o = loc || (typeof location !== 'undefined' ? location : null);
  if (!o || !/^https?:$/.test(o.protocol) || typeof rehearsal !== 'boolean') return null;
  const at = rehearsal ? '/live/rehearsal' : '/live';
  return { stream: `${o.protocol === 'https:' ? 'wss' : 'ws'}://${o.host}${at}/stream`, state: `${o.protocol}//${o.host}${at}/state.json`, rehearsal };
};

/** What a reader does with the edge's copy of the snapshot, `/live/state.json` (spec 49: cached two seconds at the edge,
 *  the last 100 events and three hours of bars). `state`: its state fields are newer than the reader's (latest wins);
 *  `take`: its events and bars that join the reader's place with no hole; `resume`: 'edge' (the socket resumes from the
 *  copy's seq and version: the reader then holds all it would have held), 'own' (from the reader's own seq, same epoch),
 *  or null (a snapshot built from the reader's place: the copy cannot show that nothing lies between). By domain, a
 *  copy joins only where it holds an event of that domain at or before the reader's place: a domain with none in the
 *  last 100 events (the treasury's are rare beside the token's transfers) cannot be shown to have nothing missing. */
export function edgePlan(reader, doc) {
  const evs = (doc && doc.events) || [], none = { state: false, take: [], resume: null };
  if (!doc || doc.t !== 'snap' || reader.retiredEpochs.has(doc.epoch)) return none;
  if (!reader.pending && reader.epoch && reader.epoch === doc.epoch && Number.isFinite(reader.seq)) {
    // the same epoch: exact by sequence (the ring's seqs are consecutive)
    const newer = doc.seq >= reader.seq && !(Number.isFinite(reader.ver) && Number.isFinite(doc.ver) && doc.ver < reader.ver);
    if (!newer) return { state: false, take: [], resume: 'own' };
    const first = evs.length ? evs[0][0] : doc.seq + 1;
    if (reader.seq >= first - 1) return { state: true, take: evs.filter(e => e[0] > reader.seq), resume: 'edge' };
    return { state: true, take: [], resume: 'own' };
  }
  // by place, per domain
  const firsts = {};
  for (const e of evs) { const d = domOf(e[1]); if (d && !firsts[d]) firsts[d] = e[2]; }
  const at = (d, p) => !!p && !!firsts[d] && !gt(firsts[d], p);
  const bars = orderedBars(doc.bars), b0 = bars.length ? bars[0].start : null, la = doc.launch && Date.parse(doc.launch.at);
  // the token's transfers: the page reads them for Latest claims only (its token figures are the relay's ledger), so it
  // takes them from the copy on, whatever its place; where the copy does not show its place joins (`chainFrom`), the
  // claims it held are dropped, so the list is the copy's latest and never a list with a hole in it
  const chainFrom = !!reader.chain && !at('chain', reader.chain);
  const ok = {
    chain: true, treasury: at('treasury', reader.treasury),
    // bars: none held, or the copy's first at or before the minute after the reader's last, or the copy's first the
    // first minute counted (a minute before the launch time: the relay holds none before it)
    bar: b0 === null || !Number.isFinite(reader.lastBar) || (Number.isFinite(reader.lastBar) && reader.lastBar >= b0 - 60000) || (Number.isFinite(la) && b0 <= la - 60000),
  };
  const take = evs.filter(e => { const d = e[1] === 'bar' ? 'bar' : domOf(e[1]); return d && ok[d]; });
  return { state: true, take, bars: ok.bar, chainFrom, resume: ok.treasury && ok.bar ? 'edge' : null };
}
const domOf = kind => (CHAIN.has(kind) ? 'chain' : TREASURY.has(kind) ? 'treasury' : null);

/** Read the relay: `urls` {stream, state}, `base` the base's place, `on` the reader's callbacks plus `gap()` (the place is
 *  older than the relay holds: the page reads its base again and calls `restart(newPlace)`), `up()`, `down()`.
 *  `WS` and `fetchImpl` for tests. Returns { stop, restart(base), reader }. */
export function relaySource(urls, base, on, { WS = typeof WebSocket === 'function' ? WebSocket : null, fetchImpl = typeof fetch === 'function' ? fetch : null,
  first = 15000, quiet = 75000, polls = 30000, boot = 5000, random = Math.random } = {}) {
  let reader = new StreamReader(base, on), ws = null, dead = false, timer = 0, watchdog = 0, pollTimer = 0, fails = 0;
  const clear = () => { clearTimeout(timer); clearTimeout(watchdog); };
  const down = () => { if (on.down) on.down(); };
  // nothing heard for `quiet` ms (the relay sends a heartbeat after 30 s of nothing, frames at most every 5 s): dead
  const alive = () => { clearTimeout(watchdog); watchdog = setTimeout(() => { try { ws && ws.close(); } catch { /* gone */ } }, quiet); };
  // the edge's copy of the snapshot (spec 49: /live/state.json, cached two seconds at the edge): applied where it joins
  // the page's place, and its epoch, seq and version kept for the socket to resume from. Its plan when it answered. A read
  // that has not answered within `boot` ms is given up (aborted, and whatever it brings later is dropped), so a stalled
  // read never keeps a healthy socket from opening (audit B23): the socket then asks for a snapshot built from its place.
  const read = async signal => {
    const r = await fetchImpl(urls.state, { cache: 'no-store', ...(signal ? { signal } : {}) });
    return { status: r.status, doc: r.ok ? await r.json() : null };
  };
  const edge = async () => {
    if (!fetchImpl || !urls || !urls.state) return null;
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    let late = false, timer2 = 0;
    try {
      const got = await Promise.race([read(ctl && ctl.signal), new Promise(res => { timer2 = setTimeout(() => { late = true; if (ctl) ctl.abort(); res(null); }, boot); })]);
      clearTimeout(timer2);
      if (late || !got) return null;
      // a rehearsal's path that answers 404 (its secret wrong or removed): not running; nothing else is asked instead
      if (on.missing) on.missing(got.status === 404);
      let doc = got.doc;
      if (dead || !doc || doc.t !== 'snap' || reader.retiredEpochs.has(doc.epoch)) return null;
      const filtered = on.edgeState ? await on.edgeState(doc) : null;
      if (filtered) doc = filtered.doc;
      if (dead || !doc || reader.retiredEpochs.has(doc.epoch)) return null;
      // the copy of a new epoch (a reset: the socket was closed 1012 and the page reconnects from the copy)
      const was = reader.observedEpoch || reader.epoch;
      if (was && doc.epoch && doc.epoch !== was) reader.renew(doc.epoch, was);
      else if (doc.epoch) reader.observedEpoch = doc.epoch;
      const plan = edgePlan(reader, doc);
      if (plan.state) {
        reader.frameRevision = revisionOf(doc.epoch, doc.ver);
        const same = !reader.pending && reader.epoch === doc.epoch;
        const joined = plan.resume === 'edge' && (!same || reader.treasurySequence);
        reader.beginDelivery({ seq: plan.resume === 'edge' ? doc.seq : reader.seq, joined, kind: 'edge', retainProof: plan.resume !== 'edge' });
      }
      if (plan.chainFrom && on.chainFrom) on.chainFrom();
      if (plan.state) for (const f of BEFORE_HISTORY) if (f in doc) reader.setState(f, doc[f]);
      if (plan.bars) for (const b of orderedBars(doc.bars)) reader.apply(['', 'bar', b], []);
      for (const e of plan.take) reader.apply(e, []);
      if (plan.state) for (const f of ['bar', 'tk']) if (f in doc) reader.setState(f, doc[f]);
      if (plan.state) reader.endDelivery();
      // the token's transfers from the copy on: a place the copy leaves where it was moves to the relay's chain head, so a
      // snapshot built for this reader never carries the transfers it does not read
      const n = doc.heads && doc.heads.chain && doc.heads.chain.n;
      if ((plan.chainFrom || !reader.chain) && Number.isFinite(n) && (!reader.chain || reader.chain.block < n)) reader.chain = { block: n, index: Infinity };
      if (plan.resume === 'edge') { reader.epoch = doc.epoch; reader.seq = doc.seq; if (Number.isFinite(doc.ver)) reader.ver = doc.ver; }
      return filtered?.forceSnapshot ? { ...plan, forceSnapshot: true } : plan;
    } catch { return null; }
  };
  const open = async () => {
    if (dead) return;
    if (!WS || !urls || !urls.stream) { schedulePoll(); return; }
    // every (re)connect reads the edge's snapshot first, then resumes from it (a snapshot built per reader only when the
    // edge cannot be read)
    const plan = await edge();
    if (dead) return;
    if (!plan && fails >= 2 && on.unreachable) on.unreachable();
    // resuming (from the copy, or from its own seq in the same epoch) says `snap=edge`: told `stale` rather than given a
    // snapshot built for it when it cannot; with neither, the snapshot is built from its place
    reader.edge = !!plan && plan.resume !== null;
    // HTTP state holds a recent event cut. A reader with an unjoined base needs the socket's full retained range.
    const snapshot = plan?.forceSnapshot || (!!on.treasuryReceipts && !!reader.treasury && !reader.treasurySequence);
    let greeted = false, ready = false;
    try { ws = new WS(reader.url(urls.stream, { snapshot })); } catch { retry(); return; }
    // a socket that opens and says nothing for longer than the relay's heartbeat is no relay
    clearTimeout(watchdog); watchdog = setTimeout(() => { if (!greeted) { try { ws.close(); } catch { /* gone */ } } }, first);
    ws.onmessage = e => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      // a resume the relay cannot make (a new epoch after a deploy): the edge's copy again, and connect from it
      if (m.t === 'stale') {
        const was = reader.observedEpoch || reader.epoch;
        if (!reader.retiredEpochs.has(m.epoch)) {
          if (m.epoch && was && m.epoch !== was) reader.renew(m.epoch, was);
          reader.epoch = null;
        }
        ws.onclose = null; ws.onmessage = null; clearTimeout(watchdog); try { ws.close(); } catch { /* gone */ } ws = null; timer = setTimeout(open, jitter(0, 2000)); return; }
      if (!greeted) { greeted = true; fails = 0; stopPoll(); if (on.missing) on.missing(false); }
      alive();
      reader.frame(m);
      if (!ready && !reader.pending) { ready = true; if (on.up) on.up(); }
    };
    ws.onerror = () => {};
    // closed with 4000 (relay4: a reader told `stale` is closed at once, its frame possibly unseen): as `stale`, the edge's
    // copy again and resume from it, no back-off counted
    ws.onclose = e => {
      ws.onmessage = ws.onclose = null; clearTimeout(watchdog);
      if (e && e.code === 4000 && !greeted) { reader.epoch = null; ws = null; timer = setTimeout(open, jitter(0, 2000)); return; }
      // A retired rehearsal session reconnects only to the private address. The browser supplies its current cookie.
      if (e && e.code === 4001) {
        down(); ws = null; timer = setTimeout(open, jitter(0, 2000)); return;
      }
      down(); retry();
    };
  };
  // the back-off (spec 49), so thousands of readers do not come back in the same second after a deploy: the first try
  // again anywhere in 0 to 5 s, then 2 s doubling to 60 s, each by plus or minus half. Past the relay's reader limit a
  // socket is refused (503): the page reads the edge's snapshot every `polls` ms meanwhile, As of
  const jitter = (lo, hi) => lo + random() * (hi - lo);
  const backoff = n => (n <= 1 ? jitter(0, 5000) : Math.min(60000, 2000 * 2 ** (n - 2)) * jitter(0.5, 1.5));
  const retry = () => {
    if (dead) return;
    fails++;
    if (fails >= 2) schedulePoll();
    timer = setTimeout(open, backoff(fails));
  };
  // no socket: the snapshot over HTTP, at most every `polls` ms, applied only where it joins the page's place
  const poll = async () => {
    pollTimer = 0;
    if (dead) return;
    const got = !!(await edge());
    // neither the socket nor the snapshot answers: the page may fall back to the hourly copy of the relay's figures
    if (!got && on.unreachable) on.unreachable();
    schedulePoll();
  };
  const schedulePoll = () => { if (!pollTimer && !dead) pollTimer = setTimeout(poll, polls); };
  const stopPoll = () => { clearTimeout(pollTimer); pollTimer = 0; };
  open();
  return {
    get reader() { return reader; },
    /** A new base: a fresh reader from its place, and a fresh snapshot (no epoch: nothing is resumed past the base). */
    restart(next) {
      // a place may be given as {block, index} (a reader's own) or as the base names it
      const prior = reader;
      reader = new StreamReader(next || {}, on);
      reader.retiredEpochs = prior.retiredEpochs; reader.observedEpoch = prior.observedEpoch;
      clear(); stopPoll();
      if (ws) { ws.onclose = null; ws.onmessage = null; try { ws.close(); } catch { /* gone */ } ws = null; }
      fails = 0;
      open();
    },
    stop() { dead = true; clear(); stopPoll(); if (ws) { ws.onclose = null; try { ws.close(); } catch { /* gone */ } } },
  };
}
