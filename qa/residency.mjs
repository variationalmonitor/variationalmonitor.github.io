import { combine } from '../site/js/financial-periods.js';
import { dayNum, fmt, fmtDay, fmtSpan, rangeDays } from '../site/js/format.js';

// The rendered residency check's rule (qa/render.mjs): one measure is printed once on a page. Two cards whose headline
// figures print the same text are the same figure only if their unrounded values agree too: then it blocks, as a
// figure printed twice under two definitions (a tile adding a column up, a chart's last point of that column's running
// total). Two different measures that print alike by chance (4 Dec 2026: reported cumulative gross revenue and the
// Core OLP Vault's balance, both $71.0M) only warn. A figure that carries no value (card.js `data-value`) falls back to
// the text rule and blocks, so nothing escapes by omission. Kept apart so tests/residency.test.mjs runs it in node.
//
// Pair by pair (audit B32, 5 Dec 2026): when three or more cards print the same text, every pair is judged on its own,
// and the owner's waiver (qa/accept.json) covers its own pair only. A third card that only prints alike is a chance
// match beside a waived pair; a third card equal to one of the pair blocks. A figure printed with under three digits
// still blocks when the two values agree and the value itself has three digits or more at the precision they agree to
// ($42 from 42.00 and 42.00: 4,200 cents); counts of 12, zeros and shares of 0.42% stay a warning, as before.

// what "agree" means: to the cent for money, to the unit for a count, else to the precision the data files carry for a
// share or a ratio (four decimals)
const TOLERANCE = { usd: 0.005, price: 0.005, count: 0.5 };
const tolerance = (a, b) => TOLERANCE[a.unit] ?? TOLERANCE[b.unit] ?? 0.00005;
export const agree = (a, b) => Math.abs(a.value - b.value) <= tolerance(a, b) + 1e-12;
// the digits a value carries at the precision two values agree to (42.00 dollars: 4200 cents, four digits)
const digitsAt = (a, b) => String(Math.round(Math.abs(a.value) / (2 * tolerance(a, b)))).replace(/^0+/, '').length;
const hasValue = v => v && v.value != null && Number.isFinite(v.value);

// A rolling window can shrink to the latest statement between releases. Prove the
// exception from the published file, the selected dates and both rendered values.
// Never add a blanket tile/waterfall pair to the ordinary waiver list.
export function reportOverlap({ periods, asOf, range, cards, catalog, fields }) {
  const matches = [], errors = [];
  if (!fields || !Array.isArray(periods) || !periods.length || !asOf) return { matches, errors };
  const ref = asOf.slice(0, 10), from = dayNum(ref) - rangeDays(range, ref);
  const selected = periods.filter(p => dayNum(p.end) > from && p.end <= ref);
  if (selected.length !== 1 || selected[0] !== periods.at(-1)) return { matches, errors };
  const report = combine(selected);
  const chart = cards.find(c => c.id === 'fin.waterfall');
  if (!report || !chart || catalog.get(chart.id)?.file !== 'financials' || chart.estimate !== false ||
      chart.period !== report.end || chart.days !== report.days)
    return { matches, errors: ['Latest waterfall does not match the single reported period'] };
  const compact = day => fmtDay(day) + '’' + day.slice(2, 4);
  const span = report.from.slice(0, 4) === report.end.slice(0, 4)
    ? fmtSpan(report.from, report.end).replace(' ' + report.end.slice(0, 4), '').replace(/ – /g, '–')
    : compact(report.from) + '–' + compact(report.end);
  for (const [id, field] of Object.entries(fields)) {
    const tile = cards.find(c => c.id === id), hd = catalog.get(id)?.headline;
    const value = report[field], text = fmt(value, 'usd');
    const agrees = f => f?.unit === 'usd' && f.value === value && f.text === text;
    const ends = chart.barEnds.filter(f => f.field === field);
    if (catalog.get(id)?.file !== 'financials' || hd?.rule !== 'periodSum' || hd.col !== field || !Number.isFinite(value) ||
        tile?.headlineLabel !== span || tile.figures.length !== 1 || !agrees(tile.figures[0]) ||
        ends.length !== 1 || !agrees(ends[0])) {
      errors.push(id + ' and waterfall must agree with the same reported field and period');
      continue;
    }
    matches.push({ id, text });
  }
  return { matches, errors };
}

/** The rendered residency findings from the figures of every page state: `headline` maps `<route>|<range>@<width>|<text>`
 *  to a Map of card id -> { value, unit } (value null where the figure carries none); `waived` lists the pairs the owner
 *  allows ("a.x and b.y", sorted); `kind(id)` names a card ("tile ov.vault"). Returns the four lists the checks print:
 *  repeated (blocking), waived (warning), chance (warning, with both values) and short (warning, under three digits).
 *  Each line names one pair of cards. */
export function residency(headline, waived = [], kind = id => id, fmtValue = v => String(v)) {
  const lists = { repeated: new Map(), waived: new Map(), chance: new Map(), short: new Map() };
  const allowed = new Set(waived);
  for (const [key, cards] of headline) {
    if (cards.size < 2) continue;
    const [route, state, ...rest] = key.split('|');
    const figure = rest.join('|'), ids = [...cards.keys()].sort();
    const short = (figure.match(/\d/g) || []).length < 3;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = cards.get(ids[i]), b = cards.get(ids[j]);
        const at = `${route}: ${figure} on ${kind(ids[i])} and ${kind(ids[j])}`;
        const both = hasValue(a) && hasValue(b);
        let list;
        if (short) {
          // under three printed digits: a repeat only when the two values agree and carry three digits at that precision
          list = both && agree(a, b) && digitsAt(a, b) >= 3 ? lists.repeated : lists.short;
        } else if (!both || agree(a, b)) list = lists.repeated;       // a figure without its value, or the same value
        else list = lists.chance;
        // the owner's waivers (qa/accept.json) are for repeats only, and each for its own pair
        const pair = `${ids[i]} and ${ids[j]}`;
        if (list === lists.repeated && (allowed.has(pair) ||
            (both && a.unit === 'usd' && b.unit === 'usd' && a.value === b.value &&
             allowed.has(`${key}|${pair}`)))) list = lists.waived;
        const k = list === lists.chance ? `${at} (${ids[i]} ${fmtValue(a.value)}, ${ids[j]} ${fmtValue(b.value)})` : at;
        if (!list.has(k)) list.set(k, new Set());
        list.get(k).add(state.split('@')[0]);
      }
    }
  }
  const out = {};
  for (const [name, m] of Object.entries(lists)) out[name] = [...m].map(([k, ranges]) => `${k} (at ${[...ranges].join(', ')})`);
  return out;
}
