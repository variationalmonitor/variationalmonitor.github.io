// The page's side of the dress rehearsal on the relay (relay3, AGENTS.md "The dress rehearsal on Cloudflare"): the
// secret in the address only once, kept for the tab, the rehearsal paths and never the live relay, its header and marks,
// and nothing at all for a reader without the secret. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { take, mark } from '../site/js/rehearsal.js';
import { relayUrls, relaySource } from '../site/js/relay.js';
import { start } from '../site/js/varlive.js';

const S = 'Ab3_kQ9-zz1yX2wV7uT6sR5p';            // 24 characters of the relay's shape
const store = () => { const m = new Map(); return { m, getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) }; };
const hist = () => ({ state: null, calls: [], replaceState(st, t, url) { this.calls.push(url); } });
const loc = href => ({ href, protocol: new URL(href).protocol, host: new URL(href).host });

test('the secret enters only from the address, is kept for the tab and is taken out of the address at once', () => {
  const st = store(), h = hist();
  assert.equal(take(loc(`https://varmonitor.xyz/token/var?range=7d&rehearsal=${S}#x`), st, h), S);
  assert.deepEqual(h.calls, ['/token/var?range=7d#x'], 'the address keeps everything else, never the secret');
  assert.equal(st.m.get('vm.rh'), S, 'kept for the tab');
  const h2 = hist();
  assert.equal(take(loc('https://varmonitor.xyz/overview'), st, h2), S, 'every page of the tab after it');
  assert.deepEqual(h2.calls, [], 'nothing to take out');
});

test('a reader without the secret: nothing changes, nothing is stored, the address is left as it is', () => {
  for (const href of ['https://varmonitor.xyz/token/var', 'https://varmonitor.xyz/token/var?rehearsal=short', 'https://varmonitor.xyz/token/var?rehearsal=' + 'x'.repeat(129),
    'https://varmonitor.xyz/token/var?rehearsal=has%20space%20in%20it%20and%20more%20chars']) {
    const st = store(), h = hist();
    assert.equal(take(loc(href), st, h), null, href);
    assert.deepEqual(h.calls, [], 'an address parameter the site does not take stays, as any unknown one does');
    assert.equal(st.m.size, 0);
  }
  assert.deepEqual(relayUrls(loc('https://varmonitor.xyz/token/var')), { stream: 'wss://varmonitor.xyz/live/stream', state: 'https://varmonitor.xyz/live/state.json', rehearsal: false });
});

test('in the mode the page reads the rehearsal object\'s two paths and never the real relay', () => {
  assert.deepEqual(relayUrls(loc('https://varmonitor.xyz/token/var'), S),
    { stream: `wss://varmonitor.xyz/live/r/${S}/stream`, state: `https://varmonitor.xyz/live/r/${S}/state.json`, rehearsal: true });
  assert.equal(relayUrls(loc('https://varmonitor.xyz/token/var'), 'bad'), null, 'a secret of another shape reads nothing, never the live relay');
});

test('the marks while in the mode: not indexed, not followed, no referrer', () => {
  const metas = [], doc = { head: { appendChild: m => metas.push(m) }, querySelector: q => metas.find(m => q.includes(`"${m.attrs.name}"`)) || null,
    createElement: () => ({ attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }) };
  mark(doc);
  assert.deepEqual(metas.map(m => [m.attrs.name, m.attrs.content]), [['robots', 'noindex, nofollow'], ['referrer', 'no-referrer']]);
});

class FakeWS {
  static all = [];
  constructor(url) { this.url = url; FakeWS.all.push(this); setTimeout(() => this.close(), 1); }
  send() {}
  close() { if (this.closed) return; this.closed = true; if (this.onclose) this.onclose(); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('a rehearsal path that answers 404 says not running, and nothing else is asked', async () => {
  FakeWS.all = [];
  const asked = [], urls = relayUrls(loc('https://varmonitor.xyz/token/var'), S);
  let missing = null;
  const src = relaySource(urls, {}, { missing: v => { missing = v; } }, { WS: FakeWS, fetchImpl: async u => { asked.push(u); return { ok: false, status: 404 }; }, first: 50, quiet: 100, polls: 20, random: () => 0.3 });
  await sleep(2600);
  src.stop();
  assert.equal(missing, true, 'not running');
  assert.ok(asked.length >= 1);
  assert.ok(FakeWS.all.length >= 1);
  assert.ok([...asked, ...FakeWS.all.map(w => w.url)].every(u => u.includes(`/live/r/${S}/`)), 'never the live relay');
});

test('the engine in the mode: no launch file, no base read again, the header told when the path is gone', async () => {
  FakeWS.all = [];
  let told = 0;
  const s = start({ file: { as_of: '2026-12-04T11:00:00Z', token: null }, recipients: null, relay: relayUrls(loc('https://varmonitor.xyz/token/var'), S),
    relayOpts: { WS: FakeWS, fetchImpl: async () => ({ ok: false, status: 404 }), first: 50, quiet: 100, polls: 20, random: () => 0.3 },
    redraw: () => {}, status: () => { told++; }, reread: null, rereadLaunch: null, rereadBase: null });
  await sleep(2600);
  assert.equal(s.missing, true, 'Rehearsal not running');
  assert.ok(told > 0);
  s.stop();
});

test('the secret goes nowhere but the relay\'s paths: one module takes it, the app hands it only to relayUrls', () => {
  const app = readFileSync(new URL('../site/js/app.js', import.meta.url), 'utf8');
  const uses = app.split('\n').filter(l => /\bREHEARSAL\b/.test(l) && !/^\s*\/\//.test(l));
  assert.equal(uses.length, 3, uses.join('\n'));
  assert.ok(uses.some(l => l.includes("import { SECRET as REHEARSAL, secretNow } from './rehearsal.js';")));
  assert.ok(uses.some(l => l.includes("const rehearsing = () => !!REHEARSAL && !previewed('var_live');")));
  assert.ok(uses.some(l => /relayUrls\(undefined, rh \? REHEARSAL : null\)/.test(l)), 'handed only to relayUrls');
  // the secret read again on close code 4001 (relay5 entry 14) goes the same one way: only to relayUrls
  const again = app.split('\n').filter(l => /\bsecretNow\b/.test(l) && !/^\s*\/\//.test(l));
  assert.equal(again.length, 2, again.join('\n'));
  assert.ok(again.some(l => l.includes("import { SECRET as REHEARSAL, secretNow } from './rehearsal.js';")));
  assert.ok(again.some(l => /rekey: \(\) => relayUrls\(undefined, secretNow\(\)\)/.test(l)), 'read again only for relayUrls');
  for (const f of ['card.js', 'data.js', 'catalog.js', 'wallet.js', 'route.js']) {
    assert.ok(!/\/rehearsal\.js'|vm\.rh|REHEARSAL/.test(readFileSync(new URL(`../site/js/${f}`, import.meta.url), 'utf8')), `${f} never sees it`);
  }
  // the page files and their preview images are made at build time, from no address
  assert.ok(!/rehearsal=/.test(readFileSync(new URL('../pipeline/build_pages.py', import.meta.url), 'utf8')));
});
