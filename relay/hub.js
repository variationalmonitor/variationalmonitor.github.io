// The hub: what every reader is sent. Events that must not be missed (a token transfer, a distributor log, the
// treasury's USDC in and out, a closed one-minute bar) get a sequence number and stay in a ring; state that only matters
// at its latest (the ticker, the forming bar, the chain heads, the sources' status, the launch facts) rides along in
// frames. Pure: no network, no timers, no Cloudflare (tests/relay-hub.test.mjs).
//
// Wire format (JSON text frames; readers send nothing):
//   {"t":"snap","v":1,"epoch","seq","at","launch","tk","bar","bars","heads","market","src","cover","gap","events":[...],"more":k}
//       (connect with ?chain=<block>[.<index>]&treasury=<block>[.<index>]&bar=<minute ms>, and epoch&seq on a reconnect)
//       on connect, then k frames {"t":"catch","ev":[...]} with the rest of the events the reader asked for
//   {"t":"resume","epoch","from","seq"} then the missed events as "d" frames, when the reader's epoch and seq are held
//   {"t":"d","seq","ev":[[seq,kind,data],...],"tk"?,"bar"?,"heads"?,"src"?,"launch"?,"market"?}   every change after
//   {"t":"hb","at","seq"}                                                                       after 30 s of nothing
// The token's ledger (relay/ledger.js): `lg` (its figures) and `lgl` (the two lists) are state sent by part: the
// snapshot, state.json and the last frame of a resume carry them whole; a "d" frame carries only the parts (top-level
// keys) that changed, which the reader merges into what it holds ({"lg": null} clears it). `lgs` (the hourly series,
// parallel arrays) is sent by its tail: whole in the same places, and in a "d" frame as {"at": k, <each array from
// index k on>}, which the reader puts in place of its arrays from k.
// Event kinds: transfer {block,index,ts,from,to,tokens,tx[,burn]}, claim {block,index,ts,tx,topics,data},
// tin {block,index,ts,usd,n,tx}, tout {block,index,ts,usd,tx,to}, bar {start,o,h,l,c,v,closed,ref}.

export const CHAIN_KINDS = new Set(["transfer", "claim"]);
export const TREASURY_KINDS = new Set(["tin", "tout"]);
const STATE = ["tk", "bar", "heads", "src", "launch", "market", "lg", "lgl", "lgs"];
const PARTS = new Set(["lg", "lgl"]), TAILS = new Set(["lgs"]);

/** "123" or "123.45" -> {block, index}; a bare block means the whole block is held. */
export function keyOf(p) {
  if (p === null || p === undefined || p === "") return null;
  const [b, i] = String(p).split(".");
  const block = parseInt(b, 10);
  if (!Number.isFinite(block)) return null;
  const index = i === undefined ? Infinity : parseInt(i, 10);
  return { block, index: Number.isFinite(index) ? index : Infinity };
}
const after = (e, k) => e.block > k.block || (e.block === k.block && e.index > k.index);
const domain = (kind) => (CHAIN_KINDS.has(kind) ? "chain" : TREASURY_KINDS.has(kind) ? "treasury" : null);

export class Hub {
  // the ring holds each event once, as the text it is sent as, with its position (block and log index): about 300 bytes
  // a transfer, so 150,000 events (EDGE's first six hours held 76,103 transfers) stay near 45 MB of the object's 128 MB
  constructor({ epoch, ringMax = 150000, ringBytes = 40e6, chunk = 2000, barsKept = 1440, recentTreasury = 50, clock = Date.now } = {}) {
    this.epoch = epoch || newEpoch();
    this.seq = 0;
    this.ring = [];                 // {seq, kind, block, index, s}
    this.bytes = 0;
    this.cover = { chain: null, treasury: null };   // the first block from which every event of the domain is held
    this.tk = null; this.bar = null; this.heads = {}; this.src = {}; this.launch = {}; this.market = null; this.lg = null; this.lgl = null; this.lgs = null;
    this.bars = [];
    this.pending = []; this.dirty = new Set(); this.parts = {}; this.tails = {};
    Object.assign(this, { ringMax, ringBytes, chunk, barsKept, recentTreasury, clock });
  }

  /** A reader starts reading `domain` at `block`: from there on every event of it is held. */
  begin(dom, block) {
    if (this.cover[dom] === null || this.cover[dom] === undefined) this.cover[dom] = block;
  }

  event(kind, data) {
    this.seq++;
    const s = JSON.stringify([this.seq, kind, data]);
    this.ring.push(entry(this.seq, kind, data, s));
    this.bytes += s.length;
    this.pending.push(s);
    if (kind === "bar") {
      this.bars.push(data);
      if (this.bars.length > this.barsKept) this.bars.splice(0, this.bars.length - this.barsKept);
    }
    while (this.ring.length > this.ringMax || this.bytes > this.ringBytes) this.evict();
    return this.seq;
  }

  evict() {
    const e = this.ring.shift();
    this.bytes -= e.s.length;
    const d = domain(e.kind);
    if (d) this.cover[d] = Math.max(this.cover[d] || 0, e.block + 1);
  }

  /** State: kept, and sent with the next frame when it changed. */
  set(field, value) {
    if (PARTS.has(field) && value && this[field] && typeof value === "object" && typeof this[field] === "object") return this.setParts(field, value);
    if (TAILS.has(field) && value && this[field] && Object.keys(value).join() === Object.keys(this[field]).join()) return this.setTail(field, value);
    const was = JSON.stringify(this[field]), now = JSON.stringify(value);
    if (was === now) return false;
    this[field] = value === undefined ? null : JSON.parse(now);
    this.dirty.add(field);
    return true;
  }

  /** A field of parallel arrays sent by its tail: from the first index where any array changed. */
  setTail(field, value) {
    const cur = this[field];
    let at = Infinity;
    for (const k of Object.keys(value)) {
      const a = cur[k] || [], b = value[k] || [], n = Math.min(a.length, b.length);
      let i = 0;
      while (i < n && a[i] === b[i]) i++;
      if (i < Math.max(a.length, b.length)) at = Math.min(at, i);
    }
    if (at === Infinity) return false;
    this[field] = JSON.parse(JSON.stringify(value));
    this.tails[field] = Math.min(this.tails[field] ?? Infinity, at);
    return true;
  }

  /** A field sent by part: each top-level key compared and kept, the changed ones sent (a key gone is sent as null). */
  setParts(field, value) {
    const cur = this[field], ch = this.parts[field] || new Set();
    for (const [k, v] of Object.entries(value)) {
      const s = JSON.stringify(v === undefined ? null : v);
      if (JSON.stringify(cur[k] === undefined ? null : cur[k]) !== s) { cur[k] = JSON.parse(s); ch.add(k); }
    }
    for (const k of Object.keys(cur)) if (!(k in value)) { delete cur[k]; ch.add(k); }
    if (ch.size) this.parts[field] = ch;
    return ch.size > 0;
  }

  stateFields(fields) {
    let s = "";
    for (const f of fields) s += `,${JSON.stringify(f)}:${JSON.stringify(this[f])}`;
    return s;
  }

  /** The state a "d" frame carries: each changed field whole, a field sent by part as its changed parts only. */
  changedFields() {
    let s = this.stateFields(STATE.filter((f) => this.dirty.has(f)));
    for (const [f, keys] of Object.entries(this.parts)) {
      if (this.dirty.has(f)) continue;
      const part = {};
      for (const k of keys) part[k] = this[f] && k in this[f] ? this[f][k] : null;
      s += `,${JSON.stringify(f)}:${JSON.stringify(part)}`;
    }
    for (const [f, at] of Object.entries(this.tails)) {
      if (this.dirty.has(f) || !this[f]) continue;
      const part = { at };
      for (const [k, v] of Object.entries(this[f])) part[k] = Array.isArray(v) ? v.slice(at) : v;
      s += `,${JSON.stringify(f)}:${JSON.stringify(part)}`;
    }
    return s;
  }

  /** The frames for everything since the last call ("d" frames of at most `chunk` events, state on the last), or []. */
  frames() {
    if (!this.pending.length && !this.dirty.size && !Object.keys(this.parts).length && !Object.keys(this.tails).length) return [];
    const out = [], ev = this.pending;
    let seq = this.seq - ev.length;
    for (let i = 0; i < Math.max(ev.length, 1); i += this.chunk) {
      const part = ev.slice(i, i + this.chunk);
      seq += part.length;
      const last = i + this.chunk >= ev.length;
      out.push(`{"t":"d","seq":${seq},"ev":[${part.join(",")}]${last ? this.changedFields() : ""}}`);
    }
    this.pending = []; this.dirty.clear(); this.parts = {}; this.tails = {};
    return out;
  }

  heartbeat() { return JSON.stringify({ t: "hb", at: this.clock(), seq: this.seq }); }

  /** What a reader that connects with `q` = {epoch, seq, chain, treasury} is sent first: a resume when its epoch and seq
   *  are held, else a snapshot with the events after its chain and treasury positions (all the chain events held when
   *  it gives none: a page without a base starts from the relay's first block; the last few treasury transactions) and
   *  the closed bars after its `bar` (a minute's start in ms; all held, up to a day's, when it gives none). */
  greet(q = {}) {
    const r = this.resume(q);
    return r || this.snapshot(q);
  }

  resume(q) {
    const seq = parseInt(q.seq, 10);
    if (!q.epoch || q.epoch !== this.epoch || !Number.isFinite(seq) || seq > this.seq) return null;
    const first = this.ring.length ? this.ring[0].seq : this.seq + 1;
    if (seq < first - 1) return null;                         // some of what it missed has left the ring
    const missed = this.ring.filter((e) => e.seq > seq).map((e) => e.s);
    const out = [JSON.stringify({ t: "resume", epoch: this.epoch, from: seq, seq: this.seq })];
    let s = seq;
    for (let i = 0; i < missed.length; i += this.chunk) {
      const part = missed.slice(i, i + this.chunk);
      s += part.length;
      out.push(`{"t":"d","seq":${s},"ev":[${part.join(",")}]}`);
    }
    out.push(`{"t":"d","seq":${this.seq},"ev":[]${this.stateFields(STATE)}}`);
    return out;
  }

  snapshot(q = {}) {
    const ck = keyOf(q.chain), tk = keyOf(q.treasury), gap = {};
    if (ck && this.cover.chain !== null && ck.block + 1 < this.cover.chain) gap.chain = this.cover.chain;
    if (tk && this.cover.treasury !== null && tk.block + 1 < this.cover.treasury) gap.treasury = this.cover.treasury;
    const tre = this.ring.filter((e) => TREASURY_KINDS.has(e.kind));
    const keepT = new Set((tk ? tre.filter((e) => after(e, tk)) : tre.slice(-this.recentTreasury)).map((e) => e.seq));
    const events = this.ring.filter((e) => (CHAIN_KINDS.has(e.kind) ? !ck || after(e, ck) : keepT.has(e.seq))).map((e) => e.s);
    const head = { t: "snap", v: 1, epoch: this.epoch, seq: this.seq, at: this.clock() };
    const more = Math.max(0, Math.ceil((events.length - this.chunk) / this.chunk));
    const first = events.slice(0, this.chunk);
    const bk = parseInt(q.bar, 10), bars = Number.isFinite(bk) ? this.bars.filter((b) => b.start > bk) : this.bars;
    const out = [`${JSON.stringify(head).slice(0, -1)}${this.stateFields(STATE)},"bars":${JSON.stringify(bars)},"cover":${JSON.stringify(this.cover)},"gap":${JSON.stringify(gap)},"events":[${first.join(",")}],"more":${more}}`];
    for (let i = this.chunk; i < events.length; i += this.chunk) out.push(`{"t":"catch","ev":[${events.slice(i, i + this.chunk).join(",")}]}`);
    return out;
  }

  /** The snapshot for GET /live/state.json: the same, with the last `recent` events and the last hour's bars only. */
  state(recent = 100) {
    const head = { t: "snap", v: 1, epoch: this.epoch, seq: this.seq, at: this.clock() };
    const events = this.ring.slice(-recent).map((e) => e.s);
    return `${JSON.stringify(head).slice(0, -1)}${this.stateFields(STATE)},"bars":${JSON.stringify(this.bars.slice(-60))},"cover":${JSON.stringify(this.cover)},"events":[${events.join(",")}]}`;
  }

  /** What is kept across a restart: everything when the ring is small (before launch), else its last `tail` events. */
  save(tail = Infinity) {
    const ring = this.ring.slice(-tail).map((e) => JSON.parse(e.s));
    const cover = { ...this.cover };
    if (ring.length < this.ring.length) {
      for (const e of this.ring.slice(0, this.ring.length - ring.length)) {
        const d = domain(e.kind);
        if (d) cover[d] = Math.max(cover[d] || 0, e.block + 1);
      }
    }
    // src too: a state.json that wakes a hibernated object before its next tick shows the last tick's status (the
    // watch reads src.ticks.last_at to tell a stopped clock)
    return { v: 1, epoch: this.epoch, seq: this.seq, ring, cover, bars: this.bars, tk: this.tk, bar: this.bar, heads: this.heads, launch: this.launch, src: this.src, market: this.market, lg: this.lg, lgl: this.lgl, lgs: this.lgs };
  }

  static restore(saved, opts = {}, keepEpoch = false) {
    const h = new Hub({ ...opts, epoch: keepEpoch && saved && saved.epoch ? saved.epoch : undefined });
    if (!saved || saved.v !== 1) return h;
    h.seq = saved.seq || 0;
    for (const [seq, kind, data] of saved.ring || []) {
      const s = JSON.stringify([seq, kind, data]);
      h.ring.push(entry(seq, kind, data, s));
      h.bytes += s.length;
    }
    h.cover = { chain: null, treasury: null, ...(saved.cover || {}) };
    h.bars = saved.bars || [];
    for (const f of ["tk", "bar", "heads", "launch", "src", "market", "lg", "lgl", "lgs"]) if (saved[f] !== undefined && saved[f] !== null) h[f] = saved[f];
    return h;
  }
}

function entry(seq, kind, data, s) {
  return domain(kind) ? { seq, kind, block: data.block, index: data.index, s } : { seq, kind, s };
}

export function newEpoch() {
  const r = globalThis.crypto && crypto.getRandomValues ? crypto.getRandomValues(new Uint8Array(6)) : Array.from({ length: 6 }, () => Math.random() * 256);
  return Array.from(r, (b) => (b | 0).toString(16).padStart(2, "0")).join("");
}
