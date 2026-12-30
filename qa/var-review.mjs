import { isDeepStrictEqual } from 'node:util';

// build_reports checks the source document and rebuilds the file. A review
// can withhold announcement fields only. The allocation remains verifiable.
export function termsUnderReview(file, token) {
  const rows = token?.allocation;
  return file?.announcement === null && Array.isArray(rows) && rows.length > 0
    && rows.every(r => r?.label && Number.isFinite(r.pct) && r.pct > 0)
    && Math.abs(rows.reduce((s, r) => s + r.pct, 0) - 1) < 1e-9
    && isDeepStrictEqual(file.unlock, { rows, status: 'unverified' });
}

const dependent = new Map([
  ['var.t_supply', 'Total VAR supply'], ['var.t_genesis', 'Genesis allocation'],
  ['var.launch', 'TGE timeline'], ['var.calc', 'Points calculator'],
]);

// Check both directions. While pending, even one old value is an error.
// With reviewed terms even a well-formed placeholder is an error.
export function announcementState(entry, card, reviewing, prelaunchPage, at) {
  if (!dependent.has(card.id)) return 'ordinary';
  if (!prelaunchPage || !/^\/token\/var(?:\/(?:buyback|genesis|holders))?$/.test(at?.split('?')[0])
      || entry?.requiresAnnouncement !== true || entry.id !== card.id
      || entry.tab !== 'token/var' || entry.file !== 'var' || entry.state !== 'before') return 'invalid';
  if (!reviewing) return card.empty ? 'invalid' : 'ordinary';
  return card.empty && card.reviewOnly && card.nodata === 'Pending verification'
    && !card.loading && card.title === dependent.get(card.id)
    && !card.figures.length && !card.rows && !card.cells && !card.plots.length
    ? 'pending' : 'invalid';
}
