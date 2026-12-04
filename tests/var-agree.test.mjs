// The browser's figures agree with the reader's next base (spec 31). Two recorded bases of the rehearsal, 30 market
// minutes apart, and every transfer between them (tests/fixtures/var_agree.json.gz, written by preview/agree_fixture.py
// from preview/rehearsal.py's own outputs): the transfers are applied to the first base by the page's live code
// (site/js/varlive.js), and every figure it keeps is compared with the second base, to the token.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Ledger } from '../site/js/varlive.js';

const doc = JSON.parse(gunzipSync(readFileSync(new URL('./fixtures/var_agree.json.gz', import.meta.url))).toString());
const close = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: browser ${a}, next base ${b}`);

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
