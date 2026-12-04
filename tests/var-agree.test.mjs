// The browser's figures agree with the reader's next base (spec 31). Two recorded bases of the rehearsal, 30 market
// minutes apart, and every transfer between them (tests/fixtures/var_agree.json.gz, written by preview/agree_fixture.py
// from preview/rehearsal.py's own outputs): the transfers are applied to the first base by the page's live code
// (site/js/varlive.js), and every figure it keeps is compared with the second base, to the token.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Ledger, playMinute } from '../site/js/varlive.js';

const doc = JSON.parse(gunzipSync(readFileSync(new URL('./fixtures/var_agree.json.gz', import.meta.url))).toString());
const close = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: browser ${a}, next base ${b}`);

test('the browser applies the transfers between two bases and arrives at the second base, to the token', () => {
  const f = structuredClone(doc.base_a), L = new Ledger(f, doc.recipients_a), r = doc.replay;
  const sink = { ticker: () => {}, kline: () => {}, transfer: e => L.transfer(e) };
  let n = 0;
  for (const m of r.minutes) { playMinute({ ...r, fields: r.fields }, m, { ...sink, transfer: e => { n++; L.transfer(e); } }); }
  const B = doc.base_b;
  assert.ok(n > 1000, `a real half hour of transfers (${n})`);
  close(f.genesis.claimed, B.genesis.claimed, 1, 'tokens claimed');
  assert.equal(f.genesis.recipients, B.genesis.recipients, 'recipients');
  close(f.genesis.held, B.genesis.held, 1, 'claimed tokens still held');
  f.did.rows.forEach((row, i) => close(row.tokens, B.did.rows[i].tokens, 1, `claimed tokens ${row.key}`));
  f.bands.rows.forEach((row, i) => {
    assert.equal(row.recipients, B.bands.rows[i].recipients, `recipients ${row.label}`);
    close(row.tokens, B.bands.rows[i].tokens, 1, `tokens ${row.label}`);
  });
  close(f.bands.median, B.bands.median, 0.01, 'median allocation');
  B.top.slice(0, 20).forEach((row, i) => {
    assert.equal(f.top[i].address, row.address, `largest recipient ${i + 1}`);
    close(f.top[i].tokens, row.tokens, 1, `received by ${row.address}`);
    close(f.top[i].held, row.held, 1, `held by ${row.address}`);
  });
  close(f.burn.tokens, B.burn.tokens, 1, 'tokens burned');
  // spec 42: the recipients that exited, the 24 hours to exchanges and DEX pools, still held per band, the largest
  // recipients' change over 24 hours
  assert.equal(f.genesis.exited, B.genesis.exited, 'recipients that exited');
  close(f.genesis.exited_share, B.genesis.exited_share, 1e-6, 'share of recipients that exited');
  close(f.genesis.to_venues_24h, B.genesis.to_venues_24h, 1, 'to exchanges and DEXs, 24 hours');
  f.bands.rows.forEach((row, i) => close(row.held_share, B.bands.rows[i].held_share, 1e-5, `still held, ${row.label}`));
  B.top.slice(0, 20).forEach((row, i) => close(f.top[i].change_24h, row.change_24h, 1, `24h change of ${row.address}`));
});

// The treasury's inflow agrees too (spec 32). Two bases of Variational's real Protocol Treasury read from Arbitrum ten
// minutes apart, and every USDC transfer into it between them (tests/fixtures/var_treasury_agree.json.gz, written by
// preview/treasury.py --fixture): applied to the first base by the page's live code, with the 24 hours run to the second
// base's head block, the browser's figures equal the second base's.
test('the browser applies the treasury inflows between two bases and arrives at the second base', () => {
  const t = JSON.parse(gunzipSync(readFileSync(new URL('./fixtures/var_treasury_agree.json.gz', import.meta.url))).toString());
  const f = { rehearsal: { token: 'EDGE' }, ...structuredClone(t.base_a) }, L = new Ledger(f, null), B = t.base_b;
  assert.ok(t.transfers.length > 100, `ten real minutes of inflows (${t.transfers.length})`);
  t.transfers.forEach(e => L.treasuryIn(e));
  L.treasuryAt(Date.parse(B.treasury.as_of) / 1000);
  close(f.treasury.inflow_24h, B.treasury.inflow_24h, 0.01, 'inflow, 24 hours');
  close(f.treasury.today, B.treasury.today, 0.01, 'inflow today');
  assert.deepEqual(f.treasury_daily.dates, B.treasury_daily.dates);
  f.treasury_daily.inflow.forEach((v, i) => close(v, B.treasury_daily.inflow[i], 0.01, `inflow on ${f.treasury_daily.dates[i]}`));
  assert.deepEqual(f.treasury.latest.map(r => r.tx), B.treasury.latest.map(r => r.tx), 'latest inflows, a row a transaction');
  f.treasury.latest.forEach((r, i) => close(r.usd, B.treasury.latest[i].usd, 0.000001, `inflow ${r.tx}`));
});
