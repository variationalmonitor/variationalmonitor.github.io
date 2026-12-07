// The hub: what every reader is sent. Events that must not be missed (a token transfer, a distributor log, the
// treasury's USDC in and out, a closed one-minute bar) get a sequence number and stay in a ring; state that only matters
// at its latest (the ticker, the forming bar, the chain heads, the sources' status, the launch facts) rides along in
// frames. Pure: no network, no timers, no Cloudflare (tests/relay-hub.test.mjs).
//
// Wire format (JSON text frames; readers send nothing):
//   {"t":"snap","v":1,"epoch","seq","at","launch","tk","bar","bars","heads","market","src","lg","lgl","lgs","first","cover","gap","events":[...],"more":k}
//       (connect with ?chain=<block>[.<index>]&treasury=<block>[.<index>]&bar=<minute ms>, and epoch&seq on a reconnect)
//       on connect, then k frames {"t":"catch","ev":[...]} with the rest of the events the reader asked for
//   {"t":"resume","epoch","from","seq"} then the missed events as "d" frames, when the reader's epoch and seq are held
//       (with &ver=<the snapshot's ver>, the last frame carries only the state fields changed since; a reader that asks
//       `snap=edge` and cannot resume gets {"t":"stale","epoch","seq"}: it reads /live/state.json, cached at the edge,
//       and comes back with that snapshot's epoch, seq and ver)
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
// `first` (B06): the launch's first confirmed trade and its launch price, kept by the relay in its own storage
export const STATE = ["tk", "bar", "heads", "src", "launch", "market", "lg", "lgl", "lgs", "first"];
const PARTS = new Set(["lg", "lgl"]), TAILS = new Set(["lgs"]);
// A restart (a deploy, an eviction) keeps the epoch (round 2 of the review, 5 Dec 2026): what the instance before issued
// after its last save is lost, so its seqs and state versions are never issued again: the new instance's seq and version
// start SKIP past the saved ones. A reader that was live holds a seq in that skipped range; every event after it is an
// event of the new instance (the lost ones come again when the readers re-read from their saved cursors, and the page
// drops an event at or before its place). For RESTORE_COPY_MS after a restore, state.json carries every event since it
// (at most RESTORE_COPY_MAX) and the `recent` before it, so those readers resume from the edge's copy.
const SKIP = 1e9, RESTORE_COPY_MS = 300e3, RESTORE_COPY_MAX = 5000;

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
    // the ring: entries {seq, kind, block, index, s} in `buf` from `head` on (E03: an eviction moves `head`, not every
    // entry; the space before it is given back once it is half the array, so each eviction costs a constant amount)
    this.buf = []; this.head = 0;
    this.bytes = 0;
    this.cover = { chain: null, treasury: null };   // the first block from which every event of the domain is held
    this.tk = null; this.bar = null; this.heads = {}; this.src = {}; this.launch = {}; this.market = null; this.lg = null; this.lgl = null; this.lgs = null; this.first = null;
    this.bars = [];
    this.pending = []; this.dirty = new Set(); this.parts = {}; this.tails = {}; this.version = 0; this.fv = {}; this.memo = new Map();
    this.gaps = [];                 // [{from, to, at}]: seqs from+1..to are never issued (a restore skipped them)
    Object.assign(this, { ringMax, ringBytes, chunk, barsKept, recentTreasury, clock });
  }

  /** A reader starts reading `domain` at `block`: from there on every event of it is held. */
  begin(dom, block) {
    if (this.cover[dom] === null || this.cover[dom] === undefined) this.cover[dom] = block;
  }

  event(kind, data) { return this.events([[kind, data]]); }

  /** A reader's range handed over: every event given a seq and its text first (what can throw), then all of them taken
   *  into the ring and the frames together, or none (the review's fourth round: a range is handed over whole). */
  events(list) {
    const made = list.map(([kind, data], j) => [kind, data, JSON.stringify([this.seq + 1 + j, kind, data])]);
    for (const [kind, data, s] of made) {
      this.seq++;
      this.buf.push(entry(this.seq, kind, data, s));
      this.bytes += s.length;
      this.pending.push(s);
      if (kind === "bar") {
        this.bars.push(data);
        if (this.bars.length > this.barsKept) this.bars.splice(0, this.bars.length - this.barsKept);
      }
    }
    while (this.ringLength > this.ringMax || this.bytes > this.ringBytes) this.evict();
    return this.seq;
  }

  evict() {
    const e = this.buf[this.head];
    this.buf[this.head++] = undefined;
    if (this.head >= 4096 && this.head * 2 >= this.buf.length) { this.buf = this.buf.slice(this.head); this.head = 0; }
    this.bytes -= e.s.length;
    const d = domain(e.kind);
    if (d) this.cover[d] = Math.max(this.cover[d] || 0, e.block + 1);
  }

  /** The events held, oldest first (a copy: for tests and the rare whole reads). */
  get ring() { return this.buf.slice(this.head); }
  get ringLength() { return this.buf.length - this.head; }
  /** The events held from position i (0: the oldest) on. */
  ringFrom(i) { return this.buf.slice(this.head + Math.max(0, i)); }

  treasuryTail(from, to, limit) {
    const rows = [];
    for (let i = this.buf.length - 1; i >= this.head; i--) {
      const row = this.buf[i];
      if (!TREASURY_KINDS.has(row.kind) || row.block > to) continue;
      if (row.block < from) break;
      if (rows.length === limit) return { from: row.block + 1, rows: rows.filter(x => x.block > row.block).reverse() };
      rows.push(row);
    }
    return { from, rows: rows.reverse() };
  }

  /** Retire one Treasury history and its readers without re-serializing the token and market ring. */
  retireTreasury() {
    this.buf = this.ring.filter(r => !TREASURY_KINDS.has(r.kind));
    this.head = 0;
    this.bytes = this.buf.reduce((n, r) => n + r.s.length, 0);
    this.cover.treasury = null;
    this.epoch = newEpoch();
    this.gaps = [];
    this.pending = [];
    this.stateCache = this.allState = this.sinceMemo = null;
    this.memo.clear();
    this.set("heads", { ...this.heads, treasury: null });
  }

  /** Withdraw previously armed token data while preserving the Treasury cursor and receipt history. */
  retireToken() {
    const fields = ["tk", "bar", "market", "first", "lg", "lgl", "lgs"];
    if (!this.launch?.public_armed && !this.launch?.token && !this.launch?.venues?.length && !this.heads.chain &&
        this.cover.chain === null && !this.bars.length && fields.every(f => this[f] == null) &&
        this.ring.every(r => TREASURY_KINDS.has(r.kind))) return false;
    this.buf = this.ring.filter(r => TREASURY_KINDS.has(r.kind));
    this.head = 0;
    this.bytes = this.buf.reduce((n, r) => n + r.s.length, 0);
    this.cover.chain = null;
    this.bars = [];
    this.epoch = newEpoch();
    this.gaps = [];
    this.pending = [];
    this.stateCache = this.allState = this.sinceMemo = null;
    this.memo.clear();
    for (const f of fields) this.set(f, null);
    this.set("heads", { ...this.heads, chain: null });
    return true;
  }

  /** State: kept, and sent with the next frame when it changed. */
  set(field, value) {
    if (PARTS.has(field) && value && this[field] && typeof value === "object" && typeof this[field] === "object") return this.setParts(field, value);
    if (TAILS.has(field) && value && this[field] && Object.keys(value).join() === Object.keys(this[field]).join()) return this.setTail(field, value);
    const was = JSON.stringify(this[field]), now = JSON.stringify(value);
    if (was === now) return false;
    this[field] = value === undefined ? null : JSON.parse(now);
    this.dirty.add(field);
    this.fv[field] = ++this.version;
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
    this.fv[field] = ++this.version;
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
    if (ch.size) { this.parts[field] = ch; this.fv[field] = ++this.version; }
    return ch.size > 0;
  }

  stateFields(fields) {
    // every field, whole: built once per change and shared by every snapshot, resume and state.json until the next
    if (fields === STATE) {
      if (this.allState && this.allState.v === this.version) return this.allState.s;
      let s = "";
      for (const f of fields) s += `,${JSON.stringify(f)}:${JSON.stringify(this[f])}`;
      this.allState = { v: this.version, s };
      return s;
    }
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
      // the last frame carries the state's version: a reader that resumes later says it (`ver`) and gets only what changed
      out.push(`{"t":"d","seq":${seq},"ev":[${part.join(",")}]${last ? `${this.changedFields()},"ver":${this.version}` : ""}}`);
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
    if (r) return r;
    // a reader that takes its snapshot from the edge (`snap=edge`, spec 49): told to, instead of one being built here for
    // it; it reads /live/state.json (cached at the edge) and comes back with that snapshot's epoch and seq to resume
    if (q.snap === "edge") return [JSON.stringify({ t: "stale", epoch: this.epoch, seq: this.seq })];
    return this.snapshot(q);
  }

  resume(q) {
    const raw = parseInt(q.seq, 10);
    if (!q.epoch || q.epoch !== this.epoch || !Number.isFinite(raw) || raw > this.seq) return null;
    // a seq in a skipped range stands for the range's end: nothing was issued between
    const g = this.gaps.find((x) => raw > x.from && raw <= x.to), seq = g ? g.to : raw;
    const first = this.ringLength ? this.buf[this.head].seq : this.seq + 1;
    // some of what it missed has left the ring (unless only a skipped range lies between its seq and the ring's first)
    if (seq < first - 1 && !this.gaps.some((x) => x.from === seq && x.to + 1 >= first)) return null;
    // what it missed: the ring from the first seq after its own (found by search: a restore leaves a gap in the seqs)
    const missed = this.ringFrom(this.indexAfter(seq));
    const out = [JSON.stringify({ t: "resume", epoch: this.epoch, from: raw, seq: this.seq })];
    for (let i = 0; i < missed.length; i += this.chunk) {
      const part = missed.slice(i, i + this.chunk);
      out.push(`{"t":"d","seq":${part[part.length - 1].seq},"ev":[${part.map((e) => e.s).join(",")}]}`);
    }
    // the state: whole, or (when the reader says which version of it it holds, `ver`, from a snapshot or state.json) only
    // the fields changed since
    const ver = parseInt(q.ver, 10);
    out.push(`{"t":"d","seq":${this.seq},"ev":[]${Number.isFinite(ver) && ver <= this.version ? this.since(ver) : this.stateFields(STATE)},"ver":${this.version}}`);
    return out;
  }

  /** The index in the ring of the first event whose seq is after `seq`. */
  indexAfter(seq) {
    let lo = this.head, hi = this.buf.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (this.buf[m].seq <= seq) lo = m + 1; else hi = m; }
    return lo - this.head;
  }

  /** The state fields changed since version `ver`: built once per (ver, version), since a reconnect storm's readers all
   *  read the same state.json. */
  since(ver) {
    const m = this.sinceMemo;
    if (m && m.ver === ver && m.v === this.version) return m.s;
    const s = this.stateFields(STATE.filter((f) => (this.fv[f] || 0) > ver));
    this.sinceMemo = { ver, v: this.version, s };
    return s;
  }

  snapshot(q = {}) {
    // readers that ask the same (pages loaded from the same base ask from the same place) share one build per change
    const key = `${this.seq}:${this.version}:${q.chain || ""}:${q.treasury || ""}:${q.bar || ""}`;
    if (this.memo.has(key)) return this.memo.get(key);
    const out = this.buildSnapshot(q);
    if (this.memo.size >= 4) this.memo.delete(this.memo.keys().next().value);
    this.memo.set(key, out);
    return out;
  }

  buildSnapshot(q) {
    const ck = keyOf(q.chain), tk = keyOf(q.treasury), gap = {};
    if (ck && this.cover.chain !== null && ck.block + 1 < this.cover.chain) gap.chain = this.cover.chain;
    if (tk && this.cover.treasury !== null && tk.block + 1 < this.cover.treasury) gap.treasury = this.cover.treasury;
    const held = this.ring, tre = held.filter((e) => TREASURY_KINDS.has(e.kind));
    const keepT = new Set((tk ? tre.filter((e) => after(e, tk)) : tre.slice(-this.recentTreasury)).map((e) => e.seq));
    const events = held.filter((e) => (CHAIN_KINDS.has(e.kind) ? !ck || after(e, ck) : keepT.has(e.seq))).map((e) => e.s);
    const head = { t: "snap", v: 1, epoch: this.epoch, seq: this.seq, ver: this.version, at: this.clock() };
    const more = Math.max(0, Math.ceil((events.length - this.chunk) / this.chunk));
    const first = events.slice(0, this.chunk);
    const bk = parseInt(q.bar, 10), bars = Number.isFinite(bk) ? this.bars.filter((b) => b.start > bk) : this.bars;
    const out = [`${JSON.stringify(head).slice(0, -1)}${this.stateFields(STATE)},"bars":${JSON.stringify(bars)},"cover":${JSON.stringify(this.cover)},"gap":${JSON.stringify(gap)},"events":[${first.join(",")}],"more":${more}}`];
    for (let i = this.chunk; i < events.length; i += this.chunk) out.push(`{"t":"catch","ev":[${events.slice(i, i + this.chunk).join(",")}]}`);
    return out;
  }

  /** The snapshot for GET /live/state.json: the same, with the last `recent` events and the last three hours' bars
   *  (a page whose hourly base is up to two hours old joins it). Built once per sequence and state: the Worker caches it at
   *  the edge for two seconds, and a reader in a reconnect storm reads it there and resumes on its socket from its seq. */
  state(recent = 100) {
    const key = `${this.seq}:${this.version}`;
    if (this.stateCache && this.stateCache.key === key) return this.stateCache.text;
    const head = { t: "snap", v: 1, epoch: this.epoch, seq: this.seq, ver: this.version, at: this.clock() };
    let from = Math.max(0, this.ringLength - recent);
    // after a restore: every event since it and the `recent` before it, so a reader that was live when the instance before
    // stopped (its seq in the skipped range) finds everything after its seq here and resumes from this copy
    const g = this.gaps[this.gaps.length - 1];
    if (g && this.clock() - g.at < RESTORE_COPY_MS) {
      const i = this.indexAfter(g.to);
      if (this.ringLength - i <= RESTORE_COPY_MAX) from = Math.min(from, Math.max(0, i - recent));
    }
    const events = this.ringFrom(from).map((e) => e.s);
    const text = `${JSON.stringify(head).slice(0, -1)}${this.stateFields(STATE)},"bars":${JSON.stringify(this.bars.slice(-180))},"cover":${JSON.stringify(this.cover)},"events":[${events.join(",")}]}`;
    this.stateCache = { key, text };
    return text;
  }

  /** What is kept across a restart: everything when the ring is small (before launch), else its last `tail` events. */
  save(tail = Infinity) {
    const n = this.ringLength, ring = this.ringFrom(Number.isFinite(tail) ? n - tail : 0).map((e) => JSON.parse(e.s));
    const cover = { ...this.cover };
    if (ring.length < n) {
      for (const e of this.buf.slice(this.head, this.head + n - ring.length)) {
        const d = domain(e.kind);
        if (d) cover[d] = Math.max(cover[d] || 0, e.block + 1);
      }
    }
    // src too: a state.json that wakes a hibernated object before its next tick shows the last tick's status (the
    // watch reads src.ticks.last_at to tell a stopped clock)
    return { v: 1, epoch: this.epoch, seq: this.seq, version: this.version, gaps: this.gaps.slice(-4), ring, cover, bars: this.bars, tk: this.tk, bar: this.bar, heads: this.heads, launch: this.launch, src: this.src, market: this.market, lg: this.lg, lgl: this.lgl, lgs: this.lgs, first: this.first };
  }

  /** `keepEpoch`: the saved epoch goes on. `skip`: the save may be older than what the instance before issued (saved
   *  every SAVE_MS, not after every event): its seq and version are skipped past, so no seq or version is issued twice. */
  static restore(saved, opts = {}, keepEpoch = false, { skip = true } = {}) {
    const keep = !!(keepEpoch && saved && saved.epoch);
    const h = new Hub({ ...opts, epoch: keep ? saved.epoch : undefined });
    if (!saved || saved.v !== 1) return h;
    h.seq = saved.seq || 0;
    h.version = saved.version || 0;
    if (keep) h.gaps = Array.isArray(saved.gaps) ? saved.gaps.slice(-4) : [];
    if (keep && skip) { h.gaps.push({ from: h.seq, to: h.seq + SKIP, at: h.clock() }); h.seq += SKIP; h.version += SKIP; }
    for (const [seq, kind, data] of saved.ring || []) {
      const s = JSON.stringify([seq, kind, data]);
      h.buf.push(entry(seq, kind, data, s));
      h.bytes += s.length;
    }
    h.cover = { chain: null, treasury: null, ...(saved.cover || {}) };
    h.bars = saved.bars || [];
    for (const f of ["tk", "bar", "heads", "launch", "src", "market", "lg", "lgl", "lgs", "first"]) if (saved[f] !== undefined && saved[f] !== null) h[f] = saved[f];
    // every field restored is newer than any version a reader holds from before: it is sent whole on a resume
    for (const f of STATE) h.fv[f] = h.version;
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
