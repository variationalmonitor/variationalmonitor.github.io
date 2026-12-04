// A local relay for a preview or a check: builder R's relay (relay/worker.js) under `wrangler dev`, fed by
// preview/relay_stub.mjs from a recorded launch. Never deployed; nothing is created in any account. Used by
// preview/relay_director.mjs (the previews) and preview/agree_relay.mjs (the agreement across the relay).
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, openSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER = process.env.WRANGLER || `${process.env.HOME}/.local/bin/wrangler`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Start a stub and a relay. opts: {name, replay, stubPort, port, launch (the operator's facts, as the relay's LAUNCH),
 *  docsTokenAt, treasuryFixture (a stubbed treasury) or realTreasury, speed, lead, dir (logs and the relay's storage),
 *  cadences {}}. Resolves to {stream, state, clock, stop()} once the relay answers its state. */
export async function startRelay(o) {
  const dir = path.join(o.dir, o.name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const procs = [];
  const log = f => openSync(path.join(dir, f), 'a');
  let stub = null;
  if (o.replay) {
    const args = [path.join(ROOT, 'preview/relay_stub.mjs'), '--replay', o.replay, '--port', String(o.stubPort), '--lead', String(o.lead ?? 4)];
    if (o.speed) args.push('--speed', String(o.speed));
    if (o.docsTokenAt != null) args.push('--docs-token-at', String(o.docsTokenAt));
    if (o.treasuryFixture) args.push('--treasury', o.treasuryFixture);
    // the token's transfers before the recording, from the distributor's funding (the relay's ledger reads from there)
    if (o.history) args.push('--history', o.history);
    // what an address is, as the chain answers it, kept across runs (the relay's classification asks the stub)
    if (o.chainCache) args.push('--chain-cache', o.chainCache);
    stub = spawn(process.execPath, args, { stdio: ['ignore', log('stub.log'), log('stub.log')], detached: true });
    procs.push(stub);
  }
  const s = `http://127.0.0.1:${o.stubPort}`;
  const vars = {
    // the docs from the stub, never Variational's host
    DOCS_URL: o.replay ? `${s}/docs` : 'http://127.0.0.1:9/none',
    CHAIN_MS: 1000, TICK_MS: 1000, IDLE_TICK_MS: 2000, TREASURY_MS: 2000, DOCS_MS: 2000, OPS_MS: 2000, FRAME_MS: 250,
    // no daily budget of rows written: a local relay is billed nothing, and a recording's history at a preview's speed
    // writes more than a day's budget in minutes (relay4's 60,000 stopped day one's ledger at 05:11 market time)
    LEDGER_ROWS_DAY: 0, ...(o.cadences || {}),
  };
  if (o.replay) {
    vars.VENUE_URLS = JSON.stringify({ bybit: `ws://127.0.0.1:${o.stubPort}/bybit`, bitget: `ws://127.0.0.1:${o.stubPort}/bitget` });
    vars.CHAIN_RPC = JSON.stringify({ ethereum: [`${s}/rpc`, `${s}/rpc2`], ...(o.treasuryFixture ? { arbitrum: [`${s}/arb`] } : {}) });
  }
  if (!o.treasuryFixture && !o.realTreasury) vars.TREASURY = 'off';
  if (o.launch) vars.LAUNCH = JSON.stringify(o.launch);
  const args = ['dev', '-c', path.join(ROOT, 'relay/wrangler.toml'), '--ip', '127.0.0.1', '--port', String(o.port), '--inspector-port', String(o.port + 1000),
    '--persist-to', path.join(dir, 'state'), '--show-interactive-dev-session=false', '--log-level', 'warn'];
  for (const [k, v] of Object.entries(vars)) args.push('--var', `${k}:${v}`);
  const spawnRelay = () => spawn(WRANGLER, args, { cwd: path.join(ROOT, 'relay'), stdio: ['ignore', log('relay.log'), log('relay.log')], env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' }, detached: true });
  let relay = spawnRelay();
  procs.push(relay);
  // each in its own process group (wrangler starts workerd beneath it): the whole group goes
  const stop = () => { for (const p of procs) { try { process.kill(-p.pid, 'SIGTERM'); } catch { /* gone */ } } };
  process.once('exit', stop);
  const state = `http://127.0.0.1:${o.port}/live/state.json`;
  for (let i = 0; i < 120; i++) {
    await sleep(500);
    try {
      const r = await fetch(state);
      if (r.ok) {
        const d = await r.json();
        if (!o.waitTreasury || (d.cover && Number.isFinite(d.cover.treasury))) {
          // a restart as a deploy makes one (the stub keeps playing): the relay's process group goes, then the same relay
          // starts again on its kept state (`--persist-to`); resolves with the ms until it answers its state again
          const restart = async () => {
            const t0 = Date.now();
            try { process.kill(-relay.pid, 'SIGTERM'); } catch { /* gone */ }
            for (let k = 0; k < 40; k++) { await sleep(250); try { await fetch(state, { signal: AbortSignal.timeout(500) }); } catch { break; } }
            const i = procs.indexOf(relay);
            relay = spawnRelay();
            if (i >= 0) procs[i] = relay; else procs.push(relay);
            for (let k = 0; k < 240; k++) { await sleep(250); try { if ((await fetch(state)).ok) return Date.now() - t0; } catch { /* not up yet */ } }
            throw new Error(`the relay ${o.name} did not come back on ${o.port}`);
          };
          return { stream: `ws://127.0.0.1:${o.port}/live/stream`, state, clock: o.replay ? `${s}/clock` : null, stop, restart, dir, cover: d.cover };
        }
      }
    } catch { /* not up yet */ }
  }
  stop();
  throw new Error(`the relay ${o.name} did not answer on ${o.port} (logs in ${dir})`);
}
