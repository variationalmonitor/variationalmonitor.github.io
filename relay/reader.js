// A reader of the relay's stream: what a page does with the frames, kept small so the page's builder can lift it. It
// keeps its place (epoch, seq, the last chain and treasury event it applied, by block and log index), builds the
// address to connect or reconnect to, and hands each event to `on` exactly once, in order, whether it came in a
// snapshot, a resume or a live frame. Used by the tests and by the local end-to-end run (relay/e2e/).

const CHAIN = new Set(["transfer", "claim"]), TREASURY = new Set(["tin", "tout"]);
// the state fields; the ledger's `lg` and `lgl` come whole in a snapshot and by part in a "d" frame (merged here), its
// `lgs` whole in a snapshot and by its tail in a "d" frame ({at, arrays from at}, put in place here)
export const FIELDS = ["tk", "bar", "heads", "src", "launch", "market", "lg", "lgl", "lgs", "first"]; const PARTS = new Set(["lg", "lgl"]), TAILS = new Set(["lgs"]);
function tail(cur, t) {
  const out = { ...cur };
  for (const [k, v] of Object.entries(t)) if (k !== "at") out[k] = Array.isArray(v) ? (cur[k] || []).slice(0, t.at).concat(v) : v;
  return out;
}
const gt = (e, p) => e.block > p.block || (e.block === p.block && e.index > p.index);

export class StreamReader {
  /** base: the page's base, {chain: block, treasury: block, bar: the start (ms) of its last closed minute} as its file
   *  holds them (all optional) */
  constructor(base = {}, on = {}, { edge = false } = {}) {
    this.epoch = null; this.seq = 0; this.ver = null; this.edge = edge;
    this.chain = Number.isFinite(base.chain) ? { block: base.chain, index: Infinity } : null;
    this.treasury = Number.isFinite(base.treasury) ? { block: base.treasury, index: Infinity } : null;
    this.lastBar = Number.isFinite(base.bar) ? base.bar : -Infinity;
    this.state = {};
    this.gap = {};
    this.on = on;          // {event(kind, data), state(field, value), snapshot(msg)}
  }

  /** The stream's address with this reader's place in it. */
  url(base) {
    const p = new URLSearchParams();
    if (this.epoch) { p.set("epoch", this.epoch); p.set("seq", String(this.seq)); }
    // spec 49: a reader that takes its snapshots from the edge says so, with the version of the state it holds
    if (this.edge) { p.set("snap", "edge"); if (Number.isFinite(this.ver)) p.set("ver", String(this.ver)); }
    const pos = (x) => (x ? (x.index === Infinity ? String(x.block) : `${x.block}.${x.index}`) : null);
    if (pos(this.chain)) p.set("chain", pos(this.chain));
    if (pos(this.treasury)) p.set("treasury", pos(this.treasury));
    if (Number.isFinite(this.lastBar)) p.set("bar", String(this.lastBar));
    const q = p.toString();
    return q ? `${base}?${q}` : base;
  }

  /** One frame (the text as received). Returns the events applied. */
  frame(text) {
    const m = typeof text === "string" ? JSON.parse(text) : text, applied = [];
    if (m.t === "stale") {
      // the relay holds no place for this reader (a new epoch after a deploy): read /live/state.json (`snapshot` below)
      // and connect again from it
      if (this.on.stale) this.on.stale(m);
    } else if (m.t === "snap") {
      this.epoch = m.epoch; this.seq = m.seq; this.gap = m.gap || {};
      if (Number.isFinite(m.ver)) this.ver = m.ver;
      this.state = {};
      for (const f of FIELDS) if (f in m) this.setState(f, m[f]);
      for (const b of m.bars || []) this.apply(["", "bar", b], applied);
      for (const e of m.events || []) this.apply(e, applied);
      if (this.on.snapshot) this.on.snapshot(m);
    } else if (m.t === "catch") {
      for (const e of m.ev) this.apply(e, applied);
    } else if (m.t === "resume") {
      this.epoch = m.epoch;
    } else if (m.t === "d") {
      for (const e of m.ev) this.apply(e, applied);
      this.seq = Math.max(this.seq, m.seq);
      if (Number.isFinite(m.ver)) this.ver = m.ver;
      for (const f of FIELDS) {
        if (!(f in m)) continue;
        const v = m[f], cur = this.state[f];
        this.setState(f, v && cur && PARTS.has(f) ? { ...cur, ...v } : v && cur && TAILS.has(f) && Number.isInteger(v.at) ? tail(cur, v) : v);
      }
    } else if (m.t === "hb") {
      // nothing: the socket is alive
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
    } else if (kind === "bar") {
      if (data.start <= this.lastBar) return;
      this.lastBar = data.start;
    }
    applied.push([kind, data]);
    if (this.on.event) this.on.event(kind, data);
  }
}
