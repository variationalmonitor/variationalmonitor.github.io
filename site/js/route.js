// The hash route and what a page needs before it is shown: its files and its faces. boot.js runs this while the
// page's other modules are still loading, so the first page's files start one step earlier; app.js routes by it.

import { PAGES, HOME, ROUTE_ALIAS, cardsOf, byId, aliasQuery } from './catalog.js';
import { load, scopeFile } from './data.js';

export const pageOf = id => PAGES.find(p => p.id === id);

/** A stylesheet a page needs beyond the three in index.html, appended once; resolves when it has loaded (or failed). */
const sheets = new Map();
export function stylesheet(href) {
  if (!sheets.has(href)) {
    sheets.set(href, new Promise(resolve => {
      const link = document.createElement('link');
      link.rel = 'stylesheet'; link.href = href;
      link.onload = link.onerror = () => resolve();
      document.head.append(link);
    }));
  }
  return sheets.get(href);
}

/** `#/<page id>[/<key>]?<params>` as { tab, sub, params, target }. */
export function parse() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [p, query = ''] = raw.split('?');
  const params = new URLSearchParams(query);
  let path = p.replace(/\/+$/, '');
  try { path = decodeURIComponent(path); } catch { /* keep the raw path */ }
  // presets carried by an old card id or an old route (`#/omni/tradfi` is Markets with asset=tradfi); the link's own params win
  const preset = q => new URLSearchParams(q).forEach((v, k) => { if (!params.has(k)) params.set(k, v); });
  // a card link always lands on the card's own page, whatever route it was written for
  const target = byId(params.get('card') || '');
  if (target) { preset(aliasQuery(params.get('card'))); return { tab: target.tab, sub: '', params, target }; }
  const first = path.split('/')[0];
  const alias = ROUTE_ALIAS[path] || (!PAGES.some(x => path === x.id || path.startsWith(x.id + '/')) && ROUTE_ALIAS[first] ? ROUTE_ALIAS[first] + path.slice(first.length) : null);
  if (alias) { const [p2, q2 = ''] = alias.split('?'); path = p2; preset(q2); }
  // the longest page id that prefixes the path; the rest is the sub-page key
  const page = PAGES.filter(x => path === x.id || path.startsWith(x.id + '/')).sort((a, b) => b.id.length - a.id.length)[0] || pageOf(HOME);
  let key = page.sub && path.length > page.id.length ? path.slice(page.id.length + 1) : '';
  if (!key && page.sub === 'market' && params.get('m')) key = params.get('m'); // links from the first version
  return { tab: page.id, sub: /^[A-Za-z0-9._-]{1,80}$/.test(key) ? key : '', params, target: null };
}

// The faces: Inter sets the page, Geist Mono its tables and the charts' figures, Zalando Sans Expanded the wordmark.
// A page is shown once the faces its text uses are in, so no line reflows once it is visible: Inter is preloaded, a
// page with a table starts Geist Mono beside its files, the wordmark's face follows the first page, and the charts
// draw once all three are in. A face that has not arrived within 3 seconds is given up on.
// The family names are read from the tokens (--sans, --mono), so a change of face there is followed here.
const family = (name, fallback) => (getComputedStyle(document.documentElement).getPropertyValue(name).split(',')[0] || '').trim() || fallback;
const SANS = family('--sans', 'Inter'), MONO = family('--mono', '"Geist Mono"');
export const FACES = {
  sans: [`400 11px ${SANS}`, `500 12px ${SANS}`, `600 14px ${SANS}`],
  mono: [`400 11px ${MONO}`, `500 12px ${MONO}`],
  mark: ['600 16px "Zalando Sans Expanded"', '400 16px "Zalando Sans Expanded"'],
};
export const faces = (list, ...more) => Promise.race([
  Promise.all(list.map(f => document.fonts.load(f)).concat(more)).catch(() => {}),
  new Promise(r => setTimeout(r, 3000)),
]);
const TABLE_FORMS = ['table', 'statement', 'heatmap', 'rows'];
/** Whether any of these cards sets a table (Geist Mono). */
export const hasTable = entries => entries.some(e => e && TABLE_FORMS.includes(e.form));
/** The files a card reads; a scoped card reads its scope's own file. */
export const filesOf = (e, scope) => (e ? [e.scoped ? scopeFile(e.file, scope) : e.file, e.headline && e.headline.denFile].filter(Boolean) : []);

// Which of a page's cards fill the first screen: the grid's rows laid out by span (as base.css narrows them) with an
// estimated height per card, down to the bottom of the window. Only the order of loading follows it: those cards'
// files first, the rest once they are on screen. What is shown when is decided on the real layout (app.js).
export function firstScreen(entries, w = window.innerWidth, h = window.innerHeight) {
  const phone = w <= 760;
  // base.css: below 1280 a quarter is a half; below 1180 a two-thirds card is full and a third a half; below 1000
  // halves and thirds are full
  const span = ({ span: s }) => (s === 3 ? (w < 1280 ? 6 : 3) : s === 8 ? (w <= 1180 ? 12 : 8)
    : s === 4 ? (w <= 1000 ? 12 : w <= 1180 ? 6 : 4) : s === 6 ? (w <= 1000 ? 12 : 6) : s);
  const plot = e => (e.height === 'sm' ? 180 : phone ? 240 : e.height === 'xs' || e.span === 4 ? 220 : e.span === 12 ? 340 : 280);
  const tall = e => (e.form === 'stat' ? 110 : e.form === 'table' ? 800 : TABLE_FORMS.includes(e.form) ? 420 : plot(e) + 150);
  const out = [];
  let y = phone ? 200 : 130, x = 0, row = 0;
  for (const e of entries) {
    const s = span(e);
    if (x + s > 12) { y += row + 16; x = 0; row = 0; }
    if (y >= h) break;
    out.push(e); x += s; row = Math.max(row, tall(e) / (e.rows === 2 ? 2 : 1));
  }
  return out;
}

// the filter values and the scope key a link to this page names (the page's defaults where it names none)
function filtersIn(page, params) {
  const f = Object.fromEntries((page.filters || []).map(x => [x.key, params.get(x.key) || x.options[0][0]]));
  return { f, scope: (page.filters || []).map(x => f[x.key]).join('.') };
}
// the cards such a link shows
function shownOf(page, params) {
  const { f, scope } = filtersIn(page, params);
  return cardsOf(page.id).filter(e => !e.only || Object.entries(e.only).every(([k, v]) => (k === 'scope' ? scope === v : f[k] === v)));
}

/** Start loading what a page's first screen needs, all at once: the files its cards read and its faces (the rest
 *  of the page loads once that is on screen). Returns the faces' promise. */
export function prefetch({ tab, sub, params }) {
  const page = pageOf(tab);
  let set = FACES.sans;
  if (page && sub && page.sub === 'market') load(`market/${sub}`);
  else if (tab === HOME) { load('live'); import('./live.js'); }   // the live strip's base and code, on Overview only
  if (page && !sub && !page.kind) {
    const lead = firstScreen(shownOf(page, params)), { scope } = filtersIn(page, params);
    if (page.few) load(scopeFile(page.few.file, scope));
    lead.flatMap(e => filesOf(e, scope)).forEach(f => load(f));
    if (hasTable(lead)) set = set.concat(FACES.mono);
  }
  return faces(set);
}
