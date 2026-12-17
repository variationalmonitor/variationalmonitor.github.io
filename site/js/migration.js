// Only aggregate counts arrive here. Each row follows the same wallets between two Sundays.
import { dayNum, fmt, fmtDay, isoDay } from './format.js';

export const TIERS = ['<$10','$10–$100','$100–$1K','$1K–$10K','$10K–$100K','$100K+'];
const FLOORS = ['$0','$10','$100','$1K','$10K','$100K'];
const MOVES = ['Up','Same','Down','Inactive'];
const SOURCES = ['fresh','recent','reactivated'];
const sum = a => a.reduce((v,n)=>v+n,0);
const count = n => Number.isSafeInteger(n) && n>=0;
const counts = (a,n) => Array.isArray(a) && a.length===n && a.every(count);
const previous = key => isoDay(dayNum(key)-7);

// A refresh can deliver the weekly files on different requests. Suppress a mixed snapshot.
export function migrationWeek(file,i,doc){
  const row=doc?.weeks?.[i];
  if(!row || doc.through!==file.through || doc.as_of!==file.as_of || row.end!==file.dates[i] ||
     !Array.isArray(row.baseline) || row.baseline.length!==6 || !row.baseline.every(a=>counts(a,2)) ||
     !Array.isArray(row.counts) || row.counts.length!==6 || !row.counts.every(a=>counts(a,7)))return null;
  if(i && file.dates[i-1]!==previous(row.end))return null;
  if(SOURCES.some(k=>!counts(row[k],6)||sum(row[k])!==file[k]?.[i]))return null;
  const moves=row.counts.map((a,j)=>[sum(a.slice(j+1,6)),a[j],sum(a.slice(0,j)),a[6]]);
  if(sum(moves.map(a=>sum(a.slice(0,3))))!==file.continued[i])return null;
  for(let j=0;j<6;j++){
    // The first prior Sunday predates the trends file. Reconcile against the
    // independently published size-cohort denominator and same-wallet returns.
    const [prior,back]=row.baseline[j];
    if(sum(row.counts[j])!==prior || sum(row.counts[j].slice(0,6))!==back)return null;
    const series=file['pay'+j];
    const arrivals=sum(SOURCES.map(k=>row[k][j]));
    if(!series || (i && sum(row.counts[j])!==series[i-1]) ||
       sum(row.counts.map(a=>a[j]))+arrivals!==series[i])return null;
  }
  return {...row,moves};
}

const node=(tag,text,style)=>{
  const el=document.createElement(tag);
  if(text!=null)el.textContent=text;
  if(style)Object.assign(el.style,style);
  return el;
};

function switcher(label,labels,change){
  const box=node('div');
  box.className='seg';
  box.setAttribute('role','group');
  box.setAttribute('aria-label',label);
  labels.forEach((text,i)=>{
    const button=node('button',text,{paddingInline:'var(--sp-2)'});
    button.type='button';
    button.setAttribute('aria-pressed',String(!i));
    button.addEventListener('click',()=>{
      for(const b of box.children)b.setAttribute('aria-pressed',String(b===button));
      change(i);
    });
    box.append(button);
  });
  return box;
}

const tone=['--s-teal','--s-blue','--s-amber','--s-coral'];
function density(value,total,direction){
  if(!value)return 'var(--fill)';
  const weight=Math.round(10+42*Math.sqrt(value/total));
  return 'color-mix(in srgb, var('+tone[direction]+') '+weight+'%, var(--card-solid))';
}
function asShare(n,total){
  if(!total)return '—';
  const x=n/total*100;
  return x>0&&x<1?'<1%':x>99&&x<100?'>99%':Math.round(x)+'%';
}

export function migrationGrid(week,selected){
  const box=node('div',null,{minWidth:'0',width:'100%'});
  const options=node('div',null,{display:'flex',flexWrap:'wrap',justifyContent:'space-between',gap:'var(--sp-2)'});
  const sub=node('div',null,{fontSize:'var(--fs-11)',color:'var(--text-2)',marginBlock:'var(--sp-3) var(--sp-1)'});
  const grid=node('table',null,{tableLayout:'fixed',width:'100%'});
  grid.className='tbl';
  let tiers=false,share=false;
  function draw(){
    const start=fmtDay(previous(week.end)),end=fmtDay(week.end);
    sub.textContent=start+' → '+end+(tiers?'   /   28D implied revenue floors ($)':'   /   28D implied revenue tiers');
    grid.setAttribute('aria-label','Wallets from '+start+' by destination on '+end+(share?', share of each starting tier':''));
    const head=grid.createTHead(),header=head.insertRow();
    const labels=tiers?[...FLOORS.map(s=>s.slice(1)),'Off']:MOVES;
    const names=tiers?[...TIERS,'Inactive']:MOVES;
    const rowNames=tiers?FLOORS:TIERS;
    ['From',...labels].forEach((title,i)=>{
      const th=node('th',title,{textAlign:i?'center':'left',padding:'0',fontSize:'var(--fs-11)',width:i?'auto':tiers?'15%':'28%'});
      th.scope='col';
      if(i)th.setAttribute('aria-label',names[i-1]);
      header.append(th);
    });
    const body=grid.createTBody();
    (tiers?week.counts:week.moves).forEach((values,i)=>{
      const tr=body.insertRow(),total=sum(values);
      const strong=selected==='pay'+i;
      const origin=node('th',rowNames[i],{font:'var(--fw-label) var(--fs-11) var(--sans)',padding:'0',color:strong?'var(--brand-tint)':'var(--text-2)'});
      origin.scope='row';
      origin.setAttribute('aria-label',TIERS[i]+', '+fmt(total,'count')+' prior wallets');
      origin.append(node('span',fmt(total,'count'),{display:'block',font:'var(--fw-text) var(--fs-11) var(--mono)',color:'var(--text-3)'}));
      tr.append(origin);
      values.forEach((n,j)=>{
        const dir=tiers?(j===6?3:j===i?1:j<i?2:0):j;
        const td=tr.insertCell();
        Object.assign(td.style,{padding:'2px 1px',textAlign:'center'});
        const cell=node('span',share?asShare(n,total):tiers?String(n):fmt(n,'count'),{
          background:density(n,total,dir),color:n?'var(--text)':'var(--text-3)',
          boxShadow:strong?'inset 0 0 0 1px var(--brand-line)':'none'
        });
        cell.className='hm-v';
        td.title=TIERS[i]+' → '+names[j]+', '+fmt(n,'count')+' of '+fmt(total,'count')+(total?' ('+fmt(n/total,'pct')+')':'');
        td.setAttribute('aria-label',td.title);
        td.append(cell);
      });
    });
  }
  function refresh(){grid.replaceChildren();draw();}
  options.append(switcher('Destination grouping',['Moves','Tiers'],i=>{tiers=!!i;refresh();}),
    switcher('Measure',['Wallets','Share'],i=>{share=!!i;refresh();}));
  box.append(options,sub,grid);
  draw();
  return box;
}
