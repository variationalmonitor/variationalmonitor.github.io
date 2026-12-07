// The wallet panel's lookups (site/js/wallet.js, audit B24 and E12): the panel shows the answer to the latest lookup only,
// whatever order the replies come in, and the tab keeps a lookup only while it may be reused. No network: a fake fetch.
import test from 'node:test';
import assert from 'node:assert/strict';

const noop = () => {};
globalThis.document ??= { createElement: () => ({ getContext: () => ({ measureText: () => ({ width: 0 }) }) }), addEventListener: noop, documentElement: {}, querySelector: () => null };
globalThis.window ??= { addEventListener: noop, matchMedia: () => ({ matches: false }) };
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} };
globalThis.getComputedStyle ??= () => ({ getPropertyValue: () => '' });
globalThis.location ??= { origin: 'https://varmonitor.xyz', pathname: '/token/var', search: '', hash: '' };
const W = await import('../site/js/wallet.js');

const AT = 'https://varmonitor.xyz/live/wallet/';
const addr = n => '0x' + n.toString(16).padStart(40, '0');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const reply = (row, ms) => new Promise(r => setTimeout(() => r({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ row, as_of: '2026-03-31T12:00:00Z' }) }), ms));

test('Genesis wallet lookup preserves proven balances and distinguishes a zero allocation from unknown coverage', () => {
  const legacy = { row: [1, 700, 650, [600, 50], 1, [], 900] };
  const original = { row: [1, 700, 600, [600, 0, 0, 100], 0, [], 900], cats: ['held'] };
  assert.deepEqual(W.walletPresentation({ ...legacy, genesis: original }).row, original.row);
  assert.deepEqual(W.walletPresentation({ ...original, view: 'genesis' }).row, original.row);
  assert.deepEqual(W.walletPresentation(legacy).row, [1, 700, null, null, null, [], 900]);
  assert.deepEqual(W.walletPresentation({ row: [null, 0, 0, null, 0, [], 250] }).row, [null, 0, null, null, null, [], 250]);
  assert.deepEqual(W.walletPresentation({ row: [null, null, null, null, null, [], 250] }).row, [null, null, null, null, null, [], 250]);
  assert.deepEqual(W.walletPresentation(null), { f: null, row: null });
});

test('the browser opts in to Genesis without sharing the legacy response cache', async () => {
  const address = addr(0xeb1), calls = [];
  globalThis.fetch = async u => {
    calls.push(u);
    return reply([1, u.endsWith('?view=genesis') ? 18 : 20, 0], 0);
  };
  assert.equal((await W.latest(address, AT)).f.row[1], 20);
  assert.equal((await W.latest(address, AT, 'genesis')).f.row[1], 18);
  assert.equal((await W.latest(address, AT, 'genesis')).f.row[1], 18);
  assert.deepEqual(calls, [AT + address, AT + address + '?view=genesis']);
});

test('two lookups answered out of order: the panel takes the second wallet\'s answer, never the first\'s late one (B24)', async () => {
  const A = addr(0xa1), B = addr(0xb2);
  globalThis.fetch = async u => (u.endsWith(A) ? reply([5, 11, 11], 60) : reply([3, 22, 22], 5));
  const [a, b] = await Promise.all([W.latest(A, AT), W.latest(B, AT)]);
  assert.equal(a, null, 'the first lookup\'s reply, arriving last, is dropped');
  assert.equal(b.f.rows[B.slice(2)][1], 22);
});

test('a lookup told to wait (429) and then overtaken schedules nothing: only the latest lookup is asked again (B24)', async () => {
  const A = addr(0xa3), B = addr(0xb4);
  globalThis.fetch = async u => (u.endsWith(A) ? new Promise(r => setTimeout(() => r({ ok: false, status: 429, headers: { get: () => '3' } }), 30)) : reply([1, 7, 7], 5));
  const pa = W.latest(A, AT);
  await sleep(1);
  const pb = W.latest(B, AT);
  assert.equal(await pa, null, 'the told-to-wait reply belongs to a lookup since overtaken: no retry is scheduled for it');
  assert.equal((await pb).f.rows[B.slice(2)][1], 7);
});

test('the tab keeps a lookup only while it may be reused, and no more than 32 (E12)', async () => {
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  globalThis.fetch = async () => reply([1, 1, 1], 0);
  try {
    // forty distinct lookups eleven seconds apart: each has expired before the next
    for (let i = 0; i < 40; i++) { await W.latest(addr(0x1000 + i), AT); now += 11000; }
    await W.latest(addr(0x2000), AT);
    assert.equal(W.kept(), 1, 'only the lookup still within its ten seconds is kept');
    // a hundred within one second: the cap
    for (let i = 0; i < 100; i++) { await W.latest(addr(0x3000 + i), AT); now += 10; }
    assert.ok(W.kept() <= 32, `at most 32 kept (${W.kept()})`);
    // a lookup within its ten seconds is reused, not asked again
    let asked = 0;
    globalThis.fetch = async () => { asked++; return reply([1, 1, 1], 0); };
    await W.latest(addr(0x3000 + 99), AT);
    assert.equal(asked, 0);
  } finally { Date.now = real; }
});

test('a lookup answered 503 (relay5: unavailable for now) is treated as one told to wait: asked again after its Retry-After', async () => {
  const A = addr(0xc5);
  globalThis.fetch = async () => ({ ok: false, status: 503, headers: { get: k => (k === 'Retry-After' ? '7' : null) } });
  const got = await W.latest(A, AT);
  assert.deepEqual(got.f, { retry: 7 }, 'what the panel shows stays; it asks again in 7 s');
  let asked = 0;
  globalThis.fetch = async () => { asked++; return reply([2, 9, 9], 0); };
  await W.latest(A, AT);
  assert.equal(asked, 1, 'a 503 is never kept');
});

test('no row (404) for the zero or the burn address, or an address no transfer reached: the panel shows what any 404 shows (entries 19, 23)', async () => {
  for (const a of ['0x' + '0'.repeat(40), '0x000000000000000000000000000000000000dead', addr(0xd3)]) {
    globalThis.fetch = async () => ({ ok: false, status: 404, headers: { get: () => null } });
    const got = await W.latest(a, AT);
    assert.equal(got.f, null, `${a}: no row, as for any address the ledger has none for`);
  }
});
