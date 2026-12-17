// Additional breakdowns built only from published aggregates. Never infer an
// unobserved venue from a ratio or a customer balance from payment activity.
import { fmtDay, fmtMonth, fmtSpan, dayNum, isoDay } from './format.js';
import { scoped, drillSegs } from './inspect-core.js';
import { CLASSES } from './catalog.js';

const ok = Number.isFinite;
const sum = a => a.reduce((x, y) => x + y, 0);
const ratio = (a, b) => ok(a) && ok(b) && b > 0 ? a / b : null;
const diff = (a, b) => ok(a) && ok(b) ? a - b : null;
const col = (key, label, type = 'usd', sub = null) => ({ key, label, type, sub, num: type !== 'label', sortable: true });
const table = (k, title, cols, rows) => ({ k, title, cols, rows, kind: 'table', sort: { key: 'order', dir: 1 } });
const values = (k, title, labels, rows, type = 'usd') => table(k, title,
  [col('label', labels[0], 'label'), col('was', labels[1], type), col('now', labels[2], type),
    col('delta', 'Change', type === 'pct' ? 'pp' : type === 'count' ? 'signed' : 'chg')],
  rows.map(([label, was, now], order) => ({ k: label, order, label, was, now, delta: diff(now, was) })));
const shifted = (d, n) => isoDay(dayNum(d) + n);
const week = d => fmtSpan(shifted(d, -6), d);
const fractionChange = (now, prior) => ok(now) && ok(prior) ? { v: now - prior, unit: 'pp' } : null;

// Use the effective chart control, including any fallback if the range is short.
export function basketBaseline(view, key) {
  const baseline = view?.plotSummary?.date, dates = view?.x;
  if (!baseline || !dates?.length) return null;
  const target = baseline === dates[0].key ? baseline : shifted(key,dayNum(baseline)-dayNum(dates.at(-1).key));
  if (target >= key) return null;
  const i = dates.findIndex(d=>d.key===target);
  return i >= 0 && ok(view.series[0].values[i]) ? target : null;
}

// The per-venue lines are ratios, never additive. Calculate the share directly
// from dollar levels and suppress its change if the observed set differs.
export function venueDetail(vm, c, a, sections) {
  const block = c.file('share_levels')?.[a.of];
  const i = block?.dates.indexOf(c.key) ?? -1;
  if (i < 0) return sections;
  const j = block.dates.indexOf(c.cmpKey), volume = a.of === 'volume_7d', peers = a.of === 'peers';
  const venues = block.venues.filter(v => !a.only || a.only.includes(v.key));
  const expectedKeys = a.only || (a.of === 'oi_exchange' ? ['binance','okx','bybit'] :
    peers ? ['hyperliquid','aster','lighter','grvt','antarctic','gmx'] : ['hyperliquid','aster','lighter']);
  if (venues.length !== expectedKeys.length || !expectedKeys.every(k => venues.some(v => v.key === k))) {
    vm.fig = vm.delta = null;
    vm.when += ' / Venue coverage unavailable';
    return [];
  }
  const all = [{ key: 'omni', name: 'Omni', values: block.omni }, ...venues];
  const rows = all.map(({ key, name, values }, order) => ({
    k: key, order, label: name, self: !order, value: values[i], was: values[j] ?? null,
    sub: sections.find(s => s.k === 'venues')?.rows.find(r => r.k === key)?.sub,
  }));
  const valid = n => ok(n) && n >= 0;
  const current = rows.filter(r => valid(r.value)), expected = expectedKeys.length + 1;
  const comparable = rows.every(r => valid(r.value) === valid(r.was));
  const complete = current.length === expected;
  const total = sum(current.map(r => r.value));
  const previous = comparable ? sum(current.map(r => r.was)) : null;
  const share = ratio(rows[0].value, total);
  const group = peers ? 'venues' : a.of === 'oi_exchange' || a.only?.includes('binance') ? 'CEXs' : 'perp DEXs';

  if (volume) vm.when = week(c.key);
  if (volume && j >= 0) vm.vs = week(c.cmpKey);
  const bars = sections.find(s => s.k === 'chg');
  if (bars && volume && vm.vs) bars.unitLabel = 'vs ' + vm.vs;
  if (!current.length) return [];
  if (share != null && (complete || peers) && current.length >= 2) {
    vm.title = peers ? 'Omni OI share across ' + current.length + ' venues'
      : 'Omni ' + (volume ? 'volume' : 'OI') + ' share vs ' + group;
    vm.fig = { value: share, unit: 'pct', precise:true };
    vm.own = null;
    vm.delta = fractionChange(share, ratio(rows[0].was, previous));
  } else {
    vm.fig = vm.delta = null;
  }
  if (!complete) vm.when += ' / ' + current.length + ' of ' + expected + ' venues';
  if (!comparable && j >= 0 && peers) vm.when += ' / Coverage changed';
  if (bars && volume && vm.delta) bars.unitLabel = null;
  const showShare = total > 0 && (complete || peers) && current.length >= 2;
  const cols = [col('label', 'Venue', 'label'), col('value', volume ? '7D total' : 'OI', volume ? 'venueVolume' : 'usd', volume ? 'Daily avg' : 'one-sided')];
  if (showShare) cols.push(col('share', 'Share', 'venueShare'));
  if (showShare && previous > 0) cols.push(col('move', 'Change', 'pp', 'share'));
  for (const r of current) {
    r.average = r.value / 7;
    r.share = ratio(r.value, total);
    r.move = diff(r.share, ratio(r.was, previous));
  }
  const levels = table('venues', volume ? 'Volume by venue' : 'Open interest by venue', cols, current);
  const out = [bars, levels].filter(Boolean);
  if (!peers && valid(rows[0].value) && valid(rows[0].was)) {
    const pairs = current.slice(1).filter(r => r.value > 0 && r.was > 0)
      .map(r => [r.label, rows[0].was / r.was, rows[0].value / r.value]);
    if (pairs.length) out.push(values('pairs', 'Omni as a percentage of each venue',
      ['Venue', fmtDay(c.cmpKey), fmtDay(c.key)], pairs, 'pct'));
  }
  return out;
}

function monthly(id, c) {
  const fields = id === 'ac.rev_per' ? [['Mean', 'per_account'], ['Median', 'median']] :
    [['Volume per active account', 'vol_per_active']];
  const labels = ['Measure', c.cmpKey ? fmtMonth(c.cmpKey) : 'Prior', fmtMonth(c.key)];
  const rows = fields.map(([label, key]) => [label, c.cmpCol(key), c.col(key)]);
  if (id === 'ac.rev_per') {
    const title = 'Implied gross revenue per payer';
    const bands = [['Top 10', 'top10'], ['Top 100', 'top100'], ['Top 1,000', 'top1000']];
    return [values('distribution', title, labels, rows),
      values('payers', 'Share of implied gross revenue', ['Payers', ...labels.slice(1)],
        bands.map(([label, key]) => [label, c.cmpCol(key), c.col(key)]), 'pct')];
  }
  // Decompose V/N symmetrically. Each component averages its effect under
  // both possible orders of changing V and N. Their sum is the exact change.
  const v = c.col('volume'), w = c.cmpCol('volume'), n = c.col('active_30d'), m = c.cmpCol('active_30d');
  if (![v,w,n,m].every(ok) || n <= 0 || m <= 0) return [];
  return [{ k:'perActive', kind:'bars', title:'Change in volume per active account', unit:'usd',
    unitLabel:'vs ' + c.cmpName, name:'Contribution', sign:true, rows:[
      { label:'Volume effect', value:(v-w)*(1/n+1/m)/2, color:'blue' },
      { label:'Account count effect', value:(v+w)*(1/n-1/m)/2, color:'teal' }
    ] }];
}

function deposits(c) {
  const make = (label, amount, count) => {
    const amountNow = c.col(amount), amountWas = c.cmpCol(amount);
    return [label, ratio(amountWas, c.cmpCol(count)), ratio(amountNow, c.col(count))];
  };
  const rows = [make('Per depositor','deposits','depositors'), make('Per withdrawer','withdrawals','withdrawers')];
  const result = [];
  if (rows.some(r => ok(r[2]))) result.push(values('perAccount','Gross flows per account',
    ['Amount', c.cmpShort, fmtDay(c.key)], rows));
  const archive = c.file('flows-daily')?.days?.[c.key];
  if (!archive) return result;
  const flows = Object.entries(archive).map(([label, pair]) => {
    const [incoming, outgoing] = pair.map(v => v / 1e6);
    return { k:label, label:label === 'unassigned' ? 'Unassigned' : fmtMonth(label), incoming, outgoing, net:incoming-outgoing };
  });
  if (!flows.length || ![['incoming','deposits'],['outgoing','withdrawals']].every(([k, key]) =>
    ok(c.col(key)) && Math.abs(sum(flows.map(r => r[k]))-c.col(key)) <= .011)) return result;
  flows.sort((a,b) => Math.abs(b.net)-Math.abs(a.net));
  const t = table('byFunding','Daily flows by first funding month',
    [col('label','First funded','label'),col('incoming','Deposits'),col('outgoing','Withdrawals'),col('net','Net','chg')],
    flows.map((r,order) => ({ ...r, order })));
  t.cap = 6;
  result.push(t);
  return result;
}

function listings(c, sections) {
  const launch = c.file('flow')?.monthly?.launch_volume;
  const listed = sections.find(s => s.k === 'listed');
  if (!launch || !listed) return;
  for (const [i,label] of ['First 7D','First 30D'].entries()) {
    const key = 'vol'+i;
    for (const row of listed.rows) row[key] = launch[row.k]?.[i] ?? null;
    if (listed.rows.some(r => ok(r[key]))) listed.cols.push(col(key,label));
  }
  listed.title = 'New listings by launch volume';
  listed.sort = {key:'day',dir:1};
  listed.cols[1].sortable = true;
}

// Match contracts by ticker before measuring breadth. A contract present on
// just one side belongs in a separate group, never in same-market growth.
export function breadth(current, previous, field) {
  const now = new Map(current.map(r => [r.k, r[field]]));
  const was = new Map(previous.map(r => [r.k, r[field]]));
  const labels = ['Increased', 'Decreased', 'Unchanged', 'Current only', 'Prior only'];
  const rows = labels.map((label, order) => ({k:label, order, label, count:0, delta:0}));
  for (const key of new Set([...now.keys(), ...was.keys()])) {
    const x = now.get(key), y = was.get(key);
    if ((now.has(key) && !ok(x)) || (was.has(key) && !ok(y))) continue;
    const r = rows[!was.has(key) ? 3 : !now.has(key) ? 4 : x > y ? 0 : x < y ? 1 : 2];
    r.count++;
    r.delta += (x ?? 0) - (y ?? 0);
  }
  return rows.filter(r => r.count);
}

function markets(vm, entry, c, kind, sections) {
  if (!c.cur?.length) return sections;
  const rows = a => scoped(a, c.scope, drillSegs(entry));
  const now = rows(c.cur), prior = rows(c.cmp);
  const group = sections.find(s => s.k === 'mk');
  const colTitle = ['Group', c.cmpShort || 'Prior', fmtDay(c.key)];
  if (!group && kind !== 'tradfi_share') return sections;
  const extra = [];
  const totals = (list, f) => list.length && list.every(r => ok(r[f])) ? sum(list.map(r => r[f])) : null;
  if (kind === 'markets' || kind === 'markets_oi') {
    const oi = kind === 'markets_oi', f = oi ? 'oi' : 'v';
    const total = totals(now, f), headline = vm.fig?.value;
    const expected = c.view.basis === 'dual' ? headline / 2 : headline;
    if (oi && total > 0) {
      group.cols.find(x=>x.key==='oi').label='OI';
      group.cols.find(x=>x.key==='long').label='Long %';
      group.cols.splice(2,0,col('weight','Share','pct'));
      for (const r of group.rows) r.weight = ratio(r.oi,total);
      if (c.view.basis === 'dual') group.title = 'Markets, one-sided OI';
    }
    // Market rows are rounded to dollars. Larger differences are not rounding.
    if (ok(total) && ok(expected) && Math.abs(expected-total) > now.length * .51) {
      group.title = oi ? 'Reported markets, one-sided OI' : 'Reported markets';
      const s = group.cols.find(x => x.key === 'share' || x.key === 'weight');
      if (s) s.sub = 'of rows';
      extra.push({ kind:'tiles', k:'basis', tiles:[
        { k:'total', title:oi ? 'OI by market' : 'Volume by market', value:total, unit:'usd' },
        { k:'gap', title:'Total less market rows', value:expected-total, unit:'usd' }
      ] });
    }
    if (prior.length) {
      const changes = breadth(now,prior,f);
      if (changes.length) extra.push(table('breadth', (oi ? 'One-sided OI' : 'Volume') + ' change by market group',
        [col('label','Group','label'),col('count','Markets','count'),col('delta','Change','chg', 'vs '+c.cmpShort)], changes));
    }
  } else if (kind === 'ls') {
    group.cols.find(x=>x.key==='lms').label='Long − short';
    group.cols.find(x=>x.key==='long').label='Long %';
    const side = (list, sign) => {
      const signed = list.filter(r=>ok(r.lms));
      return signed.length ? sum(signed.map(r=>Math.max(0,sign*r.lms))) : null;
    };
    extra.push(values('direction','Net exposure across markets',colTitle,
      ['Net long','Net short'].map((name,i)=>[name,side(prior,i?-1:1),side(now,i?-1:1)])));
  } else if (kind === 'top10') {
    const split = list => {
      if (!list.length || totals(list,'v') == null) return [];
      const ranked = list.map(r=>r.v).sort((a,b)=>b-a);
      return [sum(ranked.slice(0,3)),sum(ranked.slice(3,10)),sum(ranked.slice(10))];
    };
    const a = split(prior), b = split(now);
    if (b.length) extra.push(values('ranks','Volume by market rank', ['Rank',...colTitle.slice(1)],
      ['Top 3','4–10','Outside top 10'].map((name,i)=>[name,a[i],b[i]])));
  } else if (kind === 'tradfi_share') {
    if (!ok(c.col('share_volume_7d'))) {
      vm.title = 'TradFi OI share, 7D average';
      vm.when = week(c.key) + ' / Incomplete volume split';
      if (!ok(c.col('share_oi_7d'))) return [];
      const file = c.file('tradfi');
      const oi = d => file?.share_oi?.[file.dates.indexOf(d)] ?? null;
      const daily = Array.from({length:7}, (_,i) => shifted(c.key,i-6))
        .map(d => [fmtDay(d),oi(shifted(d,-7)),oi(d)]);
      return daily.some(r=>ok(r[2])) ? [values('dailyOi','TradFi share of daily OI',
        ['Date','Week earlier','Share'],daily,'pct')] : [];
    }
    vm.title = 'TradFi share of 7D volume';
    vm.when = week(c.key);
    const share = key => [c.cmpCol(key),c.col(key)];
    extra.push(values('shareMix','TradFi share of Omni',['Measure',...colTitle.slice(1)],
      [['7D volume',...share('share_volume_7d')],['Mean daily OI share',...share('share_oi_7d')]],'pct'));
  } else if (kind === 'tradfi_class') {
    vm.title = 'TradFi volume by asset class';
    const parts = CLASSES.map(([k,label])=>[label,c.cmpCol('volume_cls.'+k),c.col('volume_cls.'+k)])
      .filter(([,a,b])=>a>0||b>0);
    if (parts.length) extra.push(values('classes','Volume by asset class',['Class',c.cmpShort || 'Prior',
      c.kind === 'bucket' ? 'Selected' : fmtDay(c.key)],parts));
  }
  const map = sections.filter(s=>s.kind==='map');
  return [...sections.filter(s=>s.kind!=='map'),...extra,...map];
}

export function insights(vm, entry, c, sections) {
  const spec = entry.drill[0], kind = spec.k || spec;
  if (kind === 'venues') return venueDetail(vm,c,spec,sections);
  if (kind === 'flow') listings(c,sections);
  if (kind === 'deposits') return sections.concat(deposits(c));
  if (kind === 'month') {
    vm.title = entry.id === 'ac.rev_per' ? (c.view.measure === 'median' ? 'Median' : 'Mean')+' implied gross revenue per payer' : vm.title;
    return sections.concat(monthly(entry.id,c));
  }
  return markets(vm,entry,c,kind,sections);
}
