// Page checks for the deploy gate. Needs Node 18+ and the `playwright` package (qa/package.json).
//
//   node qa/render.mjs --out qa/out/render.json            every route, every range, 1440 / 1280 / 390 wide
//   node qa/render.mjs --widths 390 --ranges 90d,all       a subset
//   node qa/render.mjs --shots qa/out/shots                also save one full-page screenshot per route and width
//   node qa/render.mjs --no-shift                          skip the layout-shift check, and the controls check only warns
//                                                          (hourly data publishes)
//   node qa/render.mjs --probe                             exit 0 if a browser can be launched, 1 if not
//
// Pages are addresses under the site's root (`/omni/markets?range=30d`), served as the host serves them: a page path
// from its own file (<path>/index.html, pipeline/build_pages.py, looked for beside the data folder and in --site), any
// other missing path as 404.html with a 404 status (hosting/wrangler.toml). The sweep moves between states in place, as
// a link or Back does (pushState, then popstate); the layout-shift loads are cold loads of each path.
//
// qa/gate.py --render runs this and merges the result. Run alone, it prints the findings and exits 1 on a
// blocking one.
//
// Routes, card ids and data files are read from site/js/catalog.js. A card names its page as `route`, `tab`
// or `page`; the value is a path (omni/markets) or a page id that the exported navigation maps to a path.
// Pages without catalog cards come from the navigation (Research Library, Data). One more page is derived
// from the data: one market page (<route of mk.table>/<TICKER>).
// The sweep is range by range, each card on its range's own bar. The Interval control (card.js) is visited apart, at the
// first width: a weekly and a monthly view of a flow and a level (INTERVAL_VIEWS), which must draw that bar, name it on
// the control and the unit line, keep the card's headline as the range's own view printed it, and carry it in the
// address. Their figures are not added to the residency check, which sees the same headlines as without them.
//
// Blocking
//   catalog     card ids unique, every card names a route and a data file
//   residency   the owner's rule (v3.1): an identical chart twice blocks (two cards drawing the same series,
//               derived here from the catalog); an identical headline figure on two charts or two stat tiles
//               of the same page blocks, read from the rendered page, when the two unrounded values agree too
//               (card.js data-value; to the cent, or to four decimals for a share or a ratio) or a figure carries
//               none; two different values printed alike by chance only warn (qa/residency.mjs). Cells of data tables are never read, so
//               the statement table, the markets table and ranked tables are exempt. The waterfall's bar-end
//               values count only while its Period is the page default, which is how this sweep visits it.
//               Research and Data pages point at cards and are exempt.
//   console     no console error, page error or failed request in any state
//   cards       every catalog card is on its route (a card that names a page state, only in the state the data is in)
//   empty       no card says "No data yet" while its data file has values; no chart without a single point
//   scroll      the page never scrolls sideways
//   fixture     the FIXTURE DATA bar is never shown
//   links       old #/ links (shared before the site had paths) land on their path with their parameters, drawn, and
//               without a history entry of their own
//   controls    no two options of one card control draw the same figures: at the first width, on every route and range
//               the sweep visits, each card's own controls, its Interval and its toggles are tried in the page by the
//               card's own code (card.js probe and figuresOf: the numbers, rows and buckets a choice would draw and its
//               headline, never its labels), without drawing. It blocks on a push and on a run by hand; an hourly data
//               publish (--no-shift) only warns, as a display fault must never freeze the site's data (the owner, 4 Dec
//               2026). An option the card cannot compute is reported the same way.
//   shift       layout shift: every route loaded cold in installed Chrome at each width of SHIFT_BUDGET, once as
//               served and once with its faces, data and chart library held back by different delays, adds up to
//               no more than the width's budget from navigation until a second after the page has settled
// Warnings: word budgets, banned words, colons in titles, a series drawn on two cards, headline figures printed alike
// by chance, differences from the plan's catalog.
//
// What it reads from the page (keep these hooks): html.is-ready and html.is-done, section.card[data-card=<id>]
// (or id card-<id>), .is-loading, .is-held, .is-empty / .nodata, .card-title, .hl-v (its data-value and data-unit)
// and .hl-l, a waterfall card's model (el.__card.view.bars: text, value, unit), .plot with an
// ECharts instance on .plot-canvas, table rows in .tbl, #fixture.
//
// Browser: Playwright's own Chromium when it is installed, otherwise the installed Google Chrome
// (GitHub's ubuntu runners ship one). VM_BROWSER=chrome forces Chrome; VM_BROWSER=/path/to/binary uses that.

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { residency } from './residency.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);

const argv = process.argv.slice(2);
const opt = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback; };
const SITE = path.resolve(opt('site', path.join(ROOT, 'site')));
const DATA = process.env.VM_SITE_DATA ? path.resolve(process.env.VM_SITE_DATA) : path.join(SITE, 'data');
const OUT = opt('out', null);
const SHOTS = opt('shots', null);
const DUMP = opt('dump', null);            // write what was read from every page state (debugging)
const dump = [];
const WIDTHS = opt('widths', '1440,1280,390').split(',').map(Number);
const RANGES = opt('ranges', '7d,30d,90d,180d,ytd,1y,all').split(',');
const HEIGHT = { 1440: 900, 1280: 800, 390: 844 };

// Routes, card ids and data files all come from site/js/catalog.js. The plan (.cache/plan/01-catalog.md) is
// compared with it when the file is on disk (a warning; the plan is not in the repository).
const PLAN = path.join(ROOT, '.cache', 'plan', '01-catalog.md');
const BANNED = ['revolutionary', 'game-changing', 'notably', 'comprehensive', 'robust', 'landscape', 'delve'];
const BUDGET = { page: 2, section: 1, title: 7, headline: 3, option: 3, info: 50 };
// Layout shift budget per window width (CSS px): the sum of every layout shift of a cold load, from navigation until
// a second after the page has settled. One place for these numbers.
const SHIFT_BUDGET = { 390: 0.02, 1440: 0.02 };
// The Interval's views: [route, card, range, interval], a flow (Overview's volume) and a level (Markets' open interest),
// each weekly where its range draws days and monthly where it draws weeks.
const INTERVAL_VIEWS = [['overview', 'ov.volume', '90d', 'w'], ['overview', 'ov.volume', '1y', 'm'], ['omni/markets', 'mk.oi', '90d', 'w'], ['omni/markets', 'mk.oi', '1y', 'm']];
const routeValue = c => c.route ?? c.tab ?? c.page;
let pagePath = new Map();                 // page id -> path, from the navigation; filled by staticChecks
const routeOf = c => { const v = routeValue(c); return v == null ? v : (pagePath.get(v) ?? v); };
const isSummary = route => /(^|\/)(research|thesis|data|methodology)(\/|$)/.test(route);   // pointer pages: they repeat figures by design
const clean = v => String(v || '').replace(/^#?\/?/, '').replace(/\/$/, '');

const checks = [];
const check = (name, problems, { blocking = true, note = null } = {}) => checks.push({ name, blocking, problems: [...new Set(problems)], note });
const words = s => String(s || '').replace(/\{[^}]+\}/g, 'x').split(/\s+/).filter(w => w && w !== '·' && w !== '/').length;

// ---------------------------------------------------------------- browser

async function launch() {
  const { chromium } = await import('playwright');
  const want = process.env.VM_BROWSER;
  const tries = [];
  if (want && want !== 'chrome' && want !== 'bundled') tries.push(['executable ' + want, { executablePath: want }]);
  if (!want || want === 'bundled') tries.push(['bundled Chromium', {}]);
  if (!want || want === 'chrome') tries.push(['installed Chrome', { channel: 'chrome' }]);
  const errors = [];
  for (const [label, options] of tries) {
    try {
      const browser = await chromium.launch({ headless: true, ...options });
      return { browser, label: `${label} ${browser.version()}` };
    } catch (e) { errors.push(`${label}: ${String(e.message).split('\n')[0]}`); }
  }
  throw new Error('no browser could be launched (' + errors.join('; ') + '). Run: npx playwright install chromium-headless-shell');
}

// ---------------------------------------------------------------- static server

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };

// the folders that hold the page files: the build writes them beside the data folder (its parent), else --site
const PAGE_ROOTS = [...new Set([path.dirname(DATA), SITE])];
const isFile = f => { try { return statSync(f).isFile(); } catch { return false; } };

// The relay stubbed (spec 36): the $VAR page reads `/live/stream` and `/live/state.json` on its own origin. The checks
// run without a relay: this answers both with the relay's own snapshot of nothing launched (relay/hub.js's shape), so
// the page connects quietly and stays on its files, and no console error is a missing relay's.
const RELAY_SNAP = () => JSON.stringify({ t: 'snap', v: 1, epoch: 'stub', seq: 0, at: Date.now(), launch: { at: null, venues: [], chain: null, token: null, distributor: null, burn: [] },
  tk: null, bar: null, bars: [], heads: {}, market: null, src: {}, cover: { chain: null, treasury: null }, gap: {}, events: [], more: 0 });
function wsText(text) {
  const b = Buffer.from(text), n = b.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x81, 127]), Buffer.alloc(4), Buffer.from([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255])]);
  return Buffer.concat([head, b]);
}
function relayStub(server) {
  server.on('upgrade', (req, sock) => {
    if (new URL(req.url, 'http://x').pathname !== '/live/stream') { sock.destroy(); return; }
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sock.write(wsText(RELAY_SNAP()));
    const hb = setInterval(() => { try { sock.write(wsText(JSON.stringify({ t: 'hb', at: Date.now(), seq: 0 }))); } catch { /* gone */ } }, 30000);
    sock.on('data', d => { if ((d[0] & 15) === 8) { try { sock.end(Buffer.from([0x88, 0])); } catch { /* gone */ } } });
    sock.on('close', () => clearInterval(hb));
    sock.on('error', () => clearInterval(hb));
  });
}

function serve() {
  const server = createServer(async (req, res) => {
    if (new URL(req.url, 'http://x').pathname === '/live/state.json') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(RELAY_SNAP()); return; }
    const send = (status, file) => readFile(file).then(body => res.writeHead(status, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }).end(body));
    try {
      const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (rel.startsWith('/data/')) {
        const file = path.normalize(path.join(DATA, rel.slice('/data'.length)));
        if (!file.startsWith(DATA + path.sep)) { res.writeHead(403).end(); return; }
        if (isFile(file)) { await send(200, file); return; }
      } else {
        // as the host does: the file itself, else the page file of the path (a trailing slash is the same page)
        const tries = rel.endsWith('/') ? [rel + 'index.html'] : [rel, rel + '/index.html'];
        for (const root of PAGE_ROOTS) {
          for (const t of tries) {
            const file = path.normalize(path.join(root, t));
            if (!file.startsWith(root + path.sep) && file !== root) continue;
            if (isFile(file)) { await send(200, file); return; }
          }
        }
      }
      const shell = PAGE_ROOTS.map(r => path.join(r, '404.html')).find(isFile);
      if (shell) await send(404, shell); else res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
    } catch { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found'); }
  });
  relayStub(server);
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// ---------------------------------------------------------------- catalog (static)

function seriesKeys(c) {
  const keys = new Set();
  const pre = c.keyPrefix || '';
  const add = list => (list || []).forEach(s => s && s.col && keys.add(`${c.file}:${pre}${s.col}`));
  add(c.series);
  if (c.cumulative) add([c.cumulative]);
  (c.keys || []).forEach(k => keys.add(`${c.file}:${k}`));
  (c.controls || []).forEach(ctl => (ctl.options || []).forEach(o => add(o.set && o.set.series)));
  Object.values(c.byGran || {}).forEach(g => add(g.series));
  (c.panels || []).forEach(p => add(p.series));
  if (c.markers) keys.add(`${c.file}:${c.markers.list}`);
  return keys;
}

function dataPaths(c) {
  // every place in the card's file where its values may live
  const out = new Set();
  const pre = c.keyPrefix || '';
  const add = list => (list || []).forEach(s => s && s.col && out.add(pre + s.col));
  add(c.series);
  (c.controls || []).forEach(ctl => (ctl.options || []).forEach(o => add(o.set && o.set.series)));
  Object.values(c.byGran || {}).forEach(g => add(g.series));
  (c.panels || []).forEach(p => add(p.series));
  (c.keys || []).forEach(k => out.add(k));
  if (c.headline && c.headline.col) out.add(pre + c.headline.col);
  return [...out];
}

const pick = (obj, p) => (p === '*' ? obj : p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj));
const hasValue = v => (Array.isArray(v) ? v.some(hasValue) : v && typeof v === 'object' ? Object.values(v).some(hasValue) : v !== null && v !== undefined);

function fileHasData(c, market) {
  const name = (c.file || '').replace('<TICKER>', market || 'BTC-PERP');
  const file = path.join(DATA, name + '.json');
  if (!existsSync(file)) return false;
  let doc;
  try { doc = JSON.parse(readFileSync(file, 'utf8')); } catch { return false; }
  if (c.requires && !hasValue(pick(doc, c.requires))) return false;
  const paths = dataPaths(c);
  return paths.length ? paths.some(p => hasValue(pick(doc, p))) : hasValue(doc);
}

// Navigation entries exported by the catalog module, whatever the export is called: every object with a string
// id that is not a card. `section` is true for an entry that holds other entries (a rail section header).
function navEntries(cat) {
  const out = [];
  const visit = (node, depth) => {
    if (Array.isArray(node)) { node.forEach(n => visit(n, depth)); return; }
    if (!node || typeof node !== 'object') return;
    const kids = Object.values(node).filter(v => Array.isArray(v) && v.some(x => x && typeof x === 'object' && !Array.isArray(x)));
    if (typeof node.id === 'string' && !('file' in node) && !('info' in node)) {
      out.push({ id: node.id, path: clean(node.path ?? node.route ?? node.href ?? node.id), label: node.label || node.title || '', section: kids.length > 0 });
    } else if (typeof node.label === 'string' && kids.length > 0) out.push({ id: null, path: null, label: node.label, section: true });
    kids.forEach(k => visit(k, depth + 1));
  };
  for (const [name, value] of Object.entries(cat)) if (name !== 'CATALOG' && Array.isArray(value)) visit(value, 0);
  return out;
}

async function staticChecks() {
  // imported from its text, so that it loads as a module whatever package.json sits above it
  const source = await readFile(path.join(SITE, 'js', 'catalog.js'), 'utf8');
  const cat = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  const CATALOG = cat.CATALOG;
  if (!Array.isArray(CATALOG) || !CATALOG.length) throw new Error('site/js/catalog.js exports no CATALOG array');
  // an info text naming the exchanges whose published addresses count (`{exchanges or}`): counted as the page shows it on
  // the chain with the most names, and with none named (publishers.js, generated from the config)
  const pubSrc = await readFile(path.join(SITE, 'js', 'publishers.js'), 'utf8');
  const pub = await import('data:text/javascript;base64,' + Buffer.from(pubSrc).toString('base64'));
  const chains = [null, ...Object.keys(pub.PUBLISHERS)];
  const longest = text => chains.map(ch => pub.fillInfo(text, ch)).sort((a, b) => words(b) - words(a))[0];
  const nav = navEntries(cat);
  pagePath = new Map(nav.filter(n => n.id && !n.section).map(n => [n.id, n.path]));
  const cardRoutes = [...new Set(CATALOG.map(routeOf).filter(Boolean))];
  // routes to visit: every route that holds a card, then the other pages the navigation names
  const guessed = [...new Set(nav.filter(n => n.id && !n.section).map(n => n.path))].filter(r => r && !cardRoutes.includes(r));
  // a page that comes from the data: one market
  const derived = [];
  const marketsRoute = routeOf(CATALOG.find(c => c.id === 'mk.table') || {}) || cardRoutes.find(r => /(^|\/)markets$/.test(r));
  let ticker = existsSync(path.join(DATA, 'market', 'BTC-PERP.json')) ? 'BTC-PERP' : null;
  try { if (!ticker) ticker = JSON.parse(readFileSync(path.join(DATA, 'market', 'index.json'), 'utf8')).tickers[0]; } catch { /* no market files */ }
  if (marketsRoute && ticker) derived.push({ route: `${marketsRoute}/${ticker}`, what: `the market page of ${ticker}` });
  const problems = [];
  const ids = CATALOG.map(c => c.id);
  ids.filter((id, i) => ids.indexOf(id) !== i).forEach(id => problems.push(`card id ${id} appears twice`));
  CATALOG.filter(c => !routeOf(c)).forEach(c => problems.push(`card ${c.id} names no route`));
  CATALOG.filter(c => !c.file && !c.files).forEach(c => problems.push(`card ${c.id} names no data file`));
  check('catalog: card ids unique, every card has a route and a data file', problems, { note: `${ids.length} cards on ${cardRoutes.length} routes (${cardRoutes.join(', ')})` });
  if (existsSync(PLAN)) {
    // the plan keeps superseded tables under its amendments, so only one direction is meaningful:
    // a card the catalog has that the plan never names
    const named = new Set([...readFileSync(PLAN, 'utf8').matchAll(/`([a-z]+\.[a-z0-9_]+)`/g)].map(m => m[1]));
    const diff = ids.filter(id => !named.has(id)).map(id => `catalog card ${id} is not named anywhere in the plan`);
    check('catalog: every card is named in the plan (.cache/plan/01-catalog.md)', diff, { blocking: false, note: `${named.size} card ids in the plan` });
  }

  // Residency (rule 3): no identical chart, table or printed headline figure twice.
  const owner = new Map(), heads = new Map(), same = [], shared = [], charts = new Map();
  for (const c of CATALOG) {
    // a card on the summary page that names its home card (`pointer`) is that card's copy by design; so is a card that
    // is another card's days as a table (`tableOf`: the owner's call, 4 Dec 2026, "daily buyback table should belong
    // independently", var.burn_days under var.burn)
    if (c.pointer || c.tableOf) continue;
    const keys = [...seriesKeys(c)].sort();
    const signature = keys.join('|');
    if (keys.length) {
      if (charts.has(signature)) same.push(`${charts.get(signature)} and ${c.id} draw the same series (${keys.join(', ')})`);
      else charts.set(signature, c.id);
    }
    for (const k of keys) {
      if (owner.has(k) && owner.get(k) !== c.id) shared.push(`series ${k} is on ${owner.get(k)} and ${c.id}`);
      else owner.set(k, c.id);
    }
    // what a card prints as its figure: a chart's headline rule, or a stat tile's figure path
    const fig = c.headline ? `${c.file}:${c.keyPrefix || ''}${c.headline.col || signature}:${c.headline.rule}`
      : c.figure ? `${c.file}:${c.figure.path}${c.figure.of ? '/' + c.figure.of : ''}` : null;
    if (fig) {
      const h = `${routeOf(c)}|${fig}`;      // the rule is per page
      if (heads.has(h)) same.push(`${routeOf(c)}: ${heads.get(h)} and ${c.id} print the same figure (${fig})`);
      heads.set(h, c.id);
    }
  }
  check('residency: no identical chart, and no figure defined twice on one page (catalog)', same, { note: `${owner.size} series keys, ${heads.size} figures on tiles and chart headlines` });
  if (shared.length) check('residency: a series drawn on two cards (allowed only where the charts differ)', shared, { blocking: false });

  // copy: warnings only
  const copy = [];
  const banned = (where, text) => BANNED.forEach(w => { if (new RegExp(`\\b${w}\\b`, 'i').test(String(text || ''))) copy.push(`banned word "${w}" in ${where}`); });
  nav.forEach(n => { const cap = n.section ? BUDGET.section : BUDGET.page; if (n.label && words(n.label) > cap) copy.push(`${n.section ? 'section header' : 'page label'} over ${cap} word${cap > 1 ? 's' : ''}: ${n.label}`); });
  for (const c of CATALOG) {
    if (words(c.title) > BUDGET.title) copy.push(`${c.id}: title over ${BUDGET.title} words (${words(c.title)}): ${c.title}`);
    if (/[:?]/.test(c.title || '')) copy.push(`${c.id}: title has a colon or a question mark: ${c.title}`);
    if (words(longest(c.info)) > BUDGET.info) copy.push(`${c.id}: info text over ${BUDGET.info} words (${words(longest(c.info))})`);
    if (c.headline && c.headline.label && words(c.headline.label) > BUDGET.headline) copy.push(`${c.id}: headline label over ${BUDGET.headline} words: ${c.headline.label}`);
    (c.controls || []).forEach(ctl => (ctl.options || []).forEach(o => { if (words(o.label) > BUDGET.option) copy.push(`${c.id}: control option over ${BUDGET.option} words: ${o.label}`); }));
    (c.panels || []).forEach(p => { if (/[:?]/.test(p.title || '')) copy.push(`${c.id}: panel title has a colon: ${p.title}`); });
    banned(`${c.id} title`, c.title); banned(`${c.id} info`, c.info); banned(`${c.id} source`, c.source);
  }
  check('copy: word budgets, banned words, colons in titles (catalog)', copy, { blocking: false });
  const waterfalls = CATALOG.filter(c => c.form === 'waterfall').map(c => c.id);
  const tiles = new Set(CATALOG.filter(c => c.form === 'stat').map(c => c.id));
  // old #/ links to visit: the front page, a page with a range, a market, a card on its page, a route of an earlier version
  const home = (nav.find(n => n.id && !n.section) || {}).path;
  const card = CATALOG.find(c => routeOf(c) && routeOf(c) !== home && routeOf(c) !== marketsRoute && !c.only && !c.page && !c.requires && !c.foldsInto && !c.hideEmpty);
  const legacy = [];
  if (home) legacy.push({ link: `#/${home}?range=7d`, path: `/${home}`, params: { range: '7d' } });
  if (marketsRoute) legacy.push({ link: `#/${marketsRoute}?range=30d`, path: `/${marketsRoute}`, params: { range: '30d' } });
  if (marketsRoute && ticker) legacy.push({ link: `#/${marketsRoute}/${ticker}?range=30d`, path: `/${marketsRoute}/${ticker}`, params: { range: '30d' } });
  if (card) legacy.push({ link: `#/${routeOf(card)}?card=${card.id}&range=all`, path: `/${routeOf(card)}`, params: { card: card.id, range: 'all' } });
  const old = Object.entries(cat.ROUTE_ALIAS || {}).find(([, to]) => to === marketsRoute);
  if (old && ticker) legacy.push({ link: `#/${old[0]}/${ticker}`, path: `/${marketsRoute}/${ticker}`, params: {} });
  // A page with two states ($VAR: before launch and live) shows a card that names a `state` only in that state: live once
  // the page's state file has a value at its `live` path. In a preview build the switch in index.html names the file
  // served in its place (preview/build_sites.py). Every card of the state the data is in is expected.
  const pages = Array.isArray(cat.PAGES) ? cat.PAGES : [];
  const sw = /<meta name="vm-preview" content="([a-z_]+)=(preview\/[a-z0-9-]+\.json)">/.exec(readFileSync(path.join(SITE, 'index.html'), 'utf8'));
  const stateDoc = name => {
    try { return JSON.parse(readFileSync(sw && sw[1] === name ? path.join(SITE, sw[2]) : path.join(DATA, name + '.json'), 'utf8')); } catch { return null; }
  };
  const inState = c => {
    const page = c.state && pages.find(p => p.id === c.tab);
    if (!page || !page.state) return true;
    return (c.state === 'live') === hasValue(pick(stateDoc(page.state.file), page.state.live));
  };
  return { CATALOG, cardRoutes, guessed, derived, waterfalls, tiles, legacy, home, inState };
}

// ---------------------------------------------------------------- old links

// Each old #/ link loaded cold in a page of its own, as a reader following a tweet does: it must end on its path with
// its parameters, with the page drawn and no history entry beyond the one a plain path makes.
async function legacySweep(browser, base, cases, home) {
  const problems = [];
  const visit = async link => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e.message).slice(0, 160)));
    const traffic = { open: 0 };
    page.on('request', r => { if (counted(r)) traffic.open++; });
    const done = r => { if (counted(r)) traffic.open = Math.max(0, traffic.open - 1); };
    page.on('requestfinished', done);
    page.on('requestfailed', done);
    try {
      await page.goto(base + link, { waitUntil: 'load' });
      await settle(page, traffic);
      return { ...(await page.evaluate(() => ({ path: location.pathname, search: location.search, hash: location.hash, length: history.length,
        title: (document.getElementById('title') || {}).textContent || '', cards: document.querySelectorAll('section.card:not([hidden])').length }))), errors };
    } finally { await context.close(); }
  };
  const plain = home ? await visit(home) : null;
  for (const c of cases) {
    const r = await visit(c.link);
    const q = new URLSearchParams(r.search);
    const wrong = [];
    if (r.path !== c.path) wrong.push(`path ${r.path}, not ${c.path}`);
    Object.entries(c.params).forEach(([k, v]) => { if (q.get(k) !== v) wrong.push(`${k}=${q.get(k)}, not ${v}`); });
    if (r.hash) wrong.push(`the address keeps ${r.hash}`);
    if (plain && r.length !== plain.length) wrong.push(`history holds ${r.length} entries, a plain path ${plain.length}`);
    if (!r.title.trim() || !r.cards) wrong.push('the page is not drawn');
    if (r.errors.length) wrong.push(`page error: ${r.errors[0]}`);
    if (wrong.length) problems.push(`${c.link}: ${wrong.join('; ')}`);
  }
  return { problems, note: `${cases.length} old links (${cases.map(c => c.link).join(', ')})` };
}

// ---------------------------------------------------------------- one page state

const inspect = waterfalls => {
  const text = el => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
  const cards = [...document.querySelectorAll('section.card')].map(el => {
    const id = el.getAttribute('data-card') || el.id.replace(/^card-/, '');
    // a waterfall draws the value at each bar's end on the canvas: read the text elements it drew
    let barEnds = [];
    if (waterfalls.includes(id) && window.echarts) {
      // each bar end's unrounded value from the card's own model (card.js buildWaterfall `value`), matched by its text
      const bars = (el.__card && el.__card.view && el.__card.view.bars) || [];
      for (const host of el.querySelectorAll('.plot-canvas, .plot')) {
        const inst = window.echarts.getInstanceByDom(host);
        if (!inst) continue;
        barEnds = inst.getZr().storage.getDisplayList().map(e => e.style && e.style.text).filter(t => typeof t === 'string' && /\d/.test(t)).map(t => t.trim())
          .map(t => { const b = bars.find(x => x.text === t && Number.isFinite(x.value)); return { text: t, value: b ? b.value : null, unit: b ? b.unit : null }; });
        break;
      }
    }
    const plots = [...el.querySelectorAll('.plot')].map(p => {
      const host = p.querySelector('.plot-canvas') || p;
      const inst = window.echarts && (window.echarts.getInstanceByDom(host) || window.echarts.getInstanceByDom(p));
      let points = null;
      if (inst) {
        points = 0;
        for (const s of inst.getOption().series || []) {
          for (const d of s.data || []) {
            const v = d && typeof d === 'object' && !Array.isArray(d) ? d.value : d;
            const last = Array.isArray(v) ? v.filter(x => x !== null && x !== undefined && x !== '-') : [v];
            if (Array.isArray(v) ? last.length >= 2 || (last.length === 1 && typeof last[0] === 'number') : (v !== null && v !== undefined && v !== '-')) points++;
          }
        }
      }
      const r = p.getBoundingClientRect();
      return { points, w: Math.round(r.width), h: Math.round(r.height), canvas: !!p.querySelector('canvas') };
    });
    return {
      id, barEnds,
      hidden: el.hidden || getComputedStyle(el).display === 'none',
      empty: el.classList.contains('is-empty') || !!el.querySelector('.nodata'),
      nodata: text(el.querySelector('.nodata')),
      loading: el.classList.contains('is-loading'),
      title: text(el.querySelector('.card-title')),
      headline: text(el.querySelector('.hl-v')), headlineLabel: text(el.querySelector('.hl-l')),
      // each printed headline figure with the unrounded value card.js sets beside it (data-value, data-unit), or none
      figures: [...el.querySelectorAll('.hl-v, .stat-v')].map(f => ({ text: text(f), value: f.dataset.value != null && f.dataset.value !== '' ? Number(f.dataset.value) : null, unit: f.dataset.unit || null })).filter(f => f.text),
      rows: el.querySelectorAll('.tbl tbody tr, tbody tr, [role="row"]:not(.th-head), .method-row:not([hidden])').length,
      cells: el.querySelectorAll('.heat-cell, .hm-cell, [data-cell]').length,
      plots,
    };
  });
  const de = document.documentElement;
  const fx = document.getElementById('fixture');
  return {
    cards, at: location.pathname + location.search, title: document.title,
    scrollWidth: de.scrollWidth, clientWidth: de.clientWidth,
    fixture: !!fx && !fx.hidden,
    stale: !!document.querySelector('.asof.is-stale'),
    widest: de.scrollWidth > de.clientWidth + 1
      ? [...document.querySelectorAll('body *')].filter(e => e.getBoundingClientRect().right > de.clientWidth + 1).slice(0, 3)
        .map(e => `${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''}${e.className && typeof e.className === 'string' ? '.' + e.className.trim().split(/\s+/).join('.') : ''}`)
      : [],
  };
};

// a request the page waits on: not the $VAR page's relay socket, which stays open by design (spec 36)
const counted = r => r.resourceType() !== 'websocket';

async function settle(page, traffic) {
  // no request in flight, no card still loading, then two frames for the charts
  const deadline = Date.now() + 15000;
  let quiet = 0;
  while (Date.now() < deadline) {
    const loading = await page.evaluate(() => { const de = document.documentElement; return !de.classList.contains('is-ready') || !de.classList.contains('is-done') || !!document.querySelector('.card.is-loading, .is-held') || !document.querySelector('section.card'); });
    if (!loading && traffic.open === 0) { if (++quiet >= 2) break; } else quiet = 0;
    await page.waitForTimeout(60);
  }
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  return Date.now() < deadline;
}

// ---------------------------------------------------------------- layout shift

// Held back on the second load of each route, by kind of file: a page must not move whatever arrives first. A data
// file's delay is fixed by its name, so the files of one page arrive in a set, mixed order.
const HOLD = url => {
  const rel = new URL(url).pathname;
  if (rel.startsWith('/fonts/')) return 700;
  if (rel.startsWith('/vendor/')) return 900;
  if (rel.startsWith('/data/')) return 150 + [...rel].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 997, 7) % 450;
  return 0;
};

// Every layout shift of one cold load, from navigation until a second after the page has settled.
async function shiftsOf(browser, base, route, width, held) {
  const context = await browser.newContext({ viewport: { width, height: HEIGHT[width] || 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const traffic = { open: 0 };
  page.on('request', r => { if (counted(r)) traffic.open++; });
  const done = r => { if (counted(r)) traffic.open = Math.max(0, traffic.open - 1); };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  if (held) await page.route('**/*', async r => { const ms = HOLD(r.request().url()); if (ms) await new Promise(z => setTimeout(z, ms)); await r.continue(); });
  await page.addInitScript(() => {
    window.__shifts = [];
    const name = n => (n && n.nodeType === 1 ? n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (typeof n.className === 'string' && n.className.trim() ? '.' + n.className.trim().split(/\s+/).slice(0, 2).join('.') : '') : n ? 'text' : '?');
    new PerformanceObserver(list => list.getEntries().forEach(e => {
      if (!e.hadRecentInput) window.__shifts.push({ value: e.value, at: Math.round(e.startTime), sources: (e.sources || []).map(x => name(x.node)) });
    })).observe({ type: 'layout-shift', buffered: true });
  });
  try {
    await page.goto(`${base}${route}`, { waitUntil: 'load' });
    const ok = await settle(page, traffic);
    await page.waitForTimeout(1000);
    const shifts = await page.evaluate(() => window.__shifts);
    return { ok, total: shifts.reduce((a, x) => a + x.value, 0), shifts };
  } finally { await context.close(); }
}

async function shiftSweep(base, routes) {
  const problems = [], rows = [];
  let browser;
  // with the scrollbars a desktop browser draws (Playwright hides them by default), so a scrollbar that comes or goes
  // while the page loads shows as the shift it is
  try { browser = await (await import('playwright')).chromium.launch({ channel: 'chrome', headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] }); }
  catch (e) { return { problems: [`installed Chrome could not be launched for the layout-shift check: ${String(e.message).split('\n')[0]}`], note: null }; }
  const version = browser.version();
  try {
    for (const width of Object.keys(SHIFT_BUDGET).map(Number)) {
      for (const route of routes) {
        for (const held of [false, true]) {
          // a load over the budget is taken once more: a shift in the page repeats, a busy machine does not
          let r = await shiftsOf(browser, base, route, width, held);
          if (!r.ok || r.total > SHIFT_BUDGET[width]) r = await shiftsOf(browser, base, route, width, held);
          const where = `${route} @${width}${held ? ', files held back' : ''}`;
          rows.push(r.total);
          if (!r.ok) problems.push(`${where}: the page did not settle within 15 seconds`);
          if (r.total > SHIFT_BUDGET[width]) {
            const worst = r.shifts.slice().sort((a, b) => b.value - a.value).slice(0, 3).map(x => `${x.value.toFixed(3)} at ${x.at} ms (${x.sources.join(', ') || 'no source'})`);
            problems.push(`${where}: layout shift ${r.total.toFixed(3)} over the budget of ${SHIFT_BUDGET[width]}; ${worst.join('; ')}`);
          }
        }
      }
    }
  } finally { await browser.close(); }
  return { problems, note: `${rows.length} cold loads in Chrome ${version} (${routes.length} routes x ${Object.keys(SHIFT_BUDGET).length} widths x 2), largest total ${Math.max(0, ...rows).toFixed(4)}; budgets ${JSON.stringify(SHIFT_BUDGET)}` };
}

// ---------------------------------------------------------------- main

async function main() {
  if (argv.includes('--probe')) {
    try { const { browser, label } = await launch(); await browser.close(); console.log('browser ok: ' + label); process.exit(0); }
    catch (e) { console.log(String(e.message)); process.exit(1); }
  }
  const started = Date.now();
  if (!existsSync(path.join(SITE, 'index.html'))) throw new Error(`no index.html in ${SITE}`);
  const { CATALOG, cardRoutes, guessed, derived, waterfalls, tiles, legacy, home, inState } = await staticChecks();
  const byId = new Map(CATALOG.map(c => [c.id, c]));
  const routes = (opt('routes', null) ? opt('routes').split(',') : cardRoutes.concat(guessed, derived.map(d => d.route)));
  const notRoutes = new Set();

  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}/`;
  const { browser, label } = await launch();
  const found = { console: [], empty: [], blank: [], scroll: [], fixture: [], settle: [], missing: [], headline: new Map(), budget: [], inspect: [], interval: [], controls: [] };
  const tried = { controls: 0, options: 0, seconds: 0 };
  // the headline figures of the Interval's cards on their range's own bar, for the views that change only the bar
  const ownFigures = new Map();
  let states = 0, stale = false, intervalStates = 0, intervalSeconds = 0;

  let unsettled = 0;
  visit: for (const width of WIDTHS) {
    const context = await browser.newContext({ viewport: { width, height: HEIGHT[width] || 900 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
    const page = await context.newPage();
    const traffic = { open: 0 };
    let where = 'start';
    page.on('request', r => { if (counted(r)) traffic.open++; });
    const done = r => { if (counted(r)) traffic.open = Math.max(0, traffic.open - 1); };
    page.on('requestfinished', done);
    page.on('requestfailed', req => { done(req); found.console.push(`${where}: request failed ${req.url().replace(base, '')} (${req.failure() ? req.failure().errorText : ''})`); });
    page.on('response', res => {
      if (res.status() < 400) return;
      const rel = res.url().replace(base, '').split('?')[0];
      found.console.push(`${where}: HTTP ${res.status()} for ${rel}`);
    });
    page.on('console', msg => { if (msg.type() === 'error' && !/Failed to load resource/.test(msg.text())) found.console.push(`${where}: console error: ${msg.text().slice(0, 200)}`); });
    page.on('pageerror', err => found.console.push(`${where}: page error: ${String(err.message).slice(0, 200)}`));

    await page.goto(base + 'overview?range=90d', { waitUntil: 'load' });
    await settle(page, traffic);
    for (const route of routes) {
      for (const range of RANGES) {
        where = `${route} ${range} @${width}`;
        // in place, as a link or Back moves the page: a new history entry, then popstate
        await page.evaluate(h => { history.pushState(null, '', h); dispatchEvent(new PopStateEvent('popstate', { state: null })); }, `/${route}?range=${range}`);
        const ok = await settle(page, traffic);
        if (!ok) {
          found.settle.push(`${where}: the page did not settle within 15 seconds`);
          if (++unsettled >= 3) { found.settle.push('three states in a row did not settle: the remaining states were not visited'); break visit; }
        } else unsettled = 0;
        const s = await page.evaluate(inspect, waterfalls);
        states++;
        if (DUMP) dump.push({ route, range, width, ...s });
        stale = stale || s.stale;
        if (!s.at.startsWith(`/${route}`)) {
          // a page name taken from the navigation that the router does not know is simply not a route
          if (guessed.includes(route)) { notRoutes.add(route); states--; break; }
          const d = derived.find(x => x.route === route);
          found.settle.push(d ? `/${route} (${d.what}) is not a page: the router went to ${s.at}` : `${where}: the router went to ${s.at}`);
          if (d) { notRoutes.add(route); states--; break; }
        }
        if (s.fixture) found.fixture.push(`${where}: the FIXTURE DATA bar is showing`);
        if (s.scrollWidth > s.clientWidth + 1) found.scroll.push(`${where}: page is ${s.scrollWidth}px wide in a ${s.clientWidth}px viewport (${s.widest.join(', ')})`);
        const visible = s.cards.filter(c => !c.hidden);
        if (!visible.length) found.empty.push(`${where}: no card on the page`);
        // a card flagged `page: true` lives on the sub-pages of its route (the market page), not on the route itself,
        // and each of its panels is a card there (`<id>.<panel>`). A card with `only` belongs to one scope or one
        // filter value; this sweep visits the default scope, so only the cards of `all.all` are expected.
        // a card flagged `hideEmpty` stays off the page until its series exists, so its absence is not a fault
        const inDefault = c => !c.hideEmpty && (!c.only || c.only.scope === 'all.all') && inState(c);
        for (const c of CATALOG.filter(c => !c.requires && inDefault(c) && (c.page === true ? route.startsWith(routeOf(c) + '/') : routeOf(c) === route))) {
          if (s.cards.some(x => (x.id === c.id || (c.page === true && String(x.id).startsWith(c.id + '.'))) && !x.hidden)) continue;
          found.missing.push(`${route}: card ${c.id} is not on the page`);
        }
        if (width === WIDTHS[0]) for (const [r, id, rg] of INTERVAL_VIEWS) if (r === route && rg === range) { const c = visible.find(x => x.id === id); if (c) ownFigures.set(`${route}|${range}|${id}`, JSON.stringify(c.figures)); }
        // every option of every card control, at the first width: two options that draw the same figures (card.js probe)
        if (width === WIDTHS[0]) {
          const t0 = Date.now();
          const probes = await page.evaluate(async () => {
            const out = [];
            for (const el of document.querySelectorAll('section.card')) {
              const card = el.__card;
              if (!card || typeof card.probe !== 'function' || el.hidden) continue;
              out.push({ id: el.getAttribute('data-card') || el.id.replace(/^card-/, ''), controls: await card.probe() });
            }
            return out;
          });
          tried.seconds += (Date.now() - t0) / 1000;
          for (const p of probes) {
            for (const c of p.controls) {
              tried.controls++;
              tried.options += c.options.length;
              const by = new Map();
              c.options.forEach(o => { if (!by.has(o.sig)) by.set(o.sig, []); by.get(o.sig).push(o.label); });
              c.options.filter(o => /^error: /.test(o.sig)).forEach(o => found.controls.push(`${route} ${range}: ${p.id} ${c.label} ${o.label} could not be computed (${o.sig.slice(7, 120)})`));
              for (const [sig, labels] of by) if (labels.length > 1 && !/^error: /.test(sig)) found.controls.push(`${route} ${range}: ${p.id} ${c.label}: ${labels.join(' and ')} draw the same figures`);
            }
          }
        }
        for (const c of visible) {
          const entry = byId.get(c.id);
          if (c.empty) {
            const has = entry ? fileHasData(entry) : true;      // a page without catalog cards (research, data, a market) always has data
            if (has) found.empty.push(`${where}: card ${c.id} says "${c.nodata || 'empty'}" but ${entry ? entry.file + '.json has values' : 'its page has data'}`);
            continue;
          }
          if (((!entry && isSummary(route) && c.plots.length === 0) || (entry && entry.form === 'table')) && c.rows === 0) found.empty.push(`${where}: card ${c.id} has no rows`);
          c.plots.forEach((p, i) => {
            if (p.points === 0) found.blank.push(`${where}: card ${c.id} chart ${i + 1} has no point`);
            else if (p.points === null && !p.canvas) found.inspect.push(`${c.id}: chart ${i + 1} could not be inspected`);
            if (p.w < 40 || p.h < 40) found.blank.push(`${where}: card ${c.id} chart ${i + 1} is ${p.w}x${p.h}px`);
          });
          if (entry) {
            if (words(c.title) > BUDGET.title) found.budget.push(`${c.id}: rendered title over ${BUDGET.title} words: ${c.title}`);
            if (c.headlineLabel && words(c.headlineLabel) > BUDGET.headline) found.budget.push(`${c.id}: headline label over ${BUDGET.headline} words: ${c.headlineLabel}`);
            if (!isSummary(route)) {
              // figures of this page: stat tiles, chart headlines, and the waterfall's bar ends (its Period is the default here)
              for (const f of c.figures.concat(c.barEnds || [])) {
                const key = `${route}|${range}@${width}|${f.text}`;
                if (!found.headline.has(key)) found.headline.set(key, new Map());
                const was = found.headline.get(key).get(c.id);
                // a card printing the text twice keeps a value only if both carry the same one
                found.headline.get(key).set(c.id, was && (was.value !== f.value) ? { value: null, unit: f.unit } : { value: f.value, unit: f.unit });
              }
            }
          }
        }
        if (SHOTS && range === '90d') {
          await mkdir(SHOTS, { recursive: true });
          await page.screenshot({ path: path.join(SHOTS, `${route}-${width}.png`), fullPage: true });
        }
      }
    }
    // the Interval's views, at the first width: a link to the card with its interval, as a reader's copied link opens
    if (width === WIDTHS[0]) {
      const t0 = Date.now();
      for (const [route, id, range, g] of INTERVAL_VIEWS) {
        if (!routes.includes(route) || notRoutes.has(route) || !RANGES.includes(range)) continue;
        where = `${route} ${range} @${width}, ${id} interval=${g}`;
        await page.evaluate(h => { history.pushState(null, '', h); dispatchEvent(new PopStateEvent('popstate', { state: null })); }, `/${route}?range=${range}&card=${id}&interval=${g}`);
        if (!await settle(page, traffic)) { found.interval.push(`${where}: the page did not settle within 15 seconds`); continue; }
        intervalStates++;
        const s = await page.evaluate(inspect, waterfalls);
        const c = s.cards.find(x => x.id === id && !x.hidden);
        const v = await page.evaluate(k => {
          const el = document.querySelector(`section.card[data-card="${k}"]`), m = el && el.__card && el.__card.view;
          const ctl = el ? [...el.querySelectorAll('.card-ctl .ctl.is-iv')].map(b => b.getAttribute('aria-label')) : [];
          return { grain: m ? m.grain : null, unit: m ? m.unitLabel : null, ctl, search: location.search };
        }, id);
        const name = { w: 'Weekly', m: 'Monthly' }[g], word = { w: 'week', m: 'month' }[g];
        if (!c) { found.interval.push(`${where}: the card is not on the page`); continue; }
        if (v.grain !== g) found.interval.push(`${where}: the chart draws ${v.grain} bars`);
        if (v.ctl.length !== 1 || v.ctl[0] !== `Interval: ${name}`) found.interval.push(`${where}: the control reads ${JSON.stringify(v.ctl)}, not "Interval: ${name}"`);
        if (!new RegExp(`\\b${word}\\b`).test(v.unit || '')) found.interval.push(`${where}: the unit line reads "${v.unit}"`);
        if (!c.plots.length || c.plots.some(p => !p.points)) found.interval.push(`${where}: the chart has no point`);
        if (new URLSearchParams(v.search).get('interval') !== g) found.interval.push(`${where}: the address reads ${v.search}`);
        const own = ownFigures.get(`${route}|${range}|${id}`);
        if (own === undefined) found.interval.push(`${where}: no headline of the range's own view to compare with`);
        else if (own !== JSON.stringify(c.figures)) found.interval.push(`${where}: the headline changed with the interval: ${own} against ${JSON.stringify(c.figures)}`);
      }
      intervalSeconds = (Date.now() - t0) / 1000;
    }
    await context.close();
  }
  const links = await legacySweep(browser, base, legacy, home);
  await browser.close();
  // The layout-shift check runs when the code changes (a push, a run by hand, a local run). An hourly data publish
  // passes --no-shift: it must never be held by a check that data does not change.
  const shift = argv.includes('--no-shift')
    ? { problems: [], note: 'not run on this publish (--no-shift): it runs on every push and every run by hand' }
    : await shiftSweep(base, routes.filter(r => !notRoutes.has(r)));
  server.close();

  const collapse = list => { const m = new Map(); list.forEach(x => m.set(x, (m.get(x) || 0) + 1)); return [...m.keys()]; };
  const visited = routes.filter(r => !notRoutes.has(r));
  const note = `${states} page states (${visited.length} routes x ${RANGES.length} ranges x ${WIDTHS.length} widths: ${visited.join(', ')}) in ${label}`;
  check('page: every route, range and width settles on its route', collapse(found.settle), { note });
  check('page: no console error, page error or failed request', collapse(found.console), { note });
  check('page: every catalog card is on its route', collapse(found.missing));

  check('page: no empty card where data exists', collapse(found.empty));
  check('page: no chart without a point', collapse(found.blank));
  check('page: no horizontal page scroll', collapse(found.scroll));
  check('page: the fixture bar is never shown', collapse(found.fixture));
  check('page: old #/ links land on their path with their parameters, in one history entry', links.problems, { note: links.note });
  check('page: no layout shift over the budget on any route, at a phone and a desktop width', shift.problems, { note: shift.note });
  // an hourly data publish (--no-shift) only warns: a control that changes nothing is a display fault, and the owner has
  // ruled out freezing the site's data over one (4 Dec 2026); a push or a run by hand blocks on it
  check('page: no card control offers two options that draw the same figures', collapse(found.controls),
    { blocking: !argv.includes('--no-shift'), note: `${tried.controls} controls, ${tried.options} options on ${routes.length} routes x ${RANGES.length} ranges at ${WIDTHS[0]} px in ${tried.seconds.toFixed(1)}s${argv.includes('--no-shift') ? ' (an hourly publish: a warning)' : ''}` });
  check('page: the Interval draws a weekly and a monthly view, named on the control, the unit line and the address, with the headline unchanged', found.interval,
    { note: `${intervalStates} views (${INTERVAL_VIEWS.map(([, id, r, g]) => `${id} ${r} ${g}`).join(', ')}) at ${WIDTHS[0]} px in ${intervalSeconds.toFixed(1)}s` });
  // qa/accept.json may list pairs of cards whose figures are allowed to coincide: {"headline": [{"cards": ["a.x", "b.y"], "reason": "..."}]}
  let waived = [];
  try { waived = (JSON.parse(readFileSync(path.join(HERE, 'accept.json'), 'utf8')).headline || []).map(w => [...(w.cards || [])].sort().join(' and ')); } catch { /* none */ }
  // a headline figure printed on two cards (qa/residency.mjs): the same text with at least three digits blocks when the
  // unrounded values agree or one carries none; two different values printed alike only warn
  const kind = id => (tiles.has(id) ? 'tile ' : waterfalls.includes(id) ? 'waterfall ' : 'chart ') + id;
  const res = residency(found.headline, waived, kind);
  check('residency: no headline figure on two charts or tiles of the same page (rendered)', res.repeated);
  if (res.waived.length) check('residency: coinciding figures accepted in qa/accept.json', res.waived, { blocking: false });
  if (res.chance.length) check('residency: headline figures printed alike by chance (different values)', res.chance, { blocking: false });
  if (res.short.length) check('residency: short figures that coincide on a page', res.short, { blocking: false });
  check('copy: rendered word budgets', collapse(found.budget), { blocking: false });
  if (found.inspect.length) check('page: charts that could not be inspected', collapse(found.inspect), { blocking: false });
  if (stale) check('page: the as-of label reads stale', ['the header shows "stale": data_as_of is older than stale_after_minutes'], { blocking: false });

  if (DUMP) await writeFile(DUMP, JSON.stringify(dump, null, 1));
  const result = { ok: !checks.some(c => c.blocking && c.problems.length), states, browser: label, seconds: Math.round((Date.now() - started) / 1000), checks };
  if (OUT) { await mkdir(path.dirname(path.resolve(OUT)), { recursive: true }); await writeFile(OUT, JSON.stringify(result, null, 1)); }
  for (const c of checks) {
    console.log(`${c.problems.length ? (c.blocking ? 'FAIL' : 'warn') : 'pass'}  ${c.name}${c.note ? '  ·  ' + c.note : ''}`);
    c.problems.slice(0, 10).forEach(p => console.log('      ' + p));
    if (c.problems.length > 10) console.log(`      ... and ${c.problems.length - 10} more`);
  }
  console.log(`render: ${result.ok ? 'PASS' : 'FAIL'} in ${result.seconds}s`);
  process.exit(result.ok ? 0 : 1);
}

main().catch(async err => {
  const result = { ok: false, states: 0, checks: [{ name: 'page: render.mjs ran', blocking: true, problems: [String(err && err.message || err).slice(0, 400)], note: null }] };
  if (OUT) { try { await mkdir(path.dirname(path.resolve(OUT)), { recursive: true }); await writeFile(OUT, JSON.stringify(result, null, 1)); } catch { /* nothing more to do */ } }
  console.error('render: could not run: ' + (err && err.stack || err));
  process.exit(2);
});
