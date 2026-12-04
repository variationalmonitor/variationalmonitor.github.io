// The Interval control (spec 43): every chart of bars over days offers Daily, Weekly and Monthly where the range and the
// plot can draw them, opens on the range's own bar, adds a flow up over a bar and takes a level's last day as the weekly
// and monthly bars always have, falls back quietly to the range's own bar, and travels in a card's link.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOG, INTERVAL } from '../site/js/catalog.js';
import { frame, windowOf, barsOf, intervalsOf, INTERVALS, MIN_BAR_PX } from '../site/js/data.js';
import { fmtSpan, fmtMonth, dayNum, isoDay } from '../site/js/format.js';

const byId = id => CATALOG.find(c => c.id === id);
// card.js loads chart.js and ui.js, which touch the page when they load: a minimal stand-in for the browser
async function cardModule() {
  const noop = () => {};
  globalThis.document ??= { createElement: () => ({ getContext: () => ({ measureText: () => ({ width: 0 }) }) }), addEventListener: noop, documentElement: {} };
  globalThis.window ??= { addEventListener: noop, matchMedia: () => ({ matches: false }) };
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} };
  return import('../site/js/card.js');
}

// a daily file as long as the volume history (25 Feb 2025 to 3 Dec 2026, 647 days): a flow whose day n carries n + 1
const LAST = '2026-12-03', FIRST = '2025-02-25';
const N = dayNum(LAST) - dayNum(FIRST) + 1;
const dates = Array.from({ length: N }, (_, i) => isoDay(dayNum(FIRST) + i));
const flow = { dates, total: dates.map((_, i) => i + 1) };
const level = { dates, vol24h: dates.map((_, i) => 1000 + i) };
const app = range => ({ G: { range, f: {} }, events: [] });
const st = (over = {}) => ({ share: false, cum: false, events: false, iso: null, interval: null, ...over });
// plots as drawn: Overview's volume card at 1440 px, a half card at 1280 px, a phone
const WIDE = 1062, MID = 900, PHONE = 276;

test('the cards that draw bars over days are the ones that may carry the control', () => {
  const bars = CATALOG.filter(e => e.mark === 'bar' && !/^(periods|monthly|points|ends:)/.test(e.shape || '')).map(e => e.id);
  // the $VAR page's buyback and burn bars (the money per day, Operating Results' own series) and their table of days
  assert.deepEqual(bars.sort(), ['ac.new', 'dp.flows', 'fin.daily', 'mk.oi', 'mk.volume', 'ov.revenue', 'ov.volume', 'rw.paid', 'tf.classes', 'tr.inflow', 'var.burn', 'var.burn_days']);
  // a market's page: its volume panel
  assert.deepEqual(byId('mk.market').panels.filter(p => p.mark === 'bar').map(p => p.key), ['volume']);
  assert.deepEqual(INTERVAL.options.map(o => [o.v, o.label]), [['d', 'Daily'], ['w', 'Weekly'], ['m', 'Monthly']]);
  assert.deepEqual(INTERVALS, ['d', 'w', 'm']);
  assert.equal(MIN_BAR_PX, 1.5);
});

test('which intervals each range offers, by the plot as drawn', async () => {
  const { buildTime } = await cardModule();
  const offered = (range, plotW) => {
    const m = buildTime(byId('ov.volume'), flow, st({ plotW }), app(range));
    return m.interval ? m.interval.offered.join(' ') : null;
  };
  // 7D: a week and a month give two bars each, so Daily alone: no control
  for (const w of [WIDE, PHONE]) assert.equal(offered('7d', w), 'd');
  // 30D: five weeks, two months
  for (const w of [WIDE, PHONE]) assert.equal(offered('30d', w), 'd w');
  // 90D: four months (September and December in part)
  for (const w of [WIDE, PHONE]) assert.equal(offered('90d', w), 'd w m');
  // 180 bars fit a phone's plot at a pixel and a half each; 337 (YTD) and 365 (1Y) do not
  assert.equal(offered('180d', PHONE), 'd w m');
  for (const r of ['ytd', '1y', 'all']) { assert.equal(offered(r, WIDE), 'd w m', r); assert.equal(offered(r, PHONE), 'w m', r); }
  // Daily at All (647 bars) on a wide card only
  assert.equal(offered('all', MID), 'w m');
  // no width known: the count of bars alone
  assert.equal(offered('all', 0), 'd w m');
  // the range's own bar is what is drawn until a reader chooses
  const own = r => buildTime(byId('ov.volume'), flow, st({ plotW: WIDE }), app(r)).interval;
  for (const [r, g] of [['30d', 'd'], ['90d', 'd'], ['180d', 'w'], ['ytd', 'w'], ['1y', 'w'], ['all', 'm']]) assert.deepEqual([own(r).cur, own(r).own], [g, g], r);
  // and a plot of another width is read again (Card.watchWidth): Daily at All comes and goes
  assert.deepEqual(own('all').offerAt(PHONE), ['w', 'm']);
});

test('weekly and monthly bars add up to the range total for a flow and take the last day for a level', async () => {
  const { buildTime } = await cardModule();
  const add = a => a.reduce((s, v) => s + (v || 0), 0);
  for (const range of ['30d', '90d', '180d', '1y', 'all']) {
    const fr = frame(flow), win = windowOf(fr, range), total = add(flow.total.slice(win.i0, win.i1 + 1));
    for (const g of ['d', 'w', 'm']) {
      const m = buildTime(byId('ov.volume'), flow, st({ plotW: WIDE, interval: g }), app(range));
      if (!m.interval.offered.includes(g)) continue;
      assert.equal(m.grain, g, `${range} ${g}`);
      assert.equal(add(m.series[0].values), total, `${range} ${g}: the bars add up to the range's total`);
      assert.equal(m.unitLabel, { d: 'USD per day', w: 'USD per week', m: 'USD per month' }[g]);
    }
  }
  // a level (a market's trailing 24-hour volume at day end): each bar is its last day's figure
  const panel = { ...byId('mk.market').panels.find(p => p.key === 'volume'), thin: false };
  const m = buildTime(panel, level, st({ plotW: WIDE, interval: 'w' }), app('90d'));
  assert.equal(m.grain, 'w');
  m.x.forEach((b, k) => assert.equal(m.series[0].values[k], level.vol24h[dates.indexOf(b.to)]));
  assert.equal(m.unitLabel, 'USD at week end');
  assert.equal(buildTime(panel, level, st({ plotW: WIDE, interval: 'm' }), app('90d')).unitLabel, 'USD at month end');
});

test('weeks run Monday to Sunday and the first and last bars hold only the days in the range', async () => {
  const { buildTime } = await cardModule();
  // 90D ends on Thu 3 Dec 2026 and starts on Sat 5 Sep 2026
  const w = buildTime(byId('ov.volume'), flow, st({ plotW: WIDE, interval: 'w' }), app('90d'));
  assert.deepEqual([w.x[0].key, w.x[0].from, w.x[0].to], ['2026-08-31', '2026-09-05', '2026-09-06']);
  assert.deepEqual([w.x[1].key, w.x[1].from, w.x[1].to], ['2026-09-07', '2026-09-07', '2026-09-13']);
  const z = w.x[w.x.length - 1];
  assert.deepEqual([z.key, z.from, z.to], ['2026-11-30', '2026-11-30', '2026-12-03']);
  assert.equal(w.x[0].label, fmtSpan('2026-09-05', '2026-09-06'));
  // a month: a whole one by its name, a part by its days
  const m = buildTime(byId('ov.volume'), flow, st({ plotW: WIDE, interval: 'm' }), app('90d'));
  assert.deepEqual(m.x.map(b => b.label), [fmtSpan('2026-09-05', '2026-09-30'), fmtMonth('2026-10-01'), fmtMonth('2026-11-01'), fmtSpan('2026-12-01', '2026-12-03')]);
  // the buckets are the site's one definition (data.js buckets), whatever the range
  const fr = frame(flow), days = Array.from({ length: N }, (_, i) => i);
  assert.deepEqual(barsOf(fr, days, 'w').map(b => b.key), [...new Set(dates.map(d => isoDay(dayNum(d) - ((new Date(dayNum(d) * 864e5).getUTCDay() + 6) % 7))))]);
  assert.equal(intervalsOf(fr, days.slice(-7), 'd', WIDE).join(), 'd');
});

test('a choice the range cannot draw falls back to its own bar, and Cumulative draws no bars to choose', async () => {
  const { buildTime } = await cardModule();
  const at = (range, interval, plotW = WIDE, over = {}) => buildTime(byId('ov.volume'), flow, st({ plotW, interval, ...over }), app(range));
  assert.equal(at('30d', 'm').grain, 'd');               // two months
  assert.equal(at('7d', 'w').grain, 'd');
  assert.equal(at('all', 'd', PHONE).grain, 'm');        // 647 bars on a phone
  assert.equal(at('all', 'd', WIDE).grain, 'd');
  assert.equal(at('1y', 'd', PHONE).interval.cur, 'w');
  // the choice returns where it can be drawn again
  assert.equal(at('90d', 'm').grain, 'm');
  // Cumulative: the running total, daily, no Interval
  assert.equal(at('90d', 'w', WIDE, { cum: true }).interval, null);
  // a line chart has none
  assert.equal(buildTime(byId('ov.tvl'), { dates, total: flow.total }, st({ plotW: WIDE, interval: 'w' }), app('90d')).interval, null);
  // a young series steps down as before (30 days at All draw weeks, two months being too few), and offers what it can draw
  const young = { dates: dates.slice(-30), total: flow.total.slice(-30) };
  const y = buildTime(byId('ov.volume'), young, st({ plotW: WIDE }), app('all'));
  assert.deepEqual([y.interval.own, y.interval.offered.join(' ')], ['w', 'd w']);
});

test('a card link carries the interval it draws and opens with it; an interval it cannot draw names nothing', async () => {
  const { applyParams, paramsOf, stateOf } = await cardModule();
  const e = byId('ac.new'), s = stateOf(e);
  applyParams(e, new URLSearchParams('card=ac.new&range=90d&interval=w'));
  assert.equal(s.interval, 'w');
  // before the card has drawn, the link keeps what it was given
  assert.deepEqual(paramsOf(e), [['interval', 'w']]);
  // drawn weekly where daily is the range's own bar
  Object.assign(s, { ivNow: 'w', ivOwn: 'd' });
  assert.deepEqual(paramsOf(e), [['interval', 'w']]);
  // at a range whose own bar it is, or that cannot draw it (fallen back), the link names no interval
  Object.assign(s, { ivNow: 'w', ivOwn: 'w' });
  assert.deepEqual(paramsOf(e), []);
  Object.assign(s, { ivNow: null, ivOwn: null });
  assert.deepEqual(paramsOf(e), []);
  // anything else in a link is ignored, and so is an interval on a card that draws no bars over days
  applyParams(e, new URLSearchParams('interval=y'));
  assert.equal(s.interval, 'w');
  for (const id of ['ov.tvl', 'ov.profit', 'mk.flow', 'rw.points']) {
    applyParams(byId(id), new URLSearchParams('interval=m'));
    assert.equal(stateOf(byId(id)).interval, null, id);
  }
  // nothing changes until it is touched: a card nobody set names no interval
  assert.deepEqual(paramsOf(byId('fin.daily')), []);
});
