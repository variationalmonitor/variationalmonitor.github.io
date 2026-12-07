import test from 'node:test';
import assert from 'node:assert/strict';
import { Market } from '../relay/venues.js';
import { Relay } from '../relay/worker.js';

const T = Date.parse('2026-12-05T12:00Z'), minute = 60000;
function market(venue = 'bybit', quote = 'USDT') {
  const m = new Market();
  m.add('spot', venue, 'TEST' + quote, quote);
  return m;
}

test('a delayed ticker cannot replace the newer price, turnover or their time across a restart', () => {
  const first = market();
  first.apply('spot', {k:'tick', price:20, vq:200, ts:T}, T);
  const restored = new Market();
  restored.restore(first.toJSON());
  for (const m of [first, restored]) {
    assert.equal(m.apply('spot', {k:'tick', price:12, vq:120, ts:T-30000}, T+1000), false);
    assert.deepEqual(m.ticker(T+1000), {price:20, turnover:200, ts:T, ref:'spot', venues:{spot:[20,200]}});
    m.apply('spot', {k:'tick', vq:250, ts:T+2000}, T+2000);
    assert.equal(m.ticker(T+2000).ts, T, 'a volume report cannot redate the last price');
    m.apply('spot', {k:'tick', price:22, vq:220, ts:T+1000}, T+3000);
    assert.deepEqual(m.ticker(T+3000), {price:22, turnover:250, ts:T+1000, ref:'spot', venues:{spot:[22,250]}});
  }
});

test('an undated spot volume is retained while the reference price keeps its source time', () => {
  const m = market('coinbase');
  m.apply('spot', {k:'tick', price:18, vb:10}, T);
  assert.equal(m.ticker(T).ts, null);
  m.apply('spot', {k:'tick', price:20, ts:T-1000}, T+1000);
  m.apply('spot', {k:'tick', price:12, vb:15}, T+2000);
  assert.equal(m.ticker(T+2000).price, 20);
  assert.equal(m.ticker(T+2000).turnover, 300);
  assert.equal(m.ticker(T+2000).ts, T-1000);
  const restored = new Market();
  restored.restore([{k:'spot', venue:'coinbase', symbol:'TESTUSD', quote:'USD', vb:10, ts:T, seen:T}]);
  restored.apply('spot', {k:'tick', price:18}, T+1000);
  assert.equal(restored.ticker(T+1000).ts, null, 'a legacy volume-only row supplies no quote date');
});

test('a venue cannot put the quote clock after receipt or advance it an hour with a tick, trade, FX or candle', () => {
  const m = market('upbit', 'KRW');
  m.apply('spot', {k:'fx', price:1000, ts:T}, T);
  m.apply('spot', {k:'tick', price:20000, vq:200000, ts:T+300}, T);
  const tick = m.ticker(T);
  assert.equal(tick.ts,T);
  const future=T+60*minute;
  for (const u of [{k:'tick',price:1,vq:2,ts:future},{k:'trade',px:1,sz:2,ts:future},
    {k:'fx',price:50,ts:future},{k:'kline',start:T,o:1,h:1,l:1,c:1,vq:9,ts:future},
    {k:'kline',start:future,o:1,h:1,l:1,c:1,vq:9,ts:T}]) {
    assert.equal(m.apply('spot',u,T+1000),false);
    assert.deepEqual(m.ticker(T+1000),tick);
    assert.equal(m.clock(T+1000),T);
  }
  m.apply('spot',{k:'fx',price:2000,ts:T-1000},T+2000);
  assert.deepEqual(m.ticker(T+2000),tick);
});

test('a delayed same-minute cumulative candle cannot rewind OHLC, volume, or the native buy count', () => {
  const m=new Market();m.add('spot','binance','TESTUSDT','USDT',{sides:true,now:T});
  m.apply('spot',{k:'tick',price:9,vq:1000,ts:T},T);
  const candle=(seconds,c,vq,closed=false)=>({k:'kline', start:T,o:9,h:c+1,l:8,c,vq,bq:vq/2,closed,ts:T+seconds*1000});
  m.apply('spot',candle(30,11,70),T+30000);
  assert.equal(m.apply('spot',candle(20,10,40),T+31000),false);
  assert.equal(m.forming(T+31000).c,11);
  assert.equal(m.forming(T+31000).v,70);
  assert.equal(m.forming(T+31000).buy,35);
  m.apply('spot',candle(60,12,80,true),T+60000);
  assert.equal(m.apply('spot',candle(65,10,50),T+65000),false);
  const [closed]=m.close(T+minute);
  assert.deepEqual([closed.o,closed.h,closed.l,closed.c,closed.v,closed.buy],[9,13,8,12,80,40]);
});

test('a clock four minutes ahead cannot pin the next valid quote, turnover or conversion after a restart', () => {
  const m = market('upbit', 'KRW');
  m.apply('spot', {k:'fx', price:1000, ts:T+4*minute}, T);
  m.apply('spot', {k:'tick', price:99000, vq:600000, ts:T+4*minute}, T);
  const restarted = new Market();
  restarted.restore(m.toJSON());
  for (const reader of [m, restarted]) {
    reader.apply('spot', {k:'fx', price:2000, ts:T+minute}, T+minute);
    reader.apply('spot', {k:'tick', price:42000, vq:130000, ts:T+minute}, T+minute);
    assert.deepEqual(reader.ticker(T+minute), {price:21, turnover:65, ts:T+minute, ref:'spot', venues:{spot:[21,65]}});
  }
});

test('a future candle or fill cannot close a later bucket and hide the next legitimate minute', () => {
  const m = market();
  m.apply('spot', {k:'tick', price:20, vq:200, ts:T}, T);
  const candle=(start, ts, closed)=>({k:'kline', start, ts, o:20, h:21, l:19, c:21, vq:77, closed});
  assert.equal(m.apply('spot',candle(T+2*minute, T+3*minute, true),T+1000),false);
  assert.equal(m.apply('spot',{k:'trade',ts:T+2*minute,px:99,sz:11,id:'early'},T+1000),false);
  assert.equal(m.apply('spot',candle(T,T+1000,true),T+1000),false);
  assert.deepEqual(m.close(T+1000),[]);
  assert.equal(m.apply('spot',candle(T+minute,T+2*minute-1000,true),T+2*minute-1000),true);
  assert.deepEqual(m.close(T+2*minute-1000),[]);
  const [bar]=m.close(T+2*minute);
  assert.deepEqual([bar.start,bar.c,bar.v],[T+minute,21,77]);
});

test('old snapshots preserve ordinary quotes but release a price frozen by an impossible saved date', () => {
  const row={k:'spot',venue:'bybit',symbol:'TESTUSDT',quote:'USDT',price:20,vq:200,seen:T};
  for (const fixture of [{stamp:T,expect:20},{stamp:T+60*minute,expect:null}]) {
    const reader=new Market();reader.restore([{...row,ts:fixture.stamp}]);
    assert.equal(reader.ticker(T)?.price??null, fixture.expect);
    reader.apply('spot',{k:'tick',price:21,vq:210,ts:T+1000},T+1000);
    assert.equal(reader.ticker(T+1000).price,21);
  }
});

test('an impossible opening confirmation is dropped before the Worker changes launch or market state', () => {
  const state={watchClock(){}, get market(){throw Error('invalid observation reached market');}};
  const u={k:'kline',start:T,ts:T+60*minute,o:77,h:77,l:77,c:77,vq:200,closed:true};
  assert.doesNotThrow(()=>Relay.prototype.onVenue.call(state,'spot',[u],T));
});
