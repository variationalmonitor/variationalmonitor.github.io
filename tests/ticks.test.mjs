import test from 'node:test';
import assert from 'node:assert/strict';
import { xTicks, fitTicks } from '../site/js/ticks.js';

// days from a start date, as the card's buckets carry them
const days = (from, n) => Array.from({ length: n }, (_, i) => ({ key: new Date(Date.parse(from + 'T00:00:00Z') + i * 864e5).toISOString().slice(0, 10) }));
const measure = text => text.length * 6.6;           // 11px mono
const geo = (n, plotW, room = { left: 40, right: 12 }) => ({ plotW, room, measure, place: i => (n > 1 ? i * plotW / (n - 1) : plotW / 2) });
const spans = (x, ticks, g) => [...ticks].map(([i, label]) => [g.place(i) - measure(label) / 2, g.place(i) + measure(label) / 2, label]);

test('a long daily history on a small card: two to four month labels, centred, apart, inside the card', () => {
  for (const plotW of [180, 240, 320, 400]) {
    const x = days('2026-01-24', 313), g = geo(x.length, plotW);
    const ticks = xTicks(x, 'd', Math.min(4, Math.floor(plotW / 64)), 'all', g);
    const s = spans(x, ticks, g);
    assert.ok(s.length >= 2 && s.length <= 4, `${plotW}px: ${s.length} labels`);
    s.forEach(([a, b, label]) => { assert.match(label, /^[A-Z][a-z]{2} 2026$/); assert.ok(a >= -40 + 2 && b <= plotW + 12 - 2, `${label} leaves the card`); });
    s.slice(1).forEach(([a], k) => assert.ok(a >= s[k][1] + 12, `labels ${s[k][2]} and ${s[k + 1][2]} touch at ${plotW}px`));
  }
});

test('month labels from about 80 days of span, Mondays below, days below two weeks', () => {
  const at = (n, from = '2026-09-01') => { const x = days(from, n); return [...xTicks(x, 'd', 4, '90d', geo(n, 360)).values()]; };
  assert.ok(at(90).every(l => /^[A-Z][a-z]{2}( 2026)?$/.test(l)), at(90).join(','));
  assert.ok(at(30).every(l => /^\d{1,2} [A-Z][a-z]{2}$/.test(l)), at(30).join(','));
  assert.ok(at(7).every(l => /^\d{1,2} [A-Z][a-z]{2}$/.test(l)), at(7).join(','));
});

test('a wide card gets up to eight labels and never two that touch', () => {
  const x = days('2025-02-25', 645), g = geo(x.length, 1000);
  const ticks = xTicks(x, 'd', 8, 'all', g), s = spans(x, ticks, g);
  assert.ok(s.length >= 4 && s.length <= 8, `${s.length}`);
  s.slice(1).forEach(([a], k) => assert.ok(a >= s[k][1] + 12));
});

test('fitTicks refuses a set that overlaps or holds too many, and drops an edge label that would leave the card', () => {
  const g = geo(11, 100);
  const cands = [0, 5, 10].map(i => ({ i, label: 'May 2026' }));
  assert.equal(fitTicks(cands, g.place, measure, { left: 40, right: 40 }, 100, 4), null);   // 53px labels 50px apart
  const kept = fitTicks([{ i: 0, label: 'Jan' }, { i: 10, label: 'Feb' }], g.place, measure, { left: 0, right: 40 }, 100, 4);
  assert.deepEqual(kept.map(c => c.label), ['Feb']);                                         // Jan would start left of the card
  assert.equal(fitTicks([0, 2, 4, 6, 8].map(i => ({ i, label: 'a' })), g.place, measure, { left: 9, right: 9 }, 100, 4), null);
});

test('three months on a card with room for two labels: two month labels, not Mondays', () => {
  const x = days('2026-09-03', 90), g = geo(x.length, 180, { left: 40, right: 80 });
  const labels = [...xTicks(x, 'd', 2, '90d', g).values()];
  assert.equal(labels.length, 2);
  assert.ok(labels.every(l => /^[A-Z][a-z]{2}$/.test(l)), labels.join(','));
});

test('a value axis: the top tick within about a quarter above the maximum when five steps allow it, else as before', async () => {
  const { scaleOf } = await import('../site/js/ticks.js');
  const B = 1e9;
  // Overview volume at 1Y: bars to about $20B drew on a $30B axis in $10B steps; now $25B in $5B steps
  const v = scaleOf(0, 20.1 * B);
  assert.deepEqual([v.lo, v.hi, v.step], [0, 25 * B, 5 * B]);
  // a scale that already sits within a quarter keeps its three or four steps
  for (const [b, want] of [[0.95, [0, 1, 0.25]], [38, [0, 40, 10]], [16, [0, 20, 5]], [750, [0, 750, 250]], [3.2, [0, 4, 1]]]) {
    const s = scaleOf(0, b);
    assert.deepEqual([s.lo, s.hi, s.step], want, `0..${b}`);
  }
  // no five-step scale within a quarter (0..15.5: $20B stands)
  const w = scaleOf(0, 15.5);
  assert.deepEqual([w.lo, w.hi, w.step], [0, 20, 5]);
  // 0..41 had a $60 top in $20 steps: $50 in $10 steps
  const x = scaleOf(0, 41);
  assert.deepEqual([x.lo, x.hi, x.step], [0, 50, 10]);
  // never more than five intervals, never fewer than three
  for (let b = 0.7; b < 1000; b *= 1.37) {
    const s = scaleOf(0, b), k = Math.round((s.hi - s.lo) / s.step);
    assert.ok(k >= 3 && k <= 5 && s.hi >= b, `0..${b}: ${s.lo}..${s.hi} by ${s.step}`);
  }
});

test('the headroom alternative uses steps of 1, 2 or 5 only', async () => {
  const { scaleOf } = await import('../site/js/ticks.js');
  // 0..10.4 drew 0..15 by 5; 0..12.5 by 2.5 would sit within a quarter, but 2.5 is not such a step: 0..15 stands
  const s = scaleOf(0, 10.4);
  assert.deepEqual([s.lo, s.hi, s.step], [0, 15, 5]);
});

test('YTD: from 1 Jan of the latest day\'s year, buckets as a range of as many days gets', async () => {
  const { rangeDays, RANGE_LABEL } = await import('../site/js/format.js');
  const { barGran, windowOf } = await import('../site/js/data.js');
  assert.equal(rangeDays('ytd', '2026-12-01'), 335);
  assert.equal(rangeDays('ytd', '2026-01-01'), 1);
  assert.equal(rangeDays('ytd', '2028-03-01'), 61);                // a leap year
  assert.equal(rangeDays('90d', '2026-12-01'), 90);
  assert.equal(RANGE_LABEL.ytd, 'YTD');
  assert.equal(barGran('ytd', '2026-12-01'), 'w');
  assert.equal(barGran('ytd', '2026-03-31'), 'd');                 // 90 days: daily, as 90D
  assert.equal(barGran('ytd', '2026-04-01'), 'w');
  const dates = Array.from({ length: 400 }, (_, i) => new Date(Date.parse('2025-11-01T00:00:00Z') + i * 864e5).toISOString().slice(0, 10));
  const fr = { dates, grain: 'd' };
  const w = windowOf(fr, 'ytd');
  assert.equal(dates[w.i0], '2026-01-01');
  assert.equal(w.i1, dates.length - 1);
});
