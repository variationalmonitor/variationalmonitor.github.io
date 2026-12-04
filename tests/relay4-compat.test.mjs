// Until relay5 is deployed the live relay sends relay4's shapes: no `first`, no `lgl.claims`, no `lg.burn.days`, and
// zeros where relay5 sends null. The page draws a relay4 snapshot and a relay4-era hourly `var_live.json` exactly as it
// did before the audit's second round (round 1 on `main`, fdcafe3): the documents its engine builds from them are
// compared, field for field, with the ones that code built (tests/fixtures/relay4_page.json, written once from it with
// VM_WRITE_RELAY4=1 and never since). The snapshot is a real relay4 one (tests/fixtures/relay_state.json: a local relay4
// on EDGE's day-one replay); the treasury base is the agreement fixture's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { start } from '../site/js/varlive.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const SNAP = JSON.parse(readFileSync(new URL('./fixtures/relay_state.json', import.meta.url), 'utf8'));
const TB = JSON.parse(gunzipSync(readFileSync(new URL('./fixtures/var_treasury_agree.json.gz', import.meta.url)))).base_b;
const GOLDEN = new URL('./fixtures/relay4_page.json', import.meta.url);
class FakeWS {
  static all = [];
  constructor(u) { this.url = u; FakeWS.all.push(this); }
  send() {}
  close() { if (this.closed) return; this.closed = true; if (this.onclose) this.onclose({ code: 1006 }); }
  push(m) { if (this.onmessage) this.onmessage({ data: JSON.stringify(m) }); }
}
// the hourly file as the publish job wrote it from a relay4 state.json (pipeline/reports/var.py fallback_from_state)
const hourly = s => ({ as_of: s.lg.ts, token: { contract: s.launch.token, chain: s.launch.chain, distributor: s.launch.distributor },
  fallback: { at: new Date(s.at).toISOString().slice(0, 19) + 'Z', lg: s.lg, lgl: s.lgl, lgs: s.lgs, tk: s.tk, market: s.market, launch: s.launch } });
const withTreasury = f => ({ ...structuredClone(f), treasury: structuredClone(TB.treasury), treasury_daily: structuredClone(TB.treasury_daily) });
const view = s => ({ stage: s.stage, at: s.at, on: s.on, ledger: s.ledger, fallbackAt: s.fallbackAt || null, file: JSON.parse(JSON.stringify(s.file)) });

async function fromSnapshot() {
  FakeWS.all = [];
  const s = start({ file: withTreasury(hourly(SNAP)), relay: { stream: 'ws://r/live/stream', state: null }, relayOpts: { WS: FakeWS, fetchImpl: null, first: 1e5, quiet: 1e5, polls: 1e5 },
    redraw: () => {}, status: () => {} });
  await sleep(5);
  FakeWS.all[0].push(SNAP);
  // a d frame as relay4 sends one: the ticker, a closed bar and the ledger's time
  FakeWS.all[0].push({ t: 'd', seq: SNAP.seq + 1, ev: [[SNAP.seq + 1, 'bar', { ...SNAP.bars[SNAP.bars.length - 1], start: SNAP.bars[SNAP.bars.length - 1].start + 60000 }]],
    tk: { price: 0.66, turnover: 16100000, ts: SNAP.bars[SNAP.bars.length - 1].start + 90000, ref: 'bybit', venues: { bybit: [0.66, 12000000], bitget: [0.659, 4100000] }, net_24h: 0, buy_24h: 0, sell_24h: 0, net_from: null, sides: ['bybit'] },
    lg: { ts: '2026-03-31T16:26:35Z' } });
  await sleep(300);
  const v = view(s);
  s.stop();
  return v;
}
async function fromHourlyFile() {
  FakeWS.all = [];
  class Refused extends FakeWS { constructor(u) { super(u); setTimeout(() => this.close(), 0); } }
  const s = start({ file: withTreasury(hourly(SNAP)), relay: { stream: 'ws://r/live/stream', state: 'http://r/live/state.json' },
    relayOpts: { WS: Refused, fetchImpl: async () => ({ ok: false, status: 503 }), first: 50, quiet: 1e5, polls: 30, random: () => 0 }, redraw: () => {}, status: () => {} });
  for (let i = 0; i < 200 && !s.fallbackAt; i++) await sleep(20);
  await sleep(300);
  const v = view(s);
  s.stop();
  return v;
}

test('a relay4 snapshot and a relay4-era hourly file draw exactly as before relay5', async () => {
  const got = { snapshot: await fromSnapshot(), hourly: await fromHourlyFile() };
  if (process.env.VM_WRITE_RELAY4) { writeFileSync(GOLDEN, JSON.stringify(got)); return; }
  const want = JSON.parse(readFileSync(GOLDEN, 'utf8'));
  assert.equal(got.snapshot.stage, 'token');
  assert.ok(got.hourly.fallbackAt, 'the hourly copy was used');
  assert.deepEqual(got.snapshot, want.snapshot, 'the relay4 snapshot');
  assert.deepEqual(got.hourly, want.hourly, 'the relay4-era hourly file');
});
