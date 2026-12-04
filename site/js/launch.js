// The $VAR page switches itself on at the launch (spec 33). One launch file (data/var_launch.json, written by the build
// from pipeline/config/var_launch.json, which the launch watcher or a person fills) names the time and the venue, and,
// as they become known, the chain, the token, the Genesis Distribution contract, the burn address and the block the
// token's history starts at. The page reads it and switches itself, in the browser, with no deploy:
//
//   before   no launch file, or its time has not come, or no trade yet: the before-launch page, `Not Live` in the rail
//   trading  the first trade on the venue after the file's time: the live state from nothing. Price, Volume 24h and the
//            price chart from the venue (the chart begins at the first trade, the `First trade` marker on it), and the
//            buyback and burn tile and card from the treasury. No contract address is needed for any of it.
//   token    the file names the token: the cards that need it are drawn once every transfer since its history began has
//            been read (`from_block`, near enough to read in the browser: HISTORY_MS), and start from zero on live
//            events; otherwise they wait for the base
//   base     the first base the launch build writes (var_live.json with `token`): every card from it, carried on live
//
// The switch never invents a state: no countdown, no placeholder card. A card appears when it has something true to
// show (state-'live' cards are hidden while empty, card.js). How a trade is told: the venue's one-minute candle with
// turnover above zero, starting no earlier than a minute before the file's time (a listing's pre-trading ticker, or a
// symbol that does not exist yet, sends none). Pure functions here; site/js/varlive.js runs them on live events.

export const HISTORY_MS = 6 * 3600000;      // a token history older than this is left to the base (a phone's download)
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const lc = a => String(a || '').toLowerCase();
// the exchanges the relay reads (relay/venues.js ADAPTERS)
const VENUE_NAME = { bybit: 'Bybit', binance: 'Binance', okx: 'OKX', upbit: 'Upbit', bithumb: 'Bithumb', coinbase: 'Coinbase', kucoin: 'KuCoin', gate: 'Gate', bitget: 'Bitget', mexc: 'MEXC', hyperliquid: 'Hyperliquid' };

/** The launch file as the page uses it, or null: a time and a venue at least, every address well formed. */
export function readLaunch(doc) {
  if (!doc || typeof doc !== 'object' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/.test(doc.at || '')) return null;
  const venues = (Array.isArray(doc.venues) ? doc.venues : []).filter(v => v && VENUE_NAME[v.venue] && /^[A-Z0-9_-]{2,24}$/.test(v.symbol || ''));
  if (!venues.length) return null;
  const out = { at: doc.at, venues };
  const chain = doc.chain && typeof doc.chain === 'object' ? doc.chain : null;
  if (chain && typeof chain.name === 'string') {
    out.chain = { name: chain.name, explorer: /^https:\/\/[a-z0-9.-]+$/.test(chain.explorer || '') ? chain.explorer : null,
      rpc: (chain.rpc || []).filter(u => /^https:\/\//.test(u)), decimals: Number.isInteger(chain.decimals) ? chain.decimals : null };
  }
  for (const k of ['token', 'distributor', 'burn']) if (ADDR.test(doc[k] || '')) out[k] = lc(doc[k]);
  if (Number.isInteger(doc.from_block) && doc.from_block > 0) out.from_block = doc.from_block;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/.test(doc.from_time || '')) out.from_time = doc.from_time;
  if (Number.isFinite(doc.supply) && doc.supply > 0) out.supply = doc.supply;
  return out;
}

/** Whether the page watches the venue for the first trade: from two minutes before the file's time. */
export const armed = (launch, now) => !!launch && now >= Date.parse(launch.at) - 120000;

/** A one-minute candle that is the first trade: turnover above zero, no earlier than a minute before the file's time. */
export const isFirstTrade = (k, launch) => !!launch && Number.isFinite(k.start) && k.start >= Date.parse(launch.at) - 60000 && (k.v > 0);

const bars = step => ({ step, ts: [], o: [], h: [], l: [], c: [], v: [], n: [] });

/** The live file the page draws from before any base exists: nothing in it but what the launch file states. Its
 *  `token` is null until the first trade (the page stays the before-launch page); `rehearsal` is a preview's label. */
/** The token's symbol in a venue's market name: `HYPEUSDT`, `HYPE-USDT`, `HYPE_USDT`, `HYPE-USD` give HYPE; Upbit and
 *  Bithumb name the quote first (`KRW-HYPE`); Hyperliquid's spot market is an index (`@107`), which names nothing. */
export function baseOf(symbol) {
  const s = String(symbol || '').toUpperCase();
  if (!s || s.startsWith('@')) return null;
  let m = s.match(/^(KRW|USDT|USDC|BTC)[-_/]([A-Z0-9]{2,12})$/);
  if (m) return m[2];
  m = s.match(/^([A-Z0-9]{2,12}?)[-_/]?(USDT|USDC|USD|KRW|BTC|ETH|EUR)$/);
  if (m) return m[1];
  return /^[A-Z0-9]{2,12}$/.test(s) ? s : null;
}
/** The token's symbol from its venues' market names: the one most of them name. */
export function tokenSymbol(venues) {
  const n = new Map();
  for (const v of venues || []) { const b = baseOf(v && v.symbol); if (b) n.set(b, (n.get(b) || 0) + 1); }
  return [...n.entries()].sort((a, z) => z[1] - a[1])[0]?.[0] || null;
}

export function seed(launch, treasury, rehearsal) {
  const v = launch.venues[0];
  const doc = {
    as_of: iso(Date.parse(launch.at) - 120000), seed: true, token: null,
    market: { exchange: VENUE_NAME[v.venue], symbol: v.symbol, volume_label: `${VENUE_NAME[v.venue]} spot` },
    candles: { m1: bars(1), m5: bars(5), h1: bars(60) },
    // no burn figure while no token is known: an unknown is not drawn as zero (the relay's lg.burn, or a token named, gives one)
    events: [], burn: null,
    daily: { dates: [], burned: [], burned_usd: [] },
  };
  if (rehearsal) doc.rehearsal = rehearsal;
  if (treasury && treasury.treasury) { doc.treasury = treasury.treasury; doc.treasury_daily = treasury.treasury_daily; }
  return doc;
}

/** The first trade switches the seed on: its minute and the marker on the price chart. The launch price is the reader's,
 *  the close of the first five minutes of trading, so it comes when they have closed (varlive.js Ledger.kline). */
export function trade(doc, k, launch) {
  const v = launch.venues[0];
  doc.token = { symbol: tokenSymbol(launch.venues) || v.symbol.replace(/(USDT|USDC|USD)$/, ''), contract: null };
  doc.market.first_trade = iso(k.start);
  // the money for buyback and burn since launch starts at zero with the first trade (spec 42; varlive.js sinceAt)
  if (doc.treasury) doc.treasury.since_launch = 0;
  doc.events = [{ ts: iso(k.start), label: 'First trade', on: 'price' }].concat((doc.events || []).filter(e => e.label !== 'First trade'));
  return doc;
}

/** The token named: the seed learns the address, and (`zero`) the token cards' blocks start at zero, to be filled from
 *  every transfer since the token's history began. Returns the recipients index the ledger starts from, or null. */
export function named(doc, launch, zero) {
  if (!launch.token || !doc.token) return null;
  Object.assign(doc.token, { contract: launch.token, distributor: launch.distributor || null, chain: launch.chain ? launch.chain.name : null,
    explorer: launch.chain && launch.chain.explorer, supply: launch.supply || doc.token.supply || null });
  doc.live = { venue: launch.venues[0].venue, symbol: launch.venues[0].symbol, rpc: (launch.chain && launch.chain.rpc) || [], token: launch.token, distributor: launch.distributor || null };
  // the token is known: nothing burned yet is a known zero (the approved day-one preview: 0, 0.0% of supply)
  if (!doc.burn) doc.burn = { tokens: 0, usd: 0, share: 0, list: [], transfers: 0, last_24h: 0, per_day: 0, per_hour: 0 };
  if (!zero || !launch.distributor || !launch.from_block) return null;
  const edges = [0, 100, 1000, 10000, 100000, 1000000];
  const label = i => (i === edges.length - 1 ? `${fmtK(edges[i])} and over` : i === 0 ? `Under ${fmtK(edges[1])}` : `${fmtK(edges[i])} to ${fmtK(edges[i + 1])}`);
  doc.chain = { block: launch.from_block - 1, decimals: (launch.chain && launch.chain.decimals) || 18, burn: launch.burn || null, exclude: [] };
  doc.genesis = { tokens: 0, claimed: 0, share: 0, recipients: 0, held: 0, held_share: null, median: null, counting: true };
  doc.did = { at: doc.as_of, rows: [['held', 'Held by recipient'], ['locked', 'Locked in vesting'], ['exchange', 'Sent to an exchange'], ['pool', 'Into DEX pools'], ['elsewhere', 'Moved elsewhere']]
    .map(([key, l]) => ({ key, label: l, tokens: 0, share: 0 })) };
  doc.bands = { rows: edges.map((_, i) => ({ label: label(i), recipients: 0, tokens: 0, share: 0 })), median: null, edges };
  doc.top = []; doc.claims_latest = [];
  doc.hourly = { ts: [], claimed_share: [], held_share: [] };
  return { prefix: 12, rows: {}, distributor: launch.distributor, burn: launch.burn || null, exclude: [], exchange: [], pools: [], vesting: {} };
}
const fmtK = n => (n >= 1e6 ? `${n / 1e6}M` : n >= 1e3 ? `${n / 1e3}K` : String(n));

/** Whether the token's history is near enough to read in the browser: it began no more than HISTORY_MS before now. */
export const nearHistory = (launch, fromMs, now) => !!launch.from_block && Number.isFinite(fromMs) && now - fromMs <= HISTORY_MS;

/** The first base takes over: the treasury's live state and a preview's label carry across. */
export function adopt(base, doc) {
  if (!base.treasury && doc && doc.treasury) { base.treasury = doc.treasury; base.treasury_daily = doc.treasury_daily; }
  // a base of the token's own blocks (a dry run's at the first trade: `token_only`) keeps the market the page has
  if (base.token_only && doc) {
    for (const k of ['market', 'candles', 'live_at']) if (doc[k] !== undefined) base[k] = doc[k];
    base.events = (doc.events || []).concat((base.events || []).filter(e => e.on !== 'price'));
    if (doc.daily && base.daily) base.daily.net_buy = base.daily.net_buy || doc.daily.net_buy;
    if (doc.hourly && base.hourly && doc.hourly.net_buy && !base.hourly.net_buy) base.hourly.net_buy = base.hourly.ts.map(() => null);
  }
  if (doc && doc.rehearsal && !base.rehearsal) base.rehearsal = doc.rehearsal;
  return base;
}

/** The launch steps of a preview's replay due by market time t, in order. */
export const dueSteps = (steps, t) => (steps || []).filter(s => Date.parse(s.at) <= t);
