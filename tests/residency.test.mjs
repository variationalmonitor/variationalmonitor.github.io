// The gate's rendered residency rule (qa/residency.mjs, qa/render.mjs): one measure is printed once on a page. Two
// cards printing the same text block only when their unrounded values agree, or one carries none; two different
// values printed alike by chance warn (4 Dec 2026, Overview: $71.0M twice, reported cumulative gross revenue and the
// Core OLP Vault's balance). Fixture pages here are the figures the sweep reads from a page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { residency, agree, reportOverlap } from '../qa/residency.mjs';
import { CATALOG } from '../site/js/catalog.js';

const kind = id => `tile ${id}`;

// The December rollover changed no amount. The older end date dropped out at midnight.
const statement = { start: '2026-11-27', end: '2026-12-11', days: 14,
  spreads_paid: 7898570, mm_costs: 4350264, net_revenue: 3548306, rewards: 280122,
  net_profit: 3268184, treasury_inflow: 1579714, olp_pnl: 1688470 };
const earlier = { ...statement, start: '2026-11-13', end: '2026-11-27' };
const later = { ...statement, start: '2026-12-11', end: '2026-12-25' };
const fields = JSON.parse(await readFile(new URL('../qa/accept.json', import.meta.url), 'utf8')).singleReport.fields;
function scene() {
  const figures = ['$7.90M', '$3.55M', '$3.27M', '$1.69M'].map((text, i) => {
    const field = Object.values(fields)[i];
    return { text, field, value: statement[field], unit: 'usd' };
  });
  return {
    periods: [earlier, statement], range: '30d', asOf: '2026-12-27T00:00:00Z', fields,
    catalog: new Map(CATALOG.map(c => [c.id, c])),
    cards: [{ id: 'fin.waterfall', period: statement.end, days: 14, estimate: false, barEnds: figures },
      ...Object.keys(fields).map((id, i) => ({ id, headlineLabel: '28 Nov–11 Dec', figures: [{ ...figures[i] }] }))],
  };
}

test('Financials exception opens at the Dec 27 UTC boundary and closes when the next statement arrives', () => {
  assert.deepEqual(fields, { 'fin.t_spreads': 'spreads_paid', 'fin.t_netrev': 'net_revenue',
    'fin.t_profit': 'net_profit', 'fin.t_olp': 'olp_pnl' });
  const state = scene();
  assert.deepEqual(reportOverlap(state), { matches: state.cards.slice(1).map(c => ({ id: c.id, text: c.figures[0].text })), errors: [] });
  for (const change of [{ asOf: '2026-12-26T23:30:00Z' }, { periods: [...state.periods, later] },
    { range: '90d' }, { range: 'all' }, { asOf: '2027-01-01T00:00:00Z', range: 'ytd' }]) {
    assert.deepEqual(reportOverlap({ ...state, ...change }), { matches: [], errors: [] });
  }
});

test('a mismatched day, estimated period, invalid statement, wrong metric or rounded match cannot qualify', () => {
  for (const change of [s => s.cards[0].period = earlier.end, s => s.cards[0].days = 13,
    s => s.cards[0].estimate = true, s => s.periods = [{ ...statement, rewards: 1 }],
    s => s.cards[0].barEnds[0].field = 'net_profit', s => s.cards[0].barEnds[0].value += 1,
    s => s.cards[1].figures[0].value += 0.001, s => s.cards[1].figures[0].unit = 'count',
    s => s.cards[1].headlineLabel = 'A different period', s => s.cards[1].figures = []]) {
    const state = scene();
    change(state);
    const got = reportOverlap(state);
    assert.ok(got.errors.length);
    assert.ok(!got.matches.some(m => m.id === 'fin.t_spreads'));
  }
});

test('the exception is per pair, route, state, text and exact dollars, never a blanket waiver', () => {
  const state = 'financials/results|30d@390', text = '$7.90M', tile = 'fin.t_spreads';
  const approved = [`${state}|${text}|${tile} and fin.waterfall`];
  const f = { value: statement.spreads_paid, unit: 'usd' }, cards = { [tile]: f, 'fin.waterfall': f };
  const run = (overrides, key = state, label = text) => residency(page({ [label]: { ...cards, ...overrides } }, key), approved);
  assert.equal(run({}).waived.length, 1);
  assert.equal(run({ 'other.card': f }).repeated.length, 2);
  for (const r of [run({}, 'overview|30d@390'), run({}, 'financials/results|90d@390'),
    run({}, 'financials/results|30d@1440'), run({}, state, '$7.91M'), run({ [tile]: { value: null } }),
    run({ [tile]: { ...f, unit: 'count' } }), run({ [tile]: { ...f, value: f.value + 0.001 } })])
    assert.equal(r.repeated.length, 1);
});

test('an equal-looking previous column cannot supply the current mark, nor can another dataset', () => {
  const state = scene(), bars = state.cards[0].barEnds;
  bars.push({ text: '$7.90M', value: 7898584, unit: 'usd', field: null });
  assert.equal(reportOverlap(state).matches.length, 4);
  bars.shift();
  assert.equal(reportOverlap(state).matches.length, 3);
  assert.equal(reportOverlap(state).errors.length, 1);
  for (const id of ['fin.t_spreads', 'fin.waterfall']) {
    const other = scene();
    other.catalog.set(id, { ...other.catalog.get(id), file: 'unrelated' });
    assert.ok(!reportOverlap(other).matches.some(m => m.id === 'fin.t_spreads'));
    assert.ok(reportOverlap(other).errors.length);
  }
});
// one page state: text -> { card: { value, unit } }
const page = (figures, state = 'overview|90d@1440') => new Map(Object.entries(figures).map(([text, cards]) => [`${state}|${text}`, new Map(Object.entries(cards))]));

test('the same text from different values is a chance match: a warning naming both cards and both values', () => {
  const r = residency(page({ '$71.0M': { 'ov.t_revenue': { value: 71012345.67, unit: 'usd' }, 'ov.vault': { value: 70951234.12, unit: 'usd' } } }), [], kind);
  assert.deepEqual(r.repeated, []);
  assert.deepEqual(r.chance, ['overview: $71.0M on tile ov.t_revenue and tile ov.vault (ov.t_revenue 71012345.67, ov.vault 70951234.12) (at 90d)']);
});

test('the same text from the same value is one figure printed twice: it blocks', () => {
  const r = residency(page({ '$14.9M': { 'tr.a': { value: 14861041.004, unit: 'usd' }, 'tr.b': { value: 14861041, unit: 'usd' } } }), [], kind);
  assert.deepEqual(r.repeated, ['overview: $14.9M on tile tr.a and tile tr.b (at 90d)']);
  assert.deepEqual(r.chance, []);
  // a share or a ratio agrees to the four decimals its files carry, not to the cent
  assert.ok(agree({ value: 0.62801, unit: 'pct' }, { value: 0.62804, unit: 'pct' }));
  assert.ok(!agree({ value: 0.6280, unit: 'pct' }, { value: 0.6282, unit: 'pct' }));
  assert.ok(agree({ value: 100.004, unit: 'usd' }, { value: 100, unit: 'usd' }) && !agree({ value: 100.01, unit: 'usd' }, { value: 100, unit: 'usd' }));
});

test('a figure that carries no value falls back to the text rule and blocks', () => {
  const r = residency(page({ '$71.0M': { 'ov.t_revenue': { value: 71012345.67, unit: 'usd' }, 'ov.vault': { value: null, unit: null } } }), [], kind);
  assert.deepEqual(r.repeated, ['overview: $71.0M on tile ov.t_revenue and tile ov.vault (at 90d)']);
  // three cards: any two agreeing is a repeat, whatever the third
  const three = residency(page({ '$5.00M': { a: { value: 5e6, unit: 'usd' }, b: { value: 5e6, unit: 'usd' }, c: { value: 4.996e6, unit: 'usd' } } }), [], kind);
  assert.equal(three.repeated.length, 1);
});

test('a waived pair is still a repeat the owner allows; a chance match needs no waiver; short figures only warn', () => {
  const waived = ['tr.t_onchain and tr.t_reported'];
  const r = residency(page({
    '$14.9M': { 'tr.t_onchain': { value: 14861041, unit: 'usd' }, 'tr.t_reported': { value: 14861041, unit: 'usd' } },
    '$71.0M': { 'ov.t_revenue': { value: 71012345.67, unit: 'usd' }, 'ov.vault': { value: 70951234.12, unit: 'usd' } },
    '12': { x: { value: 12, unit: 'count' }, y: { value: 12, unit: 'count' } },
  }, 'treasury|90d@1440'), waived, kind);
  assert.deepEqual(r.repeated, []);
  assert.deepEqual(r.waived, ['treasury: $14.9M on tile tr.t_onchain and tile tr.t_reported (at 90d)']);
  assert.equal(r.chance.length, 1);
  assert.deepEqual(r.short, ['treasury: 12 on tile x and tile y (at 90d)']);
  // the same pair over several ranges is one line naming them
  const twice = new Map([...page({ '$71.0M': { a: { value: 1, unit: 'usd' }, b: { value: 1, unit: 'usd' } } }), ...page({ '$71.0M': { a: { value: 1, unit: 'usd' }, b: { value: 1, unit: 'usd' } } }, 'overview|30d@390')]);
  assert.deepEqual(residency(twice, [], kind).repeated, ['overview: $71.0M on tile a and tile b (at 90d, 30d)']);
});

test('the page carries each headline figure\'s value, the check reads it, and the chance pair has no waiver left', async () => {
  const read = f => readFile(new URL(`../${f}`, import.meta.url), 'utf8');
  const [card, render, accept] = await Promise.all([read('site/js/card.js'), read('qa/render.mjs'), read('qa/accept.json')]);
  // the one place a page's headline figure is printed (stat tiles and chart headlines), and the waterfall's bar ends
  assert.match(card, /h\('span', \{ class: 'hl-v', 'data-value': num \? String\(hd\.value\) : null, 'data-unit'/);
  assert.match(card, /text: fmt\(v, cfg\.unit\), value: v, unit,/);
  assert.match(render, /f\.dataset\.value/);
  assert.match(render, /residency\(found\.headline, waived, kind\)/);
  const pairs = JSON.parse(accept).headline.map(w => [...w.cards].sort().join(' and '));
  assert.ok(!pairs.includes('ov.t_revenue and ov.vault'));
  assert.ok(pairs.includes('tr.t_onchain and tr.t_reported'));
});

// ---- audit B32 (5 Dec 2026): values are judged pair by pair, and the owner's waiver covers its own pair only
test('two cards printing $42 from the same value are one figure printed twice: it blocks, short as the text is', () => {
  const r = residency(page({ '$42': { 'a.x': { value: 42, unit: 'usd' }, 'b.y': { value: 42.001, unit: 'usd' } } }), [], kind);
  assert.deepEqual(r.repeated, ['overview: $42 on tile a.x and tile b.y (at 90d)']);
  assert.deepEqual(r.short, []);
  // a short figure whose value has under three digits at the precision it agrees to stays a warning: two counts of 12,
  // two zeros, a ratio of 0.0042 printed 0.004x (42 at four decimals), or a short figure with no value
  for (const [text, a, b] of [['12', { value: 12, unit: 'count' }, { value: 12, unit: 'count' }], ['$0', { value: 0, unit: 'usd' }, { value: 0, unit: 'usd' }],
    ['4x', { value: 0.0042, unit: 'ratio' }, { value: 0.0042, unit: 'ratio' }], ['$42', { value: null, unit: null }, { value: 42, unit: 'usd' }]]) {
    const s = residency(page({ [text]: { 'a.x': a, 'b.y': b } }), [], kind);
    assert.deepEqual([s.repeated, s.short.length], [[], 1], text);
  }
});

test('a third card that only prints alike does not join a waived pair: the pair is waived, the third is chance', () => {
  const waived = ['tr.t_onchain and tr.t_reported'];
  const r = residency(page({ '$14.9M': { 'tr.t_onchain': { value: 14861041, unit: 'usd' }, 'tr.t_reported': { value: 14861041, unit: 'usd' },
    'tr.other': { value: 14900000, unit: 'usd' } } }, 'treasury|90d@1440'), waived, kind);
  assert.deepEqual(r.repeated, []);
  assert.deepEqual(r.waived, ['treasury: $14.9M on tile tr.t_onchain and tile tr.t_reported (at 90d)']);
  assert.deepEqual(r.chance, ['treasury: $14.9M on tile tr.other and tile tr.t_onchain (tr.other 14900000, tr.t_onchain 14861041) (at 90d)',
    'treasury: $14.9M on tile tr.other and tile tr.t_reported (tr.other 14900000, tr.t_reported 14861041) (at 90d)']);
});

test('a third card equal to one of a waived pair blocks, and the line names that pair', () => {
  const waived = ['tr.t_onchain and tr.t_reported'];
  const r = residency(page({ '$14.9M': { 'tr.t_onchain': { value: 14861041, unit: 'usd' }, 'tr.t_reported': { value: 14861041, unit: 'usd' },
    'tr.other': { value: 14861041.002, unit: 'usd' } } }, 'treasury|90d@1440'), waived, kind);
  assert.deepEqual(r.repeated, ['treasury: $14.9M on tile tr.other and tile tr.t_onchain (at 90d)',
    'treasury: $14.9M on tile tr.other and tile tr.t_reported (at 90d)']);
  assert.deepEqual(r.waived, ['treasury: $14.9M on tile tr.t_onchain and tile tr.t_reported (at 90d)']);
  // and a third card without a value blocks against each of the pair
  const bare = residency(page({ '$14.9M': { 'tr.t_onchain': { value: 14861041, unit: 'usd' }, 'tr.t_reported': { value: 14861041, unit: 'usd' },
    'tr.other': { value: null, unit: null } } }, 'treasury|90d@1440'), waived, kind);
  assert.equal(bare.repeated.length, 2);
});
