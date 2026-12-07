// The four $VAR pages filled (spec 42): the new figures move on real events through the page's one ledger. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Ledger, byExchange } from '../site/js/varlive.js';
import { CATALOG } from '../site/js/catalog.js';

const A = n => '0x' + String(n).repeat(40).slice(0, 40);
const DIST = '0x' + 'd'.repeat(40), EX = '0x' + 'e'.repeat(40), POOL = '0x' + 'f'.repeat(40);
const base = () => ({
  as_of: '2026-03-31T12:35:00Z', token: { symbol: 'EDGE', supply: 1e9 }, market: { price: 1 },
  genesis: { tokens: 1000, claimed: 0, share: 0, recipients: 0, held: 0, held_share: null, median: null, to_venues_minutes: [] },
  bands: { rows: [0, 1, 2, 3, 4, 5].map(i => ({ label: String(i), recipients: 0, tokens: 0, share: 0 })), median: null, edges: [0, 100, 1000, 10000, 100000, 1000000] },
  did: { at: '', rows: ['held', 'locked', 'exchange', 'pool', 'elsewhere'].map(key => ({ key, label: key, tokens: 0, share: 0 })) },
  top: [], claims_latest: [], hourly: { ts: ['2026-03-31T12:00Z'], claimed_share: [0], held_share: [0], net_buy: [0] }, daily: { dates: ['2026-03-31'], burned: [0], net_buy: [0] },
  burn: { tokens: 0, share: 0, list: [] },
});
const rec = (published = []) => ({ prefix: 12, rows: {}, distributor: DIST, burn: '0x000000000000000000000000000000000000dead', exclude: [], exchange: [], pools: [POOL], vesting: {}, published });
const T = s => `2026-03-31T${s}Z`;

test('net buy volume: its 24 hours, its hour and its day, signed', () => {
  const f = base(), L = new Ledger(f, null);
  L.netBuy(Date.parse(T('12:40:00')), 1000);
  L.netBuy(Date.parse(T('12:41:00')), -2500);
  assert.equal(f.market.net_buy_24h, -1500);
  assert.equal(f.hourly.net_buy[0], -1500);
  assert.equal(f.daily.net_buy[0], -1500);
  L.netBuy(Date.parse('2026-04-01T12:41:00Z'), 100);
  assert.equal(f.market.net_buy_24h, 100, 'the minutes before the 24 hours drop out');
  assert.equal(f.daily.net_buy.length, 2);
});

test('the volume by exchange table: largest first, each one\'s share of the sum, KRW already in USD', () => {
  const rows = byExchange({ bybit: { venue: 'bybit', symbol: 'VARUSDT', quote: 'USDT', price_usd: 1, volume_24h_usd: 300, fresh: true },
    upbit: { venue: 'upbit', symbol: 'KRW-VAR', quote: 'KRW', price_usd: 1.01, volume_24h_usd: 100, fresh: true },
    gate: { venue: 'gate', symbol: 'VAR_USDT', quote: 'USDT', price_usd: 1, volume_24h_usd: null, fresh: true } });
  assert.deepEqual(rows.map(r => [r.exchange, r.share]), [['Bybit', 0.75], ['Upbit', 0.25]]);
});

test('since launch never prints the 24-hour figure, and a tile with nothing to count is not drawn', () => {
  const all = CATALOG.find(c => c.id === 'var.t_burn_all');
  assert.equal(all.distinctFrom, 'treasury.inflow_24h');
  assert.equal(all.figure.hideZero, true);
  // These two approved Genesis tiles show an observed zero as soon as the relevant transfers are covered.
  for (const id of ['var.t_venues', 'var.t_exited']) assert.equal(Boolean(CATALOG.find(c => c.id === id).figure.hideZero), false, id);
  // the count is the tile's: the chart's header is the range's joined and left (item 12)
  assert.deepEqual(CATALOG.find(c => c.id === 'var.holders').headline, { rule: 'sum', col: 'joined', label: 'Joined', also: [{ col: 'left', label: 'Left' }] });
});

// Since launch on the treasury's own clock (the coordinator, 4 Dec 2026): the money from the launch moment to now, the
// 48 hours of minutes exactly and whole hours before them, never more than the by-day table's rows for the same span.
test('since launch is never larger than the days that hold it, and starts from the launch moment', () => {
  const now = Date.parse('2026-12-04T06:00:00Z') / 1000, m0 = now - 2880 * 60;
  const minutes = [], hours = [];
  for (let m = m0 + 60; m <= now; m += 60 * 7) minutes.push([m, 10]);
  for (let h = Math.floor((m0 - 5 * 86400) / 3600) * 3600; h + 3600 <= m0; h += 3600) hours.push([h, 100]);
  const f = { treasury: { as_of: '2026-12-04T06:00:00Z', minutes, hours, inflow_24h: 0, today: 0, day: '2026-12-04', latest: [] }, treasury_daily: { dates: [], inflow: [] } };
  const L = new Ledger(f, null);
  L.sinceAt((now - 600) * 1000);
  assert.equal(f.treasury.since_launch, 10 * minutes.filter(([m]) => m >= now - 600).length, 'ten minutes back: only those minutes');
  L.sinceAt((now - 4 * 86400) * 1000);
  const days = {}; for (const [m, v] of minutes) days[m - m % 86400] = (days[m - m % 86400] || 0) + v; for (const [h, v] of hours) days[h - h % 86400] = (days[h - h % 86400] || 0) + v;
  const launchDay = (now - 4 * 86400) - (now - 4 * 86400) % 86400;
  const table = Object.entries(days).filter(([d]) => +d >= launchDay).reduce((a, [, v]) => a + v, 0);
  assert.ok(f.treasury.since_launch > 0 && f.treasury.since_launch <= table, `since launch ${f.treasury.since_launch} within the days ${table}`);
});

test('since launch at the real launch: the hourly base\'s figure and each payment after it, at any age', () => {
  const f = { treasury: { as_of: '2026-12-04T06:00:00Z', since: '2026-10-01T12:30:00Z', since_launch: 1000, minutes: [], hours: [], inflow_24h: 0, today: 0, day: '2026-12-04', latest: [] }, treasury_daily: { dates: ['2026-12-04'], inflow: [0] } };
  const L = new Ledger(f, null);
  L.sinceAt(Date.parse('2026-10-01T12:30:00Z'));
  assert.equal(f.treasury.since_launch, 1000);
  L.treasuryIn({ ts: '2026-12-04T06:00:30Z', usd: 25.5, tx: '0x1' });
  assert.equal(f.treasury.since_launch, 1025.5, 'a payment after the base adds to it');
  // a newer base takes over: its own figure, the payments after it from zero
  f.treasury = { ...f.treasury, as_of: '2026-12-04T07:00:00Z', since_launch: 1100, latest: [] };
  L.sinceAt(Date.parse('2026-10-01T12:30:00Z'));
  assert.equal(f.treasury.since_launch, 1100);
});

// The coordinator (4 Dec 2026): the reference exchange's row prints the tile's price at every moment, from the same
// frame; the other rows move on their own.
test('the reference exchange\'s row is the tile\'s price after every ticker and every bar', () => {
  const f = { as_of: '2026-03-31T12:40:00Z', market: { price: 0.58, first_trade: '2026-03-31T12:30:00Z', by_exchange: [] }, candles: {}, hourly: { ts: [] }, daily: { dates: [] } };
  const L = new Ledger(f, null);
  L.venues({ ref: 'bybit:EDGEUSDT', venues: { 'bybit:EDGEUSDT': { venue: 'bybit', symbol: 'EDGEUSDT', quote: 'USDT', price_usd: 0.5821, volume_24h_usd: 900, fresh: true }, 'bitget:EDGEUSDT': { venue: 'bitget', symbol: 'EDGEUSDT', quote: 'USDT', price_usd: 0.583, volume_24h_usd: 400, fresh: true } } });
  const ref = () => f.market.by_exchange.find(r => r.exchange === 'Bybit');
  assert.equal(ref().price, f.market.price, 'the fuller frame: the tile\'s price');
  const ids = L.ticker({ price: 0.5873, turnover: 1400, ts: Date.parse('2026-03-31T12:41:00Z'), ref: 'bybit:EDGEUSDT', venues: { 'bybit:EDGEUSDT': [0.5873, 950], 'bitget:EDGEUSDT': [0.5869, 450] } });
  assert.ok(ids.includes('var.venues'));
  assert.equal(ref().price, 0.5873);
  assert.equal(ref().pair, 'EDGE/USDT', 'the pair stays from the fuller frame');
  assert.equal(f.market.by_exchange.find(r => r.exchange === 'Bitget').price, 0.5869, 'the other rows move on their own');
  L.kline({ start: Date.parse('2026-03-31T12:41:00Z'), o: 0.5873, h: 0.59, l: 0.58, c: 0.5888, v: 10, closed: false });
  assert.equal(f.market.price, 0.5888);
  assert.equal(ref().price, f.market.price, 'a bar that moves the tile moves the row');
});

test('a minute that leaves the 48 hours joins its hour: since launch keeps it', () => {
  const now = Date.parse('2026-12-04T06:00:00Z') / 1000, m0 = now - 2880 * 60;
  const f = { treasury: { as_of: '2026-12-04T06:00:00Z', minutes: [[m0 + 60, 7], [now - 60, 3]], hours: [[m0 - 7200, 50]], inflow_24h: 3, today: 3, day: '2026-12-04', latest: [] }, treasury_daily: { dates: ['2026-12-04'], inflow: [3] } };
  const L = new Ledger(f, null);
  const launch = (m0 - 3 * 3600) * 1000;
  L.sinceAt(launch);
  assert.equal(f.treasury.since_launch, 60);
  L.treasuryAt(now + 600);
  L.sinceAt(launch);
  assert.equal(f.treasury.since_launch, 60, 'the minute moved to its hour, counted once');
});

// Spec 42 item 12: the Holders chart's bars, joined above zero and left below, per hour at 24H and per day beyond (per
// hour at every range while the token is seven days old or less); the header the range's joined and left.
test('the Holders chart: joined and left bars per hour at 24H, per day beyond, and the reader\'s days agree with its hours', async () => {
  const noop = () => {};
  globalThis.document ??= { createElement: () => ({ getContext: () => ({ measureText: () => ({ width: 0 }) }) }), addEventListener: noop, documentElement: {} };
  globalThis.window ??= { addEventListener: noop, matchMedia: () => ({ matches: false }) };
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} };
  const { buildTime } = await import('../site/js/card.js');
  const entry = CATALOG.find(c => c.id === 'var.holders');
  const ts = [], holders = [], joined = [], left = [];
  for (let h = 0; h < 14 * 24; h++) { ts.push(new Date(Date.parse('2026-03-31T00:00:00Z') + h * 3600e3).toISOString().slice(0, 14) + '00Z'); joined.push(10); left.push(4); holders.push(100 + 6 * (h + 1)); }
  const dates = [...new Set(ts.map(t => t.slice(0, 10)))];
  const daily = { dates, holders: dates.map(d => holders[ts.map(t => t.slice(0, 10)).lastIndexOf(d)]), joined: dates.map(() => 240), left: dates.map(() => 96) };
  const file = { hourly: { ts, holders, joined, left }, daily };
  const at = r => buildTime(entry, file, { share: false, cum: false }, { G: { range: r, f: {} } });
  const h24 = at('24h'), d7 = at('7d');
  // the line on the plot, the bars in the band beneath it on their own scale
  const s = (v, id) => v.series.concat(v.pane ? v.pane.series : []).find(x => x.id === id);
  assert.deepEqual(h24.series.map(x => x.id), ['holders']);
  assert.deepEqual(h24.pane.series.map(x => [x.id, x.neg]), [['joined', false], ['left', true]]);
  assert.equal(h24.pane.label, 'Joined and left, per hour');
  assert.equal(d7.pane.label, 'Joined and left, per day');
  assert.deepEqual(h24.table().cols.map(c => c.label), ['Time, UTC', 'Holders', 'Joined', 'Left'], 'the table keeps the bars');
  assert.equal(s(h24, 'joined').values.length, 24, 'per hour at 24H');
  assert.equal(s(h24, 'joined').values[0], 10);
  assert.equal(s(h24, 'left').values[0], 4);
  assert.equal(s(d7, 'joined').values.length, 7, 'per day beyond');
  assert.equal(s(d7, 'joined').values[6], 240);
  assert.equal(s(d7, 'holders').values[6], holders[holders.length - 1], 'the count at the day\'s end');
  assert.ok(h24.tipExtra.some(x => x.label === 'Left' && x.plain), 'the tooltip names joined and left');
  // young: per hour at every range
  const young = { hourly: { ts: ts.slice(0, 30), holders: holders.slice(0, 30), joined: joined.slice(0, 30), left: left.slice(0, 30) }, daily: { dates: dates.slice(0, 2), holders: daily.holders.slice(0, 2), joined: [240, 60], left: [96, 24] } };
  assert.equal(s(buildTime(entry, young, { share: false, cum: false }, { G: { range: 'all', f: {} } }), 'joined').values.length, 30);
});

// The coordinator (4 Dec 2026): a rehearsal found `Buyback and burn, since launch` missing on a based page. The page's
// first paint comes before the live engine starts; since launch, computed at the start, must be drawn then, not wait
// for the next payment or bar.
test('since launch is drawn as soon as the engine starts on a based page', async () => {
  const { start } = await import('../site/js/varlive.js');
  const now = Math.floor(Date.now() / 1000), m0 = now - 2880 * 60;
  const minutes = []; for (let m = m0 + 60; m <= now; m += 600) minutes.push([m, 25]);
  const file = { as_of: '2026-04-14T00:00:00Z', rehearsal: 'EDGE (EDGE)', token: { symbol: 'EDGE', contract: '0x' + 'a'.repeat(40) },
    market: { price: 1, first_trade: '2026-04-13T12:00:00Z' }, candles: {}, hourly: { ts: [] }, daily: { dates: [] },
    treasury: { as_of: new Date(now * 1000).toISOString().slice(0, 19) + 'Z', minutes, hours: [], inflow_24h: 0, today: 0, day: new Date(now * 1000).toISOString().slice(0, 10), latest: [] },
    treasury_daily: { dates: [], inflow: [] } };
  const drawn = [];
  const s = start({ file, recipients: null, replay: { start: '2026-04-14T00:00:00Z', fields: ['minute'], minutes: [], speed: 60 }, redraw: ids => drawn.push(...(ids || [])), status: () => {} });
  await new Promise(r => setTimeout(r, 400));
  s.stop();
  assert.ok(file.treasury.since_launch > 0, `since launch ${file.treasury.since_launch}`);
  assert.ok(drawn.includes('var.t_burn_all'), 'the tile is drawn again with it');
});


test('net buy chart follows the price interval and distinguishes an unknown amount from a measured zero', async () => {
  const noop = () => {};
  globalThis.document ??= { createElement: () => ({ getContext: () => ({ measureText: () => ({ width: 0 }) }) }), addEventListener: noop, documentElement: {} };
  globalThis.window ??= { addEventListener: noop, matchMedia: () => ({ matches: false }) };
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} };
  const { buildNet } = await import('../site/js/card.js');
  const last = Date.parse('2026-03-31T17:00:00Z');
  const block = (step, n) => {
    const ts = n.map((_, i) => new Date(last - (n.length - i - 1) * step * 60000).toISOString());
    const px = ts.map(() => 12);
    return { ts, step, n, o: px, h: px, l: px, c: px, v: ts.map(() => 1000) };
  };
  const file = { as_of: new Date(last).toISOString(), market: { first_trade: '2026-03-01T00:00:00Z' }, candles: {} };
  const draw = () => buildNet({}, file, {}, { G: { range: 'all' } });
  file.candles.m1 = block(1, [null, null]);
  assert.equal(draw(), null);
  file.candles.m1.n = [null, 0];
  assert.deepEqual(draw().series[0].values, [null, 0]);
  assert.equal(draw().headline, null);
  file.candles.m1.n = [10, -10];
  assert.equal(draw().headline.value, 0);
  file.candles.m1 = block(1, Array(405).fill(1));
  file.candles.m5 = block(5, [0, -2, 8]);
  assert.deepEqual(draw().series[0].values, [0, -2, 8]);
  assert.equal(draw().headline.value, 6);
});
