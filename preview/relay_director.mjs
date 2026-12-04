#!/usr/bin/env node
// The previews' director (spec 36): each preview page asks it for its relay, and it starts a fresh one for that page's
// start (preview/relay_local.mjs: R's relay under wrangler dev, fed by preview/relay_stub.mjs from the start's recorded
// launch, the Protocol Treasury real from Arbitrum), waits for the relay's first look at the treasury, refreshes the
// preview's treasury base from that block on (preview/treasury.py, put in by build_sites.py --treasury-only, so the
// base's place and the relay's coverage meet), and answers with the relay's two addresses. A page opened again starts
// its recording again from its beginning: what the owner watches is the shipped path from the first minute.
//
//   node preview/relay_director.mjs --config <director.json> [--port 8796]
// The config: { "<site port>": { "dir": <the served folder>, "treasury": {"cache": ..., "out": ...},
//   "starts": { "<start>": { "replay": <file>|null, "launch": {...}|null, "speed": n, "docsTokenAt": n|null, "ports": [stub, relay] } } } }
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startRelay } from './relay_local.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
let CONFIG = JSON.parse(readFileSync(arg('config'), 'utf8'));
const PORT = +arg('port', 8796), WORK = arg('work', '/tmp/vm-relays');
// the config is read again on every ask, so a site or a default can be added without stopping the relays running
const reload = () => { try { CONFIG = JSON.parse(readFileSync(arg('config'), 'utf8')); } catch { /* the last one stands */ } };
const run = promisify(execFile);
const running = new Map(), busy = new Map();
const say = s => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);

async function startFor(site, name) {
  const key = `${site}/${name}`, cfg = CONFIG[site], st = cfg && cfg.starts[name];
  if (!st) throw new Error(`no start ${key}`);
  if (running.has(key)) { running.get(key).stop(); running.delete(key); }
  const t0 = Date.now();
  const r = await startRelay({ name: key.replace('/', '-'), replay: st.replay || null, stubPort: st.ports[0], port: st.ports[1], dir: WORK, speed: st.speed, lead: st.lead ?? 6,
    docsTokenAt: st.docsTokenAt ?? null, launch: st.launch || null, history: st.history || null, chainCache: st.chainCache || cfg.chainCache || null, realTreasury: true, waitTreasury: true });
  running.set(key, r);
  // a start that stops its relay a while after the page has it (`stopAfter`, seconds): the page's As of, to look at
  if (st.stopAfter) setTimeout(() => { if (running.get(key) === r) { r.stop(); running.delete(key); console.log(`${key}: relay stopped after ${st.stopAfter} s`); } }, st.stopAfter * 1000);
  // the treasury base from the relay's first look on: its place and the relay's coverage meet, so no gap
  const tr = cfg.treasury;
  await run('/usr/bin/python3', [path.join(ROOT, 'preview/treasury.py'), '--data', path.join(cfg.dir, 'data'), '--out', tr.out, '--cache', tr.cache, ...(tr.since ? ['--since', tr.since] : []), ...(tr.hours_days ? ['--hours-days', String(tr.hours_days)] : [])], { timeout: 180000 });
  await run('/usr/bin/python3', [path.join(ROOT, 'preview/build_sites.py'), '--into', cfg.dir, '--treasury', tr.out, '--treasury-only'], { timeout: 60000 });
  say(`${key}: relay on ${st.ports[1]} (cover ${JSON.stringify(r.cover)}), treasury base refreshed, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  return r;
}

http.createServer(async (req, res) => {
  // a site this config does not name (qa/render.mjs serves a copy on a port of its own) takes the `default` site's starts
  reload();
  const url = new URL(req.url, 'http://x'), asked = url.searchParams.get('site') || '', name = url.searchParams.get('start') || 'main';
  const site = CONFIG[asked] ? asked : (/^\d+$/.test(asked) && CONFIG.default && CONFIG[CONFIG.default] ? CONFIG.default : asked);
  const cors = { 'Access-Control-Allow-Origin': `http://127.0.0.1:${/^\d+$/.test(asked) ? asked : '0'}`, 'Cache-Control': 'no-store', 'Content-Type': 'application/json' };
  // the relay's HTTP answers (its snapshot, a wallet) for a page on another port: the relay sends no CORS header (on the
  // site they are the page's own origin), so they come through here, `/relay/<site>/<start>/<path>`, with one
  const via = url.pathname.match(/^\/relay\/(\d+)\/([a-z0-9-]+)\/((?:state\.json)|(?:wallet\/0x[0-9a-fA-F]{40}))$/);
  if (via) {
    // the path names the page's own port (a copy qa/render.mjs serves takes the `default` site's relay)
    const r = running.get(`${CONFIG[via[1]] ? via[1] : CONFIG.default}/${via[2]}`);
    const hdr = { ...cors, 'Access-Control-Allow-Origin': `http://127.0.0.1:${via[1]}` };
    if (!r) { res.writeHead(404, hdr); res.end('{}'); return; }
    try {
      const a = await fetch(r.state.replace(/state\.json$/, via[3]), { signal: AbortSignal.timeout(15000) });
      // a lookup refused for now (429) says when to ask again; the page reads it across origins only when exposed
      const ra = a.headers.get('retry-after');
      res.writeHead(a.status, ra ? { ...hdr, 'Retry-After': ra, 'Access-Control-Expose-Headers': 'Retry-After' } : hdr); res.end(Buffer.from(await a.arrayBuffer()));
    } catch { res.writeHead(502, hdr); res.end('{}'); }
    return;
  }
  // a relay restarted under its open pages, as a deploy restarts it (`/restart?site=<port>&start=<name>`)
  if (url.pathname === '/restart') {
    const r = running.get(`${site}/${name}`);
    if (!r || !r.restart) { res.writeHead(404, cors); res.end('{}'); return; }
    try { const ms = await r.restart(); say(`${site}/${name}: relay restarted, ${ms} ms`); res.writeHead(200, cors); res.end(JSON.stringify({ ms })); }
    catch (e) { res.writeHead(503, cors); res.end(JSON.stringify({ error: e.message })); }
    return;
  }
  if (url.pathname !== '/start' || !CONFIG[site]) { res.writeHead(404, cors); res.end('{}'); return; }
  const key = `${site}/${name}`;
  try {
    // a start that keeps its relay (`keep`: a day's view, whose ledger reads the token's whole history once) answers with
    // the one running; any other starts afresh on every load (a dry run plays from its start)
    const st = CONFIG[site].starts[name];
    const answer = r => JSON.stringify({ stream: r.stream, state: `http://127.0.0.1:${PORT}/relay/${asked}/${name}/state.json` });
    if (st && st.keep && running.has(key) && !busy.has(key)) { const r = running.get(key); res.writeHead(200, cors); res.end(answer(r)); return; }
    // one start at a time per page: a second ask while one starts waits for it
    if (!busy.has(key)) busy.set(key, startFor(site, name).finally(() => busy.delete(key)));
    const r = await busy.get(key);
    res.writeHead(200, cors);
    res.end(answer(r));
  } catch (e) {
    say(`${key}: ${e.message}`);
    res.writeHead(503, cors); res.end('{}');
  }
}).listen(PORT, '127.0.0.1', () => say(`director on 127.0.0.1:${PORT}`));
process.on('SIGTERM', () => { for (const r of running.values()) r.stop(); process.exit(0); });
process.on('SIGINT', () => { for (const r of running.values()) r.stop(); process.exit(0); });
