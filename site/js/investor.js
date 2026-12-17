// On-demand analysis of one observation. Windows end at the selected close.
// Only dates present in the published series are used. Missing values stay missing.
import {dayNum,isoDay,fmtDay,fmtSpan,fmtMonth,fmt} from './format.js';
import {CLASSES} from './catalog.js';
import {reportHistory} from './report-history.js';
import {migrationWeek,TIERS} from './migration.js';
import {segmentOptions} from './retention.js';
import {payerMigration,payerArrivals} from './depth.js';
import {SCOPE_SEGMENTS} from './inspect-core.js';
const valid=Number.isFinite;
const shift=(d,k)=>isoDay(dayNum(d)+k);
const total=a=>a.length&&a.every(valid)?a.reduce((s,v)=>s+v,0):null;
const ratio=(a,b)=>valid(a)&&valid(b)&&b>0?a/b:null;
const diff=(a,b)=>valid(a)&&valid(b)?a-b:null;
const avg=a=>ratio(total(a),a.length);
const compact=a=>a.filter(Boolean);
const col=(key,label,type='usd')=>({key,label,type,num:type!=='label',sortable:true});
const table=(k,title,labels,cols,rows)=>rows.length?{kind:'table',k:'ix-'+k,title,
  cols:[col('label',labels,'label'),...cols.map(c=>col(...c))],
  rows:rows.map((r,rank)=>({...r,rank,k:r.label})),sort:{key:'rank',dir:1}}:null;
const bars=(k,title,entries,unit='usd')=>entries.length&&entries.every(([,v])=>valid(v))?
  {kind:'bars',k:'ix-'+k,title,unit,name:'Change',sign:true,
    rows:entries.map(([label,value])=>({label,value,color:value<0?'coral':'blue'}))}:null;
function chart(k,title,dates,unit,lines){
  if(dates.length<2)return null;
  const x=dates.map(d=>typeof d==='string'?{key:d,label:fmtDay(d),tick:fmtDay(d)}:d);
  const series=lines.map(([label,values],i)=>({label,values,draw:values,path:values.includes(null)?values:null,
    breaks:true,mark:'line',color:['blue','teal','amber','sky'][i],gappy:x.length<12,lg:'line'+i,id:'line'+i}))
    .filter(l=>l.values.filter(valid).length>=2);
  if(!series.length)return null;
  const legend=series.length>1?series.map(({label,color})=>({key:'line',label,color})):[];
  return {kind:'chart',k:'ix-'+k,title,model:{type:'time',grain:'d',x,unit,series,legend,cat:true,range:'all',pick:false,stacked:false}};
}
const cells=(k,title,left,right,rows)=>table(k,title,'Measure',[['a',left,'reportMetric'],['b',right,'reportMetric']],
  rows.filter(([,metric,a,b])=>valid(a)||valid(b)).map(([label,metric,a,b])=>({label,metric,a,b})));
const days=(end,n)=>Array.from({length:n},(_,i)=>shift(end,i+1-n));
const hist=(end,n,get)=>days(end,n).map(get);
// Benchmark the dollar move, holding Omni's ratio to the other venues fixed.
export function bridge(current,prior){
  if(!current||!prior||!valid(current.omni)||!valid(prior.omni)||prior.peers<=0||
     !valid(current.peers)||!valid(prior.peers)||current.peers<0)return null;
  const peers=prior.omni*(current.peers/prior.peers-1);
  return {peers,relative:current.omni-prior.omni-peers,net:current.omni-prior.omni};
}
function competition(doc,spec,end,baseline){
  const block=doc?.[spec.of];
  if(!block)return [];
  const volume=spec.of==='volume_7d', metric=volume?'7D volume':'OI';
  const group=spec.only || (spec.of==='oi_exchange'?['binance','okx','bybit']:
    spec.of==='peers'?['aster','hyperliquid','lighter','grvt','antarctic','gmx']:['aster','hyperliquid','lighter']);
  const members=group.map(k=>block.venues.filter(x=>x.key===k));
  if(members.some(x=>x.length!==1))return [];
  const series=members.map(([x])=>x);
  const rows=new Map(block.dates.map((d,i)=>{
    const omni=block.omni[i],other=series.map(v=>v.values[i]);
    const peers=total(other);
    if(![omni,...other].every(v=>valid(v)&&v>=0)||peers<=0)return [d,null];
    return [d,{omni,peers,share:omni/(peers+omni),amounts:[omni,...other]}];
  }));
  const now=rows.get(end);
  if(!now){
    const venues=[{name:'Omni',values:block.omni},...series];
    return [table('coverage','Venue coverage for the selected close','Venue',[['v',metric],['prior','7D prior'],['n','Days, 28D','count']],
      venues.map(x=>({label:x.name,v:x.values[block.dates.indexOf(end)],prior:x.values[block.dates.indexOf(shift(end,-7))],
        n:hist(end,28,d=>x.values[block.dates.indexOf(d)]).filter(valid).length})))];
  }
  const out=[],windows=[7,28,91].map(n=>{
    const was=rows.get(shift(end,-n)), change=bridge(now,was);
    return change&&{label:n+'D',...change};
  }).filter(Boolean);
  if(windows.length)out.push(table('moves',metric+' change by driver','Lookback',
    [['peers','Peer growth','chg'],['relative','Relative','chg'],['net','Omni','chg']],windows));
  const start=block.dates.find(d=>d>=shift(end,-90)&&rows.get(d));
  const dates=start&&start<=end?days(end,dayNum(end)-dayNum(start)+1):[];
  if(dates.length>1&&rows.get(start).omni>0){
    out.push(chart('index',metric+' indexed to 100 on '+fmtDay(start),dates,'count',
      [['Omni','omni'],['Peers combined','peers']].map(([label,k])=>[label,dates.map(d=>rows.get(d)?100*rows.get(d)[k]/rows.get(start)[k]:null)])));
    const samples=dates.map(d=>rows.get(d)?.share).filter(valid).sort((a,b)=>a-b);
    const quantile=p=>samples[Math.ceil(p*samples.length)-1];
    if(samples.length>=14)out.push(table('range','Omni share across '+samples.length+' readings','Percentile',
      [['v','Share','venueShare'],['gap','Current gap','pp']],[[.1,'10th'],[.5,'Median'],[.9,'90th']].map(([q,label])=>({label,v:quantile(q),gap:now.share-quantile(q)}))));
  }
  const then=baseline&&rows.get(baseline);
  if(then)out.push(bars('peers','Change in '+metric+' since '+fmtDay(baseline),
    series.map((v,i)=>[v.name,now.amounts[i+1]-then.amounts[i+1]])));
  if(spec.of==='peers')return out;
  // Cross-check the same venue keys and seven closes, never mix a snapshot with a sum.
  const close=group.includes('binance')?doc.oi_exchange:doc.oi_dex,vol=doc.volume_7d;
  if(!close||!vol)return out;
  const intensity=(name,key,d)=>{
    const path=(file)=>key==='omni'?file.omni:file.venues.find(v=>v.key===key)?.values;
    const amounts=path(vol),levels=path(close);
    if(!amounts||!levels)return null;
    const seven=amounts[vol.dates.indexOf(d)];
    const tail=hist(d,7,dt=>levels[close.dates.indexOf(dt)]);
    if(!(seven>=0&&valid(seven))||!tail.every(n=>valid(n)&&n>=0))return null;
    return ratio(seven/7,avg(tail));
  };
  const turns=[{name:'Omni',key:'omni'},...series].map(({name,key})=>({label:name,self:key==='omni',
    prior:intensity(name,key,shift(end,-7)),latest:intensity(name,key,end)}));
  if(turns.every(x=>valid(x.latest)))out.push(table('churn','Daily volume / mean OI, 7D','Venue',
    [['prior',fmtDay(shift(end,-7)),'times'],['latest',fmtDay(end),'times']],turns));
  return out;
}

const scopeKey=scope=>scope==='crypto.all'?'crypto.perp':scope==='all.swap'?'tradfi.swap':Object.hasOwn(SCOPE_SEGMENTS,scope)?scope:'all.all';
function markets(id,data,end,reported){
  const map=data?.days,now=map?.[end];
  if(!now)return [];
  const dates=days(end,90).filter(d=>d>=Object.keys(map)[0]),items=dates.map(d=>map[d]);
  const volumeObserved=d=>!reported?.dates||valid(reported.share_volume[reported.dates.indexOf(d)]);
  const get=f=>items.map((r,i)=>r?f(r,dates[i]):null);
  const line=(k,title,u,...l)=>chart(k,title,dates,u,l.map(([label,f])=>[label,get(f)]));
  const oi=id.endsWith('.oi'),base=oi?'oi':'v',title=oi?'OI':'Volume',out=[];
  if(id==='mk.concentration'){
    out.push(line('durability','Top 10 markets still in the top 10','count',['After 7 days',r=>r.v7?.leaders??null],['After 28 days',r=>r.v28?.leaders??null]));
  }
  if(id==='mk.volume'||id==='mk.oi'||id==='ov.volume'||id==='ov.oi'){
    const changes=[7,28].flatMap(n=>{
      const r=now[base+n];
      if(!r||total([r.prior,r.up,r.down,r.added,r.lost])!==now[base])return [];
      return [[n,r]];
    });
    if(changes.length){
      const metrics=[['Same markets, up','up'],['Same markets, down','down'],['Added','added'],['Absent','lost'],['Net change',null]];
      out.push(table('breakdown','Daily '+(oi?'one-sided OI':'volume')+' change','Markets',
        changes.map(([n])=>['n'+n,'vs '+fmtDay(shift(end,-n)),'chg']),
        metrics.map(([label,key])=>({label,...Object.fromEntries(changes.map(([n,r])=>['n'+n,key?r[key]:now[base]-r.prior]))}))));
      out.push(line('participation',title+' vs 7 days earlier, common markets','pct',
        ['Higher',r=>ratio(r[base+'7']?.risers,r[base+'7']?.both)],['Lower',r=>ratio(r[base+'7']?.fallers,r[base+'7']?.both)]));
    }
  }
  if(id==='mk.ls'){
    out.push(line('skew','Directional imbalance / OI','pct',['Net long markets',r=>ratio(r.long,r.oi)],['Net short markets',r=>ratio(r.short,r.oi)]));
    out.push(line('gross','Absolute imbalance across markets','usd',['Long + short',r=>total([r.long,r.short])]));
  } else if(id.startsWith('tf.')){
    if(id==='tf.classes'&&now.assets&&volumeObserved(end)){
      const assets=Object.entries(now.assets).map(([key,[v,oi]])=>({
        label:CLASSES.find(a=>a[0]===key)?.[1]||key,v:ratio(v,now.v),oi:ratio(oi,now.oi),turn:ratio(v,oi)
      })).sort((a,b)=>b.v-a.v);
      out.push(table('classes','TradFi mix by asset class','Class',[['v','Volume','pct'],['oi','OI','pct'],['turn','Vol / OI','mult']],assets));
    }
    const groups=[['Perpetuals','tradfi_perp'],['Swaps','swap']];
    out.push(line('instruments','Daily turnover by instrument','times',...groups.map(([label,k])=>[label,(r,d)=>volumeObserved(d)?ratio(...r[k]):null])));
    out.push(line('mix','Swap share of TradFi','pct',['Volume',(r,d)=>volumeObserved(d)?ratio(r.swap[0],r.v):null],['Open interest',r=>ratio(r.swap[1],r.oi)]));
  } else {
    const top=r=>ratio(r[base+'Top'],r[base]);
    out.push(line('breadth','Effective number of markets by '+(oi?'OI':'volume'),'ratio',['Effective markets',r=>r[base+'Effective']]));
    out.push(line('share',title+' concentration','pct',['Largest',r=>ratio(r[base+'Leader'],r[base])],['Top 10',top]));
    if(!oi&&id!=='mk.concentration'){
      const leaders=new Map();
      for(const x of items)if(x?.leader)leaders.set(x.leader,(leaders.get(x.leader)||0)+1);
      const trading=items.filter(r=>r?.leader).length;
      const rows=Array.from(leaders,([label,n])=>({label,n,share:ratio(n,trading),self:label===now.leader,open:{market:label}}));
      if(rows.length)out.push(table('leaders','Volume leaders across '+trading+' days','Market',[['n','Days at No. 1','count'],['share','Share','pct']],rows.sort((a,b)=>b.n-a.n).slice(0,8)));
    }
  }
  const mix=oi?1:0;
  const withHistory=hist(end,56,d=>map[d]);
  if(withHistory.every(Boolean)&&days(end,56).every(volumeObserved)){
    const summarize=a=>{
      const mean=k=>avg(a.map(r=>r[k]));
      const by=k=>avg(a.map(r=>r[k][mix]));
      const rest=avg(a.map(r=>r[base]-r[base+'Leader']));
      return [mean(base),rest,mean(base+'Names'),mean(base+'Effective'),by('crypto'),by('tradfi_perp'),by('swap'),ratio(mean('v'),mean('oi'))];
    };
    const a=summarize(withHistory.slice(0,28)),b=summarize(withHistory.slice(28));
    const labels=[[title,'usd'],['Ex daily leader','usd'],['Active markets','daysAvg'],['Effective markets','ratio'],['Crypto','usd'],['TradFi perps','usd'],['Swaps','usd'],['Volume / OI','times']];
    out.push(cells('activity',oi?'28D averages, one-sided OI':'Daily averages, 28D','Prior',fmtDay(end),labels.map(([l,u],i)=>[l,u,a[i],b[i]]).filter((row,i)=>i<4||i===7||row[2]||row[3])));
  }
  // Trim only leading blanks, retain missing dates as actual gaps.
  const start=items.findIndex(r=>r?.paired>0);
  if(start>=0&&now.paired>0&&!id.startsWith('tf.')&&id!=='mk.concentration'){
    out.push(table('match','Quote coverage at both sizes','Date',[['pair','Quoted','count'],['all','Listed','count'],['coverage','OI share','pct']],
      [0,7,28,84].flatMap(n=>{const d=shift(end,-n),r=map[d];return !r?.paired?[]:[{label:fmtDay(d),pair:r.paired,all:r.markets,coverage:ratio(r.quotedOI,r.oi)}]})));
    out.push(chart('spread','Median bid-ask spread, matched markets',dates.slice(start),'bps',
      [['$100K','small'],['$1M','large']].map(([label,key])=>[label,items.slice(start).map(r=>r?.[key]??null)])));
    out.push(chart('quoted','Share of OI with both quotes',dates.slice(start),'pct',[['Covered OI',items.slice(start).map(r=>r?.paired?ratio(r.quotedOI,r.oi):null)]]));
  }
  return compact(out);
}

function launches(f,key){
  const m=f?.monthly;
  if(!m)return [];
  const upto=m.months.indexOf(key.slice(0,7));
  if(upto<0)return [];
  const summary=[];
  for(let i=0;i<=upto;i++){
    const group=m.listed_markets[i],pairs=group.map(([k])=>m.launch_volume?.[k]);
    const validPairs=pairs.filter(p=>p?.length===2&&p.every(valid)&&p[0]>=0&&p[1]>=p[0]);
    if(!validPairs.length)continue;
    const a=total(validPairs.map(p=>p[0])),b=total(validPairs.map(p=>p[1]-p[0]));
    summary.push({label:fmtMonth(m.months[i]),n:validPairs.length+' / '+pairs.length,a:a/7,b:b/23,rate:ratio(b/23,a/7),self:i===upto});
  }
  const contracts=m.listed_markets[upto].flatMap(([t])=>{
    const p=m.launch_volume?.[t];
    if(p?.length!==2||!p.every(valid)||p[0]<0||p[1]<p[0])return [];
    const a=p[0]/7,b=(p[1]-p[0])/23;
    return [{label:t,a,b,rate:ratio(b,a),open:{market:t}}];
  }).sort((a,b)=>b.b-a.b);
  const cols=[['a','D1–7'],['b','D8–30'],['rate','Ratio','times']];
  return compact([table('launch','Daily volume after listing','First seen',[['n','Mature','label'],...cols],summary.reverse()),
    table('contracts','Daily volume by new listing','Market',cols,contracts)]);
}

// Two-factor allocation using the average of the two possible calculation orders.
// New or emptied bands have no observable rate change. Count them entirely as mix.
export function mixEffect(previous,current,age=0){
  const validRow=r=>Number.isInteger(r.n)&&r.n>=0&&(r.n===0||
    (Number.isInteger(r.active?.[age])&&r.active[age]>=0&&r.active[age]<=r.n));
  if(!previous?.length||current?.length!==previous.length||![previous,current].every(a=>
      a.every(validRow)&&new Set(a.map(r=>r.label)).size===a.length))return null;
  const n0=total(previous.map(r=>r.n)),n1=total(current.map(r=>r.n));
  if(!n0||!n1)return null;
  const rows=[];
  for(const next of current){
    const prior=previous.find(g=>g.label===next.label);
    if(!prior)return null;
    if(!prior.n&&!next.n)continue;
    const a=ratio(prior.active?.[age],prior.n),b=ratio(next.active?.[age],next.n);
    const x=prior.n/n0,y=next.n/n1,u=a??b,v=b??a;
    const mix=(y-x)*(v+u)/2,rate=(v-u)*(y+x)/2;
    rows.push({label:next.label,a,b,mix,rate,net:mix+rate});
  }
  return {rows,...Object.fromEntries(['mix','rate','net'].map(k=>[k,total(rows.map(r=>r[k]))]))};
}

function retention(lv,c,file){
  if(!file?.weeks)return [];
  const tier=c.cfg?.tier||'balance';
  const group={balance:'Collateral',frequency:'Days traded',spend:'28D implied'}[tier];
  const base=lv.v==='fixedAge'?c.cfg.baseline.replace(/^(....)(..)(..)$/, '$1-$2-$3'):shift(lv.key,-7);
  const age=(dayNum(lv.key)-dayNum(base))/7-1;
  const weeks=new Map(file.weeks.map(w=>[w.end,w[tier]]));
  const compare=d=>mixEffect(weeks.get(shift(d,-7)),weeks.get(d),age);
  const stats=compare(base);
  if(!stats)return [];
  const short=label=>label.replace('–<','–').replace(/^≥(.+)$/, '$1+');
  const band=lv.detail?weeks.get(base).find((r,i)=>tier+i===lv.detail)?.label:null;
  const options=segmentOptions({},{tier}).options;
  const selected=band?[short(band)]:!c.cfg?.segment?[]:
    options.length===7&&options[6].v===c.cfg.segment?options.slice(0,2).map(o=>o.label):
    options.filter(o=>o.v===c.cfg.segment).map(o=>o.label);
  const title=lv.v==='fixedAge'?'All traders, W'+(age+1)+' vs prior cohort':'All traders, weekly retention change';
  const dates=Array.from({length:12},(_,i)=>shift(base,7*(i-11)));
  const items=dates.map(compare),focus=stats.rows.map(r=>({...r,self:selected.includes(short(r.label))}));
  const ending=dates.map(d=>shift(d,7*(age+1)));
  const selectedRates=dates.map(d=>{
    const groups=weeks.get(d)?.filter(r=>selected.includes(short(r.label)));
    if(!groups?.length||groups.length!==selected.length)return null;
    const sum=f=>total(groups.map(f));
    return {n:sum(r=>r.n),base:sum(r=>r.base),back:sum(r=>r.active[age]),earned:sum(r=>r.revenue[age])};
  });
  const focused=selectedRates.at(-1),prior=selectedRates.at(-2);
  const selection=focused&&prior?cells('selected',lv.v==='fixedAge'?'Selected tier at W'+(age+1):'Selected tier, weekly returns',
    fmtDay(shift(lv.key,-7)),fmtDay(lv.key),[
      ['Starting traders','count',prior.n,focused.n],
      ['Returned','count',prior.back,focused.back],
      ['Trader retention','pct',ratio(prior.back,prior.n),ratio(focused.back,focused.n)],
      ['Implied revenue retained','pct',ratio(prior.earned,prior.base),ratio(focused.earned,focused.base)],
      ['Per returner','usd',ratio(prior.earned,prior.back),ratio(focused.earned,focused.back)] ]):null;
  return compact([
    selection,selection?chart('selected-trend','Selected tier, implied revenue per trader',ending,'usd',
      [['Starting group',selectedRates.map(r=>ratio(r?.base,r?.n))],['Returners',selectedRates.map(r=>ratio(r?.earned,r?.back))]]):null,
    bars('mix',title,[['Trader mix',stats.mix],['Return rates',stats.rate],['Total',stats.net]],'pp'),
    chart('mixtrend','Change by driver, percentage points',ending,'pp',
      [['Trader mix',items.map(x=>x?.mix??null)],['Return rates',items.map(x=>x?.rate??null)]]),
    table('mixrows','Contribution to total change',group,[['mix','Mix','pp'],['rate','Rate','pp'],['net','Total','pp']],focus),
    table('back','Trader retention by group',group,[['a',fmtDay(shift(lv.key,-7)),'pct'],['b',fmtDay(lv.key),'pct']],focus)
  ]);
}
function vintages(lv,f,r){
  const week=+lv.detail.slice(1),j=week-1;
  if(!f?.cohorts||j<0)return [];
  // Daily files can cross a release while the page is open. Never mix denominators.
  const matched=f.as_of&&f.through&&f.as_of===r?.as_of&&f.through===r.through?r.cohorts:[];
  const rows=f.cohorts.flatMap(g=>{
    const paid=matched?.find(x=>x.month===g.month),n=g.eligible[j],k=g.returned[j];
    if(!n||!valid(k))return [];
    return [{label:fmtMonth(g.month),self:g.month===lv.key.slice(0,7),n,back:ratio(k,n),
      days:ratio(g.days[j],k),partial:n<g.size,rev:ratio(paid?.revenue[j],n),est:!!paid?.estimated?.[j]}];
  }).reverse();
  const notes=rows.map(x=>({...x,sub:[x.partial?'Partial':'',x.est?'Est. revenue':''].filter(Boolean).join(', ')}));
  return compact([table('age','W'+week+' engagement','First traded',[['n','Eligible','count'],['back','Back','pct'],['days','Days','daysAvg']],notes),
    table('age-rev','W'+week+' implied revenue per eligible trader','First traded',[['rev','USD']],notes)]);
}
function capital(f,ledger,end){
  if(!f?.as_of||!ledger?.daily||ledger.as_of!==f.as_of||ledger.ledgerThrough!==f.dates.at(-1))return [];
  const byDay=new Map(ledger.daily.map(r=>[r.day,r])),idx=new Map(f.dates.map((d,i)=>[d,i]));
  const value=(d,k)=>f[k]?.[idx.get(d)];
  const read=(end,n)=>{
    const before=byDay.get(shift(end,-n)),last=byDay.get(end);
    if(!before||!last||!days(end,n).every(d=>valid(byDay.get(d)?.balance)&&Math.abs(byDay.get(d).balance-value(d,'pool_balance'))<.02))return null;
    const [incoming,outgoing,first,existing]=['deposits','withdrawals','net_new','net_returning'].map(k=>total(hist(end,n,d=>value(d,k))));
    if(![incoming,outgoing,first,existing,before.balance].every(valid))return null;
    const net=incoming-outgoing,delta=last.balance-before.balance;
    if(Math.abs(net-first-existing)>.02*n)return null;
    return {label:n+'D',net,first,existing,delta,other:delta-net};
  };
  const periods=[7,28,90].map(n=>read(end,n)).filter(Boolean),now=byDay.get(end),prior=byDay.get(shift(end,-28));
  const ranks=ledger.ranks;
  const distribution=r=>[r.amounts[0],r.amounts[1]-r.amounts[0],r.amounts[2]-r.amounts[1],r.balance-r.amounts[2]];
  const pair=ranks?.join()==='10,100,1000'&&[now,prior].every(r=>r?.amounts?.length===3&&r.amounts.every(valid)&&valid(r.balance));
  const bands=pair?['Top 10','11–100','101–1,000','Remaining'].map((label,i)=>{
    const a=distribution(prior)[i],b=distribution(now)[i];return {label,a,b,d:b-a};
  }):[];
  const trail=days(end,56),moves=trail.map(d=>read(d,7));
  return compact([table('cash','Pool balance reconciliation','Period',[['net','Net flows','chg'],['other','Other','chg'],['delta','Change','chg']],periods),
    table('segments','Net deposits by funding history','Period',[['first','New','chg'],['existing','Existing','chg'],['net','Total','chg']],periods),
    chart('balances','Rolling 7D balance changes',trail,'usd',[['Net flows',moves.map(x=>x?.net??null)],['Other',moves.map(x=>x?.other??null)]]),
    table('ranks','USDC by balance rank','Rank',[['a',fmtDay(shift(end,-28))],['b',fmtDay(end)],['d','Change','chg']],bands)]);
}
function accounts(f,rev,key){
  const m=f?.monthly,month=key.slice(0,7),i=m?.months.indexOf(month);
  if(!(i>=0))return [];
  const at=k=>m[k]?.[i];
  const lines=(k,title,u,series)=>chart(k,title,m.months.slice(0,i+1).map(v=>({key:v+'-01',label:fmtMonth(v),tick:fmtMonth(v)})),u,
    series.map(([label,f])=>[label,m.months.slice(0,i+1).map((v,j)=>f(j))]));
  const k=rev?'revenue':'volume',n=rev?'accounts':'active_30d',out=[];
  const rows=[];
  for(const gap of [1,3,6,12]){
    const j=i-gap;
    if(j<0||m.months[j]!==new Date(Date.UTC(+month.slice(0,4),+month.slice(5,7)-1-gap,1)).toISOString().slice(0,7))continue;
    const change=bridge({omni:at(k),peers:at(n)},{omni:m[k][j],peers:m[n][j]});
    if(change&&at(n)>0)rows.push({label:gap+'M',...change});
  }
  out.push(table('drivers',rev?'Implied revenue change':'Volume change','Period',[['peers',rev?'Payers':'Accounts','chg'],['relative',rev?'Per payer':'Per active','chg'],['net','Total','chg']],rows));
  if(rev){
    const age=[['First month','age_0'],['1–2 months','age_1_2'],['3–5 months','age_3_5'],['6–11 months','age_6_11'],['12+ months','age_12']];
    out.push(lines('breadth','Share of payers generating half of revenue','pct',[['Payers',j=>ratio(m.half[j],m.accounts[j])]]),
      lines('ratio','Mean payment / median payment','times',[['Multiple',j=>ratio(m.per_account[j],m.median[j])]]),
      table('fundingage','Funded accounts’ implied revenue by age','Age',[[ 'a',i?fmtMonth(m.months[i-1]):'Prior','pct'],['b',fmtMonth(month),'pct'],['d','Change','pp']],
        age.map(([label,k])=>({label,a:m[k][i-1],b:at(k),d:diff(at(k),m[k][i-1])}))));
  }else{
    const ranks=m.months.slice(0,i+1).map((v,j)=>{
      const end=new Date(Date.UTC(+v.slice(0,4),+v.slice(5,7),0)).toISOString().slice(0,10);
      const t=f.dates.indexOf(end),cnt=f.traded_30d[t],a=f.active_30d[t];
      return {label:fmtMonth(v),a,cnt,base:ratio(m.volume[j],+end.slice(8)),self:v===month};
    });
    out.push(lines('breadth','Accounts at month-end, trailing 30D','count',[['Any USDC activity',j=>ranks[j].a],['Traded',j=>ranks[j].cnt]]),
      table('usage','Monthly volume adjusted for calendar days','Month',[['base','Daily average'],['cnt','Traded, 30D','count']],ranks.reverse().slice(0,12)));
  }
  return compact(out);
}

const marketSpec=['Market structure','An effective count of three means concentration equals three equally sized markets. It is the inverse sum of squared shares. Spreads compare markets quoted at both sizes on each day. Coverage is their share of one-sided open interest. Daily changes cover named markets only. Added and absent refer to presence at the two dates. Averages compare adjacent 28-day periods.','Omni market observations'];
const peerSpec=['Market drivers','Peer growth assumes Omni kept pace with the combined peers. Relative change is the remainder. Share includes Omni. Only dates with every venue enter comparisons. Volume uses trailing seven-day totals. Turnover divides daily average volume by average observed open interest. The latest reading can be intraday.','Omni and venue histories'];
const reportSpec=['Profit drivers','The volume effect applies the prior profit rate to the change in daily volume. The remaining effects apply each change in revenue or cost per dollar to the latest daily volume. Each window covers four consecutive reports.','Variational operating reports'];
const tierSpec=['Retention drivers','Changes in overall retention split into the effect of the prior trader mix and changes in each group’s return rate. Each effect holds the other factor at its two-period average. Entry and exit of an entire group count as mix.','Arbitrum settlement activity'];
const migrationSpec=['Tier migration','Origin splits current traders by prior tier, first trade or return after a break. The migration matrix follows last week’s wallets into this week. Tiers use 28 days of implied gross revenue, so adjacent weeks overlap by 21 days. A tier can change when old payments leave the window. Inactive wallets made no recorded trade that week.','Arbitrum and Variational reports'];
export function analysisSpec(id){
  if(id.startsWith('sh.')||id==='mk.peers')return peerSpec;
  if(id==='ov.profit'||id==='ov.olp'||id==='olp.period')return reportSpec;
  if(id==='mk.flow')return ['Listing durability','Daily average volume in the first seven days compared with days 8–30. The comparison requires 30 daily files. A contract absent from a recorded day contributes zero. Listings are grouped by first appearance.','Omni market observations'];
  if(id==='mk.concentration')return ['Market concentration','Top 10 persistence counts markets ranked in the top ten on both dates. The effective count is the inverse sum of squared market shares. All shares use volume attributed to named contracts. Spreads require both quote sizes.','Omni market observations'];
  if(id==='mk.ls')return ['Directional exposure','Each market contributes its long minus short balance to one side. Totals show absolute imbalances before offsetting across markets. They do not measure OLP inventory or hedges. Spreads require quotes at both sizes.','Omni market observations'];
  if(id.startsWith('tf.'))return ['Product mix','Turnover divides daily volume by one-sided closing open interest. Shares compare swaps with all TradFi contracts. Daily volume is omitted where the product split is incomplete.','Omni market observations'];
  if(id.startsWith('mk.')||id==='ov.volume'||id==='ov.oi')return marketSpec;
  if(id==='rt.tiers')return migrationSpec;
  if(id==='rt.activity')return ['Payer mix','New traders and those returning after a break are grouped by implied gross revenue over the 28 days ending that Sunday. Reactivated traders had at least 28 days without a trade.','Arbitrum and Variational reports'];
  if(id==='ac.trader_cohorts')return ['Cohort comparison','Wallets are compared at the same week since their first observed trade. Days are per returning wallet. Implied revenue is per eligible wallet, including those who stopped trading. Partial rows include only wallets old enough. Early estimates assume a 10% Treasury share.','Arbitrum and Variational reports'];
  if(['ac.weekly_retention','rt.trend','rt.compare'].includes(id))return tierSpec;
  if(id==='dp.flows')return ['Capital flows','Other is the change in USDC balances less deposits net of withdrawals. It includes settlements and other transfers and cannot identify trading profit. Pools are ranked independently at each close.','Arbitrum USDC transfers'];
  if(id==='ac.rev_per')return ['Payer economics','The payer effect holds revenue per payer at its previous mean. The remaining change reflects revenue per payer. Age starts at first funding. Age shares exclude accounts without a funding date. Implied revenue divides Treasury collections by the applicable share.','Arbitrum and Variational reports'];
  if(id==='ac.volper')return ['Usage drivers','The account effect holds volume per active account at its prior level. The rest reflects usage per account. Activity includes any USDC movement. Trading counts only wallets with a recorded trade.','Omni and Arbitrum'];
  return null;
}
export function analysisPanels(lv,c,scope,read,baseline,last){
  const id=lv.card;
  const end=lv.to&&lv.to>last?last:lv.to||lv.key;
  const spec=analysisSpec(id);
  if(spec===peerSpec)return competition(read('share_levels'),c.entry.drill[0],end,baseline);
  if(spec===reportSpec){
    const p=read('financials')?.periods;
    return p?reportHistory(p,p.findIndex(x=>x.end===end),id,c.cfg?.unit):[];
  }
  if(id==='rt.tiers'||id==='rt.activity'){
    const file=c.file,i=file.dates.indexOf(lv.key),doc=read('payer-migration');
    if(!doc||i<0)return [];
    if(id==='rt.tiers'){
      const band=c.view?.iso||c.cfg.band;
      const panels=payerMigration(file,i,doc,band),w=migrationWeek(file,i,doc);
      if(!w)return [];
      const rows=TIERS.map((label,k)=>{
        const same=w.counts[k][k],a=w.baseline[k][0],b=file['pay'+k][i];
        const moved=total(w.counts.map((r,j)=>j===k?0:r[k]));
        return {label,a,b,same,moved,newcomers:w.fresh[k],back:w.recent[k]+w.reactivated[k],self:band==='pay'+k};
      });
      return [table('entry','Current traders by origin','28D implied',[['same','Same','count'],['moved','Other tier','count'],
        ['newcomers','New','count'],['back','Back','count'],['b','Total','count']],rows), ...panels];
    }
    const arrival=payerArrivals(file,i,doc),dates=file.dates.slice(Math.max(0,i-11),i+1);
    const weeks=dates.map(d=>payerArrivals(file,file.dates.indexOf(d),doc)[0]?.rows);
    if(!arrival.length)return [];
    return compact([...arrival,chart('reactivation','Reactivated traders by 28D implied revenue',dates,'count',
      [['Under $10',0,1],['$10–$1K',1,3],['$1K+',3,6]].map(([label,a,b])=>[label,weeks.map(rows=>rows?total(rows.slice(a,b).map(r=>r.revived)):null)]))]);
  }
  if(spec===tierSpec){
    const tiers=read('size-cohorts');
    if(c.file?.through&&(c.file.through!==tiers?.through||c.file.as_of!==tiers?.as_of))return [];
    return retention(lv,c,tiers);
  }
  if(id==='ac.trader_cohorts')return vintages(lv,read('first-trade-retention'),read('first-trade-revenue'));
  if(id==='dp.flows')return capital(read('accounts'),read('collateral-depth'),end);
  if(id==='ac.rev_per'||id==='ac.volper')return accounts(c.file,id==='ac.rev_per',lv.key);
  if(id==='mk.flow')return launches(c.file,lv.key);
  const suffix=id.startsWith('tf.')?'tradfi.all':scopeKey(scope);
  const data=read('participation-'+suffix),tradfi=id.startsWith('tf.')?read('tradfi'):null;
  if(!data?.as_of||(c.file?.as_of&&c.file.as_of!==data.as_of)||
      (id.startsWith('tf.')&&tradfi?.as_of!==data.as_of))return [];
  return markets(id,data,end,tradfi);
}
