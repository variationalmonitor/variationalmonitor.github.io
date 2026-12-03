// The $VAR page alive (live state only; loaded with that page). Real events only: the venue's one-minute candles move the
// Price tile and the price chart's last, forming bar; the distributor's claim transfers move the claimed tile, the claimed
// line's last point and Latest claims; burn transfers move the burn card. Each source adds only what happened after the
// file's as-of (its candles' last close, its block), to the file the cards read, and the page redraws those cards. A
// figure changes only when an event arrives; on any failure the source stops, the header goes back to `As of`, and the
// figures stand. Nothing else on the page is live: still held, where tokens are, allocation sizes, the table, unlocks
// and the perp DEX chart keep their files' as-of.
//
// Sources, set at launch (var_live.json `live`, and the hosts in the page's connect-src):
//   price  a venue's public one-minute kline stream, one small adapter per venue (VENUES); Bybit's is written
//   chain  a public JSON-RPC endpoint, polled from `chain.block` for Transfer logs from the distributor and to the burn address
// A preview's replay (preview/var-replay.json, named by <meta name="vm-replay">) feeds the same three calls from a
// recording of a past launch, a market minute a second; it can never ship (tests/test_rehearsal_not_shipped.py).

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MIN = 60000;
const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const hourOf = s => String(s).slice(0, 13) + ':00Z';

// ---------- venues: one-minute klines, normalised to { start (ms), o, h, l, c, v (quote volume), closed } ----------
export const VENUES = {
  // Bybit v5 public spot stream: kline.1.<SYMBOL>, pushed as the minute trades, `confirm` once it has closed
  bybit: {
    url: () => 'wss://stream.bybit.com/v5/public/spot',
    subscribe: sym => ({ op: 'subscribe', args: [`kline.1.${sym}`] }),
    ping: () => ({ op: 'ping' }),
    parse: m => (m && typeof m.topic === 'string' && m.topic.startsWith('kline.') && Array.isArray(m.data)
      ? m.data.map(k => ({ start: +k.start, o: +k.open, h: +k.high, l: +k.low, c: +k.close, v: +k.turnover, closed: !!k.confirm })) : []),
  },
};

/** The figures live events change, applied to the file the cards read. Pure: no network, no timers (tested in node). */
export class Ledger {
  constructor(file) { this.reset(file); }

  reset(file) {
    this.f = file;
    this.forming = new Map();      // block name -> { start, minutes: Map(start -> volume) }
    this.seen = new Set((file.claims_latest || []).map(r => r.wallet));
    this.at = null;
  }

  /** A minute of the venue's trading (possibly again, as it forms): the price, its change, the forming bars. */
  kline(k) {
    const f = this.f, m = f.market || (f.market = {});
    if (!Number.isFinite(k.c) || !Number.isFinite(k.start)) return [];
    if (Date.parse(f.as_of) > k.start) return [];                 // the file already holds this minute
    m.price = k.c;
    const first = Date.parse(m.first_trade);
    if (Number.isFinite(m.launch_price) && m.launch_price > 0) m.since_launch = k.c / m.launch_price - 1;
    if (Number.isFinite(first) && k.start - first >= 24 * 60 * MIN) {
      const ref = this.closeAt(k.start + MIN - 24 * 60 * MIN);
      m.change_24h = ref ? k.c / ref - 1 : m.change_24h;
    }
    // high and low leave out the opening five minutes, as the file's do
    if (!Number.isFinite(first) || k.start >= first + 5 * MIN) {
      m.high = Number.isFinite(m.high) ? Math.max(m.high, k.h) : k.h;
      m.low = Number.isFinite(m.low) ? Math.min(m.low, k.l) : k.l;
    }
    Object.entries(f.candles || {}).forEach(([name, b]) => this.bar(name, b, k, first));
    this.stamp(k.start + MIN);
    return ['var.t_price', 'var.price'];
  }

  // the bar of block `b` that holds minute k: a new one, or the forming one updated
  bar(name, b, k, first) {
    const step = b.step * MIN, ps = Math.floor(k.start / step) * step;
    if (name === 'm5' && Number.isFinite(first) && ps >= first + 7 * 24 * 60 * MIN) return;   // five-minute bars cover the first week
    if (name === 'm1' && Number.isFinite(first) && ps >= first + 24 * 60 * MIN) return;       // one-minute bars, the first day
    const n = b.ts.length, last = n ? Date.parse(b.ts[n - 1]) : -Infinity;
    let fm = this.forming.get(name);
    if (ps > last) {
      // a new bar; one whose period began before the file's as-of starts from the file's finer closed bars in it
      const seed = this.seed(ps, name);
      b.ts.push(iso(ps)); b.o.push(seed ? seed.o : k.o); b.h.push(seed ? Math.max(seed.h, k.h) : k.h); b.l.push(seed ? Math.min(seed.l, k.l) : k.l);
      b.c.push(k.c); b.v.push(0);
      fm = { start: ps, base: seed ? seed.v : 0, minutes: new Map() };
      this.forming.set(name, fm);
    } else if (!fm || fm.start !== ps) return;                     // a closed bar of the file: never rewritten
    const i = b.ts.length - 1;
    b.h[i] = Math.max(b.h[i], k.h); b.l[i] = Math.min(b.l[i], k.l); b.c[i] = k.c;
    fm.minutes.set(k.start, k.v);
    b.v[i] = Math.round((fm.base + [...fm.minutes.values()].reduce((a, v) => a + v, 0)) * 100) / 100;
  }

  // what the file's five-minute bars already hold of an hour that began before its as-of
  seed(ps, name) {
    const fine = name === 'h1' && this.f.candles.m5, asOf = Date.parse(this.f.as_of);
    if (!fine || ps >= asOf) return null;
    const ix = fine.ts.map((t, i) => i).filter(i => Date.parse(fine.ts[i]) >= ps && Date.parse(fine.ts[i]) < asOf && i < (this.formingIndex('m5') ?? Infinity));
    if (!ix.length) return null;
    return { o: fine.o[ix[0]], h: Math.max(...ix.map(i => fine.h[i])), l: Math.min(...ix.map(i => fine.l[i])), v: ix.reduce((a, i) => a + fine.v[i], 0) };
  }

  formingIndex(name) {
    const fm = this.forming.get(name), b = this.f.candles[name];
    return fm && b ? b.ts.length - 1 : null;
  }

  // the close of the latest bar that had closed by time t (24 hours before a minute)
  closeAt(t) {
    let best = null;
    Object.values(this.f.candles || {}).forEach(b => b.ts.forEach((s, i) => {
      const close = Date.parse(s) + b.step * MIN;
      if (close <= t && (!best || close > best.t)) best = { t: close, c: b.c[i] };
    }));
    return best && best.c;
  }

  /** Claims from the distributor: { tokens, count (recipients not seen before), rows: [{ ts, tokens, wallet, tx }] newest first }. */
  claims(batch) {
    const f = this.f, g = f.genesis;
    if (!batch || !(batch.tokens > 0) || !g || !g.tokens) return [];
    g.claimed = Math.round((g.claimed + batch.tokens) * 100) / 100;
    g.share = g.claimed / g.tokens;
    const fresh = (batch.rows || []).filter(r => !this.seen.has(r.wallet));
    fresh.forEach(r => this.seen.add(r.wallet));
    g.recipients += Number.isFinite(batch.count) ? batch.count : fresh.length;
    const at = (batch.rows && batch.rows[0] && batch.rows[0].ts) || this.at || f.as_of;
    const hr = f.hourly, hh = hourOf(at), n = hr.ts.length;
    if (n && hr.ts[n - 1] === hh) hr.claimed_share[n - 1] = g.share;
    else if (!n || hh > hr.ts[n - 1]) { hr.ts.push(hh); hr.claimed_share.push(g.share); hr.held_share.push(null); }
    f.claims_latest = (batch.rows || []).concat(f.claims_latest || []).slice(0, 5);
    this.stamp(Date.parse(at));
    return ['var.t_claimed', 'var.claimed'];
  }

  /** Burns: { tokens, rows: [{ ts, tokens, tx }] newest first }, valued at the price of the moment. */
  burns(batch) {
    const f = this.f, b = f.burn, d = f.daily;
    if (!batch || !(batch.tokens > 0) || !b) return [];
    const supply = (f.token && f.token.supply) || 0, price = (f.market && f.market.price) || 0;
    b.tokens = Math.round((b.tokens + batch.tokens) * 100) / 100;
    b.usd = Math.round((b.usd + batch.tokens * price) * 100) / 100;
    if (supply) b.share = b.tokens / supply;
    b.list = (batch.rows || []).concat(b.list || []);
    b.transfers = b.list.length;
    (batch.rows || []).forEach(r => {
      const day = r.ts.slice(0, 10);
      let i = d.dates.indexOf(day);
      if (i < 0) { d.dates.push(day); d.burned.push(0); d.burned_usd.push(0); i = d.dates.length - 1; }
      d.burned[i] = Math.round((d.burned[i] + r.tokens) * 100) / 100;
      d.burned_usd[i] = Math.round((d.burned_usd[i] + r.tokens * price) * 100) / 100;
    });
    const end = Date.parse((batch.rows && batch.rows[0] && batch.rows[0].ts) || f.as_of);
    const since = days => b.list.filter(r => end - Date.parse(r.ts) <= days * 864e5).reduce((a, r) => a + r.tokens, 0);
    b.last_24h = since(1); b.per_hour = since(1) / 24; b.per_day = since(7) / 7;
    // the first burn is one of the launch's dated events, marked on the price chart
    const ev = f.events || (f.events = []), first = b.list[b.list.length - 1];
    if (first && !ev.some(e => e.label === 'First burn')) ev.push({ ts: first.ts.slice(0, 16) + 'Z', label: 'First burn', on: 'price' });
    this.stamp(end);
    return ['var.burn', 'var.t_burn24', 'var.price'];
  }

  stamp(ms) { if (Number.isFinite(ms) && (!this.at || ms > Date.parse(this.at))) { this.at = new Date(ms).toISOString().slice(0, 19) + 'Z'; this.f.live_at = this.at; } }
}

// ---------- the sources ----------
function venueSource(cfg, sink) {
  const V = VENUES[cfg.venue];
  if (!V || typeof WebSocket !== 'function') return null;
  let ws = null, ping = 0, dead = false;
  try { ws = new WebSocket(V.url(cfg)); } catch { return null; }
  ws.onopen = () => {
    ws.send(JSON.stringify(V.subscribe(cfg.symbol)));
    ping = setInterval(() => { try { ws.send(JSON.stringify(V.ping())); } catch { /* closing */ } }, 20000);
    sink.up('price');
  };
  ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch { return; } V.parse(m).forEach(k => sink.kline(k)); };
  ws.onerror = ws.onclose = () => { clearInterval(ping); if (!dead) { dead = true; sink.down('price'); } };
  return { stop() { dead = true; clearInterval(ping); try { ws.close(); } catch { /* gone */ } } };
}

function chainSource(cfg, chain, sink) {
  const rpc = (cfg.rpc || [])[0];
  if (!rpc || !Number.isFinite(chain.block)) return null;
  let from = chain.block + 1, timer = 0, dead = false, busy = false;
  const dec = 10 ** (chain.decimals || 18), skip = new Set((chain.exclude || []).map(a => a.toLowerCase()));
  const pad = a => '0x' + a.slice(2).toLowerCase().padStart(64, '0'), hex = n => '0x' + n.toString(16);
  const call = async (method, params) => {
    const r = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const d = await r.json();
    if (d.error) throw new Error(d.error.message);
    return d.result;
  };
  const poll = async () => {
    if (busy || dead) return;
    busy = true;
    try {
      const head = parseInt(await call('eth_blockNumber', []), 16);
      if (head >= from) {
        const to = Math.min(head, from + 2000);
        const range = { address: cfg.token, fromBlock: hex(from), toBlock: hex(to) };
        const [cl, bn] = await Promise.all([
          call('eth_getLogs', [{ ...range, topics: [TRANSFER, pad(cfg.distributor)] }]),
          call('eth_getLogs', [{ ...range, topics: [TRANSFER, null, pad(chain.burn)] }]),
        ]);
        const blocks = [...new Set(cl.concat(bn).map(l => l.blockNumber))];
        const times = new Map(await Promise.all(blocks.map(async b => [b, parseInt((await call('eth_getBlockByNumber', [b, false])).timestamp, 16)])));
        const row = l => ({ ts: new Date(times.get(l.blockNumber) * 1000).toISOString().slice(0, 19) + 'Z', tokens: Number(BigInt(l.data)) / dec,
          wallet: '0x' + l.topics[2].slice(26), tx: l.transactionHash });
        const newest = rows => rows.sort((a, b) => (a.ts < b.ts ? 1 : -1));
        const claims = newest(cl.map(row).filter(r => !skip.has(r.wallet))), burns = newest(bn.map(row));
        if (claims.length) sink.claims({ tokens: claims.reduce((a, r) => a + r.tokens, 0), rows: claims });
        if (burns.length) sink.burns({ tokens: burns.reduce((a, r) => a + r.tokens, 0), rows: burns });
        from = to + 1;
        sink.up('chain');
      }
    } catch { dead = true; clearInterval(timer); sink.down('chain'); }
    busy = false;
  };
  timer = setInterval(poll, 12000);
  poll();
  return { stop() { dead = true; clearInterval(timer); } };
}

// The replay: a recorded launch, a market minute a second, through the same three calls; base files read again on the way
/** One recorded minute of a replay, given to the sink as the live sources give theirs. */
export function playMinute(doc, r, sink) {
  const F = doc.fields, at = name => F.indexOf(name);
  const start = Date.parse(r[at('minute')]);
  if (r[at('close')] != null) sink.kline({ start, o: r[at('open')], h: r[at('high')], l: r[at('low')], c: r[at('close')], v: r[at('volume')], closed: true });
  const rows = list => (list || []).map(x => ({ ts: x[0], tokens: x[1], wallet: x[2], tx: x[3] })).reverse();
  if (r[at('claimed')] > 0) sink.claims({ tokens: r[at('claimed')], count: r[at('new_recipients')], rows: rows(r[at('claims')]) });
  const bn = rows(r[at('burns')]);
  if (bn.length) sink.burns({ tokens: bn.reduce((a, x) => a + x.tokens, 0), rows: bn });
  return start;
}

function replaySource(doc, sink, loadStep) {
  const steps = (doc.steps || []).slice(), minute = doc.fields.indexOf('minute');
  let i = 0, timer = 0, busy = false;
  const tick = async () => {
    if (busy) return;
    const r = doc.minutes[i++];
    if (!r) { clearInterval(timer); sink.down('replay'); return; }
    busy = true;
    // a base file at this minute: the page is read afresh from it before the minute's events
    while (steps.length && Date.parse(steps[0].at) <= Date.parse(r[minute])) { const s = steps.shift(); await loadStep(s.file); }
    playMinute(doc, r, sink);
    sink.up('replay');
    busy = false;
  };
  timer = setInterval(tick, 60000 / (doc.speed || 60));
  return { stop() { clearInterval(timer); } };
}

/** Start the page's live sources (or a preview's replay) on the file the cards read. `redraw(ids)` redraws those cards
 *  (null: every card), `status()` is told when the header changes. Returns { stop, at, on }. */
export function start({ file, replay, redraw, status, reload }) {
  const ledger = new Ledger(file), up = new Set();
  const state = { on: false, at: null, stop() {} };
  let pending = new Set(), frame = 0;
  const flush = () => { frame = 0; const ids = [...pending]; pending = new Set(); redraw(ids.includes('*') ? null : ids); };
  const mark = ids => { ids.forEach(x => pending.add(x)); if (ids.length && !frame) frame = requestAnimationFrame(flush); state.at = ledger.at; };
  const sink = {
    kline: k => mark(ledger.kline(k)),
    claims: b => mark(ledger.claims(b)),
    burns: b => mark(ledger.burns(b)),
    up: name => { up.add(name); if (!state.on) { state.on = true; status(); } else if (ledger.at !== state.shown) { state.shown = ledger.at; status(); } },
    down: name => { up.delete(name); if (!up.size && state.on) { state.on = false; status(); } },
  };
  const loadStep = async path => {
    const next = await reload(path);
    if (!next) return;
    Object.keys(file).forEach(k => delete file[k]);
    Object.assign(file, next);
    ledger.reset(file);
    mark(['*']);
  };
  const sources = [];
  if (replay) sources.push(replaySource(replay, sink, loadStep));
  else if (file.live) {
    sources.push(venueSource(file.live, sink));
    sources.push(chainSource(file.live, file.chain || {}, sink));
  }
  state.stop = () => { sources.forEach(s => s && s.stop()); if (frame) cancelAnimationFrame(frame); state.on = false; };
  return state;
}
