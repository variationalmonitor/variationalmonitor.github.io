import test from 'node:test';
import assert from 'node:assert/strict';

// Chart and UI import their browser primitives once. The quote projection itself needs no browser.
const noop = () => {};
globalThis.document ??= { createElement: () => ({ getContext: () => ({}) }), addEventListener: noop, documentElement: {} };
globalThis.window ??= { addEventListener: noop, matchMedia: () => ({ matches: false }) };
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} };
const { readSnapshot, quoteProbe } = await import('../site/js/quoted.js');

const base = ['Omni', 'Hyperliquid', 'Lighter'];
const asof = '2026-12-18T12:00:00Z';
const estimate = (unit = 'USD') => ({
  bps: 12, at: asof, symbol: 'X-PERP', unit, fee: 2,
  coarse: false,
});
const row = (first, second, id = 'X-PERP') => ({ id, kind: 'other_crypto', group: 'crypto', '100k': first, '1m': second });

test('three venues preserve ordering and missing cells across both sizes', () => {
  const cells = [estimate(), null, estimate()];
  const sampled = readSnapshot({ asof, venues: base, rows: [row(cells, cells.map(() => null))] });
  assert.deepEqual(sampled.venues, base);
  assert.equal(sampled.rows.length, 1);
  assert.deepEqual(sampled.rows[0]['100k'].map(p => p?.unit ?? null), ['USD', null, 'USD']);
  assert.deepEqual(sampled.rows[0]['1m'], [null, null, null]);
});

test('unavailable snapshots and invalid venue mappings degrade to absence', () => {
  for (const fixture of [undefined, { asof: null, rows: [] }, { asof, venues: ['Lighter', 'Omni', 'Hyperliquid'], rows: [] }]) {
    assert.deepEqual(readSnapshot(fixture), { asof: null, venues: base, rows: [] });
  }
});

test('strict projection excludes raw quote fields and invalid observations while preserving other venue values', () => {
  const safe = { ...estimate(), privateBook: ['raw-level'], privateComment: 'unused' };
  const bad = [{ ...estimate(), bps: 0 }, { ...estimate(), bps: 3 }, { ...estimate(), at: 'unknown' }];
  const sampled = readSnapshot({
    asof, venues: base,
    rows: [row([safe, bad[0], bad[1]], [bad[2], estimate(), null]),
      row([null], [null]), row([safe, safe, safe], [null, null, null])],
  });
  assert.equal(sampled.rows.length, 1);
  const [first, second, third] = sampled.rows[0]['100k'];
  assert.equal(first.bps, safe.bps);
  assert.ok(!Object.hasOwn(first, 'privateBook') && !Object.hasOwn(first, 'privateComment'));
  assert.equal(second, null);
  assert.equal(third, null);
  assert.deepEqual(sampled.rows[0]['1m'].map(p => p?.bps ?? null), [null, 12, null]);
});

test('quote probe distinguishes the figures disclosed by group and size with the same venue contract deduplication', () => {
  const rows = [row([estimate(), null, null], [null, null, null]),
    { ...row([null, estimate(), null], [null, estimate(), null], 'ABC-PERP'), kind:'equity', group:'tradfi_perp' }];
  const [markets, size] = quoteProbe({ asof, venues: base, rows }, {quoteGroup:'all', quoteSize:'100k'});
  assert.equal(markets.key, 'quoteGroup');assert.equal(size.key, 'quoteSize');
  assert.deepEqual(markets.options.map(o=>o.label), ['All','Crypto','TradFi']);
  assert.equal(new Set(markets.options.map(o=>o.sig)).size,3);
  assert.equal(new Set(size.options.map(o=>o.sig)).size,2);
  const [small] = quoteProbe({ asof, venues:base, rows }, {quoteSize:'1m'});
  assert.deepEqual(JSON.parse(small.options[0].sig), [['Omni',[]],['Hyperliquid',[['X-PERP',12]]],['Lighter',[]]]);
});

test('invalid categories are isolated, unverified matches are never reported, and stale data drops out', () => {
  const cells=[estimate(),{...estimate(),matched:true},{...estimate(),matched:'yes'}];
  const data={asof, boundary:asof, venues:base, rows:[
    {...row(cells,cells,'BAD-PERP'),group:'tradfi_perp'},
    {...row(cells,cells,'WRONG-PERP'),kind:'index'},
    row(cells,[{...estimate(),at:'2026-12-18T11:58:29Z'},null,null])
  ]};
  const sample=readSnapshot(data,asof);
  assert.deepEqual(sample.rows.map(r=>r.id),['X-PERP']);
  assert.deepEqual(sample.rows[0]['100k'].map(v=>v.matched),[false,true,false]);
  assert.deepEqual(sample.rows[0]['1m'],[null,null,null]);
  assert.deepEqual(readSnapshot(data,'2026-12-18T13:00:00Z').rows,[]);
});

test('Binance is the only optional venue and only appears when an eligible quote exists', () => {
  const venues=[...base,'Binance'];
  const bnb={...estimate('USDT'),symbol:'BTCUSDT',at:'2026-12-18T12:00:00.000Z',fee:5,feeAssumed:true,split:true,matched:true};
  const fresh=readSnapshot({asof,boundary:asof,venues,rows:[row([estimate(),null,null,bnb],[null,null,null,null],'BTC-PERP')]},asof);
  assert.deepEqual(fresh.venues,venues);
  assert.deepEqual([fresh.rows[0]['100k'][3].feeAssumed,fresh.rows[0]['100k'][3].split], [true,true]);
  const stale=readSnapshot({asof,boundary:asof,venues,rows:[row([estimate(),null,null,{...bnb,at:'2026-12-18T11:58:29.000Z'}],[null,null,null,null],'BTC-PERP')]},asof);
  assert.deepEqual(stale.venues,base);
  assert.equal(stale.rows[0]['100k'].length,3);
  const forbidden=readSnapshot({asof,venues:[...base,'Bybit'],rows:[row([estimate(),null,null,bnb],[null,null,null,null],'BTC-PERP')]});
  assert.deepEqual(forbidden.venues,base);
  assert.equal(forbidden.rows[0]['100k'][0].bps,12);
});


test('invalid Binance identities, fee assumptions, timestamps and extras leave the valid base cells intact', ()=>{
  const market=(id,group,kind='equity')=>({id,group,kind});
  const valid={bps:12,fee:5,at:'2026-12-18T12:00:00.000Z',unit:'USDT',symbol:'BTCUSDT',feeAssumed:true,coarse:false,split:false,matched:true};
  const data=(m,cell,extra=[])=>({...m,'100k':[estimate(),null,null,cell,...extra],'1m':[null,null,null,null]});
  const crypto=market('BTC-PERP','crypto','crypto_majors'),sp500=market('US500-PERP','tradfi_perp','index');
  const fx=market('EURUSD-SWAP','swap','fx');
  const validFX={...valid,symbol:'EURUSDUSDC',unit:'USDC',fee:4};
  const validSP={...valid,symbol:'SPYUSDT',fee:4};
  const rows=[data(crypto,valid),data(sp500,validSP),data(fx,validFX)];
  const project=rows=>readSnapshot({asof,boundary:asof,venues:[...base,'Binance'],rows},asof);
  assert.deepEqual(project(rows).rows.map(r=>r['100k'][3].symbol),['BTCUSDT','SPYUSDT','EURUSDUSDC']);
  const failures=[
    data(crypto,{...valid,symbol:'ETHUSDT'}),
    data(crypto,{...valid,unit:'USDC'}),
    data(crypto,{...valid,fee:4}),
    data(crypto,{...valid,feeAssumed:false}),
    data(crypto,{...valid,coarse:true}),
    data(crypto,{...valid,split:undefined}),
    data(crypto,{...valid,bps:10}),
    data(crypto,{...valid,at:'2026-12-18T12:00:00Z'}),
    data(crypto,{...valid,at:'2026-12-18T12:00:01.000Z'}),
    data(crypto,{...valid,at:'2026-12-18T11:58:29.000Z'}),
    data(crypto,valid,[valid]),
    data(sp500,{...validSP,symbol:'US500USDT'}),
    data(fx,{...validFX,symbol:'EURUSDUSDT',unit:'USDT'}),
    data(market('US100-SWAP','swap','index'),{...validFX,symbol:'US100USDC'}),
  ];
  for(const faulty of failures){
    const sample=project([faulty]);
    assert.deepEqual(sample.venues,base);
    assert.equal(sample.rows[0]['100k'][0].bps,12);
    assert.equal(sample.rows[0]['100k'].length,3);
  }
  const mixed=project([rows[0],failures[11]]);
  assert.equal(mixed.rows[1]['100k'][3],null);
  assert.equal(mixed.rows[0]['100k'][3].matched,true);
  const unmatched=project([data(crypto,{...valid,at:'2026-12-18T11:59:14.000Z'})]);
  assert.equal(unmatched.rows[0]['100k'][3].matched,false);
  const stale=readSnapshot({asof,boundary:'2026-12-18T11:50:00Z',venues:[...base,'Binance'],rows},asof);
  assert.deepEqual(stale.rows,[]);
});
