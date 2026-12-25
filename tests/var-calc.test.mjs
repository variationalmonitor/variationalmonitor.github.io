// The points calculator on Token, $VAR (site/js/calc.js): reading what a reader types, value per point, value of a
// balance, and the FDV and points choices it offers. Also the `price` unit the page prints them in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAmount, perPoint, balanceValue, fdvChoices, pointsChoices, estimateAllocation } from '../site/js/calc.js';
import { fmt } from '../site/js/format.js';
import { readFile } from 'node:fs/promises';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} is not ${b}`);

test('typed amounts: commas, spaces, a dollar sign and K, M, B or T are read; anything else is not a number', () => {
  assert.equal(parseAmount('12,500'), 12500);
  assert.equal(parseAmount(' 12 500 '), 12500);
  assert.equal(parseAmount('$1.5B'), 1.5e9);
  assert.equal(parseAmount('2b'), 2e9);
  assert.equal(parseAmount('750k'), 750000);
  assert.equal(parseAmount('.5M'), 500000);
  assert.equal(parseAmount('0'), 0);
  assert.equal(parseAmount('1,234,567.89'), 1234567.89);
  for (const bad of ['1,5B', '1,,500', '12 34', '1,234_500', '2.5,0M']) assert.equal(parseAmount(bad), null, bad);
  for (const bad of ['', '   ', null, undefined, '-5', 'abc', '1.2.3', '5x', '1e9']) assert.equal(parseAmount(bad), null, String(bad));
});

test('value per point is FDV times the Genesis Distribution share, divided by points', () => {
  close(perPoint(1e9, 0.32, 1e7), 32);
  // the figures of 30 Nov 2026: Polymarket-implied median, 32%, the points Variational has announced
  close(perPoint(1142299388.69, 0.32, 9917849.88), 36.856356, 1e-7);
  // the pipeline's arithmetic, in the same order (pipeline/reports/var.py per_point)
  assert.equal(perPoint(1142299388.69, 0.32, 9917849.88), (1142299388.69 * 0.32) / 9917849.88);
  for (const bad of [[0, 0.32, 1e7], [1e9, 0, 1e7], [1e9, 0.32, 0], [null, 0.32, 1e7], [1e9, 0.32, null], [-1, 0.32, 1e7], [NaN, 0.32, 1]]) {
    assert.equal(perPoint(...bad), null, JSON.stringify(bad));
  }
});

test('value of a balance is points times value per point; a zero balance is worth zero, a missing one nothing', () => {
  close(balanceValue(1000, 36.8564), 36856.4);
  assert.equal(balanceValue(0, 36.8564), 0);
  assert.equal(balanceValue(null, 36.8564), null);
  assert.equal(balanceValue(1000, null), null);
  assert.equal(balanceValue(-1, 36.8564), null);
});

const VAR = {
  fdv: 1142299388.69, genesis_share: 0.32, points: { total: 9917849.88 },
  calc: { strikes: [{ label: '$500M', fdv: 5e8, p: 0.9 }, { label: '$1B', fdv: 1e9, p: 0.605 }] },
};

test('the FDV choices are the implied median, then Polymarket strikes, then Custom', () => {
  const c = fdvChoices(VAR);
  assert.deepEqual(c.map(o => o.v), ['median', 's500000000', 's1000000000', 'custom']);
  assert.deepEqual(c.map(o => o.label), ['Implied median', '$500M', '$1B', 'Custom']);
  assert.equal(c[0].fdv, VAR.fdv);
  assert.equal(c[3].fdv, null);
  // no Polymarket median: Custom only, so the reader is never shown an FDV nobody published
  assert.deepEqual(fdvChoices({ ...VAR, fdv: null, calc: { strikes: [] } }).map(o => o.v), ['custom']);
  assert.deepEqual(fdvChoices(null).map(o => o.v), ['custom']);
});

test('points choices: the announced total, or the reader\'s own', () => {
  assert.deepEqual(pointsChoices(VAR), [{ v: 'announced', label: 'Announced', points: 9917849.88 }, { v: 'custom', label: 'Custom', points: null }]);
  assert.deepEqual(pointsChoices({}).map(o => o.v), ['custom']);
});

test('the price unit: as USD from $1, four significant digits below it, one colour of text', () => {
  assert.equal(fmt(36.8564, 'price'), '$36.86');
  assert.equal(fmt(0.651234, 'price'), '$0.6512');
  assert.equal(fmt(0.004123, 'price'), '$0.004123');
  assert.equal(fmt(12345, 'price'), '$12.3K');
  assert.equal(fmt(0.5, 'price', { axis: true }), '$0.5');
  assert.equal(fmt(0, 'price'), '$0');
});

test('the calculator card computes with calc.js only', async () => {
  // the card's figures come from calcFigures, which reads the reader's entries through parseAmount and the choices
  const src = await readFile(new URL('../site/js/card.js', import.meta.url), 'utf8');
  assert.match(src, /import \{ parseAmount, perPoint, balanceValue, fdvChoices, pointsChoices, estimateAllocation \} from '\.\/calc\.js';/);
  assert.match(src, /const pp = perPoint\(fdv, view\.share, points\);/);
});

test('Genesis units and value use the same gross denominator before deductions', () => {
  const estimate = (input, cut) => estimateAllocation(320e6, 10517849.88, input, cut);
  const before = estimate('1,000', '');
  const after = estimate('1,000', '100');
  close(before.tokens, 320e6 * 1000 / 10517849.88);
  close(after.tokens, before.tokens * 0.9);
  close(balanceValue(after.eligible, perPoint(894427191, 0.32, 10517849.88)), after.tokens * 894427191 / 1e9);
  assert.equal(estimate('1k', '1k').tokens, 0);
  assert.equal(estimate('2.3', '1.3').eligible, 1);
  assert.equal(estimate('1.4', '0.4').eligible, 1);
  for (let cents = 0; cents < 10000; cents++) {
    assert.equal(estimate((cents + 100) / 100, cents / 100).eligible, 1);
  }
  assert.equal(estimate('0.00114k', '0.14').eligible, 1);
  assert.equal(estimate('1.14', '0.14000000000000001').error, 'minimum');
  assert.equal(estimate('1.4', '0.40001').error, 'minimum');
  assert.equal(estimate('1', '2').error, 'slashed');
  assert.equal(estimate('11M', '0').error, 'balance');
  assert.equal(estimate('10,517,849.88', '0').tokens, 320e6);
  assert.equal(estimate('10.51784988M', '').tokens, 320e6);
  assert.equal(estimateAllocation(320e6, 1e10, '1', '').tokens, 0.032);
  for (const bad of ['1,5', '-1', 'abc', 'Infinity', '<img>', '1e3']) {
    assert.equal(estimate('100', bad).tokens, null);
    assert.equal(estimate(bad, '').tokens, null);
  }
  for (const bad of [0, -1, null, NaN, Infinity, 0.99]) {
    assert.equal(estimateAllocation(320e6, bad, '100', '0').tokens, null);
  }
  assert.equal(estimate('', '0').tokens, null);
  assert.equal(estimateAllocation(null, 1e7, '5', '').tokens, null);
});
