// Axis ticks. The time axis: which positions carry a label and what it reads; the value axis: its round bounds and
// step. Pure (no DOM): chart.js passes the plot's geometry and a text measure, and tests/ticks.test.mjs runs it in node.
import { fmtDay, fmtMonth, niceSteps } from './format.js';

// ---------- value axis ----------
/** Round bounds and a round step for a value axis over a..b: of the round steps that give three or four intervals
 *  (four or five grid lines), the one that leaves the least empty room. When that leaves the top tick more than about a
 *  quarter of the span above b (a $20B maximum on a $30B axis), five intervals are allowed too, and the least-room
 *  scale in steps of 1, 2 or 5 whose top tick sits within that quarter is drawn ($25B in $5B steps); where none does,
 *  the first stands. */
export const TOP_ROOM = 0.25;
export function scaleOf(a, b) {
  const fix = v => +v.toPrecision(12);
  const span = b - a || 1;
  const pick = (kMax, room) => {
    let best = null;
    for (const { v: st, cost: c } of niceSteps(b - a)) {
      const lo = Math.floor(a / st + 1e-9) * st, hi = Math.ceil(b / st - 1e-9) * st, k = Math.round((hi - lo) / st);
      if (k > kMax || k < 3) continue;
      if (room != null && (c > 0 || hi - b > room + 1e-9 * span)) continue;     // the alternative: 1, 2 or 5 steps only
      const cost = (hi - lo) / span + c;
      if (!best || cost < best.cost) best = { lo: fix(lo), hi: fix(hi), step: fix(st), cost };
    }
    return best;
  };
  let best = pick(4);
  if (best && best.hi - b > TOP_ROOM * span + 1e-9 * span) best = pick(5, TOP_ROOM * span) || best;
  return best || { lo: a, hi: b, step: undefined };
}

// ---------- x ticks ----------
// The tick unit comes from the span the plot shows: month starts once it runs past about 80 days (each with its year at
// All, otherwise only January), Mondays from two weeks, days below. Report periods are named by their end dates. Of the
// round steps (every month, two, three, four, six or twelve months from January; every Monday or day, or every second,
// third...), the finest whose labels, each centred under its tick, stay inside the card and clear of one another by
// 12px, with at most `maxTicks` of them (two to four on a small card), is drawn. `place(i)` is a tick's x on the plot,
// `room` the space left and right of the plot, `measure(text)` a label's width.
const TICK_GAP = 12;
export function fitTicks(cands, place, measure, room, plotW, maxTicks) {
  const spans = cands.map(c => { const w = measure(c.label), x = place(c.i); return [x - w / 2, x + w / 2]; });
  const inside = k => spans[k][0] >= -room.left + 2 && spans[k][1] <= plotW + room.right - 2;
  const keep = cands.map((_, k) => k).filter(inside);
  for (let a = 1; a < keep.length; a++) if (spans[keep[a]][0] < spans[keep[a - 1]][1] + TICK_GAP) return null;
  return keep.length && keep.length <= maxTicks ? keep.map(k => cands[k]) : null;
}

export function xTicks(x, grain, maxTicks, range, geo) {
  const n = x.length, ticks = new Map();
  const day = k => fmtDay(k), d = i => x[i].key;
  // a very narrow plot (phone small multiples) names only its first and last point
  if (maxTicks < 2) { ticks.set(0, day(d(0))); if (n > 1) ticks.set(n - 1, day(d(n - 1))); return ticks; }
  const all = Array.from({ length: n }, (_, i) => i);
  const put = list => { list.forEach(c => ticks.set(c.i, c.label)); return ticks; };
  // the first fitting set of the steps tried, finest first; `minN` labels at least (two, or one for a single month)
  const best = (sets, minN = 2) => {
    for (const set of sets) { const got = fitTicks(set, geo.place, geo.measure, geo.room, geo.plotW, maxTicks); if (got && got.length >= minN) return got; }
    return null;
  };
  // every k-th of a list of positions, counted back from the latest
  const everyK = (idx, label) => [1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 24, 30, 40, 60]
    .map(k => idx.filter((_, j) => (idx.length - 1 - j) % k === 0).map(i => ({ i, label: label(i) })));
  // weekly periods over a long span read as months, as daily points do; report periods are named by their end dates
  const weekly = grain === 'p' && n > 1 && x.every(p => !p.from || (Date.parse(p.to) - Date.parse(p.from)) / 864e5 <= 7);
  if ((grain === 'p' && !weekly) || grain === 'wk') return put(best(everyK(all, i => day(d(i)))) || [{ i: n - 1, label: day(d(n - 1)) }]);
  if (grain === 'i') {
    // half-hourly snapshots tick on days; a stretch shorter than two days names round hours as well
    const days = all.filter(i => (i > 0 ? d(i).slice(0, 10) !== d(i - 1).slice(0, 10) : d(i).slice(11, 16) === '00:00'));
    if (days.length >= 2) { const got = best(everyK(days, i => day(d(i)))); if (got) return put(got); }
    // points closer than half an hour apart (five-minute candles): ticks on whole hours, every 1, 2, 3, 4, 6 or 12 hours
    const gap = n > 1 ? (Date.parse(d(1)) - Date.parse(d(0))) / 6e4 : 30;
    if (gap > 0 && gap < 30) {
      const hours = (Date.parse(d(n - 1)) - Date.parse(d(0))) / 36e5;
      // the coarsest step that fits the plot, or a finer one when that leaves fewer than two whole hours in view
      const steps = [1, 2, 3, 4, 6, 12], from = Math.max(0, steps.findIndex(k => hours / k <= maxTicks));
      for (let j = from; j >= 0; j--) {
        ticks.clear();
        all.filter(i => d(i).slice(14, 16) === '00' && +d(i).slice(11, 13) % steps[j] === 0).forEach(i => ticks.set(i, d(i).slice(11, 16) === '00:00' ? day(d(i)) : d(i).slice(11, 16)));
        if (ticks.size >= 2) return ticks;
      }
      ticks.clear();
    }
    const per = Math.max(1, Math.ceil(n / maxTicks / 6) * 6); // three-hour steps or coarser
    all.filter(i => d(i).slice(14, 16) === '00' && (+d(i).slice(11, 13) * 2) % per === 0).forEach(i => ticks.set(i, d(i).slice(11, 16) === '00:00' ? day(d(i)) : d(i).slice(11, 16)));
    if (ticks.size < 2) { ticks.clear(); ticks.set(0, n > 1 ? d(0).slice(11, 16) : day(d(0))); if (n > 1) ticks.set(n - 1, d(n - 1).slice(11, 16)); }
    return ticks;
  }
  const span = (Date.parse(d(n - 1).slice(0, 10)) - Date.parse(d(0).slice(0, 10))) / 864e5;
  if (grain === 'm' || span >= 80) {
    // the first point of each month, every second, third, fourth, sixth or twelfth month from January (a week counts in
    // the month its last day falls in)
    const starts = all.filter(i => grain === 'm' || (i > 0 ? d(i).slice(0, 7) !== d(i - 1).slice(0, 7) : d(i).slice(8, 10) === '01' || weekly));
    const label = i => fmtMonth(d(i), range === 'all' || d(i).slice(5, 7) === '01');
    const sets = [1, 2, 3, 4, 6, 12].map(k => starts.filter(i => (+d(i).slice(5, 7) - 1) % k === 0).map(i => ({ i, label: label(i) })));
    // a short span on a narrow card: every second or third month counted back from the latest
    const got = best(sets) || best(everyK(starts, label).slice(1, 3)) || (grain === 'm' ? best(sets, 1) : null);
    if (got) return put(got);
  }
  if (span >= 14) {
    // weekly buckets are keyed by their Monday; daily points tick on Mondays
    const mondays = grain === 'w' ? all : all.filter(i => new Date(d(i) + 'T00:00:00Z').getUTCDay() === 1);
    const got = mondays.length >= 2 ? best(everyK(mondays, i => day(d(i)))) : null;
    if (got) return put(got);
  }
  return put(best(everyK(all, i => day(d(i)))) || best(everyK(all, i => day(d(i))), 1) || [{ i: n - 1, label: day(d(n - 1)) }]);
}

// ---------- the inspector's marker ----------
/** The slot of a time axis that holds a day or a half-hourly reading (`2026-11-23`, `2026-11-23T14:30Z`): the bucket
 *  whose first and last day take the day in (a day, a week, a month, a two-week period); on a half-hourly axis the
 *  reading itself, or a day's first reading. -1 when the axis does not reach it. */
export function slotOf(x, key) {
  if (!key || !x || !x.length) return -1;
  const day = key.slice(0, 10), stamp = key.length > 10;
  for (let j = 0; j < x.length; j++) {
    const p = x[j], k = String(p.key);
    if (k.length > 10) { if (stamp ? k === key : k.slice(0, 10) === day) return j; }
    else if ((p.from || k) <= day && day <= (p.to || k)) return j;
  }
  return -1;
}
