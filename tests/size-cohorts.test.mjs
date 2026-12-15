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
  append(child) { this.children.push(child); }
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

const entry = byId('ac.size_cohorts');
const app = { G: { range: '30d' }, meta: { data_as_of: '2026-12-13T00:00:00Z' } };
const row = (label, n, active, base, revenue) => ({ label, n, active, base, revenue });
const collateral = [row('<$100', 16, [8, 12, 0], 400, [600, null, 0]), row('≥$100K', 8, [4, 5], 200, [null, 300])];
const spend = [row('<$10K', 20, [12, 10], 800, [600, 420]), row('≥$10K', 20, [11, 8], 1000, [1600, 550])];
const weeklyTop = [row('$10K–<$100K', 14, [6], 800, [1000]), row('≥$100K', 6, [5], 200, [600])];
const file = {
  as_of: '2026-12-13',
  weeks: [
    { end: '2026-11-29', balance: collateral, spend },
    { end: '2026-12-06', balance: collateral, spend, weeklyTop },
    { end: '2026-12-13', balance: [row('≥$100K', 8, [], 200, [])], spend: [] },
  ],
};

function render(options = {}, input = file) {
  const body = new Element('div');
  const { cfg, title, shown, cumOff } = Card.prototype.compose.call({ entry }, input, options, app);
  const view = Card.prototype.viewOf.call({}, cfg, input, options, app, cumOff, 0);
  Card.prototype.renderBody.call({ st: {}, title: () => title, bodyEl: body, dropCharts() {} }, cfg, view);
  return { body, title, view, shown };
}

const matches = (node, key, value) => node[key] === value ? [node] : [];
const find = (node, key, value) => [ ...matches(node, key, value), ...node.children.flatMap(child => find(child, key, value)) ];
const text = node => node.textContent + node.children.map(text).join(' ');
const cells = (body, tag = 'td') => find(body, 'tag', 'tbody')[0].children.map(tr => tr.children.filter(cell => cell.tag === tag));

test('Accounts keeps its existing retention order and opens the new card in weekly collateral view', () => {
  const ids = cardsOf('omni/accounts').map(card => card.id);
  const weekly = ids.indexOf('ac.weekly_retention');
  assert.deepEqual(ids.slice(weekly, weekly + 3), ['ac.weekly_retention', 'ac.trader_cohorts', entry.id]);
  const { body, title, shown, view } = render();
  assert.equal(title, 'Weekly retention by collateral');
  assert.equal(view.observedThrough, file.as_of);
  assert.deepEqual(shown.map(({ ctl, cur }) => [ctl.label, cur.v]), [['View', 'weekly'], ['Group by', 'balance'], ['Week', '20261206']]);
  assert.equal(shown.at(-1).cur.label, '7–13 Dec 2026');
  assert.equal(text(find(body, 'tag', 'caption')[0]), title);
  assert.deepEqual(cells(body, 'th').flat().map(text), ['≥$100K', '<$100']);
  assert.match(view.notes.join(' '), /amounts are withheld for small groups/);
});

test('weekly columns use starting trader and revenue denominators and guard redacted revenue', () => {
  const { body } = render();
  const [[mergedTraders, withheld], [traders, revenue]] = cells(body);
  assert.equal(mergedTraders.attrs.title, '4 of 8 traders');
  assert.equal(text(withheld), '—');
  assert.equal(withheld.attrs.title, undefined);
  assert.match(text(traders), /8 of 16.*50\.0%/);
  assert.match(text(revenue), /\$400.*→.*\$600.*150\.0%/);
  assert.equal(revenue.attrs.title, '$600 vs $400');
  assert.equal(find(revenue, 'className', 'sz-fill')[0].style.width, '100%');
  assert.equal(find(revenue, 'className', 'sz-mark')[0].style.left, `${100 / 1.5}%`);
});

test('only the weekly payer comparison uses a qualifying $100K split', () => {
  const latest = render({ tier: 'spend' });
  assert.equal(latest.title, 'Weekly retention by payer tier');
  assert.deepEqual(cells(latest.body, 'th').flat().map(text), ['≥$100K', '$10K–$100K', '<$10K']);
  assert.match(text(find(latest.body, 'tag', 'thead')[0]), /Revenue, 28 days/);
  assert.match(latest.view.notes.join(' '), /28 days of implied gross revenue/);

  const prior = render({ tier: 'spend', baseline: '20261129' });
  assert.deepEqual(cells(prior.body, 'th').flat().map(text), ['≥$10K', '<$10K']);
  const underFive = { ...file, weeks: [file.weeks[0], { ...file.weeks[1], weeklyTop: [weeklyTop[0], row('≥$100K', 6, [4], 200, [600])] }] };
  assert.deepEqual(cells(render({ tier: 'spend' }, underFive).body, 'th').flat().map(text), ['≥$10K', '<$10K']);
  for (const measure of ['retention', 'revenue']) {
    const heat = render({ tier: 'spend', measure, baseline: '20261206' });
    assert.deepEqual(cells(heat.body, 'th').flat().map(text), ['<$10K', '≥$10K']);
    assert.equal(heat.title, `${measure === 'retention' ? 'Trader retention' : 'Implied revenue retention'} by payer tier`);
  }
});

test('heatmaps use the original group for every week and distinguish withheld from observed zero', () => {
  const activity = render({ measure: 'retention' });
  assert.equal(activity.title, 'Trader retention by collateral');
  assert.equal(activity.shown.at(-1).ctl.label, 'Starting week');
  assert.equal(activity.shown.at(-1).cur.label, '30 Nov – 6 Dec 2026');
  assert.deepEqual(activity.view.rows[0].active, [0.5, 0.75, 0]);
  assert.match(cells(activity.body)[0][2].attrs['aria-label'], /14–20 Dec 2026, 75\.0%, 12 of 16 traders/);

  const result = render({ measure: 'revenue' });
  assert.equal(result.title, 'Implied revenue retention by collateral');
  assert.deepEqual(result.view.rows.map(r => r.active), [[1.5, null, 0], [null, 1.5]]);
  assert.match(text(find(result.body, 'className', 'hm-cohort-ticks')[0]), /200%\+/);
  const [, first, withheld, zero] = cells(result.body)[0];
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

test('a missing history is a notice and keeps the view and grouping controls', () => {
  const { body, shown } = render({}, { weeks: [] });
  assert.deepEqual(shown.map(({ ctl }) => ctl.key), ['measure', 'tier']);
  assert.equal(text(body), 'No complete observations for this week');
});
