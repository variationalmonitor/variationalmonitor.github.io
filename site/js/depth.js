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
  sparkRows(data,(r,w)=>{const g=w.balance.find(t=>t.label===r.k);return Number.isFinite(g?.active?.[0])?g.n-g.active[0]:null;},weeks);
  return table('miss','Non-returners by prior collateral',[col('label','Collateral','label'),col('last',txt(weeks.length,'week'),'trail'),col('share','Share','pct')],data);
}
export function mixHistory(rows,file,i,payer,selected){
  const ids=file.dates.map((_,j)=>j).slice(Math.max(0,i-7),i+1);
  const data=rows.map(r=>({...r,share:ratio(r.now,file.payAll[i]),self:r.k===selected}));
  sparkRows(data,(r,j)=>file[r.k][j],ids);
  return table('mix',payer?'Traders by 28D implied revenue':'Weekly trader mix',[col('label',payer?'Tier':'Activity','label'),col('last',txt(ids.length,'week'),'trail'),col('share','Share','pct')],data);
}
// Each band's returned wallets divided by the entire starting population sums to
// aggregate retention. Differences include both changes in mix and return rates.
export function retentionChange(now,prior,rows,previous){
  const matches=(week,bands)=>week?.prior>0 && bands.length>0 &&
    bands.every(r=>Number.isInteger(r.count)&&Number.isInteger(r.back)&&r.back>=0&&r.back<=r.count) &&
    bands.reduce((v,r)=>v+r.count,0)===week.prior && bands.reduce((v,r)=>v+r.back,0)===week.returned;
  if(!matches(now,rows)||!matches(prior,previous)||rows.length!==previous.length)return null;
  const byLabel=new Map(previous.map(r=>[r.k,r]));
  if(byLabel.size!==rows.length||new Set(rows.map(r=>r.k)).size!==rows.length||rows.some(r=>!byLabel.has(r.k)))return null;
  return {kind:'bars',k:'rd-contribution',title:'Contribution to weekly retention change',unit:'pp',name:'Contribution',sign:true,
    rows:rows.map(r=>{
      const value=r.back/now.prior-byLabel.get(r.k).back/prior.prior;
      return {label:r.label,value,color:value<0?'coral':'blue'};
    })};
}

// Inflows to the active population include new and returning wallets that
// missed the preceding week. Exits here are one-week absences only.
export function activityBridge(file,i){
  const entries=[];
  for(let j=Math.max(1,i-7);j<=i;j++){
    const at=file.dates[j],prior=file.payAll[j-1],now=file.payAll[j],kept=file.continued[j];
    if(file.dates[j-1]!==shift(at,-7)||![prior,now,kept].every(Number.isInteger)||kept<0||kept>Math.min(prior,now))continue;
    entries.push({k:at,rank:-j,label:fmtDay(at),added:now-kept,absent:prior-kept,net:now-prior,self:j===i});
  }
  if(!entries.at(-1)?.self)return null;
  return table('bridge','Weekly change in active traders',[col('label','Ended','label'),col('added','Joined or back'),col('absent','Missed week'),col('net','Net','signed')],entries);
}

export function recovery(file,i){
  // The following week's retained group is the intersection of these two weeks.
  // Subtract the reactivated subset from both sides of the other traders' rate.
  const cohort=j=>{
    const key=file.dates[j],n=file.reactivated[j],back=file.again[j],all=file.payAll[j],returned=file.continued[j+1];
    if(file.dates[j+1]!==shift(key,7)||![n,back,all,returned].every(Number.isInteger)||n<=0||
       back<0||back>n||returned<back||all<n||returned-back>all-n||!Number.isFinite(file.follow[j]))return null;
    return {key,other:ratio(returned-back,all-n),rate:ratio(back,n),missed:n-back};
  };
  const current=cohort(i);
  if(!current)return [];
  const rows=file.dates.slice(0,i+1).map((_,j)=>cohort(j)).filter(Boolean).slice(-8);
  return [tiles(['Missed next week',current.missed,'count','Reactivated traders'],
                ['Other traders retained',current.other,'pct',when(shift(current.key,7))]),
    lines('recovery','Next-week retention by starting week',rows.map(r=>stamp(r.key)),'pct',
      [['Reactivated',rows.map(r=>r.rate)],['Other traders',rows.map(r=>r.other)]])];
}

// Join by the actual prior Sunday and exact 28-day bands. The latest point can
// already explain how last week's payers performed, even without a future week.
export function payerReturns(file,i,size,selected){
  const start=shift(file.dates[i],-7),j=file.dates.indexOf(start);
  const groups=size?.weeks?.find(w=>w.end===start)?.spend;
  if(j<0||!groups||groups.length!==6)return null;
  const names=['<$10','$10–<$100','$100–<$1K','$1K–<$10K','$10K–<$100K','≥$100K'];
  const rows=names.map((name,rank)=>{
    const g=groups.find(r=>r.label===name),k='pay'+rank;
    if(!g||g.n!==file[k]?.[j]||!Number.isInteger(g.active?.[0])||g.active[0]<0||g.active[0]>g.n)return null;
    return {k,rank,label:short(name),self:k===selected,back:g.active[0],rate:ratio(g.active[0],g.n),
      dollars:g.revenue?.[0]??null,retained:ratio(g.revenue?.[0],g.base)};
  });
  if(rows.some(r=>!r)||rows.reduce((v,r)=>v+r.back,0)!==file.continued[i])return null;
  return table('payerReturns','Return by prior payer tier, '+fmtDay(start),
    [col('label','Tier','label'),col('back','Back'),col('rate','Rate','pct'),col('dollars','Implied revenue','usd'),col('retained','Retained','pct')],rows);
}

export function revenuePerTrader(rows,field){
  const values=rows.map(r=>({...r,priorAvg:ratio(r.base,r.count),nowAvg:ratio(r.earned,r.back)}));
  if(!values.some(r=>r.nowAvg!=null))return null;
  return table('perTrader','Implied revenue per active trader',
    [col('label',field,'label'),col('priorAvg','Prior group','usd'),col('nowAvg','Returners','usd')],values);
}
function first(vm,c,lv) {
  const row=c.view.rows.find(r=>r.month+'-01'===lv.key),age=+lv.detail.slice(1)-1;
  const freq=c.view.isFrequency,revenue=c.view.isRevenue,unit=revenue?'usd':freq?'daysAvg':'pct';
  const measure=revenue?'Implied gross revenue':freq?'Days per returner':'Trader retention';
  vm.title=measure;vm.when=row.tooltip+', W'+(age+1);
  const estimate = (r,i) => revenue && r.estimated?.[i] === true;
  if (estimate(row,age)) vm.when += Number.isFinite(c.view.historicalRate?.share)
    ? ' / Assumed '+fmt(c.view.historicalRate.share,'pct',{axis:true})+' Treasury share' : ' / Estimated';
  const n=row.eligible[age],active=row.returned[age],v=row.active[age];
  vm.fig={value:v,unit};vm.mark=null;
  const peers=c.view.rows.filter(r=>Number.isFinite(r.active[age])).map((r,i)=>({
    k:r.month,rank:-i,label:r.label,sub:estimate(r,age)?'Estimated':null,size:r.size,eligible:r.eligible[age],count:r.returned[age],share:r.active[age],self:r===row,
    avg:ratio(r.active[age],r.eligible[age]),exposure:ratio(r.days?.[age],r.eligible[age])
  }));
  const x=row.active.slice(0,age+1).map((_,i)=>({key:'W'+(i+1),tick:'W'+(i+1),label:'Week '+(i+1)+(estimate(row,i)?' / Estimated':'')}));
  const history=x.map((_,i)=>row.active[i]);
  const items=[revenue
    ? tiles(['Implied per eligible trader',ratio(v,n),'usd'],['Implied per returner',ratio(v,active),'usd'])
    : tiles(['Eligible but inactive',n-active,'count','of '+fmt(n,'count')+' eligible'],
            ['Week incomplete',row.size-n,'count','of '+fmt(row.size,'count')+' traders'])];
  if(age>0)items.push(lines('age',revenue?'Implied revenue by week':freq?'Days traded by week':'Retention by week',x,unit,[[measure,history]]));
  const monthX=peers.map(r=>({key:r.k,tick:r.label.split(' ')[0],label:r.label+(r.sub?' / Estimated':'')}));
  // Use only disclosed trading days. Missing values can reflect a publication threshold.
  const days=!revenue&&Number.isFinite(row.days?.[age])&&peers.filter(r=>r.exposure!=null).length>=2;
  const metric=revenue?'Implied revenue per eligible trader':days?'Trading days per eligible trader':measure;
  const values=peers.map(r=>revenue?r.avg:days?r.exposure:r.share);
  items.push(lines('peers','W'+(age+1)+' '+metric.toLowerCase(),monthX,days?'daysAvg':unit,[[metric,values,'teal']]));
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
  // A wallet may return in several weeks. Sum wallet-weeks, never describe this as a distinct count.
  const perStarter=field=>rows.every(a=>Number.isFinite(a[field]))?ratio(rows.reduce((v,a)=>v+a[field],0),r.n):null;
  const span=n===1?'W1':'W1–W'+n;
  return [tiles(['Active weeks per trader',perStarter('back'),'ratio',span+', original group'],
                ['Implied revenue per trader',perStarter('income'),'usd',span+', original group']),
    lines('fixed','Retention since '+fmtDay(start),[stamp(start),...x],'pct',[
      ['Traders',[1,...rows.map(a=>ratio(a.back,r.n))]],['Implied revenue',[r.base?1:null,...rows.map(a=>ratio(a.income,r.base))]]]),
    table('fixed','Original traders by week',[col('label','Ended','label'),col('back','Back'),col('income','Implied','usd'),col('avg','Per returner','usd')],rows)];
}
function comparisonPeers(c,lv,selected){
  const bands=c.file.weeks.find(w=>w.end===shift(lv.key,-7))[c.cfg.tier];
  const others=bands.filter(r=>r!==selected&&r.n>0);
  if(!others.length)return null;
  const total=(groups,get)=>groups.every(g=>Number.isFinite(get(g)))?groups.reduce((n,g)=>n+get(g),0):null;
  const rows=[[selected],others].map((groups,rank)=>{
    const n=total(groups,g=>g.n),back=total(groups,g=>g.active[0]);
    const base=total(groups,g=>g.base),income=total(groups,g=>g.revenue[0]);
    const label=rank?'All others':short(selected.label);
    return {k:label,rank,label,self:!rank,n,ret:ratio(back,n),rev:ratio(income,base),avg:ratio(income,back)};
  });
  return table('other','Retention versus other traders',[col('label','Group','label'),col('n','Prior'),
    col('ret','Traders','pct'),col('rev','Implied revenue','pct'),col('avg','Per returner','usd')],rows);
}

function comparison(vm,c,lv,idx){
  const tier=c.cfg.tier;
  const selected=group(c,shift(lv.key,-7),idx);
  const tail=c.file.weeks.filter(w=>w.end<lv.key && w.end>=shift(lv.key,-56));
  const rows=tail.flatMap((w,i)=>{
    const r=w[tier]?.find(g=>g.label===selected.label);
    if(!r?.n||!Number.isFinite(r.active?.[0]))return [];
    const back=r.active[0],income=r.revenue[0],key=shift(w.end,7);
    return {k:key,rank:-i,key,label:fmtDay(key),self:key===lv.key,n:r.n,back,income,prior:r.base,avg:ratio(income,back),priorAvg:ratio(r.base,r.n),
      trader:ratio(back,r.n),rev:ratio(income,r.base),tag:short(r.label)};
  });
  const sel=rows.at(-1),x=tail.map(w=>stamp(shift(w.end,7)));
  const series=k=>x.map(t=>rows.find(r=>r.key===t.key)?.[k]??null);
  vm.title='Trader retention';vm.when=groupNames[tier]+' '+sel.tag+', '+when(lv.key);
  vm.fig={value:sel.trader,unit:'pct'};
  const prev=rows.at(-2);
  if(prev?.trader!=null&&prev.key===shift(lv.key,-7)){vm.delta={v:sel.trader-prev.trader,unit:'pp'};vm.vs=fmtDay(prev.key);}
  return [tiles(['Returned',sel.back,'count','of '+fmt(sel.n,'count')],['Implied revenue retained',sel.rev,'pct',fmt(sel.prior,'usd')+' → '+fmt(sel.income,'usd')]),
    comparisonPeers(c,lv,selected),
    lines('unit','Implied revenue per trader',x,'usd',[['Prior group',series('priorAvg')],['Returners',series('avg')]]),
    table('prior','Weekly returns by group',[col('label','Ended','label'),col('n','Eligible'),col('back','Back'),col('trader','Rate','pct'),col('avg','Per returner','usd')],rows)];
}
export function detailPanel(vm,c,lv) {
  const idx=Number(lv.detail.at(-1));
  vm.mark=null;
  return (lv.v==='firstAge'?first(vm,c,lv):lv.v==='fixedAge'?fixed(vm,c,lv,idx):comparison(vm,c,lv,idx)).filter(Boolean);
}

import { migrationGrid, migrationWeek, TIERS } from './migration.js';

export function payerMigration(file,i,doc,selected){
  const week=migrationWeek(file,i,doc);
  if(!week)return [];
  const focus=TIERS.findIndex((_,j)=>selected==='pay'+j);
  const matrix={kind:'migration',k:'rd-migration',title:'Where last week’s payers went',
    render:()=>migrationGrid(week,selected)};
  const past=file.dates.slice(Math.max(0,i-7),i+1).map((d,k,a)=>{
    const w=migrationWeek(file,i-a.length+1+k,doc);
    if(!w)return null;
    const groups=focus<0?w.moves:[w.moves[focus]];
    const totals=groups.reduce((v,g)=>v.map((n,j)=>n+g[j]),[0,0,0,0]);
    const n=totals.reduce((v,x)=>v+x,0);
    return {k:d,label:fmtDay(d),rank:-k,self:d===week.end,n,
      up:ratio(totals[0],n),same:ratio(totals[1],n),down:ratio(totals[2],n),off:ratio(totals[3],n)};
  }).filter(Boolean);
  const title=focus<0?'All prior payers':TIERS[focus]+' prior payers';
  return [matrix,table('movement',title+' by week',[col('label','Ended','label'),col('n','Prior'),
    col('up','Up','pct'),col('same','Same','pct'),col('down','Down','pct'),col('off','Inactive','pct')],past)];
}

export function payerArrivals(file,i,doc){
  const w=migrationWeek(file,i,doc);
  if(!w)return [];
  const rows=TIERS.map((label,j)=>({k:'pay'+j,label,rank:j,fresh:w.fresh[j],recent:w.recent[j],revived:w.reactivated[j]}));
  return [table('arrivals','New and returning traders by payer tier',[col('label','28D implied','label'),
    col('fresh','New'),col('recent','Short break'),col('revived','Reactivated')],rows)];
}
