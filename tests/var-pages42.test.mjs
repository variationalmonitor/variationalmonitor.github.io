// The four $VAR pages filled (spec 42): the new figures move on real events through the page's one ledger. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Ledger, byExchange } from '../site/js/varlive.js';
import { CATALOG } from '../site/js/catalog.js';

const A = n => '0x' + String(n).repeat(40).slice(0, 40);
const DIST = '0x' + 'd'.repeat(40), EX = '0x' + 'e'.repeat(40), POOL = '0x' + 'f'.repeat(40);
const base = () => ({
  as_of: '2026-03-31T12:35:00Z', token: { symbol: 'EDGE', supply: 1e9 }, market: { price: 1 },
  genesis: { tokens: 1000, claimed: 0, share: 0, recipients: 0, held: 0, held_share: null, median: null, to_venues_minutes: [] },
  bands: { rows: [0, 1, 2, 3, 4, 5].map(i => ({ label: String(i), recipients: 0, tokens: 0, share: 0 })), median: null, edges: [0, 100, 1000, 10000, 100000, 1000000] },
  did: { at: '', rows: ['held', 'locked', 'exchange', 'pool', 'elsewhere'].map(key => ({ key, label: key, tokens: 0, share: 0 })) },
  top: [], claims_latest: [], hourly: { ts: ['2026-03-31T12:00Z'], claimed_share: [0], held_share: [0], net_buy: [0] }, daily: { dates: ['2026-03-31'], burned: [0], burned_usd: [0], net_buy: [0] },
  burn: { tokens: 0, usd: 0, share: 0, list: [] },
});
const rec = (published = []) => ({ prefix: 12, rows: {}, distributor: DIST, burn: '0x000000000000000000000000000000000000dead', exclude: [], exchange: [], pools: [POOL], vesting: {}, published });
const T = s => `2026-03-31T${s}Z`;

test('recipients that exited, still held per band, and what went to exchanges and DEX pools in 24 hours', () => {
  const f = base(), L = new Ledger(f, rec([EX]));
  L.transfer({ ts: T('12:36:00'), from: DIST, to: A(1), tokens: 50 });
  L.transfer({ ts: T('12:36:00'), from: DIST, to: A(2), tokens: 500 });
  L.transfer({ ts: T('12:37:00'), from: A(1), to: EX, tokens: 50 });       // all of it to an exchange's own address
  L.transfer({ ts: T('12:38:00'), from: A(2), to: POOL, tokens: 100 });    // a fifth into a pool
  assert.equal(f.genesis.exited, 1);
  assert.equal(f.genesis.exited_share, 0.5);
  assert.equal(f.genesis.to_venues_24h, 150);
  assert.ok(Math.abs(f.genesis.to_venues_share - 150 / 550) < 1e-12);
  assert.equal(f.bands.rows[0].held_share, 0, 'under 100: its one recipient left');
  assert.ok(Math.abs(f.bands.rows[1].held_share - 0.8) < 1e-12, '100 to 1K: 400 of 500 still held');
  assert.equal(f.did.rows.find(r => r.key === 'exchange').tokens, 50);
});

test('rule (b): an address that forwards to an exchange\'s own address is its deposit address from then on', () => {
  const f = base(), L = new Ledger(f, rec([EX])), DEP = A(9);
  L.transfer({ ts: T('12:36:00'), from: DIST, to: A(3), tokens: 300 });
  L.transfer({ ts: T('12:37:00'), from: A(3), to: DEP, tokens: 300 });
  assert.equal(f.did.rows.find(r => r.key === 'elsewhere').tokens, 300, 'not known yet: moved elsewhere');
  assert.equal(f.genesis.to_venues_24h || 0, 0);
  const ids = L.transfer({ ts: T('12:40:00'), from: DEP, to: EX, tokens: 300 });
  assert.ok(ids.includes('var.where'), 'a reclassification is an event like any other');
  assert.equal(f.did.rows.find(r => r.key === 'exchange').tokens, 300);
  assert.equal(f.did.rows.find(r => r.key === 'elsewhere').tokens, 0);
  L.transfer({ ts: T('12:41:00'), from: DIST, to: A(4), tokens: 10 });
  L.transfer({ ts: T('12:42:00'), from: A(4), to: DEP, tokens: 10 });
  assert.equal(f.did.rows.find(r => r.key === 'exchange').tokens, 310, 'from then on it counts as the exchange');
});

test('net buy volume: its 24 hours, its hour and its day, signed', () => {
  const f = base(), L = new Ledger(f, null);
  L.netBuy(Date.parse(T('12:40:00')), 1000);
  L.netBuy(Date.parse(T('12:41:00')), -2500);
  assert.equal(f.market.net_buy_24h, -1500);
  assert.equal(f.hourly.net_buy[0], -1500);
  assert.equal(f.daily.net_buy[0], -1500);
  L.netBuy(Date.parse('2026-04-01T12:41:00Z'), 100);
  assert.equal(f.market.net_buy_24h, 100, 'the minutes before the 24 hours drop out');
  assert.equal(f.daily.net_buy.length, 2);
});

test('the volume by exchange table: largest first, each one\'s share of the sum, KRW already in USD', () => {
  const rows = byExchange({ bybit: { venue: 'bybit', symbol: 'VARUSDT', quote: 'USDT', price_usd: 1, volume_24h_usd: 300, fresh: true },
    upbit: { venue: 'upbit', symbol: 'KRW-VAR', quote: 'KRW', price_usd: 1.01, volume_24h_usd: 100, fresh: true },
    gate: { venue: 'gate', symbol: 'VAR_USDT', quote: 'USDT', price_usd: 1, volume_24h_usd: null, fresh: true } });
  assert.deepEqual(rows.map(r => [r.exchange, r.share]), [['Bybit', 0.75], ['Upbit', 0.25]]);
});

test('since launch never prints the 24-hour figure, and a tile with nothing to count is not drawn', () => {
  const all = CATALOG.find(c => c.id === 'var.t_burn_all');
  assert.equal(all.distinctFrom, 'treasury.inflow_24h');
  for (const id of ['var.t_burn_all', 'var.t_venues', 'var.t_exited']) assert.equal(CATALOG.find(c => c.id === id).figure.hideZero, true, id);
  assert.equal(CATALOG.find(c => c.id === 'var.holders').headline, undefined, 'the count is the tile\'s');
});
