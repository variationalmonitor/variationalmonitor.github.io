// ECharts theme and the chart forms in the design file. A chart is drawn from a
// plain model built by card.js; the same model feeds the tooltip and the table view.
//
// model.type 'time'     { x:[{key,label}], series:[…], unit, total?, absAxis?, yMin?, yMax?, scale?, events? }
// model.type 'hbar'     { cats:[label], values:[…], colors:[…], unit, name, sign }   (sign: every figure with its sign, as a change)
// model.type 'dots'     { cats:[label], series:[{label,color,values}], unit }   one dot per series per row, joined by a hairline
// model.type 'waterfall'{ cats:[label], bars:[{x0,x1,color,text,link}], unit }   floating horizontal bars on one zero baseline
// model.type 'treemap'  { groups:[{name,color,items:[{name,value,...}]}], unit, tip(item)->[[value,label]], onPick(item), optionOf }
//                        (its option builder comes with the model, from treemap.js, which loads with the first map)
// series: { id, label, color, mark:'bar'|'line'|'area'|'marker', stack, values, draw, step, gappy, endLabel, opacity, dim, hidden }

/* global echarts */
import { readable } from './chart-labels.js';
import { fmt, axisFmt, niceSteps } from './format.js';
import { xTicks, scaleOf, slotOf } from './ticks.js';
import { ROOT } from './data.js';

// ---------- theme (read once from tokens.css: colours, faces, motion) ----------
let T = null;
/** A CSS cubic-bezier() as an easing function of t in 0..1, so the charts move on the page's one curve. */
export function bezier(css) {
  const m = /cubic-bezier\(([^)]+)\)/.exec(css || '');
  const [x1, y1, x2, y2] = m ? m[1].split(',').map(Number) : [0.2, 0.8, 0.2, 1];
  const A = (a, b) => 1 - 3 * b + 3 * a, B = (a, b) => 3 * b - 6 * a, C = a => 3 * a;
  const at = (t, a, b) => ((A(a, b) * t + B(a, b)) * t + C(a)) * t;
  const slope = (t, a, b) => 3 * A(a, b) * t * t + 2 * B(a, b) * t + C(a);
  return x => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 6; i++) { const s = slope(t, x1, x2); if (Math.abs(s) < 1e-6) break; t -= (at(t, x1, x2) - x) / s; }
    return at(Math.max(0, Math.min(1, t)), y1, y2);
  };
}
export function theme() {
  if (T) return T;
  const cs = getComputedStyle(document.documentElement);
  const v = n => cs.getPropertyValue(n).trim();
  const ms = n => parseFloat(v(n)) || 0;
  T = {
    card: v('--card-solid'), pop: v('--pop'), line: v('--line'), lineStrong: v('--line-strong'), bg: v('--bg'),
    text: v('--text'), text2: v('--text-2'), text3: v('--text-3'), brand: v('--brand'), cyan: v('--cyan') || '#3cc8ee', up: v('--up'), down: v('--down'),
    colors: {
      blue: v('--s-blue'), sky: v('--s-sky'), teal: v('--s-teal'), amber: v('--s-amber'), coral: v('--s-coral'), rose: v('--s-rose'),
      sand: v('--s-sand'), grey: v('--s-grey'), grey2: v('--s-grey-2'), slate: v('--s-slate'), long: v('--s-long'), short: v('--s-short'),
      brand: v('--brand'), tint: v('--brand-tint'),
      // the up and down colours, for bars that mean up and down (the Holders chart's joined and left)
      up: v('--up'), down: v('--down'),
    },
    ramp: [1, 2, 3, 4, 5].map(i => v(`--s-ramp-${i}`)),
    // the faces come from the tokens, so the canvas follows a change of --sans or --mono
    sans: v('--sans'),
    mono: v('--mono'),
    ease: bezier(v('--ease')), fast: ms('--t-fast'), mid: ms('--t-mid'), slow: ms('--t-slow'),
  };
  // the names of the first palette still resolve, to the tone that took each one's place
  Object.assign(T.colors, { honey: T.colors.amber, pink: T.colors.coral, violet: T.colors.sky });
  return T;
}
export const colorOf = name => (name && name.startsWith('ramp:') ? theme().ramp[+name.slice(5) - 1] : theme().colors[name] || name);
/** A colour with an alpha, for fills and halos: '#4b96f3', 0.2 -> 'rgba(75,150,243,0.2)'. */
export const alpha = (hex, a) => (/^#[0-9a-f]{6}$/i.test(hex) ? `rgba(${[1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(',')},${a})` : hex);
const still = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const GRID = 'rgba(255,255,255,0.04)';      // the grid recedes; the zero line is one step stronger
const BASE = 'rgba(255,255,255,0.08)';

/** n colours along the ordinal blue ramp, dark to light. */
export function ramp(n) {
  const r = theme().ramp.map(h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)));
  if (n <= 1) return [theme().ramp[3]];
  return Array.from({ length: n }, (_, i) => {
    const p = (i / (n - 1)) * (r.length - 1), a = Math.floor(p), b = Math.min(r.length - 1, a + 1), f = p - a;
    return '#' + [0, 1, 2].map(k => Math.round(r[a][k] + (r[b][k] - r[a][k]) * f).toString(16).padStart(2, '0')).join('');
  });
}

const mctx = document.createElement('canvas').getContext('2d');
/** The ordinal ramp as a continuous scale, t in 0..1 (heatmap cells). */
export function rampAt(t) {
  const r = theme().ramp.map(h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)));
  const p = Math.max(0, Math.min(1, t)) * (r.length - 1), a = Math.floor(p), b = Math.min(r.length - 1, a + 1), f = p - a;
  return '#' + [0, 1, 2].map(k => Math.round(r[a][k] + (r[b][k] - r[a][k]) * f).toString(16).padStart(2, '0')).join('');
}

export function textWidth(text, font) { mctx.font = font; return mctx.measureText(text).width; }

export { scaleOf };

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lastOf = arr => { for (let i = arr.length - 1; i >= 0; i--) if (arr[i] != null) return i; return -1; };
const isPhone = () => window.matchMedia('(max-width: 760px)').matches;

// The chart renderer and its label measurements must use the same font at each width.
// Read the live query on redraw so moving a window between displays updates both.
const wideAxes = globalThis.matchMedia?.('(min-width: 1160px)');
const axisSize = () => wideAxes?.matches ? 12 : 11;
const axisFont = (t, weight = 400) => `${weight} ${axisSize()}px ${t.sans}`;

// ---------- x ticks: ticks.js (a time axis); catTicks below (sampled dates on a category axis) ----------

// Sampled dates on a category axis: every slot may carry its date, thinned to what fits at an even step, and the
// first and last are always named. `ends` says how the first and last labels align ('left', 'right' or centred).
function catTicks(x, plotW, bars, ends, place) {
  const n = x.length, ticks = new Map();
  if (!n) return ticks;
  const font = axisFont(theme()), GAP = 16;
  const w = x.map(p => textWidth(p.tick, font));
  const slot = bars ? plotW / n : plotW / Math.max(1, n - 1);
  const pos = place || (i => (bars ? (i + 0.5) * slot : n > 1 ? i * slot : plotW / 2));
  const span = i => (i === 0 && ends.min === 'left' ? [pos(i), pos(i) + w[i]] : i === n - 1 && ends.max === 'right' ? [pos(i) - w[i], pos(i)] : [pos(i) - w[i] / 2, pos(i) + w[i] / 2]);
  ticks.set(0, x[0].tick);
  if (n === 1) return ticks;
  const end = span(n - 1), step = Math.max(1, Math.ceil((Math.max(...w) + GAP) / slot));
  let prev = span(0);
  for (let i = step; i < n - 1; i += step) {
    const s = span(i);
    if (s[0] >= prev[1] + GAP && s[1] + GAP <= end[0]) { ticks.set(i, x[i].tick); prev = s; }
  }
  ticks.set(n - 1, x[n - 1].tick);
  return ticks;
}

// The watermark: the site's address in the page face at its regular weight, with the tracking of the name in the rail
// (base.css .lk), upright, white on a clear canvas at the screen's density, one per type size, kept once its face is
// in. No mark. The owner's calls on 3 Dec 2026, over four rounds: faint, below and right of the plot's centre, not in
// italics, not bold, and between the first size (up to 30 px, "촌스러워") and the second (12 to 15 px, too small).
// 4 Dec 2026, on 8%: "i need the watermark to be just a bit more apparent. right now i can't really see it": 12%.
// The same day, on 12%: "it needs to be more apparent - i like blockworks watermark touch" (their mark sits large in
// the plot's lower right, a grey that reads over bars and background alike): a 28th of the plot's width, 18 to 30 px,
// medium weight, 24%, further down and right. On that: "bit smaller and weaker. id tune down strength to around 19%":
// a 31st of the width, 16 to 26 px, 19%. Then: "strength dial down to 16%".
const SITE = 'varmonitor.xyz';
const WM = { opacity: 0.16, at: [0.86, 0.82], size: [16, 26], per: 31, weight: 500 };
const stamps = new Map();
function stamp(size) {
  const dpr = window.devicePixelRatio || 1, key = `${size}@${dpr}`;
  if (stamps.has(key)) return stamps.get(key);
  const font = `${WM.weight} ${size}px ${theme().sans}`, track = `${+(-0.015 * size).toFixed(3)}px`;
  mctx.font = font; mctx.letterSpacing = track;
  const tw = mctx.measureText(SITE).width;
  mctx.letterSpacing = '0px';
  const pad = 2, w = Math.ceil(tw) + 2 * pad, h = Math.ceil(size * 1.3) + 2 * pad;
  const cv = document.createElement('canvas');
  cv.width = Math.ceil(w * dpr); cv.height = Math.ceil(h * dpr);
  const c = cv.getContext('2d');
  c.scale(dpr, dpr);
  c.fillStyle = '#fff'; c.font = font; c.letterSpacing = track; c.textAlign = 'left'; c.textBaseline = 'middle';
  c.fillText(SITE, pad, h / 2);
  const st = { cv, w, h };
  if (document.fonts.check(font, SITE)) stamps.set(key, st);
  return st;
}
/** The watermark as an ECharts graphic for a box: below and right of the box's centre, kept inside it. In a plot of
 *  `rows` category rows it takes the gap between two of them, so that no row's rule or bar runs through the word. */
function watermark(x, y, width, height, rows = 0) {
  const st = stamp(Math.max(WM.size[0], Math.min(WM.size[1], Math.round(width / WM.per))));
  const down = rows > 1 ? Math.max(1, Math.min(rows - 1, Math.round(WM.at[1] * rows))) / rows : WM.at[1];
  const cx = x + width * WM.at[0], cy = y + height * down;
  const x0 = Math.round(Math.max(x + 6, Math.min(x + width - st.w - 6, cx - st.w / 2)));
  const y0 = Math.round(Math.max(y + 4, Math.min(y + height - st.h - 4, cy - st.h / 2)));
  // added to what is beneath it, not laid over it: plain white at this strength shows on the dark plot and all but
  // vanishes on a bar, so the bars seemed to cut the word; added, it lightens both by the same amount
  return { type: 'image', silent: true, z: 9, style: { image: st.cv, x: x0, y: y0, width: st.w, height: st.h, opacity: WM.opacity, blend: 'lighter' } };
}

// ---------- option builders ----------
function baseAxisLabel(t) { return { color: t.text3, fontFamily: t.sans, fontSize: axisSize(), fontWeight: 400 }; }

function timeOption(m, W, H, small) {
  const t = theme();
  const n = m.x.length;
  const vis = m.series.filter(s => !s.hidden);
  const bars = vis.filter(s => s.mark === 'bar');
  const hasBars = bars.length > 0;
  const ends = vis.filter(s => s.endLabel);
  const endFont = axisFont(t, 500);
  const lineOnly = (vis.length > 0 && vis.every(s => s.mark === 'line' || s.mark === 'marker')) || (!!m.candles && !vis.length);
  // a line keeps room at the right for the halo round its last point; bars run to the card's text edge
  const endRoom = ends.length ? Math.ceil(Math.max(...ends.map(s => textWidth(s.label, endFont)))) + 16 : hasBars ? 0 : 12;

  // The value axis: three or four round steps, so a plot carries four or five grid lines. A line
  // chart runs from a round value just below its minimum in view to one just above its maximum (a tenth of the span
  // as padding), and takes in zero only when the series cross it; bars and areas always start at zero.
  let yLo = m.yMin, yHi = m.yMax, yStep;
  const fix = v => +v.toPrecision(12);
  if (m.valueAxes) {
    yLo = m.valueAxes[0].min; yHi = m.valueAxes[0].max; yStep = fix((yHi - yLo) / 4);
  } else if (yLo === undefined && yHi === undefined) {
    let lo = Infinity, hi = -Infinity;
    if (m.stacked) {
      m.x.forEach((_, i) => {
        let p = 0, q = 0;
        vis.forEach(s => { const v = s.mark === 'marker' ? 0 : s.draw[i] || 0; if (v > 0) p += v; else q += v; });
        lo = Math.min(lo, q); hi = Math.max(hi, p);
      });
      vis.filter(s => s.mark === 'marker').forEach(s => s.draw.forEach(v => { if (v != null) { lo = Math.min(lo, v); hi = Math.max(hi, v); } }));
    } else vis.forEach(s => s.draw.forEach(v => { if (v != null) { lo = Math.min(lo, v); hi = Math.max(hi, v); } }));
    if (m.candles) { m.candles.l.forEach(v => { if (v != null) lo = Math.min(lo, v); }); m.candles.h.forEach(v => { if (v != null) hi = Math.max(hi, v); }); }
    if (Number.isFinite(lo)) {
      let a, b;
      if (lineOnly) {
        // a flat series gets a band of a tenth of its level either side
        const flat = hi === lo, span = hi - lo;
        a = flat ? lo - (Math.abs(lo) * 0.1 || 1) : lo - span * 0.1; b = flat ? hi + (Math.abs(hi) * 0.1 || 1) : hi + span * 0.1;
        if (lo >= 0 && a < 0) a = 0;
        if (hi <= 0 && b > 0) b = 0;
      } else { a = Math.min(0, lo); b = Math.max(0, hi); if (a === b) b = a + 1; }
      const sc = scaleOf(a, b);
      yLo = sc.lo; yHi = sc.hi; yStep = sc.step;
      if (lo >= 0 && yLo < 0) yLo = 0;
    }
  } else if (yLo !== undefined && yHi !== undefined) {
    // a fixed axis (shares of a whole, 0 to 100%): the round step that divides it into four parts or fewer (quarters)
    yStep = niceSteps(yHi - yLo).map(x => x.v).find(s => Math.abs((yHi - yLo) / s - Math.round((yHi - yLo) / s)) < 1e-9 && (yHi - yLo) / s <= 4 + 1e-9);
  }
  // each tick in its natural form; the labels sit flush with the card's text edge
  const yFmt = axisFmt(m.unit, yLo ?? 0, yHi ?? 1, yStep, { abs: m.absAxis });
  const yTicks = yStep ? Array.from({ length: Math.round((yHi - yLo) / yStep) + 1 }, (_, k) => fix(yLo + k * yStep)) : [];
  const tickFont = axisFont(t);
  const labW = Math.ceil(Math.max(24, ...yTicks.map(v => textWidth(yFmt(v), tickFont))));
  // Measure both sides before placing date labels. Only the first scale draws
  // the grid, and either side can stand alone when a legend item is isolated.
  const scales = m.valueAxes?.map(({ position, color, min, max }, index) => {
    const interval = fix((max - min) / 4);
    const formatter = axisFmt(m.unit, min, max, interval);
    const widths = [0, 1, 2, 3, 4].map(i => textWidth(formatter(min + i * interval), tickFont));
    return {
      type: 'value', position, min, max, interval, splitNumber: 4,
      axisLine: { show: false }, axisTick: { show: false },
      splitLine: { show: index === 0, lineStyle: { color: GRID, width: 1 } },
      axisLabel: { ...baseAxisLabel(t), color: colorOf(color), align: position,
        margin: Math.ceil(Math.max(...widths)) + (W < 360 ? 8 : 12), formatter },
    };
  });
  const left = scales ? scales.find(a => a.position === 'left')?.axisLabel.margin ?? 12 : labW + 12;
  const right = scales?.find(a => a.position === 'right')?.axisLabel.margin ?? endRoom;
  const plotW = Math.max(40, W - left - right);
  const band = plotW / n;
  // first and last x labels: a bar chart centres them under their bars when there is room; a line chart, or a
  // category axis whose slots are narrower than a label, aligns them to the plot's edges
  const tickW = m.cat ? Math.max(...m.x.map(p => textWidth(p.tick, tickFont))) : 0;
  // a time axis centres every label under its tick (xTicks keeps them inside the card); a category axis of sampled
  // dates aligns its first and last to the plot's edges when its slots are narrower than a label
  const alignMin = m.cat ? (hasBars && band >= tickW ? null : 'left') : null;
  const alignMax = m.cat ? (ends.length || (hasBars && band >= tickW) ? null : 'right') : null;
  const geo = {
    plotW, room: { left, right },
    place: i => (hasBars || m.pane ? (i + 0.5) * band : n > 1 ? i * plotW / (n - 1) : plotW / 2),
    measure: text => textWidth(text, tickFont),
  };
  // two to four labels on a small card, up to eight on a wide one
  const maxTicks = plotW < 150 ? 1 : clamp(Math.floor(plotW / (small ? 64 : 84)), 2, plotW < 420 ? 4 : 8);
  const ticks = m.positionAxis ? null : m.cat ? catTicks(m.x, plotW, hasBars, { min: alignMin, max: alignMax }) : xTicks(m.x, m.grain, maxTicks, m.range, geo);

  // bar geometry: capped width, a gap between neighbours, and a 1px separator of the card's colour between stacked
  // segments
  const stackedBars = bars.length > 1 && !m.paired;
  const ring = stackedBars && band >= 6 ? 1 : 0;
  const gap = ring ? 0 : band >= 6 ? 2 : band >= 3 ? 1 : 0;
  // every bar caps at 24px; paired bars stand side by side, two to a slot. Only the data end is rounded, 2px.
  const barW = m.payerRows && m.paired && bars.length>0 ? clamp(band * .36,2,23) : m.paired ? clamp((band - 8) / bars.length - 2, 1, 20) : clamp(band - gap, 0.5, 24);
  const rad = Math.min(2, barW / 4);
  const outerPos = new Array(n).fill(-1), outerNeg = new Array(n).fill(-1);
  bars.forEach((s, si) => s.draw.forEach((v, i) => { if (v > 0) outerPos[i] = si; else if (v < 0) outerNeg[i] = si; }));

  // Stacked areas are stacked here, not by the library: its stacking drops to zero across missing days.
  // Each band is a 10% wash polygon between its own top and bottom, with the top edge drawn as a 2px line.
  const tops = new Map(), bands = [];
  const posAcc = new Array(n).fill(0), negAcc = new Array(n).fill(0);
  vis.filter(s => s.mark === 'area' && s.stack).forEach(s => {
    const top = [], bot = [];
    s.draw.forEach((v, i) => {
      if (v == null) { top.push(null); bot.push(null); return; }
      const acc = v >= 0 ? posAcc : negAcc;
      bot.push(acc[i]); acc[i] += v; top.push(acc[i]);
    });
    tops.set(s, top);
    const at = top.map((v, i) => (v == null ? -1 : i)).filter(i => i >= 0);
    if (at.length < 2) return;
    bands.push({
      type: 'custom', silent: true, z: 2, clip: true, id: s.id + ':band', name: s.label + ' band', data: [[at[0], 0]],
      renderItem(params, api) {
        const pts = [];
        at.forEach((i, k) => {
          if (k && s.step) pts.push(api.coord([i, top[at[k - 1]]]));
          pts.push(api.coord([i, top[i]]));
        });
        for (let k = at.length - 1; k >= 0; k--) {
          const i = at[k];
          pts.push(api.coord([i, bot[i]]));
          if (k && s.step) pts.push(api.coord([i, bot[at[k - 1]]]));
        }
        return { type: 'polygon', silent: true, shape: { points: pts }, style: { fill: colorOf(s.color), opacity: s.wash ?? 0.1 } };
      },
    });
  });

  // a single line (or a single area) gets a brand gradient beneath it, fading to nothing at the foot of the plot
  const lone = vis.filter(x => (x.mark === 'line' || x.mark === 'area') && !tops.has(x));
  const wash = lone.length === 1 && !hasBars && (!lone[0].gappy || lone[0].draw.every(Number.isFinite)) && !lone[0].dim && !m.stacked ? lone[0] : null;
  const gradient = (c, a) => ({ type: 'linear', x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: alpha(c, a) }, { offset: 1, color: alpha(c, 0) }] });
  // the primary line (the one line of a chart, or Omni among its peers) is the accent: 2px, blue to cyan, a soft glow
  const primary = x => x.mark === 'line' && (!x.gappy || x === wash) && !x.dim && (x === wash || x.strong);
  const accentLine = { type: 'linear', x: 0, y: 0, x2: 1, y2: 0, colorStops: [{ offset: 0, color: t.brand }, { offset: 1, color: t.cyan }] };
  const series = vis.map(s => {
    const color = colorOf(s.color);
    const common = { id: s.id, name: s.label, silent: true, z: s.dim ? 2 : 3, cursor: 'default' };
    if (s.yAxisIndex != null) common.yAxisIndex = s.yAxisIndex;
    if (s.mark === 'bar') {
      const si = bars.indexOf(s);
      // a bar is lit from above: a lighter top running to its own colour at the base; the latest bar is lit brighter
      const lit = (c, k) => ({ type: 'linear', x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: lighten(c, k * 0.36) }, { offset: 1, color: lighten(c, k * 0.04) }] });
      const lastI = lastOf(s.draw);
      return {
        ...common, type: 'bar', stack: m.paired ? `bar${si}` : 'bars', stackStrategy: 'samesign', barWidth: barW, barGap: m.payerRows&&m.paired?'19%':m.paired ? '12%' : undefined, barMinHeight: 0,
        itemStyle: { color: lit(color, 0.2), opacity: s.opacity ?? 1, borderColor: t.card, borderWidth: ring },
        emphasis: { itemStyle: { color: lit(color, 0.4) } },
        data: s.draw.map((v, i) => (v == null ? null : {
          value: v,
          itemStyle: {
            ...(!m.payerRows && i === lastI && s.id !== 'notsplit' && s.id !== 'volumeGap' ? { color: lit(color, 0.42) } : {}),
            // `bySign`: above zero in the up colour, below in the down (net buy volume, spec 42)
            ...(s.bySign ? { color: lit(v >= 0 ? t.up : t.down, i === lastI ? 0.42 : 0.2) } : {}),
            borderRadius: m.paired ? (v >= 0 ? [rad, rad, 0, 0] : [0, 0, rad, rad]) : outerPos[i] === si ? [rad, rad, 0, 0] : outerNeg[i] === si ? [0, 0, rad, rad] : 0,
          },
        })),
      };
    }
    if (s.mark === 'marker') {
      return {
        ...common, type: 'scatter', z: 5, symbol: 'circle', symbolSize: 9,
        itemStyle: { color: t.card, borderColor: color, borderWidth: 2, opacity: 1 },
        emphasis: { scale: false },
        data: s.draw,
      };
    }
    // in a stack the lower band's edge is drawn last, so a zero-height band above never hides it
    const banded = tops.has(s), area = s.mark === 'area' && !banded;
    return {
      ...common, type: 'line', z: s.dim ? 2 : area ? 3 : banded ? 4 + (vis.length - vis.indexOf(s)) : 4, connectNulls: !s.breaks, step: s.step ? 'end' : undefined,
      // a series drawn along a path between readings marks only the readings (all of them while they are few,
      // otherwise only one that stands alone between two gaps)
      showSymbol: !!s.gappy || !!s.path, showAllSymbol: true, symbol: 'circle',
      symbolSize: s.path ? (_, p) => { const i = p.dataIndex; return s.draw[i] != null && (s.gappy || (s.path[i - 1] == null && s.path[i + 1] == null)) ? 7 : 0; } : s.gappy ? 7 : 8,
      lineStyle: primary(s)
        ? { color: s.color === 'blue' ? accentLine : color, width: 2, cap: 'round', join: 'round', opacity: s.faint ? 0.5 : 1, shadowBlur: 5, shadowColor: alpha(color, 0.23) }
        : { color, width: m.payerRows&&!m.iso ? 1.65 : s.dim ? 1.5 : 2, cap: 'round', join: 'round', opacity: s.faint ? 0.5 : 1 },
      itemStyle: { color, borderColor: t.card, borderWidth: s.gappy ? 1.5 : 2, opacity: s.faint ? 0.5 : 1 },
      areaStyle: s === wash ? { color: gradient(color, s.faint ? 0.1 : 0.225), origin: 'start' } : area ? { color, opacity: s.wash ?? 0.1 } : undefined,
      emphasis: { scale: false, lineStyle: { width: primary(s) ? 2.5 : s.dim ? 1.5 : 2 }, areaStyle: s === wash ? { color: gradient(color, s.faint ? 0.1 : 0.225), origin: 'start' } : area ? { color, opacity: s.wash ?? 0.1 } : undefined },
      data: m.positionAxis ? s.draw.flatMap((value, i) => value == null && !s.breaks ? [] : [[m.x[i].position, value]]) : banded ? tops.get(s) : s.path || s.draw,
    };
  });
  series.unshift(...bands);
  // event labels take a second row when two rules sit too close for one
  const evx = (m.events || []).map(e => e.index * band).sort((a, b) => a - b);
  const evRows = evx.some((x, i) => i && x - evx[i - 1] < 96) ? 2 : 1;
  m.evRows = evRows;

  if (m.candles) {
    // candles in place of the line: the up colour where a candle closes above its open, the down colour below
    series.push({
      id: 'candles', name: 'Candles', type: 'candlestick', silent: true, z: 4, barMaxWidth: 12,
      itemStyle: { color: t.up, color0: t.down, borderColor: t.up, borderColor0: t.down, borderWidth: 1 },
      data: m.x.map((_, i) => (m.candles.c[i] == null ? '-' : [m.candles.o[i], m.candles.c[i], m.candles.l[i], m.candles.h[i]])),
    });
  }
  const top = 8 + (m.unitLabel ? 16 : 0) + (m.events && m.events.length ? 14 * evRows : 0);
  const xAxis = {
    type: 'category', data: m.x.map(p => p.key), boundaryGap: hasBars || !!m.pane,
    axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false },
    axisLabel: {
      // every position answers with text of full height (a figure space where there is no tick): the library
      // sizes the room beneath the plot from a sample of positions, and must not find them all empty
      ...baseAxisLabel(t), margin: 10, interval: i => ticks.has(i), formatter: (_, i) => ticks.get(i) || '\u2007',
      // sampled dates are spaced here, and their first and last labels are never dropped
      // xTicks has already spaced a time axis's labels, so none is hidden by the library's own guess
      hideOverlap: false, alignMinLabel: alignMin, alignMaxLabel: alignMax,
    },
  };
  const yAxis = {
    type: 'value', splitNumber: 4, min: yLo, max: yHi, interval: yStep,
    axisLine: { show: false }, axisTick: { show: false },
    splitLine: { lineStyle: { color: GRID, width: 1, type: 'solid' } },
    // left-aligned at the card's text edge; the plot starts 12px past the widest label
    axisLabel: { ...baseAxisLabel(t), align: 'left', margin: labW + 12, formatter: yFmt },
  };
  if (m.pane) {
    // A pane of bars beneath the plot, on the same time axis (the volume of each interval under the price): a fifth of
    // the height, its own scale from zero to a round top that is its one label, the dates under it. A two-sided pane
    // (`series`, one of them `neg`: the Holders chart's joined and left) is a third of the height, on a scale as deep
    // below its zero as above it, each side's round top its label.
    const two = Array.isArray(m.pane.series) && m.pane.series.length > 0;
    const paneH = two ? clamp(Math.round(H * 0.32), 64, 120) : clamp(Math.round(H * 0.22), 44, 88);
    const vals = two ? m.pane.series.flatMap(s => s.values).filter(v => v != null) : m.pane.values.filter(v => v != null);
    const sc = scaleOf(0, Math.max(1, ...vals.map(Math.abs))), pFmt = axisFmt(m.pane.unit, 0, sc.hi, sc.hi), lo = two ? -sc.hi : 0;
    const bw = clamp(band - (band >= 6 ? 2 : band >= 3 ? 1 : 0), 0.5, 24), rad = Math.min(2, band / 4);
    const shade = c => ({ type: 'linear', x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: lighten(c, 0.2) }, { offset: 1, color: lighten(c, 0.05) }] });
    if (two) {
      m.pane.series.forEach(s => series.push({
        id: 'pane-' + s.id, name: s.label, type: 'bar', silent: true, z: 3, xAxisIndex: 1, yAxisIndex: 1, stack: 'pane', barWidth: bw,
        itemStyle: { color: colorOf(s.color), opacity: 0.85 },
        data: s.values.map(v => (v == null ? null : { value: s.neg ? -v : v, itemStyle: { borderRadius: s.neg ? [0, 0, rad, rad] : [rad, rad, 0, 0] } })),
      }));
    } else {
      series.push({
        id: 'pane', name: m.pane.label, type: 'bar', silent: true, z: 3, xAxisIndex: 1, yAxisIndex: 1, barWidth: bw,
        itemStyle: { color: shade(colorOf('grey')), opacity: 0.85 }, data: m.pane.values.map(v => (v == null ? null : { value: v, itemStyle: { borderRadius: [rad, rad, 0, 0] } })),
      });
    }
    m.paneTop = sc.hi;
    return {
      backgroundColor: 'transparent', textStyle: { fontFamily: t.sans },
      grid: [{ left: labW + 12, right, top, bottom: 24 + paneH + 36, containLabel: false }, { left: labW + 12, right, height: paneH, bottom: 24, containLabel: false }],
      xAxis: [{ ...xAxis, axisLabel: { ...xAxis.axisLabel, show: false } }, { ...xAxis, gridIndex: 1 }],
      yAxis: [yAxis, { type: 'value', gridIndex: 1, min: lo, max: sc.hi, interval: sc.hi, axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: GRID, width: 1, type: 'solid' } }, axisLabel: { ...baseAxisLabel(t), align: 'left', margin: labW + 12, formatter: v => (v ? pFmt(Math.abs(v)) : '') } }],
      series,
    };
  }

  return {
    backgroundColor: 'transparent',
    textStyle: { fontFamily: t.sans },
    // the plot starts 12px past the widest tick label, which sits at the card's text edge; the dates take 24px beneath
    grid: { left, right, top, bottom: 24, containLabel: false },
    xAxis: m.positionAxis ? {
      type: 'value', min: 0, max: m.x.at(-1).position || 1, splitNumber: maxTicks,
      axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false },
      axisLabel: { show: false },
    } : xAxis,
    yAxis: scales ?? yAxis,
    series,
  };
}

function hbarOption(m, W) {
  const t = theme();
  const font = `500 12px ${t.sans}`, vfont = `500 12px ${t.mono}`;
  const labW = Math.ceil(Math.max(...m.cats.map(c => textWidth(c, font)))) + 20;
  // a second value per category (values2) draws as a second, lighter bar under the same label
  const two = Array.isArray(m.values2), all = two ? m.values.concat(m.values2) : m.values;
  const f = v => fmt(v, m.unit, m.sign ? { sign: true } : {});
  const valW = Math.ceil(Math.max(...all.map(v => textWidth(f(v), vfont)))) + 14;
  // values below zero run left of a zero line, with their figure at the left tip
  const lo = Math.min(0, ...all.map(v => v || 0)), pad = lo < 0 ? valW : 0;
  // a figure at the end of each row (`tail`), in a column of its own right of the bars' figures
  const tailW = m.tail ? Math.ceil(Math.max(textWidth(m.tail.title, font), ...m.tail.labels.map(x => textWidth(x, font)))) + 16 : 0;
  // a reference value (1.0x, parity) is marked by a dashed rule, and the axis always reaches it
  const refMax = m.ref != null ? Math.max(m.ref * 1.08, ...all.map(v => v || 0)) : m.max;
  const bars = (vals, k) => ({
    type: 'bar', silent: true, barWidth: 12, barGap: '25%', name: two ? m.names[k] : m.name,
    data: vals.map((v, i) => ({
      value: v,
      itemStyle: { color: m.colors[i], opacity: k ? 0.5 : 1, borderRadius: v < 0 ? [2, 0, 0, 2] : [0, 2, 2, 0] },
      label: { position: v < 0 ? 'left' : 'right' },
    })),
    emphasis: { disabled: true },
    label: { show: true, position: 'right', distance: 8, color: t.text, fontFamily: t.mono, fontSize: 12, fontWeight: 500, formatter: p => f(p.value) },
    markLine: !k && m.ref != null ? {
      silent: true, symbol: 'none', animation: false,
      label: { show: true, position: 'start', formatter: fmt(m.ref, 'times'), color: t.text3, fontFamily: t.sans, fontSize: axisSize(), distance: 4 },
      lineStyle: { color: t.text3, width: 1, type: [3, 3], opacity: 0.8 }, data: [{ xAxis: m.ref }],
    } : !k && lo < 0 ? { silent: true, symbol: 'none', animation: false, label: { show: false }, lineStyle: { color: t.lineStrong, width: 1, type: 'solid' }, data: [{ xAxis: 0 }] } : undefined,
  });
  return {
    backgroundColor: 'transparent', textStyle: { fontFamily: t.sans },
    grid: { left: labW + pad, right: valW + tailW, top: m.unitLabel || m.ref != null || m.tail ? 20 : 6, bottom: 6, containLabel: false },
    yAxis: [{
      type: 'category', inverse: true, data: m.cats, axisLine: { show: false }, axisTick: { show: false },
      axisLabel: { color: t.text2, fontFamily: t.sans, fontSize: 12, fontWeight: 500, align: 'left', margin: labW + pad },
    }].concat(m.tail ? [{
      type: 'category', inverse: true, position: 'right', offset: valW, data: m.tail.labels, axisLine: { show: false }, axisTick: { show: false },
      axisLabel: { color: t.text, fontFamily: t.sans, fontSize: 12, fontWeight: 500, align: 'right', margin: tailW },
    }] : []),
    xAxis: { type: 'value', show: false, min: lo < 0 ? lo : 0, max: refMax },
    series: two ? [bars(m.values, 0), bars(m.values2, 1)] : [bars(m.values, 0)],
  };
}

// A logarithmic value axis for the dot plot (`axis: { kind: 'log' }`): round ticks 1, 2 and 5 in each decade, as far as
// the data reaches; the plot draws log10 of each value and its own grid lines and labels (overlays).
const LOG_TICKS = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000];
function logRange(values) {
  const pos = values.filter(v => v != null && v > 0);
  if (!pos.length) return { lo: 1, hi: 10, ticks: [1, 2, 5, 10] };
  const a = Math.min(...pos), b = Math.max(...pos);
  const lo = [...LOG_TICKS].reverse().find(x => x <= a) ?? LOG_TICKS[0];
  let hi = LOG_TICKS.find(x => x >= b) ?? LOG_TICKS[LOG_TICKS.length - 1];
  if (hi <= lo) hi = LOG_TICKS[LOG_TICKS.indexOf(lo) + 1] || lo * 2;
  return { lo, hi, ticks: LOG_TICKS.filter(x => x >= lo && x <= hi) };
}

function dotsOption(m, W) {
  const t = theme();
  const font = `500 12px ${t.sans}`;
  const labW = Math.ceil(Math.max(...m.cats.map(c => textWidth(c, font)))) + 20;
  const all = m.series.flatMap(s => s.values);
  const ax = m.axis || {};
  // log: the plot draws log10 of each value (a value at or below the lowest tick sits on it); clip: a linear axis over
  // the given range, with outward triangles for off-scale values. Tooltips read the original series.
  let sc, toX = v => v;
  if (ax.kind === 'log') {
    const r = logRange(all);
    m.logTicks = r.ticks;
    sc = { lo: Math.log10(r.lo), hi: Math.log10(r.hi), step: null };
    toX = v => Math.log10(Math.max(v, r.lo));
  } else if (ax.kind === 'clip') {
    sc = scaleOf(ax.lo, ax.hi);
    toX = v => Math.max(sc.lo, Math.min(sc.hi, v));
  } else {
    const hi = Math.max(0, ...all.map(v => v || 0)), lo = Math.min(0, ...all.map(v => v || 0));
    // the value axis: three or four round steps
    sc = scaleOf(lo, Math.max(hi, lo + 1e-9));
  }
  const xFmt = ax.kind === 'log' ? v => fmt(10 ** v, m.unit, { axis: true }) : axisFmt(m.unit, sc.lo, sc.hi, sc.step);
  const tickR = Math.ceil(textWidth(xFmt(sc.hi), axisFont(t)) / 2) + 8;
  // Keep x exact. Separate adjacent markers only where their circles would overlap at this width.
  const px = (W - labW - tickR) / (sc.hi - sc.lo);
  const offsets = m.cats.map((_, i) => {
    const visible = m.series.filter(s => {
      const v = s.values[i];
      return v != null && (ax.kind !== 'clip' || (v >= sc.lo && v <= sc.hi));
    }).sort((a, b) => a.values[i] - b.values[i]);
    const dy = new Map();
    for (let a = 0, b; a < visible.length; a = b) {
      b = a + 1;
      while (b < visible.length && (toX(visible[b].values[i]) - toX(visible[b - 1].values[i])) * px < 11) b++;
      for (let j = a; j < b; j++) dy.set(visible[j], (j - (a + b - 1) / 2) * 11);
    }
    return dy;
  });
  function point(v, i, series) {
    if (v == null) return null;
    const value = [toX(v), i];
    const dy = offsets[i].get(series);
    if (dy) return { value, symbolOffset: [0, dy] };
    if (ax.kind !== 'clip' || (v >= sc.lo && v <= sc.hi)) return value;

    // Keep coincident venues distinct, including when a third rate lies right on the axis limit.
    const left = v < sc.lo;
    const outside = m.series.filter(s => s.values[i] != null && (left ? s.values[i] < sc.lo : s.values[i] > sc.hi));
    const offset = (outside.indexOf(series) - (outside.length - 1) / 2) * 10;
    return {
      value, symbol: 'triangle', symbolSize: 9, symbolRotate: left ? 90 : -90,
      symbolOffset: [left ? -10 : 10, offset], itemStyle: { borderWidth: 1 },
    };
  }
  const dot = (s, z) => ({
    type: 'scatter', name: s.label, silent: true, z, symbol: 'circle', symbolSize: 11, symbolOffset: [0, 0],
    itemStyle: { color: colorOf(s.color), borderColor: t.card, borderWidth: 2, opacity: 1 },
    emphasis: { scale: false },
    data: s.values.map((v, i) => point(v, i, s)),
  });
  return {
    backgroundColor: 'transparent', textStyle: { fontFamily: t.sans },
    // a unit label, when the model carries one, sits above the first row (what the dots measure, at which size)
    grid: { left: labW, right: tickR, top: m.unitLabel ? 22 : 8, bottom: 24, containLabel: false },
    yAxis: {
      type: 'category', inverse: true, data: m.cats, axisLine: { show: false }, axisTick: { show: false },
      axisLabel: { color: t.text2, fontFamily: t.sans, fontSize: 12, fontWeight: 500, align: 'left', margin: labW },
      splitLine: { show: false }, triggerEvent: !!m.onRow,
    },
    xAxis: ax.kind === 'log' ? {
      // the ticks, grid lines and labels of a log axis are drawn by overlays (round 1, 2, 5 values, not powers alone)
      type: 'value', min: sc.lo, max: sc.hi, axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false }, axisLabel: { show: false },
    } : {
      type: 'value', min: sc.lo, max: sc.hi, interval: sc.step,
      axisLine: { show: false }, axisTick: { show: false },
      splitLine: { lineStyle: { color: GRID, width: 1, type: 'solid' } },
      axisLabel: { ...baseAxisLabel(t), margin: 12, hideOverlap: true, formatter: xFmt },
    },
    series: [
      {
        // the hairline runs from the cheapest venue to the dearest on each row
        type: 'custom', silent: true, z: 2, name: 'link',
        data: m.cats.map((_, i) => {
          const v = m.series.map(s => s.values[i]).filter(x => x != null).map(toX);
          return v.length > 1 ? [Math.min(...v), Math.max(...v), i] : [null, null, i];
        }),
        renderItem(params, api) {
          const a = api.value(0), b = api.value(1);
          if (a == null || b == null || Number.isNaN(a) || Number.isNaN(b)) return null;
          const p1 = api.coord([a, api.value(2)]), p2 = api.coord([b, api.value(2)]);
          return { type: 'line', shape: { x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1] }, style: { stroke: 'rgba(255,255,255,0.18)', lineWidth: 1 } };
        },
      },
      // the first series (Omni) is drawn last, on top
      ...m.series.map((s, k) => dot(s, 3 + m.series.length - k)),
    ],
  };
}

// Horizontal waterfall: totals as full bars from zero, deductions as floating bars that take one total down
// to the next, parts of the last total beneath it. The value sits at each bar's end; hairlines carry the level.
function waterfallLayout(W, solo) {
  const slim = W < 560, compact = W < 380;
  const fontSize = compact ? 11 : W >= 800 && wideAxes?.matches ? 13 : 12;
  const labW = compact ? 90 : slim ? 124 : 151;
  if (solo) return { slim, compact, fontSize, labW, valW: compact ? 65 : 95, centres: [W - 1, 0, W - 1] };
  // The phone layout keeps the current value and change. The tooltip retains the prior value.
  const valW = compact ? 126 : slim ? 160 : W < 750 ? 252 : 290;
  const centres = compact ? [W - 67, 0, W - 1] : slim ? [W - 82, 0, W - 1]
    : W < 750 ? [W - 171, W - 85, W - 1] : [W - 194, W - 98, W - 1];
  return { slim, compact, fontSize, labW, valW, centres };
}
function waterfallOption(m, W) {
  const t = theme();
  const { slim, compact, fontSize, labW, valW, centres } = waterfallLayout(W, m.solo);
  const vfont = `500 ${fontSize}px ${t.mono}`;
  const lo = Math.min(0, ...m.bars.map(b => Math.min(b.x0, b.x1))), hi = Math.max(0, ...m.bars.map(b => Math.max(b.x0, b.x1)));
  return {
    backgroundColor: 'transparent', textStyle: { fontFamily: t.sans },
    grid: { left: labW, right: valW, top: m.unitLabel ? 20 : 6, bottom: 6, containLabel: false },
    yAxis: {
      type: 'category', inverse: true, data: m.cats, axisLine: { show: false }, axisTick: { show: false },
      axisLabel: { color: t.text2, fontFamily: t.sans, fontSize, fontWeight: 500, lineHeight:14, formatter:x=>compact?x.replace("making costs","making\ncosts").replace("Protocol Treasury","Protocol\nTreasury"):x, align: 'left', margin: labW },
    },
    xAxis: { type: 'value', show: false, min: lo, max: hi },
    series: [{
      type: 'custom', silent: true, name: m.name, data: m.bars.map((b, i) => [b.x0, b.x1, i]),
      renderItem(params, api) {
        const i = api.value(2), b = m.bars[i];
        const p0 = api.coord([b.x0, i]), p1 = api.coord([b.x1, i]);
        const left = Math.min(p0[0], p1[0]), w = Math.max(1, Math.abs(p1[0] - p0[0])), y = p0[1], hgt = 12, r = Math.min(2, w / 2);
        const kids = [{
          type: 'rect', shape: { x: left, y: y - hgt / 2, width: w, height: hgt, r: b.x1 < 0 && b.x0 === 0 ? [r, 0, 0, r] : b.x0 === 0 ? [0, r, r, 0] : [r, r, r, r] },
          style: { fill: b.color },
        }];
        const label=(col,txt,shade)=>kids.push({type:'text',x:centres[col],y:y-Math.max(12, fontSize)/2,style:{text:txt,fill:shade,font:vfont,align:'right'}});
        label(0,b.text,t.text);
        if(!slim&&!m.solo)label(1,b.prev,t.text2);
        if(!m.solo)label(2,b.diff?.label||'—',!b.diff||!b.diff.v||b.cost?t.text2:b.diff.v>0?t.up:t.down);
        // a hairline carries this row's level down to the next row
        if (b.link != null && i < m.bars.length - 1) {
          const x = Math.round(api.coord([b.link, i])[0]) + 0.5, y2 = api.coord([b.link, i + 1])[1];
          kids.push({ type: 'line', shape: { x1: x, y1: y + hgt / 2 + 2, x2: x, y2: y2 - hgt / 2 - 2 }, style: { stroke: t.lineStrong, lineWidth: 1 } });
        }
        return { type: 'group', children: kids };
      },
    }],
  };
}

function lighten(hex, f) {
  const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  return '#' + c.map(v => Math.round(v + (255 - v) * f).toString(16).padStart(2, '0')).join('');
}

// ---------- the library ----------
// Apache ECharts 5.6.0, the official minified build from the npm package (dist/echarts.min.js), vendored; Apache-2.0.
// At 1 MB it is kept off the first frame: the page draws its figures and the plot boxes at their final size, then
// loads it (loadCharts), and charts made before it arrived draw into their boxes, one per task (drawCharts).
let lib = null, drawn = false, asked = null;
const waiting = new Set();
export function loadCharts() {
  if (!lib) {
    lib = window.echarts ? Promise.resolve() : new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = `${ROOT}vendor/echarts.min.js`;
      s.onload = () => resolve();
      s.onerror = () => { lib = null; s.remove(); reject(new Error('vendor/echarts.min.js did not load')); };
      document.head.append(s);
    });
  }
  return lib;
}
const nextTask = () => new Promise(r => { const ch = new MessageChannel(); ch.port1.onmessage = () => r(); ch.port2.postMessage(0); });
/** Load the library if it is not in yet (and wait for `before`, the faces), then draw every chart that was waiting
 *  for it, yielding between charts. */
/** The shell's call once the first screen is up: the library loads now if a chart is waiting for it, else with the
 *  first chart a page makes (Research Library and Data make none, so they never download it: audit E06). */
export function chartsWhenNeeded(before) {
  if (drawn || waiting.size) return drawCharts(before);
  asked = before || Promise.resolve();
  return Promise.resolve();
}
export async function drawCharts(before) {
  asked = null;
  await Promise.all([loadCharts(), before]);
  drawn = true;    // from here a new chart draws at once
  while (waiting.size) {
    const c = waiting.values().next().value;
    waiting.delete(c);
    c.init();
    if (waiting.size) await nextTask();
  }
}

// ---------- the inspector (inspect.js): what a click opens, and the marker at the date its panel is open on ----------
// a time chart's bar or point, and the period a waterfall shows, on a card that says what its click opens (the catalog's
// `drill`, card.js `pick`): a card with nothing more to say about a date than its own figure is not clickable
const pickable = m => !!m && m.pick === true && (m.type === 'time' || m.execution || (m.type === 'waterfall' && !!m.period));
let marked = null;
/** Mark a day or a half-hourly reading on every time chart on the page (null clears it); a chart drawn later keeps it. */
export function markAt(key) {
  if ((key || null) === marked) return;
  marked = key || null;
  live.forEach(c => { if (c.ec && c.model) c.overlays(); });
}

// ---------- chart instance ----------
const live = new Set();
const ro = new ResizeObserver(entries => {
  for (const e of entries) { const c = e.target.__chart; if (c) c.onResize(); }
});
// A plot's marks draw in once, when it first comes into view (lines from the left, bars up from zero); a plot drawn
// out of view waits here, already complete, and replays its entrance when a quarter of it is seen.
const io = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
  for (const e of entries) { const c = e.target.__chart; if (c && e.isIntersecting) c.enter(); }
}, { threshold: 0.25 }) : null;

export class Chart {
  constructor(host, opts = {}) {
    this.host = host;
    this.small = !!opts.small;
    this.onHover = opts.onHover || null;
    this.cv = el('div', 'plot-canvas');
    this.cv.tabIndex = 0;
    this.cv.setAttribute('role', 'img');
    if (opts.label) this.cv.setAttribute('aria-label', opts.label);
    this.xh = el('div', 'xhair');
    this.tip = el('div', 'tip');
    this.tip.setAttribute('role', 'status');
    host.replaceChildren(this.cv, this.xh, this.tip);
    host.__chart = this;
    this.ec = null;
    this.idx = -1;
    this.w = host.clientWidth; this.h = host.clientHeight;
    this.cv.addEventListener('keydown', e => this.key(e));
    this.cv.addEventListener('focus', () => { if (this.cv.matches(':focus-visible')) this.focusLast(); });
    this.cv.addEventListener('blur', () => this.leave());
    ro.observe(host);
    live.add(this);
    if (drawn) this.init();
    else {
      waiting.add(this);
      // the first chart on a page that had none when the first screen came up (a link followed in place from Research
      // Library or Data) loads the library
      if (asked) drawCharts(asked).catch(() => { /* the plots stay empty; figures and tables still read */ });
    }
  }

  // the ECharts instance, made once the library is in; a model set before then is drawn now
  init() {
    if (this.ec || this.dead) return;
    this.ec = echarts.init(this.cv, null, { renderer: 'canvas' });
    const zr = this.ec.getZr();
    zr.on('mousemove', e => { if (this.model && this.model.type === 'treemap' && !e.target) this.hide(); else this.pointer(e.offsetX, e.offsetY); });
    zr.on('globalout', () => this.leave());
    // a treemap answers by the rectangle under the pointer, and a click opens what it stands for
    this.ec.on('mousemove', p => { if (this.model && this.model.type === 'treemap') this.treeHover(p); });
    this.ec.on('click', p => { const it = p.data && p.data.item; if (it && this.model && this.model.onPick) this.model.onPick(it); });
    // a dot plot whose rows open a page (`onRow`): its row label is the link
    this.ec.on('click', p => {
      const m = this.model;
      if (!m?.onRow || p.componentType !== 'yAxis') return;
      // On touchscreens ECharts can expand a market label's hit area over a funding marker.
      if (m.axis?.kind === 'clip' && p.event.offsetX >= this.rect().x - 16) return;
      m.onRow(m.cats.indexOf(p.value));
    });
    // a click on the plot opens the next level (`vm:pick`, which app.js hands to inspect.js)
    zr.on('click', e => this.pick(this.under(e.offsetX, e.offsetY)));
    if (this.model) this.render(this.model, true);
  }

  static hideAll(except) { live.forEach(c => { if (c !== except) c.hide(); }); }

  render(model, instant, replay) {
    this.model = model;
    if (!this.ec) return;
    this.hide();
    this.w = this.host.clientWidth; this.h = this.host.clientHeight;
    if (this.ec.getWidth() !== this.w || this.ec.getHeight() !== this.h) this.ec.resize();
    const build = model.type === 'hbar' ? hbarOption : model.type === 'dots' ? dotsOption : model.type === 'waterfall' ? waterfallOption : model.type === 'treemap' ? model.optionOf : timeOption;
    const option = build(model, this.w, this.h, this.small);
    const t = theme(), calm = still();
    // the entrance: now, if the plot is in view on its first draw (or comes into view: replay); otherwise drawn at once
    let entering = !!replay;
    if (!this.entered && !replay) {
      if (calm) this.entered = true;
      else if (this.inView()) { this.entered = true; entering = true; }
      else if (io) io.observe(this.host);
      else this.entered = true;
    }
    Object.assign(option, {
      animation: !calm && (entering || !!this.entered), animationThreshold: 4000,
      animationDuration: entering ? t.slow : 0, animationEasing: t.ease,
      // a data change eases over the middle duration; a resize redraws at once
      animationDurationUpdate: instant ? 0 : t.mid, animationEasingUpdate: t.ease,
    });
    if (entering) this.ec.clear();
    this.ec.setOption(option, true);
    this.overlays(entering);
  }

  /** In view and shown: inside the window, on a page that is up, in a card no longer held back. */
  inView() {
    const r = this.host.getBoundingClientRect();
    if (!r.width || r.bottom <= 0 || r.top >= window.innerHeight) return false;
    return document.documentElement.classList.contains('is-shown') && !this.host.closest('.is-held, [hidden]');
  }

  /** Seen for the first time: replay the entrance (a card still held back is waited for, a little while). */
  enter(tries = 0) {
    if (this.entered || this.dead || !this.ec || !this.model) return;
    if (!this.inView()) { if (tries < 40) setTimeout(() => this.enter(tries + 1), 120); return; }
    this.entered = true;
    if (io) io.unobserve(this.host);
    this.render(this.model, true, true);
  }

  onResize() {
    if (!this.ec) return;
    const w = this.host.clientWidth, h = this.host.clientHeight;
    if (w === this.w && h === this.h) return;
    this.ec.resize();
    if (this.model && w > 0) this.render(this.model, true);
  }

  rect() {
    if (!this.ec || (this.model && this.model.type === 'treemap')) return null;
    const g = this.ec.getModel().getComponent('grid');
    const r = g && g.coordinateSystem.getRect();
    // a plot with a pane beneath (volume under the price) answers the pointer over both
    const p = this.model && this.model.pane ? this.ec.getModel().getComponent('grid', 1) : null;
    if (!r || !p) return r;
    const q = p.coordinateSystem.getRect();
    return { x: r.x, y: r.y, width: r.width, height: q.y + q.height - r.y };
  }
  /** A live line's last point pulses once, briefly (a ring that grows and fades); not under reduced motion. */
  pulse() {
    const m = this.model;
    if (!m || m.type !== 'time' || still() || !this.ec) return;
    const s = m.series.find(x => !x.hidden && x.mark === 'line' && !x.dim);
    if (!s) return;
    let i = s.draw.length - 1;
    while (i >= 0 && s.draw[i] == null) i--;
    if (i < 0) return;
    const [cx, cy] = [this.xPixel(i), this.ec.convertToPixel({ yAxisIndex: s.yAxisIndex ?? 0 }, s.draw[i])];
    const ring = el('span', 'pulse');
    ring.style.left = `${cx}px`; ring.style.top = `${cy}px`;
    this.host.append(ring);
    ring.animate([{ transform: 'translate(-50%, -50%) scale(0.6)', opacity: 0.7 }, { transform: 'translate(-50%, -50%) scale(2.6)', opacity: 0 }],
      { duration: 700, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }).onfinish = () => ring.remove();
  }

  /** The main plot alone, without a pane beneath. */
  plotRect() {
    const g = this.ec && this.ec.getModel().getComponent('grid');
    return g && g.coordinateSystem.getRect();
  }

  // Zero line, event rules and line-end labels are drawn after layout, from real pixel positions.
  overlays(entering) {
    const m = this.model, t = theme(), r = this.rect();
    if (m && m.type === 'treemap') {
      // a map's watermark sits in its largest tile, whose label is at the top left: anywhere else it lands on labels
      const big = this.leaves().reduce((a, l) => (l.box && (!a || l.box.width * l.box.height > a.width * a.height) ? l.box : a), null);
      // the drill-down panel's map (a bare chart, about 300 px high) always carries it, so a screenshot of a panel says
      // where it is from: in its largest tile where the word fits there, else across the plot
      const fits = big && (this.bare ? big.width >= 130 && big.height >= 34 : big.width >= 220 && big.height >= 110);
      const box = fits ? big : this.bare ? { x: 0, y: 0, width: this.ec.getWidth(), height: this.ec.getHeight() } : null;
      this.ec.setOption({ graphic: box ? [watermark(box.x, box.y, box.width, box.height)] : [] }, { replaceMerge: ['graphic'] }); return;
    }
    const g = [];
    // what is drawn at a series' end fades in as the marks arrive there
    const late = entering ? { enterFrom: { style: { opacity: 0 } }, enterAnimation: { duration: t.mid, delay: t.slow * 0.8, easing: 'cubicOut' } } : {};
    if (m && m.type === 'dots' && r && m.logTicks) {
      // a log axis: a label for every tick that has room, powers of ten first, then 5s, then 2s; a grid line under each
      const font = axisFont(t), at = v => this.ec.convertToPixel({ xAxisIndex: 0 }, Math.log10(v));
      const rank = v => { const d = v / 10 ** Math.floor(Math.log10(v) + 1e-9); return Math.abs(d - 1) < 1e-6 ? 0 : Math.abs(d - 5) < 1e-6 ? 1 : 2; };
      const kept = [];
      [...m.logTicks].sort((a, b) => rank(a) - rank(b) || a - b).forEach(v => {
        const x = at(v), w = textWidth(fmt(v, m.unit, { axis: true }), font), box = [x - w / 2 - 6, x + w / 2 + 6];
        if (kept.every(k => box[1] < k.box[0] || box[0] > k.box[1])) kept.push({ v, x, box });
      });
      kept.forEach(k => {
        const x = Math.round(k.x) + 0.5;
        g.push({ type: 'line', silent: true, z: 0, shape: { x1: x, y1: r.y, x2: x, y2: r.y + r.height }, style: { stroke: GRID, lineWidth: 1 } });
        g.push({ type: 'text', silent: true, z: 1, x: k.x, y: r.y + r.height + 12, style: { text: fmt(k.v, m.unit, { axis: true }), fill: t.text3, font, textAlign: 'center' } });
      });
    }
    if (m && m.type === 'dots' && r && m.missing) {
      // a market without matched quotes in the range keeps its row, with a quiet note in place of the dots
      m.cats.forEach((_, i) => {
        if (m.rowOk[i]) return;
        const y = this.ec.convertToPixel({ yAxisIndex: 0 }, i);
        g.push({ type: 'text', silent: true, z: 3, x: r.x + 2, y: y - 6, style: { text: m.missing, fill: t.text3, font: `400 12px ${t.sans}` } });
      });
    }
    // a cross-section says which date it shows, where a bar chart says what one bar is
    if(m?.type==='waterfall' && this.ec){
      const { slim, fontSize, centres } = waterfallLayout(this.ec.getWidth(), m.solo);
      const text=(x,align,txt)=>g.push({type:'text',silent:true,z:1,x,y:1,style:{text:txt,fill:t.text3,font:`400 ${fontSize - 1}px ${t.sans}`,align}});
      text(0,'left',slim?m.mobileSpan:m.unitLabel);
      m.headers.forEach((v,i)=>{if(i!==1||!slim)text(centres[i],'right',slim?v.replace(/ [()].*/, ''):v)});
    }
    if (m && (m.type === 'hbar' || m.type === 'dots') && m.unitLabel) g.push({ type: 'text', silent: true, z: 1, x: 0, y: 1, style: { text: m.unitLabel, fill: t.text3, font: axisFont(t) } });
    // the heading of a bar chart's end column (`tail`), right-aligned over it
    if (m && m.type === 'hbar' && m.tail && this.ec) g.push({ type: 'text', silent: true, z: 1, x: this.ec.getWidth(), y: 1, style: { text: m.tail.title, fill: t.text3, font: axisFont(t), align: 'right' } });
    // The watermark: the site's address, inside the plot and over the series, so the marks do not cut it into
    // pieces. On every plot wide enough to carry it, on the page and in an exported image, so a screenshot or a
    // download says where the chart is from.
    const wr = m && m.pane ? this.plotRect() : r;
    if (m && wr && wr.width >= 220 && wr.height >= 110) g.push(watermark(wr.x, wr.y, wr.width, wr.height, m.type !== 'time' && m.cats ? m.cats.length : 0));
    // the drill-down panel's bars (bare charts) carry it whatever their size, diverging ones too, across the chart's
    // width, so a screenshot of a panel says where it is from
    else if (m && r && this.bare && m.type === 'hbar') g.push(watermark(0, r.y, this.ec.getWidth(), r.height, m.cats ? m.cats.length : 0));
    if (!m || m.type !== 'time' || !r) { this.ec.setOption({ graphic: g }, { replaceMerge: ['graphic'] }); return; }
    if (m.pane) {
      const q = this.ec.getModel().getComponent('grid', 1).coordinateSystem.getRect();
      // the pane says what one bar is, at the plot's left edge in the gap above it, clear of both axes' labels
      g.push({ type: 'text', silent: true, z: 1, x: q.x, y: q.y - 19, style: { text: m.pane.label, fill: t.text3, font: axisFont(t) } });
    }
    // bars say what one bar is: a small unit label at the top-left of the plot
    if (m.unitLabel) g.push({ type: 'text', silent: true, z: 1, x: 0, y: 1, style: { text: m.unitLabel, fill: t.text3, font: axisFont(t) } });
    const px = i => this.xPixel(i);
    const py = (v, s) => this.ec.convertToPixel({ yAxisIndex: s?.yAxisIndex ?? 0 }, v);
    const vis = m.series.filter(s => !s.hidden);
    // Keep last week's revenue (100%) readable when a spike pushes it between
    // regular ticks. A short tick belongs to this axis only, never across both.
    m.valueAxes?.forEach(({ position, reference, min, max, color }, yAxisIndex) => {
      if (position !== 'right' || !(min < reference && reference < max)) return;
      const tick = 4 * (reference - min) / (max - min);
      if (Math.abs(tick - Math.round(tick)) * r.height / 4 < 16) return;
      const y = py(reference, { yAxisIndex }), x = r.x + r.width, fill = colorOf(color);
      g.push({ type: 'line', silent: true, shape: { x1: x - 4, x2: x + 2, y1: y, y2: y }, style: { stroke: fill } },
        { type: 'text', silent: true, x: this.w, y, style: { text: fmt(reference, m.unit, { axis: true }),
          fill, font: axisFont(t), textAlign: 'right', textVerticalAlign: 'middle' } });
    });
    if (m.positionAxis) {
      const ends = { min: 'left', max: 'right' }, last = m.x.length - 1;
      const ticks = catTicks(m.x, r.width, false, ends, i => px(i) - r.x);
      ticks.forEach((text, i) => g.push({ type: 'text', silent: true, z: 1, x: px(i), y: r.y + r.height + 10,
        style: { text, fill: t.text3, font: axisFont(t), textAlign: i === 0 ? 'left' : i === last ? 'right' : 'center' } }));
    }

    // the zero line reads one step stronger than the grid: over the grid's own line where zero is the foot of
    // the axis, and as a rule of its own where the series cross it
    const ext = this.ec.getModel().getComponent('yAxis').axis.scale.getExtent();
    if (ext[0] <= 0 && ext[1] >= 0) {
      const y = Math.round(py(0)) + 0.5, crosses = vis.some(s => s.draw.some(v => v < 0));
      g.push({ type: 'line', silent: true, z: 1, shape: { x1: r.x, y1: y, x2: r.x + r.width, y2: y }, style: { stroke: crosses ? t.lineStrong : BASE, lineWidth: 1 } });
    }

    // a line ends in a dot in the series colour, ringed by the card; a single line also sets it in a soft halo
    const ending = vis.filter(s => s.mark === 'line' && !s.gappy && !s.dim);
    ending.forEach(s => {
      let i = s.draw.length - 1;
      while (i >= 0 && s.draw[i] == null) i--;
      if (i < 1) return;
      // the primary line ends in the accent's cyan, where its gradient arrives
      const c = s.color === 'blue' && (ending.length === 1 || s.strong) ? t.cyan : colorOf(s.color), cx = px(i), cy = py(s.draw[i], s), op = s.faint ? 0.5 : 1;
      if (ending.length === 1) g.push({ type: 'circle', silent: true, z: 6, shape: { cx, cy, r: 9 }, style: { fill: alpha(c, 0.16 * op) }, ...late });
      g.push({ type: 'circle', silent: true, z: 7, shape: { cx, cy, r: 4 }, style: { fill: c, stroke: t.card, lineWidth: 2, opacity: op }, ...late });
    });

    if (m.events && m.events.length) {
      const font = axisFont(t, 500);
      const evs = m.events.map(e => ({ ...e, x: Math.round(px(e.index)) + 0.5, w: textWidth(e.label, font) })).sort((a, b) => a.x - b.x);
      // a label sits beside the top of its rule: to the right if it fits, else to the left, else one row up
      const rows = Array.from({ length: m.evRows || 1 }, () => []);
      const free = (row, a, b) => a >= 0 && b <= this.w && row.every(([x0, x1]) => b + 6 <= x0 || a >= x1 + 6);
      evs.forEach(e => {
        let placed = null;
        for (let k = 0; k < rows.length && !placed; k++) {
          const others = evs.filter(o => o !== e).map(o => o.x);
          const clear = (a, b) => k > 0 || others.every(x => x < a - 3 || x > b + 3);
          if (free(rows[k], e.x + 5, e.x + 5 + e.w) && clear(e.x + 5, e.x + 5 + e.w)) placed = { k, left: true, span: [e.x + 5, e.x + 5 + e.w] };
          else if (free(rows[k], e.x - 5 - e.w, e.x - 5) && clear(e.x - 5 - e.w, e.x - 5)) placed = { k, left: false, span: [e.x - 5 - e.w, e.x - 5] };
        }
        const up = placed ? placed.k * 14 : 0;
        g.push({ type: 'line', silent: true, z: 1, shape: { x1: e.x, y1: r.y - 6 - up, x2: e.x, y2: r.y + r.height }, style: { stroke: 'rgba(255,255,255,0.12)', lineWidth: 1 } });
        if (!placed) return;
        rows[placed.k].push(placed.span);
        g.push({ type: 'text', silent: true, z: 1, x: placed.left ? e.x + 5 : e.x - 5, y: r.y - 18 - up, style: { text: e.label, fill: t.text3, font, textAlign: placed.left ? 'left' : 'right' } });
      });
    }

    const ends = vis.filter(s => s.endLabel);
    if (ends.length) {
      const font = axisFont(t, 500);
      const items = ends.map(s => {
        let i = s.draw.length - 1;
        while (i >= 0 && s.draw[i] == null) i--;
        if (i < 0) return null;
        return { s, x: px(i), y: py(s.draw[i], s) };
      }).filter(Boolean).sort((a, b) => a.y - b.y);
      const H = 14, top = r.y + 2, bottom = r.y + r.height - 2;
      items.forEach((it, i) => { it.ly = i ? Math.max(it.y, items[i - 1].ly + H) : Math.max(top, it.y); });
      for (let i = items.length - 1; i >= 0; i--) {
        const max = i === items.length - 1 ? bottom : items[i + 1].ly - H;
        if (items[i].ly > max) items[i].ly = max;
      }
      items.forEach(o => {
        const x0 = Math.max(o.x, r.x + r.width);
        if (Math.abs(o.ly - o.y) > 3) {
          g.push({ type: 'polyline', silent: true, z: 1, shape: { points: [[x0 + 3, o.y], [x0 + 8, o.ly], [x0 + 10, o.ly]] }, style: { stroke: 'rgba(255,255,255,0.18)', lineWidth: 1, fill: 'none' } });
        }
        g.push({ type: 'text', silent: true, z: 6, x: x0 + (Math.abs(o.ly - o.y) > 3 ? 12 : 8), y: o.ly - 6, style: { text: o.s.label, fill: o.s.strong ? t.text : t.text2, font: o.s.strong ? axisFont(t, 600) : font } });
      });
    }
    // the inspector's marker (markAt): a thin solid rule in the axis labels' colour at the date its panel is open on;
    // never in an exported image
    const mk = marked && !this.bare ? slotOf(m.x, marked) : -1;
    if (mk >= 0) { const x = Math.round(px(mk)) + 0.5; g.push({ type: 'line', silent: true, z: 8, shape: { x1: x, y1: r.y, x2: x, y2: r.y + r.height }, style: { stroke: t.text3, lineWidth: 1 } }); }
    this.ec.setOption({ graphic: g }, { replaceMerge: ['graphic'] });
  }

  // ----- hover layer -----
  count() { const m = this.model; return !m ? 0 : m.type === 'time' ? m.x.length : m.type === 'treemap' ? this.leaves().length : m.cats.length; }

  /** A treemap's leaves in drawing order, with their rectangles. */
  leaves() {
    const out = [];
    const series = this.ec && this.ec.getModel().getSeriesByIndex(0);
    const tree = series && series.getData && series.getData().tree;
    // a node's layout is measured from its parent's corner: `box` is the same rectangle measured from the canvas's
    if (tree) tree.eachNode(n => {
      if (n.children.length || !n.getModel().option.item) return;
      const layout = n.getLayout();
      let box = null;
      if (layout) { box = { x: layout.x, y: layout.y, width: layout.width, height: layout.height }; for (let a = n.parentNode; a; a = a.parentNode) { const al = a.getLayout(); if (al) { box.x += al.x; box.y += al.y; } } }
      out.push({ item: n.getModel().option.item, layout, box });
    });
    return out;
  }

  /** The tooltip of a treemap's leaf: under the pointer, or (keyboard) beside its rectangle. */
  treeHover(p) {
    const it = p && p.data && p.data.item;
    if (!it) { this.hide(); return; }
    Chart.hideAll(this);
    this.idx = 0;
    this.tip.replaceChildren(...treeTip(this.model, it));
    const ev = p.event && p.event.event, r = this.cv.getBoundingClientRect();
    const x = ev ? ev.clientX - r.left : 0, y = ev ? ev.clientY - r.top : 0;
    this.placeTip(x, y);
  }

  placeTip(x, y) {
    const tw = this.tip.offsetWidth, th = this.tip.offsetHeight;
    let left = x + 14;
    if (left + tw > this.w) left = x - 14 - tw;
    left = clamp(left, 0, Math.max(0, this.w - tw));
    const top = clamp(y - th / 2, 0, Math.max(0, this.h - th));
    this.tip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    this.tip.style.opacity = '1';
  }

  pointer(x, y) {
    const m = this.model;
    if (!m || !this.ec || m.type === 'treemap') return;
    const raw = m.type === 'time' ? this.ec.convertFromPixel({ xAxisIndex: 0 }, x) : this.ec.convertFromPixel({ yAxisIndex: 0 }, y);
    // the pointer says a click opens something only over the plot
    this.cv.classList.toggle('is-pick', readable(m, this.under(x, y)));
    if (raw == null || Number.isNaN(raw)) return;
    this.setHover(this.observed(this.axisIndex(raw)), x, y, true);
  }

  /** What a click at (x, y) opens: on a time chart's plot, the nearest observation; on a waterfall, the row. -1 elsewhere. */
  under(x, y) {
    const m = this.model, r = this.rect(), time = !!m && m.type === 'time';
    if (!pickable(m) || !r || y < r.y || y > r.y + r.height || (time && (x < r.x || x > r.x + r.width))) return -1;
    const raw = time ? this.ec.convertFromPixel({ xAxisIndex: 0 }, x) : this.ec.convertFromPixel({ yAxisIndex: 0 }, y);
    return raw == null || Number.isNaN(raw) ? -1 : this.observed(this.axisIndex(raw));
  }

  xPixel(i) {
    const m = this.model;
    return this.ec.convertToPixel({ xAxisIndex: 0 }, m.positionAxis ? m.x[i].position : i);
  }

  axisIndex(value) {
    const m = this.model;
    if (!m.positionAxis) return clamp(Math.round(value), 0, this.count() - 1);
    let lo = 0, hi = m.x.length - 1;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (m.x[mid].position <= value) lo = mid;
      else hi = mid;
    }
    return Math.abs(m.x[lo].position - value) <= Math.abs(m.x[hi].position - value) ? lo : hi;
  }

  /** Ask for the next level at index i: `vm:pick` from the plot, with this chart and the index. */
  pick(i) { if (i >= 0) this.host.dispatchEvent(new CustomEvent('vm:pick', { bubbles: true, detail: { chart: this, index: i } })); }

  /** The nearest observation, or the inspected day on charts whose absent readings have a meaning. */
  observed(i, nearest = false) {
    const m = this.model;
    if (m.type !== 'time' || (m.inspectMissing && !nearest)) return i;
    const has = k => m.series.some(s => !s.hidden && s.values[k] != null);
    for (let d = 0; d < m.x.length; d++) {
      if (i - d >= 0 && has(i - d)) return i - d;
      if (i + d < m.x.length && has(i + d)) return i + d;
    }
    return i;
  }

  key(e) {
    const n = this.count();
    if (!n || !this.ec) return;
    const fwd = this.model.type === 'time' || this.model.type === 'treemap' ? 'ArrowRight' : 'ArrowDown', back = this.model.type === 'time' || this.model.type === 'treemap' ? 'ArrowLeft' : 'ArrowUp';
    if (e.key === 'Escape') { this.leave(); return; }
    if (e.key === 'Enter' && pickable(this.model) && this.idx >= 0) { this.pick(this.idx); return; }
    if (e.key === 'Enter' && this.model.type === 'treemap' && this.idx >= 0) { const leaf = this.leaves()[this.idx]; if (leaf && this.model.onPick) this.model.onPick(leaf.item); return; }
    if (e.key === 'Enter' && this.model.onRow && this.idx >= 0) { this.model.onRow(this.idx); return; }
    if (e.key !== fwd && e.key !== back && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const cur = this.idx < 0 ? n - 1 : this.idx;
    let i = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : clamp(cur + (e.key === fwd ? 1 : -1), 0, n - 1);
    if (this.model.type === 'time' && !this.model.inspectMissing) {
      const has = k => this.model.series.some(s => !s.hidden && s.values[k] != null);
      const step = e.key === fwd || e.key === 'Home' ? 1 : -1;
      while (i > 0 && i < n - 1 && !has(i)) i += step;
      if (!has(i)) i = this.observed(i);
    }
    this.setHover(i, null, null, true);
  }

  focusLast() { const n = this.count(); if (n) this.setHover(this.model.type === 'time' ? this.observed(n - 1, true) : 0, null, null, true); }

  leave() { this.cv.classList.remove('is-pick'); this.hide(); if (this.onHover) this.onHover(-1, this); }

  hide() {
    if (this.idx < 0 || !this.ec) return;
    this.idx = -1;
    this.xh.style.opacity = '0';
    this.tip.style.opacity = '0';
    this.ec.dispatchAction({ type: 'downplay' });
  }

  /** Show crosshair and tooltip at index i. Pointer coordinates are optional (keyboard, linked panels). */
  setHover(i, x, y, emit, quiet) {
    if (this.model && this.model.type === 'treemap') {
      const leaf = this.leaves()[i];
      if (!leaf) return;
      if (emit) Chart.hideAll(this);
      this.idx = i;
      this.tip.replaceChildren(...treeTip(this.model, leaf.item));
      const L = leaf.box || {};   // measured from the canvas: the node's own layout is measured from its group
      this.placeTip((L.x || 0) + (L.width || 0) / 2, (L.y || 0) + (L.height || 0) / 2);
      return;
    }
    const m = this.model, r = this.rect();
    if (!m || !r || i < 0 || i >= this.count()) return;
    if (emit) Chart.hideAll(this);
    const hasCue = m.explore && readable(m, i) && (y == null || this.under(x, y) === i);
    const input = hasCue ? (y == null ? 'key' : 'pointer') : '';
    const changed = i !== this.idx || this.cueInput !== input;
    this.cueInput = input;
    this.idx = i;
    const time = m.type === 'time';
    const n = this.count();
    const c = time ? this.xPixel(i) : this.ec.convertToPixel({ yAxisIndex: 0 }, i);
    const xs = this.xh.style;
    if (time) {
      const band = m.series.some(s => !s.hidden && s.mark === 'bar') ? r.width / n : 0;
      xs.left = `${band ? c - band / 2 : Math.round(c)}px`; xs.width = `${band ? band : 1}px`;
      xs.top = `${r.y}px`; xs.height = `${r.height}px`;
      xs.background = band ? 'rgba(255,255,255,0.05)' : 'rgba(255,255,255,0.2)';
    } else {
      const band = r.height / n;
      xs.left = '0px'; xs.width = `${this.w}px`; xs.top = `${c - band / 2}px`; xs.height = `${band}px`;
      xs.background = 'rgba(255,255,255,0.04)';
    }
    xs.opacity = '1';
    if (changed) {
      this.ec.dispatchAction({ type: 'downplay' });
      const idxs = this.ec.getOption().series.map((_, k) => k);
      if (time) this.ec.dispatchAction({ type: 'highlight', seriesIndex: idxs, dataIndex: i });
      if (!quiet) this.tip.replaceChildren(...tipContent(m, i), ...(hasCue ? [cue(m, y == null)] : []));
    }
    if (quiet) { this.tip.style.opacity = '0'; }
    else {
      const tw = this.tip.offsetWidth, th = this.tip.offsetHeight;
      let left, top;
      if (time) {
        left = c + 14;
        if (left + tw > this.w) left = c - 14 - tw;
        left = clamp(left, 0, Math.max(0, this.w - tw));
        top = isPhone() || y == null ? r.y + 4 : clamp(y - th / 2, 0, Math.max(0, this.h - th));
      } else {
        left = clamp((x == null ? r.x + r.width / 2 : x) + 14, 0, Math.max(0, this.w - tw));
        if (x != null && left < x + 14) left = clamp(x - 14 - tw, 0, Math.max(0, this.w - tw));
        top = clamp(c - th / 2, 0, Math.max(0, this.h - th));
      }
      this.tip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
      this.tip.style.opacity = '1';
    }
    if (emit && changed && this.onHover) this.onHover(i, this);
  }

  /** The rendered plot as a canvas, for PNG export: as on the page, watermark included, the inspector's marker left out. */
  snapshot(pixelRatio = 2) {
    return this.ec.getRenderedCanvas({ pixelRatio, backgroundColor: theme().card });
  }

  dispose() {
    this.dead = true;
    ro.unobserve(this.host);
    if (io) io.unobserve(this.host);
    live.delete(this);
    waiting.delete(this);
    this.host.__chart = null;
    if (this.ec) this.ec.dispose();
  }
}

// ---------- tooltip content (textContent only: names are untrusted API strings) ----------
function treeTip(m, it) {
  const rows = el('div', 'tip-rows');
  (m.tip ? m.tip(it) : [[fmt(it.value, m.unit), '']]).forEach(([v, n], k) => rows.append(tipRow(k === 0 ? it.color : null, v, n, '', 'sq')));
  return [el('div', 'tip-d', it.title || it.name), rows];
}

export function cue(m, keyboard) {
  const action = keyboard ? 'Press Enter' : matchMedia('(pointer: coarse)').matches ? 'Tap' : 'Click';
  return el('div', 'detail-cue', action + ' ' + m.explore);
}

function tipRow(color, value, name, cls, kind) {
  const row = el('div', 'tip-row' + (cls ? ' ' + cls : ''));
  const key = el('span', 'tip-key' + (kind ? ' ' + kind : ''));
  if (color) key.style.background = color; else key.style.visibility = 'hidden';
  row.append(key, el('span', 'tip-v', value), el('span', 'tip-n', name));
  return row;
}

function tipContent(m, i) {
  const out = [];
  if (m.type === 'time') {
    out.push(el('div', 'tip-d', m.x[i].label));
    const ev = (m.events || []).filter(e => e.index === i);
    ev.forEach(e => out.push(el('div', 'tip-e', e.label)));
    const rows = el('div', 'tip-rows');
    const vis = m.series.filter(s => !s.hidden && s.values[i] != null);
    if(m.payerRows?.[i]){
      const details=m.payerRows[i],v=(n)=>fmt(n,'usd',{sign:true});
      rows.classList.add('payer-tip');
      const entry=(label,count,amount,kind,s)=>{
        const row=el('div','p-desc '+kind),key=el('i','tip-key '+(s?.mark==='bar'?'sq':''));
        if(s)key.style.background=colorOf(s.color);else key.style.visibility='hidden';
        row.append(key,el('span','tip-n',label),el('span','tip-v',count),el('span','tip-v',amount));
        rows.append(row);
      };
      if(!m.iso||m.iso!=='net')entry('','Wallets','Change','p-head');
      for(const s of vis){
        entry(s.label,'',v(s.values[i]),s.id==='net'?'p-total':'p-main',s);
        for(const [name,amount,n,group] of details)if(group===s.id)
          entry(name,fmt(n,'count'),v(amount),'p-sub');
      }
      return [...out,rows];
    }
    if (m.tierDetails?.[i] && vis.length) {
      rows.classList.add('tier-rows');
      for (const s of vis) {
        const row=el('div','tip-row');
        const key=el('span','tip-key');
        key.style.background=colorOf(s.color);
        const label=el('span','tip-n',s.id==='traders'?'Traders':'Implied revenue');
        row.append(key,label,el('span','tip-v tier-detail',m.tierDetails[i][s.id]),el('span','tip-v',fmt(s.values[i],'pct')));
        rows.append(row);
      }
      return [...out,rows];
    }
    const order = m.stacked ? [...vis].reverse() : vis;
    for (const s of order) {
      if (s.id === 'volumeGap') continue;
      rows.append(tipRow(colorOf(s.color), fmt(s.values[i], s.unit || m.unit), s.label, '', s.mark === 'line' ? '' : s.mark === 'marker' ? 'dot' : 'sq'));
    }
    const gap = vis.find(s => s.id === 'volumeGap');
    if (gap) rows.append(tipRow(null, fmt(gap.values[i], m.unit), gap.label));
    if (!vis.length) rows.append(tipRow(null, '—', m.emptyTip?.(i) || 'No observation'));
    if (m.total && m.total.values[i] != null && vis.length > 1) rows.append(tipRow(null, fmt(m.total.values[i], m.total.unit || m.unit), m.total.label, 'is-total'));
    // figures behind the plotted one (long, short and their difference behind a ratio)
    // a pane's series (`plain`) are rows of their own with their colour, not a total
    (m.tipExtra || []).forEach((x, k) => { if (x.values[i] != null) rows.append(x.plain ? tipRow(x.color ? colorOf(x.color) : null, fmt(x.values[i], x.unit), x.label, '', 'sq') : tipRow(null, fmt(x.values[i], x.unit), x.label, k === 0 ? 'is-total' : '')); });
    out.push(rows);
    return out;
  }
  out.push(el('div', 'tip-d', m.tipTitles ? m.tipTitles[i] : m.cats[i]));
  const rows = el('div', 'tip-rows');
  if (m.type === 'waterfall') {
    rows.append(tipRow(m.bars[i].color, m.bars[i].text, m.name, '', 'sq'));
    if(m.previous)rows.append(tipRow(null,m.bars[i].prev,m.previous));
    if(m.bars[i].diff)rows.append(tipRow(null,m.bars[i].diff.label,m.headers[2]));
  } else if (m.type === 'hbar') {
    rows.append(tipRow(m.colors[i], fmt(m.values[i], m.unit, m.sign ? { sign: true } : {}), m.values2 ? m.names[0] : m.name, '', 'sq'));
    if (m.values2) rows.append(tipRow(m.colors[i], fmt(m.values2[i], m.unit), m.names[1], '', 'sq'));
    (m.extra || []).forEach(x => rows.append(tipRow(null, fmt(x.values[i], x.unit), x.label)));
  } else {
    if (!m.rowOk[i]) rows.append(tipRow(null, '\u2014', m.missing || 'No observation'));
    else m.series.forEach(s => { if (s.values[i] != null) rows.append(tipRow(colorOf(s.color), fmt(s.values[i], m.unit), s.labels ? s.labels[i] : s.label, '', 'dot')); });
    for (const label of m.unavailable?.[i] || []) rows.append(tipRow(null, '—', label));
    (m.extra || []).forEach(x => rows.append(tipRow(null, fmt(x.values[i], x.unit), x.label)));
  }
  out.push(rows);
  return out;
}
