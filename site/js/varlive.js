// The $VAR page alive (live state only; loaded with that page). A figure moves only because a real event arrived.
//
// Tier one, kept in the browser from the base's place on, exactly as the reader keeps it (preview/rehearsal.py):
//   the ticker           the Price tile, the price chart's forming bar and last point, Volume 24h (every venue's spot)
//   the minutes          the price chart's bars: the reference venue's prices, every venue's volume
//   every token transfer claims (the claimed tile and line, Latest claims, allocation sizes and the median); every
//                        recipient's flows (still held, where claimed tokens are, the recipients table's rows); burns
//                        (the buyback and burn card)
//   the treasury         every transaction into the Protocol Treasury (the third tile, the card's figure for today, its
//                        per-day bars, Latest inflows, the days card): the money Variational's docs say is for buyback and burn
// For the transfers the browser loads the recipients file beside the base (every address with flows by the base's block,
// keyed by its first twelve hex characters, and the lists that classify a destination: exchanges, pools, vesting
// contracts) after the first paint. Tier two (the holders block) is read again whenever a newer base appears.
//
// One source (spec 36): the relay's stream on the site's own origin (site/js/relay.js). It sends the ticker, the minutes,
// the token's transfers, the treasury's transactions, the chain heads and the launch facts; the page talks to no venue
// and no chain endpoint. While it cannot be reached the header reads `As of`, the figures stand, the page tries again
// quietly and reads the launch file (var_launch.json) in its place. A preview's recorded replay can feed the same calls
// without a relay (tests); it never ships (tests/test_rehearsal_not_shipped.py).

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MIN = 60000;
const CLS = ['elsewhere', 'exchange', 'locked', 'pool'];
const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const isoS = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
const hourOf = s => String(s).slice(0, 13) + ':00Z';
const r2 = v => Math.round(v * 100) / 100;
const lc = a => String(a || '').toLowerCase();
// the cards the treasury's money moves: the third tile, the buyback and burn card and its days
const BURN_CARDS = ['var.t_burn24', 'var.t_burn_all', 'var.burn', 'var.burn_days'];
// an hour's or a day's own amount, never carried into the next (the levels are)
const FLOWS = new Set(['net_buy', 'joined', 'left', 'burned', 'burned_usd']);

// ---------- venues: a ticker (price, the venue's 24-hour turnover) and one-minute klines ----------
import { baseOf, tokenSymbol, readLaunch, seed as seedDoc, trade, named, adopt, isFirstTrade, nearHistory, dueSteps } from './launch.js';
import { relaySource } from './relay.js';

// the venues the relay reads, by its keys, for the volume tile's label
const VENUE_NAME = { bybit: 'Bybit', binance: 'Binance', okx: 'OKX', upbit: 'Upbit', bithumb: 'Bithumb', coinbase: 'Coinbase', kucoin: 'KuCoin',
  gate: 'Gate', bitget: 'Bitget', mexc: 'MEXC', hyperliquid: 'Hyperliquid' };

/** The figures live events change, applied to the file the cards read, as the reader computes them. Pure: no network,
 *  no timers (tested in node, and against the reader's next base in tests/var-agree.test.mjs). */
export class Ledger {
  constructor(file, recipients) { this.reset(file, recipients); }

  reset(file, rec) {
    this.f = file;
    this.forming = new Map();
    this.at = null;
    this.seen = new Set((file.claims_latest || []).map(r => lc(r.wallet)));
    this.R = null;
    if (rec && rec.rows) this.index(rec);
    // a base taken over (after a gap, a dry run's first base) shows the relay ledger's figures at once, not its own
    if (this.lgLast) this.applyLg(this.lgLast);
    if (this.lglLast) this.applyLgl(this.lglLast);
    if (this.lgsLast) this.applyLgs(this.lgsLast);
  }

  // the recipients file: every address's flows, the lists that classify a destination, and what the base's figures rest on
  index(rec) {
    const f = this.f;
    this.P = rec.prefix || 12;
    this.R = rec;
    this.st = new Map();
    for (const [k, v] of Object.entries(rec.rows)) this.st.set(k, [0, 1, 2, 3, 4, 5].map(i => +v[i] || 0));
    this.dist = lc(rec.distributor); this.burnAt = lc(rec.burn);
    this.exclude = new Set((rec.exclude || []).map(lc)); this.exchange = new Set((rec.exchange || []).map(lc));
    this.pools = new Set((rec.pools || []).map(lc));
    this.vest = new Map(Object.entries(rec.vesting || {}).map(([a, o]) => [lc(a), lc(o)]));
    this.treasury = lc(f.burn && f.burn.treasury);
    // the totals the base printed, recomputed from the same flows so every later change is a difference of the same sums
    this.tot = [0, 0, 0, 0, 0]; this.claimedTotal = 0; this.count = 0;
    const sizes = [];
    for (const v of this.st.values()) {
      if (!(v[0] > 0)) continue;
      const c = contrib(v);
      for (let i = 0; i < 5; i++) this.tot[i] += c[i];
      this.claimedTotal += v[0]; this.count++; sizes.push(v[0]);
    }
    this.sizes = sizes.sort((a, b) => a - b);
    this.edges = (f.bands && f.bands.edges) || [0, 100, 1000, 10000, 100000, 1000000];
    this.top = new Map((f.top || []).map(r => [lc(r.address), r]));
    // spec 42: what each allocation band still holds, the recipients that exited, and an exchange's own addresses (a)
    // with the deposit addresses learned from them (b): tokens a recipient sent to an address not yet known, kept by
    // destination, move to `Sent to an exchange` when that address forwards to an exchange's own address
    this.bandHeld = this.edges.map(() => 0); this.exitedN = 0;
    for (const v of this.st.values()) { if (!(v[0] > 0)) continue; const c = contrib(v); this.bandHeld[this.band(v[0])] += c[0] + c[1]; if (c[0] + c[1] < 0.001 * v[0]) this.exitedN++; }
    // the base's own count stands (the recipients file rounds flows to 1e-4, which moves a recipient sitting on the 0.1%
    // line); changes after it are counted from the recipients the transfers touch
    if (f.genesis && Number.isFinite(f.genesis.exited)) this.exitedN = f.genesis.exited;
    this.published = new Set((rec.published || []).map(lc));
    this.pending = new Map(Object.entries(rec.pending || {}).map(([d, q]) => [lc(d), q.slice()]));   // unknown destination -> [[sender key, tokens]]
    const vm = (f.genesis && f.genesis.to_venues_minutes) || [];
    this.vmin = new Map(vm.map(([m, v]) => [m, v]));
  }

  band(x) { let i = 0; while (i + 1 < this.edges.length && x >= this.edges[i + 1]) i++; return i; }

  key(a) { return lc(a).slice(2, 2 + this.P); }
  state(a) { const k = this.key(a); let v = this.st.get(k); if (!v) { v = [0, 0, 0, 0, 0, 0]; this.st.set(k, v); } return v; }

  /** Where a transfer from `from` to `to` went, from the sender's side, by the lists the reader uses. */
  classify(from, to) {
    const t = lc(to);
    if (this.exchange.has(t) || this.published.has(t)) return 'exchange';
    if (this.vest.has(t)) return this.vest.get(t) === lc(from) ? 'locked' : 'elsewhere';
    if (this.pools.has(t)) return 'pool';
    return 'elsewhere';
  }

  /** The venue's ticker: the price, the venue's own 24-hour turnover, the forming bar's close. */
  ticker(t) {
    const f = this.f, m = f.market || (f.market = {});
    if (!Number.isFinite(t.price)) return [];
    m.price = t.price;
    if (Number.isFinite(t.turnover)) m.volume_24h = r2(t.turnover);
    // the volume by exchange table from the ticker's own figures: the reference exchange's row is the tile's price
    if (t.venues && typeof t.venues === 'object') {
      const vs = Object.fromEntries(Object.entries(t.venues).map(([k, a]) => [k, { venue: k.split(':')[0], pair: (this.pairs || {})[k], price_usd: a[0], volume_24h_usd: a[1], fresh: true }]));
      m.by_exchange = byExchange(vs, t.ref, t.price);
    }
    // net buy volume, 24h (relay2): the relay's rolling 24 hours of taker buys less sells, and before its first minute
    // (`net_from`, later than 24 hours back while it holds less) the base's own minutes; labelled by the exchanges whose
    // side is proven and streaming now (`sides`: MEXC reports none)
    if (Number.isFinite(t.net_24h)) {
      this.netTk = true;
      const from = Number.isFinite(t.net_from) ? t.net_from / 1000 : Infinity, cut = (Number.isFinite(t.ts) ? t.ts : Date.now()) / 1000 - 1440 * 60;
      let before = 0;
      if (!this.nmin) this.nmin = new Map((m.net_minutes || []).map(([k, v]) => [k, v]));
      for (const [k, v] of this.nmin) if (k < from && k >= cut) before += v;
      m.net_buy_24h = r2(t.net_24h + before);
      if (Array.isArray(t.sides)) {
        const names = [...new Set(t.sides.map(k => String(k).split(':')[0]))];
        m.net_label = names.length === 1 ? `${VENUE_NAME[names[0]] || names[0]} spot` : names.length ? `Spot, ${names.length} exchanges` : m.net_label;
      }
    }
    // the relay sums every venue's spot volume: one venue reads `Bybit spot`, several `Spot, 3 exchanges`
    if (t.venues && typeof t.venues === 'object') {
      const names = [...new Set(Object.keys(t.venues).map(k => k.split(':')[0]))];
      if (names.length === 1) m.volume_label = `${VENUE_NAME[names[0]] || names[0]} spot`;
      else if (names.length > 1) m.volume_label = `Spot, ${names.length} exchanges`;
      if (names.length === 1) m.exchange = VENUE_NAME[names[0]] || names[0];
    }
    this.change(t.ts || Date.now());
    Object.entries(f.candles || {}).forEach(([name, b]) => {
      const fm = this.forming.get(name), n = b.ts.length;
      if (!fm || !n) return;
      b.c[n - 1] = t.price; b.h[n - 1] = Math.max(b.h[n - 1], t.price); b.l[n - 1] = Math.min(b.l[n - 1], t.price);
    });
    this.stamp(t.ts);
    return ['var.t_price', 'var.t_volume', 'var.price'].concat(t.venues && typeof t.venues === 'object' ? ['var.venues'] : []);
  }

  /** One closed minute's net buy volume (spec 42 item 4): market buys less market sells in USD, at the minute's start
   *  (ms). Its 24 hours (minutes before them drop out), its hour's bar and its day's. */
  netBuy(start, usd) {
    const f = this.f, mk = f.market || (f.market = {});
    if (!Number.isFinite(usd) || !Number.isFinite(start)) return [];
    if (!this.nmin) this.nmin = new Map((mk.net_minutes || []).map(([m, v]) => [m, v]));
    const m = Math.floor(start / MIN) * 60;
    this.nmin.set(m, r2((this.nmin.get(m) || 0) + usd));
    let sum = 0;
    for (const [k, v] of this.nmin) { if (k <= m - 1440 * 60) this.nmin.delete(k); else sum += v; }
    // the relay's ticker carries the 24 hours itself (relay2); without it they are added up here
    if (!this.netTk) mk.net_buy_24h = r2(sum);
    if (!mk.net_label) mk.net_label = mk.volume_label;
    const add = (blk, keyName, key) => {
      if (!blk || !Array.isArray(blk[keyName])) return;
      let i = blk[keyName].indexOf(key);
      if (i < 0) { blk[keyName].push(key); Object.keys(blk).forEach(k => { if (k !== keyName && Array.isArray(blk[k])) blk[k].push(k === 'net_buy' ? 0 : FLOWS.has(k) ? null : blk[k][blk[k].length - 1] ?? null); }); i = blk[keyName].length - 1; }
      if (!Array.isArray(blk.net_buy)) blk.net_buy = blk[keyName].map(() => null);
      blk.net_buy[i] = r2((blk.net_buy[i] || 0) + usd);
    };
    add(f.hourly, 'ts', hourOf(isoS(start)));
    add(f.daily, 'dates', isoS(start).slice(0, 10));
    // the price card's bars (minute, five minutes, hour): the net buy card draws the same bars on the same axis
    Object.values(f.candles || {}).forEach(b => {
      const n = b.ts.length;
      if (!n || !Array.isArray(b.n)) return;
      const s0 = Date.parse(b.ts[n - 1]);
      if (start >= s0 && start < s0 + b.step * MIN) b.n[n - 1] = r2((b.n[n - 1] || 0) + usd);
    });
    return ['var.t_net', 'var.net'];
  }

  /** A minute's net buy volume as the relay's bar carries it (relay2: `net`, USD), forming or closed: what changed since
   *  the minute was last seen goes into the minutes, the hour, the day and the price card's bars (netBuy). */
  netMinute(start, net, closed) {
    if (!Number.isFinite(start) || !Number.isFinite(net)) return [];
    if (!this.nForm) this.nForm = new Map();
    const d = net - (this.nForm.get(start) || 0);
    if (closed) this.nForm.delete(start); else this.nForm.set(start, net);
    for (const k of this.nForm.keys()) if (k < start - 10 * MIN) this.nForm.delete(k);
    return Math.abs(d) > 1e-9 ? this.netBuy(start, d) : [];
  }

  /** The relay's per-exchange figures (`market`: each venue's price in USD and 24-hour volume in USD, KRW at the venue's
   *  own rate): the volume by exchange table, largest first, with each one's share of the sum. */
  venues(m) {
    const f = this.f, mk = f.market || (f.market = {});
    if (!m || !m.venues) return [];
    // each venue's pair, for the rows the ticker refreshes between these fuller frames
    const base = (f.token && f.token.symbol) || tokenSymbol(Object.values(m.venues));
    this.pairs = Object.fromEntries(Object.entries(m.venues).map(([k, v]) => [k, pairOf(v, base)]));
    mk.by_exchange = byExchange(m.venues, m.ref, mk.price, base);
    return ['var.venues'];
  }

  change(ms) {
    const m = this.f.market, first = Date.parse(m.first_trade);
    if (Number.isFinite(m.launch_price) && m.launch_price > 0) m.since_launch = m.price / m.launch_price - 1;
    if (Number.isFinite(first) && ms - first >= 24 * 60 * MIN) {
      const ref = this.closeAt(ms - 24 * 60 * MIN);
      if (ref) m.change_24h = m.price / ref - 1;
    }
  }

  /** The reference exchange's row of the volume by exchange table prints the tile's price, whatever moved it last (the
   *  ticker, a minute's bar): true when it changed. */
  refRow() {
    const m = this.f.market || {}, r = (m.by_exchange || []).find(x => x.ref);
    if (!r || !Number.isFinite(m.price) || r.price === m.price) return false;
    r.price = m.price;
    return true;
  }

  /** A minute of the venue's trading (again as it forms): the forming bars, high and low. */
  kline(k) {
    const f = this.f, m = f.market || (f.market = {});
    if (!Number.isFinite(k.c) || !Number.isFinite(k.start)) return [];
    if (Date.parse(f.as_of) > k.start) return [];                 // the file already holds this minute
    m.price = k.c;
    const moved = this.refRow();
    const first = Date.parse(m.first_trade);
    this.change(k.start + MIN);
    if (!Number.isFinite(first) || k.start >= first + 5 * MIN) {     // high and low leave out the opening five minutes
      m.high = Number.isFinite(m.high) ? Math.max(m.high, k.h) : k.h;
      m.low = Number.isFinite(m.low) ? Math.min(m.low, k.l) : k.l;
    }
    Object.entries(f.candles || {}).forEach(([name, b]) => this.bar(name, b, k, first));
    // a launch drawn from nothing (launch.js): the launch price once the first five minutes of trading have closed
    const m5 = f.candles && f.candles.m5;
    if (f.seed && !Number.isFinite(m.launch_price) && m5 && m5.ts.length && k.closed && k.start + MIN >= Date.parse(m5.ts[0]) + 5 * MIN) {
      m.launch_price = m5.c[0];
      this.change(k.start + MIN);
    }
    // a closed minute is as of its end; one still forming as of when it was pushed
    this.stamp(k.closed ? k.start + MIN : (k.ts || k.start));
    return ['var.t_price', 'var.price'].concat(moved ? ['var.venues'] : []);
  }

  bar(name, b, k, first) {
    const step = b.step * MIN, ps = Math.floor(k.start / step) * step;
    if (name === 'm5' && Number.isFinite(first) && ps >= first + 7 * 24 * 60 * MIN) return;
    if (name === 'm1' && Number.isFinite(first) && ps >= first + 24 * 60 * MIN) return;
    const n = b.ts.length, last = n ? Date.parse(b.ts[n - 1]) : -Infinity;
    let fm = this.forming.get(name);
    if (ps > last) {
      const seed = this.seed(ps, name);
      b.ts.push(iso(ps)); b.o.push(seed ? seed.o : k.o); b.h.push(seed ? Math.max(seed.h, k.h) : k.h); b.l.push(seed ? Math.min(seed.l, k.l) : k.l);
      b.c.push(k.c); b.v.push(0);
      if (Array.isArray(b.n)) b.n.push(0);
      fm = { start: ps, base: seed ? seed.v : 0, minutes: new Map() };
      this.forming.set(name, fm);
    } else if (!fm || fm.start !== ps) return;
    const i = b.ts.length - 1;
    b.h[i] = Math.max(b.h[i], k.h); b.l[i] = Math.min(b.l[i], k.l); b.c[i] = k.c;
    fm.minutes.set(k.start, k.v);
    b.v[i] = r2(fm.base + [...fm.minutes.values()].reduce((a, v) => a + v, 0));
  }

  seed(ps, name) {
    const fine = name === 'h1' && this.f.candles.m5, asOf = Date.parse(this.f.as_of);
    if (!fine || ps >= asOf) return null;
    const ix = fine.ts.map((t, i) => i).filter(i => Date.parse(fine.ts[i]) >= ps && Date.parse(fine.ts[i]) < asOf);
    if (!ix.length) return null;
    return { o: fine.o[ix[0]], h: Math.max(...ix.map(i => fine.h[i])), l: Math.min(...ix.map(i => fine.l[i])), v: ix.reduce((a, i) => a + fine.v[i], 0) };
  }

  closeAt(t) {
    let best = null;
    Object.values(this.f.candles || {}).forEach(b => b.ts.forEach((s, i) => {
      const close = Date.parse(s) + b.step * MIN;
      if (close <= t && (!best || close > best.t)) best = { t: close, c: b.c[i] };
    }));
    return best && best.c;
  }

  /** One transfer of the token: { ts, from, to, tokens, cls?, tx? }. Applied as the reader applies it. */
  transfer(e) {
    const from = lc(e.from), to = lc(e.to), amt = +e.tokens, f = this.f;
    if (!(amt > 0)) return [];
    this.stamp(Date.parse(e.ts));
    // the relay's ledger keeps every token figure (applyLg): a transfer only adds a claim to Latest claims
    if (this.lgOn) {
      const dist = this.dist || lc(f.token && f.token.distributor), ex = this.exclude || new Set(((f.chain && f.chain.exclude) || []).map(lc));
      if (dist && from === dist && !ex.has(to)) { f.claims_latest = [{ ts: e.ts, tokens: r2(amt), wallet: to, tx: e.tx || null }].concat(f.claims_latest || []).slice(0, 5); return ['var.claimed']; }
      return [];
    }
    const ids = new Set();
    if (this.R) {
      const isClaim = from === this.dist && !this.exclude.has(to);
      // rule (b): an address that forwards tokens to an exchange's own address is that exchange's deposit address from now
      // on, and what recipients sent it so far counts as sent to an exchange (a reclassification is an event like any other)
      if (this.published.has(to) && !this.exchange.has(from) && this.pending.has(from)) this.learnDeposit(from, ids);
      const keys = [...new Set([this.key(from), this.key(to)])], before = keys.map(k => { const v = this.st.get(k); return v && v[0] > 0 ? contrib(v) : null; });
      const wasV = keys.map(k => { const v = this.st.get(k); return v ? v[0] : 0; });
      const was = keys.map(k => { const v = this.st.get(k); return v ? v[0] : 0; });
      if (isClaim) {
        const v = this.state(to);
        v[0] += amt;
        this.claimedTotal += amt;
        this.size(was[keys.indexOf(this.key(to))], v[0]);
      } else {
        const s = this.state(from), cls = e.cls != null ? (typeof e.cls === 'number' ? CLS[e.cls] : e.cls) : this.classify(from, to);
        s[2] += amt;
        if (cls === 'locked') s[3] += amt; else if (cls === 'exchange') s[4] += amt; else if (cls === 'pool') s[5] += amt;
        if (s[0] > 0) {
          // a recipient's tokens to an exchange or a DEX pool: the 24 hours of `To exchanges and DEXs`
          if (cls === 'exchange' || cls === 'pool') { this.toVenues(e.ts, amt); ids.add('var.t_venues'); }
          // to an address no list names: kept by destination, for rule (b)
          else if (cls === 'elsewhere' && this.published.size) { const q = this.pending.get(to) || []; q.push([this.key(from), amt]); this.pending.set(to, q); }
        }
        if (from !== this.dist) this.state(to)[1] += amt;
      }
      // a launch read from zero (launch.js `named`): the tokens the distributor receives are the distribution's size
      if (to === this.dist && f.genesis && f.genesis.counting) { f.genesis.tokens = r2(f.genesis.tokens + amt); this.write(); ['var.t_claimed', 'var.claimed', 'var.bands'].forEach(x => ids.add(x)); }
      let moved = false;
      keys.forEach((k, j) => {
        const v = this.st.get(k), now = v && v[0] > 0 ? contrib(v) : null;
        if (!before[j] && !now) return;
        for (let i = 0; i < 5; i++) this.tot[i] += (now ? now[i] : 0) - (before[j] ? before[j][i] : 0);
        this.reband(wasV[j], before[j], v ? v[0] : 0, now);
        moved = true;
      });
      // the exits and each band's still held move with every recipient's holding (the exited tile was never redrawn: fixed
      // 4 Dec 2026, found by watching the day-one preview)
      if (isClaim) { this.claimRow(e, to, amt); ['var.t_claimed', 'var.t_held', 'var.t_exited', 'var.claimed', 'var.where', 'var.bands'].forEach(x => ids.add(x)); }
      if (moved) { this.write(); ['var.t_held', 'var.t_exited', 'var.claimed', 'var.where', 'var.bands'].forEach(x => ids.add(x)); }
      if (this.topRows([from, to], isClaim ? to : null, amt)) ids.add('var.top');
    } else if (from === lc(f.token && f.token.distributor) && !((f.chain && f.chain.exclude) || []).map(lc).includes(to)) {
      // without the recipients file only claims are known: the claimed figures move, still held waits for the next base
      this.claims({ tokens: amt, rows: [{ ts: e.ts, tokens: amt, wallet: to, tx: e.tx }] }).forEach(x => ids.add(x));
    }
    if (e.burn === true || to === lc((this.R && this.R.burn) || (f.chain && f.chain.burn))) this.burns({ tokens: amt, rows: [{ ts: e.ts, tokens: amt, tx: e.tx }] }).forEach(x => ids.add(x));
    return [...ids];
  }

  // one recipient's contribution leaves its band (and the exited count) and its new one joins: still held per band
  reband(oldClaim, oldC, newClaim, newC) {
    if (oldC && oldClaim > 0) { this.bandHeld[this.band(oldClaim)] -= oldC[0] + oldC[1]; if (oldC[0] + oldC[1] < 0.001 * oldClaim) this.exitedN--; }
    if (newC && newClaim > 0) { this.bandHeld[this.band(newClaim)] += newC[0] + newC[1]; if (newC[0] + newC[1] < 0.001 * newClaim) this.exitedN++; }
  }

  /** Rule (b): `addr` forwarded to an exchange's own address. What recipients sent it moves from elsewhere to exchange. */
  learnDeposit(addr, ids) {
    this.exchange.add(addr);
    for (const [k, amt] of this.pending.get(addr) || []) {
      const v = this.st.get(k);
      if (!v) continue;
      const b = v[0] > 0 ? contrib(v) : null;
      v[4] += amt;
      const a = v[0] > 0 ? contrib(v) : null;
      if (b || a) for (let i = 0; i < 5; i++) this.tot[i] += (a ? a[i] : 0) - (b ? b[i] : 0);
    }
    this.pending.delete(addr);
    this.write();
    ['var.where', 'var.top'].forEach(x => ids.add(x));
  }

  /** A recipient's tokens to an exchange or a DEX pool at `ts`: its minute of the 24 hours, minutes before them dropped. */
  toVenues(ts, amt) {
    const t = Date.parse(ts), m = Math.floor(t / MIN) * MIN / 1000;
    this.vmin.set(m, (this.vmin.get(m) || 0) + amt);
    this.venuesAt(t);
  }

  venuesAt(t) {
    const g = this.f.genesis;
    if (!g) return;
    const edge = Math.floor(t / MIN) * MIN / 1000 - 1440 * 60;
    let sum = 0;
    for (const [k, v] of this.vmin) { if (k <= edge) this.vmin.delete(k); else sum += v; }
    g.to_venues_24h = r2(sum);
    g.to_venues_share = this.claimedTotal ? sum / this.claimedTotal : 0;
  }

  // a claim moves the allocation sizes: the band it leaves and the band it joins, and the median
  size(old, now) {
    const b = this.f.bands;
    if (!b) return;
    const band = x => { let i = 0; while (i + 1 < this.edges.length && x >= this.edges[i + 1]) i++; return i; };
    if (old > 0) {
      const i = band(old); b.rows[i].recipients--; b.rows[i].tokens = r2(b.rows[i].tokens - old);
      const at = lowerBound(this.sizes, old); if (this.sizes[at] === old) this.sizes.splice(at, 1);
    } else this.count++;
    const j = band(now); b.rows[j].recipients++; b.rows[j].tokens = r2(b.rows[j].tokens + now);
    this.sizes.splice(lowerBound(this.sizes, now), 0, now);
    const g = this.f.genesis, n = this.sizes.length;
    b.rows.forEach(r => { r.share = g.tokens ? r.tokens / g.tokens : 0; });
    const med = n ? (n % 2 ? this.sizes[(n - 1) / 2] : (this.sizes[n / 2 - 1] + this.sizes[n / 2]) / 2) : null;
    b.median = med == null ? null : r2(med); g.median = b.median;
  }

  claimRow(e, to, amt) {
    const f = this.f;
    this.seen.add(to);
    f.claims_latest = [{ ts: e.ts, tokens: r2(amt), wallet: to, tx: e.tx || null }].concat(f.claims_latest || []).slice(0, 5);
  }

  // the genesis figures, the split of where claimed tokens are, and the hourly lines' last points, from the running sums
  write() {
    const f = this.f, g = f.genesis, held = this.tot[0] + this.tot[1];
    if (this.lgOn) return;
    {
    g.claimed = r2(this.claimedTotal); g.share = g.tokens ? this.claimedTotal / g.tokens : 0; g.recipients = this.count;
    }
    g.held = r2(held); g.held_share = this.claimedTotal ? held / this.claimedTotal : null;
    if (f.did && f.did.rows) f.did.rows.forEach((r, i) => { r.tokens = r2(this.tot[i]); r.share = this.claimedTotal ? this.tot[i] / this.claimedTotal : 0; });
    if (f.did) f.did.at = this.at || f.did.at;
    if (f.bands && f.bands.rows && this.bandHeld) f.bands.rows.forEach((r, i) => { r.held_share = r.tokens ? this.bandHeld[i] / r.tokens : null; });
    if (this.bandHeld) { g.exited = this.exitedN; g.exited_share = this.count ? this.exitedN / this.count : 0; }
    if (this.vmin) this.venuesAt(Date.parse(this.at || f.as_of));
    this.hourly({ claimed_share: g.share, held_share: g.tokens ? held / g.tokens : null });
  }

  hourly(vals) {
    const hr = this.f.hourly, at = this.at || this.f.as_of, hh = hourOf(at), n = hr.ts.length;
    if (!n || hh > hr.ts[n - 1]) {
      hr.ts.push(hh);
      // a level carries on into the new hour; a flow (an hour's own amount) starts empty
      Object.keys(hr).forEach(k => { if (k !== 'ts') hr[k].push(k in vals ? vals[k] : FLOWS.has(k) ? null : hr[k][hr[k].length - 1] ?? null); });
    } else Object.entries(vals).forEach(([k, v]) => { if (hr[k] && v != null) hr[k][n - 1] = v; });
  }

  // the largest recipients: a claim that enters them, and the rows of the wallets a transfer touched
  topRows(addrs, claimant, amt) {
    const f = this.f, g = f.genesis;
    let changed = false;
    if (claimant) {
      const v = this.st.get(this.key(claimant));
      const min = f.top.length >= 100 ? f.top[f.top.length - 1].tokens : 0;
      if (!this.top.has(claimant) && v && v[0] > min) {
        // a recipient who enters the largest by claiming held none of it 24 hours ago
        const row = { address: claimant, held_24h: 0, claimed_24h: 0 };
        f.top.push(row); this.top.set(claimant, row);
        changed = true;
      }
    }
    for (const a of new Set(addrs.map(lc))) {
      const row = this.top.get(a), v = row && this.st.get(this.key(a));
      if (!row || !v) continue;
      const c = contrib(v), still = c[0] + c[1];
      // `24h`: what the recipient moved in or out, the claim left out (the holding and the claim against the base's 24 hours before)
      if (Number.isFinite(row.held_24h)) row.change_24h = r2((still - row.held_24h) - (v[0] - (row.claimed_24h || 0)));
      Object.assign(row, { tokens: r2(v[0]), held: r2(still), share: g.tokens ? v[0] / g.tokens : 0, exited: still < 0.001 * v[0],
        where: { held: v[0] ? c[0] / v[0] : 0, locked: v[0] ? c[1] / v[0] : 0, exchange: v[0] ? c[2] / v[0] : 0, pool: v[0] ? c[3] / v[0] : 0, elsewhere: v[0] ? c[4] / v[0] : 0 } });
      changed = true;
    }
    if (changed) {
      f.top.sort((x, y) => y.tokens - x.tokens);
      while (f.top.length > 100) this.top.delete(lc(f.top.pop().address));
    }
    return changed;
  }

  /** Claims without the recipients file: { tokens, count?, rows } newest first. */
  claims(batch) {
    const f = this.f, g = f.genesis;
    // without the recipients file: the claimed figures are the relay ledger's while it runs; Latest claims still moves
    if (this.lgOn && batch && batch.rows) { f.claims_latest = batch.rows.concat(f.claims_latest || []).slice(0, 5); return ['var.claimed']; }
    if (!batch || !(batch.tokens > 0) || !g || !g.tokens) return [];
    g.claimed = r2(g.claimed + batch.tokens);
    g.share = g.claimed / g.tokens;
    const fresh = (batch.rows || []).filter(r => !this.seen.has(lc(r.wallet)));
    fresh.forEach(r => this.seen.add(lc(r.wallet)));
    g.recipients += Number.isFinite(batch.count) ? batch.count : fresh.length;
    this.stamp(Date.parse((batch.rows && batch.rows[0] && batch.rows[0].ts) || f.as_of));
    this.hourly({ claimed_share: g.share });
    f.claims_latest = (batch.rows || []).concat(f.claims_latest || []).slice(0, 5);
    return ['var.t_claimed', 'var.claimed'];
  }

  /** Burns: { tokens, rows: [{ ts, tokens, tx }] newest first }, valued at the price of the moment. */
  burns(batch) {
    const f = this.f, b = f.burn, d = f.daily;
    if (!batch || !(batch.tokens > 0) || !b || this.lgOn) return [];
    const supply = (f.token && f.token.supply) || 0, price = (f.market && f.market.price) || 0;
    b.tokens = r2(b.tokens + batch.tokens);
    b.usd = r2(b.usd + batch.tokens * price);
    if (supply) b.share = b.tokens / supply;
    b.list = (batch.rows || []).concat(b.list || []);
    b.transfers = b.list.length;
    (batch.rows || []).forEach(r => {
      const day = r.ts.slice(0, 10);
      let i = d.dates.indexOf(day);
      // a new day: every column gains it (burns start at zero, the other flows empty, levels carry on)
      if (i < 0) { d.dates.push(day); Object.keys(d).forEach(k => { if (k !== 'dates' && Array.isArray(d[k])) d[k].push(k === 'burned' || k === 'burned_usd' ? 0 : FLOWS.has(k) ? null : d[k][d[k].length - 1] ?? null); }); i = d.dates.length - 1; }
      d.burned[i] = r2(d.burned[i] + r.tokens);
      d.burned_usd[i] = r2(d.burned_usd[i] + r.tokens * price);
    });
    const end = Date.parse((batch.rows && batch.rows[0] && batch.rows[0].ts) || f.as_of);
    const since = days => b.list.filter(r => end - Date.parse(r.ts) <= days * 864e5).reduce((a, r) => a + r.tokens, 0);
    b.last_24h = since(1); b.per_hour = since(1) / 24; b.per_day = since(7) / 7;
    const ev = f.events || (f.events = []), first = b.list[b.list.length - 1];
    if (first && !ev.some(e => e.label === 'First burn')) ev.push({ ts: first.ts.slice(0, 16) + 'Z', label: 'First burn', on: 'price' });
    this.stamp(end);
    return ['var.burn', 'var.burn_days', 'var.price'];
  }

  /** The relay's ledger (relay4, spec 48): `lg`, the token's figures in the base file's own shapes, whole or merged by
   *  part by the reader. While it runs it is the only source of every token figure: the page's own token ledger
   *  (transfer's token half, tier two) applies nothing. A part the relay sends as null (a launch fact it needs is
   *  missing) is missing data on the page: its cards are hidden by their own rule, never shown as zero. */
  applyLg(lg) {
    const f = this.f;
    if (!lg || typeof lg !== 'object') return [];
    this.lgOn = true;
    this.lgLast = lg;
    const ids = new Set(), copy = o => (o ? JSON.parse(JSON.stringify(o)) : null);
    if ('genesis' in lg) {
      f.genesis = copy(lg.genesis);
      ['var.t_claimed', 'var.t_held', 'var.t_venues', 'var.t_exited', 'var.claimed', 'var.bands'].forEach(x => ids.add(x));
    }
    if ('did' in lg) { f.did = copy(lg.did); ids.add('var.where'); }
    if ('bands' in lg) { f.bands = copy(lg.bands); ids.add('var.bands'); }
    if ('holders' in lg) {
      // its count, bands, changes and largest wallets; the largest holders' list comes with `lgl`
      const top = f.holders && f.holders.top;
      f.holders = lg.holders ? { ...copy(lg.holders), ...(top && !lg.holders.top ? { top } : {}) } : null;
      ['var.t_holders', 'var.t_wallets', 'var.holder_bands', 'var.holders_top'].forEach(x => ids.add(x));
    }
    if ('burn' in lg) {
      f.burn = lg.burn ? { ...copy(lg.burn), list: (lg.burn.list || []).map(r => ({ ...r })) } : null;
      if (f.burn) this.burnDays();
      ['var.burn', 'var.burn_days', 'var.price'].forEach(x => ids.add(x));
    }
    if (lg.ts) this.stamp(Date.parse(lg.ts));
    return [...ids];
  }

  /** The relay's two lists (`lgl`): the largest recipients (the base's `top`) and the largest holders (`holders.top`). */
  applyLgl(lgl) {
    const f = this.f;
    if (!lgl || typeof lgl !== 'object') return [];
    this.lglLast = lgl;
    const ids = [];
    if ('recipients' in lgl) { f.top = lgl.recipients ? lgl.recipients.map(r => JSON.parse(JSON.stringify(r))) : null; ids.push('var.top'); }
    if ('holders' in lgl) {
      if (lgl.holders) f.holders = { ...(f.holders || {}), top: lgl.holders.map(r => ({ ...r })) };
      else if (f.holders) f.holders.top = null;
      ids.push('var.holders_top');
    }
    return ids;
  }

  /** The relay's hourly series (`lgs`: ts, claimed_share, held_share, holders, joined, left), put in place by hour in the
   *  page's own hourly block (its market line stays), and each day's from its hours (the count at its last hour, the
   *  sums of joined and left). */
  applyLgs(lgs) {
    const f = this.f, hr = f.hourly;
    if (!lgs || !Array.isArray(lgs.ts) || !hr || !Array.isArray(hr.ts)) return [];
    this.lgsLast = lgs;
    const keys = ['claimed_share', 'held_share', 'holders', 'joined', 'left'];
    for (const k of keys) if (!Array.isArray(hr[k])) hr[k] = hr.ts.map(() => null);
    lgs.ts.forEach((h, n) => {
      let i = hr.ts.indexOf(h);
      if (i < 0) {
        hr.ts.push(h);
        Object.keys(hr).forEach(k => { if (k !== 'ts' && Array.isArray(hr[k])) hr[k].push(FLOWS.has(k) ? null : hr[k][hr[k].length - 1] ?? null); });
        i = hr.ts.length - 1;
      }
      for (const k of keys) if (Array.isArray(lgs[k])) hr[k][i] = lgs[k][n] ?? null;
    });
    const d = f.daily;
    if (d && Array.isArray(d.dates)) {
      for (const k of ['holders', 'joined', 'left']) if (!Array.isArray(d[k]) || d[k].length !== d.dates.length) d[k] = d.dates.map(() => null);
      d.dates.forEach((day, j) => {
        const ix = hr.ts.map((h, i) => (h.slice(0, 10) === day ? i : -1)).filter(i => i >= 0);
        if (!ix.length) return;
        const last = ix.filter(i => hr.holders[i] != null).pop();
        d.holders[j] = last != null ? hr.holders[last] : null;
        for (const k of ['joined', 'left']) d[k][j] = ix.some(i => hr[k][i] != null) ? ix.reduce((a, i) => a + (hr[k][i] || 0), 0) : null;
      });
    }
    return ['var.claimed', 'var.holders'];
  }

  /** The burn chart's days and the price chart's first burn from the relay's burn list (the latest 100, newest first):
   *  each day the list holds whole (every burn when it holds them all, else the days after its oldest) is its sum. */
  burnDays() {
    const f = this.f, b = f.burn, d = f.daily, list = b.list || [];
    if (!d || !Array.isArray(d.dates) || !list.length) return;
    const whole = !(b.transfers > list.length), oldest = list[list.length - 1].ts.slice(0, 10), sums = new Map();
    for (const r of list) sums.set(r.ts.slice(0, 10), (sums.get(r.ts.slice(0, 10)) || 0) + r.tokens);
    for (const day of sums.keys()) if (!d.dates.includes(day)) {
      d.dates.push(day);
      Object.keys(d).forEach(k => { if (k !== 'dates' && Array.isArray(d[k])) d[k].push(k === 'burned' || k === 'burned_usd' ? 0 : FLOWS.has(k) ? null : d[k][d[k].length - 1] ?? null); });
    }
    const order = d.dates.map((x, i) => [x, i]).sort((a, z) => (a[0] < z[0] ? -1 : 1));
    if (order.some(([, i], k) => i !== k)) Object.keys(d).forEach(k => { if (Array.isArray(d[k])) d[k] = order.map(([, i]) => d[k][i]); });
    if (!Array.isArray(d.burned)) d.burned = d.dates.map(() => 0);
    d.dates.forEach((day, i) => { if (whole || day > oldest) d.burned[i] = r2(sums.get(day) || 0); });
    const ev = f.events || (f.events = []);
    if (whole && !ev.some(e => e.label === 'First burn')) ev.push({ ts: list[list.length - 1].ts.slice(0, 16) + 'Z', label: 'First burn', on: 'price' });
  }

  /** A transfer of USDC into the Protocol Treasury: { ts, usd, tx, block }. It adds to its minute of the 24-hour figure,
   *  to today's total and today's bar, and to its transaction in the latest list (a settlement transaction carries one
   *  transfer per pool: a row is a transaction). */
  treasuryIn(e) {
    const T = this.f.treasury;
    if (!T || !(e.usd > 0)) return [];
    this.tref();
    this.tLive += e.usd;
    const t = Math.floor(Date.parse(e.ts) / 1000);
    this.treasuryAt(t);
    const m = Math.floor(t / 60) * 60;
    this.tmin.set(m, (this.tmin.get(m) || 0) + e.usd);
    T.inflow_24h = this.tsum + e.usd; this.tsum = T.inflow_24h;
    if (Number.isFinite(T.prev_24h) && T.prev_24h > 0) T.change_24h = T.inflow_24h / T.prev_24h - 1;
    this.today(this.tday + e.usd);
    if (Number.isFinite(this.launchAt)) this.sinceAt(this.launchAt);
    const top = (T.latest || [])[0];
    if (top && e.tx && top.tx === e.tx) top.usd += e.usd;
    else T.latest = [{ ts: e.ts, usd: e.usd, tx: e.tx || null }].concat(T.latest || []).slice(0, 5);
    if (Number.isFinite(e.block)) T.block = Math.max(T.block || 0, e.block);
    return BURN_CARDS;
  }

  /** Today's money for buyback and burn: one value, written in one place, that the card's figure beside its headline,
   *  its chart's last bar and the first row of the days card all read (`treasury.today`, today's `treasury_daily`). */
  today(v) {
    // the running total is kept exact; what the cards read is that total to the cent, one value in both places
    const T = this.f.treasury, d = this.f.treasury_daily, x = r2(v);
    this.tday = v;
    T.today = x;
    if (d && d.dates[d.dates.length - 1] === T.day) d.inflow[d.inflow.length - 1] = x;
  }

  /** The treasury base in hand: a new one (a base taken, a newer treasury after a gap) brings its own figure since launch
   *  (`since`, `since_launch`, as of its block) and the payments after it start again from zero. */
  tref() {
    const T = this.f.treasury;
    if (T && T !== this.tRef) {
      this.tRef = T;
      this.sinceT = T.since ? Date.parse(T.since) : NaN;
      this.sinceBase = Number.isFinite(this.sinceT) && Number.isFinite(T.since_launch) ? T.since_launch : NaN;
      this.tLive = 0;
    }
    return T;
  }

  /** Since launch (spec 42): the treasury's money from the launch moment on its own clock (`ms`) to now: the minutes of
   *  the 48 hours exactly, and before them whole hours from the first hour after the launch moment (so never more than the
   *  days that hold it). A preview's launch moment is now less the time its market clock has run since the first trade. */
  sinceAt(ms) {
    const T = this.tref();
    if (!T || !Number.isFinite(ms)) return [];
    this.launchAt = ms;
    // the hourly base's own figure since the real launch (var_treasury.py), and each payment after it: exact at any age
    if (Number.isFinite(this.sinceBase) && Math.abs(ms - this.sinceT) < 120000) {
      const was = T.since_launch;
      T.since_launch = r2(this.sinceBase + this.tLive);
      return was !== T.since_launch ? ['var.t_burn_all'] : [];
    }
    if (!this.tmin) this.treasuryAt(Date.parse(T.as_of) / 1000);
    // the minutes from the launch's minute on, and the whole hours before them from the launch's next hour on (the
    // hours hold only what came before the minutes: nothing is counted twice)
    const t = Math.ceil(ms / 1000 / 60) * 60, h0 = Math.ceil(ms / 1000 / 3600) * 3600;
    let sum = 0;
    for (const [k, v] of this.tmin) if (k >= t) sum += v;
    for (const [h, v] of this.thours) if (h >= h0) sum += v;
    const was = T.since_launch;
    T.since_launch = r2(sum);
    return was !== T.since_launch ? ['var.t_burn_all'] : [];
  }

  /** USDC the treasury sent: { ts, usd, tx, to }. A transfer out, listed as such; buyback and burn spend (today's spend
   *  bar) only where the token file names the recipient as where buys happen (`buy_to`). */
  treasuryOut(e) {
    const T = this.f.treasury;
    if (!T || !(e.usd > 0)) return [];
    T.outs = [{ ts: e.ts, usd: e.usd, tx: e.tx || null, to: lc(e.to) }].concat(T.outs || []).slice(0, 5);
    const d = this.f.treasury_daily, buy = new Set((T.buy_to || []).map(lc));
    if (!d || !buy.has(lc(e.to))) return [];
    this.treasuryAt(Math.floor(Date.parse(e.ts) / 1000));
    if (!d.spend) d.spend = d.dates.map(() => null);
    const i = d.dates.length - 1;
    d.spend[i] = r2((d.spend[i] || 0) + e.usd);
    return ['var.burn', 'var.burn_days'];
  }

  /** The treasury's clock at unix time t (a transfer's block, or the head block a poll read): minutes before the 24 hours
   *  to it drop out of the 24-hour figure; a new UTC day starts today's total and bar at zero. */
  treasuryAt(t) {
    const T = this.f.treasury;
    if (!T || !Number.isFinite(t)) return [];
    if (!this.tmin) {
      this.tmin = new Map((T.minutes || []).map(([m, v]) => [m, v])); this.tsum = T.inflow_24h || 0; this.today(T.today || 0);
      // the hours before the minutes (since launch on a long view); a minute that leaves the 48 hours joins its hour
      this.thours = new Map((T.hours || []).map(([h, v]) => [h, v]));
    }
    const m = Math.floor(t / 60) * 60;
    // the minutes of 48 hours: the 24 hours to now and the 24 before them (the tile's change, spec 42)
    let sum = 0, prev = 0;
    for (const [k, v] of this.tmin) {
      if (k <= m - 2880 * 60) { this.tmin.delete(k); const h = k - k % 3600; this.thours.set(h, (this.thours.get(h) || 0) + v); }
      else if (k <= m - 1440 * 60) prev += v; else sum += v;
    }
    const ids = sum !== this.tsum ? ['var.t_burn24'] : [];
    T.inflow_24h = this.tsum = sum;
    if (T.minutes_48h) { T.prev_24h = prev; T.change_24h = prev > 0 ? sum / prev - 1 : null; }
    const day = isoS(t * 1000).slice(0, 10), d = this.f.treasury_daily;
    if (day > T.day) {
      T.day = day;
      if (d) { d.dates.push(day); d.inflow.push(0); if (d.spend) d.spend.push(null); }
      this.today(0);
      ids.push(...BURN_CARDS);
    }
    if (isoS(t * 1000) > (T.as_of || '')) T.as_of = isoS(t * 1000);
    // a rehearsal's token figures keep their own clock: the treasury's, Variational's real one, runs beside it
    if (!this.f.rehearsal) this.stamp(t * 1000);
    return ids;
  }

  /** Tier two: the holders block as a newer base has it (the browser does not keep it). */
  tier2(snap) {
    const f = this.f;
    if (!snap || !snap.holders || this.lgOn) return [];
    // a snapshot that does not carry the largest wallets' share keeps the last one (it is read with each base)
    f.holders = { ...snap.holders, wallets_top: snap.holders.wallets_top || (f.holders && f.holders.wallets_top) };
    const hr = f.hourly;
    if (snap.hourly && hr.holders) hr.ts.forEach((h, i) => { if (h in snap.hourly) hr.holders[i] = snap.hourly[h]; else if (i && hr.holders[i] == null) hr.holders[i] = hr.holders[i - 1]; });
    // joined and left per hour (spec 42 item 12), and each day's from its hours: the count at its last hour, the sums
    for (const k of ['joined', 'left']) if (snap[k] && hr.ts) { if (!hr[k]) hr[k] = hr.ts.map(() => null); hr.ts.forEach((h, i) => { if (h in snap[k]) hr[k][i] = snap[k][h]; }); }
    const d = f.daily;
    if (d && Array.isArray(d.dates) && hr.ts && hr.holders) {
      for (const k of ['holders', 'joined', 'left']) if (!Array.isArray(d[k]) || d[k].length !== d.dates.length) d[k] = d.dates.map(() => null);
      d.dates.forEach((day, j) => {
        const ix = hr.ts.map((h, i) => (h.slice(0, 10) === day ? i : -1)).filter(i => i >= 0);
        if (!ix.length) return;
        const last = ix.filter(i => hr.holders[i] != null).pop();
        if (last != null) d.holders[j] = hr.holders[last];
        for (const k of ['joined', 'left']) if (hr[k] && ix.some(i => hr[k][i] != null)) d[k][j] = ix.reduce((a, i) => a + (hr[k][i] || 0), 0);
      });
    }
    return ['var.holders', 'var.holder_bands', 'var.holders_top', 'var.t_holders', 'var.t_wallets'];
  }

  stamp(ms) { if (Number.isFinite(ms) && (!this.at || ms > Date.parse(this.at))) { this.at = isoS(ms); this.f.live_at = this.at; } }
}

/** Each exchange's figures as the volume by exchange table reads them: [{exchange, pair, price, volume_24h, share}],
 *  the venues heard from with a volume, largest first. */
// a venue's pair: the token's symbol over the venue's quote (`HYPE/KRW` at Upbit, `HYPE/USDC` at Hyperliquid's `@107`)
export const pairOf = (v, base = null) => {
  const b = base || baseOf(v && v.symbol);
  return b && v && v.quote ? `${b}/${v.quote}` : b || '';
};
export function byExchange(venues, ref = null, refPrice = null, base = null) {
  const rows = Object.entries(venues || {}).filter(([, v]) => v && (v.fresh !== false) && Number.isFinite(v.volume_24h_usd) && v.volume_24h_usd > 0)
    .map(([k, v]) => ({ exchange: VENUE_NAME[v.venue] || v.venue, pair: v.pair || pairOf(v, base), price: k === ref && Number.isFinite(refPrice) ? refPrice : v.price_usd, volume_24h: v.volume_24h_usd, ...(k === ref ? { ref: true } : {}) }))
    .sort((a, b) => b.volume_24h - a.volume_24h);
  const sum = rows.reduce((a, r) => a + r.volume_24h, 0);
  rows.forEach(r => { r.share = sum ? r.volume_24h / sum : 0; });
  return rows;
}

/** What of a recipient's claim is where, as the reader computes it: [held, locked, exchange, pool, elsewhere].
 *  Tokens a recipient received from elsewhere leave first; what is left of the claim is held. */
export function contrib(v) {
  const [claimed, inn = 0, sent = 0, locked = 0, ex = 0, pool = 0] = v;
  if (!(claimed > 0)) return [0, 0, 0, 0, 0];
  const moved = Math.min(claimed, Math.max(0, sent - inn));
  const lk = sent > 0 ? moved * locked / sent : 0, rest = moved - lk, out = sent - locked;
  return [claimed - moved, lk, out > 0 ? rest * ex / out : 0, out > 0 ? rest * pool / out : 0, out > 0 ? rest * (out - ex - pool) / out : 0];
}
function lowerBound(a, x) { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; } return lo; }

// ---------- the sources ----------
// The venue: a WebSocket on its first host, the second when the first drops; retried quietly with a growing pause
// The replay: a recorded launch, a market minute a second; each minute's transfers at their own second within it,
// tier two every ten market minutes
/** One recorded minute: the venue's ticker and candle, then its transfers in order (`when(offset ms, fn)` schedules). */
export function playMinute(doc, r, sink, when = (ms, fn) => fn()) {
  const F = doc.fields, at = name => F.indexOf(name), start = Date.parse(r[at('minute')]), speed = doc.speed || 60;
  // the minute's transfers at their own seconds, then the minute's close as it ends: the clock runs second by second
  for (const x of r[at('transfers')] || []) {
    const e = { ts: isoS(start + x[0] * 1000), from: doc.addrs[x[1]], to: doc.addrs[x[2]], tokens: x[3], cls: x[4], tx: x[5] || null };
    when(x[0] * 1000 / speed, () => sink.transfer(e));
  }
  if (r[at('close')] != null) {
    when(59 * 1000 / speed, () => {
      sink.ticker({ price: r[at('close')], turnover: r[at('volume_24h')], ts: start + MIN - 1000 });
      sink.kline({ start, o: r[at('open')], h: r[at('high')], l: r[at('low')], c: r[at('close')], v: r[at('volume')], closed: true });
      if (at('net') >= 0 && r[at('net')] != null && sink.net) sink.net(start, r[at('net')]);
    });
  }
  return start;
}

function replaySource(doc, sink) {
  const tier2 = (doc.tier2 || []).slice(), minute = doc.fields.indexOf('minute');
  const steps = (doc.launch || []).slice();
  let i = 0, timer = 0, based = !doc.base_at;
  const pending = new Set();
  const when = (ms, fn) => { const t = setTimeout(() => { pending.delete(t); fn(); }, ms); pending.add(t); };
  const tick = () => {
    const r = doc.minutes[i++];
    if (!r) { clearInterval(timer); sink.down('replay'); return; }
    const t = Date.parse(r[minute]);
    sink.clock(t);
    // a dry run of the launch (`?start=launch`): the launch file as it would be re-read, and the first base's arrival
    while (steps.length && dueSteps([steps[0]], t).length) sink.launch(steps.shift().doc);
    if (!based && Date.parse(doc.base_at) <= t) { based = true; sink.base(null); }
    while (tier2.length && Date.parse(tier2[0].at) <= t) sink.tier2(tier2.shift());
    playMinute(doc, r, sink, when);
    sink.up('replay');
  };
  timer = setInterval(tick, 60000 / (doc.speed || 60));
  tick();
  return { stop() { clearInterval(timer); pending.forEach(clearTimeout); } };
}

// Tier two in production: a newer base on a short timer; only the holders block is taken from it
function baseWatch(reread, sink, every = 60000) {
  if (!reread) return null;
  const timer = setInterval(async () => {
    const next = await reread();
    if (!next || !next.token) return;
    // the first base takes over a seed; after a `gap` a newer base takes over whatever the page holds
    if (sink.seeded()) { sink.base(next); return; }
    if (sink.gapped()) { sink.base(next, true); return; }
    const byHour = k => next.hourly && next.hourly[k] && Object.fromEntries(next.hourly.ts.map((h, i) => [h, next.hourly[k][i]]));
    sink.tier2({ holders: next.holders, hourly: byHour('holders'), joined: byHour('joined'), left: byHour('left') });
  }, every);
  return { stop() { clearInterval(timer); } };
}

// The launch file read again on a short timer (every 30 s; every 10 s from ten minutes before its time to an hour after)
function launchWatch(reread, sink) {
  if (!reread) return null;
  let timer = 0, dead = false;
  const next = () => { if (dead) return; const at = sink.launchAt(), near = Number.isFinite(at) && Date.now() > at - 600000 && Date.now() < at + 3600000; timer = setTimeout(go, near ? 10000 : 30000); };
  const go = async () => { const doc = await reread().catch(() => null); if (doc && !dead) sink.launch(doc); next(); };
  next();
  return { stop() { dead = true; clearTimeout(timer); } };
}

/** The base's place on the relay's stream: the chain and treasury positions it ends on (`place`, else its blocks, whole)
 *  and the start of its last closed minute. A seed has none for the chain (the relay sends what it holds). */
export function placeOf(doc) {
  if (!doc) return {};
  if (doc.place) return doc.place;
  const c = doc.chain && Number.isFinite(doc.chain.block) ? (Number.isFinite(doc.chain.index) ? `${doc.chain.block}.${doc.chain.index}` : doc.chain.block) : null;
  const t = doc.treasury && Number.isFinite(doc.treasury.block) ? doc.treasury.block : null;
  const m1 = doc.candles && doc.candles.m1, last = m1 && m1.ts && m1.ts.length ? Date.parse(m1.ts[m1.ts.length - 1]) : NaN;
  const bar = Number.isFinite(last) ? last : doc.as_of && !doc.seed ? Math.floor(Date.parse(doc.as_of) / MIN) * MIN - MIN : NaN;
  return { chain: doc.seed ? null : c, treasury: t, bar: Number.isFinite(bar) ? bar : undefined };
}

/** The relay's launch facts as the launch file names them (site/js/launch.js readLaunch): its chain is a name and its
 *  burn a list. Null when they hold no time and no venue. */
export function relayLaunch(f) {
  if (!f || typeof f !== 'object') return null;
  const EXPLORER = { ethereum: 'https://etherscan.io', arbitrum: 'https://arbiscan.io', base: 'https://basescan.org', optimism: 'https://optimistic.etherscan.io', bsc: 'https://bscscan.com', hyperevm: 'https://hyperevmscan.io' };
  const out = { at: f.at, venues: f.venues || [] };
  if (f.token && f.chain) {
    out.token = f.token; out.chain = { name: f.chain, explorer: EXPLORER[f.chain] || null, rpc: [], decimals: Number.isInteger(f.decimals) ? f.decimals : null };
  }
  if (f.distributor) out.distributor = f.distributor;
  const burn = [].concat(f.burn || []).find(x => x && !/^0x0{40}$/.test(x));
  if (burn) out.burn = burn;
  if (Number.isInteger(f.from_block)) out.from_block = f.from_block;
  if (f.from_time) out.from_time = f.from_time;
  return readLaunch(out);
}

/** Start the page's live tier on the file the cards read (`file`: a base, or a seed made from the launch facts). `relay`
 *  {stream, state} reads the relay (production, and a preview through a local relay); `replay` plays a recording with no
 *  relay (tests). `redraw(ids)` redraws those cards at most four times a second, `status()` is told when the header
 *  changes. Returns { stop, at, on, stage, file, ledger, sink }.
 *
 *  The launch (specs 33 and 36, launch.js): with no base (`file.token` null) the page starts from a seed and
 *  `onStage(stage, file)` tells it when to show it: 'trading' at the first trade, 'token' when the token cards have
 *  something true to show, 'base' when a base takes over. The facts come from the relay's snapshot (`launch`), and from
 *  the launch file only while the relay cannot be reached. `rereadBase()` reads the base again (a newer one, or the
 *  first): after a `gap`, and in a preview's dry run when its market time reaches the base's arrival (`baseAt`). */
export function start({ file, recipients, replay = null, relay = null, relayOpts = {}, launch = null, redraw, status, reread = null,
  rereadLaunch = null, rereadBase = null, baseAt = null, loadBaseAt = null, recipientsFor = null, onStage = () => {} }) {
  // a base is a file the launch build wrote (`token`); a seed the page made from the launch facts is not one
  const based = !!file.token && !file.seed;
  // a recorded dry run's launch file is the replay's own, as it stood at its first minute
  let L = launch || (replay && replay.launch && replay.launch.length ? readLaunch(replay.launch[0].doc) : null);
  if (!based && !L && !relay) return null;
  let doc = based ? file : seedDoc(L || { at: '2000-01-01T00:00Z', venues: [{ venue: 'bybit', symbol: 'VARUSDT' }] }, { treasury: file.treasury, treasury_daily: file.treasury_daily }, file.rehearsal || null);
  if (!based && !L) doc.unarmed = true;              // no launch facts yet: nothing is shown until they come
  const ledger = new Ledger(doc, based ? recipients : null), up = new Set();
  const state = { on: false, at: null, stage: based ? 'base' : 'before', file: doc, stop() {} };
  const sources = [];
  let pending = new Set(), timer = 0, last = 0, clock = null, held = false, buffer = [], lastTicker = null, lastMarket = null, lastLg = null, lastLgl = null, lastLgs = null, src = null, fallback = null, gapped = false, baseDue = !!baseAt;
  // a preview's dry run reads its base at once (a file that does not change), so it is in hand when its minute comes
  const early = baseAt && loadBaseAt ? loadBaseAt() : null;
  // the token cards wait while their history is read (`held`): nothing partial is drawn
  const TOKEN_CARDS = ['var.t_claimed', 'var.t_held', 'var.claimed', 'var.where', 'var.bands', 'var.top'];
  const flush = () => { timer = 0; last = performance.now(); let ids = [...pending]; pending = new Set(); if (held) ids = ids.filter(x => !TOKEN_CARDS.includes(x)); state.at = ledger.at; redraw(ids); status(); };
  const mark = ids => {
    if (state.stage === 'before') return;
    ids.forEach(x => pending.add(x));
    if (!ids.length || timer) return;
    timer = setTimeout(flush, Math.max(0, 250 - (performance.now() - last)));
  };
  // since launch: the launch moment on the treasury's own clock is now less the market time run since the first trade
  // (production: the first trade itself; a replay's market clock, or a still rehearsal's own time, as of)
  const since = () => {
    if (state.stage === 'before' || !doc.treasury || !doc.market || !doc.market.first_trade) return;
    const ft = Date.parse(doc.market.first_trade), mkt = clock != null ? clock : doc.rehearsal ? Date.parse(doc.as_of) : Date.now();
    if (Number.isFinite(ft) && Number.isFinite(mkt)) mark(ledger.sinceAt(Date.now() - Math.max(0, mkt - ft)));
  };
  // the dry run's base, once its market minute comes and the token trades: read ahead, so it is taken in the same turn
  // as the minute that brings it (before the page paints)
  const dueBase = () => {
    if (!baseDue || state.stage === 'before' || clock == null || Date.parse(baseAt) > clock || !(loadBaseAt || rereadBase)) return;
    baseDue = false;
    (early || (loadBaseAt || rereadBase)()).then(b => takeBase(b));
  };
  const go = (stage, ids = null) => { state.stage = stage; state.file = doc; onStage(stage, doc); if (ids === null) { clearTimeout(timer); timer = 0; pending = new Set(); state.at = ledger.at; redraw(null); status(); } };
  // the token named in the launch facts: from zero where every transfer since its history began is at hand (the relay
  // holds it from that block, or a recording from its start), else the base's to bring
  const learnToken = () => {
    if (based || state.stage === 'before' || !L || !L.token || (doc.token && doc.token.contract)) return;
    const fromMs = L.from_time ? Date.parse(L.from_time) : NaN, now = clock != null ? clock : Date.now();
    const cover = src && src.reader && src.reader.cover ? src.reader.cover.chain : null;
    const whole = relay ? Number.isFinite(cover) && Number.isFinite(L.from_block) && cover <= L.from_block
      : nearHistory(L, fromMs, now) && (!replay || fromMs >= Date.parse(replay.start));
    const rec = named(doc, L, whole);
    if (!rec) return;
    ledger.index(rec);
    held = true;
    const done = () => { held = false; go('token'); };
    buffer.filter(e => !Number.isFinite(fromMs) || Date.parse(e.ts) >= fromMs).forEach(e => ledger.transfer(e));
    buffer = [];
    done();
  };
  // a base read again: a newer one takes over everything (after a `gap`, or the first one), and the stream starts again
  // from its place, so nothing is applied twice and nothing between is lost
  const takeBase = async (given, force = false) => {
    const b = given || (rereadBase ? await rereadBase() : null);
    if (!b || !b.token || (state.stage === 'base' && !force)) return false;
    const rec = replay || relayOpts.previewRecipients ? recipients : recipientsFor ? await recipientsFor(b.live) : null;
    doc = adopt(b, doc);
    ledger.reset(doc, rec);
    held = false; gapped = false; buffer = [];
    if (src) src.restart(placeOf(doc));
    go('base');
    since();
    return true;
  };
  const sink = {
    clock: t => { clock = t; if (state.stage === 'before') { state.at = new Date(t).toISOString().slice(0, 19) + 'Z'; status(); } },
    seeded: () => !based && state.stage !== 'base',
    gapped: () => gapped,
    launchAt: () => (L ? Date.parse(L.at) : NaN),
    // before the first trade a ticker is kept, not shown: the one pushed in the first trade's own minute is applied with it
    ticker: t => { if (state.stage !== 'before') mark(ledger.ticker(t)); else lastTicker = t; },
    kline: k => {
      // a dry run's market clock is its bars' (the minute a candle closes), never the reader's own
      if (Number.isFinite(k.start)) { const t = k.start + (k.closed ? 60000 : 0); if (replay || relayOpts.market) { clock = Math.max(clock || 0, t); if (state.stage === 'before') sink.clock(clock); } }
      since();
      if (state.stage === 'before') {
        if (doc.unarmed || !isFirstTrade(k, L)) return;
        trade(doc, k, L);
        ledger.kline(k);
        if (lastTicker && lastTicker.ts >= k.start) ledger.ticker(lastTicker);
        if (lastMarket) ledger.venues(lastMarket);
        go('trading');
        learnToken();
        if (lastLg) mark(ledger.applyLg(lastLg));
        if (lastLgl) mark(ledger.applyLgl(lastLgl));
        if (lastLgs) mark(ledger.applyLgs(lastLgs));
        dueBase();
        return;
      }
      dueBase();
      mark(ledger.kline(k));
    },
    transfer: e => {
      // before the token is known its transfers wait (a token read from zero takes them once it is named)
      if (!based && !(doc.token && doc.token.contract && ledger.R)) { if (buffer.length < 200000) buffer.push(e); return; }
      mark(ledger.transfer(e));
    },
    tier2: s => { if (state.stage === 'base') mark(ledger.tier2(s)); },
    net: (start, usd) => { if (state.stage !== 'before') mark(ledger.netBuy(start, usd)); },
    netMinute: (start, net, closed) => { if (state.stage !== 'before') mark(ledger.netMinute(start, net, closed)); },
    treasury: e => { mark(ledger.treasuryIn(e)); since(); },
    treasuryOut: e => mark(ledger.treasuryOut(e)),
    treasuryAt: t => { mark(ledger.treasuryAt(t)); since(); },
    launch: raw => {
      const next = readLaunch(raw);
      if (!next) return;
      const was = L;
      L = next;
      if (doc.unarmed && !based) { delete doc.unarmed; const fresh = seedDoc(L, { treasury: doc.treasury, treasury_daily: doc.treasury_daily }, doc.rehearsal || null); Object.assign(doc, fresh, { treasury: doc.treasury, treasury_daily: doc.treasury_daily }); }
      if (!was || was.token !== L.token) learnToken();
    },
    base: (next, force) => takeBase(next, force),
    up: name => { if (name === 'treasury' && doc.rehearsal) return; const was = !!up.size; up.add(name); if (!was) { state.on = true; status(); } },
    down: name => { up.delete(name); if (!up.size && state.on) { state.on = false; status(); } },
  };
  if (relay) {
    // the relay's frames onto the ledger: one door for every event, as the recording's player uses
    const ev = (kind, d) => {
      if (kind === 'transfer') sink.transfer({ ts: d.ts, from: d.from, to: d.to, tokens: d.tokens, tx: d.tx || null, block: d.block, index: d.index, burn: !!d.burn });
      else if (kind === 'tin') sink.treasury({ ts: d.ts, usd: d.usd, tx: d.tx || null, block: d.block, index: d.index });
      else if (kind === 'tout') sink.treasuryOut({ ts: d.ts, usd: d.usd, tx: d.tx || null, to: d.to, block: d.block, index: d.index });
      else if (kind === 'bar') {
        sink.kline({ start: d.start, o: d.o, h: d.h, l: d.l, c: d.c, v: d.v, closed: true });
        // the minute's taker buys less sells over the exchanges whose side is proven (relay2)
        if (Number.isFinite(d.net)) sink.netMinute(d.start, d.net, true);
      }
    };
    const st = (f, v) => {
      if (f === 'tk' && v && Number.isFinite(v.price)) sink.ticker({ price: v.price, turnover: v.turnover, ts: v.ts, venues: v.venues, ref: v.ref || null,
        net_24h: v.net_24h, net_from: v.net_from, sides: v.sides });
      else if (f === 'bar' && v && !v.closed) { sink.kline({ start: v.start, o: v.o, h: v.h, l: v.l, c: v.c, v: v.v, closed: false }); if (Number.isFinite(v.net)) sink.netMinute(v.start, v.net, false); }
      else if (f === 'heads' && v && v.treasury && Number.isFinite(v.treasury.ts)) sink.treasuryAt(v.treasury.ts);
      else if (f === 'launch' && !based) { const l = relayLaunch(v); if (l) sink.launch(l); }
      // the exchanges' figures; before the switch the latest is kept and drawn with the first trade
      else if (f === 'market' && v) { if (state.stage !== 'before') mark(ledger.venues(v)); else lastMarket = v; }
      // the relay's ledger (spec 48): its figures, merged by the reader; before the switch the latest is kept for it
      else if (f === 'lg' && v) {
        lastLg = v;
        // the ledger's own state and time (live, behind, stopped, off; a rebuild is behind): the header follows it
        const was = state.ledger && state.ledger.status;
        state.ledger = { status: v.status || 'live', ts: v.ts || null, note: v.note || null };
        if (was !== state.ledger.status) status();
        if (state.stage !== 'before') mark(ledger.applyLg(v));
      }
      else if (f === 'lgl' && v) { lastLgl = v; if (state.stage !== 'before') mark(ledger.applyLgl(v)); }
      else if (f === 'lgs' && v) { lastLgs = v; if (state.stage !== 'before') mark(ledger.applyLgs(v)); }
    };
    src = relaySource(relay, placeOf(doc), {
      event: ev, state: st,
      snapshot: m => { if (src) src.reader.cover = m.cover || {}; },
      // the place is older than the relay holds: the base is read again, quietly; until a newer one exists the page
      // carries on from what it has and asks again with each base the build writes (baseWatch)
      gap: g => {
        gapped = true;
        if (!rereadBase) return;
        rereadBase().then(b => {
          if (!b) return;
          if (g.chain && b.token && b.as_of > (doc.as_of || '')) { takeBase(b, true); return; }
          // the treasury's place alone is too old: a newer treasury base takes over its figures, the chain carries on
          if (g.treasury && b.treasury && Number.isFinite(b.treasury.block) && b.treasury.block > ((doc.treasury && doc.treasury.block) ?? -1)) {
            doc.treasury = b.treasury; doc.treasury_daily = b.treasury_daily;
            ledger.tmin = null;
            if (!g.chain) gapped = false;
            const r = src.reader;
            src.restart({ chain: r.chain, treasury: b.treasury.block, bar: r.lastBar });
            mark(BURN_CARDS);
          }
        });
      },
      up: () => { sink.up('relay'); if (fallback) { fallback.stop(); fallback = null; } },
      // a rehearsal's path answering 404: the header says it is not running (app.js drawAsOf)
      missing: v => { if (state.missing !== v) { state.missing = v; status(); } },
      down: () => { sink.down('relay'); if (!fallback && rereadLaunch && !based) { fallback = launchWatch(rereadLaunch, sink); sources.push(fallback); } },
    }, relayOpts);
    sources.push(src);
    sources.push(baseWatch(reread, sink));
  } else if (replay) sources.push(replaySource(replay, sink));
  // since launch from the base at once: the page drew its first paint before this, so the tile is drawn again with it
  // (it stayed hidden until the next payment or bar while this redraw was dropped, 4 Dec 2026)
  if (based) since();
  state.ledger = ledger;
  state.sink = sink;      // the events' one door (tests drive it)
  state.relay = src;
  state.relayUrls = relay;      // the relay's addresses (the wallet lookup asks it too)
  state.stop = () => { sources.forEach(s => s && s.stop()); clearTimeout(timer); state.on = false; };
  return state;
}
