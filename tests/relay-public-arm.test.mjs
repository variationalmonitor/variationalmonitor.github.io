import assert from 'node:assert/strict';
import test from 'node:test';
import { Hub } from '../relay/hub.js';
import { Relay, factsOf, launchProblems } from '../relay/worker.js';
import { DIST, TOKEN } from './relay-audit-kit.mjs';

const at = '2026-12-06T12:30:00Z';
const first = { trade: at, launch_price: 7, launch_price_at: '2026-12-06T12:35:00Z' };
const facts = { at, token: TOKEN, distributor: DIST, chain: 'arbitrum', decimals: 18, venues: [{ venue: 'bybit', symbol: 'VARUSDT' }] };
const epoch = 'saved-public';
const h = { chain: 'arbitrum', n: 530988508, ts: 1796616230, processed: true };
const transfer = { block: 530988480, index: 1, ts: at, tx: 'receipt', n: 1, usd: 2.45 };
const req = path => new Request(`https://vm.fixture${path}`);
const hold = 'PUBLIC_VAR_AUTH_REQUIRED';

function seed() {
  const hub = new Hub({ epoch });
  hub.events([['tin', transfer], ['transfer', { block: 9, index: 0 }]]);
  hub.heads = { treasury: h, chain: { n: 9 } };
  hub.cover = { treasury: transfer.block, chain: 9 };
  hub.set('launch', { ...facts, public_armed: true });
  hub.set('first', first);
  hub.set('lg', { block: 9 });
  hub.set('market', { price: 7 });
  const alerts = { open: ['chain', 'treasury'], last_hour: 2, recent: [{ kind: 'launch:malformed', text: TOKEN }, { kind: 'treasury', text: 'Treasury recovered' }] };
  hub.set('src', { role: 'live', venues: { bybit: { up: true } }, chain: { up: true }, ledger: { block: 9 }, docs: { found: TOKEN }, launch_problems: [{ value: TOKEN }], alerts });
  return new Map([['first', first], ['state', {
    clean: true, role: 'live', hub: hub.save(), cursors: { treasury: { next: h.n + 1 } },
    docs: { status: 'read', found: TOKEN }, facts: { operator: { ...facts, public_armed: true }, found: { token: TOKEN, chain: 'arbitrum', decimals: 18 } },
  }]]);
}

async function relay({ value, store = seed(), role = 'live' }) {
  let response = value;
  const storage = {
    get: async k => store.get(k), put: async (k, v) => store.set(k, structuredClone(v)),
    getAlarm: async () => Date.now() + 1000, setAlarm: async () => {}, delete: async k => store.delete(k),
  };
  const ctx = { id: { name: role }, storage, blockConcurrencyWhile: fn => fn(), getWebSockets: () => [] };
  const instance = new Relay(ctx, { [hold]: 'on', TREASURY: 'off', OPS: { get: async k => {
    if (k === 'rehearsal') return 'fixture';
    if (k !== (role === 'live' ? 'launch' : 'rehearsal_launch')) return null;
    if (response instanceof Error) throw response;
    return response;
  } } });
  await instance.ready;
  return { instance, update: value => { response = value; } };
}

test('public restore with absent, invalid, or unavailable current authority strips saved VAR data and retains Treasury', async () => {
  for (const value of [null, JSON.stringify(facts), JSON.stringify({ ...facts, public_armed: false }), JSON.stringify({ ...facts, public_armed: 'true' }), '{broken', new Error('OPS unavailable')]) {
    const { instance } = await relay({ value });
    const arm = await instance.fetch(req('/var-arm'));
    assert.equal(arm.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await arm.json(), { public_armed: false });
    const s = await (await instance.fetch(req('/state'))).json();
    assert.equal(s.launch.public_armed, false);
    assert.equal(s.launch.token, null);
    assert.deepEqual(s.launch.venues, []);
    assert.equal(s.first, null);
    assert.equal(s.lg, null);
    assert.equal(s.market, null);
    assert.deepEqual(s.src.venues, {});
    assert.equal(s.src.chain, null);
    assert.equal(s.src.ledger, null);
    assert.equal(s.src.docs, null);
    assert.deepEqual(s.src.launch_problems, []);
    assert.deepEqual(s.src.alerts.open, ['treasury']);
    assert.deepEqual(s.src.alerts.recent, [{ kind: 'treasury', text: 'Treasury recovered' }]);
    assert.deepEqual(s.heads.treasury, h);
    assert.deepEqual(s.events.map(([,kind,e]) => [kind,e]), [['tin', transfer]]);
    assert.equal((await instance.fetch(req(`/wallet/${DIST}`))).status, 404);
    const found = instance.effectiveFacts();
    await instance.arrange(found, Date.now());
    assert.equal(instance.token, null);
    assert.equal(instance.links.size, 0);
  }
});

test('new private diagnostics stay private in held HTTP, socket snapshots, and saved public state', async () => {
  const store = seed();
  const { instance } = await relay({ value: null, store });
  instance.noteSent('launch:invalid', TOKEN);
  instance.noteSent('docs:found', TOKEN);
  instance.noteSent('ledger:open', TOKEN);
  instance.noteSent('treasury', 'Treasury still reading');
  instance.hub.set('src', instance.status(Date.now()));
  const http = await (await instance.fetch(req('/state'))).text();
  const socket = instance.hub.snapshot({}).join('\n');
  await instance.save(Date.now());
  const publicSaved = JSON.stringify(store.get('state').hub);
  for (const output of [http, socket, publicSaved]) {
    assert.ok(!output.includes(TOKEN));
    assert.ok(output.includes('Treasury still reading'));
  }
});

test('a current Boolean OPS arm permits public facts, and a failed later read restores the hold', async () => {
  const { instance, update } = await relay({ value: JSON.stringify({ ...facts, public_armed: true }) });
  const state = async () => (await instance.fetch(req('/state'))).json();
  assert.equal((await state()).launch.public_armed, true);
  assert.equal((await state()).launch.token, TOKEN);
  assert.deepEqual((await (await instance.fetch(req('/var-arm'))).json()), { public_armed: true });
  update(new Error('OPS unavailable'));
  await instance.readOperator(Date.now());
  assert.equal((await state()).launch.public_armed, false);
  assert.equal((await state()).launch.token, null);
});

test('public hold does not replace the private rehearsal launch record', async () => {
  const { instance } = await relay({ value: JSON.stringify(facts), role: 'rehearsal', store: new Map() });
  await instance.readOperator(Date.now());
  assert.equal(instance.publicVarHeld(), false);
  assert.equal(instance.effectiveFacts().token, TOKEN);
  assert.equal((await instance.fetch(req('/state'))).status, 404, 'anonymous rehearsal remains unavailable');
});


test('OPS schedule is checked on restore and refresh before authorizing a public launch', async t => {
  t.mock.method(console, 'log', () => {});
  const config = at => JSON.stringify({ ...facts, public_armed: true, at });
  const live = await relay({ value: config(at) });
  live.instance.notify = async () => {};
  for (const bad of [false, 0, '2026-13-17T09:00Z', '2026-02-29T09:00Z', '2026-12-17T24:00Z', '10 Dec']) {
    const value = config(bad);
    const raw = JSON.parse(value);
    assert.equal(factsOf(raw).at, bad);
    assert.deepEqual(factsOf(raw).venues, []);
    assert.ok(launchProblems(raw, value).some(p => p.part === 'at'));
    const cold = await relay({ value });
    live.update(value);
    await live.instance.readOperator();
    for (const { instance } of [cold, live]) {
      assert.equal(instance.publicVarHeld(), true);
      assert.deepEqual(instance.effectiveFacts().venues, []);
      assert.deepEqual(await (await instance.fetch(req('/var-arm'))).json(), { public_armed: false });
      const state = await (await instance.fetch(req('/state'))).json();
      assert.equal(state.launch.at, null);
      assert.equal(state.launch.public_armed, false);
      assert.deepEqual(state.launch.venues, []);
      assert.equal(state.launch.token, null);
      assert.equal(state.first, null);
    }
  }
  for (const valid of [undefined, null, '', at, '2028-02-29T09:00Z']) {
    live.update(config(valid));
    await live.instance.readOperator();
    assert.equal(live.instance.publicVarHeld(), false);
    assert.deepEqual(live.instance.effectiveFacts().venues, facts.venues);
  }
});
