// The $VAR page alive (live state only; loaded with that page). A figure moves only because a real event arrived.
//
// One source (specs 36 and 48): the relay's stream on the site's own origin (site/js/relay.js). It sends the venues'
// ticker and minutes (the Price tile, the price chart, Volume, net buy volume, the exchange table), the token's figures
// as its ledger keeps them (`lg`, `lgl`, `lgs`: every Genesis Distribution and Holders figure, both lists, the hourly
// series, buyback and burn), the claims for Latest claims, the treasury's transactions (the money for buyback and burn)
// and the launch facts; the page talks to no venue and no chain endpoint and keeps no ledger of its own. While it cannot
// be reached the header reads `As of`, the figures stand, the page tries again quietly and reads the launch file
// (var_launch.json) in its place.

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MIN = 60000;
// no event the page draws or sums is older than this (a zero block time reads as 1 Jan 1970)
const SANE = Date.parse('2020-01-01T00:00:00Z');
const CLS = ['elsewhere', 'exchange', 'locked', 'pool'];
const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const HOUR = /^\d{4}-\d{2}-\d{2}T\d{2}:00Z$/;
const isoS = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
const hourOf = s => String(s).slice(0, 13) + ':00Z';
const r2 = v => Math.round(v * 100) / 100;
const lc = a => String(a || '').toLowerCase();
const revisionOf = (epoch, ver) => typeof epoch === 'string' && epoch && Number.isSafeInteger(ver) && ver >= 0 ? { epoch, ver } : null;
// the cards the treasury's money moves: the third tile, the buyback and burn card and its days
const BURN_CARDS = ['var.t_burn24', 'var.t_burn_all', 'var.burn', 'var.burn_days'];
const TREASURY_STALE_MS = 40000; // maximum age of a verified Treasury reading
const TREASURY_BASE_POLL_MS = 30000;
const LEDGER_STALE_MS = 36000;
const cleanTreasuryLatest = T => {
  if (Array.isArray(T.latest)) T.latest = T.latest.filter(r => r && Date.parse(r.ts) >= SANE);
};
const TREASURY_WALLET = '0x5e91b40467fb8902c46a7b6cb90482363188d645';
const TREASURY_USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const USDC_SCALE = 1e6;
const usdcUnits = usd => Math.round(usd * USDC_SCALE);
const addUsdc = (a, b) => (usdcUnits(a) + usdcUnits(b)) / USDC_SCALE;
const HASH = /^0x[0-9a-f]{64}$/i, ADDRESS = /^0x[0-9a-f]{40}$/i;
const hexMatches = (x, pattern) => typeof x === 'string' && pattern.test(x);
const usdAmount = x => Number.isFinite(x) && x >= 0 && x <= Number.MAX_SAFE_INTEGER / 1e6;
const ascending = (xs, key) => xs.every((x, i) => i === 0 || key(x) > key(xs[i - 1]));
const utcTime = x => {
  if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/.test(x)) return NaN;
  const at = Date.parse(x);
  return at >= SANE && isoS(at).slice(0, 16) === x.slice(0, 16) ? at : NaN;
};
const treasuryDay = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(utcTime(d + 'T00:00Z'));

/** Check the published incoming-only base as one observation before installing it or using its cursor. */
export function validTreasuryBase(b, now, requireProof = false) {
  const T = b?.treasury, D = b?.treasury_daily, at = utcTime(T?.as_of);
  if (!(at <= now) || !Number.isSafeInteger(T.block) || T.block <= 0 || T.index != null ||
      !hexMatches(T.address, ADDRESS) || lc(T.address) !== TREASURY_WALLET || !hexMatches(T.usdc, ADDRESS) ||
      lc(T.usdc) !== TREASURY_USDC || (T.chain != null && T.chain !== 'arbitrum') ||
      T.explorer !== 'https://arbiscan.io' || isoS(at).slice(0, 10) !== T.day || !usdAmount(T.today) || !usdAmount(T.inflow_24h)) return false;
  const t = at / 1000, end = Math.floor(t / 60) * 60, hasPrevious = T.minutes_48h === true;
  const start = end - (hasPrevious ? 2879 : 1439) * 60;
  const bins = (a, step, lo, hi) => Array.isArray(a) && a.every(x => Array.isArray(x) && x.length === 2 &&
    Number.isSafeInteger(x[0]) && x[0] % step === 0 && x[0] >= lo && x[0] <= hi && usdAmount(x[1])) && ascending(a, x => x[0]);
  if (!bins(T.minutes, 60, start, end) || !bins(T.hours ?? [], 3600, Math.floor(t / 3600) * 3600 - 30 * 86400, Math.floor(t / 3600) * 3600)) return false;
  const validFrom = (v, step, earliest) => v == null || (Number.isSafeInteger(v) && v % step === 0 && v >= earliest && v <= end + step);
  if (!validFrom(T.minutes_from, 60, start) || !validFrom(T.hours_from, 3600, Math.floor(t / 3600) * 3600 - 30 * 86400)) return false;
  if (requireProof || T.coverage != null) {
    const c = T.coverage;
    if (!hasPrevious || T.chain !== 'arbitrum' || !c || !hexMatches(c.hash, HASH) || !Number.isSafeInteger(c.from) || c.from * 1000 < SANE ||
        c.from % 86400 !== 0 || c.from > t - 2 * 86400 || T.minutes_from !== start) return false;
  }
  const dayStart = utcTime(T.day + 'T00:00Z') / 1000;
  let rolling = 0, previous = 0, today = 0;
  for (const [minute, value] of T.minutes) {
    if (minute > end - 1440 * 60) rolling += value;
    else previous += value;
    if (minute >= dayStart) today += value;
  }
  const near = (a, b, error) => Math.abs(a - b) <= error;
  if (!near(rolling, T.inflow_24h, 0.00001) || !near(today, T.today, 0.005001)) return false;
  if (hasPrevious && (!usdAmount(T.prev_24h) || !near(previous, T.prev_24h, 0.00001) ||
      !(previous > 0 ? Number.isFinite(T.change_24h) && near(T.change_24h, rolling / previous - 1, 0.000001) : T.change_24h == null))) return false;
  if (!Array.isArray(D?.dates) || !Array.isArray(D.inflow) || D.dates.length !== D.inflow.length ||
      D.dates.at(-1) !== T.day || !D.dates.every(treasuryDay) || !ascending(D.dates, x => x) ||
      !D.inflow.every(usdAmount) || !near(D.inflow.at(-1), T.today, 0.005001) || (D.spend != null && (!Array.isArray(D.spend) || D.spend.length !== D.dates.length ||
        !D.spend.every(v => v === null || usdAmount(v))))) return false;
  const receipt = r => r && hexMatches(r.tx, HASH) && usdAmount(r.usd) && utcTime(r.ts) <= at;
  if (!Array.isArray(T.latest) || T.latest.length > 5 || !T.latest.every(receipt) ||
      ((rolling > 0 || previous > 0) && !T.latest.length) ||
      new Set(T.latest.map(r => lc(r.tx))).size !== T.latest.length ||
      !T.latest.every((r, i, list) => !i || utcTime(r.ts) <= utcTime(list[i - 1].ts))) return false;
  if (T.outs != null && (!Array.isArray(T.outs) || !T.outs.every(r => receipt(r) && hexMatches(r.to, ADDRESS)))) return false;
  if (T.buy_to != null && (!Array.isArray(T.buy_to) || !T.buy_to.every(a => hexMatches(a, ADDRESS)))) return false;
  return T.since_launch == null || (usdAmount(T.since_launch) && utcTime(T.since) <= at);
}

const treasuryHeadValid = (h, now, strict) => h?.processed === true && Number.isSafeInteger(h.n) && h.n > 0 &&
  (!strict || h.chain === 'arbitrum') && Number.isSafeInteger(h.ts) && h.ts * 1000 >= SANE && h.ts * 1000 <= now;

const LEDGER_HOURS = ['claimed_share', 'held_share', 'holders', 'joined', 'left'];
// A new market bin knows neither the previous period's flows nor the token ledger's observations.
const NO_CARRY = new Set(['net_buy', 'burned', ...LEDGER_HOURS]);
// The live chart's source is runtime metadata, alongside the published document's original fields.
const chartSource = (file, key, value) => Object.defineProperty(file, key, { value, writable: true, configurable: true, enumerable: false });

// ---------- venues: a ticker (price, the venue's 24-hour turnover) and one-minute klines ----------
import { baseOf, tokenSymbol, readLaunch, seed as seedDoc, trade, named, isFirstTrade } from './launch.js';
import { relaySource } from './relay.js';
import { GENESIS_WAVE_SERIES, readGenesisHolding, validPayoutHistory } from './genesis.js';
import { treasuryReceiptTail, setTreasuryReceiptTail } from './data.js';

// the venues the relay reads, by its keys, for the volume tile's label
const VENUE_NAME = { bybit: 'Bybit', binance: 'Binance', okx: 'OKX', upbit: 'Upbit', bithumb: 'Bithumb', coinbase: 'Coinbase', kucoin: 'KuCoin',
  gate: 'Gate', bitget: 'Bitget', mexc: 'MEXC', hyperliquid: 'Hyperliquid' };

/** The figures live events change, applied to the file the cards read, as the reader computes them. Pure: no network,
 *  no timers (tested in node, and against the reader's next base in tests/var-agree.test.mjs). */
export class Ledger {
  constructor(file) { this.spendGaps = []; this.reset(file); }

  reset(file) {
    this.f = file;
    this.forming = new Map(); this.buckets = new Map();
    this.closedMinutes = new Set(); this.minuteTimes = new Map(); this.latestMinute = -Infinity;
    this.at = null;
    this.priceAt = null; this.tickerAt = null; this.tickerRevision = null;
    // a base taken over (a newer treasury after a gap) shows the relay ledger's figures at once
    if (this.lgLast) this.applyLg(this.lgLast);
    if (this.lglLast) this.applyLgl(this.lglLast);
    if (this.lgsLast) this.applyLgs(this.lgsLast);
  }

  ticker(t, { aggregate = true } = {}) {
    const f = this.f, m = f.market || (f.market = {});
    if (!Number.isFinite(t.price) || !this.quoteTimeValid(t.ts)) return [];
    if (Number.isFinite(t.ts)) t = { ...t, ts: Math.min(t.ts, this.now ? this.now() : Date.now()) };
    const revision = revisionOf(t.revision?.epoch, t.revision?.ver), prior = this.tickerRevision;
    if (aggregate && revision && prior?.epoch === revision.epoch && revision.ver < prior.ver) return [];
    const ordered = revision && (!prior || (prior.epoch === revision.epoch && revision.ver >= prior.ver));
    if (!this.priceEligible(t.ts) || (aggregate && !ordered && Number.isFinite(this.tickerAt) && (!Number.isFinite(t.ts) || t.ts < this.tickerAt))) return [];
    const priceNewer = !Number.isFinite(this.priceAt) || (Number.isFinite(t.ts) && t.ts >= this.priceAt);
    if (!aggregate && !priceNewer) return [];
    const at = Number.isFinite(t.ts) ? t.ts : null;
    if (aggregate) { this.tickerAt = at; if (revision) this.tickerRevision = revision; }
    if (priceNewer) { m.price = t.price; this.priceAt = at; }
    // Aggregates follow the ordered relay revision, not the newly selected reference venue's quote clock.
    if (aggregate) {
      if (Number.isFinite(t.turnover)) m.volume_24h = r2(t.turnover);
      // the volume by exchange table from the ticker's own figures: the reference exchange's row is the tile's price
      if (t.venues && typeof t.venues === 'object') {
        const vs = Object.fromEntries(Object.entries(t.venues).map(([k, a]) => [k, { venue: k.split(':')[0], pair: (this.pairs || {})[k], price_usd: a[0], volume_24h_usd: a[1], fresh: true }]));
        m.by_exchange = byExchange(vs, t.ref, t.price);
      }
      // net buy volume, 24h (relay2): the relay's rolling 24 hours of taker buys less sells, and before its first minute
      // (`net_from`, later than 24 hours back while it holds less) the base's own minutes; labelled by the exchanges whose
      // side is proven and streaming now (`sides`: MEXC reports none)
      // relay5 sends null until a minute is counted (an observed 0 stays 0; relay4 sent 0): unknown is not drawn as zero
      if (t.net_24h === null) { this.netTk = true; m.net_buy_24h = null; }
      const opening = Date.parse(m.first_trade || ''), netEligible = !this.relayFirst ||
        (Number.isFinite(opening) && Number.isFinite(t.net_from) && t.net_from >= opening);
      if (Number.isFinite(t.net_24h) && netEligible) {
        this.netTk = true;
        const from = Number.isFinite(t.net_from) ? t.net_from / 1000 : Infinity,
          cut = Math.max((Number.isFinite(t.ts) ? t.ts : Date.now()) / 1000 - 1440 * 60, this.relayFirst && Number.isFinite(opening) ? opening / 1000 : -Infinity);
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
    }
    this.change(this.priceAt || t.ts || Date.now());
    Object.entries(f.candles || {}).forEach(([name, b]) => {
      const fm = this.forming.get(name), n = b.ts.length;
      // A quote is not a new candle and cannot rewrite a certified close or a different minute.
      if (!priceNewer || !fm || !n || (b.step === 1 && fm.closed) || !(t.ts >= fm.start && t.ts < fm.start + b.step * MIN)) return;
      b.c[n - 1] = t.price; b.h[n - 1] = Math.max(b.h[n - 1], t.price); b.l[n - 1] = Math.min(b.l[n - 1], t.price);
    });
    this.stamp(t.ts);
    return ['var.t_price', ...(aggregate ? ['var.t_volume'] : []), 'var.price'].concat(aggregate && t.venues && typeof t.venues === 'object' ? ['var.venues'] : []);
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
    const cut = Math.max(m, Number.isFinite(this.latestMinute) ? this.latestMinute / 1000 : m) - 1440 * 60;
    for (const [k, v] of this.nmin) { if (k <= cut) this.nmin.delete(k); else sum += v; }
    // the relay's ticker carries the 24 hours itself (relay2); without it they are added up here
    if (!this.netTk) mk.net_buy_24h = r2(sum);
    if (!mk.net_label) mk.net_label = mk.volume_label;
    const add = (blk, keyName, key) => {
      if (!blk || !Array.isArray(blk[keyName])) return;
      let i = blk[keyName].indexOf(key);
      if (i < 0) {
        i = blk[keyName].findIndex(x => x > key); if (i < 0) i = blk[keyName].length;
        for (const k of Object.keys(blk)) if (Array.isArray(blk[k])) blk[k].splice(i, 0, k === keyName ? key : k === 'net_buy' ? 0 : NO_CARRY.has(k) ? null : blk[k][i - 1] ?? null);
      }
      if (!Array.isArray(blk.net_buy)) blk.net_buy = blk[keyName].map(() => null);
      blk.net_buy[i] = r2((blk.net_buy[i] || 0) + usd);
    };
    add(f.hourly, 'ts', hourOf(isoS(start)));
    add(f.daily, 'dates', isoS(start).slice(0, 10));
    // the price card's bars (minute, five minutes, hour): the net buy card draws the same bars on the same axis
    Object.values(f.candles || {}).forEach(b => {
      if (!Array.isArray(b.n)) return;
      const i = b.ts.indexOf(iso(Math.floor(start / (b.step * MIN)) * b.step * MIN));
      if (i >= 0) b.n[i] = r2((b.n[i] || 0) + usd);
    });
    return ['var.t_net', 'var.net'];
  }

  /** A minute's net buy volume as the relay's bar carries it (relay2: `net`, USD), forming or closed: what changed since
   *  the minute was last seen goes into the minutes, the hour, the day and the price card's bars (netBuy). */
  netMinute(start, net, closed) {
    if (!Number.isFinite(start) || !Number.isFinite(net)) return [];
    if (!this.nForm) this.nForm = new Map();
    const first = !this.nForm.has(start), d = net - (this.nForm.get(start) || 0);
    if (closed) this.nForm.delete(start); else this.nForm.set(start, net);
    for (const k of this.nForm.keys()) if (k < start - 10 * MIN) this.nForm.delete(k);
    const ids = first || Math.abs(d) > 1e-9 ? this.netBuy(start, d) : [];
    // Reconcile chart buckets from their actual minute evidence. Unknown is not a balanced trade minute.
    for (const [name, b] of Object.entries(this.f.candles || {})) {
      const ps = Math.floor(start / (b.step * MIN)) * b.step * MIN, fm = this.buckets.get(name)?.get(ps);
      if (!fm?.minutes.has(start)) continue;
      fm.minutes.get(start).net = net;
      const i = b.ts.indexOf(iso(ps));
      if (i >= 0 && Array.isArray(b.n)) b.n[i] = this.barNet(fm);
    }
    return ids;
  }

  /** An authoritative opening correction changes the domain of every locally accumulated net-buy figure. Rebuild
   *  crossing hour/day bins from actual retained minutes; a wholly excluded or unsupported bin is unknown, not zero.
   *  A ticker whose coverage still begins before the corrected opening cannot override those corrected observations. */
  rebaseNet(start, ticker) {
    const m = this.f.market || (this.f.market = {}), from = start / 1000;
    if (!this.nmin) this.nmin = new Map((m.net_minutes || []).map(([k, v]) => [k, v]));
    for (const k of this.nmin.keys()) if (k < from) this.nmin.delete(k);
    if (this.nForm) for (const k of this.nForm.keys()) if (k < start) this.nForm.delete(k);
    if (Array.isArray(m.net_minutes)) m.net_minutes = [...this.nmin];
    for (const [block, key, span] of [[this.f.hourly, 'ts', 3600], [this.f.daily, 'dates', 86400]]) {
      if (!block || !Array.isArray(block[key]) || !Array.isArray(block.net_buy)) continue;
      block.net_buy = block[key].map((s, i) => {
        const lo = Date.parse(key === 'dates' ? `${s}T00:00:00Z` : s) / 1000;
        if (lo >= from) return block.net_buy[i];
        if (lo + span <= from) return null;
        const xs = [...this.nmin].filter(([t]) => t >= from && t < lo + span);
        return xs.length ? r2(xs.reduce((sum, [, n]) => sum + n, 0)) : null;
      });
    }
    this.netTk = false;
    m.net_buy_24h = this.nmin.size ? r2([...this.nmin.values()].reduce((a, b) => a + b, 0)) : null;
    if (ticker && (ticker.net_24h === null || (Number.isFinite(ticker.net_from) && ticker.net_from >= start))) this.ticker(ticker);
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

  quoteTimeValid(ts) { return !Number.isFinite(ts) || ts <= (this.now ? this.now() : Date.now()) + 5 * MIN; }

  priceEligible(ts) {
    const first = Date.parse(this.f.market?.first_trade || '');
    return !this.relayFirst || (Number.isFinite(first) && Number.isFinite(ts) && ts >= first);
  }

  change(ms) {
    const m = this.f.market, first = Date.parse(m.first_trade);
    if (this.priceEligible(this.priceAt) && Number.isFinite(m.price) && Number.isFinite(m.launch_price) && m.launch_price > 0) m.since_launch = m.price / m.launch_price - 1;
    else delete m.since_launch;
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
    if (!Number.isFinite(k.c) || !Number.isFinite(k.start) || !this.priceEligible(k.start)) return [];
    if (Date.parse(f.as_of) > k.start) return [];                 // the file already holds this minute
    // A retained close may fill a chart behind its forming candle, but never backdate the current quote.
    const now = this.now ? this.now() : Date.now();
    if (k.start + (k.closed ? MIN : 0) > now || this.closedMinutes.has(k.start) || k.start < this.latestMinute - 1500 * MIN || !this.quoteTimeValid(k.start) || !this.quoteTimeValid(k.ts)) return [];
    if (Number.isFinite(k.ts)) k = { ...k, ts: Math.min(k.ts, now) };
    const priorTime = this.minuteTimes.get(k.start);
    if (Number.isFinite(k.ts) && Number.isFinite(priorTime) && k.ts < priorTime) return [];
    if (Number.isFinite(k.ts)) this.minuteTimes.set(k.start, k.ts);
    if (k.closed) this.closedMinutes.add(k.start);
    if (k.start > this.latestMinute) {
      this.latestMinute = k.start;
      for (const t of this.closedMinutes) if (t < k.start - 1500 * MIN) this.closedMinutes.delete(t);
      for (const t of this.minuteTimes.keys()) if (t < k.start - 1500 * MIN) this.minuteTimes.delete(t);
      // Only the retained window needs per-minute metadata; completed chart arrays remain intact.
      for (const [name, buckets] of this.buckets) {
        const span = this.f.candles?.[name]?.step * MIN;
        for (const t of buckets.keys()) if (t + span <= k.start - 1500 * MIN) buckets.delete(t);
      }
    }
    const observed = Number.isFinite(k.ts) ? k.ts : k.start;
    let moved = false;
    if (!Number.isFinite(this.priceAt) || observed >= this.priceAt) {
      m.price = k.c; this.priceAt = observed; moved = this.refRow();
    }
    const first = Date.parse(m.first_trade);
    this.change(k.start + MIN);
    if (!Number.isFinite(first) || k.start >= first + 5 * MIN) {     // high and low leave out the opening five minutes
      m.high = Number.isFinite(m.high) ? Math.max(m.high, k.h) : k.h;
      m.low = Number.isFinite(m.low) ? Math.min(m.low, k.l) : k.l;
    }
    Object.entries(f.candles || {}).forEach(([name, b]) => this.bar(name, b, k, first));
    // a launch drawn from nothing (launch.js): the launch price once the first five minutes of trading have closed
    const m5 = f.candles && f.candles.m5;
    // (relay5 names it itself, `first.launch_price`: then no candle decides it, audit B06)
    if (f.seed && !this.relayFirst && !Number.isFinite(m.launch_price) && m5 && m5.ts.length && k.closed && k.start + MIN >= Date.parse(m5.ts[0]) + 5 * MIN) {
      m.launch_price = m5.c[0];
      this.change(k.start + MIN);
    }
    // a closed minute is as of its end; one still forming as of when it was pushed
    this.stamp(k.closed ? k.start + MIN : (k.ts || k.start));
    // the net buy card draws the price card's own bars: a new bar is its too (a page switched on by the relay's `first`
    // draws it before any minute has arrived)
    return ['var.t_price', 'var.price', 'var.net'].concat(moved ? ['var.venues'] : []);
  }

  bar(name, b, k, first) {
    const step = b.step * MIN, ps = Math.floor(k.start / step) * step;
    if (name === 'm5' && Number.isFinite(first) && ps >= first + 7 * 24 * 60 * MIN) return;
    if (name === 'm1' && Number.isFinite(first) && ps >= first + 24 * 60 * MIN) return;
    let buckets = this.buckets.get(name);
    if (!buckets) this.buckets.set(name, buckets = new Map());
    let fm = buckets.get(ps), i = b.ts.indexOf(iso(ps));
    // A base's existing bucket is immutable. Only minutes observed in this tab are revised/merged here.
    if (!fm && i >= 0) return;
    if (!fm) {
      const seed = this.seed(ps, name);
      fm = { start: ps, seed, minutes: new Map() };
      buckets.set(ps, fm);
      i = b.ts.findIndex(t => Date.parse(t) > ps); if (i < 0) i = b.ts.length;
      for (const key of ['ts', 'o', 'h', 'l', 'c', 'v', 'n']) if (Array.isArray(b[key])) b[key].splice(i, 0, key === 'ts' ? iso(ps) : key === 'n' ? null : 0);
    }
    const previous = fm.minutes.get(k.start);
    if (previous?.closed) return;
    fm.minutes.set(k.start, { ...k });
    const xs = [...fm.minutes.values()].sort((a, z) => a.start - z.start), last = xs.at(-1), seed = fm.seed;
    b.o[i] = seed ? seed.o : xs[0].o;
    b.h[i] = Math.max(seed ? seed.h : -Infinity, ...xs.map(x => x.h));
    b.l[i] = Math.min(seed ? seed.l : Infinity, ...xs.map(x => x.l));
    b.c[i] = last.c;
    b.v[i] = r2((seed ? seed.v : 0) + xs.reduce((a, x) => a + x.v, 0));
    if (Array.isArray(b.n)) b.n[i] = this.barNet(fm);
    fm.latest = last.start; fm.closed = !!last.closed;
    const current = this.forming.get(name);
    if (!current || ps >= current.start) this.forming.set(name, fm);
  }

  barNet(fm) {
    const xs = [...fm.minutes.values()];
    return xs.every(x => Number.isFinite(x.net)) && (!fm.seed || Number.isFinite(fm.seed.n))
      ? r2((fm.seed ? fm.seed.n : 0) + xs.reduce((n, x) => n + x.net, 0)) : null;
  }

  seed(ps, name) {
    const fine = name === 'h1' && this.f.candles.m5, asOf = Date.parse(this.f.as_of);
    if (!fine || ps >= asOf) return null;
    const ix = fine.ts.map((t, i) => i).filter(i => Date.parse(fine.ts[i]) >= ps && Date.parse(fine.ts[i]) < asOf);
    if (!ix.length) return null;
    return { o: fine.o[ix[0]], h: Math.max(...ix.map(i => fine.h[i])), l: Math.min(...ix.map(i => fine.l[i])), v: ix.reduce((a, i) => a + fine.v[i], 0), n: ix.every(i => Number.isFinite(fine.n?.[i])) ? ix.reduce((a, i) => a + fine.n[i], 0) : null };
  }

  closeAt(t) {
    let best = null;
    Object.values(this.f.candles || {}).forEach(b => b.ts.forEach((s, i) => {
      const close = Date.parse(s) + b.step * MIN;
      if (close <= t && (!best || close > best.t)) best = { t: close, c: b.c[i] };
    }));
    return best && best.c;
  }

  /** A token transfer from the relay: every token figure is the relay ledger's (applyLg); a claim (the distributor
   *  paying someone it does not exclude) adds a row to Latest claims. */
  transfer(e) {
    const from = lc(e.from), to = lc(e.to), amt = +e.tokens, f = this.f;
    if (!(amt > 0)) return [];
    this.stamp(Date.parse(e.ts));
    // relay5 files the latest claims itself (`lgl.claims`, audit B17): the page's own rule over transfers is dropped
    if (this.claimsFromLedger) return [];
    const dist = lc((f.token && f.token.distributor) || (f.live && f.live.distributor)), ex = new Set(((f.chain && f.chain.exclude) || []).map(lc));
    if (!dist || from !== dist || ex.has(to)) return [];
    f.claims_latest = [{ ts: e.ts, tokens: r2(amt), wallet: to, tx: e.tx || null }].concat(f.claims_latest || []).slice(0, 5);
    return ['var.claimed'];
  }

  /** The relay's ledger (relay4, spec 48): `lg`, the token's figures in the base file's own shapes, whole or merged by
   *  part by the reader. While it runs it is the only source of every token figure: the page's own token ledger
   *  (transfer's token half, tier two) applies nothing. A part the relay sends as null (a launch fact it needs is
   *  missing) is missing data on the page: its cards are hidden by their own rule, never shown as zero. */
  applyLg(lg, parts = null) {
    const f = this.f;
    if (!lg || typeof lg !== 'object') return [];
    this.lgOn = true;
    this.lgLast = lg;
    // `parts`: the top-level keys a frame changed (relay.js hands them on; audit E04): only those are applied, so a frame
    // that moves only the ledger's time redraws no card. Whole (a snapshot, a base taken over) without it.
    const has = k => (parts ? parts.includes(k) : k in lg);
    const ids = new Set(), copy = o => (o ? JSON.parse(JSON.stringify(o)) : null);
    if (has('genesis_distribution')) {
      const previous = f.genesis_distribution, distribution = lg.genesis_distribution;
      f.genesis_distribution = copy(distribution);
      if (previous?.distributed_at !== distribution?.distributed_at || JSON.stringify(previous?.waves) !== JSON.stringify(distribution?.waves)) {
        f.genesis_retention = readGenesisHolding(f.genesis_distribution, this.lgsLast);
        ids.add('var.claimed');
      }
      ['var.t_claimed', 'var.t_recipients', 'var.t_held', 'var.t_venues', 'var.t_exited', 'var.where', 'var.bands'].forEach(id => ids.add(id));
    }
    if (has('genesis')) {
      f.genesis = copy(lg.genesis);
      ['var.t_claimed', 'var.t_held', 'var.t_venues', 'var.t_exited', 'var.claimed', 'var.bands'].forEach(x => ids.add(x));
    }
    if (has('did')) { f.did = copy(lg.did); ids.add('var.where'); }
    if (has('bands')) { f.bands = copy(lg.bands); ids.add('var.bands'); }
    if (has('holders')) {
      // its count, bands, changes and largest wallets; the largest holders' list comes with `lgl`
      const top = f.holders && f.holders.top;
      f.holders = lg.holders ? { ...copy(lg.holders), ...(top && !lg.holders.top ? { top } : {}) } : null;
      ['var.t_holders', 'var.t_wallets', 'var.holder_bands', 'var.holders_top'].forEach(x => ids.add(x));
    }
    if (has('burn')) {
      f.burn = lg.burn ? { ...copy(lg.burn), list: (lg.burn.list || []).filter(r => Date.parse(r.ts) >= SANE).map(r => ({ ...r })) } : null;
      if (f.burn) this.burnDays();
      ['var.burn', 'var.burn_days', 'var.price'].forEach(x => ids.add(x));
    }
    const previous = f.ledger_as_of;
    chartSource(f, 'ledger_as_of', Number.isFinite(utcTime(lg.ts)) ? lg.ts : null);
    if (f.ledger_as_of) this.stamp(Date.parse(f.ledger_as_of));
    // A change inside the same hour moves just the header. Crossing an hour can reveal or mask a series point.
    const legacy = f.ledger_hours === undefined && (f.hourly?.ts?.length || f.daily?.dates?.length);
    const baseAt = legacy ? Date.parse(f.fallback?.lg?.ts || f.as_of) : NaN;
    const partialChanged = (baseAt <= Date.parse(previous)) !== (baseAt <= Date.parse(f.ledger_as_of));
    if ((f.ledger_hours || legacy) && (hourOf(previous) !== hourOf(f.ledger_as_of) || partialChanged)) {
      ids.add('var.claimed'); ids.add('var.holders');
    }
    return [...ids];
  }

  /** The relay's two lists (`lgl`): the largest recipients (the base's `top`) and the largest holders (`holders.top`). */
  applyLgl(lgl, parts = null) {
    const f = this.f;
    if (!lgl || typeof lgl !== 'object') return [];
    this.lglLast = lgl;
    const ids = [], has = k => (parts ? parts.includes(k) : k in lgl);
    if (has('genesis_recipients')) {
      f.genesis_recipients = lgl.genesis_recipients ? structuredClone(lgl.genesis_recipients) : null;
      ids.push('var.top');
    }
    if (has('recipients')) { f.top = lgl.recipients ? lgl.recipients.map(r => JSON.parse(JSON.stringify(r))) : null; ids.push('var.top'); }
    // the latest claims as the ledger files them (relay5, audit B17): a payment to an excluded address is none, a late
    // distributor counts; null while claims are unknown (the list is then not drawn). relay4 sends none: transfers decide
    if (has('claims')) {
      this.claimsFromLedger = true;
      f.claims_latest = Array.isArray(lgl.claims) ? lgl.claims.slice(0, 5).map(c => ({ ts: c.ts, tokens: r2(+c.tokens), wallet: lc(c.address), tx: c.tx || null })) : null;
      ids.push('var.claimed');
    }
    if (has('holders')) {
      if (lgl.holders) f.holders = { ...(f.holders || {}), top: lgl.holders.map(r => ({ ...r })) };
      else if (f.holders) f.holders.top = null;
      ids.push('var.holders_top');
    }
    return ids;
  }

  /** The relay's hourly series (`lgs`: ts, claimed_share, held_share, holders, joined, left), put in place by hour in the
   *  page's own hourly block (its market line stays), and each day's from its hours (the count at its last hour, the
   *  sums of joined and left). A page with no hourly block yet (a launch drawn from nothing, the hourly fallback) takes
   *  its hours and days from the first well-formed series it is sent (audit B16). `from`: the first index a frame's tail
   *  changed (relay.js; audit E01): only those hours, and the days that hold them, are written, by an index of the hours,
   *  so a new hour costs one hour and one day whatever the series' length. */
  applyLgs(lgs, from = 0) {
    const f = this.f;
    if (!lgs || !Array.isArray(lgs.ts)) return [];
    if (!f.hourly || !Array.isArray(f.hourly.ts)) {
      if (!lgs.ts.every((h, i) => typeof h === 'string' && HOUR.test(h) && (i === 0 || h > lgs.ts[i - 1]))) return [];
      f.hourly = { ts: [] };
      from = 0;
    }
    const hr = f.hourly;
    // The chart reads the financial source directly. The shared hours still hold the market's own columns.
    if (LEDGER_HOURS.some(k => lgs[k] === null && this.lgsLast?.[k] !== null)) from = 0;
    const genesisChanged = GENESIS_WAVE_SERIES.some(keys => keys.some(key => lgs[key] !== this.lgsLast?.[key]));
    if (genesisChanged) f.genesis_retention = readGenesisHolding(f.genesis_distribution, lgs);
    this.lgsLast = lgs;
    chartSource(f, 'ledger_hours', lgs);
    for (const k of LEDGER_HOURS) if (!Array.isArray(hr[k])) hr[k] = hr.ts.map(() => null);
    let ix = this.hourIndex(hr), added = false;
    const touched = new Set();
    for (let n = Math.max(0, from); n < lgs.ts.length; n++) {
      const h = lgs.ts[n];
      let i = ix.get(h);
      if (i === undefined) {
        // a new hour: at the end (an hour before the last puts the block in order again, once)
        const last = hr.ts[hr.ts.length - 1];
        hr.ts.push(h);
        Object.keys(hr).forEach(k => { if (k !== 'ts' && Array.isArray(hr[k])) hr[k].push(NO_CARRY.has(k) ? null : hr[k][hr[k].length - 1] ?? null); });
        i = hr.ts.length - 1;
        ix.set(h, i); this.hixN = hr.ts.length;
        if (last !== undefined && h < last) { this.sortHours(hr); n = Math.max(0, from) - 1; touched.clear(); ix = this.hourIndex(hr); continue; }
      }
      for (const k of LEDGER_HOURS) if (lgs[k] === null || Array.isArray(lgs[k])) hr[k][i] = lgs[k]?.[n] ?? null;
      touched.add(i);
    }
    if (!touched.size) return genesisChanged ? ['var.claimed'] : [];
    // each day that holds a written hour, from its hours (contiguous: the block is in order)
    const d = f.daily || (f.daily = { dates: [] });
    if (Array.isArray(d.dates)) {
      const days = new Map();
      for (const i of touched) { const day = hr.ts[i].slice(0, 10); if (!days.has(day)) days.set(day, i); }
      const n0 = d.dates.length;
      for (const [day, i] of days) this.dayFromHours(d, hr, day, i);
      added = d.dates.length > n0;
    }
    // a day added from the hours takes its burns where the ledger's list covers it (burnDays), unknown elsewhere
    if (added && f.burn && Array.isArray(f.burn.list) && f.burn.list.length) this.burnDays();
    return ['var.claimed', 'var.holders'];
  }

  /** The index of the hourly block's hours (kept while the block and its length are the same). */
  hourIndex(hr) {
    if (this.hixFor !== hr || this.hixN !== hr.ts.length) { this.hix = new Map(hr.ts.map((h, i) => [h, i])); this.hixFor = hr; this.hixN = hr.ts.length; }
    return this.hix;
  }

  sortHours(hr) {
    const order = hr.ts.map((h, i) => [h, i]).sort((a, z) => (a[0] < z[0] ? -1 : 1)).map(([, i]) => i);
    Object.keys(hr).forEach(k => { if (Array.isArray(hr[k]) && hr[k].length === order.length) hr[k] = order.map(i => hr[k][i]); });
    this.hixFor = null;
  }

  /** One day of the daily block from its hours around index i: the count at its last hour holding one, joined and left
   *  summed (null where no hour holds one). A day the block lacks is added in order (its other figures unknown). */
  dayFromHours(d, hr, day, i) {
    let a = i, z = i;
    while (a > 0 && hr.ts[a - 1].slice(0, 10) === day) a--;
    while (z < hr.ts.length - 1 && hr.ts[z + 1].slice(0, 10) === day) z++;
    for (const k of ['holders', 'joined', 'left']) if (!Array.isArray(d[k]) || d[k].length !== d.dates.length) d[k] = d.dates.map((_, j) => (Array.isArray(d[k]) ? d[k][j] ?? null : null));
    let j = this.dayIndex(d).get(day);
    if (j === undefined) {
      const last = d.dates[d.dates.length - 1];
      d.dates.push(day);
      Object.keys(d).forEach(k => { if (k !== 'dates' && Array.isArray(d[k])) d[k].push(NO_CARRY.has(k) ? null : d[k][d[k].length - 1] ?? null); });
      if (last !== undefined && day < last) {
        const order = d.dates.map((x, n) => [x, n]).sort((p, q) => (p[0] < q[0] ? -1 : 1)).map(([, n]) => n);
        Object.keys(d).forEach(k => { if (Array.isArray(d[k]) && d[k].length === order.length) d[k] = order.map(n => d[k][n]); });
      }
      this.dixFor = null;
      j = this.dayIndex(d).get(day);
    }
    let held = null;
    for (let x = z; x >= a; x--) if (hr.holders[x] != null) { held = hr.holders[x]; break; }
    d.holders[j] = held;
    for (const k of ['joined', 'left']) {
      let sum = null;
      for (let x = a; x <= z; x++) if (hr[k][x] != null) sum = (sum || 0) + hr[k][x];
      d[k][j] = sum;
    }
  }

  dayIndex(d) {
    if (this.dixFor !== d || this.dixN !== d.dates.length) { this.dix = new Map(d.dates.map((x, j) => [x, j])); this.dixFor = d; this.dixN = d.dates.length; }
    return this.dix;
  }

  /** The burn chart's days and the price chart's first burn from the relay's burn list (the latest 100, newest first):
   *  each day the list holds whole (every burn when it holds them all, else the days after its oldest) is its sum. */
  burnDays() {
    const f = this.f, b = f.burn, d = f.daily, list = b.list || [];
    if (d && Array.isArray(d.dates) && b.days && Array.isArray(b.days.tokens) && /^\d{4}-\d{2}-\d{2}$/.test(b.days.from || '')) this.burnByDay(b.days);
    if (!d || !Array.isArray(d.dates) || !list.length) return;
    if (b.days) { this.firstBurn(); return; }
    const whole = !(b.transfers > list.length), oldest = list[list.length - 1].ts.slice(0, 10), sums = new Map();
    for (const r of list) sums.set(r.ts.slice(0, 10), (sums.get(r.ts.slice(0, 10)) || 0) + r.tokens);
    for (const day of sums.keys()) if (!d.dates.includes(day)) {
      d.dates.push(day);
      Object.keys(d).forEach(k => { if (k !== 'dates' && Array.isArray(d[k])) d[k].push(k === 'burned' ? 0 : NO_CARRY.has(k) ? null : d[k][d[k].length - 1] ?? null); });
    }
    const order = d.dates.map((x, i) => [x, i]).sort((a, z) => (a[0] < z[0] ? -1 : 1));
    if (order.some(([, i], k) => i !== k)) Object.keys(d).forEach(k => { if (Array.isArray(d[k])) d[k] = order.map(([, i]) => d[k][i]); });
    if (!Array.isArray(d.burned)) d.burned = d.dates.map(() => 0);
    d.dates.forEach((day, i) => { if (whole || day > oldest) d.burned[i] = r2(sums.get(day) || 0); });
    this.firstBurn();
  }

  /** The price chart's `First burn` marker: the oldest burn, once the list holds every burn. */
  firstBurn() {
    const f = this.f, b = f.burn, list = b.list || [], ev = f.events || (f.events = []);
    if (list.length && !(b.transfers > list.length) && !ev.some(e => e.label === 'First burn')) ev.push({ ts: list[list.length - 1].ts.slice(0, 16) + 'Z', label: 'First burn', on: 'price' });
  }

  /** Each UTC day's burned tokens as the ledger counts them (relay5 `lg.burn.days` {from, tokens}, audit B20): from its
   *  first day to the day in progress; a day before `from` is unknown (null), a 0 inside is 0. Never summed from the
   *  latest burns the list holds. */
  burnByDay(days) {
    const d = this.f.daily, D = 864e5, t0 = Date.parse(days.from + 'T00:00:00Z');
    const want = new Map(days.tokens.map((v, i) => [new Date(t0 + i * D).toISOString().slice(0, 10), v == null ? null : r2(+v)]));
    for (const day of want.keys()) if (!d.dates.includes(day)) {
      d.dates.push(day);
      Object.keys(d).forEach(k => { if (k !== 'dates' && Array.isArray(d[k])) d[k].push(NO_CARRY.has(k) ? null : d[k][d[k].length - 1] ?? null); });
    }
    const order = d.dates.map((x, i) => [x, i]).sort((a, z) => (a[0] < z[0] ? -1 : 1));
    if (order.some(([, i], k) => i !== k)) Object.keys(d).forEach(k => { if (Array.isArray(d[k]) && d[k].length === order.length) d[k] = order.map(([, i]) => d[k][i]); });
    this.dixFor = null;
    d.burned = d.dates.map(day => (want.has(day) ? want.get(day) : null));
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
    this.tmin.set(m, addUsdc(this.tmin.get(m) ?? 0, e.usd));
    this.treasuryAt(t);
    const day = e.ts.slice(0, 10), d = this.f.treasury_daily;
    if (day === T.day) this.today(this.tdayUnits + usdcUnits(e.usd));
    else if (d) {
      const i = d.dates.indexOf(day), units = this.treasuryDayUnits(day);
      if (i >= 0) d.inflow[i] = units == null ? addUsdc(d.inflow[i], e.usd) : units / USDC_SCALE;
    }
    if (Number.isFinite(this.launchAt)) this.sinceAt(this.launchAt);
    const top = (T.latest || [])[0];
    if (top && e.tx && top.tx === e.tx) top.usd = addUsdc(top.usd, e.usd);
    else T.latest = [{ ts: e.ts, usd: e.usd, tx: e.tx || null }].concat(T.latest || []).slice(0, 5);
    if (Number.isFinite(e.block)) T.block = Math.max(T.block || 0, e.block);
    return BURN_CARDS;
  }

  /** Today's money for buyback and burn: one value, written in one place, that the card's figure beside its headline,
   *  its chart's last bar and the first row of the days card all read (`treasury.today`, today's `treasury_daily`). */
  today(units) {
    // the running total is kept exact; what the cards read is that total to the cent, one value in both places
    const T = this.f.treasury, d = this.f.treasury_daily, x = Math.round(units / (USDC_SCALE / 100)) / 100;
    this.tdayUnits = units;
    T.today = x;
    if (d && d.dates[d.dates.length - 1] === T.day) d.inflow[d.inflow.length - 1] = x;
  }

  treasuryDayUnits(day) {
    const T = this.f.treasury, start = Date.parse(day + 'T00:00Z') / 1000;
    const minute = Math.floor(Date.parse(T.as_of) / 60000) * 60;
    // A covered minute series can restore the fractional cents of a published daily total.
    if (!Number.isFinite(T.minutes_from) || !(start >= Math.max(T.minutes_from, minute - 2879 * 60))) return null;
    let units = 0;
    for (const [k, v] of this.tmin) if (k >= start && k < start + 86400) units += usdcUnits(v);
    return units;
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
    if (Number.isFinite(this.sinceT) && ms === this.sinceT) {
      const was = T.since_launch;
      T.since_launch = Number.isFinite(this.sinceBase) ? r2(this.sinceBase + this.tLive) : null;
      return was !== T.since_launch ? ['var.t_burn_all'] : [];
    }
    const origin = ms / 1000;
    if ('minutes_from' in T || 'hours_from' in T || (T.since && !this.f.rehearsal)) {
      const covered = origin % 60 === 0 && Number.isFinite(T.minutes_from) && origin >= T.minutes_from ||
        origin % 3600 === 0 && Number.isFinite(T.hours_from) && origin >= T.hours_from;
      if (!covered) {
        const was = T.since_launch; T.since_launch = null;
        return was !== null ? ['var.t_burn_all'] : [];
      }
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

  spendIncomplete(day) { return this.spendGaps.some(g => day >= g.from && (!g.through || day <= g.through)); }

  openSpendGap(at) {
    if (!Number.isFinite(at) || this.spendGaps.at(-1)?.through === null) return [];
    this.spendGaps.push({ from: isoS(at).slice(0, 10), through: null });
    const d = this.f.treasury_daily;
    if (!d?.spend) return [];
    d.spend = d.spend.map((v, i) => this.spendIncomplete(d.dates[i]) ? null : v);
    return ['var.burn', 'var.burn_days'];
  }

  closeSpendGap(at) {
    const g = this.spendGaps.at(-1);
    if (g?.through === null && Number.isFinite(at)) {
      const day = isoS(at).slice(0, 10);
      g.through = day < g.from ? g.from : day;
    }
  }

  /** Individual outgoing transfers can be kept from a retained suffix. Only contiguous delivery can contribute to a
   *  spend bar, and only on an unaffected day and to a destination already named in buy_to. */
  treasuryOut(e, receiptOnly = false) {
    const T = this.f.treasury;
    if (!T || !(e.usd > 0)) return [];
    const position = Number.isSafeInteger(e.block) && Number.isSafeInteger(e.index) ? { block: e.block, index: e.index } : null;
    const held = T.outs || [], duplicate = position && held.some(r => r.block === e.block && r.index === e.index);
    const ids = ['var.burn', 'var.burn_days'];
    if (!duplicate) {
      const item = { ts: e.ts, usd: e.usd, tx: e.tx || null, to: lc(e.to), ...position };
      T.outs = [item, ...held].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts) ||
        (b.block ?? -1) - (a.block ?? -1) || (b.index ?? -1) - (a.index ?? -1)).slice(0, 5);
    }
    const day = e.ts.slice(0, 10);
    const d = this.f.treasury_daily, buy = new Set((T.buy_to || []).map(lc));
    if (receiptOnly || this.spendIncomplete(day)) return duplicate ? [] : ids;
    if (!d || !buy.has(lc(e.to))) return [];
    this.treasuryAt(Math.floor(Date.parse(e.ts) / 1000));
    if (!d.spend) d.spend = d.dates.map(() => null);
    const i = d.dates.indexOf(day);
    if (i >= 0) d.spend[i] = addUsdc(d.spend[i] ?? 0, e.usd);
    return ids;
  }

  /** The treasury's clock at unix time t (a transfer's block, or the head block a poll read): minutes before the 24 hours
   *  to it drop out of the 24-hour figure; a new UTC day starts today's total and bar at zero. */
  treasuryAt(t) {
    const T = this.f.treasury;
    if (!T || !Number.isFinite(t)) return [];
    // A delayed receipt keeps its own day but must not rewind the rolling window's observation time.
    t = Math.max(t, Number.isFinite(Date.parse(T.as_of)) ? Date.parse(T.as_of) / 1000 : t);
    if (!this.tmin) {
      this.tmin = new Map(T.minutes || []);
      this.tsum = T.inflow_24h || 0;
      this.today(this.treasuryDayUnits(T.day) ?? usdcUnits(T.today || 0));
      // the hours before the minutes (since launch on a long view); a minute that leaves the 48 hours joins its hour
      this.thours = new Map((T.hours || []).map(([h, v]) => [h, v]));
    }
    const m = Math.floor(t / 60) * 60;
    // the minutes of 48 hours: the 24 hours to now and the 24 before them (the tile's change, spec 42)
    let currentUnits = 0, previousUnits = 0;
    for (const [k, v] of this.tmin) {
      if (k <= m - 2880 * 60) { this.tmin.delete(k); const h = k - k % 3600; this.thours.set(h, (this.thours.get(h) || 0) + v); }
      else if (k <= m - 1440 * 60) previousUnits += usdcUnits(v);
      else currentUnits += usdcUnits(v);
    }
    const sum = currentUnits / USDC_SCALE, prev = previousUnits / USDC_SCALE;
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

  stamp(ms) { if (Number.isFinite(ms) && (!this.at || ms > Date.parse(this.at))) { this.at = isoS(ms); this.f.live_at = this.at; } }
}

/** Whether ledger figures `a` are newer than `b`: a later block, or the same block at a later time (audit B08). */
export const newerLg = (a, b) => (Number.isFinite(a.block) && Number.isFinite(b.block) && a.block !== b.block ? a.block > b.block : String(a.ts || '') > String(b.ts || ''));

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
 *  burn a list. Null when the relay follows no venue (the same rule: tests/launch-facts.test.mjs). */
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

/** Start the page's live tier on the file the cards read (`file`: the hourly fallback, the relay's figures as of its time;
 *  a preview's base; or, before launch, nothing, when the page starts from a seed made from the launch facts). `relay`
 *  {stream, state} reads the relay, the one source of every live figure (spec 36): the venues' prices and trades, the
 *  token's figures from its ledger (spec 48: `lg`, `lgl`, `lgs`), the claims for Latest claims and the treasury's money.
 *  `redraw(ids)` redraws those cards at most four times a second, `status()` is told when the header changes.
 *  `onStage(stage, file)`: 'trading' at the first trade. The launch facts come from the relay's snapshot (`launch`), and
 *  from the launch file only while the relay cannot be reached. `rereadBase()` reads the treasury again after a gap or,
 *  with `watchTreasury`, while its reader is stale. Returns the mutable page state and `stop()`. */
export function start({ file, relay = null, relayOpts = {}, launch = null, redraw, status, rereadLaunch = null, rereadBase = null,
  watchTreasury = false, strictTreasury = false, onStage = () => {}, requirePublicArm = false, initialPublicArm = false,
  confirmPublicArm = null, onPublicArm = () => {} }) {
  let publicArmed = !requirePublicArm || initialPublicArm;
  // the hourly fallback (var_live.json once the token trades, spec 48: the relay's figures saved by the publish job) is not
  // a base: the page starts as from the relay's launch facts it carries, and shows those figures only when neither the
  // socket nor the snapshot answers (useFallback)
  if (strictTreasury && file.treasury && !validTreasuryBase(file, Date.now())) {
    file = { ...file, treasury: null, treasury_daily: null };
  }
  const fb = file.fallback || null;
  const based = !!file.token && !file.seed && !fb;
  let L = launch || (fb && fb.launch ? relayLaunch(fb.launch) : null);
  if (!based && !L && !relay) return null;
  let doc = based ? file : seedDoc(L || { at: '2000-01-01T00:00Z', venues: [{ venue: 'bybit', symbol: 'VARUSDT' }] }, { treasury: file.treasury, treasury_daily: file.treasury_daily }, file.rehearsal || null);
  // the treasury base's latest inflows, by the same rule: nothing dated before 2020 is listed
  if (doc.treasury) cleanTreasuryLatest(doc.treasury);
  if (!based && !L) doc.unarmed = true;              // no launch facts yet: nothing is shown until they come
  const ledger = new Ledger(doc), up = new Set();
  let ledgerClaimsRequired = !!(fb && (fb.launch?.claims_source === 'ledger' || 'first' in fb));
  ledger.claimsFromLedger = ledgerClaimsRequired;
  // Only the explicit recorded rehearsal uses a replay clock; normal public/private readers use wall time.
  ledger.now = relayOpts.market ? () => Infinity : () => Date.now();
  const state = { on: false, at: null, priceTs: null, priceFresh: false, marketClock: null, treasuryComplete: false, treasuryProcessed: false, stage: based ? 'base' : 'before', file: doc, stop() {} };
  state.treasuryLiveUntil = () => state.on && state.treasuryComplete && state.treasuryProcessed && state.treasuryUp !== false &&
    Number.isFinite(state.treasuryTs) ? state.treasuryTs + TREASURY_STALE_MS : null;
  state.ledgerClock = (now = Date.now()) => {
    const ts = Date.parse(state.ledger?.ts);
    if (!(ts >= SANE) || (!relayOpts.market && ts > now)) return { at: null, liveUntil: null };
    const liveUntil = state.on && state.ledger.status === 'live' ? (relayOpts.market ? Infinity : ts + LEDGER_STALE_MS) : null;
    return { at: isoS(ts), liveUntil };
  };
  const sources = [];
  let pending = new Set(), timer = 0, last = 0, clock = null, lastTicker = null, lastMarket = null, lastLg = null, lastLgl = null, lastLgs = null, src = null, fallback = null;
  // relay5 names the first trade itself (`first`, audit B06): once it has said anything (null too), no candle decides it,
  // and the minutes seen before it are held for the moment it names the trade
  let relayFirst = false, liveFirst = false, held = [], heldForming = null;
  let sourceEpoch = null, sourceIdentity = null, observedRevision = null, payoutWire;
  let treasuryBlock = Number.isFinite(doc.treasury?.block) ? doc.treasury.block : null;
  let treasuryBaseBlock = !strictTreasury || doc.treasury?.coverage ? treasuryBlock : null;
  let outgoingAt = Date.parse(doc.treasury?.as_of), outgoingGapFloor = null;
  const acceptTreasuryHead = h => treasuryHeadValid(h, ledger.now(), strictTreasury) &&
    (h.n < (treasuryBaseBlock ?? -1) || h.ts * 1000 >= (state.treasuryTs ?? 0));
  let treasuryNeed = null, baseReading = false, baseTimer = 0, baseAbort = null, stopped = false;
  const restartTreasury = (r, block) => {
    // The hourly file puts a floor on incoming payments. Outbound must still read the relay's full retained suffix.
    const p = r.treasury;
    const skip = strictTreasury && treasuryNeed !== null && p && p.block + (p.index === Infinity ? 1 : 0) < treasuryNeed;
    const treasury = skip ? treasuryNeed - 1 : block;
    treasuryNeed = null;
    src.restart({ chain: r.chain, treasury, bar: r.lastBar });
  };
  const needsBase = () => treasuryNeed !== null || (watchTreasury && state.stage !== 'before' && (state.treasuryLiveUntil() ?? -Infinity) < Date.now());
  const scheduleBase = () => {
    clearTimeout(baseTimer);
    if (!stopped && rereadBase && (watchTreasury || treasuryNeed !== null)) baseTimer = setTimeout(retryBase, TREASURY_BASE_POLL_MS);
  };
  const retryBase = () => {
    if (stopped || !rereadBase || baseReading) return;
    if (!needsBase()) { scheduleBase(); return; }
    baseReading = true;
    const ctl = new AbortController(); baseAbort = ctl;
    let readTimer;
    Promise.race([Promise.resolve().then(() => rereadBase({ signal: ctl.signal })),
      new Promise(resolve => { readTimer = setTimeout(() => { ctl.abort(); resolve(null); }, 5000); })]).then(b => {
      if (stopped || !needsBase()) return;
      if (strictTreasury && !validTreasuryBase(b, Date.now(), true)) return;
      const T = b && b.treasury, n = T && T.block, days = b && b.treasury_daily;
      const r = src?.reader, p = r?.treasury, at = Date.parse(T?.as_of), prior = doc.treasury, priorAt = Date.parse(prior?.as_of);
      if (r && treasuryNeed !== null && n === treasuryBaseBlock && n >= treasuryNeed - 1 && at === priorAt &&
          (!p || p.block < n)) {
        restartTreasury(r, n);
        return;
      }
      if (!Number.isSafeInteger(n) || n < 0 || T.index != null || n < (treasuryNeed ?? 0) - 1 || n < (treasuryBlock ?? -1) ||
        (n === treasuryBlock && treasuryBaseBlock !== null) ||
        (p && (n < p.block || (n === p.block && p.index === Infinity))) || !(at >= SANE) || at < priorAt ||
        at < (state.treasuryTs ?? -Infinity) ||
        !Number.isFinite(T.inflow_24h) || !Number.isFinite(T.today) || !Array.isArray(T.minutes) ||
        !Array.isArray(days?.dates) || !Array.isArray(days.inflow) || days.dates.length !== days.inflow.length ||
        days.dates.at(-1) !== isoS(at).slice(0, 10) || T.day !== days.dates.at(-1) || days.inflow.at(-1) !== T.today) return;
      cleanTreasuryLatest(T);
      if (strictTreasury && treasuryBaseBlock !== null && prior?.latest?.length) {
        const retained = new Map(T.latest.map(row => [lc(row.tx), row]));
        const oldest = Date.parse(T.latest.at(-1)?.ts) || -Infinity;
        if (prior.latest.some(row => {
          const other = retained.get(lc(row.tx)), when = Date.parse(row.ts);
          return other ? when !== Date.parse(other.ts) || Math.abs(row.usd - other.usd) > 0.000001
            : T.latest.length < 5 || when > oldest;
        })) return;
      }
      // A published cash base covers incoming transfers only. Keep the outgoing activity and recognized spend
      // we already observed, without populating unknown days or extending the relay's outgoing coverage.
      if (strictTreasury) {
        T.outs = prior?.outs || [];
        T.buy_to = prior?.buy_to || [];
        clearReceiptTail();
        delete days.spend;
        const d = doc.treasury_daily;
        if (d?.spend) {
          const spend = new Map(d.dates.map((date, i) => [date, d.spend[i]]));
          days.spend = days.dates.map(date => ledger.spendIncomplete(date) ? null : spend.get(date) ?? null);
        }
      }
      doc.treasury = T; doc.treasury_daily = days;
      ledger.tmin = null;
      treasuryBlock = treasuryBaseBlock = n; state.treasuryTs = at; state.treasuryProcessed = false;
      if (r && (treasuryNeed !== null || !r.treasuryComplete)) {
        // An unjoined reader needs a retained tail. A stale but joined stream keeps its venue and ledger state.
        restartTreasury(r, n);
      } else if (r && !strictTreasury) r.treasury = { block: n, index: Infinity };
      mark(BURN_CARDS); since(); status();
    }).catch(() => {}).finally(() => {
      clearTimeout(readTimer); if (baseAbort === ctl) baseAbort = null;
      baseReading = false;
      scheduleBase();
    });
  };
  const retracted = new Set();
  const identityOf = f => [typeof f?.chain === 'string' ? f.chain : f?.chain?.name || null, lc(f?.token) || null];
  // the newest ticker and exchanges' figures applied from the relay (the hourly file never replaces them, audit B08)
  let seenTk = null, seenMarket = null;
  const flush = () => { timer = 0; last = performance.now(); const ids = [...pending]; pending = new Set(); state.at = ledger.at; redraw(ids); status(); };
  const mark = ids => {
    if (state.stage === 'before') return;
    ids.forEach(x => pending.add(x));
    if (!ids.length || timer) return;
    timer = setTimeout(flush, Math.max(0, 250 - (performance.now() - last)));
  };
  const payoutFacts = launch => {
    const [chain, contract] = identityOf(launch), payout_history = launch?.payout_history;
    return typeof chain === 'string' && chain && /^0x[0-9a-f]{40}$/.test(contract || '') && validPayoutHistory(payout_history)
      ? { chain, contract, payout_history } : null;
  };
  const setPayoutHistory = history => {
    if (JSON.stringify(doc.genesis_payout_history ?? null) === JSON.stringify(history)) return;
    if (history) doc.genesis_payout_history = history;
    else delete doc.genesis_payout_history;
    if (state.stage !== 'before') redraw(['var.traded_again']);
  };
  const clearReceiptTail = () => {
    if (!treasuryReceiptTail(doc.treasury)) return;
    setTreasuryReceiptTail(doc.treasury, null);
    mark(['var.burn']);
  };
  // since launch: the launch moment on the treasury's own clock is now less the market time run since the first trade
  // (production: the first trade itself; a preview's market clock, or a still rehearsal's own time, as of)
  const since = () => {
    if (state.stage === 'before' || !doc.treasury || (strictTreasury && treasuryBaseBlock === null) || !doc.market?.first_trade) return;
    const ft = Date.parse(doc.market.first_trade), mkt = clock != null ? clock : doc.rehearsal ? Date.parse(doc.as_of) : Date.now();
    if (Number.isFinite(ft) && Number.isFinite(mkt)) mark(ledger.sinceAt(clock != null || doc.rehearsal ? Date.now() - Math.max(0, mkt - ft) : ft));
  };
  const go = stage => { state.stage = stage; state.file = doc; onStage(stage, doc); clearTimeout(timer); timer = 0; pending = new Set(); state.at = ledger.at; redraw(null); status(); };
  // the token named in the launch facts: its contract, distributor, chain and supply on the page (its figures are the
  // relay ledger's)
  const learnToken = () => { if (!based && state.stage !== 'before' && L && L.token && !(doc.token && doc.token.contract)) { named(doc, L, false); go('token'); } };
  const validLedger = lg => !!(lg && utcTime(lg.ts) <= ledger.now());
  const requireLedgerClaims = () => {
    ledgerClaimsRequired = true;
    if (!ledger.claimsFromLedger) {
      ledger.claimsFromLedger = true;
      if (doc.claims_latest) { doc.claims_latest = null; mark(['var.claimed']); }
    }
    if (!validLedger(lastLg)) clearLedger(new Set(['lg', 'lgl', 'lgs']));
  };
  const ledgerParts = () => {
    if (lastLg) mark(ledger.applyLg(lastLg));
    if (lastLgl) mark(ledger.applyLgl(lastLgl));
    if (lastLgs) mark(ledger.applyLgs(lastLgs));
  };
  // the first trade from the relay's `first` {trade, launch_price, launch_price_at} (relay5, audit B06): the switch, the
  // `First trade` marker and the launch price come from it, never from the first candle this tab happens to see (a page
  // opened twenty minutes after the first trade used to date it then). null: none yet. The minutes held before it from
  // its own minute on are drawn with it.
  const priceDate = () => {
    if (Number.isFinite(ledger.priceAt) && ledger.priceEligible(ledger.priceAt) && Number.isFinite(doc.market?.price)) { state.priceTs = ledger.priceAt; state.priceFresh = true; }
  };
  const replayMinute = k => { if (ledger.kline(k).length && Number.isFinite(k.net)) ledger.netMinute(k.start, k.net, !!k.closed); };
  const takeFirst = v => {
    relayFirst = true; liveFirst = true; ledger.relayFirst = true;
    state.first = v || null;
    const t = v ? Date.parse(v.trade || '') : NaN, lp = v && Number.isFinite(v.launch_price) ? v.launch_price : null;
    if (!Number.isFinite(t)) {
      if (state.stage !== 'before') {
        // A corrected schedule can withdraw the opening. Keep source minutes for a later evidenced correction, but
        // return to the before-launch state now; an old hourly file must not resurrect the withdrawn price/return.
        const m1 = doc.candles && doc.candles.m1;
        if (m1) {
          const minutes = m1.ts.map((ts, i) => ({ start: Date.parse(ts), o: m1.o[i], h: m1.h[i], l: m1.l[i], c: m1.c[i], v: m1.v[i],
            net: m1.n?.[i] ?? null, ts: ledger.minuteTimes.get(Date.parse(ts)), closed: ledger.closedMinutes.has(Date.parse(ts)) || i < m1.ts.length - 1 })).slice(-1500);
          held = minutes.filter(k => k.closed); heldForming = minutes.findLast(k => !k.closed) || null;
        }
        lastTicker = seenTk || lastTicker; lastMarket = seenMarket || lastMarket;
        const fresh = seedDoc(L || { at: null, venues: [{ venue: 'bybit', symbol: 'VARUSDT' }] },
          { treasury: doc.treasury, treasury_daily: doc.treasury_daily }, doc.rehearsal || null);
        for (const k of Object.keys(doc)) delete doc[k];
        Object.assign(doc, fresh);
        if (!L) doc.unarmed = true;
        ledger.reset(doc); ledger.relayFirst = true;
        ledger.nmin = null; ledger.nForm = null; ledger.netTk = false;
        ledger.launchAt = null;
        if (doc.treasury) doc.treasury.since_launch = null;
        go('before');
      } else go('before'); // cold hourly files may still name a token: the public route must receive the retraction too
      return;
    }
    const start = Math.floor(t / MIN) * MIN;
    if (!Number.isFinite(state.priceTs) || state.priceTs < start) { state.priceTs = null; state.priceFresh = false; }
    if (state.stage === 'before') {
      if (doc.unarmed || !L) return;              // taken again when the launch facts come (sink.launch)
      trade(doc, { start }, L);
      if (lp != null) doc.market.launch_price = lp;
      for (const k of held.filter(x => x.start >= start).sort((a, z) => a.start - z.start)) replayMinute(k);
      if (heldForming && heldForming.start >= start) replayMinute(heldForming);
      held = []; heldForming = null;
      if (lastTicker && !(lastTicker.ts < start)) ledger.ticker(lastTicker);
      if (lastMarket) ledger.venues(lastMarket);
      priceDate();
      if (payoutWire) setPayoutHistory(payoutWire);
      go('trading');
      since();
      if (based && L.token) named(doc, L, false);
      learnToken();
      ledgerParts();
      return;
    }
    // trading already (a base, or the launch price arriving later): the relay's figures win over the tab's own
    const m = doc.market || (doc.market = {});
    if (m.first_trade !== iso(start)) {
      m.first_trade = iso(start);
      doc.events = [{ ts: iso(start), label: 'First trade', on: 'price' }].concat((doc.events || []).filter(e => e.label !== 'First trade'));
      // Remove all bars that contain a now-ineligible minute. A partial coarse bucket is omitted, not relabelled as
      // entirely after launch. Future bars still form normally; an earlier corrected origin never invents history.
      for (const b of Object.values(doc.candles || {})) {
        const keep = b.ts.map((ts, i) => Date.parse(ts) >= start ? i : -1).filter(i => i >= 0);
        for (const k of Object.keys(b)) if (Array.isArray(b[k])) b[k] = keep.map(i => b[k][i]);
      }
      for (const [name, fm] of ledger.forming) if (!doc.candles[name]?.ts.includes(iso(fm.start))) ledger.forming.delete(name);
      for (const [name, buckets] of ledger.buckets) for (const t of buckets.keys()) if (!doc.candles[name]?.ts.includes(iso(t))) buckets.delete(t);
      m.high = m.low = m.change_24h = null;
      ledger.rebaseNet(start, seenTk || lastTicker);
      since();
    }
    if (lp != null) m.launch_price = lp;
    else delete m.launch_price;
    if (!ledger.priceEligible(ledger.priceAt)) delete m.price;
    delete m.since_launch;
    if (Number.isFinite(m.price)) ledger.change(Date.parse(ledger.at || '') || Date.now());
    mark(['var.t_price', 'var.price', 'var.net', 'var.t_net']);
  };
  // the ledger's figures gone (a part sent as null, or a reset's new epoch): what the relay's ledger gave is cleared, never
  // left standing as if it were current (audit B08); nothing a base file brought is touched
  const clearLedger = which => {
    const f = ledger.f, ids = new Set();
    if (which.has('lg') && ledger.lgLast) {
      ledger.lgLast = null; ledger.lgOn = false; lastLg = null; state.ledger = null;
      f.ledger_as_of = null;
      for (const k of ['genesis', 'did', 'bands', 'burn', 'genesis_distribution', 'genesis_retention', 'genesis_recipients']) f[k] = null;
      f.holders = f.holders && f.holders.top ? { top: f.holders.top } : null;
      if (f.daily && Array.isArray(f.daily.burned)) f.daily.burned = f.daily.burned.map(() => null);
      ['var.t_claimed', 'var.t_recipients', 'var.t_held', 'var.t_venues', 'var.t_exited', 'var.claimed', 'var.bands', 'var.where', 'var.top', 'var.t_holders', 'var.t_wallets', 'var.holder_bands', 'var.holders_top', 'var.burn', 'var.burn_days', 'var.price'].forEach(x => ids.add(x));
    }
    if (which.has('lgl') && ledger.lglLast) {
      ledger.lglLast = null; lastLgl = null; f.top = f.genesis_recipients = null;
      if (f.holders) f.holders.top = null;
      if (ledger.claimsFromLedger) f.claims_latest = null;
      ['var.top', 'var.holders_top', 'var.claimed'].forEach(x => ids.add(x));
    }
    if (which.has('lgs') && ledger.lgsLast) {
      ledger.lgsLast = null; lastLgs = null;
      f.ledger_hours = f.genesis_retention = null;
      const hr = f.hourly, d = f.daily;
      if (hr) for (const k of LEDGER_HOURS) if (Array.isArray(hr[k])) hr[k] = hr[k].map(() => null);
      if (d) for (const k of ['holders', 'joined', 'left']) if (Array.isArray(d[k])) d[k] = d[k].map(() => null);
      ['var.claimed', 'var.holders'].forEach(x => ids.add(x));
    }
    if (f.holders && !f.holders.top && Object.keys(f.holders).every(k => k === 'top')) f.holders = null;
    if (ids.size) { mark([...ids]); status(); }
  };
  // the operator's reset (a snapshot of a new epoch, audit B08): everything the tab holds from the relay goes and the
  // new epoch is drawn as a fresh tab would draw it; the treasury carries on (the relay does not reset its reader)
  const renew = () => {
    lastTicker = lastMarket = null; held = []; heldForming = null; seenTk = seenMarket = null;
    relayFirst = false; liveFirst = false; state.first = undefined;
    sourceIdentity = null; observedRevision = null; retracted.clear();
    payoutWire = null; setPayoutHistory(null);
    ledger.tickerRevision = null; ledger.tickerAt = null;
    state.priceTs = null; state.priceFresh = false;
    clearReceiptTail();
    if (based) { clearLedger(new Set(['lg', 'lgl', 'lgs'])); return; }
    const T = doc.treasury, TD = doc.treasury_daily, rh = doc.rehearsal || null;
    for (const k of Object.keys(doc)) delete doc[k];
    delete doc.ledger_as_of; delete doc.ledger_hours;
    Object.assign(doc, seedDoc(L || { at: '2000-01-01T00:00Z', venues: [{ venue: 'bybit', symbol: 'VARUSDT' }] }, { treasury: T, treasury_daily: TD }, rh));
    if (!L) doc.unarmed = true;
    lastLg = lastLgl = lastLgs = null; state.ledger = null;
    Object.assign(ledger, { lgLast: null, lglLast: null, lgsLast: null, lgOn: false, claimsFromLedger: ledgerClaimsRequired, relayFirst: false, nmin: null, nForm: null, netTk: false, hixFor: null, dixFor: null });
    ledger.reset(doc);
    state.at = null;
    if (state.stage !== 'before') go('before'); else status();
  };
  const setPublicArm = armed => {
    if (!requirePublicArm || armed === publicArmed) return;
    publicArmed = armed;
    onPublicArm(armed);
    if (!armed) { L = null; renew(); takeFirst(null); }
  };
  const authorizeEdge = async doc => {
    if (doc.launch?.public_armed !== true || await confirmPublicArm?.()) return null;
    if (!stopped) setPublicArm(false);
    const treasury = { ...doc, launch: { public_armed: false }, first: null, tk: null, bar: null, bars: [], market: null, lg: null, lgl: null, lgs: null,
      heads: { treasury: doc.heads?.treasury }, cover: { treasury: doc.cover?.treasury }, gap: { treasury: doc.gap?.treasury },
      events: (doc.events || []).filter(row => row?.[1] === 'tin' || row?.[1] === 'tout') };
    // The edge contributed Treasury data only. The next socket still has to send its native launch fields.
    return { doc: treasury, forceSnapshot: true };
  };
  const sink = {
    clock: t => { clock = t; if (relayOpts.market) state.marketClock = t; if (state.stage === 'before') { state.at = new Date(t).toISOString().slice(0, 19) + 'Z'; status(); } },
    launchAt: () => (L ? Date.parse(L.at) : NaN),
    // before the first trade a ticker is kept, not shown: the one pushed in the first trade's own minute is applied with it
    ticker: t => {
      if (!ledger.quoteTimeValid(t.ts)) return;
      if (Number.isFinite(t.ts)) t = { ...t, ts: Math.min(t.ts, ledger.now()) };
      if ((state.stage !== 'before' && !ledger.priceEligible(t.ts)) || (!t.revision && Number.isFinite(lastTicker?.ts) && state.stage === 'before' && (!Number.isFinite(t.ts) || t.ts < lastTicker.ts))) return;
      if (state.stage !== 'before') { const ids = ledger.ticker(t); if (ids.length) priceDate(); mark(ids); }
      else { lastTicker = t; if (Number.isFinite(t.price) && Number.isFinite(t.ts)) { state.priceTs = t.ts; state.priceFresh = true; } }
    },
    kline: k => {
      // a preview's market clock is its bars' (the minute a candle closes), never the reader's own
      if (Number.isFinite(k.start) && relayOpts.market) { clock = Math.max(clock || 0, k.start + (k.closed ? 60000 : 0)); if (state.stage === 'before') sink.clock(clock); }
      since();
      if (state.stage === 'before') {
        // relay5 names the first trade (`first`): the minute is held until it does
        if (relayFirst) {
          if (k.closed) { held.push(k); if (held.length > 1500) held.shift(); }
          else if (!heldForming || k.start > heldForming.start || (k.start === heldForming.start && !(Number.isFinite(k.ts) && Number.isFinite(heldForming.ts) && k.ts < heldForming.ts))) heldForming = k;
          return;
        }
        if (doc.unarmed || !isFirstTrade(k, L)) return;
        trade(doc, k, L);
        ledger.kline(k); priceDate();
        if (lastTicker && lastTicker.ts >= k.start) ledger.ticker(lastTicker);
        if (lastMarket) ledger.venues(lastMarket);
        go('trading');
        since();
        learnToken();
        ledgerParts();
        return true;
      }
      if (relayFirst && k.start < Date.parse(doc.market && doc.market.first_trade)) return;
      const ids = ledger.kline(k); if (ids.length) priceDate(); mark(ids); return ids.length > 0;
    },
    transfer: e => { if (state.stage !== 'before') mark(ledger.transfer(e)); },
    netMinute: (start, net, closed) => { if (state.stage !== 'before' && (!relayFirst || start >= Date.parse(doc.market && doc.market.first_trade))) mark(ledger.netMinute(start, net, closed)); },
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
      if (state.stage === 'before' && state.first) takeFirst(state.first);
    },
    up: name => { const was = !!up.size; up.add(name); if (!was) { state.on = true; status(); } },
    down: name => { up.delete(name); if (!up.size && state.on) { state.on = false; status(); } },
  };
  if (relay) {
    const observeOutgoingClock = (block, at) => {
      if (outgoingGapFloor !== null && block >= outgoingGapFloor) ledger.closeSpendGap(at);
      if (Number.isFinite(at) && (!Number.isFinite(outgoingAt) || at > outgoingAt)) outgoingAt = at;
    };
    const ev = (kind, d) => {
      if (!publicArmed && kind !== 'tin' && kind !== 'tout') return;
      // an event dated before 2020 (relay3 dated some treasury payments 1970: Arbitrum endpoints send a zero block time for
      // their newest blocks) is never drawn or summed: ignored, and counted in a console note
      if (!(kind === 'bar' ? d.start >= SANE : Date.parse(d.ts) >= SANE)) { early(); return; }
      if (strictTreasury && (kind === 'tin' || kind === 'tout')) observeOutgoingClock(d.block, Date.parse(d.ts));
      if (kind === 'transfer') sink.transfer({ ts: d.ts, from: d.from, to: d.to, tokens: d.tokens, tx: d.tx || null });
      else if (kind === 'tin' && d.block > (treasuryBaseBlock ?? -1)) sink.treasury({ ts: d.ts, usd: d.usd, tx: d.tx || null, block: d.block, index: d.index });
      else if (kind === 'tout') sink.treasuryOut({ ts: d.ts, usd: d.usd, tx: d.tx || null, to: d.to, block: d.block, index: d.index });
      else if (kind === 'bar') {
        const accepted = sink.kline({ start: d.start, o: d.o, h: d.h, l: d.l, c: d.c, v: d.v, net: d.net ?? null, ts: d.source_ts ?? d.ts, closed: true });
        // the minute's taker buys less sells over the exchanges whose side is proven (relay2)
        if (accepted && Number.isFinite(d.net)) sink.netMinute(d.start, d.net, true);
      }
    };
    // what a frame changed (relay.js `delta`: a part frame's parts, a tail's first index) is all that is applied; a frame
    // that moves only the ledger's time redraws no card and steps the header's time alone (audit E04)
    const moved = ids => { if (ids.length) mark(ids); else if (ledger.at !== state.at) { state.at = ledger.at; status(); } };
    const st = (f, v, delta) => {
      const revision = revisionOf(delta?.revision?.epoch, delta?.revision?.ver);
      if (revision) {
        if (observedRevision?.epoch === revision.epoch && revision.ver < observedRevision.ver) return;
        if (observedRevision && observedRevision.epoch !== revision.epoch) renew();
        observedRevision = revision; sourceEpoch = revision.epoch;
      }
      if (f === 'heads') {
        const h = v && v.treasury;
        const wasProcessed = state.treasuryProcessed, wasTime = state.treasuryTs;
        if (strictTreasury && state.treasuryComplete && acceptTreasuryHead(h)) observeOutgoingClock(h.n, h.ts * 1000);
        state.treasuryProcessed = state.treasuryComplete && acceptTreasuryHead(h) &&
          h.n >= (treasuryBlock ?? -1) && h.ts * 1000 >= Math.max(state.treasuryTs ?? 0, Date.parse(doc.treasury?.as_of) || 0);
        if (state.treasuryProcessed) {
          treasuryBlock = h.n;
          if (doc.treasury) doc.treasury.block = treasuryBlock;
          state.treasuryTs = h.ts * 1000;
          sink.treasuryAt(h.ts);
        }
        if (wasProcessed !== state.treasuryProcessed || wasTime !== state.treasuryTs) status();
        return;
      }
      if (['tk', 'market', 'lg', 'lgl', 'lgs'].includes(f)) { if (v === null) retracted.add(f); else retracted.delete(f); }
      if (f === 'launch') {
        setPublicArm(v?.public_armed === true);
        if (!publicArmed) return;
        sourceIdentity = identityOf(v);
        payoutWire = payoutFacts(v);
        setPayoutHistory(payoutWire);
        if (v?.claims_source === 'ledger') requireLedgerClaims();
      }
      if (!publicArmed && f !== 'src') return;
      if (f === 'tk' && (!v || !Number.isFinite(v.price))) { state.priceFresh = false; status(); }
      if (f === 'tk' && v && Number.isFinite(v.price)) {
        if (!ledger.quoteTimeValid(v.ts) || (!revision && Number.isFinite(seenTk?.ts) && (!Number.isFinite(v.ts) || v.ts < seenTk.ts))) return;
        seenTk = { ...v, revision }; sink.ticker({ revision, price: v.price, turnover: v.turnover, ts: v.ts, venues: v.venues, ref: v.ref || null,
        net_24h: v.net_24h, net_from: v.net_from, sides: v.sides }); }
      else if (f === 'bar' && v && !v.closed) {
        const accepted = sink.kline({ start: v.start, o: v.o, h: v.h, l: v.l, c: v.c, v: v.v, net: v.net ?? null, ts: v.source_ts ?? v.ts, closed: false });
        if (accepted && Number.isFinite(v.net)) sink.netMinute(v.start, v.net, false);
      }
      else if (f === 'src' && v) { const up = v.treasury && typeof v.treasury.up === 'boolean' ? v.treasury.up : null; if (up !== state.treasuryUp) { state.treasuryUp = up; status(); } }
      else if (f === 'first') { requireLedgerClaims(); takeFirst(v); }
      else if (f === 'launch') { const l = relayLaunch(v); if (l) sink.launch(l); }
      // the exchanges' figures; before the switch the latest is kept and drawn with the first trade
      else if (f === 'market' && v) { seenMarket = v; if (state.stage !== 'before') mark(ledger.venues(v)); else lastMarket = v; }
      // a ledger part gone (null): its figures are cleared, never left standing (audit B08)
      else if (((f === 'lg' || f === 'lgl' || f === 'lgs') && v === null) ||
          (f === 'lg' && ledgerClaimsRequired && !validLedger(v))) {
        const withdrawn = f === 'lg' && ledgerClaimsRequired ? ['lg', 'lgl', 'lgs'] : [f];
        if (withdrawn.includes('lg')) { lastLg = null; state.ledger = null; status(); }
        if (withdrawn.includes('lgl')) lastLgl = null;
        if (withdrawn.includes('lgs')) lastLgs = null;
        if (state.stage !== 'before') clearLedger(new Set(withdrawn));
      }
      // the relay's ledger (spec 48): its figures, lists and series, merged by the reader; before the switch the latest
      // are kept for it. Its own state and time (live, behind, stopped, off; a rebuild is behind) lead the header
      else if (f === 'lg' && v) {
        lastLg = v;
        const was = state.ledger;
        state.ledger = { status: v.status || null, ts: v.ts || null, note: v.note || null };
        if (state.stage !== 'before') moved(ledger.applyLg(v, delta && delta.parts));
        if (was?.status !== state.ledger.status || was?.ts !== state.ledger.ts) status();
      }
      else if (f === 'lgl' && v && (!ledgerClaimsRequired || validLedger(lastLg))) {
        lastLgl = v;
        if (state.stage !== 'before') moved(ledger.applyLgl(v, delta && delta.parts));
      }
      else if (f === 'lgs' && v && (!ledgerClaimsRequired || validLedger(lastLg))) {
        lastLgs = v;
        if (state.stage !== 'before') moved(ledger.applyLgs(v, delta && Number.isFinite(delta.at) ? delta.at : 0));
      }
    };
    let noted = 0;
    const early = () => {
      state.early = (state.early || 0) + 1;
      if (Date.now() - noted < 60000) return;
      noted = Date.now();
      console.info(`$VAR: ${state.early} event${state.early === 1 ? '' : 's'} dated before 2020 ignored`);
    };
    const place = strictTreasury ? { ...placeOf(doc), treasury: treasuryBaseBlock } : placeOf(doc);
    src = relaySource(relay, place, {
      event: ev, state: st, now: ledger.now, treasuryHead: acceptTreasuryHead,
      edgeState: requirePublicArm ? authorizeEdge : null,
      treasuryEvent: strictTreasury ? (d, kind) => Number.isSafeInteger(d?.block) && d.block > 0 && Number.isSafeInteger(d.index) &&
        d.index >= 0 && hexMatches(d.tx, HASH) && usdAmount(d.usd) && utcTime(d.ts) <= ledger.now() &&
        (kind !== 'tout' || hexMatches(d.to, ADDRESS)) : null,
      treasuryRetained: strictTreasury ? (kind, d) => {
        ledger.closeSpendGap(Date.parse(d.ts));
        if (kind === 'tout') mark(ledger.treasuryOut(d, true));
      } : null,
      treasuryBase: strictTreasury ? () => treasuryBaseBlock === null ? null :
        { n: treasuryBaseBlock, ts: Date.parse(doc.treasury?.as_of) / 1000 } : null,
      treasuryReceipts: strictTreasury ? (latest, { from, head }) => {
        const T = doc.treasury, old = treasuryReceiptTail(T), at = isoS(head.ts * 1000);
        if (!T || treasuryBaseBlock === null || head.n <= treasuryBaseBlock ||
            (old && (head.n < old.to || at < old.as_of))) return;
        setTreasuryReceiptTail(T, { from, to: head.n, as_of: at, latest });
        if (state.stage !== 'before') mark(['var.burn']);
      } : null,
      treasuryReceiptReset: strictTreasury ? clearReceiptTail : null,
      coverage: complete => {
        state.treasuryComplete = complete;
        if (!complete) state.treasuryProcessed = false;
        if (complete) clearReceiptTail();
        if (complete && treasuryNeed !== null) { treasuryNeed = null; scheduleBase(); }
        status();
      },
      snapshot: m => { sourceEpoch = m.epoch || null; if (src) src.reader.cover = m.cover || {}; },
      // a new epoch (the operator's reset): everything the tab holds is replaced (audit B08)
      epoch: epoch => { sourceEpoch = epoch || null; renew(); },
      // the relay's copy does not show the claims this page held join its own: Latest claims starts again from the copy's
      chainFrom: () => { const f = ledger.f; if (f.claims_latest && f.claims_latest.length) { f.claims_latest = []; mark(['var.claimed']); } },
      // the treasury's place is older than the relay holds: a newer treasury base takes over its figures (the token's
      // figures come whole from the ledger, so nothing else needs reading again)
      gap: g => {
        if (!Number.isSafeInteger(g.treasury) || g.treasury <= 0) return;
        const p = src?.reader.treasury;
        if (strictTreasury && p && p.block + (p.index === Infinity ? 1 : 0) < g.treasury &&
            (outgoingGapFloor === null || g.treasury > outgoingGapFloor)) {
          outgoingGapFloor = g.treasury;
          mark(ledger.openSpendGap(outgoingAt));
        }
        state.treasuryComplete = false;
        treasuryNeed = Math.max(treasuryNeed ?? 0, g.treasury);
        retryBase();
      },
      up: () => { sink.up('relay'); state.fallbackAt = null; if (fallback) { fallback.stop(); fallback = null; } },
      down: () => { sink.down('relay'); if (!fallback && rereadLaunch && !based) { fallback = launchWatch(rereadLaunch, sink); sources.push(fallback); } },
      // a rehearsal's path answering 404: the header says it is not running (app.js drawAsOf)
      missing: v => { if (state.missing !== v) { state.missing = v; status(); } },
      unreachable: () => useFallback(),
    }, relayOpts);
    sources.push(src);
  }
  scheduleBase();
  // since launch from the base at once: the page drew its first paint before this, so the tile is drawn again with it
  if (based) since();
  // the relay's figures as the hourly job saved them, once: the venues' last ticker and figures, the ledger's figures,
  // lists and series, and the header As of their time (never Live); the relay's own figures replace them when it answers
  async function useFallback() {
    if (!publicArmed || state.on) return;
    if (requirePublicArm && confirmPublicArm) {
      const armed = await confirmPublicArm();
      if (stopped || state.on) return;
      if (!armed) { setPublicArm(false); return; }
    }
    if (!publicArmed || !fb || state.fallbackAt) return;
    // An hourly copy is a complete older observation, not a source of missing pieces for another epoch or token.
    // Legacy files without an epoch remain usable only before the relay establishes a contradictory authority.
    const fallbackIdentity = identityOf(fb.launch || { chain: file.token?.chain, token: file.token?.contract });
    if ((sourceEpoch && fb.epoch !== sourceEpoch) || (sourceIdentity && JSON.stringify(sourceIdentity) !== JSON.stringify(fallbackIdentity))) {
      state.fallbackAt = ledger.at || state.at || file.as_of;
      redraw(null); status(); return;
    }
    // The file's cohort belongs to the saved payout history. An explicit live replacement or withdrawal supersedes it.
    const savedHistory = payoutFacts(fb.launch);
    const payoutHistory = payoutWire === undefined || payoutWire?.payout_history === savedHistory?.payout_history ? savedHistory : null;
    setPayoutHistory(payoutHistory);
    // never older figures over newer ones (audit B08): the file's ledger figures only where the tab holds none newer (its
    // block, then its time), its ticker and exchanges only where none later came from the relay; the header As of the
    // newest figures shown
    const held = ledger.lgLast, keep = !!(held && fb.lg && newerLg(held, fb.lg));
    const revision = revisionOf(fb.epoch, fb.ver);
    const newer = !!(revision && sourceEpoch === revision.epoch && (!observedRevision || (observedRevision.epoch === revision.epoch && revision.ver > observedRevision.ver)));
    const aggregateOk = !seenTk || newer;
    const tkOk = !retracted.has('tk') && ledger.quoteTimeValid(fb.tk?.ts) && fb.tk && Number.isFinite(fb.tk.price) &&
      (aggregateOk || (Number.isFinite(fb.tk.ts) && (!Number.isFinite(ledger.priceAt) || fb.tk.ts > ledger.priceAt)));
    const mkOk = !retracted.has('market') && fb.market && (!seenMarket || newer);
    state.fallbackAt = (keep || !tkOk) && ledger.at && ledger.at > file.as_of ? ledger.at : file.as_of;
    // A saved newer revision can correct/retract an origin, but an older or unversioned file cannot.
    if (newer && 'first' in fb) takeFirst(fb.first);
    if (state.stage === 'before' && L && !liveFirst) {
      // the first trade the file keeps (relay5's `first`, copied by the publish job); a relay4-era file has none: as before
      const f1 = 'first' in fb ? fb.first : undefined, t1 = f1 ? Date.parse(f1.trade || '') : NaN;
      if (f1 !== undefined) {
        relayFirst = true; ledger.relayFirst = true; state.first = f1 || null;
        if (Number.isFinite(t1)) {
          trade(doc, { start: Math.floor(t1 / MIN) * MIN, o: null, h: null, l: null, c: null, v: 0 }, L);
          if (Number.isFinite(f1.launch_price)) doc.market.launch_price = f1.launch_price;
          if (payoutHistory) named(doc, L, false);
          go(payoutHistory ? 'token' : 'trading');
        } else go('before');
      } else {
        const t = Date.parse(L.at);
        trade(doc, { start: Number.isFinite(t) ? Math.floor(t / 60000) * 60000 : Date.now(), o: null, h: null, l: null, c: null, v: 0 }, L);
        if (payoutHistory) named(doc, L, false);
        go(payoutHistory ? 'token' : 'trading');
      }
    }
    if (mkOk) ledger.venues(fb.market);
    if (tkOk && ledger.priceEligible(fb.tk.ts)) {
      const ids = ledger.ticker({ ...fb.tk, revision, ref: fb.tk.ref || null }, { aggregate: aggregateOk });
      if (ids.length) { priceDate(); state.priceFresh = false; }
    }
    if (revision && (!observedRevision || newer)) { observedRevision = revision; sourceEpoch = revision.epoch; }
    const haveLedger = !ledgerClaimsRequired || (validLedger(fb.lg) && !retracted.has('lg'));
    if (haveLedger && fb.lg && !keep && !retracted.has('lg')) { ledger.applyLg(fb.lg); state.ledger = { status: 'fallback', ts: fb.lg.ts || file.as_of, note: null }; }
    else if (keep) state.ledger = { status: 'fallback', ts: held.ts || null, note: null };
    if (haveLedger && fb.lgl && !keep && !retracted.has('lgl')) ledger.applyLgl(fb.lgl);
    if (haveLedger && fb.lgs && !keep && !retracted.has('lgs')) ledger.applyLgs(fb.lgs);
    clearTimeout(timer); timer = 0; pending = new Set(); redraw(null); status();
  }
  state.ledger = state.ledger || null;
  state.ledgerFigures = ledger;
  state.sink = sink;      // the events' one door (tests drive it)
  state.relay = src;
  state.relayUrls = relay;      // the relay's addresses (the wallet lookup asks it too)
  state.stop = () => { stopped = true; baseAbort?.abort(); sources.forEach(s => s && s.stop()); clearTimeout(timer); clearTimeout(baseTimer); state.on = false; };
  return state;
}
