// Actual public-route regression, desktop and phone, with the production Hub and page modules.
// node tests/var-price-history-browser.mjs /absolute/checkout /absolute/offline/public-data-directory
// Every HTTP and WebSocket request is fulfilled locally; no server, provider or owner session is contacted.
import assert from 'node:assert/strict';
import { chromium } from '../qa/node_modules/playwright/index.mjs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = path.resolve(process.argv[2] || '.'), reference = path.resolve(process.argv[3] || path.join(root, 'site'));
const { Hub } = await import(pathToFileURL(path.join(root, 'relay/hub.js')));
const ORIGIN = 'http://127.0.0.1:45969', MIN = 60000, T = Date.parse('2026-12-05T12:00:00Z'), iso = t => new Date(t).toISOString();
const bar = i => ({ start: T + i * MIN, o: 100 + i, h: 101 + i, l: 99 + i, c: 100.5 + i, v: 10 + i, net: i % 2 ? -0.25 : 0.5, closed: true, ref: 'bybit', source_ts: T + i * MIN + 59000 });
const original = Array.from({ length: 70 }, (_, i) => bar(i));
const tk = (n, price) => ({ price, ts: T + n * MIN + 40000, turnover: 1234567.89, ref: 'bybit', venues: { bybit: [price, 1234567.89] } });
const launch = { public_armed: true, at: null, venues: [{ venue: 'bybit', symbol: 'VARUSDT' }], chain: 'ethereum', token: `0x${'a'.repeat(40)}`, decimals: 18 };
const types = { '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-background-networking'] });
const results = [];
try {
  for (const width of [1440, 390]) for (const transport of ['http', 'ws', 'both']) {
    const hub = new Hub({ epoch: 'price-fixture', clock: () => T + 70 * MIN + 45000 });
    hub.set('launch', launch); hub.set('first', { trade: iso(T), launch_price: 104.5 });
    hub.set('tk', tk(70, 171.25)); hub.set('bar', { ...bar(70), closed: false, c: 171.25, v: 5.5 });
    hub.events(original.map(b => ['bar', b]));
    // Three late thinner-source repeats must not alter the first accepted minute or its volume.
    for (const i of [3, 21, 48]) hub.event('bar', { ...bar(i), c: 999, v: 999 });
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height: 900 } });
    const page = await context.newPage(), sockets = [], errors = []; let external = 0;
    page.on('pageerror', e => errors.push(e.message)); await page.clock.setFixedTime(new Date(T + 75 * MIN));
    await context.route('**/*', async route => {
      const u = new URL(route.request().url());
      if (u.origin !== ORIGIN) { external++; return route.abort(); }
      if (u.pathname === '/live/var-arm') return route.fulfill({ json: { public_armed: true } });
      if (u.pathname === '/live/state.json') return transport === 'ws' ? route.fulfill({ status: 503, body: '' }) : route.fulfill({ contentType: 'application/json', body: hub.state() });
      if (u.pathname === '/data/var_live.json') return route.fulfill({ json: { token: null } });
      if (u.pathname === '/data/var_launch.json') return route.fulfill({ json: {} });
      if (u.pathname === '/data/var_treasury.json') return route.fulfill({ status: 503, body: '' });
      for (const dir of [path.join(root, 'site'), reference]) for (const rel of [u.pathname.slice(1), `${u.pathname.slice(1)}/index.html`]) {
        const f = path.resolve(dir, rel);
        if (!f.startsWith(`${dir}/`)) continue;
        try { if ((await stat(f)).isFile()) return route.fulfill({ body: await readFile(f), contentType: types[path.extname(f)] || 'application/octet-stream' }); } catch { /* next local asset */ }
      }
      return route.fulfill({ status: 404, body: '' });
    });
    await context.routeWebSocket('**/*', ws => {
      assert.equal(new URL(ws.url()).origin.replace('ws:', 'http:'), ORIGIN); sockets.push(ws);
      if (transport === 'http') return ws.close({ code: 1001 });
      for (const frame of hub.snapshot(Object.fromEntries(new URL(ws.url()).searchParams))) ws.send(frame);
    });
    await page.goto(`${ORIGIN}/token/var/`, { waitUntil: 'load' }); await page.waitForSelector('html.is-ready');
    const read = () => page.evaluate(async () => {
      const { peek } = await import('/js/data.js'), f = peek('var_live'), card = document.querySelector('[data-card="var.price"]');
      return { candles: f.candles, price: f.market?.price, opening: f.market?.launch_price, first: f.market?.first_trade, visible: !!card && !card.hidden, points: card?.__card?.view?.x?.length || 0 };
    });
    await page.waitForFunction(async () => (await import('/js/data.js')).peek('var_live')?.candles?.m1?.ts?.length === 71);
    await page.waitForTimeout(400);
    const check = async (price, total) => {
      const v = await read(), c = v.candles.m1;
      assert.equal(v.price, price); assert.equal(v.opening, 104.5); assert.equal(Date.parse(v.first), T); assert.equal(v.visible, true); assert.ok(v.points > 1);
      assert.deepEqual(c.ts.slice(0, 70).map(Date.parse), original.map(b => b.start));
      for (const k of ['o', 'h', 'l', 'c', 'v']) assert.deepEqual(c[k].slice(0, 70), original.map(b => b[k]), k);
      for (const b of Object.values(v.candles)) assert.ok(Math.abs(b.v.reduce((a, n) => a + n, 0) - total) < 0.005);
      return v;
    };
    await check(171.25, 3120.5);
    if (transport !== 'http') {
      const ws = sockets.at(-1), send = data => ws.send(JSON.stringify({ t: 'd', seq: hub.seq, ev: [], ...data }));
      send({ tk: tk(71, 172.25) }); send({ tk: tk(68, 88.25) }); await page.waitForTimeout(300);
      await check(172.25, 3120.5);
    }
    assert.equal(external, 0); assert.deepEqual(errors, []);
    results.push({ width, transport, closedMinutes: 70, closedVolume: 3115, formingVolume: 5.5, currentPrice: transport === 'http' ? 171.25 : 172.25, passed: true });
    await context.close();
  }
  console.log(JSON.stringify(results));
} finally { await browser.close(); }
