// The current period's card on Overview (ov.period, card.js buildPeriod): what it draws from period.json, its place,
// the live tip, the day a click opens, and no valuation, projection or sentence on its face.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOG } from '../site/js/catalog.js';

async function cardModule() {
  const noop = () => {};
  globalThis.document ??= { createElement: () => ({ getContext: () => ({ measureText: () => ({ width: 0 }) }) }), addEventListener: noop, documentElement: {} };
  globalThis.window ??= { addEventListener: noop, matchMedia: () => ({ matches: false }) };
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} };
  return import('../site/js/card.js');
}

const entry = CATALOG.find(c => c.id === 'ov.period');
const days = (from, n) => Array.from({ length: n }, (_, i) => new Date(Date.parse(from + 'T00:00:00Z') + i * 864e5).toISOString().slice(0, 10));
const FILE = {
  as_of: '2026-12-03T00:00:00Z', days: 14,
  current: { start: '2026-11-27', end: '2026-12-11', days: days('2026-11-28', 14), cumulative: [292388.45, 697719.4, 1228757.95, 1756328.6, 2197456.6], complete_days: 5, to_date: 2197456.6 },
  previous: { start: '2026-11-13', end: '2026-11-27', days: days('2026-11-14', 14), cumulative: [438282.2, 783548, 1167885.85, 1550777.5, 1936777.65, 2478045.1, 3046623.6, 3475621.05, 3796216.45, 4502915, 4945175.9, 5631607.4, 5956759.9, 6389032.2] },
  comparison: { day: 5, previous_at_day: 1936777.65, change: 0.1346 },
};

test('the card sits under the strips and before the four tiles, full width, with its unit label and no sentence', () => {
  const ov = CATALOG.filter(c => c.tab === 'overview').map(c => c.id);
  assert.equal(ov.indexOf('ov.period'), ov.indexOf('ov.runrate') + 1);
  assert.ok(ov.indexOf('ov.period') < ov.indexOf('ov.t_volume'));
  assert.equal(entry.span, 12);
  assert.equal(entry.title, 'Implied gross revenue, current period');
  assert.equal(entry.unitLabel, 'USD, cumulative by day');
  assert.ok(entry.info.split(/\s+/).length <= 50, 'info text within 50 words');
  assert.ok(!/[·:]/.test(entry.title), 'no middle dot, no colon');
  assert.ok(!/fdv|polymarket|projection|forecast|pace/i.test(JSON.stringify(entry)));
});

test('two lines on one 14-day axis: this period to its last complete day, the last period whole and quiet', async () => {
  const { buildPeriod, liveTip } = await cardModule();
  liveTip(null);
  const m = buildPeriod(entry, FILE, {});
  assert.equal(m.x.length, 14);
  assert.deepEqual([m.x[0].tick, m.x[13].tick], ['Day 1', 'Day 14']);
  assert.deepEqual(m.ticksAt, [0, 6, 13]);
  assert.deepEqual(m.legend.map(l => l.label), ['Period ending 11 Dec', 'Period ending 27 Nov']);
  const [cur, prev] = m.series;
  assert.deepEqual(cur.values.slice(0, 6), [292388.45, 697719.4, 1228757.95, 1756328.6, 2197456.6, null]);
  assert.ok(cur.strong && !cur.dim);
  assert.ok(prev.dim && prev.values.every(v => v != null));
  assert.deepEqual([cur.labels[4], prev.labels[4]], ['2 Dec', '18 Nov']);
  // the headline is the pipeline's: to date, and its change against the last period at the same day
  assert.equal(m.headline.value, 2197456.6);
  assert.deepEqual(m.headline.delta, { v: 0.1346, unit: 'pct' });
  assert.equal(m.headline.label, 'against the last period');
});

test('today is the tip only while the live strip reads the day after the last complete one', async () => {
  const { buildPeriod, liveTip } = await cardModule();
  liveTip({ day: '2026-12-03', gross: 59711.78 });
  let m = buildPeriod(entry, FILE, {});
  assert.equal(m.series[0].values[5], 2257168.38);
  assert.equal(m.series[0].labels[5], '3 Dec, so far');
  assert.equal(m.headline.value, 2197456.6, 'the headline stays on complete days');
  liveTip({ day: '2026-12-02', gross: 5 });          // a stale base: no tip
  m = buildPeriod(entry, FILE, {});
  assert.equal(m.series[0].values[5], null);
  liveTip(null);
});

test('a click opens the day as implied gross revenue: this period where complete, else the last period under it', async () => {
  const { buildPeriod } = await cardModule();
  const m = buildPeriod(entry, FILE, {});
  assert.deepEqual(m.pickAs, { by: 'd', src: 'implied' });
  assert.equal(m.x[4].key, '2026-12-02');
  assert.equal(m.x[5].key, '2026-11-19');
  assert.equal(new Set(m.x.map(x => x.key)).size, 14, 'every slot has its own key');
  assert.equal(m.at('2026-12-01').parts[0].value, 1756328.6);
  assert.equal(m.at('2026-11-27').parts[0].value, 6389032.2);
});

test('before the first complete day: the last period alone, no headline', async () => {
  const { buildPeriod } = await cardModule();
  const f = structuredClone(FILE);
  f.current.cumulative = []; f.current.complete_days = 0; f.current.to_date = null; f.comparison = null;
  const m = buildPeriod(entry, f, {});
  assert.equal(m.headline, null);
  assert.ok(m.series[0].values.every(v => v == null));
});
