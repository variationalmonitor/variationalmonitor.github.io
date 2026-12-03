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
});
