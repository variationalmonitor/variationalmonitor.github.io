import {h,icon,openPop,closePop,menu,download,toast,copyText} from './ui.js';

const baseVenues=['Omni','Hyperliquid','Lighter'];
const kinds={crypto:['Crypto','blue'],equity:['Stocks','amber'],etf:['ETFs','sand'],index:['Indices','teal'],commodity:['Commodities','sky'],fx:['FX','coral'],pre_ipo:['Pre-IPO','grey-2']};
const buckets={all:'All',crypto:'Crypto',tradfi:'TradFi'};
const views={dist:'Snapshot',market:'By market'};
export const binanceCredit='Source: Binance USDⓈ-M live order books, adapted into cost estimates.';
const sizes={'100k':'$100K','1m':'$1M'};
const missingSample={asof:null,venues:baseVenues,rows:[]};
// Public readers independently enforce the same reviewed identity catalogue as pipeline/cex.py.
const binanceCrypto=new Set(`1000FLOKI 1000PEPE AAVE ADA AERO ALGO ARB AVAX BCH BNB BTC CASHCAT CC DOGE DOT DRV EIGEN ENA ETC
ETH ETHFI FARTCOIN FIL HYPE INIT LINK LTC MNT MON NEAR NOT ONDO PONS QNT RIVER RUNE SOL STRK SUI
TAO TIA TRUMP TRX UNI USELESS VIRTUAL VVV WLD WLFI XMR XPL XRP ZEC ZRO`.split(/\s+/));
const binanceTradFi=new Set(`AAPL AMD AMZN ANT ARM ASML AVGO BABA BBX BE BMNR BOT CBRS CIEN COIN CRCL CRWD CRWV DELL DKNG
DRAM EBAY EWT EWY GLW GME GOOGL HOOD IBM INTC IONQ IREN IWM LITE LLY META MRNA MRVL MSFT MSTR MU
NBIS NFLX NOW NVDA ORCL PLTR QQQ RIVN RKLB SNDK SOFI SOXL STRC TER TSLA TSM TTWO US500 WEN XAG
XAU XBI XLE XPD XPT ZM`.split(/\s+/));
export function binanceIdentity(id,group){
 if(group==='swap'&&(id==='EURUSD-SWAP'||id==='GBPUSD-SWAP'))return {symbol:id.slice(0,-5)+'USDC',unit:'USDC',fee:4};
 if(typeof id!=='string'||!id.endsWith('-PERP'))return null;
 const ticker=id.slice(0,-5);
 if(group==='crypto'&&binanceCrypto.has(ticker))return {symbol:ticker+'USDT',unit:'USDT',fee:5};
 if(group==='tradfi_perp'&&binanceTradFi.has(ticker))return {symbol:(ticker==='US500'?'SPY':ticker)+'USDT',unit:'USDT',fee:4};
 return null;
}
const exactBinanceTime=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)&&
 Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
const exactUtc=value=>{
 const match=typeof value==='string'&&/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/.exec(value);
 return !!match&&exactBinanceTime(match[1]+'.'+(match[2]||'').padEnd(3,'0').slice(0,3)+'Z');
};
export function binanceFeeLabels(points){
 return ['crypto','tradfi'].flatMap(group=>{
   const rates=[...new Set(points.filter(p=>(p.group==='crypto'?'crypto':'tradfi')===group&&Number.isFinite(p.fee)).map(p=>p.fee))].sort((a,b)=>a-b);
   return rates.length?[rates.join(', ')+' bps '+(group==='crypto'?'crypto':'TradFi')]:[];
 });
}
const fmt=n=>n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const fmtTick=n=>n>=1000?(n/1000)+'K':String(n);
const day=t=>new Intl.DateTimeFormat('en-GB',{day:'numeric',month:'short',timeZone:'UTC'}).format(new Date(t));
const term=r=>r.group==='crypto'?'crypto':r.kind;
const match=(r,g)=>g==='all'||(g==='tradfi'?r.group!=='crypto':r.group===g);
const ink=k=>'var(--s-'+kinds[k][1]+')';
const sorter=new Intl.Collator('en',{numeric:true});
const iconBtn=(cls,i,label,go)=>h('button',{class:'icon-btn '+cls,type:'button','aria-label':label,title:label,onclick:e=>go(e.currentTarget)},icon(i));
/** The compiler publishes only aggregate estimates. Treat an absent or malformed quote as missing. */
export function readSnapshot(raw, expectedBoundary=null){
 if(!raw||!Array.isArray(raw.rows)||typeof raw.asof!=='string'||!Number.isFinite(Date.parse(raw.asof)))return missingSample;
 if(expectedBoundary&&raw.boundary!==expectedBoundary)return missingSample;
 const boundary=Date.parse(raw.boundary??raw.asof);
 if(!Number.isFinite(boundary))return missingSample;
 const offered=raw.venues??baseVenues;
 if(!Array.isArray(offered)||!baseVenues.every((name,i)=>offered[i]===name))return missingSample;
 const complete=exactUtc(raw.boundary)&&exactUtc(raw.asof)&&Date.parse(raw.asof)-boundary>=-90000&&Date.parse(raw.asof)-boundary<=120000;
 const venues=complete&&offered.length===4&&offered[3]==='Binance'?offered:baseVenues;
 const seen=new Set(),rows=[];
 const quote=(v,i,r)=>{
   if(!v||typeof v!=='object'||!Number.isFinite(v.bps)||v.bps<=0||v.bps>20000||!Number.isFinite(v.fee)||v.fee<0||v.fee>20||v.bps<v.fee*2||
      typeof v.symbol!=='string'||!/^[A-Za-z0-9_.:/-]{1,48}$/.test(v.symbol)||typeof v.at!=='string'||!Number.isFinite(Date.parse(v.at)))return null;
   const offset=Date.parse(v.at)-boundary;
   if(offset< -90000||offset>120000)return null;
   if(i===3){
     const identity=binanceIdentity(r.id,r.group);
     if(!identity||!raw.boundary||!exactBinanceTime(v.at)||Date.parse(v.at)>Date.parse(raw.asof)||
       v.symbol!==identity.symbol||v.unit!==identity.unit||v.fee!==identity.fee||v.bps<=2*v.fee||
       v.feeAssumed!==true||v.coarse!==false||typeof v.split!=='boolean')return null;
   }else if(v.unit!=='USD')return null;
   return {bps:v.bps,fee:v.fee,symbol:v.symbol,at:v.at,unit:v.unit,coarse:!!v.coarse,split:i===3&&v.split===true,feeAssumed:i===3&&v.feeAssumed===true,
     matched:v.matched===true,roundingBps:Number.isFinite(v.roundingBps)&&v.roundingBps>=0?v.roundingBps:0};
 };
 for(const r of raw.rows){
   if(!r||typeof r.id!=='string'||!/^[A-Z0-9.-]{1,32}$/.test(r.id)||seen.has(r.id)||!['crypto','tradfi_perp','swap'].includes(r.group)||
      !(r.group==='crypto'?['crypto_majors','other_crypto']:['equity','etf','index','commodity','fx','pre_ipo']).includes(r.kind)||
      !Array.isArray(r['100k'])||r['100k'].length<3||!Array.isArray(r['1m'])||r['1m'].length<3)continue;
   seen.add(r.id);
   const cells=size=>{
     const incoming=r[size];
     const result=baseVenues.map((_,i)=>quote(incoming[i],i,r));
     if(venues.length===4){
       const other=incoming.length===4?quote(incoming[3],3,r):null;
       if(other)other.matched=other.matched&&!!result[0]&&Math.abs(Date.parse(other.at)-Date.parse(result[0].at))<=45000;
       result.push(other);
     }
     return result;
   };
   rows.push({id:r.id,group:r.group,kind:r.kind,'100k':cells('100k'),'1m':cells('1m')});
 }
 if(venues.length===4&&!rows.some(r=>r['100k'][3]||r['1m'][3])){
   for(const r of rows){r['100k'].pop();r['1m'].pop();}
   return {asof:raw.asof,venues:baseVenues,rows};
 }
 return {asof:raw.asof,venues:[...venues],rows};
}
function control(key,label,list,selected,set){
 const ctl=h('button',{class:'ctl',type:'button','aria-label':label+' '+list[selected],'data-pick':key,'aria-expanded':'false','aria-haspopup':'menu'},h('span',{class:'ctl-k',text:label}),' ',h('span',{class:'ctl-v',text:list[selected]}),icon('chev'));
 ctl.onclick=()=>menu(ctl,Object.entries(list).map(([value,title])=>({value,label:title,kind:'radio',checked:value===selected})),x=>set(x.value),{align:'right'});
 return ctl;
}
function arrange(rows,s,venues){
 // A shared contract mapped to both an Omni swap and an Omni perpetual is one dot per venue.
 const series=venues.map((name,i)=>{
  const map=new Map();
  for(const row of rows){
   const v=row[s][i];if(!v)continue;
   const symbol=v.symbol;
   let pt=map.get(symbol);
   if(!pt){pt={row,venue:i,v,ids:[],kind:term(row)};map.set(symbol,pt)}
   pt.ids.push(row.id);
   if(Date.parse(v.at)>Date.parse(pt.v.at))Object.assign(pt,{row,v,kind:term(row)});
  }
  const marks=[...map.values()].sort((a,b)=>a.v.bps-b.v.bps||sorter.compare(a.row.id,b.row.id));
  return {name,i,marks};
 });
 return series;
}
// Probe signatures describe the figures each available selection displays, without mutating the card.
export function quoteProbe(rawSnapshot,st={}){
 const sample=readSnapshot(rawSnapshot);
 const scope=Object.hasOwn(buckets,st.quoteGroup)?st.quoteGroup:'all';
 const size=Object.hasOwn(sizes,st.quoteSize)?st.quoteSize:'100k';
 const values=(g,s)=>{
   const rows=sample.rows.filter(r=>match(r,g));
   return JSON.stringify(arrange(rows,s,sample.venues).map(b=>[b.name,b.marks.map(p=>[p.v.symbol,p.v.bps])]));
 };
 return [
   {key:'quoteGroup',label:'Markets',options:Object.entries(buckets).map(([v,label])=>({v,label,sig:values(v,size)}))},
   {key:'quoteSize',label:'Size',options:Object.entries(sizes).map(([v,label])=>({v,label,sig:values(scope,v)}))},
 ];
}
function span(points){
 const times=points.map(p=>p.v.at).sort((a,b)=>Date.parse(a)-Date.parse(b)),lo=times[0],hi=times.at(-1);
 if(!lo)return 'No quotes';
 const a=lo.slice(11,16),b=hi.slice(11,16);
 return day(lo)+' '+a+(day(lo)!==day(hi)?' – '+day(hi)+' '+b:a===b?'':'–'+b)+' UTC';
}
function scaleFor(points,w,small){
 const vals=points.map(p=>p.v.bps),first=Math.min(...vals),last=Math.max(...vals);
 const stops=[];
 for(let p=-5;p<=5;p++)for(const d of [1,2,5])stops.push(+(d*10**p).toPrecision(6));
 const lo=stops.filter(n=>n<=first).at(-1)||first;
 let hi=stops.find(n=>n>=last)||last;
 if(hi<=lo)hi=lo*2;
 const pad=small?6:8,x=v=>pad+Math.log(v/lo)/Math.log(hi/lo)*(w-2*pad);
 const ticks=[];
 for(const n of stops.filter(n=>n>=lo&&n<=hi)){
    const tx=x(n),dist=small?32:45;
    if(ticks.length&&tx-ticks.at(-1).x<dist&&n!==hi)continue;
    if(n!==hi&&x(hi)-tx<dist)continue;
    ticks.push({n,x:tx});
 }
 return {x,ticks};
}
function pack(marks,step,scale){
 // Only move dots vertically. A mark's x coordinate always represents its actual cost.
 const layer=[],tangents=[];
 let low=0,high=0;
 for(const m of marks){
   const x=scale.x(m.v.bps);
   while(tangents.length&&x-tangents[0].x>=step)tangents.shift();
   const spans=tangents.map(p=>{const d=Math.sqrt(Math.max(0,step*step-(x-p.x)**2));return [p.y-d,p.y+d]}).sort((a,b)=>a[0]-b[0]);
   let above=0,below=0;
   for(const [a,b] of spans)if(above>=a&&above<b)above=b;
   for(const [a,b] of spans.reverse())if(below<=b&&below>a)below=a;
   const y=above+below>0?below:above;
   low=Math.min(low,y);high=Math.max(high,y);
   const p={...m,x,y};
   layer.push(p);tangents.push(p);
 }
 const center=(low+high)/2;
 for(const p of layer)p.y-=center;
 return {layer,height:high-low+step};
}
function geometry(series,width,small){
 const points=series.flatMap(b=>b.marks);
 const scale=scaleFor(points,width,small);
 const out=[];
 let step=small?7.7:10.3;
 const want=small?92:89;
 for(;step>=(small?4.8:6.3);step-=.25){
  out.length=0;
  for(const band of series)out.push(pack(band.marks,step,scale));
  const sum=out.reduce((n,x)=>n+Math.max(x.height+13,small?53:65),0);
  if(sum<=want*series.length)break;
 }
 const minH=small?55:Math.max(65,Math.min(width*.085,83));
 const bands=series.map((b,i)=>({...b,marks:out[i].layer,height:Math.ceil(Math.max(minH,out[i].height+16))}));
 return {bands,ticks:scale.ticks,diam:Math.max(3.9,step-(small?1.15:1.55))};
}

// Own the presentation of the current quote block on the native execution Card. The native By market models continue
// through Card.update and have their own state. One panel owns the snapshot DOM and listeners for that Card's lifetime.
export class QuotedPanel {
 constructor(card){
 const host=card.el,actions=card.ctlEl,info=card.infoBtn;
 const title='Quoted round-trip cost';
 let sample=missingSample,venues=baseVenues,scope='all',size='100k',mode='dist',locked=null,active=null,drawn=null;
 const plot=h('div',{class:'q-plot',role:'group','aria-label':'Round-trip costs by venue, in basis points'});
 const legend=h('div',{class:'legend'});
 const body=card.bodyEl;
 const tip=h('div',{class:'tip q-tip',role:'tooltip',hidden:true});
 const abort=new AbortController();
 const isLive=()=>!card.dead;
 const closeOwnPop=()=>{if(info.getAttribute('aria-expanded')==='true'||actions.querySelector('[aria-expanded="true"]'))closePop()};
 const detach=()=>{
   closeOwnPop();clear();tip.remove();plot.remove();legend.remove();
   host.classList.remove('quote-snapshot');
 };
 this.update=file=>{
   closeOwnPop();
   mode=card.st.quoteView==='market'||card.st.quoteView==='history'?'market':'dist';
   if(mode==='market'){detach();return false;}
   scope=Object.hasOwn(buckets,card.st.quoteGroup)?card.st.quoteGroup:'all';
   size=Object.hasOwn(sizes,card.st.quoteSize)?card.st.quoteSize:'100k';
   card.st.quoteView=mode;card.st.quoteGroup=scope;card.st.quoteSize=size;
   sample=readSnapshot(file?.snapshot,card.app.meta?.data_as_of);venues=sample.venues;
   if(!host.classList.contains('quote-snapshot')){
     card.dropCharts();host.append(tip);
     host.classList.add('quote-snapshot');
   }
   if(body.firstElementChild!==plot)body.replaceChildren(plot,legend);
   host.classList.remove('is-empty','is-stat','lg-held');host.classList.add('is-fit');host.hidden=false;
   card.setTitle(title);info.setAttribute('aria-label','About: '+title);
   card.legendEl.replaceChildren();card.legendEl.hidden=true;card.hlEl.replaceChildren();card.hlEl.hidden=true;card.headline=null;card.drawn=null;card.view=null;
   body.hidden=false;
   rebuild();
   return true;
 };
 this.openInfo=()=>{if(mode==='market')return false;explain(info);return true;};
 this.marketControl=()=>control('view','View',views,'market',swapMode);
 this.dispose=()=>{abort.abort();resize.disconnect();detach()};
 let allRows=[],series=[],flat=[],categories=[],onKeys=[];
 const groupData=()=>{
   allRows=sample.rows.filter(r=>match(r,scope));
   series=arrange(allRows,size,venues);
   flat=series.flatMap(s=>s.marks);
   categories=Object.keys(kinds).filter(k=>flat.some(p=>p.kind===k));
 };
 function explain(el){
   clear();
   const common=allRows.filter(r=>r[size].every(v=>v&&v.matched!==false)&&Math.max(...r[size].map(c=>Date.parse(c.at)))-Math.min(...r[size].map(c=>Date.parse(c.at)))<=45000).length;
   const hasBinance=flat.some(p=>p.venue===3);
   const assumed=binanceFeeLabels(flat.filter(p=>p.venue===3&&p.v.feeAssumed).map(p=>({group:p.row.group,fee:p.v.fee})));
   const split=hasBinance&&flat.some(p=>p.venue===3&&p.v.split);
   const text=[
     'Each dot is one contract. The horizontal scale is logarithmic. Lower costs sit further left.',
     'Costs include taker fees on both sides and exclude funding. A missing dot means no usable quote at that size.',
     'Markets include the comparison sample, all Omni swaps and other markets with a $1M quote. TradFi includes swaps and perpetuals.',
     flat.some(p=>p.v.coarse)?'Grouped Hyperliquid prices can overstate cost.':'',
     allRows.some(r=>r.group==='swap')?'Swaps and perpetuals can differ in reference price and roll date.':'',
     hasBinance?'Binance uses nominal USDT or USDC, without currency conversion. Order sizes round up to the next lot, within 1% of target.':'',
     split?'Large orders may require splitting. Costs assume quoted depth stays available.':''
   ];
   const meta=[['Sample',span(flat)],['Overlap',common+' of '+allRows.length+' markets matched across all '+venues.length+' venues within 45s'],
     ['Source','Omni quotes, Hyperliquid and Lighter order books'+(hasBinance?', Binance USDⓈ-M live order books':'')],
     assumed.length?['Binance fees','Illustrative regular tier per side, '+assumed.join(', ')]:null,['Details','Open ⋯ for costs, fees and times.']];
   const paragraphs=text.filter(Boolean).map(p=>h('p',{text:p}));
   const rows=meta.filter(m=>m&&m[1]).map(([k,v])=>h('div',{class:'pop-meta-r'},h('span',{class:'pop-meta-k',text:k}),h('span',{text:v})));
   if(openPop(el,h('div',{class:'pop pop-info',role:'tooltip',id:'pop-info'},paragraphs,h('div',{class:'pop-meta'},rows)),{align:'side'}))el.setAttribute('aria-describedby','pop-info');
 }
 const rebuild=()=>{
  clear();groupData();
  const newCtl=(key,label,list,v)=>control(key,label,list,v,x=>{
    const patch=key==='scope'?{quoteGroup:x,group:x}:{quoteSize:x,size:x};
    card.set(patch).then(()=>{if(isLive())actions.querySelector('[data-pick="'+key+'"]')?.focus({preventScroll:true})});
  });
  actions.replaceChildren(control('view','View',views,mode,swapMode),newCtl('scope','Markets',buckets,scope),newCtl('size','Size',sizes,size),iconBtn('cam','camera','Download PNG',save),iconBtn('more','more','More chart options',more));
  draw();
 };
 function swapMode(next){
   if(next===mode)return;
   const patch={quoteView:next,iso:null};
   if(next==='market'){
     patch.group=scope;
     if(!card.st.size)patch.size=size;
   }else if(mode==='market'){
     if(Object.hasOwn(buckets,card.st.group))patch.quoteGroup=card.st.group;
     if(Object.hasOwn(sizes,card.st.size))patch.quoteSize=card.st.size;
   }
   card.set(patch).then(()=>{if(isLive())actions.querySelector('[data-pick=view]')?.focus({preventScroll:true})});
 }
 function reportOf(row){
   return row[size].map((v,i)=>v?{venue:venues[i],v}:null);
 }
 function more(el){
   clear();
   menu(el,[{value:'detail',label:'Quote details'},{value:'export',label:'Download PNG'},{value:'link',label:'Copy link'}],it=>{if(it.value==='export')save();else if(it.value==='link')copyText(card.app.link(card.entry)).then(()=>toast('Link copied'));else details(el)},{align:'right'});
 }
 function details(el,init=''){
   clear();
   const box=h('div',{class:'pop q-detail',role:'dialog','aria-label':'Quote details'});
   const search=h('input',{class:'q-find',type:'search',placeholder:'Find a market',autocomplete:'off','aria-label':'Find a market',value:init});
   const list=h('div',{class:'q-list'});
   const results=h('div',{class:'q-metrics'});
   const close=h('button',{class:'icon-btn',type:'button','aria-label':'Close',text:'×',onclick:()=>{closePop();el.focus()}});
   const drawDetail=r=>{
    const top=h('div',{class:'q-summary'},h('span',{text:r.id}),h('span',{text:sizes[size]}));
    const table=h('div',{class:'q-cells'});
    for(const [i,f] of reportOf(r).entries()){
     if(!f){table.append(h('div',{class:'q-item q-meta'},h('strong',{text:venues[i]}),h('span',{class:'q-fine',text:'Missing'})));continue;}
     const {venue,v}=f;
     const note=[v.coarse?'Grouped book, up to '+((Math.ceil((v.roundingBps||0)*100))/100).toFixed(2)+' bps higher':'',v.split?'Split order':'',v.feeAssumed?'Illustrative fee':''].filter(Boolean);
     table.append(h('div',{class:'q-item'},h('div',{class:'q-meta'},h('strong',{text:venue}),h('strong',{text:fmt(v.bps)+' bps'})),h('div',{class:'q-meta q-fine'},h('span',{text:v.symbol}),h('span',{text:fmt(v.bps*(size==='100k'?10:100))+' '+v.unit})),h('div',{class:'q-meta q-fine'},h('span',{text:v.at.slice(11,19)+' UTC'}),h('span',{text:v.fee+' bps each way'})),note.length?h('div',{class:'q-fine',text:note.join(' / ')}):null));
    }
    const basis=r.group==='swap'&&r[size].slice(1).some(Boolean)?'Omni swap and related perpetuals. Reference prices and roll dates may differ.':'';
    results.replaceChildren(top,...(basis?[h('div',{class:'q-fine',text:basis})]:[]),table);
   };
   const redraw=()=>{
    const filtered=allRows.filter(r=>r.id.includes(search.value.toUpperCase().trim())).sort((a,b)=>sorter.compare(a.id,b.id));
    list.replaceChildren(...filtered.map(r=>h('button',{type:'button',text:r.id,onclick:()=>{search.value=r.id;redraw();search.select()}})));
    list.hidden=filtered.length===1;
    if(!filtered.length)results.replaceChildren(h('div',{class:'q-none',text:'No matching quotes'}));else drawDetail(filtered[0]);
   };
   search.oninput=redraw;
   box.append(h('div',{class:'q-box-head'},search,close),list,results);redraw();
   openPop(el,box,{align:'side'});search.focus({preventScroll:true});
 }


 function clear(){
   locked=null;active=null;
   tip.hidden=true;plot.classList.remove('has-highlight');
   for(const b of onKeys)b.classList.remove('picked');
   onKeys=[];
 }
 function focusDot(p,sticky=false){
   const market=p.row;
   const btn=p.button;
   if(!btn)return;
   if(locked&&!sticky)return;
   clear();
   if(sticky)locked=p;
   active=p;
   const cells=reportOf(market);
   const present=cells.filter(Boolean);
   const t=present.map(z=>Date.parse(z.v.at)),timed=Math.max(...t)-Math.min(...t)<=45000;
   const narrow=innerWidth<=760;
   const want=market.id;
   const near=drawn.bands.flatMap(b=>b.marks).filter(m=>m.ids.includes(want));
   for(const m of near){onKeys.push(m.button);m.button.classList.add('picked')}
   plot.classList.add('has-highlight');
   tip.replaceChildren(h('div',{class:'tip-d',text:want+' / '+sizes[size]+' / '+present.length+' of '+venues.length}));
   const items=h('div',{class:'tip-rows'});
   for(const [i,cell] of cells.entries()){
     const cellCopy=cell?fmt(cell.v.bps)+' bps':'Missing';
     items.append(h('div',{class:'tip-row'},h('span',{class:'tip-key dot',style:{background:i===p.venue?ink(term(market)):'var(--line-strong)'}}),
       h('span',{class:'tip-v',text:cellCopy}),h('span',{class:'tip-n',text:venues[i]+(cell?.v.split?' / split':'')})));
   }
   tip.append(items);
   if(!timed||present.some(c=>c.v.matched===false)||market.group==='swap'||p.ids.length>1){
     const parts=[];
     if(!timed)parts.push('Different quote times');else if(present.some(c=>c.v.matched===false))parts.push('Unmatched quotes');
     if(market.group==='swap'&&present.some(c=>c.venue!=='Omni'))parts.push('Swap vs perps');
     if(p.ids.length>1&&!parts.length)parts.push('Shared contract');
     if(parts.length)tip.append(h('div',{class:'q-aside',text:parts.join(' / ')}));
   }
   tip.append(h('div',{class:'detail-cue',text:(matchMedia('(pointer:coarse)').matches?'Tap':'Click')+' for execution details'}));
   tip.hidden=false;
   const anchor=btn.getBoundingClientRect(),box=host.getBoundingClientRect(),gap=narrow?13:18;
   const x=anchor.left+anchor.width/2,y=anchor.top+anchor.height/2;
   const w=tip.offsetWidth,ht=tip.offsetHeight;
   const clamp=(v,a,b)=>Math.min(Math.max(v,a),Math.max(a,b));
   // Prefer a side that leaves every highlighted peer visible. Never cover the selected point.
   const x0=Math.max(7,box.left+6),x1=Math.min(innerWidth-7,box.right-6)-w;
   const y0=Math.max(52,box.top+4),y1=Math.min(box.bottom-6,innerHeight-7)-ht;
   const candidates=[
    [x+gap,y-ht/2],[x-w-gap,y-ht/2],[x-w/2,y-ht-gap],[x-w/2,y+gap],
    [x0,y-ht/2],[x1,y-ht/2],[x-w/2,y0],[x-w/2,y1]
   ];
   const peers=onKeys.map(button=>button.getBoundingClientRect());
   let best=Infinity,lx=0,ty=0;
   for(const [xx,yy] of candidates){
     const l=clamp(xx,x0,x1),t=clamp(yy,y0,y1);
     const covers=(a,b)=>a>=l-8&&a<=l+w+8&&b>=t-8&&b<=t+ht+8;
     const cost=(covers(x,y)?1e6:0)+peers.filter(r=>covers(r.left+r.width/2,r.top+r.height/2)).length*10000+
       Math.abs(xx-l)+Math.abs(yy-t)+.1*Math.hypot(x-l-w/2,y-t-ht/2);
     if(cost<best){best=cost;lx=l;ty=t}
   }
   tip.style.left=(lx-box.left-1)+'px';tip.style.top=(ty-box.top-1)+'px';
 }
 function keyNav(e,p){
   if(e.key==='Escape'){clear();e.currentTarget.blur();return}
   const list=drawn.bands.find(b=>b.i===p.venue).marks;
   const j=list.indexOf(p);
   let next=null;
   if(e.key==='ArrowLeft')next=list[Math.max(j-1,0)];
   else if(e.key==='ArrowRight')next=list[Math.min(j+1,list.length-1)];
   else if(e.key==='Home')next=list[0];
   else if(e.key==='End')next=list.at(-1);
   else if(e.key==='ArrowUp'||e.key==='ArrowDown'){
      const bands=drawn.bands.filter(b=>b.marks.length),index=bands.findIndex(b=>b.i===p.venue),dir=e.key==='ArrowUp'?-1:1;
      const other=bands[(index+dir+bands.length)%bands.length].marks;
      next=other.find(m=>m.ids.includes(p.row.id))||other.reduce((a,b)=>Math.abs(a.x-p.x)<=Math.abs(b.x-p.x)?a:b);
   }
   if(!next)return;
   e.preventDefault();locked=null;
   plot.querySelectorAll('button[tabindex="0"]').forEach(b=>b.tabIndex=-1);
   next.button.tabIndex=0;next.button.focus({preventScroll:true});focusDot(next);
 }
 function draw(){
   const full=plot.clientWidth;
   if(!full||mode!=='dist')return;
   clear();plot.replaceChildren();legend.replaceChildren();
   if(!flat.length){card.view=null;plot.append(h('div',{class:'nodata',text:'No quotes at this size'}));legend.hidden=true;drawn=null;return}
   const small=full<520,narrow=full<310,left=narrow?83:small?97:128,right=small?10:18;
   const w=Math.max(20,full-left-right);
   drawn=geometry(series,w,small);
   card.view={type:'quote-snapshot',unit:'bps',series:series.map(b=>({label:b.name,values:b.marks.map(p=>p.v.bps)}))};
   const {bands,diam,ticks}=drawn;
   const firstBand=bands.findIndex(b=>b.marks.length);
   const area=h('div',{class:'q-area'});plot.append(area);
   const at=new URLSearchParams(location.search).get('detail');
   const guides=h('div',{class:'q-guides','aria-hidden':'true',style:{left:left+'px',right:right+'px'}});
   area.append(guides);
   for(const x of ticks)guides.append(h('i',{style:{left:x.x+'px'}}));
   for(const [ix,b] of bands.entries()){
      const label=h('div',{class:'q-label',style:{width:left+'px'},title:b.marks.length+' quoted contracts'},h('span',{class:'q-name',text:b.name}),h('span',{class:'q-n',text:b.marks.length,hidden:true}));
      const track=h('div',{class:'q-track',style:{width:w+'px'}});
      const line=h('div',{class:'q-band','data-venue':b.name,style:{height:b.height+'px'}},label,track);
      area.append(line);
      if(!b.marks.length)track.append(h('span',{class:'q-missing',text:'Missing'}));
      for(const [idx,p] of b.marks.entries()){
        const py=b.height/2+p.y;
        const button=h('button',{type:'button',class:'q-dot',tabindex:idx===0&&ix===firstBand?'0':'-1','data-market':p.row.id,'data-symbol':p.v.symbol,'data-bps':p.v.bps,
         'aria-label':b.name+' '+p.row.id+' '+fmt(p.v.bps)+' bps',
         style:{left:p.x+'px',top:py+'px',width:diam+'px',height:diam+'px',background:ink(p.kind)},
         onkeydown:e=>keyNav(e,p),
         onfocus:e=>{if(e.currentTarget.matches(':focus-visible'))focusDot(p)},
         onblur:()=>{if(!locked&&active===p)clear()}});
        p.button=button;track.append(button);
        if(at&&p.ids.includes(at)&&document.querySelector('.ins:not([hidden])'))button.setAttribute('data-quote-focus','');
      }
      const getClosest=e=>{
       const r=track.getBoundingClientRect(),x=e.clientX-r.left,y=e.clientY-r.top-b.height/2;
       let distance=e.pointerType==='mouse'?Math.max(diam*.85,7):19,closest;
       for(const p of b.marks){
         const d=Math.hypot(x-p.x,y-p.y);
         if(d<distance){distance=d;closest=p}
       }
       return closest;
      };
      track.onpointermove=e=>{
       if(e.pointerType!=='mouse'||locked)return;
       const p=getClosest(e);if(p&&p!==active)focusDot(p);else if(!p&&active)clear();
      };
      track.onpointerleave=()=>{if(!locked)clear()};
      track.onclick=e=>{
        const p=e.detail===0?b.marks.find(m=>m.button===e.target):getClosest(e);
        clear();if(p)plot.dispatchEvent(new CustomEvent('vm:pick',{bubbles:true,detail:{quote:p.row.id}}));
      };
   }
   const mark=h('span',{class:'q-water','aria-hidden':'true',text:'varmonitor.xyz'});area.append(mark);
   const axis=h('div',{class:'q-axis','aria-hidden':'true',style:{marginLeft:left+'px',marginRight:right+'px'}});
   plot.append(axis);
   axis.append(h('span',{class:'q-unit',text:'bps',style:{left:-left+'px'}}));
   for(const t of ticks)axis.append(h('span',{text:fmtTick(t.n),style:{left:t.x+'px'}}));
   legend.hidden=categories.length<2;
   for(const k of categories)legend.append(h('span',{class:'lg'},h('i',{class:'lg-key dot',style:{background:ink(k)}}),kinds[k][0]));
 }
 document.addEventListener('pointerdown',e=>{if(!plot.contains(e.target))clear()},{capture:true,signal:abort.signal});
 window.addEventListener('scroll',()=>{if(!tip.hidden)clear()},{passive:true,signal:abort.signal});
 document.addEventListener('keydown',e=>{if(e.key==='Escape')clear()},{signal:abort.signal});
 const resize=new ResizeObserver(()=>{if(mode==='dist'&&plot.clientWidth!==plot.__width){plot.__width=plot.clientWidth;draw()}});
 resize.observe(plot);

 async function save(){
  if(!drawn||!flat.length)return;
  clear();
  const width=1240,left=183,right=55,gw=width-left-right;
  const g=geometry(series,gw,false),end=g.bands.reduce((y,b)=>y+b.height,88);
  const hasBinance=flat.some(p=>p.venue===3),height=end+153+(hasBinance?46:0),canvas=h('canvas',{width:width*2,height:height*2}),ctx=canvas.getContext('2d');
  ctx.scale(2,2);
  const t=getComputedStyle(host),colors=new Map(),col=k=>{if(!colors.has(k))colors.set(k,t.getPropertyValue(k).trim());return colors.get(k)};
  function text(msg,x,y,sz=14,c='--text-2',align='left',weight=450){
   ctx.textBaseline='middle';ctx.textAlign=align;ctx.font=weight+' '+sz+'px Geist, sans-serif';
   ctx.fillStyle=col(c);ctx.fillText(String(msg),x,y);
  }
  const gradient=ctx.createLinearGradient(0,0,width*.46,height);gradient.addColorStop(0,'#0b192e');gradient.addColorStop(1,'#040a14');
  ctx.fillStyle=gradient;ctx.fillRect(0,0,width,height);
  text(title+' / '+sizes[size],31,33,23,'--text','left',540);
  text((scope==='all'?'All markets':buckets[scope])+'   /   '+span(flat),32,63,14,'--text-3');
  text('varmonitor.xyz',width-32,33,20,'--text-3','right',550);
  const dot=(x,y,r,k)=>{ctx.beginPath();ctx.fillStyle=col('--s-'+kinds[k][1]);ctx.arc(x,y,r,0,Math.PI*2);ctx.fill()};
  for(const tick of g.ticks){
    ctx.fillStyle=col('--line');ctx.fillRect(left+tick.x,88,1,end-88);
    text(fmtTick(tick.n),left+tick.x,end+16,13,'--text-3','center');
  }
  text('bps',32,end+16,13,'--text-3');
  let y=88;
  for(const b of g.bands){
   const mid=y+b.height/2;
   text(b.name,32,mid,16,'--text');
   for(const p of b.marks)dot(left+p.x,mid+p.y,g.diam*.5,p.kind);
   if(!b.marks.length)text('Missing',left+8,mid,13,'--text-3');
   y+=b.height;ctx.fillStyle=col('--line');ctx.fillRect(32,y,width-64,1);
  }
  if(categories.length>1){
   ctx.font='450 14px Geist, sans-serif';const ls=categories.map(k=>ctx.measureText(kinds[k][0]).width+44);
   let x=(width-ls.reduce((n,d)=>n+d,0)+26)/2;
   categories.forEach((k,i)=>{dot(x,end+54,5,k);text(kinds[k][0],x+14,end+54,14);x+=ls[i]});
  }
  text('Different markets, quote times and contract terms may limit comparability.',32,end+99,14,'--text-3');
  text('Costs include taker fees and exclude funding.',32,end+122,14,'--text-3');
  if(hasBinance){
    const rates=binanceFeeLabels(flat.filter(p=>p.venue===3&&p.v.feeAssumed).map(p=>({group:p.row.group,fee:p.v.fee})));
    text('Binance USDⓈ-M, nominal USDT/USDC'+(rates.length?', estimated regular-tier fees per side, '+rates.join(', '):'')+'.',32,end+142,14,'--text-3');
    text(binanceCredit,32,end+164,14,'--text-3');
      }
  const filename='varmonitor-cost-'+scope+'-'+size+'.png';canvas.toBlob(blob=>{if(blob)download(filename,blob);else toast('Image unavailable')});
 }
}

}
