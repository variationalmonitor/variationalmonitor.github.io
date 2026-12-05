// The opening facts have a longer life than the relay's rolling bar window. Keep only the opening bucket's source
// minutes here; recent history belongs to Hub. A corrected launch time never turns a later live candle into missing
// launch history. Pure, bounded, and driven by closed source minutes (not a timer or a ticker).
const MIN = 60e3, BUCKET = 5 * MIN;
const finite = Number.isFinite;
const bucketOf = t => Math.floor(t / BUCKET) * BUCKET;
const minuteOf = t => Math.floor(t / MIN) * MIN;
const validFirst = f => f && finite(f.trade) && f.trade % MIN === 0 && f.bucket === bucketOf(f.trade) &&
  (f.price === null || (finite(f.price) && f.price > 0 && f.price_at === f.bucket + BUCKET));
const strength = k => ({ exchange: 4, rollover: 3, trades: 2, clock: 1 })[k] || 0;
const compact = b => b && b.closed && finite(b.start) && b.start % MIN === 0 && finite(b.c) && b.c > 0 && finite(b.v) && b.v >= 0
  ? [b.start, b.c, b.v, typeof b.ref === 'string' ? b.ref : null, strength(b.close_kind) ? b.close_kind : 'unknown', finite(b.source_ts) ? b.source_ts : null, finite(b.activation_at) ? b.activation_at : null,
    ['positive', 'zero'].includes(b.volume_evidence) ? b.volume_evidence : 'unknown'] : null;
const expand = r => ({ start: r[0], c: r[1], v: r[2], ref: r[3], close_kind: r[4], source_ts: r[5], activation_at: r[6], volume_evidence: r[7], closed: true });
// Confirmed same-reference evidence wins over clock-closed history, even when Hub still carries the older candle.
const preferred = (held, next) => !held || (held[3] === next[3] &&
  (strength(next[4]) > strength(held[4]) || (strength(next[4]) === strength(held[4]) &&
    ((held[7] === 'unknown' && next[7] !== 'unknown') || (finite(next[5]) && (!finite(held[5]) || next[5] > held[5]))))));
const covered = (from, origin, rows) => {
  let next = Math.ceil(from / MIN) * MIN;
  for (const r of rows) {
    if (r[0] < next) continue;
    if (r[0] >= origin) break;
    if (r[0] !== next || r[7] !== 'zero' || strength(r[4]) < 2) return false;
    next += MIN;
  }
  return next === origin;
};

export class Opening {
  constructor(saved = null, legacy = null) {
    this.s = saved && saved.v === 1 ? structuredClone(saved) : {
      v: 1, activated_at: null, feeds: {}, activation_trades: {}, at: null, from: null, first: validFirst(legacy) ? { ...legacy } : null,
      minutes: [], skipped_through: null, needs_coverage: false,
    };
    this.s.minutes = (this.s.minutes || []).filter(r => Array.isArray(r) && compact(expand(r))).slice(0, 5);
    if (!this.s.feeds) { this.s.feeds = {}; this.s.activated_at = null; if (!this.s.at) this.s.first = null; }
    this.s.activation_trades ||= {};
    if (!validFirst(this.s.first)) this.s.first = null;
    this.legacy = !saved && !!legacy;
  }

  activate(now, venue) {
    if (venue && finite(now) && !Object.prototype.hasOwnProperty.call(this.s.feeds, venue)) {
      this.s.feeds[venue] = now;
      this.s.activated_at = this.s.activated_at === null ? now : Math.min(this.s.activated_at, now);
      return true;
    }
    return false;
  }

  confirmActivationTrade(u, key, now) {
    const a = u.activation_at;
    if (!finite(a) || a % MIN === 0 || this.s.activation_trades[key] || u.k !== 'trade' || !finite(u.ts) ||
      u.ts < a || u.ts > now || minuteOf(u.ts) !== minuteOf(a) || !finite(u.px) || !finite(u.sz) || !(u.px > 0) || !(u.sz > 0)) return false;
    // The adapter's executed fill, not an archival candle or ticker, proves trading after mid-minute activation.
    this.s.activation_trades[key] = { ts: u.ts, venue: key, activation_at: a };
    return true;
  }

  from(at) {
    const t = Date.parse(at || '');
    if (finite(t)) return t - MIN;
    const start = Object.values(this.s.feeds).reduce((from, a) => Math.min(from, a), Infinity);
    return Object.values(this.s.activation_trades).reduce((from, p) => Math.min(from, minuteOf(p.ts)), start);
  }

  /** `history`: Hub's bounded saved minutes. `incoming`: newly closed minutes, including excluded ones, or a late
   * confirmed source candle. Returns true only when durable evidence changes. The largest persisted array has five
   * rows. No later tick fills in a missing close or a discarded historical window. */
  update(at, history = [], incoming = [], now = Date.now()) {
    const before = JSON.stringify(this.s), s = this.s, from = this.from(at), oldFrom = s.from, old = s.first;
    const changed = oldFrom !== (finite(from) ? from : null);
    const rows = new Map();
    // Hub's published grouped candle records the actual selected reference. An older candidate may have pinned an
    // unranked per-venue rollover before that choice; it cannot overrule the recorded market reference on restore.
    const selected = new Map(history.filter(b => b && typeof b.ref === 'string').map(b => [b.start, b.ref]));
    const pinned = s.minutes.filter(r => !selected.has(r[0]) || selected.get(r[0]) === r[3]);
    for (const b of pinned.map(expand).concat(history)) { const r = compact(b); if (r && preferred(rows.get(r[0]), r)) rows.set(r[0], r); }
    for (const b of incoming) {
      const r = compact(b);
      if (!r) continue;
      // A late candle of another venue cannot replace the reference candle already selected for this minute.
      const held = rows.get(r[0]);
      if (preferred(held, r)) rows.set(r[0], r);
      if (r[0] < from && r[7] === 'positive') s.skipped_through = Math.max(s.skipped_through ?? -Infinity, r[0]);
    }
    const all = [...rows.values()].sort((a, b) => a[0] - b[0]);
    const official = finite(Date.parse(at || ''));
    const previousOfficial = s.last_official_at || s.at;
    const previousOfficialFrom = Date.parse(previousOfficial || '') - MIN;
    // A natural activation boundary can improve as other subscribed venues produce real fills. That is not an
    // official launch-time revision. Keep the last official fact across a temporary withdrawal so restoring or
    // expanding that fact still requires its missing historical coverage to be proved.
    const recheckOfficial = official && finite(previousOfficialFrom) && (!s.at || from < previousOfficialFrom);
    const proofs = Object.values(s.activation_trades).filter(p => p && finite(p.ts) && finite(p.activation_at) &&
      p.ts >= p.activation_at && minuteOf(p.ts) === minuteOf(p.activation_at));
    const activityMinutes = new Set(proofs.map(p => minuteOf(p.ts)));
    const allowed = r => {
      if (r[0] < from) return false;
      if (official) return true;
      const a = r[6];
      // Execution on any observed venue proves market activity. The selected USD reference still supplies the
      // close; its archival minute before its own activation, or source close before activation, is not admitted.
      return finite(a) && (r[0] >= a || (r[0] === minuteOf(a) && activityMinutes.has(r[0]) && finite(r[5]) && r[5] >= a));
    };
    const eligible = all.filter(allowed);
    const originRow = old && all.find(r => r[0] === old.trade);
    const oldEligible = validFirst(old) && old.trade >= from && (!originRow || originRow[7] !== 'zero') && (official || (originRow && allowed(originRow)));
    const stable = oldEligible && !recheckOfficial && (!changed || (oldFrom !== null && from >= oldFrom));
    // A correction needs continuous actual zero-volume coverage from its new eligible boundary to a later origin.
    // A bar somewhere before the boundary does not establish coverage across a disconnection. A previously valid
    // opening that remains eligible is already evidence; an explicitly withheld versioned result never falls back
    // to the compatibility key's older value.
    if (!official) s.needs_coverage = false; // also repairs c6 no-at records blocked by naturally learned fill proof
    if (official && (changed || recheckOfficial) && finite(from)) {
      if (recheckOfficial || (old && !oldEligible) || (oldFrom !== null && from < oldFrom) || (this.legacy && !old)) s.needs_coverage = true;
    }
    // A legacy no-time record has no activation evidence. It is not proof that an archived minute was observed after
    // activation. Known-time legacy records remain valid when their native origin satisfies the official boundary.
    const legacyValid = this.legacy && oldEligible && finite(Date.parse(at || ''));
    let origin = eligible.find(r => r[7] === 'positive')?.[0] ?? null;
    for (const t of activityMinutes) if (t >= from && (origin === null || t < origin)) origin = t;
    if ((stable || legacyValid) && (origin === null || old.trade < origin)) origin = old.trade;
    if (!finite(from)) origin = null;
    if (s.needs_coverage && !(stable || legacyValid)) {
      if (origin !== null && covered(from, origin, eligible)) s.needs_coverage = false;
      else origin = null;
    }
    if (origin === null) { s.first = null; s.minutes = []; }
    else {
      const bucket = bucketOf(origin), minutes = eligible.filter(r => r[0] >= origin && r[0] < bucket + BUCKET);
      const final = minutes.find(r => r[0] === bucket + BUCKET - MIN);
      const last = final && strength(final[4]) >= 2 ? final : null;
      // Only an observed final closed minute establishes a new bucket close. An older legitimate complete record is
      // already evidence of that close and survives the rolling history's eviction and an upgrade.
      const keepPrice = oldEligible && old.bucket === bucket && old.price !== null && (!final || strength(final[4]) >= 2);
      const price = last ? last[1] : keepPrice ? old.price : null;
      const close = minutes.at(-1);
      s.first = { trade: origin, bucket, close: close ? close[1] : oldEligible && old.bucket === bucket ? old.close : null,
        close_at: close ? close[0] : oldEligible && old.bucket === bucket ? old.close_at ?? null : null,
        price, price_at: price !== null ? bucket + BUCKET : null, price_kind: last ? last[4] : keepPrice ? old.price_kind || 'legacy' : null };
      s.minutes = minutes.slice(-5);
    }
    s.from = finite(from) ? from : null;
    s.at = finite(Date.parse(at || '')) ? at : null;
    s.last_official_at = official ? at : previousOfficial || null;
    this.legacy = false;
    return before !== JSON.stringify(s);
  }
}
