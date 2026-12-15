// The address and what a page needs before it is shown: its files and its faces. boot.js runs this while the
// page's other modules are still loading, so the first page's files start one step earlier; app.js routes by it.
//
// Addresses are paths under the site's root with the segments a page has always had (`/omni/markets/BTC-PERP?range=30d`),
// and the build writes a file for each, so a link carries its own title and preview image. A link from before
// (`/#/omni/markets?range=30d`, in tweets and in the published article) still lands: adopt() turns its route into the
// path in place, before anything is drawn and without a history entry.

import { PAGES, HOME, ROUTE_ALIAS, cardsOf, byId, aliasQuery, own } from './catalog.js';
import { load, peek, scopeFile, previewed, ROOT } from './data.js';

export const pageOf = id => PAGES.find(p => p.id === id);

// the page path of an address under the root, without a trailing index.html
const pathIn = loc => { const p = String(loc.pathname || '/'); return (p.startsWith(ROOT) ? p.slice(ROOT.length) : p.replace(/^\/+/, '')).replace(/(^|\/)index\.html$/, ''); };
/** The old route an address carries, or null: a `#/...` fragment, or any fragment on the front page (every address was
 *  the front page and its fragment before). A fragment on a page's own path is not a route. */
function oldRoute(loc) {
  const hash = String(loc.hash || '');
  return hash.startsWith('#/') || (hash.length > 1 && !pathIn(loc)) ? hash.replace(/^#\/*/, '') : null;
}
/** The route an address names, `<page path>[?<query>]` without the leading slash: an old `#/` route when the address
 *  carries one, else the path under the site's root and its query. */
export function routeOf(loc = location) {
  const old = oldRoute(loc);
  return old !== null ? old : pathIn(loc) + String(loc.search || '');
}
/** The address of a route: the root and the route (`omni/markets?range=30d` gives `/omni/markets?range=30d`). */
export const pathTo = route => ROOT + String(route || '').replace(/^#?\/*/, '');
/** The address in the bar as the shell writes it: path and query. */
export const current = () => location.pathname + location.search;
/** Turn an old `#/` link into the path it names, in place: no new history entry, nothing drawn yet. True when it did. */
export function adopt() {
  if (oldRoute(location) === null) return false;
  history.replaceState(history.state, '', pathTo(routeOf()));
  return true;
}
// a file the site serves rather than a page: data, store copy, images, styles and scripts, and anything with an extension
const FILES = /^(data|store|og|css|js|fonts|vendor|next)\/|\.(json|png|svg|xml|txt|html?|css|m?js|woff2?|ico|gz|csv|pdf)$/i;
/** Whether a link (a URL) is one of the site's own pages, to be followed in place. */
export function isRoute(url) {
  if (url.origin !== location.origin) return false;
  if (oldRoute(url) !== null) return true;
  return url.pathname.startsWith(ROOT) && !FILES.test(url.pathname.slice(ROOT.length));
}

// Following a link in place: the shell registers how (app.js), a module that only knows an address calls navigate().
let follow = null;
export const onNavigate = fn => { follow = fn; };
export function navigate(href, state = null) { if (follow) follow(href, state); else location.assign(href); }

/** A stylesheet a page needs beyond the three in index.html, appended once; resolves when it has loaded (or failed). */
const sheets = new Map();
export function stylesheet(href) {
  if (!sheets.has(href)) {
    sheets.set(href, new Promise(resolve => {
      const link = document.createElement('link');
      link.rel = 'stylesheet'; link.href = ROOT + href;
      link.onload = link.onerror = () => resolve();
      document.head.append(link);
    }));
  }
  return sheets.get(href);
}

/** `/<page id>[/<key>]?<params>` (or an old `#/<page id>...`) as { tab, sub, params, target }. */
export function parse(raw = routeOf()) {
  const [p, query = ''] = String(raw).split('?');
  const params = new URLSearchParams(query);
  let path = p.replace(/\/+$/, '');
  try { path = decodeURIComponent(path); } catch { /* keep the raw path */ }
  // presets carried by an old card id or an old route (`#/omni/tradfi` is Markets with asset=tradfi); the link's own params win
  const preset = q => new URLSearchParams(q).forEach((v, k) => { if (!params.has(k)) params.set(k, v); });
  if (params.get('card') === 'ac.weekly_retention' && params.get('view') === 'cohorts') {
    params.set('card', 'ac.trader_cohorts');
    params.delete('view');
  }
  if (params.get('card') === 'ac.size_cohorts' && (!params.has('measure') || params.get('measure') === 'weekly')) {
    params.set('card', 'rt.compare');
    params.delete('measure');
  }
  if (params.get('card') === 'ac.size_cohorts') {
    params.set('card','rt.trend');
    params.set('view','fixed');
  }
  // a card link always lands on the card's own page, whatever route it was written for
  const target = byId(params.get('card') || '');
  if (target) { preset(aliasQuery(params.get('card'))); return { tab: target.tab, sub: '', params, target }; }
  const first = path.split('/')[0];
  // an unknown name is unknown, whatever JavaScript's objects inherit (`/constructor` opens the front page)
  const alias = own(ROUTE_ALIAS, path) || (!PAGES.some(x => path === x.id || path.startsWith(x.id + '/')) && own(ROUTE_ALIAS, first) ? own(ROUTE_ALIAS, first) + path.slice(first.length) : null);
  if (alias) { const [p2, q2 = ''] = alias.split('?'); path = p2; preset(q2); }
  // the longest page id that prefixes the path; the rest is the sub-page key
  const page = PAGES.filter(x => path === x.id || path.startsWith(x.id + '/')).sort((a, b) => b.id.length - a.id.length)[0] || pageOf(HOME);
  let key = page.sub && path.length > page.id.length ? path.slice(page.id.length + 1) : '';
  if (!key && page.sub === 'market' && params.get('m')) key = params.get('m'); // links from the first version
  return { tab: page.id, sub: /^[A-Za-z0-9._-]{1,80}$/.test(key) ? key : '', params, target: null };
}

// The faces: Geist sets the page (the lockup's name included), Geist Mono its tables and the charts' figures.
// A page is shown once the faces its text uses are in, so no line reflows once it is visible: Geist is preloaded, a
// page with a table starts Geist Mono beside its files, and the charts draw once both are in. A face that has not
// arrived within 3 seconds is given up on.
// The family names are read from the tokens (--sans, --mono), so a change of face there is followed here.
const family = (name, fallback) => (getComputedStyle(document.documentElement).getPropertyValue(name).split(',')[0] || '').trim() || fallback;
const SANS = family('--sans', 'Inter'), MONO = family('--mono', '"Geist Mono"');
export const FACES = {
  sans: [`400 11px ${SANS}`, `500 12px ${SANS}`, `600 14px ${SANS}`],
  mono: [`400 11px ${MONO}`, `500 12px ${MONO}`],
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

// the filter values and the scope key a link to this page names (the page's defaults where it names none, or a value the
// filter does not offer: nothing is asked for under a name before it is checked)
const filterValue = (x, v) => (x.options.some(o => o[0] === v) ? v : x.options[0][0]);
function filtersIn(page, params) {
  const f = Object.fromEntries((page.filters || []).map(x => [x.key, filterValue(x, params.get(x.key))]));
  return { f, scope: (page.filters || []).map(x => f[x.key]).join('.') };
}
// the state a page with two states is expected in, for the order of loading only: its file's word once it has arrived,
// and until then live only where a preview build serves its own file (the shell decides on the file itself)
function expected(page) {
  const s = (page.phaseFrom ? pageOf(page.phaseFrom) : page).state, f = s && peek(s.file);
  if (!s) return null;
  if (f === undefined) return previewed(s.file) ? 'live' : 'before';
  const v = f ? s.live.split('.').reduce((o, k) => (o == null ? undefined : o[k]), f) : null;
  return v != null && v !== false ? 'live' : 'before';
}
// the cards such a link shows
function shownOf(page, params) {
  const { f, scope } = filtersIn(page, params), state = expected(page);
  return cardsOf(page.id).filter(e => (!e.state || e.state === state) && (!e.only || Object.entries(e.only).every(([k, v]) => (k === 'scope' ? scope === v : f[k] === v))));
}

/** Start loading what a page's first screen needs, all at once: the files its cards read and its faces (the rest
 *  of the page loads once that is on screen). Returns the faces' promise. */
export function prefetch({ tab, sub, params }) {
  const page = pageOf(tab);
  let set = FACES.sans;
  if (page && sub && page.sub === 'market') { load(`market/${sub}`); load('market_cost/index'); }
  if (page && !sub && !page.kind) {
    const lead = firstScreen(shownOf(page, params)), { scope } = filtersIn(page, params);
    if (page.few) load(scopeFile(page.few.file, scope));
    if (page.state) load(page.state.file);
    lead.flatMap(e => filesOf(e, scope)).forEach(f => load(f));
    if (hasTable(lead)) set = set.concat(FACES.mono);
  }
  return faces(set);
}
