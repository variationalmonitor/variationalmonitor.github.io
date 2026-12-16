// The residency map (catalog v3): navigation, pages and one declarative entry per card.
// Products are the top axis (Omni now, Pro later); financials, token and research are company-wide.
// Each card id is the only home of its series and its headline figure; assertResidency()
// enforces that in code. Copy (titles, ⓘ text) is final and pasted from the plan's catalog.

// The rail is drawn entirely from this config, so regrouping the site is an edit here and nowhere else.
//   group: { section?: 'Header', pages: [item] }
//   item:  a page    { id: 'route/path', label, kind?, sub?, range? }
//          a product { label, product: true, pages?: [page], tag?: 'Not Live' }   a label, not a link; no pages when not live
//   kind:  a page that is not a card grid ('research', 'data'); sub: the page kind opened by `/<id>/<key>`
//   filters: page-level filter rows, each { key, label, options: [[value, label]], off?: { value: { otherKey: otherValue } } };
//            they live in the URL (`asset=tradfi&inst=swap`) and the first option is the default
//   range: false when the page does not use the Range control
//   minRange: the shortest range the page offers (a seven-day window cannot hold a two-week report period);
//             shorter options are shown disabled, and arriving with one uses this range instead
//   state: { file, live, ranges, range, span } a page with a before and a live state ($VAR): live once `live` has a
//          value in `file`. A card that names a `state` ('before' or 'live') is on the page only in that state; the
//          others are in both. In the live state the page keeps a range of its own: the options `ranges` (one longer
//          than the series at `span` is shown disabled), opening at `range`; the rail's tag is not shown
// A card names its page in its own entry (`tab`); no code refers to a page by name.
// the $VAR pages' one state: the file whose `token` makes them live, their ranges and their span
const VAR_STATE = { file: 'var_live', live: 'token', ranges: ['24h', '7d', '30d', 'all'], range: 'all', span: 'hourly.ts' };
/** Whether a page that waits for its own figures (`readyWhen`) has one: any of its paths holds a number, or a list with a
 *  value in it. A page without `readyWhen` is ready whenever its state is live. */
export function pageReady(page, file) {
  if (!page || !page.readyWhen) return true;
  if (!file) return false;
  const at = path => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), file);
  const holds = v => (Array.isArray(v) ? v.some(x => x != null && (typeof x !== 'object' || Object.keys(x).length)) : v != null && v !== false);
  return page.readyWhen.some(p => holds(at(p)));
}

export const NAV = [
  { pages: [{ id: 'overview', label: 'Overview' }] },
  {
    section: 'Products', pages: [
      {
        label: 'Omni', product: true, pages: [
          {
            // a market page opens at 7D, its own default, where its cards draw half-hourly snapshots
            id: 'omni/markets', label: 'Markets', sub: 'market', subRange: '7d',
            // a scope that lists fewer than 30 markets drops or narrows the cards that say `few`
            few: { file: 'markets_scope', col: 'listed', below: 30 },
            // Two filter values scope every card and the table on the page; the scope key is `<asset>.<inst>`.
            // The reader chooses them through one row of tabs beneath the title, each tab a pair of values, and
            // every market sits in exactly one of the last three tabs (owner, 23 Nov 2026: two independent filter
            // rows were confusing, and so was their place beside the title).
            filters: [
              { key: 'asset', label: 'Asset', options: [['all', 'All Markets'], ['crypto', 'Crypto'], ['tradfi', 'TradFi']] },
              { key: 'inst', label: 'Instrument', options: [['all', 'All'], ['perp', 'Perpetuals'], ['swap', 'Swaps']], off: { swap: { asset: 'crypto' } } },
            ],
            tabs: [
              ['All Markets', { asset: 'all', inst: 'all' }],
              ['Crypto Perpetuals', { asset: 'crypto', inst: 'all' }],
              ['TradFi Perpetuals', { asset: 'tradfi', inst: 'perp' }],
              ['Swaps', { asset: 'tradfi', inst: 'swap' }],
            ],
          },
          // Omni against the large exchanges and the perp DEXs (share.json)
          { id: 'omni/share', label: 'Market Share' },
          { id: 'omni/retention', label: 'Retention' },
          { id: 'omni/execution', label: 'Execution' },
          { id: 'omni/accounts', label: 'Accounts' },
          { id: 'omni/deposits', label: 'Deposits' },
          { id: 'omni/olp', label: 'OLP' },
        ],
      },
      { label: 'Pro', product: true, tag: 'Not Live' },
    ],
  },
  { section: 'Financials', pages: [{ id: 'financials/results', label: 'Operating Results', minRange: '30d' }, { id: 'financials/treasury', label: 'Protocol Treasury' }] },
  // $VAR: one page before the token trades (`Not Live`), and from the switch a group of four, as Omni is under Products
  // (spec 37, the owner: "as the token matures so will the token data"): Price at /token/var, then Buyback and Burn,
  // Genesis Distribution and Holders. They share one state (`state`: live once var_live.json, or the launch's seed, carries
  // the token) and one relay socket; a group page before the switch opens Price (`liveOnly`). `heading` names the page
  // where its rail name alone would not ($VAR, not Price)
  {
    section: 'Token', pages: [
      {
        label: '$VAR', product: true, group: true, pages: [
          { id: 'token/var', label: 'Price', heading: '$VAR', tag: 'Not Live', wallet: true, state: VAR_STATE },
          { id: 'token/var/buyback', label: 'Buyback and Burn', liveOnly: true, wallet: true, state: VAR_STATE },
          // live once one of its cards has something to show (`readyWhen`: the file's paths, any of them holding a figure);
          // until then `Not Live` in the rail, not a link, and its address shows the Price page (the dress rehearsal,
          // 4 Dec 2026: between the first trade and the token's facts both pages were blank)
          { id: 'token/var/genesis', label: 'Genesis Distribution', liveOnly: true, wallet: true, range: false, state: VAR_STATE, tag: 'Not Live',
            readyWhen: ['genesis_distribution.genesis.claimed', 'genesis_recipients.rows', 'genesis_retention.hours'] },
          { id: 'token/var/holders', label: 'Holders', liveOnly: true, wallet: true, state: VAR_STATE, tag: 'Not Live',
            readyWhen: ['holders.count', 'holders.bands', 'holders.top', 'hourly.holders'] },
        ],
      },
    ],
  },
  { section: 'Rewards', pages: [{ id: 'token/rewards', label: 'Rewards', phaseFrom: 'token/var', archive: 'data/omni-points-history.csv' }] },
  // one list of pieces; an old link to a piece (`/research/<slug>`, or `#/research/<slug>`) lands on the list
  { section: 'Research', pages: [{ id: 'research', label: 'Research Library', kind: 'research', range: false }] },
];
// the rail's foot
export const FOOT = { id: 'data', label: 'Data', kind: 'data', range: false };

// a page's `section` is its product when it sits under one (Omni), else its section header
const flat = (items, section) => items.flatMap(p => (p.id ? [{ ...p, section }] : []).concat(flat(p.pages || [], p.product ? p.label : section)));
export const PAGES = NAV.flatMap(g => flat(g.pages, g.section || null)).concat(FOOT);
export const HOME = PAGES[0].id;

// routes and card ids from earlier versions keep working
export const ROUTE_ALIAS = {
  markets: 'omni/markets', tradfi: 'omni/markets?asset=tradfi&inst=perp', 'omni/tradfi': 'omni/markets?asset=tradfi&inst=perp', execution: 'omni/execution', accounts: 'omni/accounts', deposits: 'omni/deposits',
  olp: 'omni/olp', rewards: 'token/rewards', 'omni/rewards': 'token/rewards', 'omni/swaps': 'omni/markets?asset=tradfi&inst=swap', financials: 'financials/results', results: 'financials/results', treasury: 'financials/treasury',
  var: 'token/var', thesis: 'research', methodology: 'data',
};
export const CARD_ALIAS = {
  'ov.peers': 'mk.peers', 'mk.volume_class': 'mk.volume', 'mk.oi_class': 'mk.oi', 'mk.volume_group': 'mk.volume', 'mk.oi_group': 'mk.oi',
  'tf.volume_class': 'mk.volume?asset=tradfi&inst=perp', 'tf.oi_class': 'mk.oi?asset=tradfi&inst=perp', 'tf.listed': 'mk.flow',
  'sw.volume': 'mk.volume?asset=tradfi&inst=swap', 'sw.oi': 'mk.oi?asset=tradfi&inst=swap', 'ex.pairs': 'sw.pairs', 'tf.pairs': 'sw.pairs',
  'ex.median': 'mk.table', 'mk.slippage': 'mk.table', 'mk.funding': 'ex.funding', 'olp.net': 'mk.ls', 'olp.matched': 'olp.offset', 'olp.pnl_bps': 'olp.period',
  'ac.flows': 'dp.flows', 'ac.balances': 'dp.balances', 'ac.concentration': 'dp.tiers',
  'fin.treasury': 'tr.holdings', 'var.points': 'rw.points',
  // removed by the owner on 3 Dec 2026: Markets listed, Active accounts (and its Overview copy), the treasury share line,
  // and the live strip, which stood above Overview's tiles
  'mk.listed': 'mk.flow', 'ac.active': 'ac.traded', 'ac.cohorts': 'ac.trader_cohorts', 'ov.active': 'ov.traded', 'tr.share': 'tr.t_share', 'ov.live': 'ov.t_volume',
};

// Asset classes, base to top, in Variational's own names. Class keys are read from the files;
// this table only names and colours them (the two keys of the earlier contract are still understood).
export const CLASSES = [
  ['crypto', 'Crypto', 'blue'],
  ['equity', 'Equities', 'amber'],
  ['equity_etf', 'Equities and ETFs', 'amber'],
  ['etf', 'ETFs', 'sand'],
  ['index', 'Indices', 'coral'],
  ['commodity', 'Commodities', 'rose'],
  ['fx', 'FX', 'grey'],
  ['pre_ipo', 'Pre-IPO', 'grey2'],
  ['other', 'Pre-IPO', 'grey2'],
];
export const GROUPS = [
  ['crypto_majors', 'Crypto majors', 'blue'],
  ['other_crypto', 'Other crypto', 'sky'],
  ['tradfi_perp', 'TradFi perpetuals', 'coral'],
  ['tradfi_swap', 'Swaps', 'amber'],
];
export const TYPES = { perp: 'Perpetual', swap: 'Swap' };
// venue colours on the execution dot plot, by venue key; Omni is always blue
export const VENUE_COLOR = { hl: 'teal', lighter: 'sky' };

// The Interval control, in the form of the cards' controls: every card that draws bars over days carries it (card.js
// buildTime decides, so a card that comes to draw them takes it without an entry here). It offers only the intervals that
// draw at least three bars of about a pixel and a half each, opens on the range's own bar, and is not shown when one
// interval is left (7D) or while Cumulative draws the running total.
export const INTERVAL = { key: 'interval', label: 'Interval', options: [{ v: 'd', label: 'Daily' }, { v: 'w', label: 'Weekly' }, { v: 'm', label: 'Monthly' }] };

const S = (col, label, color, extra) => ({ col, label, color, ...extra });
const WEEKLY_TRADER_RETENTION = {
  form: 'weeklyRetention', title: 'Weekly trader retention',
  info: "Share of traders charged a spread in the prior week who were charged a spread again the following week. A trade is identified on-chain from the Protocol Treasury’s share of the spread. Only complete UTC weeks, Monday through Sunday, are shown.",
  source: 'Arbitrum', file: 'weekly-trader-retention', keys: ['rows'], siteEvents: false,
};
// The same destination labels and colours on the Genesis chart, recipients table and wallet panel.
export const GENESIS_DESTINATIONS = [['held', 'Held by recipient', 'blue'], ['exchange', 'Sent to an exchange', 'amber'],
  ['pool', 'Into DEX pools', 'coral'], ['elsewhere', 'Moved elsewhere', 'grey']];
const WHERE_COLORS = Object.fromEntries(GENESIS_DESTINATIONS.map(([key, , color]) => [key, color]));
const WHERE_LABELS = Object.fromEntries(GENESIS_DESTINATIONS.map(([key, label]) => [key, label]));
const byGroup = prefix => GROUPS.map(([k, l, c]) => S(`${prefix}.${k}`, l, c));
// the three groups of the whole universe: TradFi is every perpetual or swap on a non-crypto underlying
const TOP = prefix => [S(`${prefix}.crypto_majors`, 'Crypto majors', 'blue'), S(`${prefix}.other_crypto`, 'Other crypto', 'sky'), S(`${prefix}.tradfi`, 'TradFi', 'amber')];

// `drill`: what a click on the card's chart opens beside the page for the clicked day, week, month or report period
// (inspect-core.js DRILLS: names, or { k, ...arguments }): what moved the point and what is inside it, never a figure
// the card's tooltip already gives, nor what another page already shows. A card whose points hold nothing we publish
// (accounts, levels such as TVL and the treasury, a market's own page, Operating Results, whose page carries the
// statement by period and the daily chart) has none and is not clickable.
// The buyback and burn cards' Unit (`var.burn`, `var.burn_days`): USD, the money for buyback and burn per day (the
// treasury's inflow, with spend once buys are on chain), or tokens burned per day; each offered only with its series.
// Not keyed `unit`: a control's key takes the chosen value, which would stand in for the unit
const BURN_UNIT = {
  key: 'measure', label: 'Unit', default: 'usd', options: [
    // the owner (4 Dec 2026): nothing on the page begins with "For"; the spend series (no data yet, never shown) is `Spent`
    // until it has data and the owner names it
    { v: 'usd', label: 'USD', needs: 'treasury_daily.inflow', set: { shape: 'sub:treasury_daily', unit: 'usd', series: [S('inflow', 'Buyback and burn', 'blue'), S('spend', 'Spent', 'teal')] } },
    { v: 'tokens', label: 'Tokens', needs: 'daily.burned', set: { shape: 'sub:daily', unit: 'tokens', series: [S('burned', 'Burned', 'blue')] } },
  ],
};

export const CATALOG = [
  // ------------------------------------------------------------------ Overview: all products
  // The summary page, and the one page allowed to repeat (owner, 23 Nov 2026). Four totals, then the headline
  // chart of every section in its plainest form: totals, no splits. Each card names its home card (`pointer`),
  // where the same series is broken down, and its title opens that card. When a second product is live the
  // figures here are Omni plus Pro. A tile marked `spark` draws its own series (the counter, or the running sum of
  // what it adds up) as a faint line along its bottom edge.
  {
    id: 'ov.t_volume', tab: 'overview', span: 3, form: 'stat', spark: true, title: 'Cumulative volume', pointer: 'mk.volume',
    info: "Total USD notional traded on Variational since launch, as reported by the Omni API's cumulative volume counter.",
    source: 'Omni API', file: 'volume_daily',
    headline: { rule: 'last', col: 'cumulative', label: 'All time', unit: 'usd' },
  },
  {
    id: 'ov.t_revenue', tab: 'overview', span: 3, form: 'stat', spark: true, title: 'Cumulative gross revenue', pointer: 'fin.cumulative',
    info: "Total spread paid by traders, which Variational reports as spreads paid, summed across its biweekly updates since 6 Mar 2026, the first to disclose it. Company-reported and unaudited.",
    source: 'Variational reports', file: 'financials', shape: 'periods',
    headline: { rule: 'sumAll', col: 'spreads_paid', label: 'Since Feb 2026', unit: 'usd' },
  },
  {
    id: 'ov.t_profit', tab: 'overview', span: 3, form: 'stat', spark: true, title: 'Cumulative net profit', pointer: 'fin.cumulative',
    info: "Gross revenue less market-making costs and user rewards, summed across Variational's biweekly updates since 6 Mar 2026, the first to disclose it. Company-reported and unaudited.",
    source: 'Variational reports', file: 'financials', shape: 'periods',
    headline: { rule: 'sumAll', col: 'net_profit', label: 'Since Feb 2026', unit: 'usd' },
  },
  {
    id: 'ov.t_accounts', tab: 'overview', span: 3, form: 'stat', spark: true, title: 'Accounts funded since launch', pointer: 'ac.new',
    info: "Accounts that have received at least one deposit since launch. Each Omni account holds its funds in its own settlement pool on Arbitrum.",
    source: 'Arbitrum', file: 'accounts',
    headline: { rule: 'sumAll', col: 'first_funded', label: 'All time', unit: 'count' },
  },
  {
    id: 'ov.volume', tab: 'overview', span: 12, title: 'Trading volume', pointer: 'mk.volume',
    info: "USD notional traded per UTC day across all products, crypto and TradFi; every market was crypto before 19 May 2026. Sources by period: the Omni API from 24 Jan 2026 and Variational's reported two-week averages before that.",
    source: 'Omni API, Variational reports', file: 'volume_daily',
    drill: ['markets'],
    unit: 'usd', agg: 'sum', mark: 'bar',
    series: [S('total', 'Volume', 'blue')],
    // stacked by the file's crypto and TradFi split where it has one; other days are one grey Not split bar.
    // Until the file carries the split, the total is drawn alone.
    splitBy: { total: 'total', parts: [S('split.crypto', 'Crypto', 'blue'), S('split.tradfi', 'TradFi', 'coral')] },
    // Cumulative draws the pipeline's own running total, never a sum made in the browser
    cumulative: { col: 'cumulative', label: 'Cumulative volume', headline: 'All time' },
    toggles: ['cum'],
    // at All the total would be the cumulative tile's figure again, so the headline is the daily average there
    headline: { rule: 'sum', col: 'total', label: '{range} total', delta: 'pct', at: { all: { rule: 'mean', label: '{range} daily average' } } },
  },
  {
    id: 'ov.oi', tab: 'overview', span: 6, title: 'Open interest', pointer: 'mk.oi',
    info: "USD notional of open positions. One-sided counts traders' long and short positions; dual-sided, the basis Variational reports, also counts OLP's opposite side and is twice as large. Sources by period: the Omni API from 24 Jan 2026 and, before that, Variational's reports on their publication dates.",
    source: 'Omni API, Variational reports', file: 'oi_daily',
    drill: ['markets_oi'],
    unit: 'usd', agg: 'last', mark: 'line',
    controls: [{
      key: 'basis', label: 'Basis', default: 'one', options: [
        { v: 'one', label: 'One-sided', set: { series: [S('total', 'Open interest, one-sided', 'blue')], basisLabel: 'one-sided' } },
        { v: 'dual', label: 'Dual-sided', needs: 'dual', set: { series: [S('dual', 'Open interest, dual-sided', 'blue')], basisLabel: 'dual-sided' } },
      ],
    }],
    headline: { rule: 'last', label: 'Latest, {basis}', delta: 'pct' },
  },
  {
    id: 'ov.tvl', tab: 'overview', span: 6, title: 'TVL, USDC',
    info: "USDC held on Arbitrum in settlement pools, the Core OLP Vault, the Protocol Treasury and the referral reward pool, at the end of each UTC day. Excludes capital OLP holds on external venues for hedging.",
    source: 'Arbitrum', file: 'tvl',
    unit: 'usd', agg: 'last', mark: 'line',
    series: [S('total', 'TVL', 'blue')],
    headline: { rule: 'last', col: 'total', label: 'Latest', delta: 'pct' },
  },
  {
    id: 'ov.revenue', tab: 'overview', span: 6, title: 'Gross revenue', pointer: 'fin.daily',
    // the owner's exception to the "Implied" title rule (4 Dec 2026, AGENTS.md): the daily figure fin.daily draws,
    // titled as he asked; the info text says what the title does not
    info: "Spread paid by traders per UTC day, which Variational reports as spreads paid. Derived from on-chain data: the USDC the Protocol Treasury collects, divided by its share of each spread (20% since 25 Mar 2026). Each two-week total is checked against Variational's biweekly update.",
    source: 'Arbitrum, Variational reports', file: 'spreads_daily',
    unit: 'usd', agg: 'sum', mark: 'bar',
    series: [S('implied', 'Gross revenue', 'blue')],
    // at All the range's total would be close to the cumulative tile's figure, so the headline is the daily average
    // there, as Trading volume has it
    headline: { rule: 'sum', col: 'implied', label: '{range} total', delta: 'pct', at: { all: { rule: 'mean', label: '{range} daily average' } } },
  },
  {
    id: 'ov.profit', tab: 'overview', span: 6, title: 'Net profit', pointer: 'fin.waterfall',
    info: "Gross revenue less market-making costs and user rewards in each two-week reporting period. Company-reported and unaudited.",
    source: 'Variational reports', file: 'financials', shape: 'periods',
    drill: [{ k: 'period', parts: [['spreads_paid', 'Gross revenue', 'usd'], ['mm_costs', 'Market-making costs', 'usd'], ['rewards', 'Rewards', 'usd']] }],
    unit: 'usd', agg: 'sum', mark: 'bar',
    series: [S('net_profit', 'Net profit', 'blue')],
    headline: { rule: 'last', col: 'net_profit', label: 'Latest two weeks', delta: 'pct' },
  },
  {
    id: 'ov.traded', tab: 'overview', span: 6, title: 'Accounts that traded', pointer: 'ac.traded',
    info: "Accounts charged a spread during the 1, 7 or 30 days ending on each date. A trade is identified on-chain when the Protocol Treasury collects its share of the spread from the account's settlement pool; $0.10 deposit and withdrawal fees are excluded. Available from 24 Jan 2026.",
    source: 'Arbitrum', file: 'accounts',
    unit: 'count', agg: 'last', mark: 'line',
    controls: [{
      key: 'window', label: 'Traded within', default: '1d', options: [
        { v: '1d', label: '1 day', set: { series: [S('traded_1d', 'Traded, 1 day', 'blue')], windowLabel: '1 day' } },
        { v: '7d', label: '7 days', needs: 'traded_7d', set: { series: [S('traded_7d', 'Traded, 7 days', 'blue')], windowLabel: '7 days' } },
        { v: '30d', label: '30 days', needs: 'traded_30d', set: { series: [S('traded_30d', 'Traded, 30 days', 'blue')], windowLabel: '30 days' } },
      ],
    }],
    headline: { rule: 'last', label: 'Within {window}', delta: 'pct' },
  },
  {
    id: 'ov.weekly_retention', tab: 'overview', span: 6, pointer: 'ac.weekly_retention', ...WEEKLY_TRADER_RETENTION,
  },
  {
    // Variational among other venues: a platform-level chart, so it lives here rather than on a product page
    id: 'mk.peers', tab: 'overview', span: 12, title: "Omni’s share of OI across 7 venues",
    info: "Omni's one-sided open interest as a share of the combined total for Omni and the six largest other on-chain derivatives venues, per DefiLlama. Hyperliquid includes its HIP-3 markets, such as trade[XYZ], which DefiLlama reports from 26 Jan 2026, the start of the chart.",
    source: 'Omni API, DefiLlama', file: 'peers_oi', shape: 'peers',
    drill: [{ k: 'venues', of: 'peers', name: 'Open interest', sub: 'one-sided', head: 'card' }],
    unit: 'usd', agg: 'last', mark: 'line', dynamic: 'peers', keys: ['variational', 'venues'],
    toggles: ['venues'], // alternate view: venue levels, Omni blue, others grey
    headline: { rule: 'peersShare', label: 'Latest', unit: 'pct', delta: 'pp' },
  },
  {
    id: 'ov.treasury', tab: 'overview', span: 4, title: 'Protocol Treasury holdings, USDC', pointer: 'tr.holdings',
    info: "USDC held at the Protocol Treasury address on Arbitrum at the end of each UTC day.",
    source: 'Arbitrum', file: 'treasury',
    unit: 'usd', agg: 'last', mark: 'line',
    series: [S('balance', 'Protocol Treasury', 'blue')],
    headline: { rule: 'last', col: 'balance', label: 'Latest', delta: 'pct' },
  },
  {
    id: 'ov.olp', tab: 'overview', span: 4, title: 'OLP PnL', pointer: 'olp.period',
    info: "Profit or loss of OLP, the counterparty to every Omni trade, in each two-week period, as reported in Variational's biweekly updates.",
    source: 'Variational reports', file: 'financials', shape: 'periods',
    drill: [{ k: 'period', parts: [['net_profit', 'Net profit', 'usd'], ['treasury_inflow', 'Protocol Treasury inflow', 'usd']] }],
    unit: 'usd', agg: 'last', mark: 'bar',
    series: [S('olp_pnl', 'OLP PnL', 'blue')],
    headline: { rule: 'last', col: 'olp_pnl', label: 'Latest two weeks', delta: 'pct' },
  },
  {
    id: 'ov.vault', tab: 'overview', span: 4, title: 'Core OLP Vault balance, USDC', pointer: 'olp.vault',
    info: "USDC held at the Core OLP Vault address on Arbitrum at the end of each UTC day. This is a working balance and excludes capital OLP holds on external venues for hedging.",
    source: 'Arbitrum', file: 'olp_chain',
    unit: 'usd', agg: 'last', mark: 'line',
    series: [S('vault_balance', 'Core OLP Vault', 'blue')],
    headline: { rule: 'last', col: 'vault_balance', label: 'Latest', delta: 'pct' },
  },
  {
    id: 'ov.map', tab: 'overview', span: 12, form: 'treemap', lazy: true, lazyH: [580, 500], title: 'Market map', pointer: 'mk.map', opens: 'omni/markets',
    info: "All listed markets, sized by 24-hour volume and coloured by asset class, as of the latest Omni API snapshot. Selecting a market opens its page.",
    source: 'Omni API', file: 'markets_latest', keys: ['rows'],
  },

  // ------------------------------------------------------------------ Products · Omni · Markets
  // Every card on this page reads the scope chosen by the two filter rows (`markets_scope.scopes[<asset>.<inst>]`)
  // and is identical in every scope; three cards appear only in the scope they belong to.
  {
    id: 'mk.volume', tab: 'omni/markets', span: 6, scoped: true, title: 'Trading volume',
    info: "USD notional traded per UTC day in the selected markets; every market was crypto before 19 May 2026. Market-level splits come from Omni API snapshots from 24 Jan 2026. Earlier totals are Variational's reported two-week totals averaged per day.",
    source: 'Omni API, Variational reports', file: 'markets_scope', keys: ['volume'],
    drill: ['markets'],
    // a flow: always bars, stacked by band (crypto is one band, Crypto perpetuals); a day whose total is known without
    // its split is one grey Not split bar. `legendRow`: with one band (Crypto Perpetuals) there is no legend and the
    // plot takes its row
    unit: 'usd', agg: 'sum', mark: 'bar', bands: 'volume', valueName: 'Volume', legendRow: true,
    toggles: ['share', 'cum'],
    headline: { rule: 'sum', col: 'volume.total', label: '{range} total', delta: 'pct' },
  },
  {
    id: 'mk.oi', tab: 'omni/markets', span: 6, scoped: true, title: 'Open interest, one-sided',
    info: "Traders' long and short positions in the selected markets at the end of each UTC day; OLP holds the opposite side. Market-level splits come from Omni API snapshots from 24 Jan 2026; every market was crypto before 19 May 2026. Earlier totals are Variational's reported figures.",
    source: 'Omni API, Variational reports', file: 'markets_scope', keys: ['oi'],
    drill: ['markets_oi'],
    // stacked bars by band, with Not split where the total is known without its split; one series is a line (one band
    // that holds the whole total, crypto on Crypto Perpetuals, stays bars)
    unit: 'usd', agg: 'last', mark: 'bar', singleMark: 'line', bands: 'oi', valueName: 'Open interest', legendRow: true,
    toggles: ['share'],
    headline: { rule: 'last', col: 'oi.total', label: 'Latest', delta: 'pct' },
  },
  {
    // Every scope keeps whole 12-column rows, and halves stay halves down to 1000 px wide. All Markets: long/short and
    // ten largest, TradFi share and TradFi volume by asset class, turnover and flow (6 each). The crypto and TradFi
    // perpetual tabs: long/short and ten largest (6 each), then turnover across the row. A scope with few markets
    // (Swaps) drops ten largest: long/short and turnover (6 each), then pairs across the row.
    id: 'mk.ls', tab: 'omni/markets', span: 6, scoped: true, title: 'Long/short ratio',
    info: "Traders' long open interest divided by their short open interest in the selected markets, at the end of each UTC day. The 7D range plots half-hourly values.",
    source: 'Omni API', file: 'markets_scope',
    drill: ['ls'],
    unit: 'ratio', agg: 'last', mark: 'line',
    series: [S('ls_ratio', 'Long/short ratio', 'blue')],
    // the tooltip also carries the two sides behind the ratio
    tip: [{ label: 'Long', col: 'long' }, { label: 'Short', col: 'short' }, { label: 'Long minus short', minus: ['long', 'short'] }],
    // at 7D the card draws the scope's half-hourly snapshots; with fewer than three points it draws the two sides as bars
    intraday: true, thinBars: { unit: 'usd', name: 'Open interest', series: [S('long', 'Long', 'long'), S('short', 'Short', 'short')] },
    headline: { rule: 'last', col: 'ls_ratio', label: 'Latest', unit: 'ratio', delta: 'abs' },
  },
  // No Markets listed card (owner, 3 Dec 2026). markets_scope keeps `listed`: the page reads it to tell a scope with few
  // markets (`few` in NAV).
  {
    id: 'mk.concentration', tab: 'omni/markets', span: 6, few: 'hide', scoped: true, title: 'Volume share of the top 10 markets',
    info: "Share of each day's total volume traded in the ten most active markets.",
    source: 'Omni API', file: 'markets_scope',
    drill: ['top10'],
    unit: 'pct', agg: 'last', mark: 'line', unitLabel: 'Share of volume',
    series: [S('top10_share', 'Ten largest markets', 'blue')],
    headline: { rule: 'last', col: 'top10_share', label: 'Latest', delta: 'pp' },
  },
  {
    // a trailing seven-day share needs seven consecutive days of snapshots; until then the card stays off the page
    id: 'tf.share', tab: 'omni/markets', span: 6, only: { scope: 'all.all' }, hideEmpty: true, title: 'TradFi share of volume and OI, 7D avg',
    info: "TradFi perpetuals and swaps as a share of total Omni volume and open interest, measured over the trailing seven days.",
    source: 'Omni API', file: 'tradfi',
    drill: ['tradfi_share'],
    // the daily share is a weekly sawtooth (swaps are closed at weekends), so the lines are trailing seven-day shares
    unit: 'pct', agg: 'last', mark: 'line', unitLabel: '7-day average',
    series: [S('share_volume_7d', 'Volume', 'blue'), S('share_oi_7d', 'Open interest', 'teal')],
    // TradFi volume over the range divided by all volume on the same days
    // TradFi volume over the range divided by ALL volume over it; zero before the first TradFi listing (tradfi.json)
    headline: { rule: 'value', path: 'share_volume_range.{range}', label: '{range} share of volume', unit: 'pct' },
  },
  {
    // perpetuals and swaps together, so on All Markets rather than a TradFi tab
    id: 'tf.classes', tab: 'omni/markets', span: 6, only: { scope: 'all.all' }, title: 'TradFi volume share by asset class',
    info: "Share of TradFi volume by asset class, perpetuals and swaps combined, from 19 May 2026.",
    source: 'Omni API', file: 'tradfi',
    drill: ['tradfi_class'],
    // tradfi.json's class volumes, stacked to 100% in each bar; FX, with no listing, draws nothing
    unit: 'pct', agg: 'sum', mark: 'bar', stack: true, shares: true, dynamic: 'classes', classes: 'volume_cls',
  },
  {
    // across the row unless it shares one: with flow in All Markets, with long/short where ten largest is left out (`few`)
    id: 'mk.turnover', tab: 'omni/markets', span: 6, spanIn: { 'crypto.all': 12, 'tradfi.perp': 12, 'tradfi.swap': 12 }, few: { span: 6 }, scoped: true, title: 'Volume-to-OI ratio, 7D avg',
    info: "Average daily volume over the trailing seven days divided by average one-sided open interest over the same days, for each group of markets in the selection. A group appears once its open interest exceeds $1 million.",
    source: 'Omni API', file: 'markets_scope', keys: ['turnover'],
    // one line per band of the scope's volume card, named and coloured as the bands (`crypto`: the crypto bands as one);
    // two or more lines carry their names at their ends, so this card never has a legend row to keep
    unit: 'times', agg: 'last', mark: 'line', unitLabel: '7-day average', dynamic: 'bandlines', bandLines: 'turnover', valueName: 'Volume to open interest',
  },
  {
    // after turnover, so on Swaps it takes the row beneath long/short and turnover
    id: 'sw.pairs', tab: 'omni/markets', span: 12, only: { inst: 'swap' }, form: 'dots', dots: 'pairs', title: 'Perpetual vs swap costs by underlying',
    info: "For each underlying listed as both a perpetual and a swap, compares the two instruments' quoted bid-ask spread for a $100,000 order or their cost of holding a long position. Carry is annualised funding for the perpetual and annualised long financing for the swap, on a 365-day basis.",
    source: 'Omni API', file: 'swap_pairs', keys: ['range'],
    points: [{ label: 'Perpetual', color: 'coral', side: 'perp' }, { label: 'Swap', color: 'amber', side: 'swap' }],
    controls: [{
      key: 'metric', label: 'Metric', default: 'ba', options: [
        { v: 'ba', label: 'Bid-ask at $100K', set: { field: 'ba100k', unit: 'bps' } },
        { v: 'carry', label: 'Long carry', set: { field: 'carry', unit: 'rate' } },
      ],
    }],
  },
  {
    id: 'mk.flow', tab: 'omni/markets', span: 6, only: { scope: 'all.all' }, title: 'Markets listed and removed',
    info: "Markets added to and removed from Omni in each calendar month, dated by the first and last day each appears in the daily market data, from May 2026. First 30 days is the median volume a month's new markets traded in their first 30 days.",
    source: 'Omni API', file: 'flow', shape: 'monthly', keyPrefix: 'monthly.',
    drill: ['flow'],
    unit: 'count', agg: 'sum', mark: 'bar', mirror: true,
    series: [S('listed', 'Listed', 'blue'), S('removed', 'Removed', 'grey', { neg: true })],
    controls: [{
      key: 'metric', label: 'Metric', default: 'markets', options: [
        { v: 'markets', label: 'Markets' },
        { v: 'first30', label: 'First 30 days', needs: 'first30_median', set: { series: [S('first30_median', 'Median volume, first 30 days', 'blue')], unit: 'usd', mirror: false } },
      ],
    }],
  },
  {
    id: 'mk.table', tab: 'omni/markets', span: 12, form: 'table', title: 'Latest market statistics',
    info: "Every market as of the latest Omni API snapshot. Open interest is traders' long plus short positions. Volume to open interest is 24-hour volume divided by open interest. Funding is the latest applied rate, annualised; swaps show financing rates for longs and shorts. Slippage is half the indicative bid-ask spread for a $100,000 order, in basis points.",
    source: 'Omni API', file: 'markets_latest', keys: ['rows'],
  },
  // The market map, in every tab (it follows the tab's selection), appended after the table so nothing above moves,
  // and `lazy`: it reads its file only when it comes near the window (card.js), so the first screen never waits for it.
  {
    id: 'mk.map', tab: 'omni/markets', span: 12, form: 'treemap', lazy: true, lazyH: [580, 500], follows: true, title: 'Market map',
    info: "Listed markets in the selection, sized by 24-hour volume or one-sided open interest and coloured by asset class, as of the latest Omni API snapshot. Selecting a market opens its page.",
    source: 'Omni API', file: 'markets_latest', keys: ['rows', 'map'],
    controls: [{ key: 'size', label: 'Size', default: 'vol', options: [{ v: 'vol', label: 'Volume' }, { v: 'oi', label: 'Open interest' }] }],
  },
  {
    // the market page, `/<page>/<TICKER>`: not a card on the grid, opened from a row of the table
    id: 'mk.market', tab: 'omni/markets', span: 12, form: 'market', page: true, title: 'Market history',
    info: "Daily values for this market from Omni API snapshots, in UTC. Volume is the trailing 24 hours as of 00:00. Slippage is the daily median of half the indicative bid-ask spread at each order size, in basis points from the mid price. History begins 24 Jan 2026.",
    source: 'Omni API', file: 'market/<TICKER>', keys: ['*'],
    // the same five as the Markets page, in the same order; each is a card with the latest value as its headline
    panels: [
      { key: 'volume', title: 'Trading volume, trailing 24h', unit: 'usd', agg: 'last', mark: 'bar', series: [S('vol24h', 'Volume, trailing 24h', 'blue')],
        info: "USD notional traded in this market over the trailing 24 hours, as of 00:00 UTC each day, from Omni API snapshots. History begins 24 Jan 2026.",
        headline: { rule: 'last', col: 'vol24h', label: '{date}' } },
      { key: 'oi', title: 'Open interest, long and short', unit: 'usd', agg: 'last', mark: 'area', mirror: true, series: [S('oi_long', 'Long', 'long'), S('oi_short', 'Short', 'short', { neg: true })],
        info: "Traders' long and short positions in this market, in USD notional. Daily values from Omni API snapshots, in UTC. History begins 24 Jan 2026.",
        // the file's one-sided total; until it carries one, the two sides are added here
        headline: { rule: 'last', col: 'oi', or: 'lastStack', label: 'One-sided, {date}' } },
      { key: 'ls', title: 'Long/short ratio', unit: 'ratio', agg: 'last', mark: 'line', series: [S('ls_ratio', 'Long/short ratio', 'blue')], tip: [{ label: 'Long', col: 'oi_long' }, { label: 'Short', col: 'oi_short' }, { label: 'Long minus short', minus: ['oi_long', 'oi_short'] }],
        info: "Traders' long open interest divided by their short open interest in this market. Daily values from Omni API snapshots, in UTC. History begins 24 Jan 2026.",
        headline: { rule: 'last', col: 'ls_ratio', label: '{date}' } },
      { key: 'funding', title: 'Annualised funding rates', only: 'perp', unit: 'rate', agg: 'last', mark: 'line', series: [S('funding_ann', 'Funding', 'blue')],
        info: "Funding rate applied in this market, annualised. Daily values from Omni API snapshots, in UTC. History begins 24 Jan 2026.",
        headline: { rule: 'last', col: 'funding_ann', label: '{date}' } },
      { key: 'financing', title: 'Annualised financing rates', only: 'swap', unit: 'rate', agg: 'last', mark: 'line', series: [S('fin_long_ann', 'Longs pay', 'blue'), S('fin_short_ann', 'Shorts receive', 'blue', { faint: true })],
        info: "Financing rates for long and short positions in this swap, annualised. Daily values from Omni API snapshots, in UTC. History begins 17 Oct 2026.",
        headline: { rule: 'last', col: 'fin_long_ann', label: 'Longs pay, {date}' } },
      // slippage is one way from mid; the file carries it at each size
      { key: 'slippage', title: 'Quoted slippage by order size', unit: 'bps', agg: 'last', mark: 'line', series: [S('slip1k_bps', '$1K', 'ramp:1'), S('slip100k_bps', '$100K', 'ramp:3'), S('slip1m_bps', '$1M', 'ramp:5')],
        info: "Daily median of half the indicative bid-ask spread at each order size, in basis points from the mid price, from Omni API snapshots. History begins 24 Jan 2026 at $100K and 17 Oct 2026 at the other sizes.",
        headline: { rule: 'last', col: 'slip100k_bps', label: '$100K, {date}' } },
    ],
    // the sixth card, for a market Omni shares with another venue (market_cost/index.json lists them): its own history
    // of what ex.venue pools per range, one daily median per venue, fees included (pipeline/compare.py, daily). No
    // headline: Omni's figure would sit beside the slippage card's, and a comparison has no one figure.
    cost: {
      key: 'cost', title: 'Round-trip cost by venue', file: 'market_cost/<TICKER>', unit: 'bps', agg: 'last', mark: 'line',
      unitLabel: 'bps of notional, with fees', compactCtl: true, source: 'Omni API and venue order books',
      info: "Round-trip cost: basis points to open and immediately close a position of the selected size, from Omni's quoted spread and the other venues' order books, with base taker fees. Daily median of half-hourly samples in which a venue's book is within 45 seconds of Omni's quote. Hyperliquid and Lighter.",
      controls: [{ key: 'size', label: 'Size', default: '100k', options: [['1k', '$1K'], ['100k', '$100K'], ['1m', '$1M']].map(([v, label]) => ({
        v, label, needs: `cost.${v}`, set: {
          // a venue whose fee is verified on no day carries its book cost alone, under its own name
          series: [S(`cost.${v}.omni`, 'Omni', 'blue'), S(`cost.${v}.hl`, 'Hyperliquid', VENUE_COLOR.hl), S(`cost.${v}.hl_book`, 'Hyperliquid, fee not included', VENUE_COLOR.hl),
            S(`cost.${v}.lighter`, 'Lighter', VENUE_COLOR.lighter), S(`cost.${v}.lighter_book`, 'Lighter, fee not included', VENUE_COLOR.lighter)],
          tip: [{ label: 'Samples', col: `cost.${v}.n`, unit: 'count' }],
        },
      })) }],
    },
  },

  // ------------------------------------------------------------------ Products · Omni · Market Share
  // Omni's figure as a percentage of each named venue's, never a share of a total market. Omni's own figures are the
  // site's (Omni API, with Variational's reports before 24 Jan 2026); the other venues' are CoinGecko's (owner, 30 Nov 2026), and the
  // perp DEXs' open interest history DefiLlama's (peers_oi). Four tiles at the latest hourly reading, then the ratios.
  {
    id: 'sh.t_vol_hl', tab: 'omni/share', span: 3, form: 'stat', title: 'Omni volume vs Hyperliquid, 24h',
    info: "Omni's trailing 24-hour volume as a percentage of Hyperliquid's, updated hourly. Omni's volume is from the Omni API; Hyperliquid's is from CoinGecko and includes its HIP-3 markets.",
    source: 'Omni API, CoinGecko', file: 'share', keys: ['latest.tiles.vol_hyperliquid'],
    headline: { rule: 'value', path: 'latest.tiles.vol_hyperliquid', label: 'Latest 24h', unit: 'pct' },
  },
  {
    id: 'sh.t_vol_bn', tab: 'omni/share', span: 3, form: 'stat', title: 'Omni volume vs Binance, 24h',
    info: "Omni's trailing 24-hour volume as a percentage of Binance Futures' volume, updated hourly. Omni's volume is from the Omni API; Binance's is from CoinGecko.",
    source: 'Omni API, CoinGecko', file: 'share', keys: ['latest.tiles.vol_binance'],
    headline: { rule: 'value', path: 'latest.tiles.vol_binance', label: 'Latest 24h', unit: 'pct' },
  },
  {
    id: 'sh.t_oi_hl', tab: 'omni/share', span: 3, form: 'stat', title: 'Omni OI vs Hyperliquid',
    info: "Omni's one-sided open interest as a percentage of Hyperliquid's, updated hourly. Both count each contract once: Hyperliquid's own figure counts both sides and is halved by CoinGecko. Hyperliquid includes its HIP-3 markets.",
    source: 'Omni API, CoinGecko', file: 'share', keys: ['latest.tiles.oi_hyperliquid'],
    headline: { rule: 'value', path: 'latest.tiles.oi_hyperliquid', label: 'Latest', unit: 'pct' },
  },
  {
    id: 'sh.t_oi_bn', tab: 'omni/share', span: 3, form: 'stat', title: 'Omni OI vs Binance',
    info: "Omni's one-sided open interest as a percentage of Binance Futures' open interest, updated hourly. Binance's figure is as reported to CoinGecko and matches its own API.",
    source: 'Omni API, CoinGecko', file: 'share', keys: ['latest.tiles.oi_binance'],
    headline: { rule: 'value', path: 'latest.tiles.oi_binance', label: 'Latest', unit: 'pct' },
  },
  {
    id: 'sh.vol_ex', tab: 'omni/share', span: 6, coverage: 'exchangeVolumeShare', title: 'Volume vs each CEX, 7D avg',
    info: "Omni's volume over the trailing seven UTC days as a percentage of each exchange's futures volume over the same days. Exchange volumes are CoinGecko's daily figures in BTC, converted to USD at CoinGecko's BTC price.",
    source: 'Omni API, CoinGecko', file: 'share',
    drill: [{ k: 'venues', of: 'volume_7d', only: ['binance', 'okx', 'bybit'], name: 'Volume', sub: '7 days', pct: true }],
    unit: 'pct', agg: 'last', mark: 'line',
    series: [S('volume_7d.binance', 'Binance', 'amber'), S('volume_7d.okx', 'OKX', 'grey2'), S('volume_7d.bybit', 'Bybit', 'coral')],
  },
  {
    id: 'sh.vol_dex', tab: 'omni/share', span: 6, coverage: 'share', title: 'Volume vs each perp DEX, 7D avg',
    info: "Omni's volume over the trailing seven UTC days as a percentage of Hyperliquid's, Aster's and Lighter's over the same days. Venue volumes are from CoinGecko. Hyperliquid includes its HIP-3 markets and Lighter its Robinhood Chain markets.",
    source: 'Omni API, CoinGecko', file: 'share',
    drill: [{ k: 'venues', of: 'volume_7d', only: ['hyperliquid', 'aster', 'lighter'], name: 'Volume', sub: '7 days', pct: true }],
    unit: 'pct', agg: 'last', mark: 'line',
    series: [S('volume_7d.hyperliquid', 'Hyperliquid', 'teal'), S('volume_7d.aster', 'Aster', 'rose'), S('volume_7d.lighter', 'Lighter', 'sky')],
  },
  {
    // read hourly from 30 Nov 2026: until 14 day ends exist the card draws the latest reading as one bar per exchange
    id: 'sh.oi_ex', tab: 'omni/share', span: 6, title: 'Open interest vs each CEX',
    info: "Omni’s one-sided open interest as a percentage of each exchange’s. Each UTC day uses the reading covering the most exchanges. Ties use the close, then the latest paired reading. CoinGecko coverage starts 30 Nov 2026. Bybit reports single-sided open interest.",
    source: 'Omni API, CoinGecko', file: 'share',
    drill: [{ k: 'venues', of: 'oi_exchange', name: 'Open interest', sub: 'one-sided', pct: true }],
    unit: 'pct', agg: 'last', mark: 'line', valueName: 'Omni as % of venue', category: 'Venue',
    series: [S('oi.binance', 'Binance', 'amber'), S('oi.okx', 'OKX', 'grey2'), S('oi.bybit', 'Bybit', 'coral')],
  },
  {
    id: 'sh.oi_dex', tab: 'omni/share', span: 6, coverage: 'dexOiShare', title: 'Open interest vs each perp DEX',
    info: "Omni's one-sided open interest as a percentage of Hyperliquid's, Aster's and Lighter's at the end of each UTC day, per DefiLlama. Each contract is counted once; Hyperliquid's own figure counts both sides and is halved. Hyperliquid includes its HIP-3 markets.",
    source: 'Omni API, DefiLlama', file: 'share',
    drill: [{ k: 'venues', of: 'oi_dex', name: 'Open interest', sub: 'one-sided', pct: true }],
    unit: 'pct', agg: 'last', mark: 'line', valueName: 'Omni as % of venue', category: 'Venue',
    series: [S('oi.hyperliquid', 'Hyperliquid', 'teal'), S('oi.aster', 'Aster', 'rose'), S('oi.lighter', 'Lighter', 'sky')],
  },
  {
    id: 'sh.table', tab: 'omni/share', span: 12, form: 'rows', title: 'Venues ranked by 24h volume',
    info: "Trailing 24-hour volume and open interest by venue, updated hourly. Omni's figures are from the Omni API; other venues' are from CoinGecko. Open interest counts each position once for Omni, Hyperliquid, Lighter and GMX; other venues are as reported to CoinGecko.",
    source: 'Omni API, CoinGecko', file: 'share', keys: ['latest.rows'], list: 'latest.rows', pageSize: 12, mark: 'omni',
    columns: [
      { label: 'Venue', field: 'name', kind: 'text' },
      { label: 'Kind', field: 'kind', kind: 'text' },
      { label: 'Volume, 24h', field: 'volume_24h', unit: 'usd', num: true },
      { label: 'Open interest', field: 'oi', unit: 'usd', num: true },
      { label: 'Omni as % of volume', field: 'vol_pct', unit: 'pct', num: true },
      { label: 'Omni as % of open interest', field: 'oi_pct', unit: 'pct', num: true },
    ],
  },
  // No Hyperliquid by-market cards on this page (owner, 1 Dec 2026): Market Share is the overview across the large
  // exchanges and perp DEXs, and five cards on one venue read as a fixation. venues.json is still built each reading,
  // so the comparison keeps its history; the cards are in the history of this file (30 Nov 2026).

  // ------------------------------------------------------------------ Products · Omni · Execution
  {
    // every market Omni shares with Hyperliquid or Lighter (execution_compare.json, pipeline/compare.py): crypto
    // perpetuals paired by symbol as the venue panel pairs them, TradFi swaps where venues.json carries a reviewed pair,
    // TradFi perpetuals from hl_pairs.json and lighter_pairs.json. The title says what is drawn: it follows the Metric control (`set.title`);
    // the Data page lists the card once, under this cost title
    id: 'ex.venue', tab: 'omni/execution', span: 12, form: 'dots', dots: 'venue', title: 'Round-trip cost by venue',
    info: "Median round-trip cost uses Omni's spread and other venues' order books, plus optional taker fees. Funding averages the annualised rates longs pay. Triangles mark off-scale rates. Omni and at least one other venue each need eight samples. Sample periods can differ by venue.",
    // a row's market name opens that market's page (`opens`), as a row of the Markets table does
    source: 'Omni API and venue order books', file: 'execution_compare', unit: 'bps', keys: ['range'], showFirst: 15, compactCtl: true, opens: 'omni/markets',
    controls: [
      // one group of markets at a time, as the Markets tabs: the 15 largest compared markets of the group, Show all for the
      // rest; the card opens on Swaps (the owner, 2 Dec 2026), or on All when no swap is compared. Every option is judged on
      // the rows in view (card.js venueOffer): a group with another venue's figure in the range, All where its rows hold two
      // groups or more, and below, a metric or size with another venue's figure in the group shown
      { key: 'group', label: 'Markets', default: 'swap', options: [{ v: 'all', label: 'All', needs: 'groups' }, { v: 'crypto', label: 'Crypto perpetuals', needs: 'group:crypto' },
        { v: 'tradfi_perp', label: 'TradFi perpetuals', needs: 'group:tradfi_perp' }, { v: 'swap', label: 'Swaps', needs: 'group:swap' }] },
      { key: 'metric', label: 'Metric', default: 'cost', options: [{ v: 'cost', label: 'Round-trip cost', needs: 'cost' },
        { v: 'funding', label: 'Funding', needs: 'funding', set: { title: 'Annualised funding rates by venue' } }] },
      // Size and Fees apply to cost only (`only`): under Funding they are hidden. Excluded is offered only where a venue's
      // cost in view carries a known fee above zero: elsewhere it draws what Included draws, and Included stays, so a
      // venue whose fee is not known still says so in its tooltip
      { key: 'size', label: 'Size', default: '100k', only: { metric: 'cost' }, options: [{ v: '1k', label: '$1K', needs: 'size:1k' }, { v: '100k', label: '$100K', needs: 'size:100k' }, { v: '1m', label: '$1M', needs: 'size:1m' }] },
      { key: 'fees', label: 'Fees', default: '1', only: { metric: 'cost' }, options: [{ v: '1', label: 'Included' }, { v: '0', label: 'Excluded', needs: 'fee' }] },
    ],
    headline: { rule: 'cheapest', label: 'markets cheapest on Omni', unit: 'count' },
  },
  {
    // the most traded perpetuals over the last 30 days, overall or in one group, a column per UTC day (weekly averages past
    // 90 days): funding_map.json
    id: 'ex.funding', tab: 'omni/execution', span: 12, form: 'heatmap', heat: 'funding', title: 'Annualised funding rates',
    info: "Latest shows the most recent hourly reading. Cells show UTC closing rates, averaged by week for ranges over 90 days. Positive rates mean longs pay shorts. From 24 Jan 2026.",
    source: 'Omni API', file: 'funding_map', also: 'markets_latest', keys: ['rate'],
    // perpetuals only: swaps carry financing, not funding
    controls: [{ key: 'group', label: 'Markets', default: 'all', options: [{ v: 'all', label: 'All' }, { v: 'crypto', label: 'Crypto perpetuals', needs: 'groups.crypto' },
      { v: 'tradfi_perp', label: 'TradFi perpetuals', needs: 'groups.tradfi_perp' }] }],
  },

  // ------------------------------------------------------------------ Products · Omni · Accounts
  // No Active accounts card (owner, 3 Dec 2026). accounts.json still carries the active counts: volume per active account
  // divides by the 30-day count at each month end. Rows: traded across the row, then pairs (6 each), then the cohorts.
  {
    // accounts that paid a spread (the Protocol Treasury's pulls), from 24 Jan 2026
    id: 'ac.traded', tab: 'omni/accounts', span: 12, title: 'Accounts that traded',
    info: "Accounts charged a spread during the 1, 7 or 30 days ending on each date. A trade is identified on-chain when the Protocol Treasury collects its share of the spread from the account's settlement pool; $0.10 deposit and withdrawal fees are excluded. Available from 24 Jan 2026.",
    source: 'Arbitrum', file: 'accounts',
    unit: 'count', agg: 'last', mark: 'line',
    controls: [{
      key: 'window', label: 'Traded within', default: '1d', options: [
        { v: '1d', label: '1 day', set: { series: [S('traded_1d', 'Traded, 1 day', 'blue')], windowLabel: '1 day' } },
        { v: '7d', label: '7 days', needs: 'traded_7d', set: { series: [S('traded_7d', 'Traded, 7 days', 'blue')], windowLabel: '7 days' } },
        { v: '30d', label: '30 days', needs: 'traded_30d', set: { series: [S('traded_30d', 'Traded, 30 days', 'blue')], windowLabel: '30 days' } },
      ],
    }],
    headline: { rule: 'last', label: 'Within {window}', delta: 'pct' },
  },
  {
    id: 'ac.weekly_retention', drill: ['retentionWeek'], tab: 'omni/retention', span: 6, ...WEEKLY_TRADER_RETENTION,
  },
  {
    id: 'rt.activity', drill: ['retentionWeek'], tab: 'omni/retention', span: 6, form: 'retentionTrend', title: 'Weekly traders by activity',
    file: 'retention-trends', keys: ['continued','fresh','recent','reactivated','follow'], source: 'Arbitrum', siteEvents: false, legendRow: true,
    info: 'Each wallet counts once per UTC week. Retained traders also traded the prior week. New traders first appear in the record. Reactivated traders returned after 28 full inactive days. Other returners missed the prior week but had a shorter break. Spreads identify trades from 24 Jan 2026.',
    controls: [{ key: 'view', label: 'View', default: 'count', options: [
      { v: 'count', label: 'Traders' },
      { v: 'share', label: 'Share', set: { title: 'Weekly trader share by activity' } },
      { v: 'follow', label: 'Next-week retention', set: { title: 'Reactivated trader retention',
        info: 'Share of traders returning after 28 full inactive days who traded again the following Monday–Sunday UTC. Each point marks the week they returned after inactivity. Only complete follow-up weeks count.' } },
    ] }],
  },
  {
    id: 'rt.tiers', drill: ['retentionWeek'], tab: 'omni/retention', span: 12, form: 'retentionTrend', title: 'Weekly traders by payer tier',
    file: 'retention-trends', keys: ['pay0','pay1','pay2','pay3','pay4','pay5'], source: 'Arbitrum, Variational reports', siteEvents: false,
    info: 'Weekly traders grouped by 28-day implied gross revenue through Sunday. Treasury spread collections are divided by the daily Treasury share, assumed at 10% before 21 Feb 2026 and provisional since the latest report. Each wallet counts once. Ranges exclude the upper limit.',
    controls: [{ key: 'band', label: '28D implied revenue', default: 'pay5', options: [
        { v: 'all', label: 'All tiers' },
        { v: 'pay0', label: '<$10' }, { v: 'pay1', label: '$10–$100' },
        { v: 'pay2', label: '$100–$1K' }, { v: 'pay3', label: '$1K–$10K' },
        { v: 'pay4', label: '$10K–$100K' }, { v: 'pay5', label: '$100K+' },
    ] }],
  },
  {
    id: 'rt.compare', drill: ['retentionWeek'], tab: 'omni/retention', span: 12, form: 'weeklyComparison', heat: 'traderSize', measure: 'weekly', title: 'Weekly retention by collateral',
    info: 'Traders who returned the following week and their implied gross revenue relative to the prior week. Both figures use the same starting wallets. Changes are percentage points versus the previous week, with groups reset weekly.',
    source: 'Arbitrum, Variational reports', file: 'size-cohorts', keys: ['weeks'],
    controls: [{ key: 'tier', label: 'Group by', default: 'balance', options: [
        { v: 'balance', label: 'Collateral' }, { v: 'spend', label: 'Implied gross revenue' }, { v: 'frequency', label: 'Trading frequency' },
      ] }, { key: 'baseline', label: 'Week', choices:'sizeWeek', options: [] }],
  },
  {
    id: 'rt.trend', drill: ['retentionWeek'], compactCtl: true, tab: 'omni/retention', span: 12, form: 'retentionTrend', title: 'Trader and implied revenue retention',
    source: 'Arbitrum, Variational reports', file: 'size-cohorts', keys: ['weeks', 'through'], requires: 'weeks', siteEvents: false, legendRow: true,
    info: 'Returning traders and their implied gross revenue relative to the prior week. Groups reset weekly. Above 100% means higher revenue. Each tier history spans up to eight weeks ending on the selected date. All tiers share a scale within each measure.',
    controls: [
      { key: 'view', label: 'View', default: 'trends', options: [
        { v:'trends', label:'Weekly trends' },
        { v:'fixed', label:'Fixed cohort', set:{form:'heatmap',heat:'traderSize'} },
      ] },
      { key: 'tier', label: 'Group by', default: 'balance', options: [
        { v: 'balance', label: 'Collateral' }, { v: 'spend', label: 'Implied gross revenue', short:'Implied revenue' }, { v: 'frequency', label: 'Trading frequency' },
      ] },
      { key: 'segment', label:'Tier', choices:'segment', only:{view:'trends'}, options:[] },
      { key: 'measure', label:'Measure', only:{view:'fixed'}, default:'retention', options:[
        { v:'retention', label:'Trader retention', short:'Traders', set:{info:'Share of the starting week’s traders who traded in each later week. Columns show the Sunday ending each week. The starting group stays fixed.'} },
        { v:'revenue', label:'Revenue retention', short:'Revenue', set:{info:'The same wallets’ implied gross revenue each week as a percentage of their starting week’s revenue. Columns show the Sunday ending each week.'} },
      ] },
      { key:'baseline', label:'Starting week', choices:'sizeWeek', only:{view:'fixed'}, options:[] },
    ],
  },
  {
    id: 'ac.trader_cohorts', drill: ['retentionWeek'], tab: 'omni/retention', span: 12, form: 'heatmap', heat: 'firstTrade', title: 'Trader retention by first-trade month',
    info: "For each first-trade month, each cell shows returning traders as a share of traders with a complete UTC age week. Week 1 covers days 1–7 after first trade. Recent cells can use part of a cohort. Blank cells have no eligible traders.",
    source: 'Arbitrum', file: 'first-trade-retention', also: 'first-trade-revenue', keys: ['cohorts'],
    controls: [{ key: 'measure', label: 'Measure', default: 'retention', options: [
      { v: 'retention', label: 'Retention' },
      { v: 'frequency', label: 'Trading frequency', set: { title: 'Trading days by first-trade month',
        info: 'Average UTC days traded per returning wallet in each complete week. W1 covers days 1–7 after the first observed trade. A new average requires at least five additional returning wallets.' } },
      { v: 'revenue', label: 'Implied gross revenue', set: { title: 'Implied gross revenue by first-trade month', asOfPath: '@first-trade-revenue.as_of',
        source: 'Arbitrum, Variational reports',
        info: "USDC collected from each cohort’s spreads divided by the Treasury’s reported share in force each day. Transfer fees are excluded. Week 1 covers UTC days 1–7 after first observed trade. The latest reported share applies until the next report. Blank cells have no complete weeks. Hatched cells lack revenue coverage." } },
    ] }],
  },
  {
    id: 'ac.new', tab: 'omni/accounts', span: 6, title: 'Newly funded accounts',
    info: "Accounts receiving their first deposit, per UTC day. Each Omni account holds its funds in its own settlement pool on Arbitrum.",
    source: 'Arbitrum', file: 'accounts',
    unit: 'count', agg: 'sum', mark: 'bar',
    series: [S('first_funded', 'Accounts first funded', 'blue')],
    toggles: ['cum'],
    headline: { rule: 'sum', col: 'first_funded', label: '{range} total', delta: 'pct' },
  },
  {
    id: 'ac.states', tab: 'omni/accounts', span: 6, title: 'Settlement pools by funding status',
    info: "All settlement pools ever created, grouped by current status: holding at least $1, previously funded and now empty, or never funded.",
    source: 'Arbitrum', file: 'accounts',
    unit: 'count', agg: 'last', mark: 'area', stack: true, valueName: 'Pools',
    series: [S('states.holding', 'Holding a balance', 'blue'), S('states.emptied', 'Emptied', 'sky'), S('states.never_funded', 'Never funded', 'grey')],
    toggles: ['share'],
    headline: { rule: 'last', col: 'states.holding', label: 'Holding a balance', delta: 'pct' },
  },
  {
    id: 'ac.volper', tab: 'omni/accounts', span: 6, title: 'Volume per active account, monthly',
    info: "Volume traded in each calendar month divided by the number of accounts active in the 30 days to month end.",
    source: 'Arbitrum, Omni API', file: 'accounts', shape: 'monthly', keyPrefix: 'monthly.',
    drill: [{ k: 'month', cols: [['volume', 'Volume', 'usd'], ['active_30d', 'Active within 30 days', 'count']] }],
    unit: 'usd', agg: 'last', mark: 'bar',
    series: [S('vol_per_active', 'Volume per active account', 'blue')],
    headline: { rule: 'last', col: 'vol_per_active', label: 'Latest month', delta: 'pct' },
  },
  // Gross revenue by account: the Protocol Treasury's share of each spread, taken from the account's pool, at the share in
  // force (revenue_accounts.json). Months with one share throughout only; no account is named.
  {
    id: 'ac.rev_per', tab: 'omni/accounts', span: 6, title: 'Implied gross revenue per payer, monthly',
    info: "Gross revenue per account that paid a spread in each month, shown as the mean or the median. Implied from on-chain data: USDC the Protocol Treasury collects from each account, divided by its share of spreads. Shown from April 2026, the first full month at a constant treasury share.",
    source: 'Arbitrum, Variational reports', file: 'revenue_accounts', shape: 'monthly', keyPrefix: 'monthly.',
    drill: [{ k: 'month', cols: [['revenue', 'Implied gross revenue', 'usd'], ['accounts', 'Paying accounts', 'count']] }],
    unit: 'usd', agg: 'last', mark: 'bar',
    controls: [{
      key: 'measure', label: 'Measure', default: 'mean', options: [
        { v: 'mean', label: 'Average', set: { series: [S('per_account', 'Average', 'blue')] } },
        { v: 'median', label: 'Median', needs: 'monthly.median', set: { series: [S('median', 'Median', 'blue')] } },
      ],
    }],
    headline: { rule: 'last', label: 'Latest month', delta: 'pct' },
  },
  {
    id: 'ac.rev_top', tab: 'omni/accounts', span: 6, title: 'Top payers’ share of implied gross revenue',
    info: "Share of each month's gross revenue paid by the 10, 100 and 1,000 highest-paying accounts. Implied from on-chain data: USDC the Protocol Treasury collects from each account, divided by its share of spreads. Shown from April 2026, the first full month at a constant treasury share.",
    source: 'Arbitrum, Variational reports', file: 'revenue_accounts', shape: 'monthly', keyPrefix: 'monthly.',
    unit: 'pct', agg: 'last', mark: 'line', minPoints: 1,
    series: [S('top10', 'Largest 10', 'blue'), S('top100', 'Largest 100', 'teal'), S('top1000', 'Largest 1,000', 'sky')],
    headline: { rule: 'last', col: 'half', label: 'Accounts paying half', unit: 'count' },
  },
  {
    id: 'ac.rev_age', tab: 'omni/accounts', span: 6, title: 'Implied gross revenue share by account age',
    info: "Each month's gross revenue, grouped by how long before that month the paying account was first funded. Implied from on-chain data: USDC the Protocol Treasury collects from each account, divided by its share of spreads. Shown from April 2026, the first full month at a constant treasury share.",
    source: 'Arbitrum, Variational reports', file: 'revenue_accounts', shape: 'monthly', keyPrefix: 'monthly.',
    unit: 'pct', agg: 'last', mark: 'bar', stack: true, shares: true,
    series: [S('age_12', '12 or more months before', 'sky'), S('age_6_11', '6 to 11 months before', 'coral'), S('age_3_5', '3 to 5 months before', 'amber'),
      S('age_1_2', '1 to 2 months before', 'teal'), S('age_0', 'Same month', 'blue')],
  },
  // ------------------------------------------------------------------ Products · Omni · Deposits
  {
    id: 'dp.flows', tab: 'omni/deposits', span: 12, coverage: 'flows', title: 'Deposits and withdrawals',
    info: "USDC deposited to and withdrawn from settlement pools by users, per UTC day, excluding settlement with OLP. New accounts are those first funded that day.",
    source: 'Arbitrum', file: 'accounts',
    drill: [{ k: 'deposits', dayOnly: true }],
    unit: 'usd', agg: 'sum', mark: 'bar', mirror: true,
    series: [S('deposits', 'Deposits', 'blue'), S('withdrawals', 'Withdrawals', 'amber', { neg: true })],
    net: { plus: 'deposits', minus: 'withdrawals', label: 'Net deposits' },
    controls: [{
      key: 'split', label: 'Split', options: [
        { v: 'none', label: 'None' },
        { v: 'cohort', label: 'New and returning', needs: 'net_new', set: { series: [S('net_new', 'New accounts', 'teal'), S('net_returning', 'Returning accounts', 'blue')], stack: true, mirror: false, net: null, totalLabel: 'Net deposits', thin: false } },
      ],
    }],
    toggles: ['cum'],
    headline: { rule: 'net', label: '{range} net', delta: 'abs' },
  },
  {
    id: 'dp.balances', tab: 'omni/deposits', span: 6, title: 'Settlement pool balances, USDC',
    info: "Total USDC held in settlement pools at the end of each UTC day. The balance changes with deposits, withdrawals and settlement with OLP.",
    source: 'Arbitrum', file: 'accounts',
    unit: 'usd', agg: 'last', mark: 'line',
    series: [S('pool_balance', 'Settlement pool balances', 'blue')],
    headline: { rule: 'last', col: 'pool_balance', label: 'Latest', delta: 'pct' },
  },
  {
    id: 'dp.tiers', tab: 'omni/deposits', span: 6, form: 'hbar', coverage: 'collateral', title: 'Balances by pool size',
    info: "Settlement pools grouped by current USDC balance. The share is the combined USDC balance of the largest 10, 100 or 1,000 pools divided by the balance of all pools.",
    source: 'Arbitrum', file: 'pools_snapshot', keys: ['tiers'], list: 'tiers', category: 'Pool size',
    controls: [{
      key: 'pools', label: 'Pool share', compact: true, inlineHeadline: true, default: '100',
      options: [10, 100, 1000].map(n => {
        const label = 'Top ' + (n === 1000 ? '1,000' : n) + ' share';
        return { v: String(n), label, needs: 'top_share.' + n, set: { rankHeadline: { rule: 'value', label, unit: 'pct', path: 'top_share.' + n } } };
      }),
    }, {
      key: 'measure', label: 'Measure', default: 'balance', options: [
        { v: 'balance', label: 'Balance', set: { field: 'balance', unit: 'usd', name: 'Balance', other: { field: 'pools', unit: 'count', name: 'Pools' } } },
        { v: 'pools', label: 'Pools', set: { field: 'pools', unit: 'count', name: 'Pools', other: { field: 'balance', unit: 'usd', name: 'Balance' } } },
      ],
    }],
    headline: { rule: 'value', path: 'top_share.100', label: 'Top 100 share', unit: 'pct' },
  },
  {
    id: 'dp.top', tab: 'omni/deposits', span: 12, form: 'rows', title: 'Largest settlement pools',
    info: "The 100 settlement pools with the largest current USDC balances. Each pool belongs to a single account.",
    source: 'Arbitrum', file: 'pools_snapshot', keys: ['top'], list: 'top', pageSize: 10,
    columns: [
      { label: 'Rank', kind: 'rank' },
      { label: 'Pool', field: 'pool', kind: 'address' },
      { label: 'Balance', field: 'balance', unit: 'usd', num: true },
      { label: 'Share', field: 'share', unit: 'pct', num: true },
      { label: 'First funded', field: 'first_funded', kind: 'date', num: true },
    ],
  },

  // ------------------------------------------------------------------ Products · Omni · OLP
  // three stat tiles, one figure each (a card that is a bare figure is always a tile, never a strip)
  {
    id: 'olp.pnl', tab: 'omni/olp', span: 3, form: 'stat', title: 'Latest two-week OLP PnL',
    info: "OLP's profit or loss for the latest two-week period, as reported in Variational's biweekly updates.",
    source: 'Variational reports', file: 'financials', keys: ['olp_summary.latest'],
    figure: { path: 'olp_summary.latest', unit: 'usd', label: 'Reported' },
  },
  {
    id: 'olp.lifetime', tab: 'omni/olp', span: 3, form: 'stat', title: 'Lifetime OLP PnL',
    info: "OLP's lifetime profit or loss, as reported in Variational's latest biweekly update.",
    source: 'Variational reports', file: 'financials', keys: ['olp_summary.lifetime'],
    figure: { path: 'olp_summary.lifetime', unit: 'usd', label: 'As of {date}', date: 'olp_summary.lifetime_as_of' },
  },
  {
    id: 'olp.periods', tab: 'omni/olp', span: 3, form: 'stat', title: 'Profitable two-week periods',
    info: "Number of two-week periods in which OLP was profitable, based on Variational's biweekly updates since 6 Mar 2026, the first to report PnL by period.",
    source: 'Variational reports', file: 'financials', keys: ['olp_summary.positive'],
    figure: { path: 'olp_summary.positive', of: 'olp_summary.periods', label: 'Since Feb 2026' },
  },
  {
    id: 'olp.offset', tab: 'omni/olp', span: 3, form: 'stat', title: 'Offsetting open interest',
    info: "The extent to which traders' long and short positions offset each other, reducing the exposure OLP must hedge. Calculated as the smaller side of open interest in each market, summed across markets, divided by the larger side, summed across markets.",
    source: 'Omni API', file: 'olp_market',
    headline: { rule: 'last', col: 'matched_share', label: '{date}', unit: 'pct' },
  },
  {
    id: 'olp.period', tab: 'omni/olp', span: 6, title: 'OLP PnL by two-week period',
    info: "OLP's reported profit or loss in each two-week period, in USD or per dollar of volume traded in that period.",
    source: 'Variational reports', file: 'financials', shape: 'periods',
    drill: [{ k: 'period', parts: [['net_profit', 'Net profit', 'usd'], ['treasury_inflow', 'Protocol Treasury inflow', 'usd']], views: { unit: { bps: [['olp_pnl', 'OLP PnL', 'usd'], ['volume', 'Volume', 'usd']] } } }],
    agg: 'last', mark: 'bar',
    controls: [{
      key: 'unit', label: 'Unit', default: 'usd', options: [
        { v: 'usd', label: 'USD', set: { unit: 'usd', series: [S('olp_pnl', 'OLP PnL', 'blue')] } },
        { v: 'bps', label: 'Per dollar of volume', needs: 'periods', set: { unit: 'bps', series: [S('olp_bps', 'OLP PnL per dollar of volume', 'blue')] } },
      ],
    }],
  },
  {
    id: 'olp.cum', tab: 'omni/olp', span: 6, title: 'Cumulative OLP PnL',
    info: "OLP's lifetime profit or loss as reported in each of Variational's biweekly updates.",
    source: 'Variational reports', file: 'financials', shape: 'periods',
    unit: 'usd', agg: 'last', mark: 'line',
    series: [S('lifetime_olp_pnl', 'Lifetime OLP PnL', 'blue')],
  },
  {
    id: 'olp.vault', tab: 'omni/olp', span: 12, height: 'xs', title: 'Core OLP Vault balance, USDC',
    info: "USDC held at the Core OLP Vault address on Arbitrum at the end of each UTC day. This is a working balance and excludes capital OLP holds on external venues for hedging.",
    source: 'Arbitrum', file: 'olp_chain',
    unit: 'usd', agg: 'last', mark: 'line',
    series: [S('vault_balance', 'Core OLP Vault', 'blue')],
    headline: { rule: 'last', col: 'vault_balance', label: 'Latest', delta: 'pct' },
  },

  // ------------------------------------------------------------------ Financials · Operating results
  // a row of stat tiles: sums of the report periods that end inside the selected range, each with its
  // change against the same number of preceding periods. A figure in a tile is not repeated as a chart headline.
  {
    id: 'fin.t_spreads', tab: 'financials/results', span: 3, form: 'stat', title: 'Gross revenue',
    info: "Spread paid by traders, which Variational reports as spreads paid. Sum of the biweekly updates with periods ending in the selected range. Company-reported and unaudited.",
    source: 'Variational reports', file: 'financials', shape: 'periods',
    headline: { rule: 'periodSum', col: 'spreads_paid', label: '{range} total', unit: 'usd', delta: 'pct' },
  },
  {
    id: 'fin.t_netrev', tab: 'financials/results', span: 3, form: 'stat', title: 'Net revenue',
    info: "Gross revenue less market-making costs. Sum of Variational's biweekly updates with periods ending in the selected range. Company-reported and unaudited.",
    source: 'Variational reports', file: 'financials', shape: 'periods',
    headline: { rule: 'periodSum', col: 'net_revenue', label: '{range} total', unit: 'usd', delta: 'pct' },
  },
  {
    id: 'fin.t_rewards', tab: 'financials/results', span: 3, form: 'stat', title: 'Revenue allocated to rewards',
    info: "Gross revenue allocated to referral rewards and, until 24 Mar 2026, loss refunds. The referral portion reflects USDC transferred to the referral reward pool, not amounts claimed by users. Sum of Variational's biweekly updates with periods ending in the selected range. Company-reported and unaudited.",
    source: 'Variational reports', file: 'financials', shape: 'periods',
    headline: { rule: 'periodSum', col: 'rewards', label: '{range} total', unit: 'usd', delta: 'pct' },
  },
  {
    id: 'fin.t_profit', tab: 'financials/results', span: 3, form: 'stat', title: 'Net profit',
    info: "Gross revenue less market-making costs and user rewards. Sum of Variational's biweekly updates with periods ending in the selected range. Company-reported and unaudited.",
    source: 'Variational reports', file: 'financials', shape: 'periods',
    headline: { rule: 'periodSum', col: 'net_profit', label: '{range} total', unit: 'usd', delta: 'pct' },
  },
  {
    id: 'fin.waterfall', tab: 'financials/results', span: 12, form: 'waterfall', title: 'Gross revenue to net profit',
    info: "Gross revenue, the spread paid by traders, less market-making costs gives net revenue; less user rewards gives net profit, which is divided between the Protocol Treasury and OLP. Market-making costs are derived as gross revenue minus net revenue. Company-reported and unaudited.",
    source: 'Variational reports', file: 'financials', unit: 'usd',
    // Period: the latest two weeks, the report periods ending inside the selected range, or any one report
    controls: [{ key: 'period', label: 'Period', default: 'latest', periods: true, options: [{ v: 'latest', label: 'Latest two weeks' }, { v: 'range', label: 'Selected range' }] }],
    steps: [
      { label: 'Gross revenue', field: 'spreads_paid', kind: 'total' },
      { label: 'Market-making costs', field: 'mm_costs', kind: 'minus' },
      { label: 'Net revenue', field: 'net_revenue', kind: 'total' },
      { label: 'Rewards', field: 'rewards', kind: 'minus' },
      { label: 'Net profit', field: 'net_profit', kind: 'total' },
      { label: 'Protocol Treasury', field: 'treasury_inflow', kind: 'part', color: 'blue' },
      { label: 'OLP', field: 'olp_pnl', kind: 'part', color: 'teal' },
    ],
  },
  {
    id: 'fin.cumulative', tab: 'financials/results', span: 6, title: 'Cumulative revenue and profit',
    info: "Running totals of gross revenue, net revenue and net profit as reported in Variational's biweekly updates since 6 Mar 2026.",
    source: 'Variational reports', file: 'financials', shape: 'ends:cumulative',
    unit: 'usd', agg: 'last', mark: 'line',
    series: [S('spreads_paid', 'Gross revenue', 'blue'), S('net_revenue', 'Net revenue', 'teal'), S('net_profit', 'Net profit', 'amber')],
  },
  {
    id: 'fin.statement', tab: 'financials/results', span: 6, title: 'Gross revenue allocation',
    info: "Allocation of each two-week period's gross revenue to Protocol Treasury inflow, user rewards, market-making costs and OLP PnL. Treasury inflow plus OLP PnL equals net profit.",
    source: 'Variational reports', file: 'financials', shape: 'periods',
    unit: 'usd', agg: 'sum', mark: 'bar', stack: true, totalLabel: 'Gross revenue',
    series: [
      S('treasury_inflow', 'Protocol Treasury', 'blue'), S('rewards', 'Rewards', 'sky'),
      S('mm_costs', 'Market-making costs', 'grey'), S('olp_pnl', 'OLP', 'teal'),
    ],
    toggles: ['share'], defaults: { share: true },
  },
  {
    id: 'fin.margins', tab: 'financials/results', span: 6, title: 'Net revenue and profit as % of gross revenue',
    info: "Net revenue and net profit as a percentage of gross revenue in each two-week period.",
    source: 'Variational reports', file: 'financials', shape: 'periods',
    unit: 'pct', agg: 'last', mark: 'line',
    series: [S('net_revenue_margin', 'Net revenue', 'teal'), S('net_profit_margin', 'Net profit', 'amber')],
  },
  {
    id: 'fin.perdollar', tab: 'financials/results', span: 6, title: 'Revenue and profit per $1 traded',
    info: "Reported gross revenue, net revenue and net profit divided by volume traded in the same two-week period, in basis points.",
    source: 'Variational reports', file: 'financials', shape: 'periods',
    unit: 'bps', agg: 'last', mark: 'line',
    series: [S('spreads_bps', 'Gross revenue', 'blue'), S('net_revenue_bps', 'Net revenue', 'teal'), S('net_profit_bps', 'Net profit', 'amber')],
  },
  {
    id: 'fin.daily', tab: 'financials/results', span: 12, title: 'Implied gross revenue',
    info: "Daily gross revenue implied from on-chain data: USDC received by the Protocol Treasury, divided by its share of gross revenue (10%, then 20% from 25 Mar 2026, when loss refunds ended). Totals for each reporting period fall within 5% of the gross revenue Variational reports. Shown from 21 Feb 2026.",
    source: 'Arbitrum, Variational reports', file: 'spreads_daily',
    unit: 'usd', agg: 'sum', mark: 'bar',
    series: [S('implied', 'Gross revenue, implied', 'blue')],
    toggles: ['cum'],
    headline: { rule: 'mean', col: 'implied', label: '{range} daily average', delta: 'pct', noCum: true },
  },
  {
    id: 'fin.table', tab: 'financials/results', span: 12, form: 'statement', title: 'Operating results by two-week period',
    info: "Changes compare consecutive reports without adjusting 13–15 day periods. Selected range compares equal report counts. Latest × 26 annualises the latest report. Margins use percentage points, rates use basis points and nonpositive bases use dollars. Volume is the change in cumulative volume. Ratios require matching periods.",
    source: 'Variational reports', file: 'financials',
    // line items as rows; `sum` rows add over periods, ratio rows divide two sums
    lines: [
      { label: 'Volume', field: 'volume', unit: 'usd' },
      { label: 'Gross revenue', field: 'spreads_paid', unit: 'usd', strong: true },
      { label: 'Market-making costs', field: 'mm_costs', unit: 'usd' },
      { label: 'Net revenue', field: 'net_revenue', unit: 'usd', strong: true },
      { label: 'Rewards', field: 'rewards', unit: 'usd' },
      { label: 'Net profit', field: 'net_profit', unit: 'usd', strong: true },
      { label: 'Protocol Treasury inflow', field: 'treasury_inflow', unit: 'usd' },
      { label: 'OLP PnL', field: 'olp_pnl', unit: 'usd' },
      { label: 'Gross revenue per dollar of volume, bps', field: 'spreads_bps', unit: 'bare', ratio: ['spreads_paid', 'volume', 1e4], rule: true },
      { label: 'Net revenue margin', field: 'net_revenue_margin', unit: 'pct', ratio: ['net_revenue', 'spreads_paid', 1] },
      { label: 'Net profit margin', field: 'net_profit_margin', unit: 'pct', ratio: ['net_profit', 'spreads_paid', 1] },
    ],
  },

  // ------------------------------------------------------------------ Financials · Protocol Treasury
  {
    id: 'tr.t_onchain', tab: 'financials/treasury', span: 3, form: 'stat', title: 'Holdings, on-chain',
    info: "USDC held at the Protocol Treasury address on Arbitrum at the end of the latest UTC day.",
    source: 'Arbitrum', file: 'treasury',
    headline: { rule: 'last', col: 'balance', label: 'Latest', unit: 'usd', delta: 'pct' },
  },
  {
    id: 'tr.t_reported', tab: 'financials/treasury', span: 3, form: 'stat', title: 'Holdings, reported',
    info: "Protocol Treasury holdings as reported in Variational's latest biweekly update.",
    source: 'Variational reports', file: 'treasury',
    headline: { rule: 'listLast', list: 'reported', value: 'holdings', date: 'date', label: 'As of {date}', unit: 'usd' },
  },
  {
    // a range total would equal the holdings at long ranges (the treasury has never paid out), so the tile is a daily average
    id: 'tr.t_inflow', tab: 'financials/treasury', span: 3, form: 'stat', title: 'Inflow, daily average',
    info: "Average USDC received by the Protocol Treasury per day over the selected range. The treasury collects its share of gross revenue directly from settlement pools.",
    source: 'Arbitrum', file: 'treasury',
    headline: { rule: 'mean', col: 'inflow', label: '{range} average', unit: 'usd', delta: 'pct' },
  },
  {
    id: 'tr.t_annual', tab: 'financials/treasury', span: 3, form: 'stat', title: 'Inflow, annualised',
    info: "USDC received by the Protocol Treasury over the last 30 days, annualised.",
    source: 'Arbitrum', file: 'treasury',
    headline: { rule: 'annual30', col: 'inflow', label: 'Last 30 days', unit: 'usd' },
  },
  {
    // in place of the share line (owner, 3 Dec 2026): the share in force on the latest day and the day it began, from
    // spreads_daily.json's daily share, which the gate ties to each report's treasury_share. Five tiles share one row on
    // a wide window (base.css)
    id: 'tr.t_share', tab: 'financials/treasury', span: 3, form: 'stat', title: 'Treasury share of gross revenue',
    info: "The Protocol Treasury's share of gross revenue, which it collects directly from settlement pools. Reported treasury inflow divided by reported gross revenue in Variational's biweekly updates. The share was 10% before 25 Mar 2026, when loss refunds ended. Variational describes it as subject to change.",
    source: 'Variational reports, Variational announcements', file: 'spreads_daily',
    headline: { rule: 'last', col: 'share', label: 'Of gross revenue', unit: 'pct' },
  },
  {
    id: 'tr.holdings', tab: 'financials/treasury', span: 6, title: 'Protocol Treasury holdings, USDC',
    info: "USDC held at the Protocol Treasury address on Arbitrum at the end of each UTC day. Markers indicate the holdings Variational reported.",
    source: 'Arbitrum, Variational reports', file: 'treasury',
    unit: 'usd', agg: 'last', mark: 'line',
    series: [S('balance', 'On-chain', 'blue')],
    markers: { list: 'reported', date: 'date', value: 'holdings', label: 'Reported', color: 'tint' },
  },
  {
    id: 'tr.inflow', tab: 'financials/treasury', span: 6, title: 'Protocol Treasury inflow, USDC',
    info: "USDC received by the Protocol Treasury per UTC day. The treasury collects its share of gross revenue directly from settlement pools and has made no outgoing payments to date.",
    source: 'Arbitrum', file: 'treasury',
    unit: 'usd', agg: 'sum', mark: 'bar',
    series: [S('inflow', 'Inflow', 'blue')],
    toggles: ['cum'],
  },
  // No card setting reported inflow beside on-chain inflow (owner, 1 Dec 2026): the two differ only by when the
  // report was cut, and the daily on-chain card above already shows the inflow. The gate still ties them.
  // No share line either (owner, 3 Dec 2026): the share is a tile above.

  // ------------------------------------------------------------------ Token · $VAR
  // Two states (the page's `state`). Before the token trades: three tiles from var.json, the Polymarket and allocation
  // cards, then the calculator, the unlocks and FDV against revenue. Live (var_live.json): four tiles, then in the order
  // a holder checks them, whether the token is being bought (the burn), whether supply is reaching the market (the
  // Genesis Distribution claimed, where claimed tokens are, the unlocks) and who holds it (the largest recipients), then
  // the price. Clean data only: no market cap, no FDV, no multiple, no Polymarket figure (the owner, 3 Dec 2026).
  {
    id: 'var.t_points', tab: 'token/var', span: 4, form: 'stat', state: 'before', title: 'Points distributed',
    info: "Points announced by Variational since the program began on 17 Dec 2025: 3,000,000 retroactive points plus weekly distributions. Excludes weeks 1, 2, 4 and 5, for which no figure was announced, and referral, boost and campaign points, for which no totals are published.",
    source: 'Variational announcements', file: 'var',
    figure: { path: 'points.total', unit: 'count', label: 'To week {n}', n: 'points.last_week' },
  },
  {
    id: 'var.t_fdvrev', tab: 'token/var', span: 4, form: 'stat', state: 'before', title: 'FDV to gross revenue',
    info: "Polymarket-implied FDV one day after launch, divided by annualised gross revenue (the latest two-week period multiplied by 26). Variational reports gross revenue as spreads paid.",
    source: 'Polymarket, Variational reports', file: 'var',
    figure: { path: 'fdv_revenue', unit: 'times', label: 'Polymarket-implied FDV' },
  },
  {
    id: 'var.t_inflow', tab: 'token/var', span: 4, form: 'stat', state: 'before', title: 'Treasury inflow to FDV',
    info: "Annualised Protocol Treasury inflow, based on the last 30 days, as a percentage of Polymarket-implied FDV. Variational's documentation states an intention to use 100% of revenue directed to the treasury to buy and burn $VAR.",
    source: 'Arbitrum, Polymarket', file: 'var',
    figure: { path: 'inflow_fdv', unit: 'pct', label: 'Last 30 days' },
  },
  {
    id: 'var.fdv', tab: 'token/var', span: 6, rows: 2, state: 'before', title: 'FDV one day after launch, Polymarket-implied',
    info: "Polymarket prices for \"Variational FDV above X one day after launch\", interpreted as probabilities. The implied median is the valuation at 50% probability, interpolated on a log scale between the two nearest strikes.",
    source: 'Polymarket', file: 'token', keys: ['fdv.strikes', 'fdv.history'],
    controls: [{
      key: 'view', label: 'View', default: 'strike', options: [
        { v: 'strike', label: 'By strike', set: { form: 'hbar', list: 'fdv.strikes', prefix: 'Above ', category: 'Strike', field: 'p', unit: 'pct', name: 'Probability above' } },
        { v: 'median', label: 'Median over time', needs: 'fdv.history.median', min: 7, set: { form: 'time', shape: 'fdvhist', unit: 'usd', agg: 'last', mark: 'line', scale: true, series: [S('median', 'Implied median', 'blue')] } },
      ],
    }],
    headline: { rule: 'value', path: 'fdv.median', label: 'Implied median', unit: 'usd' },
  },
  {
    id: 'var.launch', tab: 'token/var', span: 6, state: 'before', title: 'Token launch by date, Polymarket-implied',
    info: "Polymarket prices for \"Will Variational launch a token by\" each date, interpreted as probabilities.",
    source: 'Polymarket', file: 'token', shape: 'launch',
    unit: 'pct', agg: 'last', mark: 'line', dynamic: 'launch', keys: ['launch'],
    // until a market has seven daily readings the card shows current values as bars in one hue, not lines
    snapshotUntil: 7, snapshot: { form: 'hbar', list: 'launch', prefix: 'By ', category: 'Market', oneHue: true, field: 'p', unit: 'pct', name: 'Probability' },
    headline: { rule: 'launchP', label: 'By 31 Dec 2026', match: '31 Dec 2026', unit: 'pct', delta: 'pp' },
  },
  {
    id: 'var.alloc', tab: 'token/var', span: 6, form: 'segmented', state: 'before', title: '$VAR supply at genesis, by allocation',
    info: "Token allocation at genesis, per Variational's $VAR documentation. The Genesis Distribution is fully unlocked at launch; team and investor tokens are locked for 12 months and then unlock over at least three years.",
    source: 'Variational docs', file: 'token', keys: ['allocation'],
    colors: ['blue', 'teal', 'grey'],
  },
  {
    // the reader's entries stay in the browser
    id: 'var.calc', tab: 'token/var', span: 6, form: 'calc', state: 'before', title: 'Value of your points',
    info: "Value per point equals FDV multiplied by the Genesis Distribution's 32% share of supply, divided by total points. Total points default to those Variational has announced; unannounced weeks and referral, boost and campaign points increase the actual total, so the realised value per point is likely lower.",
    source: 'Polymarket, Variational announcements, Variational docs', file: 'var',
    controls: [
      { key: 'fdv', label: 'FDV', choices: 'fdv', options: [{ v: 'custom', label: 'Custom' }] },
      { key: 'pts', label: 'Points', choices: 'points', options: [{ v: 'custom', label: 'Custom' }] },
    ],
  },
  // ---- live, top to bottom: five tiles (the buyback third); $VAR price with its volume beneath and the launch's events
  // marked; the buyback and burn; the Genesis Distribution (claimed and still held two rows tall, beside where claimed
  // tokens are over recipients by allocation size; then the largest recipients across the row); the holders
  {
    id: 'var.t_price', tab: 'token/var', span: 3, form: 'stat', state: 'live', title: 'Price',
    info: "Last trade price in USD on the exchange with the most spot volume in the token, with its change over the preceding 24 hours; in the first day of trading, the change since the close of the first five minutes.",
    source: 'Bybit', sourceFrom: 'market.exchange', file: 'var_live',
    figure: { path: 'market.price', unit: 'price', label: '24 hours', change: 'market.change_24h', or: { change: 'market.since_launch', label: 'Since launch' } },
  },
  {
    id: 'var.t_volume', tab: 'token/var', span: 3, form: 'stat', state: 'live', title: 'Volume, 24h',
    info: "Trading volume over the trailing 24 hours on the exchange with the most spot volume in the token, as its own ticker reports it, in USD; where the token trades on several, their sum.",
    source: 'Bybit', sourceFrom: 'market.exchange', file: 'var_live',
    figure: { path: 'market.volume_24h', unit: 'usd', label: '{n}', n: 'market.volume_label', orLabel: 'Across venues' },
  },
  {
    // net buy volume (spec 42 item 4): market buys less market sells over the 24 hours, signed; the card below draws it
    id: 'var.t_net', tab: 'token/var', span: 3, form: 'stat', state: 'live', title: 'Net buy volume, 24h',
    info: "Trades that bought the token at market less those that sold it, in USD, over the 24 hours to the time stated, read from each trade's taker side. The label names the exchanges whose trades are counted.",
    source: 'Exchanges', file: 'var_live',
    figure: { path: 'market.net_buy_24h', unit: 'usd', signed: true, label: '{n}', n: 'market.net_label' },
  },
  {
    // on the page from the first minute: 0 until the first burn; its label is what the buyback cost where the buyer's
    // purchases are known, the unit otherwise
    // the money for buyback and burn, live from the first minute: the Protocol Treasury's inflow on Arbitrum, moving
    // with every settlement transaction into it (varlive.js). The face says only `Buyback and burn` (the owner, 4 Dec
    // 2026: "erase for"): never inflow, never that a buyback happened; the source and meaning are in the info text. The
    // same title at every width
    id: 'var.t_burn24', tab: 'token/var/buyback', span: 3, form: 'stat', state: 'live', title: 'Buyback and burn, 24h',
    info: "Revenue directed to Variational's Protocol Treasury on Arbitrum in the 24 hours to the time stated, read from every USDC transfer into its address, with its change against the 24 hours before. Variational states it intends to use 100% of it to buy and burn $VAR.",
    source: 'Arbitrum', file: 'var_live', asOfPath: 'treasury.as_of',
    // spec 42: its change against the previous 24 hours
    figure: { path: 'treasury.inflow_24h', unit: 'usd', whole: true, change: 'treasury.change_24h' },
  },
  {
    // spec 42: the same money added up from the first trade, live; never the same figure as the 24-hour tile beside it
    id: 'var.t_burn_all', tab: 'token/var/buyback', span: 3, form: 'stat', state: 'live', title: 'Buyback and burn, since launch',
    info: "Revenue directed to Variational's Protocol Treasury from the token's first trade to the time stated, read from every USDC transfer into its address. Variational states it intends to use 100% of it to buy and burn $VAR.",
    source: 'Arbitrum', file: 'var_live', asOfPath: 'treasury.as_of', distinctFrom: 'treasury.inflow_24h',
    figure: { path: 'treasury.since_launch', unit: 'usd', whole: true, hideZero: true },
  },
  {
    id: 'var.t_claimed', tab: 'token/var/genesis', span: 3, form: 'stat', state: 'live', title: '$VAR distributed',
    titleFrom: { path: 'token.symbol', format: '${} distributed' },
    info: 'Total tokens sent from the Genesis Distribution contract to recipients. The USD value uses the current reference price.',
    source: 'On-chain', sourceFrom: 'token.chain', file: 'var_live', asOfPath: 'ledger_as_of',
    figure: { path: 'genesis_distribution.genesis.claimed', unit: 'tokens', price: 'market.price' },
  },
  {
    id: 'var.t_recipients', tab: 'token/var/genesis', span: 3, form: 'stat', state: 'live', title: 'Recipient wallets',
    info: 'Distinct wallet addresses that received tokens from the Genesis Distribution.',
    source: 'On-chain', sourceFrom: 'token.chain', file: 'var_live', asOfPath: 'ledger_as_of',
    figure: { path: 'genesis_distribution.genesis.recipients', unit: 'count' },
  },
  {
    id: 'var.t_held', tab: 'token/var/genesis', span: 3, form: 'stat', state: 'live', title: 'Airdrop share still held by recipients',
    info: 'Share of distributed tokens still in the original recipient wallets. Each token has equal weight.',
    source: 'On-chain', sourceFrom: 'token.chain', file: 'var_live', asOfPath: 'ledger_as_of',
    figure: { path: 'genesis_distribution.genesis.held_share', unit: 'pct', label: '{n} tokens', n: 'genesis_distribution.genesis.held', nUnit: 'tokens' },
  },
  {
    id: 'var.t_venues', tab: 'token/var/genesis', span: 3, form: 'stat', state: 'live', title: 'Airdrop tokens to exchanges and DEXs, 24h',
    info: 'Distributed tokens that recipients sent to recognized exchange addresses or DEX pools in the past 24 hours. The share is relative to all distributed tokens.',
    source: 'On-chain', sourceFrom: 'token.chain', file: 'var_live', asOfPath: 'ledger_as_of',
    figure: { path: 'genesis_distribution.genesis.to_venues_24h', unit: 'tokens', label: '{n} of tokens distributed', n: 'genesis_distribution.genesis.to_venues_share', nUnit: 'pct' },
  },
  {
    id: 'var.t_exited', tab: 'token/var/genesis', span: 3, form: 'stat', state: 'live', title: 'Recipients that fully exited',
    info: 'Share of recipient wallets that still hold less than 0.1% of the airdrop tokens they received in their own wallet.',
    source: 'On-chain', sourceFrom: 'token.chain', file: 'var_live', asOfPath: 'ledger_as_of',
    figure: { path: 'genesis_distribution.genesis.exited_share', unit: 'pct', label: '{n} wallets', n: 'genesis_distribution.genesis.exited', nUnit: 'count' },
  },
  {
    // the price as a line with the volume of each interval as bars beneath it, on one time axis; five-minute candles
    // while the window is young, hourly beyond (`buildPrice`)
    id: 'var.price', tab: 'token/var', span: 12, form: 'price', state: 'live', title: '$VAR price',
    info: 'Closing price of each interval in USD, with its trading volume beneath, on the exchange with the most spot volume in the token: five-minute candles while they fit the range, hourly otherwise. High and low leave out the opening five minutes.',
    source: 'Bybit', sourceFrom: 'market.exchange', file: 'var_live', keys: ['candles'],
    toggles: ['candles'],
    rates: [{ path: 'market.high', unit: 'price', label: 'High', pre: true }, { path: 'market.low', unit: 'price', label: 'Low', pre: true },
      { path: 'market.since_launch', unit: 'pct', label: 'Since launch', pre: true, delta: true, when: 'market.change_24h' }],
  },
  {
    id: 'var.net', tab: 'token/var', span: 12, state: 'live', title: 'Net buy volume',
    info: "Trades that bought the token at market less those that sold it, in USD, per interval of the price chart above: above zero where buyers led, below where sellers did. Past 24 hours the total is the range's, since launch at All.",
    // the price card's own bars on its own axis (`netbars`, card.js buildNet), so the two read together
    source: 'Exchanges', file: 'var_live', form: 'netbars', keys: ['candles.n'], unit: 'usd', unitLabel: false,
  },
  {
    // volume by exchange (spec 42): one row per exchange the relay reads, largest first, each one's own price and 24-hour
    // volume in USD (a KRW pair at that exchange's own rate) and its share of the sum, the Volume 24h tile's parts
    id: 'var.venues', tab: 'token/var', span: 12, form: 'rows', state: 'live', title: '$VAR spot volume by exchange, 24h',
    info: "Each exchange's spot market in the token: its last price and its own 24-hour volume in USD, a won pair converted at the exchange's own won to USDT rate, and its share of the volume summed over every exchange listed.",
    source: 'Exchanges', file: 'var_live', keys: ['market.by_exchange'], list: 'market.by_exchange', showFirst: 10,
    // the pair under the exchange's name, so the four figures fit a phone
    columns: [{ field: 'exchange', label: 'Exchange', kind: 'text', sub: 'pair' },
      { field: 'price', label: 'Price', unit: 'price', num: true }, { field: 'volume_24h', label: 'Volume, 24h', unit: 'usd', num: true },
      { field: 'share', label: 'Share', kind: 'share', num: true }],
  },
  {
    // buyback and burn, second on the page under the price from the first minute, so nothing shifts when the first burn
    // lands. The owner's edits (4 Dec 2026): burned to date against supply, today's money for buyback and burn beside it
    // (live), no pace figures, no line over the plot, no list of burns; per day in USD (the treasury's inflow, with spend
    // beside it once buys are on chain: `spend`, USDC sent where the token file's `treasury.buy_to` names) or tokens
    // burned; beside the plot the latest transactions into the treasury, moving live. The days as a table are the next card
    id: 'var.burn', tab: 'token/var/buyback', span: 12, state: 'live', title: 'Buyback and burn',
    info: 'Tokens sent to the burn address to date, against total supply. USD: revenue directed to the Protocol Treasury per UTC day, which Variational states it intends to use in full to buy and burn $VAR. Tokens: tokens burned per day, once burns occur. The list: its latest incoming transactions.',
    source: 'On-chain, Arbitrum, Bybit', file: 'var_live', asOfAlso: { path: 'treasury.as_of', label: 'Protocol Treasury' },
    mark: 'bar', agg: 'sum', dailyUpTo: 90, toggles: ['cum'], unitLabel: false, siteEvents: false,
    controls: [BURN_UNIT],
    headline: { rule: 'value', path: 'burn.tokens', unit: 'tokens', label: '{n} of supply', n: 'burn.share', nUnit: 'pct' },
    progress: 'burn.share',
    // the owner (4 Dec 2026): "drop the for there too"
    rates: [{ path: 'treasury.today', unit: 'usd', whole: true, label: 'Buyback and burn today' }],
    tape: { list: 'treasury.latest', receipts: true, n: 5, title: 'Latest inflows', field: 'usd', unit: 'usd', explorer: 'treasury.explorer' },
  },
  {
    // the same days as a table, its own card under the chart (the owner, 4 Dec 2026: "daily buyback table should belong
    // independently"): newest first, today's row moving live, ten rows and the pager; its own Unit, as cards keep theirs
    id: 'var.burn_days', tab: 'token/var/buyback', span: 12, form: 'days', state: 'live', title: 'Buyback and burn, by day', tableOf: 'var.burn',
    info: 'The amount of each UTC day, newest first. USD: revenue directed to the Protocol Treasury that day, which Variational states it intends to use in full to buy and burn $VAR. Tokens: tokens burned that day, once burns occur.',
    source: 'On-chain, Arbitrum', file: 'var_live', asOfAlso: { path: 'treasury.as_of', label: 'Protocol Treasury' },
    mark: 'bar', agg: 'sum', dailyUpTo: 90, siteEvents: false,
    controls: [BURN_UNIT],
  },
  {
    id: 'var.claimed', tab: 'token/var/genesis', span: 6, rows: 2, form: 'retention', state: 'live', title: 'Share of airdrop still held',
    info: 'Each line shows a verified distribution wave. At each elapsed hour, the token-weighted share divides the tokens still in the original recipient wallets by the amount distributed in that wave by then. Lines end at the latest verified point.',
    source: 'On-chain', sourceFrom: 'token.chain', file: 'var_live', asOfPath: 'ledger_as_of', keys: ['genesis_retention.hours'],
  },
  {
    id: 'var.where', tab: 'token/var/genesis', span: 6, form: 'segmented', state: 'live', title: 'Airdrop distribution by destination, since launch',
    info: 'Shows where the original allocations were held or sent. Unrelated balances are spent first, and direct returns restore the amount attributed to that destination. Each distributed token is counted once. Transfers beyond the first destination are outside coverage.',
    source: 'On-chain', sourceFrom: 'token.chain', file: 'var_live', asOfPath: 'genesis_distribution.did.at', keys: ['genesis_distribution.did.rows'],
    list: 'genesis_distribution.did.rows', asOf: 'genesis_distribution.did.at', colorsBy: WHERE_COLORS, labelsBy: WHERE_LABELS,
  },
  {
    id: 'var.bands', tab: 'token/var/genesis', span: 6, form: 'hbar', state: 'live', title: 'Airdrop recipients by allocation size',
    info: 'Groups recipient wallets by how many tokens they received. Switch between wallet counts and each group’s share of distributed tokens. The median is the middle amount received.',
    source: 'On-chain', sourceFrom: 'token.chain', file: 'var_live', asOfPath: 'ledger_as_of', keys: ['genesis_distribution.bands.rows'],
    list: 'genesis_distribution.bands.rows', category: 'Tokens received', oneHue: true, rowH: 32,
    controls: [{
      key: 'measure', label: 'Measure', default: 'recipients', options: [
        { v: 'recipients', label: 'Recipients', set: { field: 'recipients', unit: 'count', name: 'Recipients', other: { name: 'Share of the distribution', unit: 'pct', field: 'share' } } },
        { v: 'share', label: 'Share', set: { field: 'share', unit: 'pct', name: 'Share of the distribution', other: { name: 'Recipients', unit: 'count', field: 'recipients' } } },
      ],
    }],
    headline: { rule: 'value', path: 'genesis_distribution.bands.median', unit: 'tokens', label: 'Median amount received', suffix: 'token.symbol' },
    tail: { field: 'held_share', unit: 'pct', title: 'Still held' },
  },
  {
    id: 'var.top', tab: 'token/var/genesis', span: 12, form: 'rows', state: 'live', title: 'Largest airdrop recipients',
    info: 'Wallets ranked by the amount received. Held % divides the amount in the original recipient wallet by the amount received. The 24h column shows net transfers over the last 24 hours, excluding distributions. Exited wallets hold less than 0.1% of the amount received.',
    source: 'On-chain', sourceFrom: 'token.chain', file: 'var_live', asOfPath: 'genesis_recipients.at', keys: ['genesis_recipients.rows'],
    list: 'genesis_recipients.rows', pageSize: 10, sortable: true, opens: 'wallet',
    controls: [{
      key: 'show', label: 'Show', default: 'all', options: [
        { v: 'all', label: 'All', set: { rowsWhere: null } },
        { v: 'holding', label: 'Holding', set: { rowsWhere: { field: 'exited', is: false } } },
        { v: 'exited', label: 'Exited', set: { rowsWhere: { field: 'exited', is: true } } },
      ],
    }],
    columns: [
      { label: 'Wallet', field: 'address', kind: 'address', explorer: 'token.explorer' },
      { label: 'Where', field: 'where', kind: 'split', colorsBy: WHERE_COLORS, labels: WHERE_LABELS },
      { label: 'Received', field: 'tokens', unit: 'tokens', num: true, sort: true },
      { label: 'Held', field: 'held', unit: 'tokens', num: true, sort: true },
      { label: 'Held %', field: 'held_share', unit: 'pct', num: true, sort: true },
      { label: '24h', field: 'change_24h', unit: 'tokens', num: true, sort: true, signed: true },
      { label: 'Share', field: 'share', unit: 'pct', num: true, sort: true, wide: true },
    ],
  },
  {
    id: 'var.traded_again', tab: 'token/var/genesis', span: 12, form: 'tradingRetention', state: 'live',
    title: 'Recipients who traded again', source: 'On-chain Omni settlements', file: 'var_trading', keys: ['trading.daily'],
    info: 'From the first verified payout, each 06:00 UTC reading counts distinct recipients with Omni spreads settled before their first payout. The share shows how many had spreads settled after payout in the past seven days. Settlement time can differ from trade time.',
  },
  {
    id: 'var.unlock', tab: 'token/var', span: 6, form: 'unlock', state: 'before', title: '$VAR supply unlocks',
    info: "Unlock terms per Variational's $VAR documentation. The Genesis Distribution is fully unlocked at launch. Team and investor tokens are locked for 12 months and then unlock over at least three years; no further dates are specified. The Ecosystem Reserve is allocated at the Foundation's discretion, with no published schedule.",
    source: 'Variational docs', file: 'var', keys: ['unlock'],
  },
  // ---- live: holders, from the chain
  {
    // spec 42: the count is the tile's; the chart prints no headline of its own
    id: 'var.t_holders', tab: 'token/var/holders', span: 3, form: 'stat', state: 'live', title: 'Holders',
    info: 'Addresses holding more than a millionth of a token, other than the zero and burn addresses, at the time stated, from every transfer since the token was deployed. The change is against 24 hours earlier, or against launch in the first day.',
    source: 'On-chain', sourceFrom: 'token.chain', file: 'var_live',
    figure: { path: 'holders.count', unit: 'count', label: '24 hours', deltaPath: 'holders.change_24h', orDelta: { path: 'holders.since_launch', label: 'Since launch' } },
  },
  {
    id: 'var.t_wallets', tab: 'token/var/holders', span: 3, form: 'stat', state: 'live', title: 'Supply share of the top 100 wallets',
    info: 'Share of total supply held by the 100 largest addresses without contract code (an account carrying only a delegation counts as one), leaving out the addresses {exchanges and} publish and those forwarding to them. The change is in points over seven days, once they exist.',
    source: 'On-chain', sourceFrom: 'token.chain', file: 'var_live',
    figure: { path: 'holders.wallets_top.share', unit: 'pct', label: 'Of supply', changePp: 'holders.wallets_top.change_7d' },
  },
  {
    // spec 42 item 12: bars under the line, addresses that joined (a balance from zero) above zero and that left (back to
    // zero) below, per hour at 24H and per day beyond (per hour at every range while the token is seven days old or
    // less, as the net buy bars); the header prints the range's joined and left
    id: 'var.holders', tab: 'token/var/holders', span: 6, state: 'live', thin: false, title: 'Total, new and exiting holders',
    info: 'Addresses holding more than a millionth of a token, other than the zero and burn addresses, at the end of each hour or day, from every transfer since deployment. Bars: addresses that joined (a balance from zero) and left (back to zero) in each hour or day.',
    source: 'On-chain', sourceFrom: 'token.chain', file: 'var_live', shape: 'ledger:hourly',
    // `pane`: the bars in their own band beneath the line on their own scale (a quiet day's fifty an hour stay visible
    // under eighteen thousand holders), as the volume under the price
    unit: 'count', agg: 'last', mark: 'line', unitLabel: false,
    pane: { series: ['joined', 'left'], label: 'Joined and left, per {per}' },
    byRange: { '24h': {}, other: { shape: 'ledger:daily' } }, hourlyWhileYoung: true,
    headline: { rule: 'sum', col: 'joined', label: 'Joined', also: [{ col: 'left', label: 'Left' }] },
    series: [S('holders', 'Holders', 'blue'), S('joined', 'Joined', 'up', { mark: 'bar', agg: 'sum' }), S('left', 'Left', 'down', { mark: 'bar', agg: 'sum', neg: true })],
  },
  {
    id: 'var.holder_bands', tab: 'token/var/holders', span: 6, form: 'hbar', state: 'live', title: 'Holders by token balance',
    info: 'Holding addresses by balance, in bands of size: how many sit in each band, or the band\'s share of supply.',
    source: 'On-chain', sourceFrom: 'token.chain', file: 'var_live', keys: ['holders.bands'],
    list: 'holders.bands', category: 'Balance', oneHue: true, rowH: 32,
    controls: [{
      key: 'measure', label: 'Measure', default: 'holders', options: [
        { v: 'holders', label: 'Holders', set: { field: 'holders', unit: 'count', name: 'Holders', other: { name: 'Share of supply', unit: 'pct', field: 'share' } } },
        { v: 'share', label: 'Share', set: { field: 'share', unit: 'pct', name: 'Share of supply', other: { name: 'Holders', unit: 'count', field: 'holders' } } },
      ],
    }],
  },
  {
    // a contract says what it is where the chain shows it, or where the project's own pages name it; a wallet, nothing
    id: 'var.holders_top', tab: 'token/var/holders', span: 12, form: 'rows', state: 'live', title: 'Largest holders',
    info: 'Addresses ranked by balance, with the balance as a share of total supply and its change over the last seven days. A contract is named only where the chain shows what it is or the project documents it.',
    source: 'On-chain', sourceFrom: 'token.chain', file: 'var_live', keys: ['holders.top'], list: 'holders.top', pageSize: 10, sortable: true, opens: 'wallet',
    columns: [
      { label: 'Wallet', field: 'address', kind: 'address', explorer: 'token.explorer', note: 'what' },
      { label: 'Balance', field: 'balance', unit: 'tokens', num: true, sort: true },
      { label: 'Share', field: 'share', unit: 'pct', num: true, sort: true },
      { label: '7-day change', field: 'change_7d', unit: 'tokens', num: true, sort: true, signed: true },
    ],
  },
  {
    id: 'var.multiples', tab: 'token/var', span: 12, form: 'multiples', state: 'before', title: 'FDV against revenue, Polymarket-implied',
    info: "Each day's Polymarket-implied FDV relative to revenue known at that date: annualised gross revenue (the latest two-week period multiplied by 26) and annualised Protocol Treasury inflow (the preceding 30 days).",
    source: 'Polymarket, Variational reports, Arbitrum', file: 'var', shape: 'sub:history',
    panels: [
      { key: 'rev', title: 'FDV to gross revenue', unit: 'times', agg: 'last', mark: 'line', series: [S('fdv_revenue', 'FDV to gross revenue', 'blue')] },
      { key: 'inflow', title: 'Treasury inflow to FDV', unit: 'pct', agg: 'last', mark: 'line', series: [S('inflow_fdv', 'Treasury inflow to FDV', 'teal')] },
    ],
  },

  // ------------------------------------------------------------------ Token · Rewards and points
  {
    id: 'rw.t_referral', tab: 'token/rewards', liveSpan: 6, span: 4, form: 'stat', title: 'Referral rewards paid',
    info: "Total USDC paid to users' settlement pools from the referral reward wallet since the first payment. Referrers earn 5% of the spreads paid by the users they refer.",
    source: 'Arbitrum', file: 'rewards',
    headline: { rule: 'sumAll', col: 'referral', label: 'Lifetime', unit: 'usd' },
  },
  {
    id: 'rw.t_refunds', tab: 'token/rewards', liveSpan: 6, span: 4, form: 'stat', title: 'Loss refunds paid',
    info: "Total USDC paid to users' settlement pools from the loss refund wallet. The loss refund program ended in March 2026.",
    source: 'Arbitrum', file: 'rewards',
    headline: { rule: 'sumAll', col: 'loss_refund', label: 'Lifetime, ended Mar 2026', unit: 'usd' },
  },
  {
    id: 'rw.t_points', tab: 'token/rewards', state: 'before', span: 4, form: 'stat', title: 'Accounts receiving points, latest week',
    info: "Number of accounts that received a share of the 150,000 Omni points distributed in the latest week, as announced by Variational.",
    source: 'Variational announcements', file: 'token', shape: 'points',
    headline: { rule: 'last', col: 'accounts', label: 'Week {n}', unit: 'count', delta: 'pct' },
  },
  {
    id: 'rw.paid', tab: 'token/rewards', span: 12, coverage: 'referrals', title: 'Reward payouts by type',
    info: "USDC paid to users' settlement pools from the referral reward wallet and the loss refund wallet, per UTC day. The loss refund program ended in March 2026. Wallet roles are inferred from payment patterns and reconcile with the totals Variational discloses.",
    source: 'Arbitrum', file: 'rewards',
    unit: 'usd', agg: 'sum', mark: 'bar', stack: true, valueName: 'Rewards',
    series: [S('referral', 'Referral rewards', 'sky'), S('loss_refund', 'Loss refunds', 'grey')],
    toggles: ['cum'],
    headline: { rule: 'sumStack', label: '{range} total', delta: 'pct' },
  },
  {
    id: 'rw.points', tab: 'token/rewards', state: 'before', span: 6, title: 'Accounts receiving weekly points',
    info: "Number of accounts that received a share of the 150,000 Omni points distributed each Friday, as announced by Variational.",
    source: 'Variational announcements', file: 'token', shape: 'points', keyPrefix: 'points.',
    unit: 'count', agg: 'last', mark: 'bar', minPoints: 12,
    series: [S('accounts', 'Accounts', 'blue')],
  },
  {
    id: 'rw.claimants', tab: 'token/rewards', liveSpan: 12, span: 6, form: 'rows', title: 'Wallets ranked by referral rewards',
    info: "Wallets ranked by total referral rewards received. Referrers earn 5% of the spreads paid by the users they refer.",
    source: 'Arbitrum', file: 'rewards', keys: ['claimants'], list: 'claimants', pageSize: 10,
    columns: [
      { label: 'Wallet', field: 'wallet', kind: 'address' },
      { label: 'Claims', field: 'claims', unit: 'count', num: true },
      { label: 'Total', field: 'total', unit: 'usd', num: true },
      { label: 'Share', field: 'share', unit: 'pct', num: true },
    ],
    headline: { rule: 'value', path: 'top10_share', label: 'Top 10 share', unit: 'pct' },
  },
];


/** A name looked up in one of the tables above, as its own entry only: a name a link carries that JavaScript's objects
 *  inherit (`constructor`, `__proto__`, `toString`) is no entry, as any unknown name is. */
export const own = (table, name) => (Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined);
// an alias may carry presets (`mk.volume?asset=tradfi`): the card id is the part before the `?`
export const byId = id => { const a = own(CARD_ALIAS, id); return CATALOG.find(c => c.id === String(a || id).split('?')[0]); };
export const aliasQuery = id => (String(own(CARD_ALIAS, id) || '').split('?')[1] || '');
export const cardsOf = tab => CATALOG.filter(c => c.tab === tab && !c.page);
export const pageCard = (tab, form) => CATALOG.find(c => c.tab === tab && c.page && c.form === form);

// ---------- residency ----------
// v3.1: several cards read the same reported fields in different forms (tiles, waterfall, statement,
// table). What must never happen is an identical chart or an identical printed figure in two places.
function seriesKeys(c) {
  const keys = new Set();
  const pre = c.keyPrefix || '';
  const add = list => (list || []).forEach(s => keys.add(`${pre}${s.col}`));
  add(c.series);
  if (c.cumulative) add([c.cumulative]);
  (c.keys || []).forEach(k => keys.add(`${pre}${k}`));
  (c.controls || []).forEach(ctl => ctl.options.forEach(o => add(o.set && o.set.series)));
  (c.panels || []).forEach(p => add(p.series));
  (c.steps || c.lines || []).forEach(x => keys.add(x.field));
  return keys;
}

/** No identical chart and no identical headline figure may appear in two catalog entries. */
export function assertResidency() {
  const problems = [];
  const ids = new Set(), charts = new Map(), heads = new Map();
  for (const c of CATALOG) {
    if (ids.has(c.id)) problems.push(`duplicate card id ${c.id}`);
    ids.add(c.id);
    if (!PAGES.some(p => p.id === c.tab)) problems.push(`card ${c.id} is on an unknown page ${c.tab}`);
    if (c.pointer && !CATALOG.some(x => x.id === c.pointer && !x.pointer)) problems.push(`card ${c.id} points to an unknown card ${c.pointer}`);
    if (c.pointer && c.tab !== HOME) problems.push(`card ${c.id} is a pointer outside the summary page`);
    const keys = [...seriesKeys(c)].sort().join('+');
    if (keys && c.form !== 'stat' && !c.pointer) {
      // the same series from the same file in the same form is the same chart
      const sig = `${c.file}|${c.form || 'time'}|${c.shape || ''}|${c.mark || ''}|${keys}`;
      if (charts.has(sig)) problems.push(`${charts.get(sig)} and ${c.id} draw the same chart (${sig})`);
      charts.set(sig, c.id);
    }
    const hd = c.headline, fig = c.figure;
    if ((hd || fig) && !c.pointer) {
      // a headline is identified by what it reads and how: its file, column or path or part, and rule
      const what = fig ? fig.path : hd.col || hd.path || hd.value || (hd.of || []).join('+') || keys || hd.rule;
      const h = `${c.file}:${c.keyPrefix || ''}${what}:${fig ? 'value' : hd.rule}`;
      if (heads.has(h)) problems.push(`headline ${h} is printed on ${heads.get(h)} and ${c.id}`);
      heads.set(h, c.id);
    }
  }
  if (problems.length) {
    const msg = 'Residency violated:\n' + problems.join('\n');
    console.error(msg);
    if (['localhost', '127.0.0.1'].includes(location.hostname)) throw new Error(msg);
  }
  return problems;
}
