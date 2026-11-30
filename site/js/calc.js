// The points calculator on Token, $VAR: its arithmetic and its choices, kept apart from the DOM so that they are
// tested on their own (tests/var-calc.test.mjs). What every point shares is the Genesis Distribution: FDV times its
// share of supply. Total supply is not published, and is not needed.

const SUFFIX = { k: 1e3, m: 1e6, b: 1e9, t: 1e12 };

/** A typed amount: digits with optional commas, spaces or underscores, an optional decimal part and an optional K, M,
 *  B or T. Null for an empty, negative or unreadable entry. */
export function parseAmount(text) {
  const s = String(text == null ? '' : text).trim().replace(/^\$/, '').replace(/[,\s_]/g, '').toLowerCase();
  const m = /^(\d+(?:\.\d*)?|\.\d+)([kmbt])?$/.exec(s);
  if (!m) return null;
  const v = parseFloat(m[1]) * (m[2] ? SUFFIX[m[2]] : 1);
  return Number.isFinite(v) ? v : null;
}

/** Value of one point: FDV x the Genesis Distribution's share / points. Null unless all three are positive. */
export function perPoint(fdv, share, points) {
  if (!(fdv > 0) || !(share > 0) || !(points > 0)) return null;
  return (fdv * share) / points;
}

/** Value of a balance of points at a value per point. Null when either is missing; a balance may be zero. */
export function balanceValue(balance, pp) {
  if (balance == null || !(balance >= 0) || pp == null) return null;
  return balance * pp;
}

/** The FDVs the reader can pick: Polymarket's implied median, then each strike Polymarket lists, then their own. */
export function fdvChoices(varFile) {
  const out = [];
  if (varFile) {
    if (varFile.fdv > 0) out.push({ v: 'median', label: 'Implied median', fdv: varFile.fdv });
    ((varFile.calc && varFile.calc.strikes) || []).forEach(s => { if (s.fdv > 0) out.push({ v: `s${s.fdv}`, label: String(s.label), fdv: s.fdv }); });
  }
  out.push({ v: 'custom', label: 'Custom', fdv: null });
  return out;
}

/** The points totals the reader can pick: those Variational has announced, or the reader's own. */
export function pointsChoices(varFile) {
  const out = [];
  if (varFile && varFile.points && varFile.points.total > 0) out.push({ v: 'announced', label: 'Announced', points: varFile.points.total });
  out.push({ v: 'custom', label: 'Custom', points: null });
  return out;
}
