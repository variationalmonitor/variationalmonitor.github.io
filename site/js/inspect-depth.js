import {h,icon,infoPop} from './ui.js';
import {fmt,fmtDay,fmtSpan,isoDay,dayNum} from './format.js';
import {peek} from './data.js';

const day=(s,n)=>isoDay(dayNum(s)+n);
const names=['Omni','Hyperliquid','Lighter'];
const venues=['omni','hl','lighter'];
const cols=['blue','teal','sky'];
const unitMap={'1k':'$1K','100k':'$100K','1m':'$1M'};
const numeric=Number.isFinite;
const sign=(n)=>fmt(n,'usd',{sign:true});
const val=x=>numeric(x)?x.toFixed(2):'—';
const stat=(a,b)=>h('div',{class:'rd-value'},h('span',{class:'hl-v',text:a}),h('span',{class:'hl-l',text:b}));
const scene=(k,title,render,info,source)=>({k,kind:'migration',title,render,info,source});
function grid(cols,rows,cl=''){
  return h('div',{class:'rd-block '+cl},h('table',{class:'rd-list'},
    h('thead',{},h('tr',{},...cols.map(x=>h('th',{scope:'col',text:x})))),
    h('tbody',{},...rows.map(r=>h('tr',{},...r.map((v,i)=>h(i?'td':'th',i?{}:{scope:'row'},v)))))));
}
function chart(k,title,dates,unit,items,info,source,clock=null) {
 const weekly = clock === null;
 const x=dates.map(s=>({from:weekly?day(s,-6):day(s,-1),to:s,key:s,tick:fmtDay(s),
    label:weekly?fmtSpan(day(s,-6),s):fmtDay(s)+' · '+clock+' UTC slot'}));
 const series=items.filter(([,a])=>a.some(numeric)).map(([label,values,color],i)=>({
    label,values,draw:values,id:'s'+i,lg:'s'+i,mark:'line',gappy:true,breaks:true,path:values.includes(null)?values:null,color
 }));
 if(!series.length||dates.length<2)return null;
 const legend=series.map(s=>({key:'line',label:s.label,color:s.color}));
 return {k,kind:'chart',title,info,source,model:{type:'time',grain:weekly?'wk':'d',unit,x,cat:true,range:'all',stacked:false,pick:false,legend,series}};
}
const retentionSource='Arbitrum and Variational reports';
export function retentionMoves(vm,file,cfg,end,name) {
 if(!Array.isArray(file?.weeks))return [];
 const tier=cfg.segment;
 const dates=Array.from({length:8},(_,i)=>day(end,7*(i-7)));
 const weeks=dates.map(s=>file.weeks.find(w=>w?.end===day(s,-7))?.attribution?.[tier]);
 const r=weeks.at(-1);
 if(!r?.count || !(r.prior > 0) || ![r.back,r.now,r.continuing,r.inactive].every(numeric))return [];
 const first=weeks.findIndex(x=>x?.count>0),past=weeks.slice(first);
 const label=cfg.tier==='balance'?'Collateral at the prior Sunday close.':cfg.tier==='frequency'?'Trading days over the prior 28 days.':'Tiers use implied gross revenue over the prior 28 days.';
 const mode=cfg.tier==='balance'?'collateral':cfg.tier==='frequency'?'activity':'implied revenue';
 vm.when=fmtSpan(day(end,-6),end)+'  /  '+fmt(r.back,'count')+' of '+fmt(r.count,'count')+' wallets';
 vm.title=(vm.title||'').replace('('+name+')','('+(mode==='collateral'?'Collateral ':mode==='activity'?'':'')+name+')');
 const card=scene('rev-bridge','Implied gross revenue retained',()=>h('div',{},
   stat(fmt(r.now/r.prior,'pct'),fmt(r.now,'usd')+' of '+fmt(r.prior,'usd')),
   grid(['Prior traders','Wallets','Change'],[
    ['Traded again',fmt(r.back,'count'),sign(r.continuing)],
    ['Inactive',fmt(r.count-r.back,'count'),sign(r.inactive)]
   ],'rd-revenue')),
   'Compares the same wallets across consecutive weeks. The first row shows the net change among those who traded again. The second removes prior revenue from wallets with no trade this week. '+label,retentionSource);
 const trail=chart('rev-path','Weekly change in implied revenue',dates.slice(first),'usd',[
   ['Traded again',past.map(t=>t?.count?t.continuing:null),'teal'],
   ['Inactive',past.map(t=>t?.count?t.inactive:null),'coral']
 ],'Each point compares a fresh group of prior-week traders with their following week. The two changes sum to the group’s net change in implied gross revenue. '+label,retentionSource);
 return [card,trail].filter(Boolean);
}

export function executionKeys(c) {
 const row=c?.view, snap=c?.file?.snapshot;
 if(!row||!Array.isArray(snap?.rows))return [];
 if(row.type==='dots')return row.execution?row.cats:[];
 if (row.type !== 'quote-snapshot') return [];
 const dots=new Set([...c.el.querySelectorAll('.q-dot')].map(b=>b.dataset.market));
 return snap.rows.filter(x=>dots.has(x.id)).map(x=>x.id);
}
export function executionLevel(c,ticker) {
 const snap = c?.file?.snapshot;
 if (!snap?.boundary || !/^[A-Za-z0-9_.-]{1,64}-(?:PERP|SWAP)$/.test(ticker) ||
     !executionKeys(c).includes(ticker)) return null;
 return {v:'execution',card:'ex.venue',key:c.file.snapshot.boundary.slice(0,10),detail:ticker};
}
const src='Omni, Hyperliquid and Lighter';
export function execution(vm,lv,c) {
 const net=c.view?.type==='dots'&&String(c.cfg.fees)==='0';
 const folder=net?'ex-depth-net':'ex-depth',fees=net?'Costs exclude taker fees.':'Costs include taker fees.';
 const summary=peek(folder+'/summary'),history=peek(folder+'/history');
 const lookup=doc=>Array.isArray(doc?.rows)?doc.rows.find(x=>x?.id===lv.detail):null;
 const m=lookup(summary),hrow=lookup(history);
 const size=c.view?.type==='dots'?c.cfg.size:c.st.quoteSize||'100k';
 const amount={'1k':1000,'100k':100000,'1m':1000000}[size];
 const snap=c.file.snapshot.boundary;
 const clock=snap.slice(11,16);
 const slotClock=clock.slice(0,3)+(Number(clock.slice(3))<30?'00':'30');
 const section=m?.sizes?.[size];
 vm.mark=null;vm.own=null;vm.title=lv.detail+'  /  '+unitMap[size];
 vm.when='7 days to '+fmtDay(snap)+', '+clock+' UTC'+(net?' / Fees excluded':'');
 vm.needs=[folder+'/summary',folder+'/history'];
 if(!section || summary.as_of!==snap || summary.slots!==336 || !amount || !venues.every(k=>section[k])) {
   vm.sections=[scene('ex-empty','Execution history',()=>h('div',{class:'ins-when',text:summary===undefined?'Loading…':summary===null?'Breakdown unavailable':'No matching observations'}))];return vm;
 }
 const figures=venues.map(k=>section[k]);
 const quote=a=>a?.observed_n && numeric(a.quoted_n) && numeric(a.quoted_pct)? h('div',{class:'rd-quote',title:a.quoted_n+' of 336 half-hour slots'},
    h('span',{text:a.quoted_n===336?'100%':a.quoted_n===0?'0%':a.quoted_pct.toFixed(1)+'%'}),
    h('span',{class:'rd-track'},h('i',{style:{width:a.quoted_pct+'%'}}))):'—';
 const costCard=scene('ex-prices','Round-trip cost, bps',()=>grid(['Venue','Median','95th pct.','Quoted'],
   figures.map((a,i)=>[names[i],val(a.median),val(a.p95),quote(a)]),'rd-venues'),
   fees+' The 95th percentile is the cost at or below which 95% of estimates fell. Quoted shows the share of 336 half-hour slots with a two-sided quote at this size. Costs need eight observations and, when included, verified fees. Closed hours and missing data can reduce coverage. Coarse order books may overstate costs. Actual fills can differ.',src);
 const hdata=history?.as_of===snap && Array.isArray(history.day_ends) && history.day_ends.at(-1)===snap && Array.isArray(history.days) && history.days.length===7
   ? hrow?.sizes?.[size] : null;
 const series=hdata && venues.every(k=>Array.isArray(hdata[k]) && hdata[k].length===7)?chart('ex-trend','Daily median cost',history.days,'bps',venues.map((k,j)=>[names[j],hdata[k].map(z=>z?.n>=8?z.median:null),cols[j]]),
   'Each day covers 48 half-hour slots, ending with the '+slotClock+' UTC slot. A late reading counts once in its scheduled slot. Daily medians require eight quotes per venue. '+fees,src,slotClock):null;
 function cash(bps) {
   if(!numeric(bps))return '—';
   const v=Math.abs(bps)*amount/10000;
   return (v<0.005?'':bps>0?'−':'+')+'$'+v.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
 }
 const carryCard=scene('ex-hold','Estimated 24h carry',()=>grid(['Venue','Long','Short'],
     venues.map((k,i)=>[names[i],cash(m.carry?.[k]?.long),cash(m.carry?.[k]?.short)]),'rd-carry'),
   'Negative amounts are payments. Positive amounts are receipts. Assumes the latest published annual rate stays constant for 24 hours on the selected position. Perpetuals use 365 days and swap financing uses 360. Excludes trading costs and weekend adjustments.',src);
 const matches=venues.slice(1).map(k=>section.matched?.[k]);
 const paired=matches.some(a=>a?.n>0)?scene('ex-pairs','Matched round-trip cost, bps',()=>h('div',{},
  ...matches.flatMap((a,j)=>a?.n?[grid([fmt(a.n,'count')+' quotes','Omni',names[j+1]],[
   ['Median',val(a.omni_median),val(a.peer_median)],
   ['95th pct.',val(a.omni_p95),val(a.peer_p95)]
  ],'rd-pairs')]:[])),
  'Pairs quotes from Omni and each peer within 45 seconds. Each median and percentile uses the same matched observations for both venues. Proxy contracts are excluded. At least eight matched quotes are needed. '+fees,src):null;
 vm.sections=[costCard,series,paired,carryCard].filter(Boolean);
 return vm;
}
export function addMethod(el,s) {
 const title=el.querySelector('.card-t');
 title?.querySelector('.rd-info')?.remove();
 if(!title||!s.info)return;
 const btn=h('button',{type:'button',class:'icon-btn info rd-info','aria-label':'About '+s.title,onclick:()=>infoPop(btn,s.info,[['Source',s.source]])},icon('info'));
 title.append(btn);
}
