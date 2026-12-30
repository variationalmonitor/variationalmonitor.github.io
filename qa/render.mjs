// Page checks for the deploy gate. Needs Node 18+ and the `playwright` package (qa/package.json).
//
//   node qa/render.mjs --out qa/out/render.json            every route, every range, 1440 / 1280 / 390 wide
//   node qa/render.mjs --widths 390 --ranges 90d,all       a subset
//   node qa/render.mjs --shots qa/out/shots                also save one full-page screenshot per route and width
//   node qa/render.mjs --no-shift                          skip the layout-shift check, and the controls check only warns
//                                                          (hourly data publishes)
//   node qa/render.mjs --probe                             exit 0 if a browser can be launched, 1 if not
//   node qa/render.mjs --launch-only                       only the $VAR launch states (a local check; the gate runs all)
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
//   chart-free  Research Library and Data, loaded cold, download no chart library, and a link followed from them to the
//               front page draws its charts (audit E06)
//   controls    no two options of one card control draw the same figures: at the first width, on every route and range
//               the sweep visits, each card's own controls, its Interval and its toggles are tried in the page by the
//               card's own code (card.js probe and figuresOf: the numbers, rows and buckets a choice would draw and its
//               headline, never its labels), without drawing. It blocks on a push and on a run by hand; an hourly data
//               publish (--no-shift) only warns, as a display fault must never freeze the site's data (the owner, 4 Dec
//               2026). An option the card cannot compute is reported the same way.
//   shift       layout shift: every route loaded cold in installed Chrome at each width of SHIFT_BUDGET, once as
//               served and once with its faces, data and chart library held back by different delays, adds up to
//               no more than the width's budget from navigation until a second after the page has settled
//   launch      the four $VAR pages after launch, each opened in a fresh tab against a stubbed relay, on every push and
//               run by hand (not on an hourly publish, --no-shift), on the rehearsal's clock: the first trade with no
//               token, the token named with the ledger live on day one and on day fourteen (relay5's fields), day one on
//               relay4, a stale feed (neither the relay's socket nor its snapshot answers: the hourly file, `As of`), the
//               ledger behind with the treasury reader down, and a reset (every socket closed 1012, a new epoch whose
//               ledger is null: no figure of the old epoch stands). The fixtures are outside the deployed tree: the two
//               rehearsal sites' files (preview/var-rehearsal-day1.json, preview/var-rehearsal.json) as the relay's
//               snapshot and the hourly fallback file would carry them, and the treasury agreement fixture
//               (tests/fixtures/var_treasury_agree.json.gz) as data/var_treasury.json. Each page shows its cards, every
//               chart with points, the header `Live` (`As of` on the stale feed) and never `Live` over no card, with no
//               console error (audit B14: the Buyback and Burn page opened with no card under `Live`, B07)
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
import { residency, reportOverlap } from './residency.mjs';
import { termsUnderReview, announcementState } from './var-review.mjs';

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
// `relay`: the snapshot's text the stub sends (RELAY_SNAP by default), or 'down' (the socket refused, state.json 503)
function relayStub(server, relay = RELAY_SNAP) {
  server.on('upgrade', (req, sock) => {
    if (relay === 'down' || new URL(req.url, 'http://x').pathname !== '/live/stream') { sock.destroy(); return; }
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sock.write(wsText(relay()));
    const hb = setInterval(() => { try { sock.write(wsText(JSON.stringify({ t: 'hb', at: Date.now(), seq: 0 }))); } catch { /* gone */ } }, 30000);
    (server.sockets || (server.sockets = new Set())).add(sock);
    sock.on('data', d => { if ((d[0] & 15) === 8) { try { sock.end(Buffer.from([0x88, 0])); } catch { /* gone */ } } });
    sock.on('close', () => { clearInterval(hb); server.sockets.delete(sock); });
    sock.on('error', () => { clearInterval(hb); server.sockets.delete(sock); });
  });
}
// a frame the relay sends every reader (a `d` frame: what changed)
function pushReaders(server, frame) {
  for (const sock of server.sockets || []) { try { sock.write(wsText(JSON.stringify(frame))); } catch { /* gone */ } }
}
// the operator's reset as the relay does it: every reader's socket closed with 1012 (the page reconnects to a new epoch)
function closeReaders(server) {
  for (const sock of server.sockets || []) { try { sock.end(Buffer.from([0x88, 0x02, 0x03, 0xf4])); } catch { /* gone */ } }
}

const UNAVAILABLE_FILE = Symbol('unavailable data file');

// `files`: data files served in place of the data folder's ({name: document}, data/<name>.json); `relay` as relayStub
function serve({ files = {}, relay = RELAY_SNAP, publicArmed = false } = {}) {
  const server = createServer(async (req, res) => {
    if (new URL(req.url, 'http://x').pathname === '/live/var-arm') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify({ public_armed: publicArmed })); return;
    }
    if (new URL(req.url, 'http://x').pathname === '/live/state.json') {
      if (relay === 'down') { res.writeHead(503, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end('down'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(relay()); return;
    }
    const send = (status, file) => readFile(file).then(body => res.writeHead(status, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }).end(body));
    try {
      const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const own = /^\/data\/([a-z_]+)\.json$/.exec(rel);
      if (own && Object.prototype.hasOwnProperty.call(files, own[1])) {
        if (files[own[1]] === UNAVAILABLE_FILE) { res.writeHead(503).end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(files[own[1]])); return;
      }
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
  relayStub(server, relay);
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
  return { CATALOG, cardRoutes, guessed, derived, waterfalls, tiles, legacy, home, inState, stateDoc };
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

// ---------------------------------------------------------------- pages without a chart

// Research Library and Data make no chart: loaded cold, as a reader following a link does, they must not download the
// chart library (audit E06; chart.js chartsWhenNeeded), and a link followed from them to a page with charts draws them
async function chartFreeSweep(browser, base, routes, chartRoute) {
  const problems = [];
  for (const route of routes) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const asked = [];
    page.on('request', r => { if (/\/vendor\/echarts/.test(r.url())) asked.push(r.url()); });
    const traffic = { open: 0 };
    page.on('request', r => { if (counted(r)) traffic.open++; });
    const done = r => { if (counted(r)) traffic.open = Math.max(0, traffic.open - 1); };
    page.on('requestfinished', done);
    page.on('requestfailed', done);
    try {
      await page.goto(`${base}${route}`, { waitUntil: 'load' });
      await settle(page, traffic);
      await page.waitForTimeout(500);
      if (asked.length) problems.push(`/${route}: the chart library was downloaded on a page without a chart`);
      if (chartRoute) {
        await page.evaluate(h => { history.pushState(null, '', h); dispatchEvent(new PopStateEvent('popstate', { state: null })); }, `/${chartRoute}`);
        await settle(page, traffic);
        const n = await page.waitForFunction(() => window.echarts && [...document.querySelectorAll('.plot-canvas, .plot')].some(p => window.echarts.getInstanceByDom(p)), null, { timeout: 15000 }).then(() => 1, () => 0);
        if (!n) problems.push(`/${route}: a link followed to /${chartRoute} drew no chart`);
      }
    } finally { await context.close(); }
  }
  return { problems, note: `${routes.length} pages (${routes.map(r => '/' + r).join(', ')}) loaded cold at 390 px, then a link to /${chartRoute}` };
}

// ---------------------------------------------------------------- one page state

const inspect = waterfalls => {
  const text = el => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
  const cards = [...document.querySelectorAll('section.card')].map(el => {
    const id = el.getAttribute('data-card') || el.id.replace(/^card-/, '');
    // Inspect the canvas itself. A previous statement and the current one can
    // round to the same label, so text alone cannot identify a reported field.
    let barEnds = [], statement;
    if (waterfalls.includes(id) && window.echarts) {
      const view = el.__card?.view, bars = view?.bars || [];
      if (id === 'fin.waterfall' && view) statement = { period: view.period, days: view.days, estimate: view.estimate };
      for (const host of el.querySelectorAll('.plot-canvas, .plot')) {
        const inst = window.echarts.getInstanceByDom(host);
        if (!inst) continue;
        const labels = inst.getZr().storage.getDisplayList().filter(e => typeof e.style?.text === 'string');
        const data = inst.getModel().getSeriesByIndex(0).getData();
        const rows = new Map(bars.map((_, i) => [data.getItemGraphicEl(i), i]));
        const heading = view.solo ? 'USD' : view.headers[0];
        const column = labels.find(e => e.style.text === heading)?.parent?.x;
        barEnds = labels.filter(e => /\d/.test(e.style.text)).map(e => {
          const t = e.style.text.trim(), i = rows.get(e.parent?.parent);
          const current = i != null && Number.isFinite(column) && e.parent.x === column;
          // Keep other labels in the ordinary duplicate check. Only the current
          // dollar column can prove the single-report exception.
          const b = current ? bars[i] : bars.find(x => x.text === t && Number.isFinite(x.value));
          return { text: t, value: b?.value ?? null, unit: b?.unit ?? null,
            field: current ? el.__card.cfg.steps[i].field : null };
        });
        break;
      }
    }
    // Execution's snapshot consists of interactive DOM marks. Inspect actual visible,
    // positive-cost dots, alongside the existing canvas checks for every other view.
    const plots = [...el.querySelectorAll('.plot, .q-plot')].map(p => {
      if (p.classList.contains('q-plot')) {
        const r = p.getBoundingClientRect();
        const points = [...p.querySelectorAll('.q-dot')].filter(dot => {
          const box = dot.getBoundingClientRect(), cost = Number(dot.dataset.bps);
          return Number.isFinite(cost) && cost > 0 && box.width > 0 && box.height > 0 &&
            getComputedStyle(dot).visibility === 'visible' && box.right > r.left && box.left < r.right &&
            box.bottom > r.top && box.top < r.bottom;
        }).length;
        return { points, w: Math.round(r.width), h: Math.round(r.height), canvas: false };
      }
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
    const notice = el.querySelector('.card-body > .nodata:only-child');
    return {
      id, barEnds, ...statement,
      reviewOnly: !!notice && notice.getClientRects().length > 0
        && getComputedStyle(notice).visibility === 'visible'
        && text(el) === text(el.querySelector('.card-title')) + text(notice)
        && !el.querySelector('.card-ctl > *, input, select, canvas, .card-body button'),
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
    // Before launch the three deep links keep their URL but display the
    // same home page. Verify the actual selected page, not just its URL.
    prelaunchVar: document.querySelector('#title')?.textContent === '$VAR'
      && [...document.querySelectorAll('a.nav-a[aria-current="page"]')]
        .some(a => new URL(a.href).pathname === '/token/var' && a.querySelector('.nav-tag')?.textContent === 'Not Live'),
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

// ---------------------------------------------------------------- the $VAR launch states

// The four pages the $VAR group has once the token trades, and what each must show in a launch state where its data is
// there: cards visible and not empty (the first trade with no token: the token's pages are the group's home until their
// figures come, so they show the Price page's cards).
const LAUNCH_PAGES = ['token/var', 'token/var/buyback', 'token/var/genesis', 'token/var/holders'];
const GENESIS_ROUTE = 'token/var/genesis';
const GENESIS_CARDS = ['var.t_claimed', 'var.t_recipients', 'var.t_held', 'var.t_venues', 'var.t_exited',
  'var.claimed', 'var.where', 'var.bands', 'var.top', 'var.traded_again'];
const PAYOUT_HISTORY = '7c2579aa-4fa7-4ec5-9cc8-072326ede582';
const NO_TRADING = { as_of: null, token: null, trading: { daily: [] } };
const LAUNCH_CARDS = {
  'token/var': ['var.t_price', 'var.t_volume', 'var.price'],
  'token/var/buyback': ['var.t_burn24', 'var.burn', 'var.burn_days'],
  [GENESIS_ROUTE]: GENESIS_CARDS,
  'token/var/holders': ['var.t_holders', 'var.holders', 'var.holder_bands', 'var.holders_top'],
};
// the cards whose figures are the relay's ledger's: none may stand once the ledger's figures are gone (a reset)
const LEDGER_CARDS = [...GENESIS_CARDS, 'var.t_holders', 'var.t_wallets', 'var.holders', 'var.holder_bands', 'var.holders_top'];
const iso16 = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const hms = at => `${String(at).slice(11, 19)} UTC`;
const headerDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const headerStamp = at => headerDate.format(new Date(at)) + ', ' + hms(at);

// The relay's snapshot of a launch as a rehearsal file holds it (relay/hub.js's shape; the ledger's parts are the base
// file's own shapes, AGENTS.md "The relay"): its launch facts, ticker, exchanges, the last three hours of one-minute bars,
// the treasury's head, and with the token its ledger (`lg`, `lgl`, `lgs`). `relay`: 5 for relay5's fields (`first`,
// `lgl.claims`, `lg.burn.days`, null net buying before a minute is counted), 4 for the deployed relay4's (none of them,
// zeros). `status`: the ledger's state; `treasury`: the treasury reader up or not.
function launchSnapshot(B, treasuryBase, { token = true, status = 'live', relay = 5, treasury = true, epoch = 'gate' } = {}) {
  const m = B.market, sym = m.symbol || `${B.token.symbol}USDT`, asOf = Date.parse(B.as_of);
  // the finest candles that run to the file's time (the day-fourteen file keeps five-minute ones for the first week only)
  const c = ['m1', 'm5', 'h1'].map(k => B.candles && B.candles[k]).find(x => x && x.ts.length && Date.parse(x.ts[x.ts.length - 1]) + 2 * x.step * 60e3 >= asOf) || { ts: [] };
  // Only an observed one-minute net can be sent as a wire minute. The later archive has hourly sums.
  const bars = c.ts.map((t, i) => ({ start: Date.parse(t), o: c.o[i], h: c.h[i], l: c.l[i], c: c.c[i], v: c.v[i],
    net: c.step === 1 ? c.n?.[i] ?? null : null, ref: 'bybit', closed: true }))
    .filter(b => b.start <= asOf && b.start > asOf - 3 * 3600e3);
  const launch = { public_armed: true, at: m.first_trade, venues: [{ venue: 'bybit', symbol: sym }], chain: token ? 'ethereum' : null, token: token ? B.token.contract : null,
    distributor: token ? B.token.distributor : null, burn: [B.chain.burn], decimals: 18, from_block: null };
  // A modern relay completed this interval without a receipt. Its retained range joins the
  // checked base, and the reported block covers the time printed in the header.
  const base = treasuryBase.treasury, ts = Math.floor(asOf / 1000) - 5;
  const head = { chain: 'arbitrum', n: base.block + 4 * (ts - Date.parse(base.as_of) / 1000), ts };
  if (relay === 5) head.processed = true;
  const { top, ...holders } = B.holders || {};
  const hr = B.hourly || { ts: [] }, d = B.daily || { dates: [] };
  const net = relay === 5 ? { net_24h: m.net_buy_24h ?? null, buy_24h: null, sell_24h: null, net_from: null, sides: ['bybit'] } : { net_24h: m.net_buy_24h || 0, buy_24h: 0, sell_24h: 0, net_from: null, sides: ['bybit'] };
  const snap = {
    t: 'snap', v: 1, epoch, seq: 1, ver: 1, at: asOf, launch,
    tk: { price: m.price, turnover: m.volume_24h, ts: asOf, ref: 'bybit', venues: { bybit: [m.price, m.volume_24h] }, ...net },
    bar: null, bars, heads: { treasury: head },
    market: { price: m.price, ref: 'bybit', ts: asOf, venues: { bybit: { venue: 'bybit', symbol: sym, quote: 'USDT', price: m.price, price_usd: m.price, volume_24h_usd: m.volume_24h, fresh: true } } },
    src: { treasury: { up: treasury } }, cover: { chain: null, treasury: base.block + 1 }, gap: {}, events: [], more: 0,
    lg: token ? { block: B.chain.block, ts: B.as_of, status, note: status === 'live' ? null : status === 'replaying' ? 'replaying the log: 40%' : 'the chain reader has failed 12 polls in a row', genesis: B.genesis, did: B.did, bands: B.bands, holders,
      burn: relay === 5 ? { ...B.burn, list: B.burn.list || [], days: { from: d.dates[0], tokens: d.burned } } : B.burn } : null,
    lgl: token ? { at: B.as_of, recipients: B.top, holders: top || [], ...(relay === 5 ? { claims: (B.claims_latest || []).map(r => ({ ts: r.ts, address: r.wallet, tokens: r.tokens, tx: r.tx })) } : {}) } : null,
    lgs: token ? { ts: hr.ts, claimed_share: hr.claimed_share, held_share: hr.held_share, holders: hr.holders, joined: hr.joined, left: hr.left } : null,
  };
  if (relay === 5) snap.first = { trade: m.first_trade, launch_price: m.launch_price ?? null, launch_price_at: null };
  return snap;
}
// Only the browser gate receives these application-contract fixtures. The old archived ledger deliberately keeps
// its original vesting fields so the checks also catch accidental reuse of those values in the new cards.
function genesisFixture(snap, B, multiple = false) {
  const { claimed, recipients, exited, exited_share, to_venues_24h, to_venues_share } = B.genesis;
  const held = B.did.rows.find(r => r.key === 'held').tokens;
  const rows = B.did.rows.filter(r => r.key !== 'locked').map(r => r.key === 'elsewhere'
    ? { ...r, share: r.share + B.did.rows.find(row => row.key === 'locked').share } : r);
  const distributed_at = new Date(Date.parse(B.as_of) - 2.375 * 3600000).toISOString();
  const genesis = { claimed, recipients, held, held_share: held / claimed, exited, exited_share, to_venues_24h, to_venues_share };
  const bands = { ...B.bands, rows: B.bands.rows.map((r, i) => ({ ...r, held_share: r.share ? (i + 1) / 10 : null })) };
  snap.launch.payout_history = PAYOUT_HISTORY;
  snap.lg.genesis_distribution = { distributed_at, genesis, bands, did: { at: B.as_of, rows } };
  snap.lgl.genesis_recipients = { at: B.as_of, block: B.chain.block, rows: B.top.map(r => {
    const { locked = 0, ...where } = r.where, held = where.held * r.tokens;
    return { ...r, held, held_share: where.held, exited: where.held < 0.001, where: { ...where, elsewhere: where.elsewhere + locked } };
  }) };
  Object.assign(snap.lgs, {
    genesis_hours: [0, 1, 2, 2.375], genesis_held: [claimed / 3, claimed / 2, held * 1.1, held],
    genesis_released: [claimed / 3, claimed / 1.5, claimed, claimed],
  });
  if (multiple) {
    snap.lg.genesis_distribution.waves = [
      { index: 0, id: 'first', label: 'First wave', distributed_at },
      { index: 1, id: 'second', label: 'Second wave', distributed_at: new Date(Date.parse(B.as_of) - 1.125 * 3600000).toISOString() },
    ];
    Object.assign(snap.lgs, { genesis_hours_1: [0, 1, 1.125], genesis_held_1: [80, 70, 60], genesis_released_1: [100, 100, 100] });
  }
  return snap;
}

function tradingFixture(snap, { days = 9, last = { traded: 41, eligible: 100 }, lag = 0 } = {}) {
  const today = new Date(snap.lg.ts), day = 86400000;
  const todayCut = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 6);
  const end = todayCut - (lag + (today.getTime() < todayCut ? 1 : 0)) * day;
  const as_of = new Date(end).toISOString();
  const daily = Array.from({ length: days }, (_, i) => ({
    at: new Date(end - (days - i - 1) * day).toISOString(),
    metric: i === days - 1 ? last : i === 0 ? { traded: 0, eligible: 1 } : { traded: 32 + 2 * i, eligible: 100 },
  }));
  if (days > 1) daily[0].at = new Date(Date.parse(daily[0].at) + 3.5 * 3600000).toISOString();
  return { as_of, token: { address: snap.launch.token, chain: snap.launch.chain, payout_history: snap.launch.payout_history }, trading: { daily } };
}

// var_live.json as the hourly publish job writes it once the token trades (pipeline/reports/var.py fallback_from_state)
const fallbackOf = snap => ({ as_of: snap.lg.ts, token: { contract: snap.launch.token, chain: snap.launch.chain, distributor: snap.launch.distributor },
  fallback: { at: snap.lg.ts, epoch: snap.epoch, ver: snap.ver, ...Object.fromEntries(['lg', 'lgl', 'lgs', 'tk', 'market', 'launch'].map(k => [k, snap[k]])), ...('first' in snap ? { first: snap.first } : {}) } });

// The treasury base on a rehearsal's clock: moved back by whole days to the last moment at or before the rehearsal file's
// time, so its clock and the market's agree as they do at a real launch (the fixture is Variational's real treasury of
// 3 Dec 2026; EDGE's launch was 31 Mar). Only its times move; its figures are as read.
function treasuryAt(tb, toIso) {
  const D = 864e5, delta = Math.floor((Date.parse(toIso) - Date.parse(tb.treasury.as_of)) / D) * D;
  const at = s => new Date(Date.parse(s) + delta).toISOString().slice(0, 19) + 'Z', day = s => new Date(Date.parse(s) + delta).toISOString().slice(0, 10);
  const { note, rpc, ...t } = tb.treasury;
  const asOf = at(t.as_of), ts = Date.parse(asOf) / 1000;
  // This archived fixture holds one day of real minutes. Locally model a verified empty earlier day
  // to exercise the launch gate against the current wire and publication contracts.
  return { treasury: { ...t, index: null, as_of: asOf, day: day(t.day), today: tb.treasury_daily.inflow.at(-1),
    chain: 'arbitrum', coverage: { from: (Math.floor(ts / 86400) - 2) * 86400, hash: '0x' + 'a'.repeat(64) },
    minutes_from: (Math.floor(ts / 60) - 2879) * 60, minutes_48h: true, prev_24h: 0, change_24h: null,
    minutes: (t.minutes || []).map(([m, v]) => [m + delta / 1000, v]),
    hours: (t.hours || []).map(([h, v]) => [h + delta / 1000, v]), latest: (t.latest || []).map(r => ({ ...r, ts: at(r.ts) })), outs: (t.outs || []).map(r => ({ ...r, ts: at(r.ts) })) },
  treasury_daily: { ...tb.treasury_daily, dates: tb.treasury_daily.dates.map(day) } };
}

/** The launch states, from the fixtures outside the deployed tree. Each: { name, files, relay (the snapshot's text, or
 *  'down'), clock (the browser's time: the rehearsal's own, so the treasury's head is as fresh as at a launch), expect
 *  (page) → { header: 'Live' | 'As of', at, cards, absent, values: {card: data-value} }, and for a reset `then`: the
 *  relay's next epoch and what each page shows after it }. */
async function launchStates() {
  const { gunzipSync } = await import('node:zlib');
  const read = f => JSON.parse(readFileSync(path.join(ROOT, f), 'utf8'));
  const day1 = read('preview/var-rehearsal-day1.json'), day14 = read('preview/var-rehearsal.json');
  const tb = JSON.parse(gunzipSync(readFileSync(path.join(ROOT, 'tests', 'fixtures', 'var_treasury_agree.json.gz')))).base_b;
  const t1 = treasuryAt(tb, day1.as_of), t14 = treasuryAt(tb, day14.as_of);
  // Day one's first trade falls within the recorded minutes of this base.
  const firstTrade = Date.parse(day1.market.first_trade) / 1000;
  t1.treasury.since = day1.market.first_trade;
  t1.treasury.since_launch = Math.round(t1.treasury.minutes.reduce((sum, [stamp, usd]) => sum + (stamp >= firstTrade ? usd : 0), 0) * 100) / 100;
  const text = o => () => JSON.stringify({ ...o, at: Date.now() });
  const c1 = Date.parse(day1.as_of) + 10000, c14 = Date.parse(day14.as_of) + 10000;
  const s1 = launchSnapshot(day1, t1, { token: false }), s4 = launchSnapshot(day1, t1, { relay: 4 });
  const s2 = genesisFixture(launchSnapshot(day1, t1), day1), s3 = genesisFixture(launchSnapshot(day14, t14), day14, true);
  const s7 = genesisFixture(launchSnapshot(day14, t14, { status: 'behind', treasury: false }), day14);
  const s8 = genesisFixture(launchSnapshot(day14, t14, { status: 'replaying' }), day14), s9 = structuredClone(s8);
  const trades = tradingFixture(s3), crossToken = { ...trades, token: { ...trades.token, chain: 'arbitrum' } };
  s9.lg = { ...s9.lg, status: 'live', note: null, block: s8.lg.block + 40, ts: new Date(Date.parse(s8.lg.ts) + 8000).toISOString().slice(0, 19) + 'Z',
    genesis: { ...s8.lg.genesis, share: Math.round((s8.lg.genesis.share - 0.012345) * 1e6) / 1e6 }, holders: { ...s8.lg.holders, count: s8.lg.holders.count + 37 } };
  s9.lg.genesis_distribution.genesis.claimed += 20;
  s9.launch.payout_history = '8' + PAYOUT_HISTORY.slice(1);
  s9.lgl = { ...s9.lgl, claims: s9.lgl.claims.map((c, i) => (i === 0 ? { ...c, tx: null } : c)) };
  const live = page => ({ header: 'Live', cards: LAUNCH_CARDS[page] });
  const genesisNotice = (page, notice = 'Trading data unavailable') => page === GENESIS_ROUTE ? { notices: { 'var.traded_again': notice } } : {};
  const ledgerValues = (s, page) => (page === GENESIS_ROUTE && s.lg.genesis_distribution ? { 'var.t_claimed': s.lg.genesis_distribution.genesis.claimed }
    : page === 'token/var/holders' ? { 'var.t_holders': s.lg.holders.count } : {});
  // the reset's next epoch: trading carries on (a new first trade, the ticker, a minute), the ledger knows nothing yet
  const next = { ...s2, epoch: 'gate-2', first: { trade: iso16(Date.parse(day1.as_of)), launch_price: null, launch_price_at: null }, lg: null, lgl: null, lgs: null,
    bars: s2.bars.slice(-1), events: [] };
  const fb = fallbackOf(s3);
  // A current hourly file can carry an older token ledger and a separate, older Treasury base.
  fb.fallback.lg = { ...fb.fallback.lg, ts: new Date(Date.parse(fb.as_of) - 90000).toISOString().slice(0, 19) + 'Z' };
  return [
    { name: 'the first trade, no token', relay: text(s1), clock: c1,
      files: { var_live: { as_of: iso16(Date.parse(day1.market.first_trade) - 120000).slice(0, 16) + ':00Z', token: null }, var_launch: { public_armed: true, at: s1.launch.at, venues: s1.launch.venues }, var_treasury: t1 },
      expect: page => ({ header: 'Live', cards: page === 'token/var/buyback' ? LAUNCH_CARDS[page] : LAUNCH_CARDS['token/var'], absent: LEDGER_CARDS }) },
    { name: 'day one, no matched prior traders', relay: text(s2), clock: c1,
      files: { var_live: fallbackOf(s2), var_launch: {}, var_treasury: t1, var_trading: tradingFixture(s2, { days: 1, last: { traded: 0, eligible: 0 } }) },
      expect: page => page === 'token/var/buyback' ? { ...live(page), cards: [...LAUNCH_CARDS[page], 'var.t_burn_all'], values: { 'var.t_burn_all': t1.treasury.since_launch } }
        : { ...live(page), ...(page === 'token/var' ? { cards: [...LAUNCH_CARDS[page], 'var.net'] } : {}), values: ledgerValues(s2, page), ...genesisNotice(page, 'No matched prior traders') } },
    { name: 'day fourteen, verified holding waves and daily trading', relay: text(s3), clock: c14,
      files: { var_live: fallbackOf(s3), var_launch: {}, var_treasury: t14, var_trading: trades }, genesisJourney: true,
      expect: page => ({ ...live(page), ...(page === 'token/var' ? { absent: ['var.net'] } : {}),
        values: { ...ledgerValues(s3, page), ...(page === GENESIS_ROUTE ? { 'var.traded_again': 0.41 } : {}),
          ...(page === 'token/var/buyback' ? { 'var.burn': s3.lg.burn.tokens } : {}) } }) },
    { name: 'day one on the legacy relay, no original-wallet data', relay: text(s4), clock: c1,
      files: { var_live: fallbackOf(s4), var_launch: {}, var_treasury: t1 },
      expect: page => page === 'token/var/buyback' ? { header: 'As of', at: t1.treasury.as_of, cards: LAUNCH_CARDS[page], values: { 'var.t_burn24': t1.treasury.inflow_24h } }
        : page === GENESIS_ROUTE ? { ...live('token/var'), absent: GENESIS_CARDS } : { ...live(page), values: ledgerValues(s4, page) } },
    // the hourly file carries the relay's ticker and the first trade but no bars: the Price page has its tiles and no chart
    // (nothing is drawn from nothing); every figure is the file's, As of its time
    { name: 'a stale feed: neither the socket nor the snapshot answers', relay: 'down', clock: c14, files: { var_live: fb, var_launch: {}, var_treasury: t14, var_trading: tradingFixture(s3, { last: { traded: 0, eligible: 100 } }) },
      expect: page => ({ header: 'As of', at: page === 'token/var/buyback' ? t14.treasury.as_of : page === 'token/var' ? fb.as_of : fb.fallback.lg.ts, cards: page === 'token/var' ? ['var.t_price', 'var.t_volume'] : LAUNCH_CARDS[page], absent: page === 'token/var' ? ['var.price'] : [],
        values: { ...ledgerValues(s3, page), ...(page === GENESIS_ROUTE ? { 'var.traded_again': 0 } : {}),
          ...(page === 'token/var' ? { 'var.t_price': fb.fallback.tk.price } : {}) } }) },
    { name: 'the hourly token ledger answers while the Treasury base and relay are unavailable', relay: 'down', clock: c14,
      files: { var_live: fb, var_launch: {}, var_treasury: UNAVAILABLE_FILE, var_trading: crossToken },
      expect: page => page === 'token/var/buyback' ? { header: 'As of', at: fb.fallback.lg.ts, cards: ['var.burn', 'var.burn_days'],
        absent: ['var.t_burn24', 'var.t_burn_all'], values: { 'var.burn': fb.fallback.lg.burn.tokens } }
        : { header: 'As of', at: page === 'token/var' ? fb.as_of : fb.fallback.lg.ts,
          cards: page === 'token/var' ? ['var.t_price', 'var.t_volume'] : LAUNCH_CARDS[page], values: ledgerValues(s3, page), ...genesisNotice(page) } },
    // the ledger behind (12 failed polls) and the treasury's reader down: their pages say As of their own clocks, the
    // figures stand; the Price page, fed by the exchanges, stays Live
    { name: 'the ledger behind and the treasury reader down', relay: text(s7), clock: c14, files: { var_live: fallbackOf(s7), var_launch: {}, var_treasury: t14, var_trading: tradingFixture(s7, { lag: 2 }) },
      expect: page => (page === 'token/var' ? live(page) : page === 'token/var/buyback' ? { header: 'As of', at: new Date(s7.heads.treasury.ts * 1000).toISOString().slice(0, 19) + 'Z', cards: LAUNCH_CARDS[page] }
        : { header: 'As of', at: s7.lg.ts, cards: LAUNCH_CARDS[page], values: { ...ledgerValues(s7, page), ...(page === GENESIS_ROUTE ? { 'var.traded_again': 0.41 } : {}) },
          ...(page === GENESIS_ROUTE ? { staleTrading: 'Stale as of 11 Apr 2026, 06:00 UTC' } : {}) }) },
    // the ledger replaying (relay5 round 5, entry 21: a launch fact that classifies transfers given late): its figures stand,
    // As of their time, on Genesis Distribution and Holders; then they jump to the new facts' figures in the same tab,
    // Live, no card blank in between. A claim filed again from stored movements carries no transaction: no link
    { name: 'the ledger replaying, then live on a different payout history', relay: text(s8), clock: c14,
      files: { var_live: fallbackOf(s8), var_launch: {}, var_treasury: t14, var_trading: trades },
      expect: page => (page === GENESIS_ROUTE || page === 'token/var/holders' ? { header: 'As of', at: s8.lg.ts, cards: LAUNCH_CARDS[page],
        values: { ...ledgerValues(s8, page), ...(page === GENESIS_ROUTE ? { 'var.traded_again': 0.41 } : {}) } } : live(page)),
      swap: { relay: text(s9), frame: { t: 'd', seq: 2, ev: [], launch: s9.launch, lg: { status: 'live', note: null, ts: s9.lg.ts, block: s9.lg.block, genesis: s9.lg.genesis, genesis_distribution: s9.lg.genesis_distribution, holders: s9.lg.holders }, lgl: { claims: s9.lgl.claims } },
        expect: page => ({ ...live(page), values: ledgerValues(s9, page), ...genesisNotice(page) }) } },
    // the operator's reset: every socket closed 1012, a new epoch whose ledger knows nothing yet. No ledger figure of the
    // old epoch stands anywhere, and no page reads Live over one
    { name: 'a reset: a new epoch with the ledger null', relay: text(s2), clock: c1, files: { var_live: fallbackOf(s2), var_launch: {}, var_treasury: t1 },
      expect: page => ({ ...live(page), values: ledgerValues(s2, page), ...genesisNotice(page) }),
      then: { relay: text(next), epoch: next.epoch, expect: page => ({ header: 'Live', cards: page === 'token/var/buyback' ? ['var.t_burn24', 'var.burn'] : ['var.t_price', 'var.t_volume'], absent: LEDGER_CARDS, noBurn: true }) } },
  ];
}

// what a page shows: the header, every card (shown, empty, its figures' values, its charts' points)
const lookAt = page => page.evaluate(() => {
  const hd = document.querySelector('[data-asof]');
  const cards = [...document.querySelectorAll('section.card')].map(el => ({ id: el.getAttribute('data-card'), shown: !el.hidden && getComputedStyle(el).display !== 'none' && !el.closest('[hidden]'),
    empty: el.classList.contains('is-empty') || !!el.querySelector('.nodata'),
    notice: el.querySelector('.card-notice')?.textContent ?? null,
    stale: el.querySelector('.hl-stale')?.textContent ?? null,
    values: [...el.querySelectorAll('.hl-v')].map(f => (f.dataset.value != null && f.dataset.value !== '' ? Number(f.dataset.value) : null)).filter(v => v !== null),
    tape: [...el.querySelectorAll('.tape-r')].map(li => !!li.querySelector('a.tape-a')),
    points: [...el.querySelectorAll('.plot')].map(p => { const host = p.querySelector('.plot-canvas') || p, inst = window.echarts && window.echarts.getInstanceByDom(host);
      if (!inst) return null; let n = 0; for (const s of inst.getOption().series || []) for (const d of s.data || []) { const v = d && typeof d === 'object' && !Array.isArray(d) ? d.value : d; if (Array.isArray(v) ? v.some(x => typeof x === 'number') : typeof v === 'number') n++; } return n; }) }));
  return { header: hd ? hd.textContent.replace(/\s+/g, ' ').trim() : '', cards, path: location.pathname };
});
// whether a look meets an expectation (the header's word and time, every card it names drawn, none it rules out shown)
function meets(r, x) {
  const word = x.header === 'Live' ? /^Live\b/ : /^As of .*\d{2}:\d{2}:\d{2} UTC/;
  if (!word.test(r.header) || (x.at && !r.header.includes(headerStamp(x.at)))) return false;
  const card = id => r.cards.find(c => c.id === id);
  if (!(x.cards || []).every(id => { const c = card(id); return c && c.shown && !c.empty && c.points.every(n => n === null || n > 0); })) return false;
  if ((x.absent || []).some(id => { const c = card(id); return c && c.shown; })) return false;
  if (Object.entries(x.values || {}).some(([id, v]) => { const c = card(id); return !c || !c.values.includes(v); })) return false;
  if (x.staleTrading && card('var.traded_again')?.stale !== x.staleTrading) return false;
  if (x.noBurn) { const c = card('var.burn'); if (c && c.shown && c.values.length) return false; }
  if (Object.entries(x.notices || {}).some(([id, want]) => {
    const c = card(id);
    return c?.notice !== want || c.values.length || c.points.length;
  })) return false;
  if (Object.entries(x.tape || {}).some(([id, want]) => { const c = card(id); return !c || JSON.stringify(c.tape) !== JSON.stringify(want); })) return false;
  return true;
}
// each fault of a look against its expectation, in words
function faults(where, r, x, expected) {
  const out = [...r.errors.map(e => `${where}: ${e}`)];
  const shown = r.cards.filter(c => c.shown);
  if (!shown.length) out.push(`${where}: no card on the page (header "${r.header}")`);
  if (!shown.length && /^Live\b/.test(r.header)) out.push(`${where}: the header reads Live over no card`);
  if (x.header === 'Live' && !/^Live\b/.test(r.header)) out.push(`${where}: the header reads "${r.header}", not Live`);
  if (x.header === 'As of' && !(/^As of .*\d{2}:\d{2}:\d{2} UTC/.test(r.header) && (!x.at || r.header.includes(headerStamp(x.at))))) out.push(`${where}: the header reads "${r.header}", not As of ${x.at ? headerStamp(x.at) : 'its figures\' time'}`);
  for (const id of x.cards || []) {
    const c = r.cards.find(y => y.id === id);
    if (!c || !c.shown) out.push(`${where}: card ${id} is not on the page`);
    else if (c.empty) out.push(`${where}: card ${id} says it has no data`);
  }
  for (const id of x.absent || []) { const c = r.cards.find(y => y.id === id); if (c && c.shown) out.push(`${where}: card ${id} is on the page`); }
  for (const [id, v] of Object.entries(x.values || {})) { const c = r.cards.find(y => y.id === id); if (!c || !c.values.includes(v)) out.push(`${where}: card ${id} prints ${c ? JSON.stringify(c.values) : 'nothing'}, not ${v}`); }
  if (x.staleTrading && r.cards.find(c => c.id === 'var.traded_again')?.stale !== x.staleTrading) out.push(`${where}: verified but stale trading history lacks its dated warning`);
  if (x.noBurn) { const c = r.cards.find(y => y.id === 'var.burn'); if (c && c.shown && c.values.length) out.push(`${where}: card var.burn still prints a burn figure (${c.values.join(', ')})`); }
  for (const [id, want] of Object.entries(x.tape || {})) { const c = r.cards.find(y => y.id === id); if (!c || JSON.stringify(c.tape) !== JSON.stringify(want)) out.push(`${where}: card ${id}'s list links ${c ? JSON.stringify(c.tape) : 'nothing'}, not ${JSON.stringify(want)}`); }
  for (const c of shown) c.points.forEach((n, i) => { if (n === 0) out.push(`${where}: card ${c.id} chart ${i + 1} has no point`); });
  return out;
}

// one page of a launch state in a fresh tab, on the rehearsal's clock
async function launchTab(browser, base, route, st, width = 1440) {
  const recordVideo = SHOTS && argv.includes('--record-genesis') && st.genesisJourney && width === 390 ? { dir: path.join(SHOTS, 'video'), size: { width, height: HEIGHT[width] } } : undefined;
  const context = await browser.newContext({ viewport: { width, height: HEIGHT[width] }, deviceScaleFactor: 1, reducedMotion: 'reduce', recordVideo });
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date(st.clock));
  const errors = [];
  // The old Live screen can satisfy every price-page check until the 1012 close arrives.
  // Require the next epoch's snapshot in this tab before accepting the reset state.
  let epoch;
  if (st.then) page.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== '/live/stream') return;
    socket.on('framereceived', ({ payload }) => {
      try {
        const frame = JSON.parse(String(payload));
        if (frame.t === 'snap') epoch = frame.epoch;
      } catch { errors.push('invalid relay frame during reset'); }
    });
  });
  // a stale feed refuses the socket and answers the snapshot 503 by design, and a reset closes the socket: not faults
  const expected = t => (st.files.var_treasury === UNAVAILABLE_FILE && t.endsWith('/data/var_treasury.json')) || (st.relay === 'down' || st.then) && (/WebSocket connection to .*\/live\/stream/.test(t) || /\/live\/state\.json/.test(t));
  page.on('console', msg => { if (msg.type() === 'error' && !/Failed to load resource/.test(msg.text()) && !expected(msg.text())) errors.push(`console error: ${msg.text().slice(0, 160)}`); });
  page.on('pageerror', e => errors.push(`page error: ${String(e.message).slice(0, 160)}`));
  page.on('response', r => { if (r.status() >= 400 && !expected(r.url())) errors.push(`HTTP ${r.status()} for ${r.url().replace(base, '')}`); });
  const traffic = { open: 0 };
  page.on('request', r => { if (counted(r)) traffic.open++; });
  const done = r => { if (counted(r)) traffic.open = Math.max(0, traffic.open - 1); };
  page.on('requestfinished', done);
  page.on('requestfailed', r => { done(r); if (!expected(r.url())) errors.push(`request failed ${r.url().replace(base, '')}`); });
  await page.goto(`${base}${route}`, { waitUntil: 'load' });
  await settle(page, traffic);
  // the live tier starts after the first paint: wait until the page shows what the state should (a stale feed's hourly
  // copy comes after two refused sockets, within the back-off), then let it settle
  const wait = async (x, ms, requiredEpoch = null) => {
    const until = Date.now() + ms;
    let r = await lookAt(page);
    while (Date.now() < until && ((requiredEpoch && epoch !== requiredEpoch) || !meets(r, x))) { await page.waitForTimeout(250); r = await lookAt(page); }
    await settle(page, traffic);
    if (requiredEpoch && epoch !== requiredEpoch) errors.push(`missing relay snapshot for epoch ${requiredEpoch}`);
    await page.waitForTimeout(500);
    return { ...(await lookAt(page)), errors };
  };
  // from now on, any of these cards hidden or empty even for a moment is noted (a swap of figures must not blank them)
  const watch = ids => page.evaluate(list => {
    window.__blank = [];
    const look = () => { for (const id of list) { const el = document.querySelector(`section.card[data-card="${id}"]`); if (el && (el.hidden || el.classList.contains('is-empty') || el.querySelector('.nodata'))) window.__blank.push(id); } };
    new MutationObserver(look).observe(document.getElementById('page'), { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'class'] });
  }, ids);
  const blanks = () => page.evaluate(() => [...new Set(window.__blank || [])]);
  return { page, context, wait, watch, blanks };
}

async function genesisJourney(page, width) {
  const problems = [];
  const where = `Genesis Distribution @${width}`;
  const view = await page.evaluate(() => {
    const page = document.getElementById('page');
    const cards = [...page.querySelectorAll('section.card:not([hidden])')];
    const holding = cards.find(c => c.dataset.card === 'var.claimed')?.__card?.chart;
    const option = holding?.ec?.getOption();
    const trade = cards.find(c => c.dataset.card === 'var.traded_again')?.__card?.view;
    const clock = document.querySelector('[data-asof]').getBoundingClientRect();
    const wallet = document.querySelector('.wallet-f')?.getBoundingClientRect();
    return {
      ids: cards.map(c => c.dataset.card),
      omits: !/Vesting|Latest claims|Latest distributions/.test(page.textContent),
      scroll: document.documentElement.scrollWidth > innerWidth,
      range: !document.getElementById('range').classList.contains('is-off'),
      headerOverlap: !wallet || (clock.left < wallet.right && clock.right > wallet.left && clock.top < wallet.bottom && clock.bottom > wallet.top),
      axis: option?.xAxis[0].type,
      last: option?.series.map(line => line.data.at(-1)?.[0]),
      trading: trade && [trade.x.length, trade.series.length, trade.legend.length, trade.headline.label],
      tileRows: new Set(cards.filter(c => c.classList.contains('is-stat')).map(c => c.offsetTop)).size,
    };
  });
  if (JSON.stringify(view.ids) !== JSON.stringify(GENESIS_CARDS) || !view.omits || view.range) problems.push(`${where}: unexpected cards, range or legacy copy`);
  if (view.scroll) problems.push(`${where}: page scrolls sideways`);
  if (view.headerOverlap) problems.push(`${where}: the header clock overlaps the wallet field`);
  if (view.axis !== 'value' || JSON.stringify(view.last) !== '[2.375,1.125]') problems.push(`${where}: the holding chart lost a partial elapsed hour or wave`);
  if (JSON.stringify(view.trading) !== JSON.stringify([9, 1, 0, 'Past 7 days'])) problems.push(`${where}: the daily trading chart has an unexpected plot or headline`);
  if (view.tileRows !== (width === 390 ? 3 : 1)) problems.push(`${where}: the five tiles wrap into ${view.tileRows} rows`);

  if (SHOTS) {
    await mkdir(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `genesis-${width}.png`), fullPage: true });
  }
  const table = page.locator('[data-card="var.top"]');
  const row = table.locator('tbody tr').first();
  const zeroWallet = '0x' + '3'.repeat(40), unknownWallet = '0x' + '4'.repeat(40);
  await page.route('**/live/wallet/**', route => {
    const request = new URL(route.request().url());
    if (request.search !== '?view=genesis') return route.fulfill({ status: 400 });
    const address = request.pathname.split('/').at(-1);
    const as_of = '2026-04-14T00:00:00Z', recipients = 213808;
    if (address === zeroWallet || address === unknownWallet) {
      return route.fulfill({ json: { as_of, recipients, view: 'genesis', row: [null, address === zeroWallet ? 0 : null, null, null, null, [], 250], genesis: null } });
    }
    return route.fulfill({ json: {
      as_of, recipients, view: 'genesis', row: [1, 1000, 500, [500, 0, 0, 500], 1, [[1776000000, 100, 4, '2'.repeat(40)]]],
      kinds: ['claim', 'exchange', 'pool', 'wallet', 'returned', 'contract'], cats: ['held', 'exchange', 'pool', 'elsewhere'],
    } });
  });
  await row.locator('td').nth(1).click({ timeout: 4000 });
  const panel = page.locator('.ins-wallet:not([hidden])');
  await panel.getByText('Returned', { exact: true }).waitFor({ timeout: 4000 });
  const held = await panel.locator('[data-k="held"] .hl-v').innerText();
  if (!held.startsWith('500') || /Vesting/.test(await panel.innerText())) problems.push(`${where}: wallet panel shows the legacy balance or destinations`);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `genesis-wallet-${width}.png`) });
  await panel.getByRole('button', { name: 'Close' }).click();
  await page.evaluate(() => window.scrollTo(0, 0));
  for (const [address, message] of [[zeroWallet, 'No Genesis Distribution'], [unknownWallet, 'Distribution data unavailable']]) {
    const input = page.getByRole('textbox', { name: 'Wallet' });
    await input.fill(address, { timeout: 4000 });
    await input.press('Enter');
    await panel.getByText(message, { exact: true }).waitFor({ timeout: 4000 });
    const balance = await panel.locator('[data-k="balance"] .hl-v').innerText();
    if (!balance.startsWith('250') || await panel.locator('[data-k="held"]').count()) {
      problems.push(`${where}: lookup conflates missing distribution coverage and the independently verified balance`);
    }
    await panel.getByRole('button', { name: 'Close' }).click();
  }
  return problems;
}

async function launchSweep(browser) {
  const problems = [], seen = [];
  let states;
  try { states = await launchStates(); } catch (e) { return { problems: [`the launch fixtures could not be read: ${String(e.message).split('\n')[0]}`], note: null }; }
  const t0 = Date.now();
  for (const st of states) {
    let relay = st.relay;
    const server = await serve({ files: { var_trading: NO_TRADING, ...st.files }, relay: relay === 'down' ? 'down' : () => relay(), publicArmed: true });
    const base = `http://127.0.0.1:${server.address().port}/`;
    const tabs = [];
    try {
      tabs.push(...await Promise.all(LAUNCH_PAGES.map(async route => [route, await launchTab(browser, base, route, st)])));
      const first = await Promise.all(tabs.map(([route, t]) => t.wait(st.expect(route), st.relay === 'down' ? 25000 : 15000).then(r => [route, r])));
      for (const [route, r] of first) {
        seen.push(`${route.replace('token/var', '') || '/'} ${r.cards.filter(c => c.shown).length}`);
        if (r.path !== `/${route}`) problems.push(`${st.name}, /${route}: the router went to ${r.path}`);
        problems.push(...faults(`${st.name}, /${route} in a fresh tab`, r, st.expect(route)));
      }
      if (st.genesisJourney) {
        const desktop = tabs.find(([route]) => route === GENESIS_ROUTE)[1];
        const mobile = await launchTab(browser, base, GENESIS_ROUTE, st, 390);
        try {
          const snapshot = await mobile.wait(st.expect(GENESIS_ROUTE), 15000);
          problems.push(...faults(`${st.name}, mobile Genesis`, snapshot, st.expect(GENESIS_ROUTE)));
          const journeys = await Promise.allSettled([genesisJourney(desktop.page, 1440), genesisJourney(mobile.page, 390)]);
          for (const journey of journeys) {
            if (journey.status === 'fulfilled') problems.push(...journey.value);
            else problems.push(`Genesis journey: ${String(journey.reason).split('\n')[0]}`);
          }
        } finally {
          const video = mobile.page.video();
          await mobile.context.close();
          if (video) await video.saveAs(path.join(SHOTS, 'genesis-demo.webm'));
        }
      }
      if (st.swap) {
        // the relay's next frame in the same socket (a replay done): the cards that stood must never blank in between
        await Promise.all(tabs.map(([route, t]) => t.watch(LAUNCH_CARDS[route])));
        relay = st.swap.relay;
        pushReaders(server, st.swap.frame);
        const after = await Promise.all(tabs.map(([route, t]) => t.wait(st.swap.expect(route), 15000).then(async r => [route, r, await t.blanks()])));
        for (const [route, r, blank] of after) {
          problems.push(...faults(`${st.name}, /${route} after the swap`, r, st.swap.expect(route)));
          if (blank.length) problems.push(`${st.name}, /${route}: ${blank.join(', ')} went empty during the swap`);
        }
      }
      if (st.then) {
        // the relay resets: its next epoch, and every reader's socket closed with 1012
        relay = st.then.relay;
        closeReaders(server);
        const after = await Promise.all(tabs.map(([route, t]) => t.wait(st.then.expect(route), 20000, st.then.epoch).then(r => [route, r])));
        for (const [route, r] of after) problems.push(...faults(`${st.name}, /${route} after the reset`, r, st.then.expect(route)));
      }
    } finally {
      for (const [, t] of tabs) await t.context.close();
      server.close();
    }
  }
  return { problems, note: `${states.length} states x ${LAUNCH_PAGES.length} pages, each a fresh tab, in ${((Date.now() - t0) / 1000).toFixed(1)}s (cards shown: ${seen.join(', ')})` };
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
  if (argv.includes('--launch-only')) {
    // the launch states alone (a local check while the $VAR pages change; the gate always runs the whole sweep)
    const { browser, label } = await launch();
    const r = await launchSweep(browser);
    await browser.close();
    check('page: the $VAR launch states draw every page in a fresh tab, Live over cards, As of on a stale feed', r.problems, { note: `${r.note} in ${label}` });
    for (const c of checks) { console.log(`${c.problems.length ? 'FAIL' : 'pass'}  ${c.name}${c.note ? '  ·  ' + c.note : ''}`); c.problems.forEach(x => console.log('      ' + x)); }
    process.exit(checks.some(c => c.problems.length) ? 1 : 0);
  }
  const { CATALOG, cardRoutes, guessed, derived, waterfalls, tiles, legacy, home, inState, stateDoc } = await staticChecks();
  const byId = new Map(CATALOG.map(c => [c.id, c]));
  const accept = JSON.parse(readFileSync(path.join(HERE, 'accept.json'), 'utf8'));
  const waived = (accept.headline || []).map(w => [...w.cards].sort().join(' and '));
  const periods = stateDoc('financials')?.periods, asOf = stateDoc('meta')?.data_as_of;
  const reviewing = termsUnderReview(stateDoc('var'), stateDoc('token'));
  const reportErrors = [];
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
        if (route === 'financials/results') {
          // A 7D deep link resolves to 30D here. Use the range the page actually drew.
          const effective = new URL(s.at, base).searchParams.get('range') || range;
          const { matches, errors } = reportOverlap({ periods, asOf, range: effective, cards: visible,
            catalog: byId, fields: accept.singleReport?.fields });
          for (const { id, text } of matches) waived.push(`${route}|${range}@${width}|${text}|${id} and fin.waterfall`);
          for (const error of errors) reportErrors.push(`${where}: ${error}`);
        }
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
          const announcement = announcementState(entry, c, reviewing, s.prelaunchVar && entry && inState(entry), s.at);
          if (announcement === 'pending') continue;
          if (announcement === 'invalid') {
            found.empty.push(`${where}: card ${c.id} does not match the VAR terms review state`);
            continue;
          }
          if (c.empty) {
            const has = entry ? fileHasData(entry) : true;      // a page without catalog cards (research, data, a market) always has data
            if (has) found.empty.push(`${where}: card ${c.id} says "${c.nodata || 'empty'}" but ${entry ? entry.file + '.json has values' : 'its page has data'}`);
            continue;
          }
          if (((!entry && isSummary(route) && c.plots.length === 0) || (entry && entry.form === 'table')) && c.rows === 0) found.empty.push(`${where}: card ${c.id} has no rows`);
          if (c.id === 'ex.venue' && c.plots.length !== 1) found.blank.push(`${where}: Execution needs one active plot, found ${c.plots.length}`);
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
  const chartFree = await chartFreeSweep(browser, base, routes.filter(r => isSummary(r) && !notRoutes.has(r)), home);
  // the $VAR launch states: on a push and a run by hand, never on an hourly data publish (--no-shift), as the layout shift
  const launchRes = argv.includes('--no-shift')
    ? { problems: [], note: 'not run on this publish (--no-shift): it runs on every push and every run by hand' }
    : await launchSweep(browser);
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
  check('page: Research Library and Data download no chart library; a link from them still draws charts', chartFree.problems, { note: chartFree.note });
  check('page: no layout shift over the budget on any route, at a phone and a desktop width', shift.problems, { note: shift.note });
  check('page: the $VAR launch states draw every page in a fresh tab, Live over cards, As of on a stale feed', launchRes.problems, { note: launchRes.note });
  // an hourly data publish (--no-shift) only warns: a control that changes nothing is a display fault, and the owner has
  // ruled out freezing the site's data over one (4 Dec 2026); a push or a run by hand blocks on it
  check('page: no card control offers two options that draw the same figures', collapse(found.controls),
    { blocking: !argv.includes('--no-shift'), note: `${tried.controls} controls, ${tried.options} options on ${routes.length} routes x ${RANGES.length} ranges at ${WIDTHS[0]} px in ${tried.seconds.toFixed(1)}s${argv.includes('--no-shift') ? ' (an hourly publish: a warning)' : ''}` });
  check('page: the Interval draws a weekly and a monthly view, named on the control, the unit line and the address, with the headline unchanged', found.interval,
    { note: `${intervalStates} views (${INTERVAL_VIEWS.map(([, id, r, g]) => `${id} ${r} ${g}`).join(', ')}) at ${WIDTHS[0]} px in ${intervalSeconds.toFixed(1)}s` });
  check('page: single-report amounts agree with the reported statement', collapse(reportErrors));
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
