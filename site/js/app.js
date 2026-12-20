// Shell: left rail, header strip, router, the global Range, deep links.
// Routes are page ids from the nav config, as paths (`/omni/markets`); a page may open a keyed sub-page
// (`/omni/markets/<TICKER>`). Deep link: ?range=90d&card=<id>&<control>=<value> (a chart of bars over days also
// `interval=d|w|m`). Links are followed in place with the
// History API; an old `#/...` link is turned into its path (route.js adopt).

// first: a rehearsal's secret is taken out of the address before anything reads it (rehearsal.js)
import { REHEARSAL } from './rehearsal.js';
import { NAV, FOOT, HOME, CATALOG, PAGES, cardsOf, pageCard, byId, assertResidency, pageReady, own } from './catalog.js';
import { load, peek, loadScope, peekScope, scopeFile, lastAt, reset, onFixture, hasFixture, previewed, previewStart, forget, ROOT, loadLaunch, loadPublicArm, loadTreasury, pin, unpin, isPinned, relayFor } from './data.js';
import { Card, applyParams, paramsOf } from './card.js';
import { MarketsTable, MarketPage } from './markets.js';
import { LibraryPage } from './research.js';
import { DataPage } from './datasets.js';
import { Chart, chartsWhenNeeded, markAt } from './chart.js';
import { fmtDate, fmtDay, fmtTime, RANGE_DAYS } from './format.js';
import { h, icon, infoPop, closePop } from './ui.js';
import { parse, prefetch, pageOf, faces, FACES, firstScreen, hasTable, filesOf, pathTo, current, adopt, isRoute, routeOf, onNavigate } from './route.js';

const RANGES = [['7d', '7D'], ['30d', '30D'], ['90d', '90D'], ['180d', '180D'], ['ytd', 'YTD'], ['1y', '1Y'], ['all', 'All']];
// a page in its live state may also offer the last 24 hours ($VAR in its first days); no other page shows it
const RANGES_LIVE = [['24h', '24H']].concat(RANGES);
// page kinds that are not card grids, and the sub-pages a page can open
const KINDS = { research: (page) => new LibraryPage(app, page), data: () => new DataPage(app.live && app.live.file && app.live.file.token ? app.live.file.token.chain : null) };
const SUBS = {
  market: (page, key) => new MarketPage(pageCard(page.id, 'market'), app, key),
};

// G.f holds the page-level filters (Markets: asset and instrument); the scope key is their values joined by a dot
const G = { range: '90d', f: {} };
// The pages share one range. A sub-page whose page names a default of its own (a market page opens at 7D)
// keeps a second one, so opening a market does not change the range of the page it was opened from.
const chosen = {};
// A page with two states ($VAR) keeps a range of its own in its live state, with its own options and default.
const pick = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
let publicArm = false;
let armCheck = null;
let armCheckedAt = -Infinity;
const publicVar = page => !previewed(page.state.file) && !rehearsing();
const markedVar = file => file?.public_armed === true || file?.fallback?.launch?.public_armed === true;
function stateOf(page) {
  if (!page || !page.state) return null;
  const f = peek(page.state.file), v = f ? pick(f, page.state.live) : null;
  if (publicVar(page) && (!publicArm || !markedVar(f))) return 'before';
  // An hourly relay copy can know the token/ledger while explicitly withholding its opening trade. That is still the
  // before-launch view; a contract address alone must not select an empty live grid on a cold visit.
  if (f?.fallback && Object.prototype.hasOwnProperty.call(f.fallback, 'first') &&
      !Number.isFinite(Date.parse(f.fallback.first?.trade || ''))) return 'before';
  return v != null && v !== false ? 'live' : 'before';
}
// Rewards follows the verified token launch while keeping its regular page controls and data sources.
const cardPhase = page => stateOf(page?.phaseFrom ? pageOf(page.phaseFrom) : page);
const postLaunchRewards = page => !!page?.phaseFrom && cardPhase(page) === 'live';
const liveOf = page => stateOf(page) === 'live';
// a page of the $VAR group that needs its own figures (`readyWhen`) is live once one of them holds a value: a number, or
// a list with a value in it
const readyOf = page => liveOf(page) && pageReady(page, peek(page.state.file));
const rangeCtx = (page, key) => (key && page.subRange ? `${page.id}/*` : !key && (liveOf(page) || postLaunchRewards(page)) ? `${page.id}/live` : 'main');
const rangeDefault = (page, key) => (key && page.subRange ? page.subRange : !key && liveOf(page) ? page.state.range : postLaunchRewards(page) ? 'all' : '90d');
const filtersOf = page => (page && page.filters) || [];
const scopeKey = () => filtersOf(pageOf(tab)).map(f => G.f[f.key] || f.options[0][0]).join('.');
const app = { G, rehearsalMode: Boolean(REHEARSAL), meta: null, events: [], link, onState, reparam, open, pageOf, scopeKey, crumb, here, write, go, inspector: null, live: null, redraw, openWallet };
let tab = null, sub = '', cards = [], focus = null, search = null;

// ---------- the inspector: a click on a chart (`vm:pick`, chart.js) opens the next level beside the page. Its code and
// stylesheet (inspect.js) load on the first click; the panel's place in the address (`at`, `by`, with the card it is
// on as `card`; `vs` and `seg`, of earlier versions, are still read off an old link and dropped) is written here ----------
let inspecting = null;
const inspector = () => inspecting || (inspecting = import('./inspect.js').then(m => m.start(app)));
document.addEventListener('vm:pick', e => { const { detail, target } = e; inspector().then(p => p.pick(detail, target)); });
const INSPECT = ['at', 'by', 'vs', 'seg','detail','analysis'];
// an address without the panel's own parameters (nor the card it names): two that match differ only by the panel
function bare(address) {
  const [p, q = ''] = String(address || '').split('?'), s = new URLSearchParams(q);
  if (INSPECT.some(k => s.has(k))) s.delete('card');
  INSPECT.forEach(k => s.delete(k));
  const t = s.toString();
  return p + (t ? '?' + t : '');
}
let routed = '';   // the last address the shell or the panel wrote or followed
// before the panel's code is in, a link's own panel parameters stay in the address (the panel opens once the page is drawn)
function held() {
  const q = new URLSearchParams(location.search), params = INSPECT.filter(k => q.has(k)).map(k => [k, q.get(k)]);
  return params.length ? { card: q.get('card'), params } : null;
}

// ---------- quick search: the control and the shortcut are here; the box and its index (search.js) load on first use ----------
const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
async function openSearch(toggle) {
  if (!search) search = new (await import('./search.js')).Search();
  if (toggle) search.toggle(); else search.open();
}
const searchButton = cls => h('button', { class: `qs-btn ${cls}`, type: 'button', 'aria-haspopup': 'dialog', 'aria-keyshortcuts': MAC ? 'Meta+K' : 'Control+K', onclick: () => openSearch(false) },
  h('span', { text: 'Search' }), h('kbd', { class: 'qs-k', text: MAC ? '⌘K' : 'Ctrl K' }));

const $ = id => document.getElementById(id);
const phone = () => window.matchMedia('(max-width: 760px)').matches;

// ---------- url ----------
function query(entry, extra = []) {
  const q = new URLSearchParams();
  if (G.range !== (entry && !pageOf(entry.tab)?.phaseFrom ? '90d' : rangeDefault(pageOf(entry ? entry.tab : tab), entry ? '' : sub))) q.set('range', G.range);
  if (!sub || entry) filtersOf(pageOf(entry ? entry.tab : tab)).forEach(f => { const v = G.f[f.key]; if (v && v !== f.options[0][0]) q.set(f.key, v); });
  if (entry) { q.set('card', entry.id); paramsOf(entry).forEach(([k, v]) => q.set(k, v)); }
  extra.forEach(([k, v]) => q.set(k, v));
  if (previewStart()) q.set('start', previewStart());
  const s = q.toString();
  return s ? '?' + s : '';
}

/** The address of what is on screen: the page, the card last set and, while the panel is open, the card and level it shows. */
function here() {
  // while a route is on its way the address keeps the panel's parameters it names; the panel answers once it has followed
  const ins = app.inspector && !following ? app.inspector.address() : held();
  // while the panel is open the address names its card (or none, for a level no card holds)
  const entry = ins ? ins.card && byId(ins.card) : focus && byId(focus);
  return pathTo(`${tab}${sub ? '/' + sub : ''}${query(!sub && entry && entry.tab === tab ? entry : null, ins ? ins.params : [])}`);
}

function syncUrl() {
  const next = here();
  if (current() !== next || location.hash) history.replaceState(history.state, '', next);
  routed = next;
}

/** The panel writes its level to the address: a new entry for a step down or up (Back retraces it), the same one for a
 *  step sideways. `state` carries its path, so Back and Forward restore the trail as it was. */
function write(state, push) {
  const next = here();
  if (push && current() !== next) history.pushState(state, '', next);
  else history.replaceState(state, '', next);
  routed = next;
}

/** Follow an address in place (a link, a row, a search result, a market or home card the panel leads to), as a new
 *  history entry carrying `state` (the panel's path). The address already in the bar is not added again. */
function go(href, state) {
  const url = new URL(href, location.href);
  const next = pathTo(routeOf(url));
  if (next === current() && !state) return;
  history.pushState(state, '', next);
  route(false);
}
onNavigate(go);

function link(entry) {
  // a card on a sub-page (a market's five cards) links to that sub-page
  if (entry.sub) return `${location.origin}${pathTo(`${entry.tab}/${encodeURIComponent(entry.sub)}`)}${G.range !== rangeDefault(pageOf(entry.tab), entry.sub) ? `?range=${G.range}` : ''}`;
  const url = `${location.origin}${pathTo(entry.tab + query(entry))}`;
  // a copied card link on a page with a live state carries the build's stamp, so a post on X draws a fresh preview of a
  // page whose figures change by the hour, never a cached one
  const stamp = pageOf(entry.tab).state && app.meta && app.meta.code;
  return stamp ? `${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(stamp)}` : url;
}

function onState(entry) { focus = entry.id; syncUrl(); }
/** A card's own parameters changed as it was drawn (an Interval the range cannot draw fell back): the address follows
 *  when it names that card. */
function reparam(entry) { if (focus === entry.id) syncUrl(); }

/** Open a card on its page, as a link from the summary page does: that page's default filters, the range in view. */
function openCard(id) {
  const t = byId(id);
  if (!t) return;
  const q = new URLSearchParams();
  filtersOf(pageOf(t.tab)).forEach(f => q.set(f.key, f.options[0][0]));
  q.set('range', G.range); q.set('card', t.id);
  go(pathTo(`${t.tab}?${q}`), null);
}

/** A card on the summary page opens its home card: a stat tile as a whole, a chart by its title. */
function point(card, entry) {
  const t = byId(entry.pointer);
  if (!t) return;
  const go = () => openCard(t.id);
  const el = entry.form === 'stat' ? card.el : card.titleEl;
  el.classList.add('is-pointer');
  el.setAttribute('role', 'link');
  // a tile that is a link is named by what it shows: its title and its figure
  if (el === card.el) el.setAttribute('aria-labelledby', `${card.titleEl.id} ${card.hlEl.id}`);
  el.tabIndex = 0;
  el.title = `Open on ${pageOf(t.tab).label}`;
  el.addEventListener('click', ev => { if (el === card.titleEl || !ev.target.closest('button, a, input, .pop, .menu')) go(); });
  el.addEventListener('keydown', ev => { if (ev.key === 'Enter' && ev.target === el) go(); });
}

/** Open a page's sub-page, e.g. a market from a row of the markets table. */
function open(pageId, key) { go(pathTo(`${pageId}/${encodeURIComponent(key)}`), null); }

// ---------- header ----------
// a page may set a shortest range; shorter options are shown disabled there
const tooShort = (page, v) => !!page.minRange && RANGES.findIndex(x => x[0] === v) < RANGES.findIndex(x => x[0] === page.minRange);
// a page in its live state offers its own ranges; one longer than its series (a token younger than 30 days) is disabled
const rangesOf = page => (!sub && liveOf(page) ? RANGES_LIVE.filter(([v]) => page.state.ranges.includes(v)) : RANGES);
function beyond(page, v) {
  if (sub || !liveOf(page) || !page.state.span) return false;
  const f = peek(page.state.file), ts = pick(f, page.state.span), days = RANGE_DAYS[v];
  if (!Number.isFinite(days)) return false;
  // a launch drawn from nothing yet (launch.js) has no hourly series: its life runs from the first trade
  if (!Array.isArray(ts) || ts.length < 2) {
    const first = f && f.market && Date.parse(f.market.first_trade);
    return Number.isFinite(first) ? days >= (Date.parse(f.live_at || f.as_of) - first) / 86400000 : false;
  }
  return days >= (Date.parse(ts[ts.length - 1]) - Date.parse(ts[0])) / 86400000;
}
const unoffered = (page, v) => tooShort(page, v) || beyond(page, v) || !rangesOf(page).some(x => x[0] === v);

function drawRange() {
  const page = pageOf(tab);
  $('range').replaceChildren(...rangesOf(page).map(([v, label]) => h('button', { type: 'button', 'aria-pressed': String(G.range === v), disabled: tooShort(page, v) || beyond(page, v), text: label, onclick: () => setRange(v) })));
  // a page without a range does not show the control at all
  $('range').classList.toggle('is-off', page.range === false && (page.id !== GENESIS_PAGE || !builtHome));
}

function setRange(v) {
  G.range = chosen[rangeCtx(pageOf(tab), sub)] = v;
  closePop();
  Chart.hideAll();
  drawRange();
  syncUrl();
  const drawn = Promise.all(cards.map(c => c.update().catch(err => console.error(err))));
  // an open panel reads the redrawn cards
  if (inspecting) drawn.then(() => inspector()).then(p => p.refresh());
}

// the pages whose figures the relay's ledger keeps (the header follows its state there)
const GENESIS_PAGE = 'token/var/genesis';
const LEDGER_PAGES = new Set([GENESIS_PAGE, 'token/var/holders']);
// the page whose figures are the Protocol Treasury's (the header follows the treasury's own clock there: audit B08)
const TREASURY_PAGES = new Set(['token/var/buyback']);
let treasuryTimer = 0, priceTimer = 0, ledgerTimer = 0;

// The dress rehearsal on the relay (rehearsal.js): outside a preview build only
const rehearsing = () => !!REHEARSAL && !previewed('var_live');
let rehearsalGone = false;      // its path answered 404 when last asked: said on every page until it answers

// A preview's rehearsal of the $VAR launch on another token says so where the data time is, and nowhere else. The dress
// rehearsal on the relay says `Rehearsal` on every page, and `Rehearsal not running` where its path answers 404.
function rehearsalLine() {
  if (rehearsing()) {
    if (app.live && app.live.missing !== undefined) rehearsalGone = !!app.live.missing;
    return rehearsalGone ? 'Rehearsal not running' : 'Rehearsal';
  }
  const page = tab && !sub ? pageOf(tab) : null;
  if (!page || !page.state || !previewed(page.state.file) || !(liveOf(page) || (app.live && livePage === page))) return null;
  const f = peek(page.state.file), m = f && typeof f.rehearsal === 'string' && f.rehearsal.match(/\(([A-Z0-9]+)\)/);
  const sym = f && f.rehearsal && ((f.token && f.token.symbol) || (m && m[1]));
  return sym ? `Rehearsal on ${sym}, not $VAR` : null;
}

function drawAsOf() {
  const m = app.meta, els = document.querySelectorAll('[data-asof]');
  // before the launch's first trade the page is the before-launch page: no Live, only a dry run's market time
  const pg = tab && !sub ? pageOf(tab) : null, isLive = !!(pg && pg.state && liveOf(pg));
  // a page the relay's ledger feeds (spec 48): while the ledger is not live (behind, a rebuild, stopped, off) the header
  // reads As of the figures' own time, as when the relay cannot be reached; nothing on it looks live
  // (a page drawn as its group's home, waiting for its own figures, follows the home's sources)
  clearTimeout(ledgerTimer);
  const lgd = app.live && isLive && LEDGER_PAGES.has(tab) && !sub && !builtHome ? app.live.ledgerClock() : null;
  const ledgerFresh = lgd?.liveUntil != null && lgd.liveUntil >= Date.now();
  if (ledgerFresh && Number.isFinite(lgd.liveUntil)) ledgerTimer = setTimeout(drawAsOf, Math.max(0, lgd.liveUntil - Date.now()) + 1);
  // the treasury's page (audit B08): dated by the treasury's own clock (`heads.treasury.ts`), Live only while its reader
  // is up and that clock moved in the last 40 s, else As of it; before any head, As of the treasury base's time
  const tr = app.live && TREASURY_PAGES.has(tab) && !sub && !builtHome ? treasuryClock() : null;
  // When the hourly copy takes over, each page keeps the time of the figures it actually displays.
  const fbAt = app.live && app.live.fallbackAt && pg && pg.state ? app.live.fallbackAt : null;
  // `Live` only over something: a page whose every card is hidden (nothing true to show yet) reads As of (audit B07)
  const shows = cards.some(c => c.el && !c.el.hidden);
  // on the ledger's pages Live only while its state is live and the socket up, else As of the ledger's time (entry 5)
  clearTimeout(priceTimer);
  const price = isLive && app.live && !sub && (tab === 'token/var' || builtHome) ? priceClock() : null;
  const rh = rehearsalLine(), lv = price?.at ? { at: price.at, on: !fbAt && app.live.on && price.fresh && shows }
    : tr && isLive ? { at: tr.at, on: !fbAt && app.live.on && tr.fresh && shows }
    : lgd ? { at: lgd.at, on: !fbAt && ledgerFresh && shows }
    : fbAt ? { at: fbAt, on: false }
    : app.live && (isLive || rh) ? { at: app.live.at, on: !price && app.live.on && isLive && shows } : null;
  // a page whose live sources are connected: Live and the time of the last event; once they stop, As of that time
  // (a phone gives the time alone: the title, the rehearsal's note and the time share one line)
  const sec = s => `${s.slice(11, 19)} UTC`;
  const live = lv && lv.at ? [...(lv.on ? [h('span', { class: 'live-dot', 'aria-hidden': 'true' })] : []), h('span', { text: lv.on ? 'Live ' : 'As of ' }),
    h('b', { class: 'long' + (lv.on ? ' is-live' : ''), text: `${fmtDate(lv.at.slice(0, 10))}, ${sec(lv.at)}` }),
    h('b', { class: 'short' + (lv.on ? ' is-live' : ''), text: sec(lv.at) })] : null;
  const emptyClock = (tr && isLive && !tr.at) || (lgd && !lgd.at);
  if (rh || live || emptyClock) {
    els.forEach(e => {
      e.classList.remove('is-stale');
      // a preview's rehearsal note: on a phone it takes a line of its own under the title (`has-note`), so a longer page
      // name ($VAR group, spec 37) never runs under it
      e.classList.toggle('has-note', !!rh);
      e.replaceChildren(...(rh ? [h('b', { text: rh })] : []), ...(rh && live ? [h('span', { class: 'asof-gap' })] : []), ...(live || (emptyClock ? [h('span', { text: 'No data yet' })] : [])));
    });
    fitHead(); return;
  }
  if (!m || !m.data_as_of) { els.forEach(e => { e.textContent = ''; }); return; }
  const stale = Date.now() - Date.parse(m.data_as_of) > (m.stale_after_minutes || 120) * 60000;
  const day = m.data_as_of.slice(0, 10);
  els.forEach(e => {
    e.classList.remove('has-note');
    e.classList.toggle('is-stale', stale);
    e.replaceChildren(...[
      h('span', { class: 'long', text: 'As of ' }),
      h('b', { class: 'long', text: `${fmtDate(day)}, ${fmtTime(m.data_as_of)}` }),
      h('b', { class: 'short', text: `${fmtDay(day)}, ${fmtTime(m.data_as_of)}` }),
      stale ? h('span', { text: ', stale' }) : null,
    ].filter(Boolean));
  });
  fitHead();
}

// Price follows the reference spot quote. A treasury head and an open transport cannot make an old price current.
function priceClock() {
  const L = app.live, ts = L.priceTs, limit = 10 * 60000; // the relay's Market freshness window
  const now = Number.isFinite(L.marketClock) ? L.marketClock : Date.now();
  const fresh = L.priceFresh && Number.isFinite(ts) && now - ts <= limit;
  if (fresh && !Number.isFinite(L.marketClock)) priceTimer = setTimeout(drawAsOf, Math.max(0, ts + limit - now) + 100);
  return { at: Number.isFinite(ts) ? new Date(ts).toISOString() : null, fresh };
}

/** The Protocol Treasury's clock on the live page: { at (ISO), fresh }. The header is drawn again when it would go stale. */
function treasuryClock() {
  const L = app.live, T = L.file && L.file.treasury, until = L.treasuryLiveUntil(), now = Date.now();
  const fresh = until !== null && until >= now;
  clearTimeout(treasuryTimer);
  if (fresh) treasuryTimer = setTimeout(drawAsOf, until - now + 250);
  // With no Treasury base, this page can still display the token ledger's burn figures.
  const burnAt = L.file && L.file.burn && L.ledger && L.ledger.ts;
  const ts = Math.max(L.treasuryTs ?? -Infinity, Date.parse(T?.as_of) || -Infinity);
  const at = Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 19) + 'Z' : burnAt || null;
  return { at, fresh };
}

// ---------- page-level filters: a row of tabs beneath the title (Markets), or segmented controls after the title ----------
const offNow = (f, v) => { const rule = f.off && own(f.off, v); return !!rule && Object.entries(rule).every(([k, x]) => G.f[k] === x); };

const tabOn = set => Object.entries(set).every(([k, v]) => G.f[k] === v);

function normaliseFilters(page) {
  const fs = filtersOf(page);
  fs.forEach(f => {
    const v = G.f[f.key];
    if (!f.options.some(o => o[0] === v) || offNow(f, v)) G.f[f.key] = f.options[0][0];
  });
  // a page with tabs shows one combination per tab; a combination without a tab of its own (an older link)
  // lands on the tab that shares most of it
  const tabs = page && page.tabs;
  if (tabs && !tabs.some(t => tabOn(t[1]))) {
    const dflt = k => fs.find(f => f.key === k).options[0][0];
    const score = set => Object.entries(set).filter(([k, v]) => v !== dflt(k) && G.f[k] === v).length;
    Object.assign(G.f, tabs.reduce((a, t) => (score(t[1]) > score(a[1]) ? t : a), tabs[0])[1]);
  }
}

let filterEls = [], tabbed = false;
function drawFilters() {
  const page = pageOf(tab), fs = sub ? [] : filtersOf(page);
  tabbed = !sub && !!page.tabs;
  if (tabbed) {
    // one row of tabs beneath the title; a tab is a set of filter values, and exactly one tab is selected
    filterEls = [h('div', { class: 'tabs', role: 'tablist', 'aria-label': page.label }, page.tabs.map(([label, set]) => h('button', {
      type: 'button', role: 'tab', 'aria-selected': String(tabOn(set)), text: label, onclick: () => setFilters(set),
    })))];
  } else if (page.archive && postLaunchRewards(page)) {
    filterEls = [h('a', { class: 'archive-link', href: ROOT + page.archive, download: true, text: 'Download points history (CSV)' })];
  } else {
    // the options name themselves, so the controls carry no visible label
    filterEls = fs.map(f => h('div', { class: 'seg', role: 'group', 'aria-label': f.label }, f.options.map(([v, label]) => h('button', {
      type: 'button', 'aria-pressed': String(G.f[f.key] === v), disabled: offNow(f, v), text: label, onclick: () => setFilter(f.key, v),
    }))));
  }
  fitHead();
}

// The title block holds the title, the as-of time and, on a wide screen, the Range control. Beneath it sits
// one row: the page's tabs (Markets). On a phone the Range control moves into that row, which sticks under
// the top bar while the title scrolls away. The height of everything that stays stuck is published for anchors.
let tuck = 0;
function fitHead() {
  const head = $('head'), row = $('subhead'), range = $('range'), small = phone();
  // the lookup reads a base's files: not while a launch is drawn from nothing (launch.js seed)
  // the lookup asks the relay's ledger (spec 48: /live/wallet/<address>), while the page reads a relay
  const page = tab && pageOf(tab), wants = !!(page && page.state && page.wallet && !sub && liveOf(page) && walletAt());
  if (wants && pendingWallet) { const a = pendingWallet; pendingWallet = null; openWallet(a); }
  if (wants) {
    const w = walletField(), spot = small ? $('wallet-row') || (() => { const r = h('div', { class: 'wallet-row', id: 'wallet-row' }); $('page').before(r); return r; })() : $('head-in');
    if (w.parentElement !== spot) spot.append(w);
    head.classList.add('has-wallet');
  } else if (walletEl && walletEl.parentElement) { walletEl.remove(); head.classList.remove('has-wallet'); }
  const wr = $('wallet-row');
  if (wr) wr.hidden = !(wants && small);
  const slot = small ? $('subhead-in') : $('head-in');
  if (range.parentElement !== slot) slot.append(range);
  $('scope2').replaceChildren(...filterEls);
  const hasTabs = tabbed && filterEls.length > 0;
  const hasRange = !range.classList.contains('is-off');
  const show = filterEls.length > 0 || (small && hasRange);
  row.hidden = !show;
  row.classList.toggle('is-tabs', hasTabs);
  head.classList.toggle('has-sub', show);
  head.classList.toggle('no-range', !hasRange);
  // on a wide screen the block's first line (the as-of time) slides under the top edge once the page scrolls
  tuck = small ? 0 : parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--hd-tuck')) || 0;
  const stuck = (small ? 48 : head.offsetHeight - tuck) + (show ? row.offsetHeight : 0);
  document.documentElement.style.setProperty('--head-h', `${stuck}px`);
  stick();
}
// once that line is out of sight the time rides beside the Range, so the header always shows the data time
function stick() {
  $('head').classList.toggle('is-stuck', tuck > 0 && window.scrollY >= tuck);
  // any scroll at all: on a phone the top bar and the Range row take their frosted surface
  document.documentElement.classList.toggle('is-scrolled', window.scrollY > 0);
}

const setFilter = (key, v) => setFilters({ [key]: v });
async function setFilters(set) {
  if (tabOn(set)) return;
  Object.assign(G.f, set);
  normaliseFilters(pageOf(tab));
  closePop();
  Chart.hideAll();
  focus = null;
  const seq = ++routing;
  await layoutFile(pageOf(tab));
  if (seq !== routing) return;
  build();          // the scope decides which cards the page shows
  drawFilters();
  syncUrl();
  await present(seq, faces(FACES.sans));
  if (inspecting && seq === routing) inspector().then(p => p.refresh());
}

// ---------- rail: section, product, page ----------
function navItem(p) {
  // a page with two states shows its tag (Not Live) only before it is live; a group page that waits for its own figures
  // (`readyWhen`) is not a link while it waits
  const tag = p.tag && !(p.state && readyOf(p)) ? h('span', { class: 'nav-tag', text: p.tag }) : null;
  if (p.readyWhen && p.state && liveOf(p) && !readyOf(p)) return [h('div', { class: 'nav-a is-off', 'aria-disabled': 'true' }, h('span', { class: 'nav-l', text: p.label }), tag)];
  // a group of pages that share one state ($VAR, spec 37): before the switch one link under the group's name, with its
  // first page's tag; from it a group like Omni's
  if (p.group) {
    const first = p.pages[0];
    if (!liveOf(first)) {
      const t = first.tag ? h('span', { class: 'nav-tag', text: first.tag }) : null;
      const cur = p.pages.some(c => c.id === tab);
      return [h('a', { class: 'nav-a', href: pathTo(first.id), 'aria-current': cur ? 'page' : null }, h('span', { class: 'nav-l', text: p.label }), t)];
    }
  }
  if (p.product) {
    // a product label is not a link; it is strong while one of its pages is open, and dimmed when it has none
    const kids = p.pages || [], cur = kids.some(c => c.id === tab);
    const label = h('div', { class: 'nav-p' + (kids.length ? '' : ' is-off') + (cur ? ' is-cur' : '') }, h('span', { class: 'nav-l', text: p.label }), tag);
    return kids.length ? [label, h('div', { class: 'nav-g' }, kids.flatMap(navItem))] : [label];
  }
  return [h('a', { class: 'nav-a', href: pathTo(p.id), 'aria-current': p.id === tab ? 'page' : null }, h('span', { class: 'nav-l', text: p.label }), tag)];
}

function drawNav() {
  $('nav').replaceChildren(...NAV.flatMap(g => [
    g.section ? h('h2', { class: 'nav-h', text: g.section }) : null,
    ...g.pages.flatMap(navItem),
  ]).filter(Boolean));
  $('foot').replaceChildren(h('a', { class: 'nav-a', href: pathTo(FOOT.id), 'aria-current': FOOT.id === tab ? 'page' : null }, h('span', { class: 'nav-l', text: FOOT.label })));
}

function setRail(on) {
  $('rail').classList.toggle('is-open', on);
  $('scrim').hidden = !on;
  $('menu').setAttribute('aria-expanded', String(on));
  document.documentElement.classList.toggle('rail-open', on);
}

// ---------- pages ----------
// Whether the current scope lists fewer markets than the page's threshold (read from the page's own file).
function fewOf(page) {
  const f = page.few, sc = f && peekScope(f.file, scopeKey());
  const arr = sc && sc[f.col];
  const L = Array.isArray(arr) ? lastAt(arr, arr.length - 1) : null;
  return !!L && L.v < f.below;
}
// a page whose layout depends on its file (Markets: few markets in the scope) waits for that scope once
async function layoutFile(page) {
  if (page && page.few && !sub && peekScope(page.few.file, scopeKey()) === undefined) {
    try { await loadScope(page.few.file, scopeKey()); } catch { /* the cards show the empty state */ }
  }
  await stateFile(page);
}
// a page with two states waits for its state file once (prefetch has started it): its cards and its range follow it
async function stateFile(page) {
  if (page?.phaseFrom) return stateFile(pageOf(page.phaseFrom));
  if (!page?.state) return;
  const verify = publicVar(page) && !app.live && Date.now() - armCheckedAt > 2000 ? (armCheck ||= loadPublicArm().then(armed => {
    publicArm = armed; armCheckedAt = Date.now();
  }).finally(() => { armCheck = null; })) : null;
  const state = peek(page.state.file) === undefined ? load(page.state.file).catch(() => {}) : null;
  await Promise.all([state, verify]);
}
let builtState = null;
// once a Markets page is shown, the scopes of its other tabs load, so a tab opens at once
function warmScopes(page) {
  if (!page || !page.few || sub) return;
  (page.tabs || []).forEach(([, set]) => load(scopeFile(page.few.file, filtersOf(page).map(f => set[f.key] || f.options[0][0]).join('.'))));
}
let builtFew = false;

function build() {
  cards.forEach(c => c.dispose());
  const page = pageOf(tab);
  if (sub && SUBS[page.sub]) cards = [SUBS[page.sub](page, sub)];
  else if (KINDS[page.kind]) cards = [KINDS[page.kind](page)];
  else {
    // a card may belong to one scope only (`only: { scope: 'all.all' }`) or to one filter value (`only: { inst: 'swap' }`)
    const key = scopeKey();
    // in a scope with few markets a card may be left out (`few: 'hide'`) or take another width (`few: { span }`)
    const few = builtFew = fewOf(page);
    // a card that names a state is on the page only in that state
    const state = builtState = cardPhase(page);
    const shown = e => !(few && e.few === 'hide') && (!e.state || e.state === state) && (!e.only || Object.entries(e.only).every(([k, v]) => (k === 'scope' ? key === v : G.f[k] === v)));
    // a page of the $VAR group before the switch is the group's one page: its first page's cards under its name, at its
    // own address, which becomes its own page at the switch (spec 37)
    const home = groupHome(page, state);
    builtHome = !!home;
    cards = cardsOf(home ? home.id : tab).filter(shown).map(e => {
      const c = e.form === 'table' ? new MarketsTable(e, app) : new Card(e, app);
      // a card's width in a scope with few markets (`few: { span }`), or in one named scope (`spanIn: { 'all.all': 4 }`)
      const sp = (state === 'live' && e.liveSpan) || (few && e.few && e.few.span) || (e.spanIn && e.spanIn[key]);
      if (sp) c.el.classList.replace(`span-${e.span}`, `span-${sp}`);
      if (e.pointer) point(c, e);
      return c;
    });
  }
  $('page').classList.toggle('is-genesis', tab === GENESIS_PAGE && !builtHome);
  // every card is held back until its row is shown (present)
  cards.forEach(c => c.el.classList.add('is-held'));
  // a page with no cards yet (a product that is not live) shows the quiet empty state
  $('page').replaceChildren(...(cards.length ? cards.map(c => c.el) : [h('div', { class: 'nodata span-12', text: 'No data yet' })]));
  // a market page is titled by its trail (Markets › BTC-PERP, then the name once its file arrives); every other page by its label
  const gh = groupHome(page, builtState);
  const label = sub && page.sub === 'market' ? sub : gh ? gh.heading || gh.label : page.heading || page.label;
  $('title').classList.toggle('is-trail', !!sub && page.sub === 'market');
  if (sub && page.sub === 'market') {
    // the sub-page may keep controls beside its name (`crumb-x`: a market's previous and next, markets.js); the heading
    // is named by the trail alone
    $('title').replaceChildren(h('a', { class: 'crumb', id: 'crumb-p', href: pathTo(page.id), text: page.label }), h('span', { class: 'crumb-s', 'aria-hidden': 'true', text: '›' }),
      h('span', { class: 'crumb-c', id: 'crumb-c', text: sub }), h('span', { class: 'crumb-n', id: 'crumb-n' }), h('span', { class: 'crumb-x', id: 'crumb-x' }));
    $('title').setAttribute('aria-labelledby', 'crumb-p crumb-c crumb-n');
  } else { $('title').textContent = label; $('title').removeAttribute('aria-labelledby'); }
  document.title = tab === HOME ? 'Variational Monitor' : `${label}, Variational Monitor`;
}

/** A sub-page names itself once its file has loaded: the plain name after the trail, then any further facts, each
 *  its own element. */
function crumb(parts) { const n = $('crumb-n'); if (n) n.replaceChildren(...[].concat(parts || []).filter(Boolean).map(t => h('span', { text: String(t) }))); }

// ---------- showing a page ----------
// A page appears without anything on it moving once it is visible. Its cards are held back (.is-held) and shown a
// band of rows at a time, top down, once every card of the band has drawn and the faces its text uses are in; the
// foot follows the last (html.is-done). When the page's files are not in memory yet, the first screen's cards draw
// first and the rest start once those are on screen. A sub-page, a list page and a link to one card are shown whole.
let routing = 0;
const frames = n => new Promise(r => { const go = k => (k ? requestAnimationFrame(() => go(k - 1)) : setTimeout(r, 0)); go(n); });
const inMemory = c => filesOf(c.entry, scopeKey()).every(f => peek(f) !== undefined);

async function present(seq, set, whole) {
  const root = document.documentElement, page = pageOf(tab);
  const grid = !whole && !sub && !KINDS[page.kind];
  const lead = grid && !cards.every(inMemory) ? new Set(firstScreen(cards.map(c => c.entry))) : null;
  const early = lead ? cards.filter(c => lead.has(c.entry)) : cards, late = lead ? cards.filter(c => !lead.has(c.entry)) : [];
  // the held cards are laid out, so every face their text uses has started; true while this is still the page
  const ready = async () => { void document.body.offsetHeight; await Promise.all([set, faces([], document.fonts.ready)]); return seq === routing; };
  // a card that fails to draw is logged (the gate reads the console) and counts as drawn: it must not keep its
  // row, or the whole page, hidden
  const draw = c => c.update().catch(err => { console.error(err); }).then(() => { c.done = true; });
  await Promise.all(early.map(draw));
  if (!await ready()) return false;
  root.classList.add('is-shown');
  if (grid) reveal(); else cards.forEach(c => c.el.classList.remove('is-held'));
  // the foot, and the page's own height: with nothing left to draw, in the same frame as the cards, so a scrollbar
  // that a short page no longer needs goes before anything is seen
  const finish = () => { cards.forEach(c => c.el.classList.remove('is-held')); root.classList.add('is-done', 'has-page'); warmScopes(page); };
  if (!late.length) finish();
  if (late.length || app.onShown) {
    await frames(2);
    if (app.onShown) { app.onShown(); app.onShown = null; }
    if (late.length && hasTable(late.map(c => c.entry))) faces(FACES.mono);
    await Promise.all(late.map(c => draw(c).then(async () => { if (await ready()) reveal(); })));
    if (seq !== routing) return false;
    if (late.length) finish();
  }
  return true;
}

// Show the leading bands whose cards have all drawn. A band is the held card first in page order and every card
// that starts above the lowest bottom edge among them: one grid row, or two beside a card two rows tall.
function reveal() {
  const held = cards.filter(c => c.el.classList.contains('is-held') && !c.el.hidden);
  while (held.length) {
    let bottom = -Infinity, n = 0;
    for (const c of held) {
      const top = c.el.offsetTop;
      if (n && top >= bottom) break;
      bottom = Math.max(bottom, top + c.el.offsetHeight);
      n++;
    }
    const band = held.splice(0, n);
    if (!band.every(c => c.done)) return;
    band.forEach(c => c.el.classList.remove('is-held'));
  }
}

let following = 0;   // the route the panel has yet to follow (it reads the address once the page is drawn)
async function route(first) {
  const seq = ++routing, root = document.documentElement, at = parse();
  following = seq;
  const set = prefetch(at);
  const { tab: next, sub: key, params, target } = at;
  // page filters from the link; a link that names a card or a filter sets them, a bare page link keeps them
  const page = pageOf(next), before = JSON.stringify(G.f);
  filtersOf(page).forEach(f => { const v = params.get(f.key); if (v) G.f[f.key] = v; });
  // a link to a card that lives in one scope only opens that scope, unless the link says otherwise
  if (target && target.only) {
    const fs = filtersOf(page), want = target.only.scope ? Object.fromEntries(target.only.scope.split('.').map((v, i) => [fs[i].key, v])) : target.only;
    Object.entries(want).forEach(([k, v]) => { if (!params.has(k)) G.f[k] = v; });
    fs.forEach(f => { if (offNow(f, G.f[f.key])) Object.keys(f.off[G.f[f.key]]).forEach(k => { if (!params.has(k)) G.f[k] = fs.find(x => x.key === k).options[0][0]; }); });
  }
  normaliseFilters(page);
  const changed = next !== tab || key !== sub || JSON.stringify(G.f) !== before;
  // a page with two states knows its state before its range is chosen; in a preview, the rail's tags are known before
  // the first page is drawn
  if (!key) { await stateFile(page); if (seq !== routing) return; }
  if (first) { await Promise.all(PAGES.filter(p => p.state && previewed(p.state.file)).map(stateFile)); if (seq !== routing) return; }
  // the range from the link; without one, the range last chosen in this context, or the context's default
  const r = params.get('range'), ctx = rangeCtx(page, key);
  if (r && RANGES_LIVE.some(x => x[0] === r)) chosen[ctx] = r;
  G.range = chosen[ctx] || rangeDefault(page, key);
  if (target) { applyParams(target, params); focus = target.id; } else if (changed) focus = null;
  tab = next; sub = key;
  // arriving on a page with a range shorter than it offers uses the page's shortest range (the URL follows); a page in
  // its live state, with a range it does not offer, its own default
  if (tooShort(pageOf(tab), G.range)) G.range = chosen[ctx] = pageOf(tab).minRange;
  if (unoffered(pageOf(tab), G.range)) G.range = chosen[ctx] = rangeDefault(pageOf(tab), sub);
  if (changed) { await layoutFile(page); if (seq !== routing) return; }
  // a new page without the panel in its address draws no marker while it is built
  const inspects = INSPECT.some(k => params.has(k));
  if (changed && !inspects) markAt(null);
  closePop();
  setRail(false);
  // a new page is held back whole until its first rows are ready (present)
  if (changed && !first) root.classList.remove('is-shown', 'is-done');
  if (changed) { build(); drawNav(); }
  drawRange();
  drawFilters();
  drawAsOf();
  syncUrl();
  if (changed) liveFor(pageOf(tab));
  if (!await present(seq, set, !!target)) return;
  // the cards have drawn: whether the header may read Live (a page whose every card is hidden reads As of)
  if (pageOf(tab).state && !sub) drawAsOf();
  if (changed && pageOf(tab).state && !sub) startLive(seq);
  // a wallet link opens the panel once the relay's ledger can answer (its state arrives after the page is drawn)
  pendingWallet = null;
  if (params.get('wallet') && pageOf(tab).state && !sub) openWallet(params.get('wallet'), true);
  if (target) {
    const c = cards.find(x => x.entry && x.entry.id === target.id);
    if (c && !c.el.hidden) { c.el.scrollIntoView({ block: 'start' }); c.flash(); }
  } else if (changed && !first) window.scrollTo(0, 0);
  // the panel follows the address: it opens on a link that names a level, and closes on a page that names none
  if (inspects || inspecting) inspector().then(p => { if (seq === routing) { following = 0; p.sync(); } });
  else if (seq === routing) following = 0;
}

// ---------- the live page ($VAR once the token trades): real events added to its file (varlive.js, loaded with it) ----------
// A preview's replay of a past launch runs through the same code. Leaving the page stops the sources and drops the file
// from memory, so a return reads it afresh.
let livePage = null, armTimer = 0;
// the pages that share a state file are one section: one live tier and one relay socket across moves between them
const sameSection = (a, b) => !!(a && b && a.state && b.state && a.state.file === b.state.file);
// the group's first page, for a page of the group drawn before the switch
// before the switch, and while a page waits for its own figures, a page of the group is its home (the Price page)
const groupHome = (page, state) => (page && page.liveOnly && (state === 'before' || !readyOf(page)) ? PAGES.find(x => sameSection(x, page) && !x.liveOnly) : null);
function liveFor(page) {
  clearTimeout(armTimer);
  if (livePage && livePage !== page && sameSection(livePage, page) && app.live) { livePage = page; return; }
  if (livePage && livePage !== page) {
    if (app.live) app.live.stop();
    app.live = null;
    // the file the page made (a launch seed, a base it took over) goes with it: a return starts from the file on disk
    unpin(livePage.state.file);
    forget(livePage.state.file); livePage = null; drawAsOf();
  }
}
async function startLive(seq) {
  const page = pageOf(tab), raw = peek(page.state.file), publicPage = publicVar(page);
  const f = publicPage && raw && (!publicArm || !markedVar(raw)) ? { as_of: raw.as_of, token: null } : raw;
  // a move within the section: the tier that runs carries on, and this page's cards are live
  if (app.live && sameSection(livePage, page)) { livePage = page; cards.forEach(c => { c.live = true; }); return; }
  if (app.live || !f) return;
  // after the first paint: the relay (spec 36 and 48: the one source of every live figure, on the site's own origin; a
  // preview's local relay), the launch file (read only while the relay cannot be reached) and, for a page with no base
  // yet, the treasury's own base
  const [{ start }, { readLaunch, armed }, { relayUrls }] = await Promise.all([import('./varlive.js'), import('./launch.js'), import('./relay.js')]);
  // a rehearsal (rehearsal.js) reads the rehearsal object only: its launch facts from its own snapshot, never the launch
  // file, and never the real relay, whatever answers
  const rh = rehearsing();
  const readLaunchFile = async () => {
    if (publicPage && (!publicArm || !await loadPublicArm())) return null;
    const raw = await loadLaunch();
    return !publicPage || raw?.public_armed === true ? raw : null;
  };
  const [relay, launchRaw] = await Promise.all([relayFor(() => relayUrls(undefined, rh)), f.token || rh ? null : readLaunchFile()]);
  if (seq !== routing) return;
  if (rh && !relay) return;
  const launch = readLaunch(launchRaw);
  if (!relay && !f.token && !f.treasury && !launch) return;
  // with no relay, a launch whose time has not come: the launch file is read again every 30 s until it is near
  if (!relay && launch && !armed(launch, Date.now())) {
    clearTimeout(armTimer);
    armTimer = setTimeout(() => { if (seq === routing && !app.live) startLive(seq); }, Math.max(1000, Math.min(30000, Date.parse(launch.at) - 120000 - Date.now())));
    return;
  }
  // the treasury's base whenever the page's file holds none, whatever else it holds (audit B07: the hourly copy of the
  // relay's figures names the token but carries no treasury, and Buyback and Burn opened with no card)
  const treasury = !f.treasury ? await loadTreasury() : null;
  if (seq !== routing) return;
  livePage = page;
  cards.forEach(c => { c.live = true; });
  // a rehearsal starts from the before-launch state: no real figures are mixed with its own (the treasury is the
  // rehearsal object's own, read from the same chain)
  const file = rh ? { as_of: f.as_of, token: null, treasury: (treasury || f).treasury, treasury_daily: (treasury || f).treasury_daily }
    : treasury && treasury.treasury ? { ...f, treasury: treasury.treasury, treasury_daily: treasury.treasury_daily } : f;
  const preview = previewed(page.state.file);
  // Read the independent hourly Treasury base during live-source outages. A recorded preview only rereads its own
  // configured base after a gap.
  const rereadBase = async opts => { const t = await loadTreasury(opts); return t && t.treasury ? { treasury: t.treasury, treasury_daily: t.treasury_daily } : null; };
  // The private relay follows the same real USDC treasury. The public numeric base only carries Treasury fields.
  app.live = start({ file, relay, launch, redraw, status: drawAsOf, rereadLaunch: rh ? null : readLaunchFile, rereadBase, watchTreasury: !preview, strictTreasury: !preview,
    requirePublicArm: publicPage, initialPublicArm: publicArm, confirmPublicArm: loadPublicArm, onPublicArm: armed => { publicArm = armed; },
    // a preview's market clock is its recording's (the local relay plays it)
    relayOpts: preview ? { market: true } : {},
    // the launch's stages: the page shows the file the engine keeps (the seed) and switches state
    onStage: (stage, doc) => {
      if (publicPage) doc.public_armed = publicArm;
      pin(page.state.file, doc);
      if (livePage && sameSection(livePage, page)) restate();
    } });
  if (!app.live) { livePage = null; return; }
  if (app.live.stage !== 'before' && app.live.file !== f) pin(page.state.file, app.live.file);
}
/** The $VAR page changed state in place (the launch switched it on, a first base took over): its cards, rail and range
 *  are built again for the new state, without a reload; a change within a state redraws every card. */
async function restate() {
  const page = pageOf(tab);
  drawNav();
  if (!page.state || sub) return;
  // the state changed, or a group page that waited for its own figures has them (it was drawn as its home)
  if (stateOf(page) !== builtState || !!groupHome(page, stateOf(page)) !== builtHome) {
    const ctx = rangeCtx(page, sub);
    if (unoffered(page, G.range)) G.range = chosen[ctx] = rangeDefault(page, sub);
    build(); drawRange(); drawFilters();
    await present(++routing, faces(FACES.sans));
    cards.forEach(c => { c.live = true; });
  } else redraw(null);
  drawAsOf();
}
/** Redraw the cards a live event changed (null: every card, a base file read afresh). */
let readyWas = null, builtHome = false;
function redraw(ids) {
  // a copy of a card on another page (`pointer`) moves with its home
  const changed = ids?.includes('var.t_price') && tab === GENESIS_PAGE ? [...ids, 'var.t_claimed'] : ids;
  const drawn = cards.filter(c => c.entry && (!changed || changed.includes(c.entry.id) || (c.entry.pointer && changed.includes(c.entry.pointer)))).map(c => { c.live = true; return c.update().catch(err => console.error(err)); });
  drawAsOf();
  // the header again once those cards have drawn: a card that has just appeared, or gone, decides whether it reads Live
  if (drawn.length) Promise.all(drawn).then(drawAsOf);
  // a group page whose first figure has just arrived turns on by itself: the rail, and the page if it is the one open
  // (noted before the page is built again: restate redraws, and a redraw that saw the old value would restate again)
  const now = PAGES.filter(p => p.readyWhen).map(p => readyOf(p)).join(), flipped = readyWas !== null && now !== readyWas;
  readyWas = now;
  if (flipped) { drawNav(); const pg = pageOf(tab); if (pg && pg.readyWhen) restate(); }
}

// ---------- the wallet lookup: a field in the title row of a live page with lookup files; Enter opens the side panel ----------
let walletEl = null;
function walletField() {
  if (walletEl) return walletEl;
  const input = h('input', { class: 'wallet-in', type: 'text', inputmode: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x…', 'aria-label': 'Wallet',
    onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); openWallet(input.value.trim()); } } });
  walletEl = h('div', { class: 'wallet-f' }, h('span', { class: 'wallet-k', text: 'Wallet' }), input,
    h('button', { class: 'icon-btn info', type: 'button', 'aria-label': 'About: Wallet', onclick: e => infoPop(e.currentTarget,
      ["A wallet's Genesis Distribution: tokens received, the part still held in the original recipient wallet, where the rest went, and transfers of the distributed tokens. An address with no allocation shows none."], []) }, icon('info')));
  return walletEl;
}
let walletMod = null, pendingWallet = null;
async function openWallet(address, link = false) {
  const ok = /^0x[0-9a-fA-F]{40}$/.test(String(address || ''));
  if (link && ok && !walletAt()) { pendingWallet = address; return; }
  if (!walletAt() || !ok) { if (walletEl) walletEl.classList.toggle('is-bad', !!address); return; }
  if (walletEl) walletEl.classList.remove('is-bad');
  if (inspecting) inspector().then(p => p.sync && null);
  if (!walletMod) walletMod = await import('./wallet.js');
  walletMod.open(app, address.toLowerCase(), walletAt());
}
// where the relay answers a wallet (its state address's folder: /live/wallet/, a rehearsal's /live/rehearsal/wallet/)
// the wallet lookup asks the relay's ledger: offered only while that ledger can answer, with the token named and the
// ledger's own state given and not off (never on the hourly copy, nor before the relay has sent its ledger)
const walletAt = () => {
  const L = app.live, lg = L && L.ledger, tk = L && L.file && L.file.token;
  if (!L || !L.relayUrls || !L.relayUrls.state || !tk || !tk.contract || !lg || lg.status === 'off' || lg.status === 'fallback') return null;
  return L.relayUrls.state.replace(/state\.json$/, 'wallet/');
};

// ---------- data-level state ----------
async function loadMeta() {
  const [meta, ev] = await Promise.all([load('meta'), load('events')]);
  app.meta = meta;
  const list = Array.isArray(ev) ? ev : ev && Array.isArray(ev.events) ? ev.events : [];
  app.events = list.filter(e => e && /^\d{4}-\d{2}-\d{2}$/.test(e.date) && typeof e.label === 'string').slice(0, 5);
  drawAsOf();
}

// A new build replaces the data in place; cards hold their previous frame while it reloads. A build that carries other
// page code (meta.code, a stamp of index.html, js/ and css/) reloads the page instead: new data drawn by old code
// showed a band it did not know by its raw key.
async function refresh() {
  try {
    // from the site's root: a page path (/omni/markets) would otherwise ask for /omni/data/meta.json, a 404 every
    // five minutes (builder T's fix on tge2, 4447076)
    const res = await fetch(`${ROOT}data/meta.json`, { cache: 'no-cache' });
    if (res.ok) {
      const meta = await res.json();
      if (app.meta && app.meta.code && meta.code && meta.code !== app.meta.code) { location.reload(); return; }
      if (app.meta && meta.built_at && meta.built_at !== app.meta.built_at) {
        cards.forEach(c => c.hold());
        reset();
        await loadMeta();
        await Promise.all(cards.map(c => c.update()));
        // An open detail panel must follow the same publish as its parent chart.
        if (inspecting && ['omni/retention', 'omni/execution', 'financials/results'].includes(tab)) {
          (await inspector()).refresh();
        }
        const page = pageOf(tab);
        if ((page.few || page.state || page.phaseFrom) && !sub) {
          await layoutFile(page);
          if (fewOf(page) !== builtFew || cardPhase(page) !== builtState) {
            if (page.phaseFrom && !chosen[rangeCtx(page, sub)]) G.range = rangeDefault(page, sub);
            build(); drawNav(); drawRange(); drawFilters(); await present(++routing, faces(FACES.sans)); }
        }
        // a live page's sources start again on the new file, from its own as-of and block; a launch drawn from nothing
        // keeps its own file until a base is built (the engine's own reread takes the base over)
        if (app.live && livePage === page && !(isPinned(page.state.file) && app.live.stage !== 'base')) {
          if (isPinned(page.state.file)) { unpin(page.state.file); await load(page.state.file); }
          app.live.stop(); app.live = null; startLive(routing);
        }
      }
    }
  } catch { /* offline: keep what is on screen */ }
  drawAsOf();
}

function fixtureBar() {
  const on = hasFixture();
  $('fixture').hidden = !on;
  document.documentElement.style.setProperty('--fx-h', on ? '24px' : '0px');
}

async function start() {
  assertResidency();
  adopt();
  // quick search: Cmd K or Ctrl K, the top of the rail, and the phone's top bar beside the menu button. The rail's
  // control goes in before the first route draws the navigation beneath it, so nothing it could push has been drawn.
  document.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && String(e.key).toLowerCase() === 'k') { e.preventDefault(); openSearch(true); }
  });
  $('nav').before(searchButton('in-rail'));
  $('menu').before(searchButton('in-bar'));
  onFixture(fixtureBar);
  // meta and events load beside the first page's files; a card waits for them before it draws
  app.ready = loadMeta();
  // Back and Forward between two levels of the panel on one page move the panel alone; anything else is a new route
  const moved = () => {
    adopt();   // a `#/` route typed or followed on the page becomes its path
    if (inspecting && bare(current()) === bare(routed)) { routed = current(); inspector().then(p => p.sync()); return; }
    route(false);
  };
  window.addEventListener('popstate', moved);
  // a fragment change fires popstate too, which has already turned a route into a path; a browser that fires only this does not
  window.addEventListener('hashchange', () => { if (adopt()) route(false); });
  // a link to one of the site's pages is followed in place; a modified click, a new tab or a file goes to the browser
  document.addEventListener('click', e => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
    if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
    const url = new URL(a.href, location.href);
    if (!isRoute(url)) return;
    e.preventDefault();
    go(url.href, null);
  });
  window.addEventListener('resize', fitHead);
  window.addEventListener('scroll', stick, { passive: true });
  document.addEventListener('pointerdown', e => { if (!(e.target instanceof Element) || !e.target.closest('.plot')) Chart.hideAll(); });
  $('menu').addEventListener('click', () => setRail(!$('rail').classList.contains('is-open')));
  $('scrim').addEventListener('click', () => setRail(false));
  $('rail').addEventListener('click', e => { if (e.target instanceof Element && e.target.closest('a') && phone()) setRail(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('rail').classList.contains('is-open')) { setRail(false); $('menu').focus(); } });
  // Once the first screen is up (two frames on): the chart library, where the page has a chart (Research Library and
  // Data have none: the library then waits for the first chart a later page makes). The charts, whose canvas text cannot
  // reflow, draw into their boxes once every face is in.
  app.onShown = () => {
    app.charts = chartsWhenNeeded(faces(FACES.sans.concat(FACES.mono))).catch(() => { /* the plots stay empty; figures and tables still read */ });
  };
  // Whatever goes wrong while the first page is prepared, a reader is never left with an empty window: after eight
  // seconds everything still held back is shown as it is.
  setTimeout(() => {
    const root = document.documentElement;
    if (root.classList.contains('is-done')) return;
    root.classList.add('is-shown', 'is-done', 'has-page');
    document.querySelectorAll('.is-held').forEach(el => el.classList.remove('is-held'));
  }, 8000);
  await route(true);
  await app.charts;
  document.documentElement.classList.add('is-ready');
  setInterval(refresh, 5 * 60000);
  setInterval(drawAsOf, 60000);
}

start();

// expose the catalog size for QA scripts
window.__vm = { cards: CATALOG.length };
