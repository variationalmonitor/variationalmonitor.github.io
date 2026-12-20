import test from 'node:test';
import assert from 'node:assert/strict';
import { byId, cardsOf } from '../site/js/catalog.js';

class Element {
  constructor(tag) {
    this.tag = tag;
    this.classList = { toggle() {} };
    this.children = [];
    this.attrs = {};
    this.style = {};
    this.dataset = {};
    this.events = {};
    this.textContent = '';
    this.offsetWidth = 150;
    this.offsetHeight = 32;
  }
  get firstElementChild() { return this.children[0]; }
  getContext() { return {}; }
  append(child) {
    this.children.push(typeof child === 'string' ? Object.assign(new Element('#text'), { textContent: child }) : child);
  }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) {
    this.attrs[key] = String(value);
    if (key.startsWith('data-')) this.dataset[key.slice(5)] = String(value);
  }
  addEventListener(key, fn) { this.events[key] = fn; }
  closest(selector) { return selector === 'td[data-week]' && this.dataset.week != null ? this : null; }
  getBoundingClientRect() { return { left: 0, right: 320, top: 0, bottom: 200, width: 320, height: 200 }; }
}

globalThis.document = { createElement: tag => new Element(tag), addEventListener() {} };
globalThis.window = { addEventListener() {}, innerHeight: 900 };
globalThis.ResizeObserver = class { observe() {} };
const { Card } = await import('../site/js/card.js');

const compare = byId('rt.compare');
const trend = byId('rt.trend');
const app = { G: { range: '30d' }, meta: { data_as_of: '2026-12-13T00:00:00Z' } };
const row = (label, n, active, base, revenue) => ({ label, n, active, base, revenue });
const collateral = [row('<$100', 16, [8, 12, 0], 400, [600, null, 0]), row('≥$100K', 8, [4, 5], 200, [null, 300])];
const spend = [row('<$10K', 20, [12, 10], 800, [600, 420]), row('≥$10K', 20, [11, 8], 1000, [1600, 550])];
const splitSpend = [spend[0], row('$10K–<$100K', 14, [7, 3], 800, [null, null]), row('≥$100K', 6, [4, 5], 200, [null, null])];
const frequency = ['1 day', '2–4 days', '5–9 days', '10–19 days', '20–28 days'].map((label, i) => row(label, 10, [i + 5, 4], 200, [150, null]));
const file = {
  as_of: '2026-12-13', through: '2026-12-13',
  weeks: [
    { end: '2026-11-29', balance: collateral, spend, frequency },
    { end: '2026-12-06', balance: collateral, spend: splitSpend, frequency },
    { end: '2026-12-13', balance: [row('≥$100K', 8, [], 200, [])], spend: [], frequency: [] },
  ],
};

function model(card, options = {}, input = file, range = '30d') {
  const context = { ...app, G: { range } };
  const { cfg, title, shown, cumOff } = Card.prototype.compose.call({ entry: card }, input, options, context);
  const view = Card.prototype.viewOf.call({}, cfg, input, options, context, cumOff, 0);
  return { cfg, title, view, shown };
}

function render(options = {}, input = file, card = compare) {
  const { cfg, title, view, shown } = model(card, options, input);
  const body = new Element('div');
  Card.prototype.renderBody.call({ st: {}, title: () => title, bodyEl: body, dropCharts() {} }, cfg, view);
  return { body, title, view, shown };
}
const fixed = (options = {}, input = file) => render({ view: 'fixed', ...options }, input, trend);

const matches = (node, key, value) => node[key] === value ? [node] : [];
const find = (node, key, value) => [ ...matches(node, key, value), ...node.children.flatMap(child => find(child, key, value)) ];
const text = node => node.textContent + node.children.map(text).join(' ');
const cells = (body, tag = 'td') => find(body, 'tag', 'tbody')[0].children.map(tr => tr.children.filter(cell => cell.tag === tag));

test('Retention groups the existing cards beside the new trends and defaults to weekly collateral view', () => {
  const ids = cardsOf('omni/retention').map(card => card.id);
  assert.deepEqual(ids, ['ac.weekly_retention', 'rt.activity', 'rt.tiers', 'rt.compare', 'rt.trend', 'ac.trader_cohorts']);
  const accounts = cardsOf('omni/accounts').map(card => card.id);
  assert.ok(accounts.includes('ac.traded'));
  assert.ok(ids.every(id => !accounts.includes(id)));
  const { body, title, shown, view } = render();
  assert.equal(title, 'Weekly retention by collateral');
  assert.equal(view.observedThrough, file.as_of);
  assert.deepEqual(shown.map(({ ctl, cur }) => [ctl.label, cur.v]), [['Group by', 'balance'], ['Weeks', '20261206']]);
  assert.match(shown.at(-1).cur.label, /6 Dec → 13 Dec 2026/);
  assert.equal(text(find(body, 'tag', 'caption')[0]), title);
  assert.deepEqual(cells(body, 'th').flat().map(text), ['≥$100K', '<$100']);
});

test('weekly columns use starting trader and revenue denominators and guard redacted revenue', () => {
  const { body } = render();
  const [[mergedTraders, withheld], [traders, revenue]] = cells(body);
  assert.equal(mergedTraders.attrs.title, '4 of 8 traders');
  assert.equal(text(withheld), '—');
  assert.equal(withheld.attrs.title, undefined);
  assert.match(text(traders), /8 of 16.*50\.0%/);
  assert.equal(find(traders, 'className', 'sz-fill')[0].style.width, '50%');
  assert.equal(find(traders, 'className', 'sz-mark').length, 0);
  assert.match(text(revenue), /\$400.*→.*\$600.*150\.0%/);
  assert.equal(revenue.attrs.title, '$600 vs $400');
  assert.equal(find(revenue, 'className', 'sz-fill')[0].style.width, '100%');
  assert.equal(find(revenue, 'className', 'sz-mark')[0].style.left, `${100 / 1.5}%`);
});

test('payer comparisons and heatmaps use the selected starting week’s full $100K split', () => {
  const latest = render({ tier: 'spend' });
  assert.equal(latest.title, 'Weekly retention by payer tier');
  assert.deepEqual(cells(latest.body, 'th').flat().map(text), ['≥$100K', '$10K–$100K', '<$10K']);
  assert.equal(cells(latest.body)[0][0].attrs.title, '4 of 6 traders');
  assert.equal(text(cells(latest.body)[0][1]), '—');
  assert.match(text(find(latest.body, 'tag', 'thead')[0]), /Revenue, 28 days/);
  assert.match(latest.view.notes.join(' '), /28 days of implied gross revenue/);

  const prior = render({ tier: 'spend', baseline: '20261129' });
  assert.deepEqual(cells(prior.body, 'th').flat().map(text), ['≥$10K', '<$10K']);
  for (const measure of ['retention', 'revenue']) {
    const heat = fixed({ tier: 'spend', measure, baseline: '20261206' });
    assert.deepEqual(cells(heat.body, 'th').flat().map(text), ['≥$100K', '$10K–$100K', '<$10K']);
    assert.equal(heat.title, measure === 'retention' ? 'Trader retention by starting week' : 'Implied revenue retention');
    assert.deepEqual(heat.view.rows[0].active, measure === 'retention' ? [4 / 6, 5 / 6] : [null, null]);
  }
});

test('the trading-frequency grouping uses only days traded in the selected week’s 28-day window', () => {
  for (const measure of ['weekly', 'retention', 'revenue']) {
    const { body, title, view } = measure === 'weekly' ? render({ tier: 'frequency' }) : fixed({ tier: 'frequency', measure });
    if (measure === 'weekly') assert.match(title, /by trading frequency$/);
    assert.match(text(find(body, 'tag', 'thead')[0]), /Days traded, 28D/);
    assert.deepEqual(cells(body, 'th').flat().map(text), frequency.slice().reverse().map(r => r.label));
    assert.match(view.notes.join(' '), /distinct UTC days traded in the 28 days ending with the starting week/);
    assert.doesNotMatch(view.notes.join(' '), /ranges exclude the upper limit|\$100K/i);
  }
});

test('heatmaps use the original group for every week and distinguish withheld from observed zero', () => {
  const activity = fixed({ measure: 'retention' });
  assert.equal(activity.title, 'Trader retention by starting week');
  assert.deepEqual(activity.shown.map(({ ctl }) => ctl.key), ['view', 'tier', 'measure', 'baseline']);
  assert.equal(activity.shown.at(-1).ctl.label, 'Starting week');
  assert.equal(activity.shown.at(-1).cur.label, '30 Nov – 6 Dec 2026');
  assert.deepEqual(activity.view.rows[1].active, [0.5, 0.75, 0]);
  assert.deepEqual(find(activity.body, 'tag', 'thead')[0].children[0].children.slice(2).map(text), ['13 Dec', '20 Dec', '27 Dec']);
  assert.match(cells(activity.body)[1][2].attrs['aria-label'], /14–20 Dec 2026, 75\.0%, 12 of 16 traders/);

  const result = fixed({ measure: 'revenue' });
  assert.equal(result.title, 'Implied revenue retention');
  assert.deepEqual(result.view.rows.map(r => r.active), [[null, 1.5], [1.5, null, 0]]);
  assert.match(text(find(result.body, 'className', 'hm-cohort-ticks')[0]), /200%\+/);
  const [, first, withheld, zero] = cells(result.body)[1];
  assert.match(first.attrs['aria-label'], /150\.0%, \$600 vs \$400/);
  assert.match(withheld.attrs['aria-label'], /Revenue retention unavailable for this week/);
  assert.equal(withheld.children.length, 0);
  assert.match(zero.attrs['aria-label'], /0\.0%, \$0 vs \$400/);
  const surface = find(result.body, 'className', 'tscroll hscroll')[0];
  const tip = find(result.body, 'className', 'tip hm-tip')[0];
  surface.events.mouseover({ target: withheld });
  assert.match(text(tip), /14–20 Dec 2026.*Revenue retention unavailable/);
  assert.doesNotMatch(text(tip), /\$0/);
});

test('weekly trends reset the cohort each week and preserve missing rates and tooltip denominators', () => {
  const input = { ...file, weeks: [
    { end: '2026-11-22', balance: [row('≥$1M', 10, [5, 7], 0, [100, 700])] },
    { end: '2026-11-29', balance: [row('≥$1M', 0, [0], 0, [0])] },
    { end: '2026-12-06', balance: [row('≥$1M', 4, [0], 200, [0])] },
    { end: '2026-12-13', balance: [row('≥$1M', 3, [], 300, [])] },
  ] };
  const { title, view, shown } = model(trend, {}, input);
  assert.equal(title, 'Trader and implied revenue retention');
  assert.deepEqual(shown.map(({ ctl, cur }) => [ctl.key, cur.v]), [['view', 'trends'], ['tier', 'balance'], ['segment', 'balance0']]);
  assert.deepEqual(view.x.map(week => week.key), ['2026-11-29', '2026-12-06', '2026-12-13']);
  assert.deepEqual(view.series.map(s => s.values), [[0.5, null, 0], [null, null, 0]]);
  assert.ok(view.series.every(s => s.breaks));
  assert.deepEqual(view.tierDetails, [
    { traders: '5 / 10', revenue: '$0 → $100' },
    null,
    { traders: '0 / 4', revenue: '$200 → $0' },
  ]);
  assert.deepEqual(view.table().rows[2].slice(1), ['50.0%', '—', '10', '5', '$0', '$100']);

  const short = model(trend, {}, input, '7d').view;
  assert.deepEqual(short.x.map(week => week.key), ['2026-12-13']);
  const frozen = model(trend, { view: 'fixed', baseline: '20261122' }, input, '7d').view;
  assert.deepEqual(frozen.rows[0].active, [0.5, 0.7]);
  assert.deepEqual(frozen.weekEnds, ['29 Nov', '6 Dec']);
  const revenue = fixed({ measure: 'revenue', baseline: '20261122' }, input);
  assert.deepEqual(revenue.view.rows[0].active, [null, null]);
  assert.match(cells(revenue.body)[0][1].attrs['aria-label'], /Revenue retention unavailable/);
  const weekly = render({ baseline: '20261122' }, input);
  assert.equal(text(cells(weekly.body)[0][1]), '—');
});

test('weekly retention uses separate scales and leaves the values, export and dates unchanged', () => {
  const input = { ...file, weeks: [
    { end: '2026-11-29', balance: [row('≥$1M', 100, [90], 100, [163])] },
    { end: '2026-12-06', balance: [row('≥$1M', 100, [69], 100, [39])] },
  ] };
  const both = model(trend, {}, input).view;
  assert.deepEqual(both.valueAxes, [
    { position: 'left', color: 'brand', min: 0.6, max: 1 },
    { position: 'right', color: 'teal', min: 0, max: 2, reference: 1 },
  ]);
  assert.deepEqual(both.series.map(s => s.yAxisIndex), [0, 1]);
  assert.deepEqual(both.series.map(s => s.draw), [[0.9, 0.69], [1.63, 0.39]]);
  assert.deepEqual(both.table().rows[0].slice(1, 3), ['69.0%', '39.0%']);
  for (const [i, iso] of ['traders', 'revenue'].entries()) {
    const one = model(trend, { iso }, input).view;
    assert.deepEqual(one.valueAxes, [both.valueAxes[i]]);
    assert.equal(one.series[i].yAxisIndex, 0);
    assert.deepEqual(one.table(), both.table());
  }
  const short = model(trend, {}, input, '7d').view;
  assert.equal(short.x.length, 1);
  assert.equal(short.valueAxes[1].max, 1);
  assert.equal(model(trend, {view:'fixed'}, input).view.valueAxes, undefined);
});

test('a revenue spike cannot compress trader retention or turn an absent rate into zero', () => {
  const screen = (n, base, amount) => model(trend, {}, { ...file, weeks: [
    { end: '2026-12-06', balance: [row('≥$1M', 20, [n], base, [amount])] },
  ] }).view;
  const spike = screen(18, 100, 622);
  assert.deepEqual(spike.valueAxes[0], screen(18, 100, 23).valueAxes[0]);
  assert.ok(spike.valueAxes[1].max >= 6.22);
  assert.equal(spike.valueAxes[1].reference, 1);
  assert.equal(spike.series[1].values[0], 6.22);
  assert.equal(screen(0, 100, 0).valueAxes[0].min, 0);
  const gap = screen(20, 0, 145);
  assert.deepEqual(gap.series.map(s => s.draw), [[1], [null]]);
  assert.deepEqual(gap.valueAxes.map(a => a.position), ['left']);
});

test('weekly trend tier changes distinguish published split tiers from their combined group', () => {
  const top = model(trend, { tier: 'spend', segment: 'spend0' }).view;
  assert.deepEqual(top.x.map(week => week.key), ['2026-12-13']);
  assert.deepEqual(top.series.map(series => series.values), [[4 / 6], [null]]);

  const combined = model(trend, { tier: 'spend', segment: 'spend6' }).view;
  assert.deepEqual(combined.x.map(week => week.key), ['2026-12-06', '2026-12-13']);
  assert.deepEqual(combined.series.map(series => series.values), [[11 / 20, 11 / 20], [1.6, null]]);
  assert.equal(combined.tierDetails[1].traders, '11 / 20');
  const days = model(trend, { tier: 'frequency', segment: 'frequency0' }).view;
  assert.deepEqual(days.series.map(series => series.values), [[0.9, 0.9], [0.75, 0.75]]);
});

test('a missing history is a notice and keeps the view and grouping controls', () => {
  const { body, shown } = render({}, { weeks: [] });
  assert.deepEqual(shown.map(({ ctl }) => ctl.key), ['tier']);
  assert.equal(text(body), 'No complete observations for this week');
});

test('first-trade frequency tiles and tooltips show days per returning trader', () => {
  const input = { through: '2026-12-13', cohorts: [
    { month: '2026-11', size: 12, eligible: [12, 12, 12, 4], returned: [8, 2, 0, 2], days: [8, 7, null, null] },
  ] };
  const { body, title } = render({ measure: 'frequency' }, input, byId('ac.trader_cohorts'));
  assert.equal(title, 'Trading days by first-trade month');
  const [, first, second, noReturn, noReading] = cells(body)[0];
  assert.equal(text(first), '1.0');
  assert.equal(text(second), '3.5');
  assert.notEqual(first.children[0].style.background, second.children[0].style.background);
  assert.equal(text(find(body, 'className', 'hm-cohort-ticks')[0]), '1 3 5 7');
  assert.match(second.attrs['aria-label'], /3\.5 days per returning trader \(2 returned\)/);
  assert.match(noReturn.attrs['aria-label'], /No returning traders this week/);
  assert.match(noReading.attrs['aria-label'], /Trading days unavailable for this week/);
  assert.equal(noReturn.children.length, 0);
  assert.equal(noReading.children.length, 0);
  const surface = find(body, 'className', 'tscroll hscroll')[0];
  surface.events.mouseover({ target: second });
  assert.match(text(find(body, 'className', 'tip hm-tip')[0]), /3\.5 days per returning trader/);
});

test('weekly trends depend on the last complete week as well as the starting cohorts', () => {
  const trend = byId('rt.trend');
  assert.deepEqual(trend.keys, ['weeks', 'through']);
  assert.equal(trend.requires, 'weeks');
  assert.deepEqual(byId('rt.compare').keys, ['weeks']);
});
