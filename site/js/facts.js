// A market page's facts line: what places the market, as quiet tags under its title. The figures come from the
// market's own file (`facts`, pipeline/market/facts.py); this module only words them. No DOM here (tested in node).

import { CLASSES, TYPES } from './catalog.js';
import { fmt, fmtDate } from './format.js';

const CLASS_LABEL = Object.fromEntries(CLASSES.map(([k, l]) => [k, l]));

/** A market's share of Omni's 24-hour volume as the line prints it: a share under a twentieth of a percent, not zero,
 *  reads `<0.1%`, so a small market is never shown as none. */
export const shareText = v => (v == null ? null : `${v > 0 && v < 0.0005 ? '<0.1%' : fmt(v, 'pct')} of volume`);

/** The instrument a ticker names, by its suffix. */
export const typeOf = tk => (/-SWAP$/.test(tk) ? TYPES.swap : /-PERP$/.test(tk) ? TYPES.perp : 'Market');

/** The line's entries in order, each only when known: [text, the market it links to or null]. Instrument, asset class,
 *  listing date, then rank and share of volume, or the removal date in their place; last the other instrument on the
 *  same underlying, as a link labelled with its ticker. */
export function factsOf(file) {
  const fx = (file && file.facts) || {}, out = [];
  if (!file) return out;
  if (TYPES[file.type]) out.push([TYPES[file.type], null]);
  if (CLASS_LABEL[file.cls]) out.push([CLASS_LABEL[file.cls], null]);
  if (file.listed) out.push([`Listed ${fmtDate(String(file.listed).slice(0, 10))}`, null]);
  if (fx.removed) out.push([`Removed ${fmtDate(String(fx.removed).slice(0, 10))}`, null]);
  else {
    if (fx.rank != null && fx.of != null) out.push([`Rank ${fmt(fx.rank, 'count')} of ${fmt(fx.of, 'count')}`, null]);
    if (fx.share != null) out.push([shareText(fx.share), null]);
  }
  if (fx.twin) out.push([String(fx.twin), String(fx.twin)]);
  return out;
}
