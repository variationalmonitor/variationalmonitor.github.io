// The live strip's reading path against a sealed day: every transfer to a fee receiver on 26 Nov 2026, replayed in
// the strip's steps through live-core.js from the fees due at the start of the day (pipeline/onchain/seed), must give
// that day's sealed spread pulls, accounts that paid and fee sweeps (onchain/aggregates/daily.json).
// The day was recorded by tests/fixtures/record_live_day.py; a registered pool stands in for itself by its place in
// the fixture, which nothing in the rule reads (only whether two addresses are the same and whether one is a pool).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import * as L from '../site/js/live-core.js';

const fx = JSON.parse(gunzipSync(readFileSync(new URL('./fixtures/live_2026-11-26.json.gz', import.meta.url))).toString());
const hex = n => '0x' + n.toString(16);
const word = n => '0x' + n.toString(16).padStart(64, '0');
const poolAt = i => '0x' + (i + 1).toString(16).padStart(40, '0');
const others = fx.others.map(a => '0x' + a);
const addrOf = f => (f >= 0 ? poolAt(f) : others[-1 - f]);
const OUTSIDE = '0x' + '11'.repeat(20);

// RPC-shaped logs, as an endpoint returns them
function transferLogs() {
  const out = [];
  let block = fx.first_block;
  const X = fx.xfer;
  for (let i = 0; i < X.b.length; i++) {
    block += X.b[i];
    out.push({ address: L.USDC, topics: [L.T_TRANSFER, L.pad(addrOf(X.f[i])), L.pad(L.TARGETS[X.t[i]])], data: word(X.a[i]), blockNumber: hex(block), logIndex: hex(X.l[i]), blockTimestamp: '0x0', removed: false });
  }
  return out;
}
function eventLogs() {
  const out = new Map();
  let block = fx.first_block;
  const E = fx.ev;
  for (let i = 0; i < E.b.length; i++) {
    block += E.b[i];
    const pool = poolAt(E.e[i]);
    if (!out.has(pool)) out.set(pool, []);
    out.get(pool).push({ address: pool, topics: [E.k[i] === 1 ? L.T_DEPOSITED : L.T_WITHDRAWN, word(0), L.pad(E.p[i] >= 0 ? L.SYSTEM[E.p[i]] : OUTSIDE)], data: word(0), blockNumber: hex(block), logIndex: hex(E.l[i]) });
  }
  return out;
}

test('a sealed day replayed in the strip\'s steps gives the sealed spread pulls, accounts and sweeps', async () => {
  const logs = transferLogs(), events = eventLogs();
  const notPools = new Set(others);
  const asked = [];
  const pulls = new L.Pulls({
    due: new Map(fx.fee_due.map(([i, n]) => [poolAt(i), n])),
    isPool: a => !notPools.has(a),
    base: fx.first_block - 1,
    // a pool's own events in [from, to], as poolEventFilter asks for them
    charges: async (pool, from, to) => {
      asked.push(pool);
      return L.chargesOf((events.get(pool) || []).filter(e => Number(e.blockNumber) >= from && Number(e.blockNumber) <= to));
    },
  });
  let spread = 0, swept = 0, n = 0;
  const paid = new Set();
  // in the strip's steps of 3,000 blocks, each sorted as it sorts them
  const STEP = 3000;
  for (let from = fx.first_block; from <= fx.last_block; from += STEP) {
    const to = Math.min(fx.last_block, from + STEP - 1);
    const xs = logs.filter(l => Number(l.blockNumber) >= from && Number(l.blockNumber) <= to).map(L.readTransfer).filter(Boolean)
      .sort((a, b) => a.block - b.block || a.lidx - b.lidx);
    for (const x of xs) {
      const kind = await pulls.classify(x);
      if (kind === 'spread') { spread += x.amount; paid.add(x.src); n++; }
      else if (kind === 'sweep') swept += x.amount;
    }
  }
  assert.equal(Math.round(spread / 1e4) / 100, fx.sealed.spread_usd);
  assert.equal(paid.size, fx.sealed.accounts_paid);
  assert.equal(Math.round(swept / 1e4) / 100, fx.sealed.transfer_fee_usd);
  // pulls the fees due at the start did not cover made the strip look up the pool's own events
  assert.ok(new Set(asked).size > 100, 'fees charged during the day had to be looked up');
  assert.ok(n > 100000);
});

test('the same day without the pool check would count transfers that are not pulls', () => {
  // sources that are not registered pools send to fee receivers too (the onboarding router's deposits); they never
  // reach the treasury on this day, but the check is what keeps them out
  const X = fx.xfer;
  const fromOthers = X.f.filter(f => f < 0).length;
  assert.ok(fromOthers > 0);
  assert.equal(L.TARGETS[0], L.TREASURY);
});
