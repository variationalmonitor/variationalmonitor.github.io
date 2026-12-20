import { fmt, fmtDate, fmtDay, fmtSpan, rangeDays, dayNum, isoDay } from './format.js';

const PAYER_TIERS = [
  ['pay0', '<$10', 'blue'], ['pay1', '$10–$100', 'teal'], ['pay2', '$100–$1K', 'sky'],
  ['pay3', '$1K–$10K', 'amber'], ['pay4', '$10K–$100K', 'rose'], ['pay5', '$100K+', 'sand'],
];
const ACTIVITY_GROUPS = [
  ['continued', 'Retained', 'blue'], ['fresh', 'New', 'teal'], ['recent', 'Short break', 'sky'], ['reactivated', 'Reactivated', 'amber'],
];

export function buildTrend(cfg, file, st, app) {
  if (cfg.id === 'rt.trend') return buildTierTrend(cfg, file, st, app);
  const notice = message => ({ type: 'notice', fit: true, legend: [], message });
  if (!file.dates?.length) return notice('No complete weeks');
  const payer = cfg.id === 'rt.tiers', follow = cfg.view === 'follow', share = cfg.view === 'share';
  const stacked = !payer && !follow;
  const unit = share || follow ? 'pct' : 'count';
  const end = follow ? file.dates.findLast((_date, i) => file.follow?.[i] != null) : file.through;
  if (!end) return notice('No complete follow-up weeks');
  const days = rangeDays(app.G.range, end), endDay = dayNum(end);
  const indices = file.dates.flatMap((date, i) => date <= end && endDay - dayNum(date) < days ? [i] : []);
  if (!indices.length) return notice('No complete weeks in range');

  const x = indices.map((i, k) => {
    const to = file.dates[i], from = isoDay(dayNum(to) - 6);
    return { key: to, from, to, label: fmtSpan(from, to), tick: k === 0 || k === indices.length - 1 ? fmtDate(to) : fmtDay(to) };
  });
  const allTiers = payer && cfg.band === 'all';
  const defs = follow ? [['follow', 'Retention', 'blue']] : stacked ? ACTIVITY_GROUPS
    : allTiers ? PAYER_TIERS : PAYER_TIERS.filter(([id]) => id === cfg.band);
  const iso = defs.length > 1 && defs.some(([id]) => id === st.iso) ? st.iso : null;
  const counts = key => indices.map(i => file[key]?.[i] ?? null);
  const totals = counts('payAll');
  const series = defs.map(([id, label, color]) => {
    const values = share ? counts(id).map((count, i) => count != null && totals[i] > 0 ? count / totals[i] : null) : counts(id);
    const populated = values.filter(v => v != null).length;
    return { id, lg: id, label, color: defs.length === 1 ? 'blue' : color, values, draw: values, mark: stacked ? 'bar' : 'line',
      stack: stacked, breaks: true, gappy: !stacked && populated < 14, path: populated < values.length ? values : null,
      hidden: iso != null && iso !== id };
  });
  const pick = series.find(s => !s.hidden);
  if (!pick || (series.length === 1 && !pick.values.some(v => v != null))) return notice('No complete weeks in range');

  const total = stacked && !share ? { label: 'Total', values: totals } : null;
  const legend = defs.length === 1 ? [] : series.map(s => ({ id: s.id, label: s.label, color: s.color, key: stacked ? 'rect' : 'line' }));
  const tipExtra = (follow ? [['again', 'Returned next week'], ['reactivated', 'Reactivated']] :
    share ? [['payAll', 'Total traders']] : []).map(([key, label]) => ({ label, values: counts(key), plain: true, unit: 'count' }));
  const focus = iso ? pick : stacked ? series.at(-1) : allTiers ? null : pick;
  const value = focus?.values.at(-1);
  const span = x.at(-1).label.replace(/ 20\d{2}$/, '');
  const label = stacked ? `${focus.label === 'New' ? 'New traders' : focus.label}, ${span}` : follow ? `${span} cohort` : `Week ended ${fmtDate(end)}`;
  const headline = value == null ? null : { value, unit, label };
  return {
    type: 'time', grain: 'wk', cat: x.length > 1, unit, range: app.G.range, x, legend, stacked, total, iso, series, observedThrough: end,
    tipExtra, headline, ...(share ? { yMin: 0, yMax: 1, share: true } : {}),
    table: () => ({
      cols: [{ label: 'Week ended (UTC)' }, ...series.map(s => ({ label: s.label, num: true })), ...tipExtra.map(s => ({ label: s.label, num: true }))],
      rows: x.map((d, i) => [fmtDate(d.to), ...series.map(s => fmt(s.values[i], unit)), ...tipExtra.map(s => fmt(s.values[i], s.unit))]).reverse(),
    }),
  };
}

// Only use the published groups. A merged tier is never a proxy for either of its children.
const GROUPS = {
  balance: ['≥$1M','$100K–<$1M','$10K–<$100K','$1K–<$10K','$100–<$1K','<$100','≥$100K'],
  spend: ['≥$100K','$10K–<$100K','$1K–<$10K','$100–<$1K','$10–<$100','<$10','≥$10K'],
  frequency: ['20–28 days','10–19 days','5–9 days','2–4 days','1 day'],
};
export function segmentOptions(c,cfg) {
  const options = GROUPS[cfg.tier].map((text,i) => ({
    v: cfg.tier+i, label: text.replace('–<','–').replace(/^≥(.+)$/, '$1+')
  }));
  return {...c, label: cfg.tier === 'frequency' ? '28D' : cfg.tier === 'spend' ? '28D revenue' : 'Tier', options, default:options[0].v};
}
function nextWeek(rows,labels,wanted){
  const row = rows.find(r=>r.label===wanted);
  const match = row ? [row] : labels.length===7 && wanted === labels.at(-1)
    ? rows.filter(r=>labels.slice(0,2).includes(r.label)) : [];
  if(!row && match.length!==2) return null;
  function sum(get) {
    const parts=match.map(get);
    return parts.every(Number.isFinite) ? parts.reduce((a,b)=>a+b,0) : null;
  }
  return {n:sum(r=>r.n),returned:sum(r=>r.active[0]),base:sum(r=>r.base),earned:sum(r=>r.revenue[0])};
}
// Keep the axes on four aligned intervals. Show at least 40 percentage
// points on the trader axis so a quiet week doesn't fill the plot.
function retentionAxes(series) {
  const axes = [];
  for (const s of series) {
    const values = s.draw.filter(Number.isFinite);
    if (s.hidden || !values.length) continue;
    s.yAxisIndex = axes.length;
    if (s.id === 'traders') {
      const low = Math.min(...values);
      const min = [0.6, 0.4, 0.2].find(floor => low >= floor + 0.02) ?? 0;
      axes.push({ position: 'left', color: 'brand', min, max: 1 });
    } else {
      // 100% is last week's revenue. Leave room for expansion without clipping spikes.
      const peak = Math.max(1, ...values);
      const unit = 10 ** Math.floor(Math.log10(peak));
      const max = [1, 2, 3, 4, 6, 8, 10].map(n => n * unit).find(n => n >= peak);
      axes.push({ position: 'right', color: 'teal', min: 0, max, reference: 1 });
    }
  }
  return axes.length ? axes : null;
}

function buildTierTrend(cfg,file,st,app) {
  const labels=GROUPS[cfg.tier], wanted=labels[Number(cfg.segment.slice(cfg.tier.length))];
  const end=file.through, days=rangeDays(app.G.range,end);
  const points=file.weeks.flatMap(w=>{
    const to=isoDay(dayNum(w.end)+7);
    if(!w[cfg.tier].length || to>end || dayNum(end)-dayNum(to)>=days) return [];
    const row=nextWeek(w[cfg.tier],labels,wanted);
    return [{to,from:isoDay(dayNum(w.end)+1),row}];
  });
  // Trim only the leading weeks without an eligible denominator. Preserve internal gaps.
  const first=points.findIndex(p=>p.row?.n>0);
  if(first>0) points.splice(0,first);
  if(first<0) return {type:'notice',message:'No qualifying traders',fit:true,legend:[]};
  const x=points.map(({from,to},i)=>({key:to,from,to,label:fmtSpan(from,to),tick:i===0||i===points.length-1?fmtDate(to):fmtDay(to)}));
  const iso=['traders','revenue'].includes(st.iso)?st.iso:null;
  const defs=[['traders','Trader retention','blue','returned','n'],['revenue','Implied revenue retention','teal','earned','base']];
  const series=defs.map(([id,label,color,a,b])=>{
    const values=points.map(({row:r})=>r?.[b]>0 && r[a]!=null ? r[a]/r[b] : null);
    return {id,lg:id,label,color,values,draw:values,mark:'line',strong:true,breaks:true,
      gappy:values.length<=2,path:values.includes(null)?values:null,hidden:iso!==null&&iso!==id};
  });
  const legend=series.map(({id,label,color})=>({id,label,color,key:'line'}));
  const tipExtra=[['n','Prior traders','count'],['returned','Traded again','count'],['base','Prior revenue','usd'],['earned','Revenue this week','usd']].map(([k,label,unit])=>({
    label,unit,plain:true,values:points.map(({row})=>row?.[k]??null)
  }));
  const tierDetails=points.map(({row:r})=>r?.n ? {
    traders:fmt(r.returned,'count')+' / '+fmt(r.n,'count'),
    revenue:fmt(r.base,'usd')+' → '+fmt(r.earned,'usd')
  } : null);
  const notes=[{balance:'Collateral is settled USDC at the prior Sunday close.',spend:'Tiers use 28 days of implied gross revenue through the prior Sunday.',frequency:'Frequency counts trading days in the 28 days through the prior Sunday.'}[cfg.tier],
    'Implied revenue equals spread collections divided by the Treasury share. Weeks with no qualifying traders have no retention rate.'];
  return {type:'time',unit:'pct',x,grain:'wk',cat:x.length>1,range:app.G.range,legend,iso,series,stacked:false,tierDetails,headline:null,notes,observedThrough:end,
    valueAxes:retentionAxes(series),
    table:()=>({cols:[{label:'Week ended (UTC)'},...[...series,...tipExtra].map(s=>({label:s.label,num:true}))],
      rows:x.map((d,i)=>[fmtDate(d.to),...[...series,...tipExtra].map(s=>fmt(s.values[i],s.unit||'pct'))]).reverse()})};
}
