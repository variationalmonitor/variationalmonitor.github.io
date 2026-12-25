// The points calculator on Token, $VAR: its arithmetic and its choices, kept apart from the DOM so that they are
// tested on their own (tests/var-calc.test.mjs). The denominator is the full pre-slash points total.

const EXPONENT = { k: 3, m: 6, b: 9, t: 12 };

// Preserve the typed decimal parts for exact subtraction at the eligibility boundary.
function decimalAmount(text) {
  const s = String(text == null ? '' : text).trim().replace(/^\$\s*/, '').toLowerCase();
  // Strip separators only after checking the grouping, so 1,5B cannot become 15B.
  if (!/^(?:(?:\d+|\d{1,3}([,_ \u00a0\u202f])\d{3}(?:\1\d{3})*)(?:\.\d*)?|\.\d+)\s*[kmbt]?$/.test(s)) return null;
  const m = /^([\d.]+)([kmbt])?$/.exec(s.replace(/[,\s_]/g, ''));
  if (!m) return null;
  const exponent = EXPONENT[m[2]] || 0;
  const value = Number(m[1] + 'e' + exponent);
  const decimals = (m[1].split('.')[1] || '').length;
  return Number.isFinite(value) ? { value, digits: m[1].replace('.', ''), scale: decimals - exponent } : null;
}

/** A typed amount, optionally grouped or suffixed with K/M/B/T. */
export function parseAmount(text) {
  return decimalAmount(text)?.value ?? null;
}

/** Value of one point: FDV x the Genesis Distribution's share / points. Null unless all three are positive. */
export function perPoint(fdv, share, points) {
  if (!(fdv > 0) || !(share > 0 && share <= 1) || !(points >= 1)) return null;
  const price = (fdv * share) / points;
  return Number.isFinite(price) && price > 0 ? price : null;
}

/** Value of a balance of points at a value per point. Null when either is missing; a balance may be zero. */
export function balanceValue(balance, pp) {
  if (balance == null || !(balance >= 0) || pp == null) return null;
  return Number.isFinite(balance * pp) ? balance * pp : null;
}

// Slashing reduces this wallet's numerator only. A slashed allocation goes back to
// the Ecosystem, so another wallet's VAR per point must never rise as a result.
export function estimateAllocation(genesis, points, balance, deduction) {
  const empty = { eligible: null, tokens: null, error: null };
  if (!Number.isFinite(genesis) || genesis <= 0 || !Number.isFinite(points) || points < 1) return empty;
  const gross = decimalAmount(balance);
  const cut = decimalAmount(String(deduction ?? '').trim() || '0');
  if (gross == null || cut == null) return empty;
  if (gross.value > points) return { ...empty, error: 'balance' };
  const scale = Math.max(0, gross.scale, cut.scale);
  const units = x => BigInt(x.digits) * 10n ** BigInt(scale - x.scale);
  const remaining = units(gross) - units(cut);
  if (remaining < 0n) return { ...empty, error: 'slashed' };
  if (remaining > 0n && remaining < 10n ** BigInt(scale)) return { ...empty, error: 'minimum' };
  const net = Number(remaining + 'e-' + scale);
  return { eligible: net, tokens: (net / points) * genesis, error: null };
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
