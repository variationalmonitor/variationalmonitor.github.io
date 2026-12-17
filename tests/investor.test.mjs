import test from 'node:test';
import assert from 'node:assert/strict';
import {bridge,mixEffect,analysisPanels} from '../site/js/investor.js';
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-10);
const row=(label,n,k)=>({label,n,active:[k],base:n,revenue:[k]});
test('The peer benchmark holds the earlier ratio constant',()=>{
  const b=bridge({omni:120,peers:1250},{omni:100,peers:1000});
  assert.deepEqual(b,{peers:25,relative:-5,net:20});
  assert.equal(bridge({omni:120,peers:null},{omni:100,peers:1000}),null);
  assert.equal(bridge({omni:120,peers:10},{omni:10,peers:0}),null);
});
test('Mix and rate changes sum to aggregate retention even when a tier empties',()=>{
  const a=[row('H',5,4),row('L',5,2)],b=[row('L',8,2),row('H',0,0)];
  const out=mixEffect(a,b);
  near(out.net,2/8-6/10);
  near(out.mix+out.rate,out.net);
  near(out.rows[1].rate,0);
  assert.equal(out.rows[1].b,null);
  assert.equal(mixEffect(a,[row('L',8,9),row('H',5,3)]),null);
  assert.equal(mixEffect(a,[row('L',8,3),row('L',5,3)]),null);
  assert.equal(mixEffect(a,a,1),null);
});
test('Trend selection is descending, fixed cohort detail uses row labels in file order',()=>{
  const weeks=['2026-11-29','2026-12-06'].map(end=>({end,balance:[row('<$100',5,2),row('$100K–<$1M',2,1),row('≥$1M',3,3)]}));
  const rows=(cfg,detail)=>analysisPanels({card:'rt.trend',v:'point',key:'2026-12-13',detail},
    {cfg:{tier:'balance',...cfg}},null,()=>({weeks})).find(s=>s.k==='ix-back').rows.filter(r=>r.self).map(r=>r.label);
  assert.deepEqual(rows({segment:'balance0'}),['≥$1M']);
  assert.deepEqual(rows({segment:'balance6'}),['$100K–<$1M','≥$1M']);
  assert.deepEqual(rows({},'balance0'),['<$100']);
});
test('Absent peer never silently shrinks a benchmark',()=>{
  const markets=['binance','okx','bybit'];
  const f={volume_7d:{dates:['2026-12-06','2026-12-13'],omni:[40,70],venues:markets.map((key,i)=>({key,name:key,values:[100,i?100:null]}))}};
  const out=analysisPanels({card:'sh.vol_ex',key:'2026-12-13'},{entry:{drill:[{only:markets,of:'volume_7d'}]}},null,()=>f);
  assert.deepEqual(out.map(s=>s.k),['ix-coverage']);
  assert.equal(out[0].rows[1].v,null);
});
test('Missing cohort payments stay missing, with a separate first-trade denominator',()=>{
  const cohorts=[{month:'2026-01',size:30,eligible:[20],returned:[12],days:[36]}];
  const out=analysisPanels({card:'ac.trader_cohorts',key:'2026-01-01',detail:'w1'},{},null,name=>name.endsWith('retention')?{cohorts}:{cohorts:[]});
  assert.equal(out[0].rows[0].back,.6);
  assert.equal(out[0].rows[0].days,3);
  assert.equal(out[1].rows[0].rev,null);
});
test('Cohort comparisons preserve engagement but never combine different daily releases',()=>{
  const f={through:'2026-12-16',as_of:'2026-12-17T00:00:00Z',cohorts:[
    {month:'2026-11',size:5,eligible:[5],returned:[2],days:[5]}]};
  const r={...f,cohorts:[{month:'2026-11',revenue:[80]}]};
  const panels=rev=>analysisPanels({card:'ac.trader_cohorts',key:'2026-11-01',detail:'w1'},
    {},null,name=>name.endsWith('retention')?f:rev);
  assert.equal(panels(r)[1].rows[0].rev,16);
  for(const stale of [null,{...r,through:'2026-12-15'},{...r,as_of:'2026-12-16T00:00:00Z'}]){
    const [engagement,payments]=panels(stale);
    assert.equal(engagement.rows[0].back,.4);
    assert.equal(payments.rows[0].rev,null);
  }
});
