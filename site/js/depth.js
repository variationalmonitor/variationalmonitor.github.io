import {fmt,fmtDay,fmtSpan,isoDay,dayNum} from './format.js';
const shift=(s,n)=>isoDay(dayNum(s)+n);
const short=s=>s.replace('–<','–').replace(/^≥(.+)$/, '$1+');
const baseline=c=>c.cfg.baseline.replace(/^(....)(..)(..)$/, '$1-$2-$3');
const stamp=d=>({key:d,from:shift(d,-6),to:d,tick:fmtDay(d),label:fmtSpan(shift(d,-6),d)});
const ratio=(a,b)=>Number.isFinite(a)&&b>0?a/b:null;
const when=d=>stamp(d).label;
const txt=(n,s)=>n+' '+s+(n===1?'':'s');
const col=(key,label,type='count')=>({key,label,type,num:type!=='label',sortable:true});
const groupNames={balance:'Collateral',spend:'28D implied revenue',frequency:'Days traded, 28D'};
const table=(k,title,cols,rows)=>({k:'rd-'+k,kind:'table',title,cols,rows,sort:{key:'rank',dir:1}});
function tiles(...items){
  return {kind:'tiles',k:'detail-counts',tiles:items.map(([title,value,unit='count',label=''],i)=>({k:'item'+i,title,value,unit,label}))};
}
function lines(k,title,x,unit,items){
  if(x.length<2)return null;
  const series=items.filter(([,a])=>a.some(Number.isFinite)).map(([label,values,color],i)=>({
    label,values,draw:values,id:'s'+i,lg:'s'+i,mark:'line',gappy:x.length<12,breaks:true,path:values.includes(null)?values:null,color:color|| (i?'teal':'blue')
  }));
  if(!series.length)return null;
  const legend=series.length>1?series.map(s=>({key:'line',label:s.label,color:s.color})):[];
  return {k:'rd-'+k,kind:'chart',title,model:{type:'time',grain:'wk',unit,x,cat:true,range:'all',stacked:false,pick:false,legend,series}};
}
// Keep the gaps visible on the time axis, but never step to a week without a reading.
export function weeklyObserved(m, key) {
  const i = m?.x?.findIndex(x => x.key === key);
  return i >= 0 && !!m.series?.some(s => !s.hidden && Number.isFinite(s.values?.[i]));
}

export function isolatedWeek(m, key) {
  if (!m?.iso || !weeklyObserved(m, key)) return null;
  const series = m.series.find(s => !s.hidden && s.id === m.iso);
  const value = series?.values?.[m.x.findIndex(x => x.key === key)];
  if (!Number.isFinite(value)) return null;
  const previous = shift(key, -7);
  const prior = series.values[m.x.findIndex(x => x.key === previous)];
  return { label: series.label, unit: m.unit, value, prior: Number.isFinite(prior) ? prior : null };
}

function group(c,key,idx) {
  return c.file.weeks.find(w=>w.end===key)?.[c.cfg.tier]?.[idx];
}
export function detailAt(c,row,age) {
  const m=c.view;
  const r=m?.rows?.[row];
  if(!Number.isFinite(r?.active[age]))return null;
  const card=c.entry.id;
  if(card==='ac.trader_cohorts')return {v:'firstAge',card,key:r.month+'-01',detail:'w'+(age+1)};
  const start=baseline(c),i=c.file.weeks.find(w=>w.end===start)[c.cfg.tier].findIndex(a=>a.label===r.label);
  if(i<0)return null;
  return {v:m.sizeView&&m.type==='heatmap'?'fixedAge':'groupWeek',card,key:shift(start,(age+1)*7),detail:c.cfg.tier+i};
}
export function levels(c,lv){
  const m=c?.view, out=[];
  if(!m?.rows?.length||!lv?.detail)return out;
  if(c.entry.id==='ac.trader_cohorts'){
    const row=m.rows.findIndex(r=>r.month+'-01'===lv.key);
    if(row<0)return out;
    return m.rows[row].active.flatMap((v,i)=>Number.isFinite(v)?[detailAt(c,row,i)]:[]);
  }
  const match=/^(balance|spend|frequency)([0-5])$/.exec(lv.detail);
  if(!match||match[1]!==c.cfg.tier)return out;
  const idx=+match[2],card=c.entry.id;
  if(card==='rt.compare')return c.file.weeks.flatMap(w=>w[c.cfg.tier]?.[idx]?.n && Number.isFinite(w[c.cfg.tier][idx].active?.[0]) ? [{card,v:'groupWeek',detail:lv.detail,key:shift(w.end,7)}]:[]);
  if(card!=='rt.trend'||!m.sizeView)return out;
  const label=group(c,baseline(c),idx)?.label;
  const row=m.rows.findIndex(r=>r.label===label);
  if(row<0)return out;
  return m.rows[row].active.flatMap((v,i)=>Number.isFinite(v)?[detailAt(c,row,i)]:[]);
}
export function findLevel(c,w){
  return levels(c,{...w,key:w.key||w.at}).find(a=>a.key===(w.at||w.key)&&a.detail===w.detail);
}
export function moveLevel(c,lv,dir){
  const a=levels(c,lv),i=a.findIndex(s=>s.key===lv.key&&s.detail===lv.detail);
  return i<0?null:a[i+dir];
}
export function sparkRows(rows,source,indices,unit='count'){
  const d=rows.map(r=>indices.map(i=>source(r,i)));
  rows.forEach((r,i)=>{r.samples=d[i];r.cap=Math.max(1,...r.samples.filter(Number.isFinite));r.metric=unit;r.last=r.samples.at(-1);});
}
export function missedHistory(file,key,rows){
  const dates=Array.from({length:8},(_,i)=>shift(key,(i-8)*7));
  const weeks=dates.map(d=>file.weeks.find(w=>w.end===d)).filter(Boolean);
  const total=rows.reduce((a,r)=>a+r.miss,0);
  if(!total)return null;
  const data=rows.map(r=>({...r,share:r.miss/total}));
  sparkRows(data,(r,w)=>{const g=w.balance.find(t=>t.label===r.k);return g?g.n-g.active[0]:null;},weeks);
  return table('miss','Non-returners by prior collateral',[col('label','Collateral','label'),col('last',txt(weeks.length,'week'),'trail'),col('share','Share','pct')],data);
}
export function mixHistory(rows,file,i,payer,selected){
  const ids=file.dates.map((_,j)=>j).slice(Math.max(0,i-7),i+1);
  const data=rows.map(r=>({...r,share:ratio(r.now,file.payAll[i]),self:r.k===selected}));
  sparkRows(data,(r,j)=>file[r.k][j],ids);
  return table('mix',payer?'Traders by 28D implied revenue':'Weekly trader mix',[col('label',payer?'Tier':'Activity','label'),col('last',txt(ids.length,'week'),'trail'),col('share','Share','pct')],data);
}
export function recovery(file,i){
  const js=file.dates.map((_,j)=>j).slice(Math.max(0,i-7),i+1);
  return lines('recovery','Reactivated traders and next-week returns',js.map(j=>stamp(file.dates[j])),'count',
   [['Reactivated',js.map(j=>file.reactivated[j])],['Back next week',js.map(j=>file.again[j])]]);
}
function first(vm,c,lv) {
  const row=c.view.rows.find(r=>r.month+'-01'===lv.key),age=+lv.detail.slice(1)-1;
  const freq=c.view.isFrequency,revenue=c.view.isRevenue,unit=revenue?'usd':freq?'daysAvg':'pct';
  const measure=revenue?'Implied gross revenue':freq?'Days per returner':'Trader retention';
  vm.title=measure;vm.when=row.tooltip+', W'+(age+1);
  const n=row.eligible[age],active=row.returned[age],v=row.active[age];
  vm.fig={value:v,unit};vm.mark=null;
  const peers=c.view.rows.filter(r=>Number.isFinite(r.active[age])).map((r,i)=>({
    k:r.month,rank:-i,label:r.label,size:r.size,eligible:r.eligible[age],count:r.returned[age],share:r.active[age],self:r===row,
    avg:ratio(r.active[age],r.eligible[age]),partial:r.eligible[age]<r.size
  }));
  const x=row.active.slice(0,age+1).map((_,i)=>({key:'W'+(i+1),tick:'W'+(i+1),label:'Week '+(i+1)}));
  const history=x.map((_,i)=>row.active[i]);
  const items=[tiles(['Eligible',n,'count','of '+fmt(row.size,'count')],['Returned',active,'count',freq||revenue?fmt(ratio(active,n),'pct'):'of '+fmt(n,'count')])];
  if(revenue)items.push(tiles(['Per eligible trader',ratio(v,n),'usd'],['Per returning trader',ratio(v,active),'usd']));
  const peerSeries=peers.map(r=>r.share);
  if(age>0)items.push(lines('age',revenue?'Implied revenue by week':freq?'Days traded by week':'Retention by week',x,unit,[[measure,history]]));
  const monthX=peers.map(r=>({key:r.k,tick:r.label.split(' ')[0],label:r.label}));
  items.push(lines('peers',revenue?'W'+(age+1)+' implied revenue per eligible trader':'W'+(age+1)+' by first-trade month',monthX,revenue?'usd':unit,[[revenue?'Per eligible trader':measure,revenue?peers.map(r=>r.avg):peerSeries,'teal']]));
  items.push(table('peersTable','W'+(age+1)+' across cohorts',[col('label','First traded','label'),col('size','Group'),col('eligible','Eligible'),...(revenue?[col('share','Implied','usd'),col('avg','Per trader','usd')]:[col('count','Back'),col('share',freq?'Days':'Rate',unit)])],peers));
  return items;
}
function fixed(vm,c,lv,idx){
  const start=baseline(c),r=group(c,start,idx),i=(dayNum(lv.key)-dayNum(start))/7-1;
  const rr=c.view.revenueRetention;
  vm.title=(rr?'Implied revenue retention':'Trader retention')+' ('+short(r.label)+')';
  vm.when='W'+(i+1)+', '+fmtDay(start)+' → '+fmtDay(lv.key);
  vm.fig={unit:'pct',value:rr?ratio(r.revenue[i],r.base):ratio(r.active[i],r.n)};
  const n=i+1, x=Array.from({length:n},(_,k)=>stamp(shift(start,(k+1)*7)));
  const rows=x.map((t,k)=>({rank:-k,k:t.key,label:t.tick,back:r.active[k],income:r.revenue[k],avg:ratio(r.revenue[k],r.active[k]),self:k===i}));
  return [tiles(['Returned',r.active[i],'count','of '+fmt(r.n,'count')],['Implied revenue',r.revenue[i],'usd','vs '+fmt(r.base,'usd')]),
    lines('fixed','Retention since '+fmtDay(start),[stamp(start),...x],'pct',[
      ['Traders',[1,...rows.map(a=>ratio(a.back,r.n))]],['Implied revenue',[r.base?1:null,...rows.map(a=>ratio(a.income,r.base))]]]),
    table('fixed','Original traders by week',[col('label','Ended','label'),col('back','Back'),col('income','Implied','usd'),col('avg','Per returner','usd')],rows)];
}
function comparison(vm,c,lv,idx){
  const tier=c.cfg.tier;
  const tail=c.file.weeks.filter(w=>w.end<lv.key && Number.isFinite(w[tier]?.[idx]?.active?.[0])).slice(-8);
  const rows=tail.map((w,i)=>{
    const r=w[tier][idx],back=r.active[0],income=r.revenue[0],key=shift(w.end,7);
    return {k:key,rank:-i,key,label:fmtDay(key),self:key===lv.key,n:r.n,back,income,prior:r.base,avg:ratio(income,back),priorAvg:ratio(r.base,r.n),
      trader:ratio(back,r.n),rev:ratio(income,r.base),tag:short(r.label)};
  });
  const sel=rows.at(-1),x=rows.map(r=>stamp(r.key));
  vm.title='Trader retention';vm.when=groupNames[tier]+' '+sel.tag+', '+when(lv.key);
  vm.fig={value:sel.trader,unit:'pct'};
  const prev=rows.at(-2);
  if(prev?.trader!=null){vm.delta={v:sel.trader-prev.trader,unit:'pp'};vm.vs=fmtDay(prev.key);}
  return [tiles(['Returned',sel.back,'count','of '+fmt(sel.n,'count')],['Implied revenue retained',sel.rev,'pct',fmt(sel.prior,'usd')+' → '+fmt(sel.income,'usd')]),
    lines('unit','Implied revenue per trader',x,'usd',[['Prior group',rows.map(r=>r.priorAvg)],['Returners',rows.map(r=>r.avg)]]),
    table('prior','Weekly group size',[col('label','Ended','label'),col('n','Eligible'),col('back','Back'),col('trader','Rate','pct'),col('avg','Per returner','usd')],rows)];
}
export function detailPanel(vm,c,lv) {
  const idx=Number(lv.detail.at(-1));
  vm.mark=null;
  return (lv.v==='firstAge'?first(vm,c,lv):lv.v==='fixedAge'?fixed(vm,c,lv,idx):comparison(vm,c,lv,idx)).filter(Boolean);
}
