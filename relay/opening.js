// The opening facts have a longer life than the relay's rolling bar window. Keep only the opening bucket's source
// minutes here; recent history belongs to Hub. A corrected launch time never turns a later live candle into missing
// launch history. Pure, bounded, and driven by closed source minutes (not a timer or a ticker).
const MIN = 60e3, BUCKET = 5 * MIN;
const finite = Number.isFinite;
const bucketOf = t => Math.floor(t / BUCKET) * BUCKET;
const minuteOf = t => Math.floor(t / MIN) * MIN;
const validFirst = f => f && finite(f.trade) && f.trade % MIN === 0 && f.bucket === bucketOf(f.trade) &&
  (f.price === null || (finite(f.price) && f.price > 0 && f.price_at === f.bucket + BUCKET));
const compact = b => b && b.closed && finite(b.start) && b.start % MIN === 0 && finite(b.c) && b.c > 0 && finite(b.v) && b.v >= 0
  ? [b.start, b.c, b.v, typeof b.ref === 'string' ? b.ref : null] : null;
const expand = r => ({ start: r[0], c: r[1], v: r[2], ref: r[3], closed: true });

export class Opening {
  constructor(saved = null, legacy = null) {
    this.s = saved && saved.v === 1 ? structuredClone(saved) : {
      v: 1, activated_at: null, activation_trade: null, at: null, from: null, first: validFirst(legacy) ? { ...legacy } : null,
      minutes: [], skipped_through: null, unavailable_through: null,
    };
    this.s.minutes = (this.s.minutes || []).filter(r => Array.isArray(r) && compact(expand(r))).slice(0, 5);
    if (!validFirst(this.s.first)) this.s.first = null;
    this.legacy = !saved && !!legacy;
  }

  activate(now) {
    if (this.s.activated_at === null && finite(now)) this.s.activated_at = now;
  }

  confirmActivationTrade(u, key, now) {
    const a = this.s.activated_at;
    if (!finite(a) || a % MIN === 0 || this.s.activation_trade || u.k !== 'trade' || !finite(u.ts) ||
      u.ts < a || u.ts > now || minuteOf(u.ts) !== minuteOf(a) || !finite(u.px) || !finite(u.sz) || !(u.px > 0) || !(u.sz > 0)) return false;
    // The adapter's executed fill, not an archival candle or ticker, proves trading after mid-minute activation.
    this.s.activation_trade = { ts: u.ts, venue: key };
    return true;
  }

  from(at) {
    const t = Date.parse(at || '');
    return finite(t) ? t - MIN : (this.s.activation_trade ? minuteOf(this.s.activated_at) : this.s.activated_at ?? Infinity);
  }

  /** `history`: Hub's bounded saved minutes. `incoming`: newly closed minutes, including excluded ones, or a late
   * confirmed source candle. Returns true only when durable evidence changes. The largest persisted array has five
   * rows. No later tick fills in a missing close or a discarded historical window. */
  update(at, history = [], incoming = [], now = Date.now()) {
    const before = JSON.stringify(this.s), s = this.s, from = this.from(at), oldFrom = s.from, old = s.first;
    const changed = oldFrom !== (finite(from) ? from : null);
    const rows = new Map();
    for (const b of s.minutes.map(expand).concat(history)) { const r = compact(b); if (r) rows.set(r[0], r); }
    for (const b of incoming) {
      const r = compact(b);
      if (!r) continue;
      // A late candle of another venue cannot replace the reference candle already selected for this minute.
      const held = rows.get(r[0]);
      if (!b.late || !held || held[3] === r[3]) rows.set(r[0], r);
      if (r[0] < from && r[2] > 0) s.skipped_through = Math.max(s.skipped_through ?? -Infinity, r[0]);
    }
    const all = [...rows.values()].sort((a, b) => a[0] - b[0]);
    const eligible = all.filter(r => r[0] >= from);
    const oldEligible = validFirst(old) && old.trade >= from;
    const stable = oldEligible && (!changed || (oldFrom !== null && from >= oldFrom));
    const recent = history.map(compact).filter(Boolean).sort((a, b) => a[0] - b[0]);
    // An earlier corrected boundary may admit minutes previously suppressed, or a prefix no longer in Hub. A later
    // boundary that invalidates the origin needs historical bars at that boundary, not today's first retained bar.
    if (changed && finite(from)) {
      if (oldFrom !== null && from < oldFrom) {
        if (s.skipped_through !== null && s.skipped_through >= from && !rows.has(s.skipped_through)) s.unavailable_through = Math.max(s.unavailable_through ?? -Infinity, s.skipped_through);
        if (old && recent.length && recent[0][0] > old.trade && from < old.trade) s.unavailable_through = Math.max(s.unavailable_through ?? -Infinity, old.trade - MIN);
      }
      if (old && !oldEligible && from <= now && (!recent.length || recent[0][0] > from)) {
        s.unavailable_through = Math.max(s.unavailable_through ?? -Infinity,
          recent.length ? recent[0][0] - MIN : minuteOf(now) - MIN);
      }
      if (s.unavailable_through !== null && from > s.unavailable_through) s.unavailable_through = null;
    }
    // A legacy no-time record has no activation evidence. It is not proof that an archived minute was observed after
    // activation. Known-time legacy records remain valid when their native origin satisfies the official boundary.
    const legacyValid = this.legacy && oldEligible && finite(Date.parse(at || ''));
    let origin = eligible.find(r => r[2] > 0)?.[0] ?? null;
    if ((stable || legacyValid) && (origin === null || old.trade < origin)) origin = old.trade;
    if (!finite(from)) origin = null;
    const firstEligibleMinute = Math.ceil(from / MIN) * MIN;
    if (s.unavailable_through !== null && !(stable || legacyValid)) {
      if (origin === firstEligibleMinute) s.unavailable_through = null;
      else origin = null;
    }
    if (origin === null) { s.first = null; s.minutes = []; }
    else {
      const bucket = bucketOf(origin), minutes = eligible.filter(r => r[0] >= origin && r[0] < bucket + BUCKET);
      const last = minutes.find(r => r[0] === bucket + BUCKET - MIN);
      // Only an observed final closed minute establishes a new bucket close. An older legitimate complete record is
      // already evidence of that close and survives the rolling history's eviction and an upgrade.
      const keepPrice = oldEligible && old.bucket === bucket && old.price !== null;
      const price = last ? last[1] : keepPrice ? old.price : null;
      const close = minutes.at(-1);
      s.first = { trade: origin, bucket, close: close ? close[1] : oldEligible && old.bucket === bucket ? old.close : null,
        close_at: close ? close[0] : oldEligible && old.bucket === bucket ? old.close_at ?? null : null,
        price, price_at: price !== null ? bucket + BUCKET : null };
      s.minutes = minutes.slice(-5);
    }
    s.from = finite(from) ? from : null;
    s.at = finite(Date.parse(at || '')) ? at : null;
    this.legacy = false;
    return before !== JSON.stringify(s);
  }
}
