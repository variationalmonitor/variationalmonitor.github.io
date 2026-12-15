// Crypto as one segment on the Markets cards (owner, 2 Dec 2026): the page adds a group scope's crypto bands into one
// Crypto band, and no card draws reported two-week averages in a style of their own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { frame, sumCols } from '../site/js/data.js';
import { CATALOG } from '../site/js/catalog.js';

test('the crypto bands add up to one column, in whole cents, null where none holds a value', () => {
  // a scope file: all crypto on the first two days, the split after, a day missing from the file, then no crypto
  const file = {
    dates: ['2026-01-22', '2026-01-23', '2026-01-24', '2026-01-26', '2026-01-27'],
    volume: { bands: {
      all_crypto: [10.1, 20.2, null, null, null],
      crypto_majors: [null, null, 1.1, 3.3, null],
      other_crypto: [null, null, 2.2, 0, null],
    } },
  };
  const fr = frame(file);
  const cols = ['all_crypto', 'crypto_majors', 'other_crypto'].map(k => fr.col(`volume.bands.${k}`));
  assert.deepEqual(fr.dates, ['2026-01-22', '2026-01-23', '2026-01-24', '2026-01-25', '2026-01-26', '2026-01-27']);
  assert.deepEqual(sumCols(cols), [10.1, 20.2, 3.3, null, 3.3, null]);
  assert.equal(sumCols([null, fr.col('volume.bands.none')]), null);
  assert.equal(sumCols([[null, null]]), null);
});

test('no card draws reported two-week averages apart, and the bands name crypto once', async () => {
  for (const id of ['ov.volume', 'mk.volume']) assert.equal(CATALOG.find(c => c.id === id).averaged, undefined, id);
  const card = await readFile(new URL('../site/js/card.js', import.meta.url), 'utf8');
  for (const gone of ['Crypto majors', 'Other crypto', 'All crypto', 'Two-week average', 'cfg.averaged']) assert.ok(!card.includes(gone), gone);
  // on Markets crypto is named to match TradFi perpetuals; Overview's split keeps Crypto and TradFi
  assert.match(card, /\['crypto', 'Crypto perpetuals', 'blue'\]/);
  assert.deepEqual(CATALOG.find(c => c.id === 'ov.volume').splitBy.parts.map(p => p.label), ['Crypto', 'TradFi']);
});

test('the Markets and Retention cards reserve a row when a view has no legend', () => {
  const held = CATALOG.filter(c => c.legendRow).map(c => c.id).sort();
  assert.deepEqual(held, ['mk.oi', 'mk.volume', 'rt.activity', 'rt.trend']);
});
