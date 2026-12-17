// Draws the link-preview images of the pages and the largest markets (og/index.json, written by
// pipeline/build_pages.py) in the publish job, after the gate, with the page checks' browser.
//
//   node qa/og/pages.mjs --site site [--budget 100]
//
// Each image carries the page's one or two headline figures as the page prints them: the site (the built folder,
// served here from memory as the host serves it) is opened once, at 1440 x 900, and moved from page to page in place;
// the first two cards that print a figure give it (title, figure, the headline's own label). qa/og/page.html then draws
// the lockup, the page's name, those figures, the data time and "by Ponyo", and the image is saved to
// <site>/og/<path>.png (written whole, then renamed into place).
//
// Best effort, never a reason to hold a publish: it stops at the budget (seconds, from its start, browser launch
// included) and leaves the rest as they are; ci/live.py og then keeps the deployed image wherever none was drawn. Exit 0
// when every image was drawn, 1 otherwise (the step goes on: continue-on-error). Browser: Playwright's own Chromium,
// else the installed Chrome (VM_BROWSER as in qa/render.mjs).

import { createServer } from 'node:http';
import { arc, style } from './arc.mjs';
import { readFileSync, writeFileSync, renameSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve, extname, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const started = Date.now();
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const argv = process.argv.slice(2);
const opt = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback; };
const SITE = resolve(opt('site', join(ROOT, 'site')));
const BUDGET_MS = Number(opt('budget', '100')) * 1000;
const deadline = started + BUDGET_MS;
const left = () => deadline - Date.now();
const log = (...a) => console.log(`og: ${((Date.now() - started) / 1000).toFixed(1)}s`, ...a);
// a hard stop a little after the budget, whatever the browser is doing
setTimeout(() => { log('stopped at the hard limit'); process.exit(1); }, BUDGET_MS + 8000).unref();

const require = createRequire(join(ROOT, 'qa', 'package.json'));

const isFile = f => { try { return statSync(f).isFile(); } catch { return false; } };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };

async function main() {
  const manifest = JSON.parse(readFileSync(join(SITE, 'og', 'index.json'), 'utf8'));
  const meta = JSON.parse(readFileSync(join(SITE, 'data', 'meta.json'), 'utf8'));
  const items = manifest.images || [];
  if (!items.length || new Set(items.map(it => it.file)).size !== items.length) throw new Error('Missing or duplicate preview targets');
  const host = String(manifest.origin || 'https://varmonitor.xyz').replace(/^https?:\/\//, '');
  const card = readFileSync(join(HERE, 'page.html'), 'utf8').replace('<!--STYLE-->', style).replace('<!--MARK-->', arc);

  // the built site as the host serves it: a file, else the page file of a path; the card page from memory
  const server = createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (rel === '/__og/page.html') { res.writeHead(200, { 'Content-Type': TYPES['.html'] }).end(card); return; }
    for (const t of rel.endsWith('/') ? [rel + 'index.html'] : [rel, rel + '/index.html']) {
      const file = normalize(join(SITE, t));
      if (file.startsWith(SITE + sep) && isFile(file)) {
        res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' }).end(readFileSync(file));
        return;
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const { chromium } = require('playwright');
  const want = process.env.VM_BROWSER;
  let browser = null;
  for (const o of [want && want !== 'chrome' && want !== 'bundled' ? { executablePath: want } : null, !want || want === 'bundled' ? {} : null, !want || want === 'chrome' ? { channel: 'chrome' } : null].filter(Boolean)) {
    try { browser = await chromium.launch({ headless: true, ...o }); break; } catch { /* the next one */ }
  }
  if (!browser) throw new Error('no browser could be launched');
  let drawn = 0;
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
    // the live strip's Arbitrum endpoints are not needed for a figure: refused, as the strip absorbs
    await context.route(u => !u.href.startsWith(base), r => r.abort());
    const site = await context.newPage();
    const draw = await context.newPage();
    await draw.setViewportSize({ width: 1200, height: 630 });
    await draw.goto(`${base}/__og/page.html`);
    await draw.waitForFunction(() => window.__ready === true, null, { timeout: 10000 });
    // A missing shared asset affects every image. Fail once before writing any files.
    await draw.evaluate(async () => {
      for (const img of document.images) {
        try { await img.decode(); } catch { throw new Error('Cannot decode ' + img.getAttribute('src')); }
      }
    });
    // Navigation and chart settlement rely on animation frames. Keep the dashboard
    // in front while the other tab only lays out static text and takes screenshots.
    await site.bringToFront();
    log(`browser ${browser.version()}, ${items.length} images to draw`);

    const settled = title => site.waitForFunction(t => {
      const de = document.documentElement;
      return document.title === t && de.classList.contains('is-done') && !document.querySelector('.is-held, .card.is-loading');
    }, title, { timeout: Math.max(1000, Math.min(8000, left())) });
    // the first two cards that print a figure, or the cards the manifest names (a live page: pages.json `live`)
    const figures = ids => site.evaluate(ids => {
      const seen = e => !!e && !e.hidden && e.getClientRects().length > 0;
      const text = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
      const out = [];
      const named = Array.isArray(ids) ? ids.map(id => document.querySelector(`#page section.card[data-card="${CSS.escape(id)}"]`)).filter(Boolean) : null;
      for (const c of named || document.querySelectorAll('#page section.card')) {
        // the run-rate and live strips are lines of their own, not a card's headline
        if (!seen(c)) continue;
        const v = c.querySelector('.hl-v');
        if (!seen(v)) continue;
        const word = v.querySelector('.is-word');
        const value = [...v.childNodes].filter(n => n !== word).map(n => n.textContent).join('').trim();
        if (!/\d/.test(value)) continue;
        // a named card prints its change before its label (`+1.0% 24 hours`): the label alone would say nothing
        const change = named ? text(c.querySelector('.hl-d')) : '';
        out.push({ title: text(c.querySelector('.card-title')), value, word: text(word), label: [change, text(c.querySelector('.hl-l'))].filter(Boolean).join(' ') });
        if (out.length === 2) break;
      }
      return out;
    }, ids || null);

    let first = true;
    // Retry transient failures after giving every other page a first pass.
    const queue = items.slice();
    for (const [index, it] of queue.entries()) {
      if (left() < 1500) { log(`budget reached: ${items.length - drawn} images left as they were`); break; }
      try {
        if (first || index >= items.length) { await site.goto(base + it.path, { waitUntil: 'load' }); first = false; }
        else await site.evaluate(h => { history.pushState(null, '', h); dispatchEvent(new PopStateEvent('popstate', { state: null })); }, it.path);
        await settled(it.title);
        const figs = it.figures === false ? [] : await figures(Array.isArray(it.figures) ? it.figures : null);     // a bare page (pages.json `bare`): its name only
        const ok = await draw.evaluate(x => window.draw(x), { ...it, address: host + it.path, asOf: meta.data_as_of, figures: figs });
        if (!ok) throw new Error('Preview font unavailable');
        const png = await draw.screenshot({ type: 'png', clip: { x: 0, y: 0, width: 1200, height: 630 } });
        const out = join(SITE, it.file);
        if (!normalize(out).startsWith(join(SITE, 'og') + sep)) throw new Error(`${it.file} is outside og/`);
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out + '.tmp', png);
        renameSync(out + '.tmp', out);
        drawn++;
      } catch (e) {
        if (index < items.length) queue.push(it);
        log(`${it.path}: ${String(e && e.message || e).split('\n')[0]}`);
      }
    }
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
  log(`${drawn} of ${items.length} images drawn into ${join(SITE, 'og')}`);
  return drawn === items.length ? 0 : 1;
}

main().then(code => process.exit(code), e => { log(`could not run: ${String(e && e.message || e).split('\n')[0]}`); process.exit(1); });
