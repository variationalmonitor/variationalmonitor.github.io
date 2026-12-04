#!/usr/bin/env node
// The agreement test across the relay (spec 36): two recorded bases of the EDGE rehearsal thirty market minutes apart,
// the transfers between them played by preview/relay_stub.mjs through a local relay (relay/worker.js under wrangler dev),
// and ten real minutes of the Protocol Treasury's inflows (tests/fixtures/var_treasury_agree.json.gz) laid over the same
// span; the page's own live code (site/js/varlive.js start, on the relay) applies them to the first base, and every
// figure it keeps at the second base's block is compared with the second base: to the token and to the cent.
//
//   node preview/agree_relay.mjs --replay <rehearsal.py --replay-until 12:35..13:05 with blocks> [--ports 9321]
// Exit 0 when every figure agrees. Needs wrangler; reaches nothing outside this machine.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startRelay } from './relay_local.mjs';
import { start } from '../site/js/varlive.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const gz = f => JSON.parse(gunzipSync(readFileSync(path.join(ROOT, 'tests/fixtures', f))).toString());
const doc = gz('var_agree.json.gz'), tre = gz('var_treasury_agree.json.gz');
const PORT = +arg('ports', 9321), sleep = ms => new Promise(r => setTimeout(r, ms));
const TLAST = Math.max(...tre.transfers.map(e => e.block));
const A = doc.base_a, B = doc.base_b;
// the second base's block: the fixture keeps only the figures, so the last block the recording's transfers reach (the
// reader cut both at whole blocks; nothing between that block and the second base's)
const rp = JSON.parse(readFileSync(arg('replay'), 'utf8')), TF = Object.fromEntries(rp.transfer.map((k, i) => [k, i]));
B.chain = { block: Math.max(...rp.minutes.flatMap(m => (m[rp.fields.indexOf('transfers')] || []).map(x => x[TF.block]))) };
const file = { ...structuredClone(A), treasury: structuredClone(tre.base_a.treasury), treasury_daily: structuredClone(tre.base_a.treasury_daily) };
const t0 = Date.now(), say = s => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)} s] ${s}`);

const relay = await startRelay({ name: 'agree', replay: arg('replay'), stubPort: PORT, port: PORT + 1, dir: arg('dir', '/tmp/vm-agree-relay'), speed: 60, lead: 4,
  treasuryFixture: path.join(ROOT, 'tests/fixtures/var_treasury_agree.json.gz'),
  launch: { venues: [{ venue: 'bybit', symbol: 'EDGEUSDT' }], chain: 'ethereum', token: A.token.contract, distributor: A.token.distributor, burn: [A.chain.burn], decimals: 18, from_block: A.chain.block + 1 } });
say(`relay up: ${relay.stream}`);
let frames = 0;
const page = start({ file, recipients: doc.recipients_a, relay, relayOpts: { market: true, previewRecipients: true }, redraw: () => { frames++; }, status: () => {} });
const f = page.file;
for (;;) {
  await sleep(2000);
  const c = await (await fetch(relay.clock)).json(), r = page.relay.reader;
  say(`market ${c.market.slice(11, 19)}, chain at ${r.chain ? `${r.chain.block}.${r.chain.index}` : '-'} (to ${B.chain.block}), treasury at ${r.treasury ? r.treasury.block : '-'} (to ${TLAST}), claimed ${f.genesis.claimed}`);
  // the last of each domain's events between the bases reached (no event after them before the second base)
  if (r.chain && r.chain.block >= B.chain.block && r.treasury && r.treasury.block >= TLAST && c.played >= c.minutes && c.head > B.chain.block + 3) break;
  if (Date.now() - t0 > 240000) { say('timed out'); break; }
}
await sleep(3000);
page.ledger.treasuryAt(Date.parse(tre.base_b.treasury.as_of) / 1000);
page.stop(); relay.stop();

const out = [], close = (a, b, tol, what) => { const ok = Math.abs(a - b) <= tol; out.push([ok, what, a, b]); };
close(f.genesis.claimed, B.genesis.claimed, 1, 'tokens claimed');
close(f.genesis.recipients, B.genesis.recipients, 0, 'recipients');
close(f.genesis.held, B.genesis.held, 1, 'claimed tokens still held');
f.did.rows.forEach((row, i) => close(row.tokens, B.did.rows[i].tokens, 1, `claimed tokens ${row.key}`));
f.bands.rows.forEach((row, i) => { close(row.recipients, B.bands.rows[i].recipients, 0, `recipients ${row.label}`); close(row.tokens, B.bands.rows[i].tokens, 1, `tokens ${row.label}`); });
close(f.bands.median, B.bands.median, 0.01, 'median allocation');
B.top.slice(0, 20).forEach((row, i) => { close(f.top[i].address === row.address ? 0 : 1, 0, 0, `largest recipient ${i + 1}`); close(f.top[i].held, row.held, 1, `held by ${row.address}`); });
close(f.burn.tokens, B.burn.tokens, 1, 'tokens burned');
// spec 42's figures
close(f.genesis.exited, B.genesis.exited, 0, 'recipients that exited');
close(f.genesis.to_venues_24h, B.genesis.to_venues_24h, 1, 'to exchanges and DEXs, 24 hours');
f.bands.rows.forEach((row, i) => close(row.held_share, B.bands.rows[i].held_share, 1e-5, `still held, ${row.label}`));
B.top.slice(0, 20).forEach((row, i) => close(f.top[i].change_24h, row.change_24h, 1, `24h change of ${row.address}`));
const TB = tre.base_b;
close(f.treasury.inflow_24h, TB.treasury.inflow_24h, 0.01, 'treasury inflow, 24 hours');
close(f.treasury.today, TB.treasury.today, 0.01, 'treasury inflow today');
f.treasury_daily.inflow.forEach((v, i) => close(v, TB.treasury_daily.inflow[i], 0.01, `treasury inflow on ${f.treasury_daily.dates[i]}`));
close(f.treasury.latest.map(r => r.tx).join() === TB.treasury.latest.map(r => r.tx).join() ? 0 : 1, 0, 0, 'latest inflows, a row a transaction');
const bad = out.filter(x => !x[0]);
for (const [, what, a, b] of bad) console.log(`DIFFERS ${what}: page ${a}, base ${b}`);
say(`${out.length} figures compared, ${bad.length} differ; ${frames} redraws; transfers through the relay to block ${page.relay.reader.chain && page.relay.reader.chain.block}`);
process.exit(bad.length ? 1 : 0);
