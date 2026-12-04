// The $VAR page alive (live state only; loaded with that page). A figure moves only because a real event arrived.
//
// Tier one, kept in the browser from the base's block on, exactly as the reader keeps it (preview/rehearsal.py):
//   the venue's ticker   the Price tile, the price chart's forming bar and last point, Volume 24h (the venue's own 24 hours)
//   the venue's klines   the forming bar's volume
//   every token transfer claims (the claimed tile and line, Latest claims, allocation sizes and the median); every
//                        recipient's flows (still held, where claimed tokens are, the recipients table's rows); burns
//                        (the buyback and burn card)
//   the treasury         every USDC transfer into the Protocol Treasury (the third tile, the card's inflow today, its
//                        per-day bars and Latest inflows): the money Variational's docs say is for buyback and burn
// For the transfers the browser loads the recipients file beside the base (every address with flows by the base's block,
// keyed by its first twelve hex characters) after the first paint.
// Tier two (the holders block) is not kept here: it is read again whenever a newer base appears.
//
// Sources, set at launch (var_live.json `live`, the hosts in the page's connect-src): a venue's public WebSocket (VENUES,
// Bybit's written, with a second host) and public JSON-RPC endpoints (`live.rpc`, tried in turn). A source that drops is
// retried quietly; while none answers the header reads `As of` and the figures stand. A preview's replay of a past launch
// feeds the same calls from a recording; it can never ship (tests/test_rehearsal_not_shipped.py).

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MIN = 60000;
const CLS = ['elsewhere', 'exchange', 'locked', 'pool'];
const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const isoS = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
const hourOf = s => String(s).slice(0, 13) + ':00Z';
const r2 = v => Math.round(v * 100) / 100;
const lc = a => String(a || '').toLowerCase();
// the cards the treasury's money moves: the third tile, the buyback and burn card and its days
const BURN_CARDS = ['var.t_burn24', 'var.burn', 'var.burn_days'];

// ---------- venues: a ticker (price, the venue's 24-hour turnover) and one-minute klines ----------
import { readLaunch, seed as seedDoc, trade, named, adopt, isFirstTrade, nearHistory, dueSteps } from './launch.js';

export const VENUES = {
  // Bybit v5 public spot: tickers.<SYMBOL> (pushed as it trades) and kline.1.<SYMBOL> (`confirm` once the minute closed)
  bybit: {
    hosts: ['wss://stream.bybit.com/v5/public/spot', 'wss://stream.bytick.com/v5/public/spot'],
    subscribe: sym => ({ op: 'subscribe', args: [`tickers.${sym}`, `kline.1.${sym}`] }),
    // the candles since a time, for a page opened after the first trade with no base yet (newest first, 1,000 a call)
    rest: ['https://api.bybit.com', 'https://api.bytick.com'],
    history: (sym, interval, startMs) => `/v5/market/kline?category=spot&symbol=${sym}&interval=${interval}&start=${startMs}&limit=1000`,
    rows: d => (d && d.result && Array.isArray(d.result.list) ? d.result.list : []).map(k => ({ start: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[6], closed: true })).reverse(),
    ping: () => ({ op: 'ping' }),
    parse: m => {
      if (!m || typeof m.topic !== 'string' || !m.data) return [];
      if (m.topic.startsWith('tickers.')) {
        const d = m.data;
        return Number.isFinite(+d.lastPrice) ? [{ type: 'ticker', price: +d.lastPrice, turnover: +d.turnover24h, ts: +m.ts || Date.now() }] : [];
      }
      if (m.topic.startsWith('kline.') && Array.isArray(m.data)) {
        return m.data.map(k => ({ type: 'kline', start: +k.start, o: +k.open, h: +k.high, l: +k.low, c: +k.close, v: +k.turnover, closed: !!k.confirm }));
      }
      return [];
    },
  },
};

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
  }

  key(a) { return lc(a).slice(2, 2 + this.P); }
  state(a) { const k = this.key(a); let v = this.st.get(k); if (!v) { v = [0, 0, 0, 0, 0, 0]; this.st.set(k, v); } return v; }

  /** Where a transfer from `from` to `to` went, from the sender's side, by the lists the reader uses. */
  classify(from, to) {
    const t = lc(to);
    if (this.exchange.has(t)) return 'exchange';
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
    this.change(t.ts || Date.now());
    Object.entries(f.candles || {}).forEach(([name, b]) => {
      const fm = this.forming.get(name), n = b.ts.length;
      if (!fm || !n) return;
      b.c[n - 1] = t.price; b.h[n - 1] = Math.max(b.h[n - 1], t.price); b.l[n - 1] = Math.min(b.l[n - 1], t.price);
    });
    this.stamp(t.ts);
    return ['var.t_price', 'var.t_volume', 'var.price'];
  }

  change(ms) {
    const m = this.f.market, first = Date.parse(m.first_trade);
    if (Number.isFinite(m.launch_price) && m.launch_price > 0) m.since_launch = m.price / m.launch_price - 1;
    if (Number.isFinite(first) && ms - first >= 24 * 60 * MIN) {
      const ref = this.closeAt(ms - 24 * 60 * MIN);
      if (ref) m.change_24h = m.price / ref - 1;
    }
  }

  /** A minute of the venue's trading (again as it forms): the forming bars, high and low. */
  kline(k) {
    const f = this.f, m = f.market || (f.market = {});
    if (!Number.isFinite(k.c) || !Number.isFinite(k.start)) return [];
    if (Date.parse(f.as_of) > k.start) return [];                 // the file already holds this minute
    m.price = k.c;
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
    return ['var.t_price', 'var.price'];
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
    const ids = new Set();
    if (this.R) {
      const isClaim = from === this.dist && !this.exclude.has(to);
      const keys = [...new Set([this.key(from), this.key(to)])], before = keys.map(k => { const v = this.st.get(k); return v && v[0] > 0 ? contrib(v) : null; });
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
        if (from !== this.dist) this.state(to)[1] += amt;
      }
      // a launch read from zero (launch.js `named`): the tokens the distributor receives are the distribution's size
      if (to === this.dist && f.genesis && f.genesis.counting) { f.genesis.tokens = r2(f.genesis.tokens + amt); this.write(); ['var.t_claimed', 'var.claimed', 'var.bands'].forEach(x => ids.add(x)); }
      let moved = false;
      keys.forEach((k, j) => {
        const v = this.st.get(k), now = v && v[0] > 0 ? contrib(v) : null;
        if (!before[j] && !now) return;
        for (let i = 0; i < 5; i++) this.tot[i] += (now ? now[i] : 0) - (before[j] ? before[j][i] : 0);
        moved = true;
      });
      if (isClaim) { this.claimRow(e, to, amt); ['var.t_claimed', 'var.t_held', 'var.claimed', 'var.where', 'var.bands'].forEach(x => ids.add(x)); }
      if (moved) { this.write(); ['var.t_held', 'var.claimed', 'var.where'].forEach(x => ids.add(x)); }
      if (this.topRows([from, to], isClaim ? to : null, amt)) ids.add('var.top');
    } else if (from === lc(f.token && f.token.distributor) && !((f.chain && f.chain.exclude) || []).map(lc).includes(to)) {
      // without the recipients file only claims are known: the claimed figures move, still held waits for the next base
      this.claims({ tokens: amt, rows: [{ ts: e.ts, tokens: amt, wallet: to, tx: e.tx }] }).forEach(x => ids.add(x));
    }
    if (to === lc((this.R && this.R.burn) || (f.chain && f.chain.burn))) this.burns({ tokens: amt, rows: [{ ts: e.ts, tokens: amt, tx: e.tx }] }).forEach(x => ids.add(x));
    return [...ids];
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
    g.claimed = r2(this.claimedTotal); g.share = g.tokens ? this.claimedTotal / g.tokens : 0; g.recipients = this.count;
    g.held = r2(held); g.held_share = this.claimedTotal ? held / this.claimedTotal : null;
    if (f.did && f.did.rows) f.did.rows.forEach((r, i) => { r.tokens = r2(this.tot[i]); r.share = this.claimedTotal ? this.tot[i] / this.claimedTotal : 0; });
    if (f.did) f.did.at = this.at || f.did.at;
    this.hourly({ claimed_share: g.share, held_share: g.tokens ? held / g.tokens : null });
  }

  hourly(vals) {
    const hr = this.f.hourly, at = this.at || this.f.as_of, hh = hourOf(at), n = hr.ts.length;
    if (!n || hh > hr.ts[n - 1]) {
      hr.ts.push(hh);
      Object.keys(hr).forEach(k => { if (k !== 'ts') hr[k].push(k in vals ? vals[k] : hr[k][hr[k].length - 1] ?? null); });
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
        const row = { address: claimant };
        f.top.push(row); this.top.set(claimant, row);
        changed = true;
      }
    }
    for (const a of new Set(addrs.map(lc))) {
      const row = this.top.get(a), v = row && this.st.get(this.key(a));
      if (!row || !v) continue;
      const c = contrib(v), still = c[0] + c[1];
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
    if (!batch || !(batch.tokens > 0) || !b) return [];
    const supply = (f.token && f.token.supply) || 0, price = (f.market && f.market.price) || 0;
    b.tokens = r2(b.tokens + batch.tokens);
    b.usd = r2(b.usd + batch.tokens * price);
    if (supply) b.share = b.tokens / supply;
    b.list = (batch.rows || []).concat(b.list || []);
    b.transfers = b.list.length;
    (batch.rows || []).forEach(r => {
      const day = r.ts.slice(0, 10);
      let i = d.dates.indexOf(day);
      if (i < 0) { d.dates.push(day); d.burned.push(0); d.burned_usd.push(0); i = d.dates.length - 1; }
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

  /** A transfer of USDC into the Protocol Treasury: { ts, usd, tx, block }. It adds to its minute of the 24-hour figure,
   *  to today's total and today's bar, and to its transaction in the latest list (a settlement transaction carries one
   *  transfer per pool: a row is a transaction). */
  treasuryIn(e) {
    const T = this.f.treasury;
    if (!T || !(e.usd > 0)) return [];
    const t = Math.floor(Date.parse(e.ts) / 1000);
    this.treasuryAt(t);
    const m = Math.floor(t / 60) * 60;
    this.tmin.set(m, (this.tmin.get(m) || 0) + e.usd);
    T.inflow_24h = this.tsum + e.usd; this.tsum = T.inflow_24h;
    this.today(this.tday + e.usd);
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
    return BURN_CARDS.filter(x => x !== 'var.t_burn24');
  }

  /** The treasury's clock at unix time t (a transfer's block, or the head block a poll read): minutes before the 24 hours
   *  to it drop out of the 24-hour figure; a new UTC day starts today's total and bar at zero. */
  treasuryAt(t) {
    const T = this.f.treasury;
    if (!T || !Number.isFinite(t)) return [];
    if (!this.tmin) { this.tmin = new Map((T.minutes || []).map(([m, v]) => [m, v])); this.tsum = T.inflow_24h || 0; this.today(T.today || 0); }
    const m = Math.floor(t / 60) * 60;
    let sum = 0;
    for (const [k, v] of this.tmin) { if (k <= m - 1440 * 60) this.tmin.delete(k); else sum += v; }
    const ids = sum !== this.tsum ? ['var.t_burn24'] : [];
    T.inflow_24h = this.tsum = sum;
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
    if (!snap || !snap.holders) return [];
    f.holders = snap.holders;
    const hr = f.hourly;
    if (snap.hourly && hr.holders) hr.ts.forEach((h, i) => { if (h in snap.hourly) hr.holders[i] = snap.hourly[h]; else if (i && hr.holders[i] == null) hr.holders[i] = hr.holders[i - 1]; });
    return ['var.holders', 'var.holder_bands', 'var.holders_top'];
  }

  stamp(ms) { if (Number.isFinite(ms) && (!this.at || ms > Date.parse(this.at))) { this.at = isoS(ms); this.f.live_at = this.at; } }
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
function venueSource(cfg, sink) {
  const V = VENUES[cfg.venue];
  if (!V || typeof WebSocket !== 'function') return null;
  let ws = null, ping = 0, dead = false, host = 0, wait = 2000, timer = 0;
  const open = () => {
    if (dead) return;
    try { ws = new WebSocket(V.hosts[host % V.hosts.length]); } catch { retry(); return; }
    ws.onopen = () => { wait = 2000; ws.send(JSON.stringify(V.subscribe(cfg.symbol))); ping = setInterval(() => { try { ws.send(JSON.stringify(V.ping())); } catch { /* closing */ } }, 20000); sink.up('price'); };
    ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch { return; } V.parse(m).forEach(x => (x.type === 'ticker' ? sink.ticker(x) : sink.kline(x))); };
    ws.onerror = ws.onclose = () => { clearInterval(ping); ws.onclose = ws.onerror = null; sink.down('price'); retry(); };
  };
  const retry = () => { if (dead) return; host++; timer = setTimeout(open, wait); wait = Math.min(60000, wait * 2); };
  open();
  return { stop() { dead = true; clearInterval(ping); clearTimeout(timer); try { ws.close(); } catch { /* gone */ } } };
}

// The chain: every Transfer log of the token from the base's block on, from the first RPC endpoint that answers, every
// `every` ms; a recipient's transfer to an address none of the lists names is classified as the reader would, once
function chainSource(cfg, chain, ledger, sink, every = 4000, caught = null) {
  const rpcs = (cfg.rpc || []).filter(u => /^https:\/\//.test(u));
  if (!rpcs.length || !Number.isFinite(chain.block)) return null;
  let from = chain.block + 1, timer = 0, dead = false, busy = false, at = 0;
  const dec = 10 ** (chain.decimals || 18), hex = n => '0x' + n.toString(16), known = new Map();
  const call = async (method, params) => {
    for (let k = 0; k < rpcs.length; k++) {
      const url = rpcs[(at + k) % rpcs.length];
      try {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
        const d = await r.json();
        if (d.error) throw new Error(d.error.message);
        at = (at + k) % rpcs.length;
        return d.result;
      } catch { /* the next endpoint */ }
    }
    throw new Error('no endpoint answered');
  };
  // a destination none of the lists names: a pool answers token0/token1 with the token, a vesting contract its schedule
  const learn = async (from, to) => {
    if (known.has(to)) return;
    known.set(to, 'wallet');
    const code = await call('eth_getCode', [to, 'latest']);
    if (!code || code.length <= 2) return;
    const q = data => call('eth_call', [{ to, data }, 'latest']).catch(() => null), tok = lc(cfg.token).slice(2);
    const [t0, t1] = await Promise.all([q('0x0dfe1681'), q('0xd21220a7')]);
    if ([t0, t1].some(v => typeof v === 'string' && v.slice(-40) === tok)) { ledger.pools.add(to); return; }
    const [s, dur, end, own] = await Promise.all([q('0xbe9a6555'), q('0x0fb5a6b4'), q('0xefbe1c1c'), q('0x8da5cb5b')]);
    if ([s, dur, end].every(v => typeof v === 'string' && v.length === 66) && BigInt(end) === BigInt(s) + BigInt(dur) && Number(BigInt(end)) * 1000 > Date.now()) {
      ledger.vest.set(to, typeof own === 'string' ? '0x' + own.slice(-40) : '');
    }
  };
  const poll = async () => {
    if (busy || dead) return;
    busy = true;
    try {
      const head = parseInt(await call('eth_blockNumber', []), 16);
      if (head >= from) {
        const to = Math.min(head, from + 500);
        const logs = await call('eth_getLogs', [{ address: cfg.token, topics: [TRANSFER], fromBlock: hex(from), toBlock: hex(to) }]);
        const blocks = [...new Set(logs.map(l => l.blockNumber))];
        const times = new Map(await Promise.all(blocks.map(async b => [b, parseInt((await call('eth_getBlockByNumber', [b, false])).timestamp, 16)])));
        const rows = logs.map(l => ({ ts: isoS(times.get(l.blockNumber) * 1000), from: '0x' + l.topics[1].slice(26), to: '0x' + l.topics[2].slice(26),
          tokens: Number(BigInt(l.data)) / dec, tx: l.transactionHash, block: parseInt(l.blockNumber, 16), index: parseInt(l.logIndex, 16) }))
          .sort((a, b) => a.block - b.block || a.index - b.index);
        if (ledger.R) for (const r of rows) { const v = ledger.st.get(ledger.key(r.from)); if (v && v[0] > 0) await learn(lc(r.from), lc(r.to)).catch(() => {}); }
        rows.forEach(r => sink.transfer(r));
        from = to + 1;
        if (caught && to === head) { caught(); caught = null; }
      }
      sink.up('chain');
    } catch { sink.down('chain'); }
    busy = false;
  };
  timer = setInterval(poll, every);
  poll();
  return { stop() { dead = true; clearInterval(timer); } };
}

// The treasury: every USDC transfer into it from the base's block on (`treasury.block`), and the head block's time (the
// 24 hours run to it), from the first of its endpoints that answers, every `every` ms; transfers out once a minute (the
// treasury has sent none since it began). A base hours old catches up a chunk a request; one further behind than CATCHUP
// blocks (about seven hours) is not carried on, and the page keeps the base's figures.
const CATCHUP = 100000;
function treasurySource(T, sink, every = 4000) {
  const rpcs = (T.rpc || []).filter(u => /^https:\/\//.test(u));
  if (!rpcs.length || !Number.isFinite(T.block)) return null;
  let from = T.block + 1, outFrom = T.block + 1, n = 0, timer = 0, dead = false, busy = false, at = 0;
  const hex = x => '0x' + x.toString(16), pad = a => '0x' + '0'.repeat(24) + lc(a).slice(2);
  const call = async (method, params) => {
    for (let k = 0; k < rpcs.length; k++) {
      const url = rpcs[(at + k) % rpcs.length];
      try {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
        const d = await r.json();
        if (d.error || d.result == null) throw new Error((d.error && d.error.message) || 'empty');
        at = (at + k) % rpcs.length;
        return d.result;
      } catch { /* the next endpoint */ }
    }
    throw new Error('no endpoint answered');
  };
  const read = async (topics, a, b) => {
    const logs = await call('eth_getLogs', [{ address: T.usdc, topics, fromBlock: hex(a), toBlock: hex(b) }]);
    const need = [...new Set(logs.filter(l => !l.blockTimestamp).map(l => l.blockNumber))];
    const times = new Map(await Promise.all(need.map(async x => [x, parseInt((await call('eth_getBlockByNumber', [x, false])).timestamp, 16)])));
    return logs.map(l => ({ ts: isoS((l.blockTimestamp ? parseInt(l.blockTimestamp, 16) : times.get(l.blockNumber)) * 1000), usd: Number(BigInt(l.data)) / 1e6,
      tx: l.transactionHash, to: '0x' + String(l.topics[2]).slice(-40), block: parseInt(l.blockNumber, 16), index: parseInt(l.logIndex, 16) }))
      .sort((x, y) => x.block - y.block || x.index - y.index);
  };
  const poll = async () => {
    if (busy || dead) return;
    busy = true;
    try {
      const blk = await call('eth_getBlockByNumber', ['latest', false]);
      const head = parseInt(blk.number, 16), headT = parseInt(blk.timestamp, 16);
      if (head - from > CATCHUP) { dead = true; clearInterval(timer); sink.down('treasury'); busy = false; return; }
      if (head >= from) {
        const to = Math.min(head, from + 7199);
        (await read([TRANSFER, null, pad(T.address)], from, to)).forEach(r => sink.treasury(r));
        from = to + 1;
        if (to === head) sink.treasuryAt(headT);
      }
      if (n++ % 15 === 0 && head >= outFrom && head - outFrom <= CATCHUP) {
        (await read([TRANSFER, pad(T.address)], outFrom, head)).forEach(r => sink.treasuryOut(r));
        outFrom = head + 1;
      }
      sink.up('treasury');
    } catch { sink.down('treasury'); }
    busy = false;
  };
  timer = setInterval(poll, every);
  poll();
  return { stop() { dead = true; clearInterval(timer); } };
}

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
    if (sink.seeded()) { sink.base(next); return; }
    sink.tier2({ holders: next.holders, hourly: next.hourly && Object.fromEntries(next.hourly.ts.map((h, i) => [h, next.hourly.holders[i]])) });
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

// A page opened after the first trade with no base: the venue's candles since the launch file's time, once, so the price
// chart begins at the first trade (and the trade is told from them)
async function venueHistory(cfg, launch, sink) {
  const V = VENUES[cfg.venue];
  if (!V || !V.rest || typeof fetch !== 'function') return;
  const at = Date.parse(launch.at) - 60000, read = async iv => {
    for (const host of V.rest) { try { const r = await fetch(host + V.history(cfg.symbol, iv, at)); if (r.ok) return V.rows(await r.json()); } catch { /* the next host */ } }
    return [];
  };
  const m1 = await read('1');
  const first = m1.find(k => isFirstTrade(k, launch));
  if (!first) return;
  // the minutes in order through the page's own path: the first trade, the candles, high and low as the reader keeps them
  m1.filter(k => k.start >= first.start).forEach((k, i, all) => sink.kline({ ...k, closed: i < all.length - 1 }));
}

/** Start the page's live sources (or a preview's replay) on the file the cards read. `redraw(ids)` redraws those cards
 *  at most four times a second, `status()` is told when the header changes. Returns { stop, at, on, stage, file }.
 *
 *  The launch (spec 33, launch.js): with no base (`file.token` null) and a launch file, the page starts from a seed and
 *  `onStage(stage, file)` tells the page when to show it: 'trading' at the first trade, 'token' when the token cards
 *  have something true to show, 'base' when the first base takes over (`loadBase()` reads it in a preview's replay; in
 *  production the base's own reread finds it). */
export function start({ file, recipients, replay, launch = null, redraw, status, reread, rereadLaunch = null, loadBase = null, recipientsFor = null, onStage = () => {} }) {
  // a base is a file the launch build wrote (`token`); a seed the page made from the launch file is not one
  const based = !!file.token && !file.seed;
  // a dry run's launch file is the replay's own, as it stood at the replay's first minute
  let L = launch || (replay && replay.launch && replay.launch.length ? readLaunch(replay.launch[0].doc) : null);
  if (!based && !L) return null;
  let doc = based ? file : seedDoc(L, { treasury: file.treasury, treasury_daily: file.treasury_daily }, file.rehearsal || null);
  const ledger = new Ledger(doc, based ? recipients : null), up = new Set();
  const state = { on: false, at: null, stage: based ? 'base' : 'before', file: doc, stop() {} };
  const sources = [];
  let pending = new Set(), timer = 0, last = 0, clock = null, chain = null, treasury = null, held = false, buffer = [], lastTicker = null;
  // the token cards wait while their history is read (`held`): nothing partial is drawn
  const TOKEN_CARDS = ['var.t_claimed', 'var.t_held', 'var.claimed', 'var.where', 'var.bands', 'var.top'];
  const flush = () => { timer = 0; last = performance.now(); let ids = [...pending]; pending = new Set(); if (held) ids = ids.filter(x => !TOKEN_CARDS.includes(x)); state.at = ledger.at; redraw(ids); status(); };
  const mark = ids => {
    if (state.stage === 'before') return;
    ids.forEach(x => pending.add(x));
    if (!ids.length || timer) return;
    timer = setTimeout(flush, Math.max(0, 250 - (performance.now() - last)));
  };
  const go = (stage, ids = null) => { state.stage = stage; state.file = doc; onStage(stage, doc); if (ids === null) { clearTimeout(timer); timer = 0; pending = new Set(); state.at = ledger.at; redraw(null); status(); } };
  const startTreasury = () => { if (!treasury && doc.treasury && state.stage !== 'before') { treasury = treasurySource(doc.treasury, sink); sources.push(treasury); } };
  // the token named in the launch file: from zero where its history is near enough to read, else the base's to bring
  const learnToken = () => {
    if (based || state.stage === 'before' || !L || !L.token || (doc.token && doc.token.contract)) return;
    const fromMs = L.from_time ? Date.parse(L.from_time) : NaN, now = clock != null ? clock : Date.now();
    const zero = nearHistory(L, fromMs, now) && (!replay || fromMs >= Date.parse(replay.start));
    const rec = named(doc, L, zero);
    if (!rec) return;
    ledger.index(rec);
    held = true;
    const done = () => { held = false; go('token'); };
    if (replay) { buffer.filter(e => Date.parse(e.ts) >= fromMs).forEach(e => ledger.transfer(e)); buffer = []; done(); }
    else { chain = chainSource(doc.live, doc.chain, ledger, sink, 4000, done); sources.push(chain); }
  };
  const sink = {
    clock: t => { clock = t; if (state.stage === 'before') { state.at = new Date(t).toISOString().slice(0, 19) + 'Z'; status(); } },
    seeded: () => !based && state.stage !== 'base',
    launchAt: () => (L ? Date.parse(L.at) : NaN),
    // before the first trade a ticker is kept, not shown: the one pushed in the first trade's own minute is applied with it
    ticker: t => { if (state.stage !== 'before') mark(ledger.ticker(t)); else lastTicker = t; },
    kline: k => {
      // a replay's clock is its market time (the minute a candle closes), never the reader's own
      if (replay && Number.isFinite(k.start)) clock = Math.max(clock || 0, k.start + 60000);
      if (state.stage === 'before') {
        if (!isFirstTrade(k, L)) return;
        trade(doc, k, L);
        ledger.kline(k);
        if (lastTicker && lastTicker.ts >= k.start) ledger.ticker(lastTicker);
        go('trading');
        startTreasury();
        learnToken();
        return;
      }
      mark(ledger.kline(k));
    },
    transfer: e => {
      // before the token is known the browser could not have read it: a replay keeps it for a history read from zero
      if (!based && !(doc.token && doc.token.contract && ledger.R)) { if (replay && buffer.length < 200000) buffer.push(e); return; }
      mark(ledger.transfer(e));
    },
    tier2: s => { if (state.stage === 'base') mark(ledger.tier2(s)); },
    treasury: e => mark(ledger.treasuryIn(e)),
    treasuryOut: e => mark(ledger.treasuryOut(e)),
    treasuryAt: t => mark(ledger.treasuryAt(t)),
    launch: raw => { const next = readLaunch(raw); if (!next) return; L = next; learnToken(); },
    base: async next => {
      const b = next || (loadBase ? await loadBase() : null);
      if (!b || !b.token || state.stage === 'base') return;
      const rec = replay ? recipients : recipientsFor ? await recipientsFor(b.live) : null;
      if (state.stage === 'base') return;
      doc = adopt(b, doc);
      ledger.reset(doc, rec);
      held = false;
      if (chain) { chain.stop(); chain = null; }
      if (!replay && doc.live) { chain = chainSource(doc.live, doc.chain || {}, ledger, sink); sources.push(chain); }
      go('base');
    },
    // in a rehearsal the treasury's real clock does not make the token's page Live: only its own sources do
    up: name => { if (name === 'treasury' && doc.rehearsal) return; const was = !!up.size; up.add(name); if (!was) { state.on = true; status(); } },
    down: name => { up.delete(name); if (!up.size && state.on) { state.on = false; status(); } },
  };
  if (based) startTreasury();
  if (replay) sources.push(replaySource(replay, sink));
  else {
    const v = based ? doc.live : L && { venue: L.venues[0].venue, symbol: L.venues[0].symbol };
    if (v) sources.push(venueSource(v, sink));
    if (based && doc.live) sources.push(chainSource(doc.live, doc.chain || {}, ledger, sink));
    sources.push(baseWatch(reread, sink));
    if (!based) { sources.push(launchWatch(rereadLaunch, sink)); if (v) venueHistory(v, L, sink); }
  }
  state.ledger = ledger;
  state.sink = sink;      // the events' one door (tests drive it)
  state.stop = () => { sources.forEach(s => s && s.stop()); clearTimeout(timer); state.on = false; };
  return state;
}
