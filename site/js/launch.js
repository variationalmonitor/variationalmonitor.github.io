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
const ADDR = /^0x[0-9a-fA-F]{40}$/;
/** What a venue's symbol may be: the relay's own pattern (relay/venues.js SYMBOL, entry 13; tests/launch-facts.test.mjs
 *  holds them equal): letters, digits and `-` `_` `/` `.` `:` `@`, 1 to 40, at least one letter or digit. */
export const SYMBOL = /^(?=[^]*[A-Za-z0-9])[A-Za-z0-9@._:\/-]{1,40}$/;
const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const lc = a => String(a || '').toLowerCase();
// the exchanges the relay reads (relay/venues.js ADAPTERS)
const VENUE_NAME = { bybit: 'Bybit', binance: 'Binance', okx: 'OKX', upbit: 'Upbit', bithumb: 'Bithumb', coinbase: 'Coinbase', kucoin: 'KuCoin', gate: 'Gate', bitget: 'Bitget', mexc: 'MEXC', hyperliquid: 'Hyperliquid' };

/** The launch facts as the page uses them (the relay's snapshot, or the launch file while the relay cannot be reached),
 *  or null: the relay's own rule (relay/worker.js factsOf; tests/launch-facts.test.mjs feeds both the same facts). A
 *  venue the relay reads (its own key) with a symbol of the relay's shape (SYMBOL: Hyperliquid's spot market is an
 *  index, `@107`); null when it follows none. The time as the relay reads it (Date.parse): without one, or one that is no time, the relay opens the
 *  venues at once, so the page watches them at once and any minute that trades is the first trade. Every address well
 *  formed. */
export function readLaunch(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const venues = (Array.isArray(doc.venues) ? doc.venues : []).filter(v => v && typeof v.venue === 'string' && Object.prototype.hasOwnProperty.call(VENUE_NAME, v.venue)
    && typeof v.symbol === 'string' && SYMBOL.test(v.symbol)).map(v => ({ venue: v.venue, symbol: v.symbol }));
  if (!venues.length) return null;
  const out = { at: Number.isFinite(Date.parse(doc.at || '')) ? doc.at : null, venues };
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

const atOf = launch => Date.parse((launch && launch.at) || '');
/** Whether the page watches the venue for the first trade: from two minutes before the file's time; at once without one. */
export const armed = (launch, now) => !!launch && (!Number.isFinite(atOf(launch)) || now >= atOf(launch) - 120000);

/** A one-minute candle that is the first trade: turnover above zero, no earlier than a minute before the file's time (any
 *  minute without one). */
export const isFirstTrade = (k, launch) => !!launch && Number.isFinite(k.start) && (!Number.isFinite(atOf(launch)) || k.start >= atOf(launch) - 60000) && (k.v > 0);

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
    as_of: Number.isFinite(atOf(launch)) ? iso(atOf(launch) - 120000) : null, seed: true, token: null,
    market: { exchange: VENUE_NAME[v.venue], symbol: v.symbol, volume_label: `${VENUE_NAME[v.venue]} spot` },
    candles: { m1: bars(1), m5: bars(5), h1: bars(60) },
    // no burn figure while no token is known: an unknown is not drawn as zero (the relay's lg.burn, or a token named, gives one)
    events: [], burn: null,
    daily: { dates: [], burned: [] },
  };
  if (rehearsal) doc.rehearsal = rehearsal;
  if (treasury && treasury.treasury) { doc.treasury = treasury.treasury; doc.treasury_daily = treasury.treasury_daily; }
  return doc;
}

/** The first trade switches the seed on: its minute and the marker on the price chart. The launch price is the reader's,
 *  the close of the first five minutes of trading, so it comes when they have closed (varlive.js Ledger.kline). */
export function trade(doc, k, launch) {
  const v = launch.venues[0];
  // the symbol the venues' market names give (none from an index such as Hyperliquid's `@107`: never the index itself)
  doc.token = { symbol: tokenSymbol(launch.venues) || baseOf(v.symbol), contract: null };
  doc.market.first_trade = iso(k.start);
  // The Treasury may already carry a verified amount from this exact origin. Only Ledger.sinceAt may preserve or
  // recalculate it from covered evidence; opening a tab after launch must not replace it with zero.
  doc.events = [{ ts: iso(k.start), label: 'First trade', on: 'price' }].concat((doc.events || []).filter(e => e.label !== 'First trade'));
  return doc;
}

/** The token named: the seed learns the address, and (`zero`) the token cards' blocks start at zero, to be filled from
 *  every transfer since the token's history began. Returns the recipients index the ledger starts from, or null. */
export function named(doc, launch) {
  if (!launch.token || !doc.token) return null;
  Object.assign(doc.token, { contract: launch.token, distributor: launch.distributor || null, chain: launch.chain ? launch.chain.name : null,
    explorer: launch.chain && launch.chain.explorer, supply: launch.supply || doc.token.supply || null });
  doc.live = { venue: launch.venues[0].venue, symbol: launch.venues[0].symbol, rpc: (launch.chain && launch.chain.rpc) || [], token: launch.token, distributor: launch.distributor || null };
  // no burn figure from the token's address alone (audit B21): 0 and 0.0% of supply (the approved day-one look) come only
  // once the relay's ledger has read the burns and says so (`lg.burn`); until then the figure is unknown, not zero
  return null;
}
const fmtK = n => (n >= 1e6 ? `${n / 1e6}M` : n >= 1e3 ? `${n / 1e3}K` : String(n));
