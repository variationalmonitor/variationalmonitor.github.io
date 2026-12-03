// The $VAR page's launch state (spec 21, phase 1): clean data only, one page with two states, the rehearsal file read
// as the cards read it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fmt } from '../site/js/format.js';
import { frame } from '../site/js/data.js';
import { CATALOG, PAGES } from '../site/js/catalog.js';

const page = PAGES.find(p => p.id === 'token/var');
const cards = state => CATALOG.filter(c => c.tab === 'token/var' && (!c.state || c.state === state)).map(c => c.id);
const words = s => String(s || '').split(/\s+/).filter(Boolean).length;

test('token amounts are compact from 10,000, without a currency sign', () => {
  assert.equal(fmt(11130761.44, 'tokens'), '11.1M');
  assert.equal(fmt(857777.08, 'tokens'), '858K');
  assert.equal(fmt(5000, 'tokens'), '5,000');
  assert.equal(fmt(0, 'tokens'), '0');
});

test('the page has two states, and the before-launch page is what it was', () => {
  assert.deepEqual(page.state, { file: 'var_live', live: 'token', ranges: ['7d', '30d', '90d', 'all'], range: 'all', span: 'hourly.ts' });
  assert.equal(page.tag, 'Not Live');
  assert.deepEqual(cards('before'), ['var.t_points', 'var.t_fdvrev', 'var.t_inflow', 'var.fdv', 'var.launch', 'var.alloc', 'var.calc', 'var.unlock', 'var.multiples']);
  assert.deepEqual(cards('live'), ['var.t_price', 'var.t_volume', 'var.t_burn24', 'var.t_claimed', 'var.burn', 'var.claimed', 'var.top', 'var.where', 'var.unlock', 'var.price']);
});

test('the live cards are clean data: no valuation, no sentence on the face, figures from var_live', () => {
  const live = CATALOG.filter(c => c.state === 'live');
  for (const c of live) {
    assert.equal(c.file, 'var_live', c.id);
    const face = [c.title, c.titleShort, c.figure && c.figure.label, c.headline && c.headline.label, ...(c.rates || []).map(r => r.label), c.tape && c.tape.title]
      .concat((c.columns || []).map(x => x.label)).filter(Boolean).join(' | ');
    assert.doesNotMatch(face + ' ' + c.info, /\b(FDV|market cap|Polymarket|valuation|multiple|implied)\b/i, c.id);
    assert.doesNotMatch(c.title, /[:?]/, c.id);
    assert.ok(words(c.title) <= 7, c.id);
    assert.ok(words(c.info) <= 50, `${c.id}: ${words(c.info)} words`);
    for (const part of face.split(' | ')) assert.doesNotMatch(part, /\.\s|\.$/, `${c.id}: "${part}" reads as a sentence`);
  }
});

test('the rehearsal file reads as the cards read it: daily burns by day, the hourly series on the half-hour grid', async () => {
  const doc = JSON.parse(await readFile(new URL('../preview/var-rehearsal.json', import.meta.url), 'utf8'));
  const daily = frame(doc, 'sub:daily'), hourly = frame(doc, 'sub:hourly');
  assert.equal(daily.grain, 'd');
  assert.equal(daily.dates.length, doc.daily.dates.length);
  assert.equal(hourly.grain, 'i');
  assert.equal(hourly.col('price').filter(v => v != null).length, doc.hourly.price.filter(v => v != null).length);
  // the lead card's headline and its tile are different figures (the gate blocks two that print the same)
  assert.notEqual(doc.burn.tokens, doc.burn.last_24h);
  assert.equal(doc.burn.list.length, doc.burn.transfers);
});
