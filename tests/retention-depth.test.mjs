import test from 'node:test';
import assert from 'node:assert/strict';
import { detailAt, detailPanel, findLevel, isolatedWeek, moveLevel, weeklyObserved } from '../site/js/depth.js';
import { addressOf, wanted } from '../site/js/inspect-core.js';
import { buildTrend } from '../site/js/retention.js';

const compare = {
  entry: { id: 'rt.compare' },
  cfg: { tier: 'balance', baseline: '20261206' },
  view: { type: 'size-weekly', sizeView: true, rows: [{ label: '<$100', active: [0] }] },
  file: { weeks: [
    { end: '2026-11-22', balance: [{ label: '<$100', n: 5, active: [3], base: 75, revenue: [30] }] },
    { end: '2026-11-29', balance: [{ label: '<$100', n: 0, active: [], base: 0, revenue: [] }] },
    { end: '2026-12-06', balance: [{ label: '<$100', n: 10, active: [0], base: 100, revenue: [0] }] },
    { end: '2026-12-13', balance: [{ label: '<$100', n: 12, active: [], base: 120, revenue: [] }] },
  ] },
};

test('weekly comparison links preserve observed zero and skip empty or future weeks', () => {
  const level = detailAt(compare, 0, 0);
  assert.deepEqual(level, { v: 'groupWeek', card: 'rt.compare', key: '2026-12-13', detail: 'balance0' });
  const params = new URLSearchParams([['card', level.card], ...addressOf(level)]);
  assert.deepEqual(findLevel(compare, wanted(params)), level);
  for (const at of ['2026-12-06', '2026-12-20']) {
    params.set('at', at);
    assert.equal(findLevel(compare, wanted(params)), undefined, at);
  }
  assert.equal(moveLevel(compare, level, 1) ?? null, null);
  assert.equal(moveLevel(compare, level, -1).key, '2026-11-29');
  const model = {};
  const sections = detailPanel(model, compare, level);
  assert.deepEqual(model.fig, { value: 0, unit: 'pct' });
  assert.equal(sections[0].tiles[0].value, 0);
  assert.equal(sections[0].tiles[1].value, 0);
});

test('fixed and first-trade heatmaps reject missing cells while retaining links for zero retention', () => {
  const fixed = {
    ...compare,
    entry: { id: 'rt.trend' },
    view: { type: 'heatmap', sizeView: true, rows: [{ label: '<$100', active: [0, null] }] },
  };
  const firstTrade = {
    entry: { id: 'ac.trader_cohorts' },
    view: { type: 'heatmap', rows: [{ month: '2026-11', label: 'November 2026', active: [0, null] }] },
  };
  for (const [card, valid, invalid] of [
    [fixed, { at: '2026-12-13', detail: 'balance0' }, { at: '2026-12-20', detail: 'balance0' }],
    [firstTrade, { at: '2026-11-01', detail: 'w1' }, { at: '2026-11-01', detail: 'w2' }],
  ]) {
    const observed = detailAt(card, 0, 0);
    assert.ok(observed);
    assert.deepEqual(findLevel(card, valid), observed);
    assert.equal(findLevel(card, invalid), undefined);
    assert.equal(detailAt(card, 0, 1), null);
  }
  assert.equal(findLevel(fixed, { at: '2026-12-13', detail: 'spend0' }), undefined);
});

const app = { G: { range: 'all' } };
const dates = ['2026-11-22', '2026-11-29', '2026-12-13'];
const activity = {
  dates, through: dates.at(-1), payAll: [10, 10, 12],
  continued: [4, 5, 6], fresh: [2, 0, 3], recent: [2, 2, 2], reactivated: [2, 3, 1],
  pay0: [4, 5, 5], pay1: [2, 1, 2], pay2: [1, 1, 1], pay3: [1, 2, 2], pay4: [1, 1, 1], pay5: [1, 0, 1],
};
const sizeTrend = {
  through: '2026-12-13',
  weeks: [
    { end: '2026-11-22', balance: [{ label: '<$100', n: 5, active: [3], base: 80, revenue: [40] }] },
    { end: '2026-11-29', balance: [{ label: '<$100', n: 5, active: [2], base: 80, revenue: [null] }] },
    { end: '2026-12-06', balance: [{ label: '<$100', n: 5, active: [0], base: 80, revenue: [0] }] },
  ],
};
const sizeConfig = { id: 'rt.trend', tier: 'balance', segment: 'balance5' };

test('weekly chart links require an observed value in a visible series, including zero', () => {
  const isolated = buildTrend(sizeConfig, sizeTrend, { iso: 'revenue' }, app);
  const combined = buildTrend(sizeConfig, sizeTrend, {}, app);
  assert.equal(weeklyObserved(isolated, '2026-12-06'), false);
  assert.equal(weeklyObserved(combined, '2026-12-06'), true);
  assert.equal(weeklyObserved(isolated, '2026-12-13'), true);
  assert.equal(weeklyObserved(isolated, '2026-12-20'), false);
  assert.equal(weeklyObserved({ type: 'notice' }, '2026-12-13'), false);
});

test('isolated activity reports its share and compares against the previous calendar week', () => {
  const view = buildTrend({ id: 'rt.activity', view: 'share' }, activity, { iso: 'fresh' }, app);
  assert.deepEqual(isolatedWeek(view, '2026-11-29'), { label: 'New', unit: 'pct', value: 0, prior: 0.2 });
  assert.deepEqual(isolatedWeek(view, '2026-12-13'), { label: 'New', unit: 'pct', value: 0.25, prior: null });
  assert.equal(isolatedWeek(view, '2026-12-06'), null);
});

test('isolated payer tiers report trader counts and retain a prior zero', () => {
  const input = { ...activity, dates: ['2026-11-29', '2026-12-06', '2026-12-13'], pay5: [1, 0, 1] };
  const view = buildTrend({ id: 'rt.tiers', band: 'all' }, input, { iso: 'pay5' }, app);
  assert.deepEqual(isolatedWeek(view, '2026-12-13'), { label: '$100K+', unit: 'count', value: 1, prior: 0 });
  assert.equal(isolatedWeek({ ...view, iso: null }, '2026-12-13'), null);
  assert.equal(isolatedWeek({ ...view, iso: 'pay0' }, '2026-12-13'), null);
});

test('isolated implied revenue retention distinguishes unavailable rates from zero', () => {
  const view = buildTrend(sizeConfig, sizeTrend, { iso: 'revenue' }, app);
  assert.deepEqual(isolatedWeek(view, '2026-11-29'), { label: 'Implied revenue retention', unit: 'pct', value: 0.5, prior: null });
  assert.equal(isolatedWeek(view, '2026-12-06'), null);
  assert.deepEqual(isolatedWeek(view, '2026-12-13'), { label: 'Implied revenue retention', unit: 'pct', value: 0, prior: null });
});

test('partial cohorts show full group and eligible count alongside retention', () => {
  const row = {month:'2026-12',label:'Dec 2026',tooltip:'Dec 2026',size:2350,
    eligible:[2011],returned:[1030],active:[1030/2011]};
  const vm = {};
  const items = detailPanel(vm,{view:{rows:[row]}},{v:'firstAge',key:'2026-12-01',detail:'w1'});
  const peers = items.find(item => item.k === 'rd-peersTable');
  assert.deepEqual(peers.cols.map(c => c.key), ['label','size','eligible','count','share']);
  assert.equal(peers.rows[0].size,2350);
  assert.equal(peers.rows[0].eligible,2011);
  assert.equal(vm.fig.value,1030/2011);
});

test('collateral contributions add to the observed rate change, even as the population changes', async () => {
  const {retentionChange}=await import('../site/js/depth.js');
  const old={prior:10,returned:6},now={prior:20,returned:13};
  const row=(k,count,back)=>({k,label:k,count,back});
  const before=[row('higher',5,4),row('lower',5,2)];
  const after=[row('lower',8,3),row('higher',12,10)];
  const change=retentionChange(now,old,after,before);
  assert.ok(Math.abs(change.rows.reduce((n,r)=>n+r.value,0)-0.05)<1e-10);
  assert.ok(change.rows[0].value<0);
  assert.equal(retentionChange(now,old,after,before.slice(1)),null);
  assert.equal(retentionChange(now,old,after,[before[0],row('other',5,2)]),null);
});

test('weekly additions and absences reconcile, and the reactivation benchmark excludes reactivated wallets', async () => {
  const {activityBridge,recovery}=await import('../site/js/depth.js');
  const file={dates:['2026-12-06','2026-12-13'],payAll:[21464,15654],continued:[15322,13212],
    reactivated:[2150,823],again:[499,null],follow:[499/2150,null]};
  const [row]=activityBridge(file,1).rows;
  assert.deepEqual([row.added,row.absent,row.net],[2442,8252,-5810]);
  const [missed,rest]=recovery(file,0)[0].tiles;
  assert.equal(missed.value,1651);
  assert.equal(rest.value,12713/19314);
  assert.deepEqual(recovery(file,1),[]);
  const gap={...file,dates:['2026-11-29','2026-12-13']};
  assert.equal(activityBridge(gap,1),null);
  assert.deepEqual(recovery(gap,0),[]);
});

test('payer returns join the previous Sunday by exact tier and preserve zero and unknown amounts', async () => {
  const {payerReturns,revenuePerTrader}=await import('../site/js/depth.js');
  const labels=['<$10','$10–<$100','$100–<$1K','$1K–<$10K','$10K–<$100K','≥$100K'];
  const file={dates:['2026-12-06','2026-12-13'],continued:[0,5]};
  const spend=labels.map((label,j)=>{
    file['pay'+j]=[2,3];
    return {label,n:2,active:[j?1:0],base:10,revenue:[j?null:0]};
  }).reverse();
  const size={weeks:[{end:'2026-12-06',spend}]};
  const rows=payerReturns(file,1,size,'pay1').rows;
  assert.equal(rows[0].rate,0);
  assert.equal(rows[0].retained,0);
  assert.equal(rows[1].retained,null);
  assert.equal(rows[1].self,true);
  assert.equal(payerReturns(file,0,size),null);
  spend[0].n++;
  assert.equal(payerReturns(file,1,size),null);
  const amounts=revenuePerTrader([{base:300,count:10,earned:200,back:5},{base:10,count:2,earned:0,back:0}],'Tier').rows;
  assert.deepEqual(amounts.map(r=>r.nowAvg),[40,null]);
  assert.equal(amounts[0].priorAvg,30);
});

test('fixed groups accumulate wallet-weeks and preserve a missing intermediate revenue observation', () => {
  const c={cfg:{baseline:'20261129',tier:'balance'},view:{},file:{weeks:[
    {end:'2026-11-29',balance:[{label:'<$100',active:[6,7],n:10,base:100,revenue:[null,50]}]}]}};
  const [tiles]=detailPanel({},c,{v:'fixedAge',key:'2026-12-13',detail:'balance0'});
  assert.equal(tiles.tiles[0].value,1.3);
  assert.equal(tiles.tiles[1].value,null);
});

test('comparison uses pooled counts and dollars, with no delta across a missing prior week', () => {
  const r=(label,n,back,base,earned)=>({label,n,base,active:[back],revenue:[earned]});
  const c={cfg:{tier:'balance'},file:{weeks:[
    {end:'2026-11-22',balance:[r('a',1,1,1,1)]},
    {end:'2026-12-06',balance:[r('a',2,1,2,3),r('b',5,1,10,1),r('c',15,14,20,17)]}]}};
  const vm={};
  const other=detailPanel(vm,c,{v:'groupWeek',key:'2026-12-13',detail:'balance0'}).find(s=>s.k==='rd-other').rows[1];
  assert.equal(other.ret,15/20);
  assert.equal(other.rev,18/30);
  assert.equal(vm.delta,undefined);
});

test('first-trade exposure uses eligible traders and respects withheld trading days', () => {
  const rows=['10','11','12'].map((month,i)=>({month:'2026-'+month,tooltip:month,label:month,size:20,
    eligible:[10],returned:[5],active:[0.5],days:[[10,null,15][i]]}));
  const items=detailPanel({},{view:{rows}},{v:'firstAge',key:'2026-12-01',detail:'w1'});
  assert.deepEqual(items.find(s=>s.k==='rd-peers').model.series[0].values,[1,null,1.5]);
});

test('assumed early revenue stays marked in cohort detail and cross-cohort comparisons',()=>{
  const rows=['01','02'].map((month,i)=>({month:'2026-'+month,label:month,tooltip:month,size:10,
    eligible:[10],returned:[3],active:[500],estimated:[i===0]}));
  const vm={},view={rows,isRevenue:true,historicalRate:{share:.1}};
  const panels=detailPanel(vm,{view},{v:'firstAge',key:'2026-01-01',detail:'w1'});
  assert.match(vm.when,/Assumed 10% Treasury share/);
  const peers=panels.find(s=>s.k==='rd-peersTable').rows;
  assert.equal(peers[0].sub,'Estimated');
  assert.equal(peers[1].sub,null);
});
