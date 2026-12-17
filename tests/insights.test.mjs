import test from 'node:test';
import assert from 'node:assert/strict';
import { matchedBucket, wanted, drillSections, changesOf } from '../site/js/inspect-core.js';
import { insights, breadth, basketBaseline } from '../site/js/insights.js';
import { byId } from '../site/js/catalog.js';

const key = '2026-10-27', cmpKey = '2026-10-20';
function venues(levels) {
  const f = {volume_7d:{dates:[cmpKey,key],omni:[10,12],venues:['binance','okx','bybit'].map((k,i)=>({key:k,name:k,values:levels[i]}))}};
  const ctx = {key,cmpKey,view:{},file:n=>n==='share_levels'?f:null};
  const vm = {}, entry=byId('sh.vol_ex');
  const sections=insights(vm,entry,ctx,drillSections(entry,ctx));
  return {vm,section:k=>sections.find(s=>s.k===k)};
}
test('venue baskets weight actual size and keep pair ratios independent',()=>{
  const {vm,section}=venues([[60,42],[20,21],[10,25]]);
  assert.equal(vm.fig.value,.12);
  assert.equal(vm.delta.unit,'pp');
  assert.ok(Math.abs(vm.delta.v-.02)<1e-12);
  const rows=section('venues').rows;
  assert.equal(rows[0].average,12/7);
  assert.ok(Math.abs(rows.reduce((a,r)=>a+r.move,0))<1e-12);
  assert.equal(section('pairs').rows[0].now,12/42);
  assert.equal(section('pairs').rows[0].was,10/60);
  assert.match(vm.when,/21.*27 Oct/);
});
test('a missing venue never creates a smaller four-venue denominator',()=>{
  let panel=venues([[60,null],[20,21],[10,25]]);
  assert.equal(panel.vm.fig,null);
  assert.equal(panel.vm.delta,null);
  assert.equal(panel.section('pairs').rows.length,2);
  panel=venues([[null,42],[20,21],[10,25]]);
  assert.equal(panel.vm.fig.value,.12);
  assert.equal(panel.vm.delta,null);
  assert.ok(!panel.section('venues').cols.some(c=>c.key==='move'));
});
test('calendar comparisons isolate elapsed weekdays and month days',()=>{
  const run=(key,by,from,to)=>matchedBucket({key,by,from,to});
  assert.deepEqual(run('2026-12-14','w','2026-12-14','2026-12-16'),
    {key:'2026-12-07',from:'2026-12-07',to:'2026-12-09'});
  assert.equal(run('2026-12-07','w','2026-12-13','2026-12-13').from,'2026-12-06');
  assert.equal(run('2026-03-01','m','2026-03-01','2026-03-30'),null);
  assert.equal(run('2024-03-01','m','2024-03-01','2024-03-31').to,'2024-02-29');
  assert.equal(run('2026-01-01','m','2026-01-01','2026-01-16').to,'2025-12-16');
  for(const at of ['2026-02-29','2026-13-01','2026-07-01&by=w','2026-12-12&by=m'])
    assert.equal(wanted(new URLSearchParams('card=ov.volume&at='+at)),null);
});
test('market breadth reconciles both sides, unknown levels are not zero',()=>{
  const rows=[{k:'A',v:8},{k:'B',v:6},{k:'C',v:7},{k:'D',v:2}];
  const prior=[{k:'A',v:4},{k:'B',v:8},{k:'C',v:7},{k:'E',v:3}];
  const b=breadth(rows,prior,'v');
  assert.deepEqual(b.map(x=>x.delta),[4,-2,0,2,-3]);
  rows[0].v=null;
  assert.equal(changesOf(rows,prior,'v').get('A'),null);
  assert.equal(breadth(rows,prior,'v').length,4);
});
test('volume per active account splits the exact change, including a changing denominator',()=>{
  const ctx={key,view:{},col:k=>({volume:120,active_30d:6})[k],cmpCol:k=>({volume:100,active_30d:10})[k]};
  const [bar]=insights({},byId('ac.volper'),ctx,[]);
  assert.ok(Math.abs(bar.rows.reduce((s,r)=>s+r.value,0)-10)<1e-12);
  assert.deepEqual(insights({},byId('ac.volper'),{...ctx,cmpCol:()=>null},[]),[]);
});
test('daily funding groups require agreement on both sides and preserve unassigned balances',()=>{
  const totals={deposits:3,withdrawals:1,depositors:2,withdrawers:1};
  const ctx={key,view:{},col:k=>totals[k],cmpCol:()=>null,file:()=>({days:{[key]:{'2026-01':[3000000,0],unassigned:[0,1000000]}}})};
  const run=()=>insights({},byId('dp.flows'),ctx,[]);
  assert.deepEqual(run()[1].rows.map(r=>r.net),[3,-1]);
  totals.deposits=4;totals.withdrawals=2;
  assert.equal(run().length,1);
});

test('four-venue breakdown follows the chart baseline and skips missing endpoints',()=>{
  const view={x:['2026-11-01','2026-11-15','2026-11-16','2026-12-15','2026-12-16'].map(key=>({key})),
    plotSummary:{date:'2026-11-16'},series:[{values:[1,null,3,4,5]}]};
  assert.equal(basketBaseline(view,'2026-12-16'),'2026-11-16');
  assert.equal(basketBaseline(view,'2026-12-15'),null);
  view.plotSummary.date='2026-11-01';
  assert.equal(basketBaseline(view,'2026-12-15'),'2026-11-01');
  assert.equal(basketBaseline(view,'2026-11-01'),null);
});

test('duplicate venues cannot substitute for a missing member of the basket',()=>{
  const entry=byId('sh.vol_dex'),vm={};
  const f={volume_7d:{dates:[key],omni:[9],venues:['hyperliquid','aster','aster'].map(key=>({key,values:[3]}))}};
  const ctx={key,cmpKey,view:{},file:n=>n==='share_levels'?f:null};
  assert.deepEqual(insights(vm,entry,ctx,drillSections(entry,ctx)),[]);
  assert.equal(vm.fig,null);
});
