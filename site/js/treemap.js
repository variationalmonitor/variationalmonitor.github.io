// The market map (mk.map, ov.map): the card's model and the chart's option, loaded the first time a map is drawn, so the
// first screen of a page never carries them.

import { CLASSES } from './catalog.js';
import { fmt } from './format.js';
import { colorOf, theme, textWidth } from './chart.js';

// The market map: every listed market of the selection as a rectangle sized by 24-hour volume or one-sided open
// interest, grouped and coloured by asset class (CLASSES). A card that follows the page's tabs reads the Markets
// filters as the markets table does; a click opens the market's page.
const oiOf = r => (r.oi !== undefined ? r.oi : r.oi_long == null && r.oi_short == null ? null : (r.oi_long || 0) + (r.oi_short || 0));
const longOf = r => { if (r.long_share !== undefined) return r.long_share; const t = oiOf(r); return t ? (r.oi_long || 0) / t : null; };
export function buildTreemap(cfg, file, st, app) {
  const f = (cfg.follows && app.G.f) || {};
  const inScope = r => (f.asset === 'crypto' ? r.cls === 'crypto' : f.asset === 'tradfi' ? r.cls !== 'crypto' : true)
    && (f.inst === 'perp' ? r.type === 'perp' : f.inst === 'swap' ? r.type === 'swap' : true);
  const size = cfg.size === 'oi' ? oiOf : r => r.vol24h;
  const rows = (file.rows || []).filter(r => inScope(r) && size(r) > 0);
  if (!rows.length) return null;
  const seen = new Set();
  const groups = CLASSES.filter(([k]) => !seen.has(k) && seen.add(k)).map(([k, label, color]) => ({
    name: label, color: colorOf(color),
    items: rows.filter(r => r.cls === k).map(r => ({
      name: String(r.ticker).replace(/-PERP$/, ''), ticker: String(r.ticker), title: `${r.ticker}, ${r.name || ''}`.replace(/, $/, ''), value: size(r), color: colorOf(color),
      vol: r.vol24h, oi: oiOf(r), long: longOf(r),
    })).sort((a, b) => b.value - a.value),
  })).filter(g => g.items.length);
  // a class the table does not name (a new one) is drawn grey, never left out
  const named = new Set(CLASSES.map(c => c[0]));
  const rest = rows.filter(r => !named.has(r.cls));
  if (rest.length) groups.push({ name: 'Other', color: colorOf('grey'), items: rest.map(r => ({ name: String(r.ticker).replace(/-PERP$/, ''), ticker: String(r.ticker), title: String(r.ticker), value: size(r), color: colorOf('grey'), vol: r.vol24h, oi: oiOf(r), long: longOf(r) })) });
  const phone = window.matchMedia('(max-width: 760px)').matches;
  const model = {
    type: 'treemap', unit: 'usd', groups, fit: true, plotH: phone ? 360 : 460, optionOf: treemapOption,
    tip: it => [[fmt(it.vol, 'usd'), 'Volume, 24h'], [fmt(it.oi, 'usd'), 'Open interest'], [fmt(it.long, 'pct'), 'Long share']],
    onPick: it => app.open(cfg.opens || cfg.tab, it.ticker),
    legend: groups.map((g, i) => ({ id: 'g' + i, label: g.name, color: g.color, key: 'rect', fixed: true })),
  };
  model.table = () => {
    const all = groups.flatMap(g => g.items.map(it => ({ ...it, cls: g.name }))).sort((a, b) => b.value - a.value);
    return {
      cols: [{ label: 'Market' }, { label: 'Class' }, { label: 'Volume, 24h', num: true }, { label: 'Open interest', num: true }, { label: 'Long share', num: true }],
      rows: all.map(it => [it.ticker, it.cls, fmt(it.vol, 'usd'), fmt(it.oi, 'usd'), fmt(it.long, 'pct')]),
      raw: [['ticker', 'class', 'volume_24h_usd', 'oi_usd', 'long_share']].concat(all.map(it => [it.ticker, it.cls, it.vol, it.oi, it.long])),
    };
  };
  return model;
}

// The market map: every market as a rectangle sized by its value, grouped by asset class and coloured by it; a label
// with the ticker and the value where the rectangle is large enough for both.
function treemapOption(m, W, H) {
  const t = theme();
  const ink = c => { const v = [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255).map(x => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2] > 0.183 ? '#010612' : '#ffffff'; };
  const data = m.groups.map(g => ({
    name: g.name, value: g.items.reduce((a, it) => a + it.value, 0), itemStyle: { color: g.color },
    children: g.items.map(it => ({ name: it.name, value: it.value, item: it, itemStyle: { color: g.color }, label: { color: ink(g.color) } })),
  }));
  return {
    backgroundColor: 'transparent', textStyle: { fontFamily: t.sans },
    series: [{
      type: 'treemap', left: 0, top: 0, right: 0, bottom: 0, width: '100%', height: '100%',
      roam: false, nodeClick: false, breadcrumb: { show: false }, squareRatio: 0.5 * (1 + Math.sqrt(5)),
      sort: 'desc', leafDepth: null, animationDurationUpdate: 0,
      itemStyle: { borderColor: t.card, borderWidth: 1, gapWidth: 1, borderRadius: 2 },
      levels: [
        { itemStyle: { borderColor: t.card, borderWidth: 0, gapWidth: 3 }, upperLabel: { show: false } },
        { itemStyle: { borderColor: t.card, borderWidth: 1, gapWidth: 1 } },
      ],
      label: {
        show: true, position: 'insideTopLeft', padding: [6, 6], overflow: 'none', lineHeight: 15,
        fontFamily: t.sans, fontSize: 12, fontWeight: 500,
        formatter: p => (p.data && p.data.item ? `${p.data.item.name}\n${fmt(p.data.value, m.unit)}` : ''),
      },
      // a label shows only where all of it fits: the ticker and the value, never cut short
      labelLayout: p => {
        const lines = String(p.text || '').split('\n'), font = `500 12px ${t.sans}`;
        const w = Math.max(0, ...lines.map(l => textWidth(l, font))) + 12, h = lines.length * 15 + 12;
        return !p.rect || w > p.rect.width || h > p.rect.height ? { fontSize: 0 } : {};
      },
      emphasis: { disabled: true }, silent: false, cursor: 'pointer',
      data,
    }],
  };
}
