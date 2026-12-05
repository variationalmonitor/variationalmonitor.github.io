// The page's side of the dress rehearsal on the relay (relay3, AGENTS.md "The dress rehearsal on Cloudflare"): the
// secret in the address only once, kept for the tab, the rehearsal paths and never the live relay, its header and marks,
// and nothing at all for a reader without the secret. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { take, mark } from '../site/js/rehearsal.js';
import { relayUrls, relaySource } from '../site/js/relay.js';
import { start } from '../site/js/varlive.js';

const store = () => { const m = new Map(); return { m, getItem: k => m.get(k), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }; };
const hist = () => ({ state: null, calls: [], replaceState(st, t, url) { this.calls.push(url); } });
const loc = href => ({ href, protocol: new URL(href).protocol, host: new URL(href).host });
test('the operator selects a tab with a non-secret marker; a legacy tab migrates without keeping its old key', () => {
  const st = store(), h = hist();
  assert.equal(take(loc('https://varmonitor.xyz/token/var?range=7d#rehearsal'), st, h), true);
  assert.deepEqual(h.calls, ['/token/var?range=7d']);
  assert.deepEqual([...st.m], [['vm.rehearsal-mode', '1']]);
  assert.equal(take(loc('https://varmonitor.xyz/overview'), st, h), true);
  const old = store(); old.setItem('vm.rh', 'obsolete fixture');
  assert.equal(take(loc('https://varmonitor.xyz/overview'), old, h), true);
  assert.deepEqual([...old.m], [['vm.rehearsal-mode', '1']]);
});
test('a regular tab has no private mode or stored marker', () => {
  const st = store(), h = hist();
  assert.equal(take(loc('https://varmonitor.xyz/token/var#heading'), st, h), false);
  assert.equal(st.m.size, 0); assert.equal(h.calls.length, 0);
  assert.deepEqual(relayUrls(loc('https://varmonitor.xyz/token/var')), { stream: 'wss://varmonitor.xyz/live/stream', state: 'https://varmonitor.xyz/live/state.json', rehearsal: false });
});

test('in the mode the page reads the rehearsal object\'s two paths and never the real relay', () => {
  assert.deepEqual(relayUrls(loc('https://varmonitor.xyz/token/var'), true),
    { stream: 'wss://varmonitor.xyz/live/rehearsal/stream', state: 'https://varmonitor.xyz/live/rehearsal/state.json', rehearsal: true });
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
  const asked = [], urls = relayUrls(loc('https://varmonitor.xyz/token/var'), true);
  let missing = null;
  const src = relaySource(urls, {}, { missing: v => { missing = v; } }, { WS: FakeWS, fetchImpl: async u => { asked.push(u); return { ok: false, status: 404 }; }, first: 50, quiet: 100, polls: 20, random: () => 0.3 });
  await sleep(2600);
  src.stop();
  assert.equal(missing, true, 'not running');
  assert.ok(asked.length >= 1);
  assert.ok(FakeWS.all.length >= 1);
  assert.ok([...asked, ...FakeWS.all.map(w => w.url)].every(u => u.includes('/live/rehearsal/')), 'never the live relay');
});

test('the engine in the mode: no launch file, no base read again, the header told when the path is gone', async () => {
  FakeWS.all = [];
  let told = 0;
  const s = start({ file: { as_of: '2026-12-04T11:00:00Z', token: null }, recipients: null, relay: relayUrls(loc('https://varmonitor.xyz/token/var'), true),
    relayOpts: { WS: FakeWS, fetchImpl: async () => ({ ok: false, status: 404 }), first: 50, quiet: 100, polls: 20, random: () => 0.3 },
    redraw: () => {}, status: () => { told++; }, reread: null, rereadLaunch: null, rereadBase: null });
  await sleep(2600);
  assert.equal(s.missing, true, 'Rehearsal not running');
  assert.ok(told > 0);
  s.stop();
});

test('only the boolean mode reaches the app; pages, share cards and wallet links contain no credential', () => {
  const app = readFileSync(new URL('../site/js/app.js', import.meta.url), 'utf8');
  assert.match(app, /import \{ REHEARSAL \} from '.\/rehearsal.js'/);
  assert.match(app, /relayUrls\(undefined, rh\)/);
  for (const f of ['card.js', 'data.js', 'catalog.js', 'wallet.js', 'route.js']) {
    assert.ok(!/\/rehearsal\.js'|vm\.rh|REHEARSAL/.test(readFileSync(new URL(`../site/js/${f}`, import.meta.url), 'utf8')), `${f} has no access to rehearsal credentials`);
  }
  assert.ok(!/rehearsal=/.test(readFileSync(new URL('../pipeline/build_pages.py', import.meta.url), 'utf8')));
});
