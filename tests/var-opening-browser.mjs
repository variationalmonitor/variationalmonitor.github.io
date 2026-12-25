// Manual Chrome regression against the actual public entrypoint. Usage:
// node tests/var-opening-browser.mjs /absolute/checkout /absolute/offline/public-data-directory
// All HTTP/WS traffic is fulfilled from local public fixtures. No live server or external request is permitted.
import assert from 'node:assert/strict';
import { chromium } from '../qa/node_modules/playwright/index.mjs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
const root = path.resolve(process.argv[2] || '.'), reference = path.resolve(process.argv[3] || path.join(root, 'site/data'));
const saved = JSON.parse(await readFile(path.join(root, 'tests/fixtures/relay_state.json'), 'utf8'));
const ms = Math.floor(Date.now() / 60000) * 60000, iso = t => new Date(t).toISOString();
// Only this simulated relay is authorised. No production file is used to arm it.
const launch = { public_armed: true, venues: [{ venue: 'bybit', symbol: 'VARUSDT' }], at: iso(ms - 600000), token: `0x${'a'.repeat(40)}`, chain: 'ethereum', decimals: 18 };
const first = { trade: launch.at, launch_price: 6, launch_price_at: iso(ms - 300000) };
const fixture = { t: 'snap', v: 1, epoch: 'new', seq: 1, ver: 1, at: ms, launch, first: null,
  heads: {}, src: {}, tk: null, bar: null, bars: [], events: [], cover: {}, gap: {}, more: 0,
  lg: { ...saved.lg, ts: iso(ms), status: 'live' }, lgl: saved.lgl, lgs: null, market: null };
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.html': 'text/html', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-background-networking'] });
try {
  for (const olderHourly of [false, true]) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    let socket, failed = false, reads = 0, external = 0;
    const file = { as_of: iso(ms), token: { contract: launch.token, chain: 'ethereum' }, fallback: {
      at: iso(ms), launch, first: olderHourly ? first : null, lg: fixture.lg, lgl: fixture.lgl, lgs: null, tk: null, market: null,
    } }; // deliberately no epoch: old-format hourly files must also respect an authoritative new-epoch retraction
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://127.0.0.1:45969') { external++; return route.abort(); }
      if (url.pathname === '/live/var-arm') return route.fulfill({ json: { public_armed: true } });
      if (url.pathname === '/live/state.json') { reads++; return failed ? route.fulfill({ status: 503, body: '' }) : route.fulfill({ json: fixture }); }
      if (url.pathname === '/data/var_live.json') return route.fulfill({ json: file });
      const rel = url.pathname.slice(1);
      for (const base of [path.join(root, 'site'), reference]) {
        for (const name of [rel, `${rel}/index.html`, rel.startsWith('data/') ? rel.slice(5) : rel]) {
          const f = path.resolve(base, name);
          if (!f.startsWith(`${base}/`)) continue;
          try { if ((await stat(f)).isFile()) return route.fulfill({ body: await readFile(f), contentType: mime[path.extname(f)] || 'application/octet-stream' }); } catch { /* next local file */ }
        }
      }
      return route.fulfill({ status: 404, body: '' });
    });
    await context.routeWebSocket('**/*', ws => { socket = ws; if (failed) ws.close(); else ws.send(JSON.stringify(fixture)); });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.clock.install();
    await page.goto('http://127.0.0.1:45969/token/var', { waitUntil: 'load' });
    await page.waitForSelector('html.is-ready');
    await page.waitForFunction(() => document.querySelector('[data-card="var.t_points"]:not([hidden])'));
    assert.ok(socket);
    const visible = () => page.locator('section.card:not([hidden])').evaluateAll(xs => xs.map(x => x.dataset.card));
    assert.ok((await visible()).includes('var.t_points'), 'cold route shows the actual prelaunch cards');
    assert.ok(!(await visible()).includes('var.t_price'));
    if (!olderHourly) {
      socket.send(JSON.stringify({ t: 'd', seq: 2, ev: [], first, tk: { price: 7.5, ts: ms, turnover: 100, ref: 'bybit', venues: { bybit: [7.5, 100] } } }));
      await page.waitForFunction(() => document.querySelector('[data-card="var.t_price"]:not([hidden])'));
      socket.send(JSON.stringify({ ...fixture, epoch: 'newer', seq: 3 }));
      await page.waitForFunction(() => document.querySelector('[data-card="var.t_points"]:not([hidden])'));
    }
    const beforeDisconnect = reads;
    failed = true; socket.close();
    // Socket close and intercepted responses run outside the page's virtual
    // clock. Yield to the transport between ticks, even on a busy runner.
    for (let sec = 0; sec < 70; sec++) {
      await page.clock.runFor(1000);
      await page.waitForTimeout(20);
    }
    assert.ok(reads >= 2 && reads > beforeDisconnect, 'HTTP retry after the disconnect');
    assert.ok((await visible()).includes('var.t_points'));
    assert.ok(!(await visible()).includes('var.t_price'), 'a stale hourly first never reactivates Price');
    assert.equal(external, 0); assert.deepEqual(errors, []);
    console.log(JSON.stringify({ olderHourly, beforeCards: (await visible()).length, reads, external, pageErrors: errors.length }));
    await context.close();
  }
} finally { await browser.close(); }
