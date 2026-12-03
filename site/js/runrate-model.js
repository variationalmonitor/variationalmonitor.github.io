// What the run-rate strip prints, from runrate.json and its catalog entry: text only, no page. runrate.js draws it;
// the node tests read it. Every number is the pipeline's; this only formats and places it.

import { fmt } from './format.js';

/** The change against 12 weeks earlier, in the headline delta's form: direction and signed text, or null. */
export function changeOf(v) {
  if (v == null || !Number.isFinite(v)) return null;
  const text = fmt(v, 'pct', { sign: true });
  return { v, text, dir: /[1-9]/.test(text) ? (v > 0 ? 'up' : 'down') : 'flat' };
}

/**
 * The stages in reading order, each with the rate printed before it (null for the first two).
 *   entry   the catalog entry (labels, units, home cards, rates)
 *   file    runrate.json
 * A small line is { pre, fig, post }: words around one figure, any of them empty.
 */
export function stagesOf(entry, file) {
  const stages = (file && file.stages) || {}, rates = (file && file.rates) || {};
  return entry.stages.map(s => {
    const d = stages[s.key] || {};
    const r = entry.rates.find(x => x.to === s.key);
    const value = d.value == null ? null : d.value;
    const vals = ((d.spark && d.spark.values) || []).filter(v => v != null && Number.isFinite(v));
    return {
      key: s.key, label: s.label, home: s.home, unit: s.unit,
      value, text: fmt(value, s.unit),
      change: changeOf(d.change),
      changeLabel: entry.changeLabel,
      note: s.note ? { pre: s.note, fig: '', post: '' } : null,
      spark: vals,
      rate: r ? { key: r.key, text: rates[r.key] == null ? '—' : fmt(rates[r.key], r.unit), caption: r.caption } : null,
    };
  });
}
