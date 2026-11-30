// Market Share (30 Nov 2026): the page sits under Omni after Markets, its cards keep the owner's copy rules, and its
// series resolve on a share.json of the builder's shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NAV, PAGES, CATALOG, cardsOf, assertResidency } from '../site/js/catalog.js';
import { frame } from '../site/js/data.js';

const omni = NAV.flatMap(g => g.pages).find(p => p.product && p.label === 'Omni');
// the page's own cards (share.json); beneath them the Hyperliquid by-market cards (venues.json, the additions branch)
const cards = cardsOf('omni/share').filter(c => c.file === 'share');

test('Market Share is the Omni page after Markets, and nothing before it moved', () => {
  const ids = omni.pages.map(p => p.id);
  assert.deepEqual(ids.slice(0, 2), ['omni/markets', 'omni/share']);
  assert.deepEqual(ids.slice(2), ['omni/execution', 'omni/accounts', 'omni/deposits', 'omni/olp']);
  const page = PAGES.find(p => p.id === 'omni/share');
  assert.equal(page.label, 'Market Share');
  assert.equal(page.section, 'Omni');
  // the peers card stays where it was
  assert.equal(CATALOG.find(c => c.id === 'mk.peers').tab, 'overview');
});

test('four tiles, four charts and the ranked table, in the copy rules', () => {
  assert.deepEqual(cards.map(c => c.form || 'time'), ['stat', 'stat', 'stat', 'stat', 'time', 'time', 'time', 'time', 'rows']);
  for (const c of cards) {
    assert.equal(c.file, 'share', c.id);
    assert.ok(!/[:\u00b7]/.test(c.title), `${c.id}: a colon or middle dot in the title`);
    assert.ok(!/\u00b7/.test(c.info), `${c.id}: a middle dot in the info text`);
    assert.equal(c.title[0], c.title[0].toUpperCase(), c.id);
    // sentence case: after the first word only names keep their capital
    for (const w of c.title.split(/\s+/).slice(1)) assert.ok(w === w.toLowerCase() || /^(Hyperliquid|Binance|DEXs),?$/.test(w), `${c.id}: ${w}`);
    assert.ok(c.title.split(/\s+/).length <= 7, c.id);
    assert.ok(c.info.split(/\s+/).length <= 50, `${c.id}: ${c.info.split(/\s+/).length} words`);
    assert.ok(!c.headline || c.form === 'stat', `${c.id}: a chart carries no headline`);
  }
  assert.deepEqual(assertResidency(), []);
  // after the ranked table: the Hyperliquid by-market cards, in their order, all read only when near the window
  const all = cardsOf('omni/share').map(c => c.id);
  assert.deepEqual(all.slice(all.indexOf('sh.table') + 1), ['vs.won', 'vs.lead', 'vs.share', 'vs.volume', 'vs.oi', 'vs.table']);
  assert.ok(cardsOf('omni/share').filter(c => c.file === 'venues').every(c => c.lazy && !c.only));
});

test('the series resolve on a share.json, and exchanges with one day draw as a cross-section', () => {
  const dates = ['2026-11-28', '2026-11-29', '2026-11-30'];
  const s = {
    dates,
    volume_7d: { binance: [0.03, 0.035, null], okx: [0.09, 0.1, null], bybit: [0.16, 0.17, null], hyperliquid: [0.24, 0.24, null], aster: [1.3, 1.33, null], lighter: [0.95, 0.95, null] },
    oi: { binance: [null, null, 0.0252], okx: [null, null, 0.1013], bybit: [null, null, 0.1284], hyperliquid: [0.13, 0.13, null], aster: [0.62, 0.63, null], lighter: [1.2, 1.22, null] },
    latest: { tiles: { vol_hyperliquid: 0.2631 }, rows: [{ key: 'omni', omni: true }] },
  };
  const fr = frame(s);
  for (const c of cards.filter(x => x.series)) for (const ser of c.series) assert.ok(fr.col(ser.col), `${c.id}: ${ser.col}`);
  const ex = cards.find(c => c.id === 'sh.oi_ex');
  assert.equal(ex.series.map(x => fr.col(x.col).filter(v => v != null).length).reduce((a, b) => Math.max(a, b)), 1);
  assert.equal(ex.category, 'Venue');
  assert.equal(cards.find(c => c.id === 'sh.table').mark, 'omni');
});
