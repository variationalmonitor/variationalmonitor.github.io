// Attribution for the Genesis recipient wallet, separate from the general ledger's vesting-inclusive figures.
// Fungible units received elsewhere are spent first. A direct transfer back from a previously credited destination
// restores up to its outstanding credit, using the sender's own unallocated balance. There is no multi-hop tracing.
export const GENESIS_CATS = ["held", "exchange", "pool", "elsewhere"];
const LABELS = ["Held by recipient", "Sent to an exchange", "Into DEX pools", "Moved elsewhere"];
const KINDS = ["claim", "exchange", "pool", "wallet", "returned", "contract"];
const HOUR = 3600, DAY = 24 * HOUR, POINTS = 1440;
const MAX_ADDITIONAL_WAVES = 3;
const empty = () => [0n, 0n, 0n, 0n];
const min = (a, b) => a < b ? a : b;
const positive = (x) => x > 0n ? x : 0n;
const iso = (sec) => new Date(sec * 1000).toISOString().slice(0, 19) + "Z";
const sum = (xs) => xs.reduce((a, b) => a + b, 0n);
const exited = (held, claimed) => 1000n * held < claimed;
const encode = (xs) => xs.map(String).join(",");
export const readGenesisAddr = (s) => {
  if (!s) return null;
  const [n, first, mask, ...amounts] = s.split(",");
  return { n: Number(n), first: Number(first), mask: Number(mask), where: amounts.slice(0, 4).map(BigInt), lots: amounts.slice(4).map(BigInt) };
};
export const writeGenesisAddr = (g) => g ? encode([g.n, g.first, g.mask, ...g.where, ...Array.from(g.lots, (x) => x || 0n)]) : null;
const waveState = (from_block, label) => ({ from_block, label, first: null, held: 0n, released: 0n });
export const genesisState = () => ({ cursor: null, hash: null, where: empty(), exited: 0, bands: Array(6).fill(0n), venue: 0n, waves: [waveState(0, "Genesis Distribution")] });
export const GENESIS_TABLES = ["gdest", "gmove", "gseries", "gvenue"];

export function normalizeGenesisWaves(value, firstBlock) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_ADDITIONAL_WAVES) return null;
  let previous = firstBlock || 0;
  const out = [];
  for (const wave of value) {
    const start = wave?.from_block, label = typeof wave?.label === "string" ? wave.label.trim() : "";
    if (!Number.isSafeInteger(start) || start <= previous || !/^[\p{L}\p{N}][\p{L}\p{N} ._()/-]{0,39}$/u.test(label)) return null;
    out.push({ from_block: start, label });
    previous = start;
  }
  return out;
}

export const genesisSchema = (p) => `
CREATE TABLE IF NOT EXISTS ${p}gdest (a TEXT NOT NULL, other TEXT NOT NULL, amounts TEXT NOT NULL, PRIMARY KEY (a, other)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ${p}gmove (a TEXT NOT NULL, ts INTEGER NOT NULL, block INTEGER NOT NULL, idx INTEGER NOT NULL,
  other TEXT NOT NULL, amount TEXT NOT NULL, kind INTEGER NOT NULL, net TEXT NOT NULL, PRIMARY KEY (a, ts, block, idx)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ${p}gseries (wave INTEGER NOT NULL, h INTEGER NOT NULL, held TEXT NOT NULL, released TEXT NOT NULL, PRIMARY KEY (wave,h)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ${p}gvenue (ts INTEGER PRIMARY KEY, total TEXT NOT NULL);
`;

export class GenesisLedger {
  constructor(ledger) { this.l = ledger; this.sealed = []; }

  get state() { return this.l.s.genesis; }
  // An older worker can advance the shared balance ledger during a rollback. Only this writer
  // advances the Genesis proof in the same transaction as the attributed balances.
  get current() {
    const g = this.state, log = this.l.logm;
    if (!g || g.cursor !== this.l.s.cursor) return false;
    return !log?.hash || log.hash.block !== g.cursor || g.hash === log.hash.hash;
  }
  get available() { return this.current && this.l.parts.claims; }
  get holdings() { return this.available && this.l.parts.holders && this.l.distribution() !== null; }
  get destinations() { return this.holdings && this.l.known.exchange && this.l.known.pools; }
  get definitions() { return this.state?.waves?.slice(1).map(({ from_block, label }) => ({ from_block, label })) || []; }

  /** An operator can append an independently confirmed start ahead of accepted coverage. Previously accepted
   *  boundaries and labels stay immutable, including across process eviction and replay. */
  configure(definitions, cursor = this.l.cursor) {
    if (!this.state || definitions == null) return false;
    const saved = this.definitions;
    if (saved.some((w, i) => w.from_block !== definitions[i]?.from_block || w.label !== definitions[i]?.label)) return false;
    const append = definitions.slice(saved.length);
    if (!append.length || append.some((w) => cursor !== null && w.from_block <= cursor)) return false;
    for (const w of append) this.state.waves.push(waveState(w.from_block, w.label));
    return true;
  }

  get waves() {
    return this.state.waves.flatMap((w, index) => w.first === null ? [] : [{
      index, id: index === 0 ? "genesis" : `genesis-${w.from_block}`, label: w.label, distributed_at: iso(w.first),
    }]);
  }

  /** Outstanding direct destination credit, loaded at most once per pair in the applying batch. */
  pair(a, other) {
    const l = this.l, batch = l.batch.genesis;
    const key = a + other;
    if (!batch.pairs.has(key)) {
      const row = l.rows(`SELECT amounts FROM ${l.P}gdest WHERE a = ? AND other = ?`, a, other)[0];
      batch.pairs.set(key, { a, other, amounts: row ? row.amounts.split(",").map(BigInt) : [], dirty: false });
    }
    return batch.pairs.get(key);
  }

  change(r, category, d, wave) {
    r.g.where[category] += d;
    this.state.where[category] += d;
    if (category === 0) {
      r.g.lots[wave] = (r.g.lots[wave] || 0n) + d;
      this.state.waves[wave].held += d;
    }
    r.dirty = true;
  }

  tally(r, claimed, held) {
    const s = this.state, b = this.l.band(r.claimed);
    if (claimed > 0n) {
      s.bands[this.l.band(claimed)] -= held;
      if (exited(held, claimed)) s.exited--;
    }
    s.bands[b] += r.g.where[0];
    if (exited(r.g.where[0], r.claimed)) s.exited++;
  }

  movement(e, r, other, kind, amount) {
    r.g.n++;
    this.l.batch.genesis.moves.push([r.a, e.ts, e.block, e.index, other, String(amount), kind, String(r.g.where[0] - r.claimed)]);
  }

  transfer(e, F, T, claim, cls) {
    const l = this.l, g = this.state;
    // Apply when the generation knows the payout definition. A later fact change replays the same accepted log.
    if (!g || !l.claimsFrom || !l.known.exclude) return false;
    const n = e.amount;
    if (claim) {
      if (!T.g) T.g = { n: 0, first: e.ts, mask: 0, where: empty(), lots: [] };
      const wave = g.waves.findLastIndex((w) => w.from_block <= e.block), w = g.waves[wave];
      if (w.first === null) w.first = e.ts;
      w.released += n;
      T.g.mask |= 1 << wave;
      const held = T.g.where[0];
      this.change(T, 0, n, wave);
      this.tally(T, T.claimed - n, held);
      this.movement(e, T, F.a, 0, n);
      return true;
    }
    if (F === T || (!F.g && !T.g)) return false;
    // Net balances may be incomplete in a window-relative ledger. In that case these figures are held back.
    const external = positive(F.bal - (F.g?.where[0] || 0n));
    let returned = 0n, sent = 0n;
    if (T.g && external > 0n && T.g.where[0] < T.claimed) {
      const pair = this.pair(T.a, F.a), eligible = min(n, external), before = T.g.where[0];
      for (let i = 0; i < pair.amounts.length && returned < eligible; i++) {
        const part = min(eligible - returned, pair.amounts[i] || 0n);
        if (part === 0n) continue;
        pair.amounts[i] -= part;
        pair.dirty = true;
        this.change(T, i % 3 + 1, -part);
        this.change(T, 0, part, Math.floor(i / 3));
        returned += part;
      }
      if (returned > 0n) {
        this.tally(T, T.claimed, before);
        this.movement(e, T, F.a, 4, returned);
      }
    }
    if (F.g && n > external) {
      const before = F.g.where[0];
      sent = min(n - external, before);
      if (sent > 0n) {
        const category = cls === "exchange" ? 1 : cls === "pool" ? 2 : 3;
        const kind = category < 3 ? category : T.kind === "wallet" ? 3 : 5;
        // Burn addresses are final destinations, so no recoverable pair is stored for them.
        const pair = l.skip.has(T.a) ? null : this.pair(F.a, T.a);
        let left = sent;
        for (let wave = 0; wave < g.waves.length && left > 0n; wave++) {
          const part = min(left, F.g.lots[wave] || 0n);
          if (part === 0n) continue;
          left -= part;
          this.change(F, 0, -part, wave);
          if (pair) {
            const slot = wave * 3 + category - 1;
            pair.amounts[slot] = (pair.amounts[slot] || 0n) + part;
            pair.dirty = true;
          }
        }
        this.change(F, category, sent);
        this.tally(F, F.claimed, before);
        this.movement(e, F, T.a, kind, sent);
        if (category < 3) {
          g.venue += sent;
          l.batch.genesis.venue.set(e.ts, g.venue);
        }
      }
    }
    return returned > 0n || sent > 0n;
  }

  learned(r, other) {
    if (!r.g || r.g.where[3] === 0n) return;
    const pair = this.pair(r.a, other);
    for (let i = 2; i < pair.amounts.length; i += 3) {
      const elsewhere = pair.amounts[i] || 0n;
      if (elsewhere === 0n) continue;
      pair.amounts[i - 2] = (pair.amounts[i - 2] || 0n) + elsewhere;
      pair.amounts[i] = 0n;
      pair.dirty = true;
      this.change(r, 1, elsewhere);
      this.change(r, 3, -elsewhere);
    }
  }

  point(ts) {
    const l = this.l;
    this.state.waves.forEach((w, wave) => {
      if (w.first === null) return;
      const h = Math.max(0, Math.ceil((ts - w.first) / HOUR));
      l.batch.genesis.series.set(`${wave}:${h}`, [wave, h, w.held, w.released]);
    });
  }

  batch() { return { pairs: new Map(), moves: [], series: new Map(), venue: new Map() }; }

  flush() {
    const l = this.l, p = l.P, b = l.batch.genesis;
    if (!b) return 0;
    let writes = 0;
    for (const { a, other, amounts, dirty } of b.pairs.values()) {
      if (!dirty) continue;
      const dense = Array.from(amounts, (amount) => amount || 0n);
      if (sum(dense) === 0n) l.run(`DELETE FROM ${p}gdest WHERE a = ? AND other = ?`, a, other);
      else l.run(`INSERT INTO ${p}gdest VALUES (?,?,?) ON CONFLICT (a, other) DO UPDATE SET amounts = excluded.amounts`, a, other, encode(dense));
      writes++;
    }
    for (const row of b.moves) { l.run(`INSERT INTO ${p}gmove VALUES (?,?,?,?,?,?,?,?)`, ...row); writes++; }
    for (const [wave, h, held, released] of b.series.values()) {
      if (h <= this.sealed[wave]?.closed) this.sealed[wave] = null;
      l.run(`INSERT INTO ${p}gseries VALUES (?,?,?,?) ON CONFLICT (wave,h) DO UPDATE SET held = excluded.held, released = excluded.released`, wave, h, String(held), String(released));
      writes++;
    }
    for (const [ts, total] of b.venue) {
      l.run(`INSERT INTO ${p}gvenue VALUES (?,?) ON CONFLICT (ts) DO UPDATE SET total = excluded.total`, ts, String(total));
      writes++;
    }
    // Retain the cutoff's cumulative baseline, even when no payment has gone to a venue recently.
    if (b.venue.size) {
      l.run(`DELETE FROM ${p}gvenue WHERE ts < (SELECT max(ts) FROM ${p}gvenue WHERE ts <= ?)`, l.s.ts - DAY);
      writes++;
    }
    return writes;
  }

  figures(genesis, bands, now) {
    if (!this.available) return null;
    const l = this.l, s = this.state, held = l.tokens(s.where[0]), claimed = l.tokens(l.s.claimed);
    const ratio = (a, b) => b > 0 ? a / b : null;
    const edge = this.destinations && s.venue > 0n
      ? l.rows(`SELECT total FROM ${l.P}gvenue WHERE ts <= ? ORDER BY ts DESC LIMIT 1`, now - DAY)[0] : null;
    const venues = this.destinations ? l.tokens(s.venue - BigInt(edge?.total || 0)) : null;
    const at = Number.isFinite(now) ? iso(now) : null;
    return {
      distributed_at: l.s.first_claim ? iso(l.s.first_claim.ts) : null,
      waves: this.waves,
      genesis: { ...genesis, claimed, median: l.median(),
        held: this.holdings ? held : null, held_share: this.holdings ? ratio(held, claimed) : null,
        exited: this.holdings ? s.exited : null, exited_share: this.holdings ? ratio(s.exited, genesis.recipients) : null,
        to_venues_24h: venues, to_venues_share: venues === null ? null : ratio(venues, claimed) },
      did: this.holdings ? { at, rows: GENESIS_CATS.map((key, i) => {
        const tokens = i === 0 || this.destinations ? l.tokens(s.where[i]) : null;
        return { key, label: LABELS[i], tokens, share: tokens === null ? null : ratio(tokens, claimed) };
      }) } : null,
      bands: { median: l.median(), edges: bands.edges, rows: bands.rows.map((row, i) => {
        const tokens = l.tokens(l.s.bands[i].tokens);
        return { ...row, tokens, share: ratio(tokens, claimed), held_share: this.holdings ? ratio(l.tokens(s.bands[i]), tokens) : null };
      }) },
    };
  }

  recipients(rows, now) {
    if (!this.available) return null;
    const l = this.l, claimed = l.tokens(l.s.claimed);
    return { at: Number.isFinite(now) ? iso(now) : null, block: l.s.cursor, rows: rows.map((r) => {
      const got = l.tokens(r.claimed), held = this.holdings && r.g ? l.tokens(r.g.where[0]) : null;
      const previous = held === null ? null : l.rows(`SELECT net FROM ${l.P}gmove WHERE a = ? AND ts <= ? ORDER BY ts DESC, block DESC, idx DESC LIMIT 1`, r.a, now - DAY)[0];
      return { address: r.a, tokens: got, held, held_share: held === null ? null : held / got,
        change_24h: held === null ? null : l.tokens(r.g.where[0] - r.claimed - BigInt(previous?.net || 0)),
        exited: held === null ? null : exited(r.g.where[0], r.claimed),
        where: held !== null && this.destinations ? Object.fromEntries(GENESIS_CATS.map((key, i) => [key, l.tokens(r.g.where[i]) / got])) : null,
        share: got / claimed };
    }) };
  }

  wallet(r, legacy, limit) {
    if (!this.holdings || !r.g) return null;
    const l = this.l, got = l.tokens(r.claimed);
    const moves = l.rows(`SELECT ts, other, amount, kind FROM ${l.P}gmove WHERE a = ? ORDER BY ts DESC, block DESC, idx DESC LIMIT ?`, r.a, limit);
    const waves = this.state.waves.filter((_, i) => r.g.mask & (1 << i)).map((w) => w.label);
    return { cats: GENESIS_CATS, kinds: KINDS, wave: waves.join(", "), waves, distributed_at: iso(r.g.first),
      row: [legacy[0], got, l.tokens(r.g.where[0]), this.destinations ? r.g.where.map((x) => 1000 * l.tokens(x) / got) : null,
        r.g.n, moves.map((m) => [m.ts, l.tokens(BigInt(m.amount)), m.kind, m.other.slice(2)]), legacy[6]] };
  }

  series(now) {
    const fields = { genesis_hours: null, genesis_held: null, genesis_released: null };
    if (!this.holdings || !Number.isFinite(now) || !Number.isFinite(this.l.s.ts)) return fields;
    for (const { index } of this.waves) {
      const d = this.state.waves[index], suffix = index === 0 ? "" : `_${index}`;
      const [h, held, released] = this.waveSeries(index, d, this.l.s.ts);
      fields[`genesis_hours${suffix}`] = h;
      fields[`genesis_held${suffix}`] = held;
      fields[`genesis_released${suffix}`] = released;
    }
    return fields;
  }

  waveSeries(index, w, now) {
    const l = this.l, first = w.first;
    if (now < first) return [null, null, null];
    const age = (now - first) / HOUR, whole = Math.floor(age), stride = Math.max(1, Math.ceil(whole / POINTS));
    // Only complete elapsed boundaries are reusable; the tip is always the latest committed cursor.
    const closed = Math.ceil(age) - 1;
    if (this.sealed[index]?.closed !== closed || this.sealed[index]?.stride !== stride) {
      const hours = [], held = [], released = [];
      // Each output sample is an indexed seek to the preceding state, with at most POINTS + 1 seeks in total.
      // One bounded SQL query handles the sample grid, even when the first transfer is years old.
      const rows = closed < 0 ? [] : l.rows(`WITH RECURSIVE grid(h) AS (SELECT 0 UNION ALL SELECT h+? FROM grid WHERE h+? <= ?)
        SELECT grid.h, s.held, s.released FROM grid JOIN ${l.P}gseries s ON s.h = (
          SELECT max(x.h) FROM ${l.P}gseries x WHERE x.wave = ? AND x.h <= grid.h) WHERE s.wave = ? ORDER BY grid.h`, stride, stride, closed, index, index);
      for (const r of rows) { hours.push(r.h); held.push(l.tokens(BigInt(r.held))); released.push(l.tokens(BigInt(r.released))); }
      this.sealed[index] = { closed, stride, hours, held, released };
    }
    const { hours, held, released } = this.sealed[index];
    return [[...hours, age], [...held, l.tokens(w.held)], [...released, l.tokens(w.released)]];
  }
}
