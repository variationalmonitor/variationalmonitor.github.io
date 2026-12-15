import { fmt, fmtDate, fmtDay, fmtSpan, rangeDays, dayNum, isoDay } from './format.js';

const PAYER_TIERS = [
  ['pay0', '<$10', 'blue'], ['pay1', '$10–$100', 'teal'], ['pay2', '$100–$1K', 'sky'],
  ['pay3', '$1K–$10K', 'amber'], ['pay4', '$10K–$100K', 'rose'], ['pay5', '$100K+', 'sand'],
];
const ACTIVITY_GROUPS = [
  ['continued', 'Retained', 'blue'], ['fresh', 'New', 'teal'], ['recent', 'Short break', 'sky'], ['reactivated', 'Reactivated', 'amber'],
];

export function buildTrend(cfg, file, st, app) {
  const notice = message => ({ type: 'notice', fit: true, legend: [], message });
  if (!file.dates?.length) return notice('No complete weeks');
  const payer = cfg.id === 'rt.tiers', follow = cfg.view === 'follow', share = cfg.view === 'share';
  const stacked = !payer && !follow;
  const unit = share || follow ? 'pct' : 'count';
  const end = follow ? file.dates.findLast((_date, i) => file.follow?.[i] != null) : file.through;
  if (!end) return notice('No complete follow-up weeks');
  const days = rangeDays(app.G.range, end), endDay = dayNum(end);
  const indices = file.dates.flatMap((date, i) => date <= end && endDay - dayNum(date) < days ? [i] : []);
  if (!indices.length) return notice('No complete weeks in range');

  const x = indices.map((i, k) => {
    const to = file.dates[i], from = isoDay(dayNum(to) - 6);
    return { key: to, from, to, label: fmtSpan(from, to), tick: k === 0 || k === indices.length - 1 ? fmtDate(to) : fmtDay(to) };
  });
  const allTiers = payer && cfg.band === 'all';
  const defs = follow ? [['follow', 'Retention', 'blue']] : stacked ? ACTIVITY_GROUPS
    : allTiers ? PAYER_TIERS : PAYER_TIERS.filter(([id]) => id === cfg.band);
  const iso = defs.length > 1 && defs.some(([id]) => id === st.iso) ? st.iso : null;
  const counts = key => indices.map(i => file[key]?.[i] ?? null);
  const totals = counts('payAll');
  const series = defs.map(([id, label, color]) => {
    const values = share ? counts(id).map((count, i) => count != null && totals[i] > 0 ? count / totals[i] : null) : counts(id);
    const populated = values.filter(v => v != null).length;
    return { id, lg: id, label, color: defs.length === 1 ? 'blue' : color, values, draw: values, mark: stacked ? 'bar' : 'line',
      stack: stacked, breaks: true, gappy: !stacked && populated < 14, path: populated < values.length ? values : null,
      hidden: iso != null && iso !== id };
  });
  const pick = series.find(s => !s.hidden);
  if (!pick || (series.length === 1 && !pick.values.some(v => v != null))) return notice('No complete weeks in range');

  const total = stacked && !share ? { label: 'Total', values: totals } : null;
  const legend = defs.length === 1 ? [] : series.map(s => ({ id: s.id, label: s.label, color: s.color, key: stacked ? 'rect' : 'line' }));
  const tipExtra = (follow ? [['again', 'Returned next week'], ['reactivated', 'Reactivated']] :
    share ? [['payAll', 'Total traders']] : []).map(([key, label]) => ({ label, values: counts(key), plain: true, unit: 'count' }));
  const focus = iso ? pick : stacked ? series.at(-1) : allTiers ? null : pick;
  const value = focus?.values.at(-1);
  const span = x.at(-1).label.replace(/ 20\d{2}$/, '');
  const label = stacked ? `${focus.label === 'New' ? 'New traders' : focus.label}, ${span}` : follow ? `${span} cohort` : `Week ended ${fmtDate(end)}`;
  const headline = value == null ? null : { value, unit, label };
  return {
    type: 'time', grain: 'wk', cat: x.length > 1, unit, range: app.G.range, x, legend, stacked, total, iso, series, observedThrough: end,
    tipExtra, headline, ...(share ? { yMin: 0, yMax: 1, share: true } : {}),
    table: () => ({
      cols: [{ label: 'Week ended (UTC)' }, ...series.map(s => ({ label: s.label, num: true })), ...tipExtra.map(s => ({ label: s.label, num: true }))],
      rows: x.map((d, i) => [fmtDate(d.to), ...series.map(s => fmt(s.values[i], unit)), ...tipExtra.map(s => fmt(s.values[i], s.unit))]).reverse(),
    }),
  };
}
