// The $VAR page alive (specs 28 and 31): live events change only the figures they carry, added to the file after its
// as-of, as the reader computes them. No live source is called: a stub file, recorded messages and a small replay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Ledger, VENUES, playMinute, contrib } from '../site/js/varlive.js';
import { CATALOG } from '../site/js/catalog.js';

const A = n => '0x' + String(n).repeat(40).slice(0, 40);
const DIST = A('d'), BURN = '0x000000000000000000000000000000000000dead', SPOT = A('5'), POOL = A('9'), VEST = A('7');
const base = () => ({
  as_of: '2026-03-31T12:35:00Z', token: { symbol: 'T', supply: 1000, distributor: DIST },
  market: { price: 0.63, launch_price: 0.63, since_launch: 0, change_24h: null, first_trade: '2026-03-31T12:30Z', high: null, low: null, volume_24h: 5 },
  candles: {
    m5: { step: 5, ts: ['2026-03-31T12:30Z'], o: [0.6], h: [0.66], l: [0.15], c: [0.63], v: [1000] },
    h1: { step: 60, ts: [], o: [], h: [], l: [], c: [], v: [] },
  },
  genesis: { tokens: 100, claimed: 70, share: 0.7, recipients: 2, held: 60, held_share: 60 / 70, median: 35 },
  did: { at: '2026-03-31T12:35:00Z', rows: ['held', 'locked', 'exchange', 'pool', 'elsewhere'].map(key => ({ key, tokens: 0, share: 0 })) },
  bands: { median: 35, edges: [0, 100, 1000, 10000, 100000, 1000000], rows: [{ label: 'Under 100', recipients: 2, tokens: 70, share: 0.7 }].concat(
    ['100 to 1K', '1K to 10K', '10K to 100K', '100K to 1M', '1M and over'].map(label => ({ label, recipients: 0, tokens: 0, share: 0 }))) },
  top: [{ address: A('1'), tokens: 40, held: 40, share: 0.4, exited: false, where: {} }, { address: A('2'), tokens: 30, held: 20, share: 0.3, exited: false, where: {} }],
  hourly: { ts: ['2026-03-31T12:00Z'], claimed_share: [0.7], held_share: [0.6], holders: [10] },
  claims_latest: [{ ts: '2026-03-31T12:34:00Z', tokens: 1, wallet: A('1'), tx: '0x' + 'a'.repeat(64) }],
  burn: { tokens: 0, usd: 0, share: 0, last_24h: 0, per_hour: 0, per_day: 0, transfers: 0, list: [], treasury: A('3') },
  daily: { dates: ['2026-03-31'], burned: [0], burned_usd: [0] },
  chain: { block: 100, burn: BURN, exclude: [SPOT] },
});
// two recipients: 1 claimed 40 and holds it; 2 claimed 30, received 5 from elsewhere and sent 15 to the exchange
const recipients = () => ({ prefix: 12, block: 100, distributor: DIST, exclude: [SPOT], burn: BURN, exchange: [SPOT], pools: [POOL],
  vesting: { [VEST]: A('1') }, rows: { [A('1').slice(2, 14)]: [40], [A('2').slice(2, 14)]: [30, 5, 15, 0, 15] } });
const minute = (hh, mm, o, h, l, c, v) => ({ start: Date.parse(`2026-03-31T${hh}:${mm}:00Z`), o, h, l, c, v, closed: true });

test('what of a claim is where, as the reader computes it', () => {
  assert.deepEqual(contrib([40]), [40, 0, 0, 0, 0]);
  // 15 sent, 5 of it from elsewhere first: 10 of the claim moved, all to the exchange
  assert.deepEqual(contrib([30, 5, 15, 0, 15]), [20, 0, 10, 0, 0]);
  // half the sends locked in a vesting contract it owns, a quarter to a pool, the rest elsewhere
  assert.deepEqual(contrib([100, 0, 40, 20, 0, 10]), [60, 20, 0, 10, 10]);
  assert.deepEqual(contrib([0, 5, 5]), [0, 0, 0, 0, 0]);
});

test('a minute of trading moves the price and forms the bar it falls in; the file keeps its closed bars', () => {
  const f = base(), L = new Ledger(f);
  assert.deepEqual(L.kline(minute('12', '35', 0.63, 0.65, 0.62, 0.64, 100)), ['var.t_price', 'var.price']);
  assert.equal(f.market.price, 0.64);
  L.kline(minute('12', '36', 0.64, 0.70, 0.60, 0.68, 50));
  assert.deepEqual([f.candles.m5.o[1], f.candles.m5.h[1], f.candles.m5.l[1], f.candles.m5.c[1], f.candles.m5.v[1]], [0.63, 0.7, 0.6, 0.68, 150]);
  assert.equal(f.candles.m5.c[0], 0.63, 'a closed bar of the file is never rewritten');
  assert.equal(f.candles.h1.o[0], 0.6, 'the hour that began before the as-of starts from the file\'s five-minute bars');
  assert.deepEqual(L.kline(minute('12', '30', 0.6, 0.66, 0.15, 0.9, 1)), [], 'a minute the file holds changes nothing');
});

test("the venue's ticker moves the price on every push, the 24-hour volume and the forming bar's close", () => {
  const f = base(), L = new Ledger(f);
  L.kline(minute('12', '35', 0.63, 0.65, 0.62, 0.64, 100));
  assert.deepEqual(L.ticker({ price: 0.71, turnover: 123456.7, ts: Date.parse('2026-03-31T12:36:30Z') }), ['var.t_price', 'var.t_volume', 'var.price']);
  assert.equal(f.market.price, 0.71);
  assert.equal(f.market.volume_24h, 123456.7);
  assert.equal(f.candles.m5.c[1], 0.71);
  assert.equal(f.candles.m5.h[1], 0.71);
  assert.equal(f.live_at, '2026-03-31T12:36:30Z', 'the time of the last event, to the second');
});

test('every transfer moves the recipients\' figures as the reader does', () => {
  const f = base(), L = new Ledger(f, recipients());
  assert.equal(L.count, 2);
  assert.deepEqual(L.tot, [60, 0, 10, 0, 0]);
  // a new recipient claims 200: claimed, recipients, the bands, the median and Latest claims move
  let ids = L.transfer({ ts: '2026-03-31T12:40:10Z', from: DIST, to: A('4'), tokens: 200, tx: '0x' + 'b'.repeat(64) });
  for (const id of ['var.t_claimed', 'var.t_held', 'var.claimed', 'var.where', 'var.bands']) assert.ok(ids.includes(id), id);
  assert.equal(f.genesis.claimed, 270);
  assert.equal(f.genesis.recipients, 3);
  assert.equal(f.bands.rows[1].recipients, 1);
  assert.equal(f.bands.median, 40);
  assert.equal(f.claims_latest[0].wallet, A('4'));
  assert.ok(ids.includes('var.top') && f.top[0].address === A('4'), 'a claim larger than the table\'s smallest enters it');
  // recipient 1 locks 10 in the vesting contract it owns: still held does not move, where it is does
  L.transfer({ ts: '2026-03-31T12:41:00Z', from: A('1'), to: VEST, tokens: 10 });
  assert.equal(f.genesis.held, 260);
  assert.deepEqual(f.did.rows.map(r => r.tokens), [250, 10, 10, 0, 0]);
  // recipient 4 sells 50 into a pool: 50 leaves still held
  ids = L.transfer({ ts: '2026-03-31T12:42:00Z', from: A('4'), to: POOL, tokens: 50 });
  assert.ok(ids.includes('var.t_held') && ids.includes('var.top'));
  assert.equal(f.genesis.held, 210);
  assert.deepEqual(f.did.rows.map(r => r.tokens), [200, 10, 10, 50, 0]);
  assert.equal(f.top.find(r => r.address === A('4')).held, 150);
  assert.ok(Math.abs(f.hourly.held_share[f.hourly.held_share.length - 1] - 2.1) < 1e-9);
  // a transfer between two addresses that are not recipients changes nothing a reader sees
  assert.deepEqual(L.transfer({ ts: '2026-03-31T12:43:00Z', from: A('8'), to: A('6'), tokens: 5 }), []);
});

test('a burn moves the buyback and burn card, and the first one is marked on the price chart', () => {
  const f = base(), L = new Ledger(f, recipients());
  f.market.price = 2;
  const ids = L.transfer({ ts: '2026-04-01T12:00:00Z', from: A('3'), to: BURN, tokens: 10, tx: '0x' + 'd'.repeat(64) });
  assert.deepEqual(ids.sort(), ['var.burn', 'var.burn_days', 'var.price']);
  assert.equal(f.burn.tokens, 10);
  assert.equal(f.burn.usd, 20);
  assert.equal(f.burn.last_24h, 10);
  assert.deepEqual(f.daily.dates, ['2026-03-31', '2026-04-01']);
  assert.deepEqual(f.events, [{ ts: '2026-04-01T12:00Z', label: 'First burn', on: 'price' }]);
});

test('without the recipients file claims still move the claimed figures', () => {
  const f = base(), L = new Ledger(f);
  const ids = L.transfer({ ts: '2026-03-31T13:01:00Z', from: DIST, to: A('2'), tokens: 5, tx: '0x' + 'c'.repeat(64) });
  assert.deepEqual(ids, ['var.t_claimed', 'var.claimed']);
  assert.equal(f.genesis.claimed, 75);
  assert.deepEqual(f.hourly.claimed_share, [0.7, 0.75]);
  assert.deepEqual(f.hourly.held_share, [0.6, 0.6], 'still held carries its last value into the new hour');
});

test("Bybit's ticker and kline messages read as events", () => {
  const kline = { topic: 'kline.1.EDGEUSDT', ts: 1774960230000, data: [{ start: 1774960200000, open: '0.15', close: '0.6291', high: '0.6666', low: '0.15', volume: '1027932.5', turnover: '613591.7224', confirm: false }] };
  assert.deepEqual(VENUES.bybit.parse(kline), [{ type: 'kline', start: 1774960200000, o: 0.15, h: 0.6666, l: 0.15, c: 0.6291, v: 613591.7224, closed: false }]);
  const ticker = { topic: 'tickers.EDGEUSDT', ts: 1774960231000, data: { symbol: 'EDGEUSDT', lastPrice: '0.6302', turnover24h: '2501896.12', volume24h: '3970000' } };
  assert.deepEqual(VENUES.bybit.parse(ticker), [{ type: 'ticker', price: 0.6302, turnover: 2501896.12, ts: 1774960231000 }]);
  assert.deepEqual(VENUES.bybit.parse({ op: 'pong' }), []);
  assert.deepEqual(VENUES.bybit.subscribe('VARUSDT'), { op: 'subscribe', args: ['tickers.VARUSDT', 'kline.1.VARUSDT'] });
  assert.equal(VENUES.bybit.hosts.length, 2, 'a second host when the first drops');
});

test("a replayed minute takes the live sources' path: the ticker, the candle, then each transfer at its second", () => {
  const doc = { speed: 60, fields: ['minute', 'open', 'high', 'low', 'close', 'volume', 'volume_24h', 'transfers'], addrs: [DIST, A('4'), A('2'), POOL], minutes: [
    ['2026-03-31T12:35Z', 0.63, 0.65, 0.62, 0.64, 100, 9999, [[12, 0, 1, 7, 0, '0x' + 'e'.repeat(64)], [40, 2, 3, 3, 3]]],
  ] };
  const f = base(), L = new Ledger(f, recipients()), got = [], at = [];
  const sink = { ticker: t => got.push('ticker', ...L.ticker(t)), kline: k => got.push('kline', ...L.kline(k)), transfer: e => got.push('transfer', ...L.transfer(e)) };
  playMinute(doc, doc.minutes[0], sink, (ms, fn) => { at.push(ms); fn(); });
  assert.deepEqual(got.filter(x => ['ticker', 'kline', 'transfer'].includes(x)), ['transfer', 'transfer', 'ticker', 'kline']);
  assert.deepEqual(at, [200, 40000 / 60, 59000 / 60], 'each transfer at its own second, a sixtieth as long, then the close');
  assert.equal(f.market.volume_24h, 9999);
  assert.equal(f.genesis.claimed, 77);
  assert.equal(f.claims_latest[0].ts, '2026-03-31T12:35:12Z');
  // the recorded class, a pool: of the 13 tokens of its claim recipient 2 has moved, 3 of 18 sent went to a pool
  assert.equal(f.did.rows[3].tokens, 2.17, 'the recorded class: a pool');
});

// The treasury (spec 32): Variational's Protocol Treasury on Arbitrum, the money for buyback and burn, live from the first
// minute. A transfer in moves the third tile and the card; a transaction is one row however many transfers it carries;
// minutes older than 24 hours drop out; a new UTC day starts today's figure; USDC out is a transfer out, and buyback and
// burn spend only where the token file names the recipient.
const treasuryBase = () => ({
  as_of: '2026-04-14T23:59:00Z', rehearsal: { token: 'EDGE' },
  burn: { tokens: 0, share: 0, list: [] },
  treasury: { address: '0x5e91b40467fb8902c46a7b6cb90482363188d645', usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', block: 100,
    as_of: '2026-12-03T23:58:30Z', inflow_24h: 30, today: 20, day: '2026-12-03',
    minutes: [[Date.parse('2026-12-03T00:00:00Z') / 1000, 10], [Date.parse('2026-12-03T23:58:00Z') / 1000, 20]],
    latest: [{ ts: '2026-12-03T23:58:24Z', usd: 20, tx: '0x' + '1'.repeat(64) }], outs: [], buy_to: [], note: 'Protocol Treasury, live' },
  treasury_daily: { dates: ['2026-12-02', '2026-12-03'], inflow: [100, 20] },
});

test('a transfer into the treasury moves the third tile and the card; a transaction is one row', () => {
  const f = treasuryBase(), L = new Ledger(f, null), tx = '0x' + '2'.repeat(64);
  assert.deepEqual(L.treasuryIn({ ts: '2026-12-03T23:59:24Z', usd: 5, tx, block: 101 }).sort(), ['var.burn', 'var.burn_days', 'var.t_burn24']);
  L.treasuryIn({ ts: '2026-12-03T23:59:24Z', usd: 7, tx, block: 101 });
  assert.equal(f.treasury.inflow_24h, 42);
  assert.equal(f.treasury.today, 32);
  assert.deepEqual(f.treasury_daily.inflow, [100, 32]);
  assert.equal(f.treasury.latest.length, 2);
  assert.deepEqual(f.treasury.latest[0], { ts: '2026-12-03T23:59:24Z', usd: 12, tx });
  // a rehearsal's token clock is its own: the treasury's real time does not move the page's
  assert.equal(f.live_at, undefined);
  assert.equal(f.treasury.as_of, '2026-12-03T23:59:24Z');
});

test('the 24 hours run to the head block: old minutes drop out, a new UTC day starts at zero', () => {
  const f = treasuryBase(), L = new Ledger(f, null);
  L.treasuryAt(Date.parse('2026-12-04T00:00:30Z') / 1000);
  assert.equal(f.treasury.inflow_24h, 20, 'the minute at 00:00 on 3 Dec has left the 24 hours');
  assert.equal(f.treasury.today, 0);
  assert.equal(f.treasury.day, '2026-12-04');
  assert.deepEqual(f.treasury_daily.dates, ['2026-12-02', '2026-12-03', '2026-12-04']);
  assert.deepEqual(f.treasury_daily.inflow, [100, 20, 0]);
  L.treasuryIn({ ts: '2026-12-04T00:01:24Z', usd: 3, tx: '0x' + '3'.repeat(64) });
  assert.deepEqual(f.treasury_daily.inflow, [100, 20, 3]);
  assert.equal(f.treasury.inflow_24h, 23);
});

test('USDC out is a transfer out, and buyback and burn spend only where the token file names the recipient', () => {
  const f = treasuryBase(), L = new Ledger(f, null), venue = '0x' + 'b'.repeat(40);
  assert.deepEqual(L.treasuryOut({ ts: '2026-12-03T23:59:00Z', usd: 50, tx: '0x' + '4'.repeat(64), to: venue }), []);
  assert.equal(f.treasury.outs.length, 1);
  assert.equal(f.treasury_daily.spend, undefined, 'no spend series while nothing names where buys happen');
  f.treasury.buy_to = [venue];
  assert.deepEqual(L.treasuryOut({ ts: '2026-12-03T23:59:30Z', usd: 40, tx: '0x' + '5'.repeat(64), to: venue }), ['var.burn', 'var.burn_days']);
  assert.deepEqual(f.treasury_daily.spend, [null, 40]);
});

test('the buyback and burn card is on the page from the first minute, and nothing on it estimates a purchase', () => {
  const c = CATALOG.find(x => x.id === 'var.burn'), t = CATALOG.find(x => x.id === 'var.t_burn24');
  assert.ok(!c.hideEmpty && !c.needs, 'drawn before the first burn');
  assert.equal(t.title, 'For buyback and burn, 24h');
  // the owner's edits (4 Dec 2026): no pace, no list of burns, no line over the plot; the latest inflows stay beside the
  // plot, and the days are a table of their own card; no face says Protocol Treasury
  assert.equal([].concat(c.tape).length, 1);
  assert.equal(c.tape.title, 'Latest inflows');
  assert.equal(c.dayTable, undefined);
  assert.equal(c.unitLabel, false);
  assert.deepEqual(c.rates.map(r => r.label), ['For buyback and burn today']);
  const days = CATALOG.find(x => x.id === 'var.burn_days');
  assert.equal(days.form, 'days');
  assert.equal(days.title, 'Buyback and burn, by day');
  assert.equal(CATALOG.indexOf(days), CATALOG.indexOf(c) + 1, 'directly under the chart');
  assert.deepEqual(days.controls, c.controls, 'the same Unit, its own control');
  // what a reader sees: titles and labels (file paths and column names are not on the face)
  const face = JSON.stringify([t.title, t.titleShort, t.figure, c.title, c.rates, c.controls, c.headline], (k, v) => (['path', 'col', 'shape', 'n', 'needs'].includes(k) ? undefined : v));
  assert.ok(!/protocol treasury/i.test(face), face);
  assert.equal(t.figure.label, undefined);
  const words = JSON.stringify([c, t]).toLowerCase();
  for (const w of ['would buy', 'projected', 'estimate', 'implied', 'market cap', 'fdv']) assert.ok(!words.includes(w), w);
});

// One figure for today (the coordinator, 4 Dec 2026: the card read $8,533 while the days card's first row read $8,372):
// the card's `For buyback and burn today`, its chart's last bar and the days card's first row are one value written in one
// place, and every live event that moves it redraws all three cards.
test('today prints one figure everywhere: the card, its last bar and the days card move together on every event', () => {
  const f = treasuryBase(), L = new Ledger(f, null);
  const days = CATALOG.find(x => x.id === 'var.burn_days'), card = CATALOG.find(x => x.id === 'var.burn');
  const usd = days.controls[0].options.find(o => o.v === 'usd').set;
  assert.equal(usd.shape, 'sub:treasury_daily');
  assert.equal(card.rates[0].path, 'treasury.today');
  const same = () => assert.equal(f.treasury.today, f.treasury_daily.inflow[f.treasury_daily.inflow.length - 1]);
  L.treasuryAt(Date.parse('2026-12-03T23:58:40Z') / 1000);
  same();
  for (const [ts, usdv] of [['2026-12-03T23:59:24Z', 1.004], ['2026-12-03T23:59:24Z', 2.333], ['2026-12-03T23:59:50Z', 0.4999]]) {
    const ids = L.treasuryIn({ ts, usd: usdv, tx: '0x' + ts.slice(-3, -1).repeat(32) });
    for (const id of ['var.burn', 'var.burn_days', 'var.t_burn24']) assert.ok(ids.includes(id), `${id} redrawn`);
    same();
  }
  const roll = L.treasuryAt(Date.parse('2026-12-04T00:00:05Z') / 1000);
  for (const id of ['var.burn', 'var.burn_days']) assert.ok(roll.includes(id), `${id} redrawn at the new day`);
  same();
  assert.equal(f.treasury.today, 0);
});
