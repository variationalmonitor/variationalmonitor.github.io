// The rendered residency check's rule (qa/render.mjs): one measure is printed once on a page. Two cards whose headline
// figures print the same text are the same figure only if their unrounded values agree too: then it blocks, as a
// figure printed twice under two definitions (a tile adding a column up, a chart's last point of that column's running
// total). Two different measures that print alike by chance (4 Dec 2026: reported cumulative gross revenue and the
// Core OLP Vault's balance, both $71.0M) only warn. A figure that carries no value (card.js `data-value`) falls back to
// the text rule and blocks, so nothing escapes by omission. Kept apart so tests/residency.test.mjs runs it in node.

// what "agree" means: to the cent for money, to the unit for a count, else to the precision the data files carry for a
// share or a ratio (four decimals)
const TOLERANCE = { usd: 0.005, price: 0.005, count: 0.5 };
export const agree = (a, b) => Math.abs(a.value - b.value) <= (TOLERANCE[a.unit] ?? TOLERANCE[b.unit] ?? 0.00005) + 1e-12;

/** The rendered residency findings from the figures of every page state: `headline` maps `<route>|<range>@<width>|<text>`
 *  to a Map of card id -> { value, unit } (value null where the figure carries none); `waived` lists the pairs the owner
 *  allows ("a.x and b.y", sorted); `kind(id)` names a card ("tile ov.vault"). Returns the four lists the checks print:
 *  repeated (blocking), waived (warning), chance (warning, with both values) and short (warning, under three digits). */
export function residency(headline, waived = [], kind = id => id, fmtValue = v => String(v)) {
  const lists = { repeated: new Map(), waived: new Map(), chance: new Map(), short: new Map() };
  for (const [key, cards] of headline) {
    if (cards.size < 2) continue;
    const [route, state, ...rest] = key.split('|');
    const figure = rest.join('|'), ids = [...cards.keys()].sort();
    const at = `${route}: ${figure} on ${ids.map(kind).join(' and ')}`;
    let list;
    if ((figure.match(/\d/g) || []).length < 3) list = lists.short;
    else {
      const vals = ids.map(id => cards.get(id));
      const bare = vals.some(v => !v || v.value == null || !Number.isFinite(v.value));
      // a repeat: a figure without its value, or any two of them agreeing; else every pair differs, which is chance
      const repeat = bare || vals.some((a, i) => vals.some((b, j) => j > i && agree(a, b)));
      // the owner's waivers (qa/accept.json) are for repeats only: a chance match needs none
      if (repeat) list = waived.some(w => bareIds(at).endsWith(` on ${w}`)) ? lists.waived : lists.repeated;
      else list = lists.chance;
    }
    const k = list === lists.chance ? `${at} (${ids.map(id => `${id} ${fmtValue(cards.get(id).value)}`).join(', ')})` : at;
    if (!list.has(k)) list.set(k, new Set());
    list.get(k).add(state.split('@')[0]);
  }
  const out = {};
  for (const [name, m] of Object.entries(lists)) out[name] = [...m].map(([k, ranges]) => `${k} (at ${[...ranges].join(', ')})`);
  return out;
}
const bareIds = k => k.replace(/\b(tile|chart|waterfall) /g, '');
