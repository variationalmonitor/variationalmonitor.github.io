// The normal relay/SQLite/RPC test rig, with source latency but no external requests. Used unchanged against the
// baseline and candidate for the timestamp-resumption comparison. All identities and transfers are synthetic.
import { chain, object, tr, A, ZERO, TS0, hashOf } from './relay-audit-kit.mjs';
import { stampLogs } from '../relay/chain.js';

export const FROM = 10, TO = 210, RECIPIENT = A(0x71);
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(done, ms);
  function done() { signal?.removeEventListener('abort', abort); resolve(); }
  function abort() { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(signal.reason); }
  signal?.addEventListener('abort', abort, { once: true });
});

export async function stampRig({ mode = 'cold', delay = 0, interrupt = false, native = false, lie = null, env = {}, corroborator = false } = {}) {
  const requests = [], samples = [];
  let active = false, feed = 0;
  const transfers = Array.from({ length: TO - FROM + 1 }, (_, i) => tr(FROM + i, 0, ZERO, RECIPIENT, 1));
  const urls = ['https://e0.example', 'https://e1.example', corroborator ? 'https://arbitrum-one-rpc.publicnode.com' : 'https://e2.example'];
  const w = chain(transfers, { head: TO, urls, lie: (i, method, params, result) => {
    if (method === 'eth_getLogs') result = result.map(({ blockTimestamp, ...rest }) => ({ ...rest,
      ...(native ? { blockTimestamp } : {}),
      ...(mode === 'replacement' && i === 0 ? { data: '0x' + (2n * 10n ** 18n).toString(16).padStart(64, '0') } : {}) }));
    return w.lie ? w.lie(i, method, params, result) : result;
  } });
  w.interrupt = interrupt; w.lie = lie;
  const answer = w.fetchImpl;
  w.fetchImpl = async (url, init) => {
    const calls = [].concat(JSON.parse(init.body));
    if (!active) return answer(url, init);
    const type = calls.some(x => x.method === 'eth_getLogs') ? 'agreement' :
      calls.every(x => x.method === 'eth_getBlockByNumber') ? 'timestamps' : 'classification';
    const endpoint = urls.indexOf(url);
    const record = { feed, type, endpoint: new URL(url).hostname, calls: calls.length, completed: false,
      blocks: type === 'timestamps' ? calls.map(x => parseInt(x.params[0], 16)) : undefined };
    requests.push(record);
    const start = performance.now();
    try {
      if (w.interrupt && type === 'timestamps' && requests.some(x => x.type === 'timestamps' && x.completed)) throw new Error('offline timestamp interruption');
      const wait = w.delay ? w.delay(endpoint, type, calls) : delay;
      if (wait) await sleep(wait, init.signal);
      let out = await answer(url, init);
      if ((w.header || w.replies) && type === 'timestamps') {
        const body = await out.json();
        let altered = [].concat(body);
        if (w.header) altered = altered.map((x, i) => ({ ...x, result: w.header(calls[i].params[0], x.result, endpoint) }));
        if (w.replies) altered = w.replies(altered, endpoint);
        out = new Response(JSON.stringify(Array.isArray(body) ? altered : altered[0]), { headers: { 'content-type': 'application/json' } });
      }
      if (w.after) await w.after(type, calls);
      record.completed = true;
      return out;
    } catch (e) { record.aborted = init.signal?.aborted === true; throw e; }
    finally { record.ms = Math.round(performance.now() - start); }
  };
  const o = object(w, { launch: { token_block: 1, from_block: 1 },
    env: { TICK_MS: '5000', IDLE_TICK_MS: '5000', CHAIN_MS: '5000', LEDGER_LAG_S: '36', ...env } });
  const r = await o.start();
  r.ledger.apply({ from: 1, to: FROM - 1, ts: TS0 + (FROM - 1) * 12, transfers: [], hash: hashOf(FROM - 1) });
  r.ledger.setKinds({ [RECIPIENT]: { kind: 'wallet' } });
  const readyReader = () => {
    r.token.reader.next = TO + 1;
    r.token.rpc.alive = [0, 1, 2];
    r.token.rpc.headOf = new Map([[0, TO], [1, TO], [2, TO]]);
  };
  readyReader();
  if (mode !== 'cold') {
    const raw = await answer(urls[0], { body: JSON.stringify({ id: 0, method: 'eth_getLogs',
      params: [{ address: r.token.key.split(':')[1], fromBlock: '0xa', toBlock: '0xd2' }] }) });
    const logs = (await raw.json()).result;
    const stamped = await stampLogs(r.token.rpc, logs.map(log => ({ kind: 'transfer', log })));
    r.token.reader.ranges = [{ from: FROM, to: TO, toHash: hashOf(TO), toTs: TS0 + TO * 12, at: 0 }];
    await r.toLedger(FROM, TO, null, stamped, { feed: false });
  }
  active = true;
  return { o, r, w, requests, samples, readyReader,
    async feed() {
      feed++;
      r.tickEnd = Date.now() + 5000;
      await r.feedLedger();
      r.tickEnd = undefined;
      const sample = { feed, cursor: r.ledger?.cursor ?? null, transfers: r.ledger?.s.transfers ?? null,
        queue: r.lgQueue.length, retained_times: r.lgStamp?.times.size ?? 0, step: { ...r.lgStep } };
      samples.push(sample); return sample;
    },
    close() { o.st.db.close(); },
  };
}
