const keys = ["spreads_paid", "mm_costs", "net_revenue", "rewards", "net_profit", "treasury_inflow", "olp_pnl"];
const d = (s) => Date.parse(s + "T00:00:00Z") / 86400000;
const date = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// Reject malformed dates, non-contiguous reports and statements whose totals disagree by half a cent.
function validReport(p) {
  if (!p || !Number.isInteger(p.days) || p.days < 13 || p.days > 15) return false;
  const start = d(p.start), end = d(p.end);
  if (end - start !== p.days || date(start) !== p.start || date(end) !== p.end) return false;
  return keys.every(k => Number.isFinite(p[k])) &&
    Math.abs(p.spreads_paid - p.mm_costs - p.net_revenue) <= 0.005 &&
    Math.abs(p.net_revenue - p.rewards - p.net_profit) <= 0.005 &&
    Math.abs(p.treasury_inflow + p.olp_pnl - p.net_profit) <= 0.005;
}

export function combine(rows) {
  if (!rows?.length || rows.some((p, i) => !validReport(p) || (i && p.start !== rows[i - 1].end))) return null;
  const first = rows[0], last = rows.at(-1), out = { start: first.start, from: date(d(first.start) + 1), end: last.end, days: d(last.end) - d(first.start), n: rows.length, rows };
  for (const k of [...keys, "volume"]) out[k] = rows.every((r) => Number.isFinite(r[k])) ? rows.reduce((t, r) => t + r[k], 0) : null;
  return out;
}
// Each statement covers (previous end, end] in UTC. Retain full precision until formatting.
export function calendar(rows, volume = null) {
  const groups = { report: [] }, valid = [];
  for (const r of rows || []) {
    const g = combine([r]);
    if (!g) continue;
    valid.push(r);
    groups.report.push({ ...g, key: r.end, label: r.end, group: "report" });
  }
  if (!valid.length || valid.length !== rows.length) return groups;
  // Only Omni and Variational provide observed daily totals (pipeline/market/share.py, OMNI_SRC_DAILY).
  const v = new Map();
  if (Array.isArray(volume?.dates) && Array.isArray(volume.total) && Array.isArray(volume.src) &&
      volume.dates.length === volume.total.length && volume.src.length === volume.dates.length) {
    volume.dates.forEach((day, i) => {
      const z = volume.total[i];
      v.set(day, v.has(day) || ![0, 3].includes(volume.src[i]) || !Number.isFinite(z) || z < 0 ? null : z);
    });
  }
  for (const [group, n] of Object.entries({ month: 1, quarter: 3, half: 6, year: 12 })) {
    const result = [], seen = new Set();
    for (const r of valid) {
      const stamp = new Date(r.end + "T00:00:00Z"), y = stamp.getUTCFullYear(), m = Math.floor(stamp.getUTCMonth() / n) * n;
      const fullStart = Date.UTC(y, m, 1) / 86400000 - 1, fullEnd = Date.UTC(y, m + n, 1) / 86400000 - 1;
      // Only half-year and annual views can show the two outside edges of the reporting history.
      const start = n >= 6 ? Math.max(fullStart, d(rows[0].start)) : fullStart;
      const end = n >= 6 ? Math.min(fullEnd, d(rows.at(-1).end)) : fullEnd;
      const partial = start !== fullStart || end !== fullEnd;
      if (!(end > start)) continue;
      if (seen.has(start)) continue;
      seen.add(start);
      const items = valid.filter((q) => d(q.end) > start && d(q.start) < end);
      const g = combine(items);
      if (!g || d(g.start) > start || d(g.end) < end) continue;
      const days = end - start, from = date(start + 1), to = date(end);
      const portions = items.map((x) => Math.min(end, d(x.end)) - Math.max(start, d(x.start)));
      if (portions.some((z) => z <= 0) || portions.reduce((s, z) => s + z, 0) !== days) continue;
      const label = n === 12 ? String(y) : [n === 1 ? monthNames[m] : n === 3 ? "Q" + (1 + m / 3) : "H" + (1 + m / 6), y].join(" ");
      const p = { start: date(start), from, end: to, days, n: items.length, rows: items, group, key: date(fullStart + 1).slice(0, 7), label, estimate: true, partial, fullFrom: date(fullStart + 1), fullEnd: date(fullEnd) };
      for (const k of keys) p[k] = items.reduce((s, x, i) => s + x[k] * portions[i] / x.days, 0);
      const amounts = Array.from({ length: days }, (_, i) => v.get(date(start + 1 + i)));
      p.volume = amounts.every(Number.isFinite) ? amounts.reduce((s, x) => s + x, 0) : null;
      result.push(p);
    }
    if (result.length) groups[group] = result;
  }
  return groups;
}
export function adjacent(periods, ix) {
  const item = periods[ix], prev = periods[ix - 1];
  return prev && item && !prev.partial && !item.partial && item.start === prev.end ? prev : null;
}
export function amount(item, line) {
  if (!item) return null;
  if (!line.ratio) return item[line.field];
  const [top, base, scale] = line.ratio;
  return Number.isFinite(item[top]) && item[base] > 0 ? item[top] / item[base] * scale : null;
}
export function diff(a, b, line) {
  if (a?.partial || b?.partial) return null;
  const x = amount(a, line), y = amount(b, line);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (line.ratio) return { value: x - y, unit: line.unit === "bare" ? "bps" : "pp" };
  if (y <= 0) return { value: x - y, unit: 'usd' };
  return { value: (x - y) / y, unit: 'pct' };
}
