// Market Share (30 Nov 2026): the page sits under Omni after Markets, its cards keep the owner's copy rules, and its
// series resolve on a share.json of the builder's shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NAV, PAGES, CATALOG, cardsOf, assertResidency } from '../site/js/catalog.js';
import { frame } from '../site/js/data.js';

// coverage.js loads the site's UI helpers, which install browser event listeners at import.
globalThis.document ??= { addEventListener() {} };
globalThis.window ??= { addEventListener() {} };
const { COVERAGE, coverageWindow } = await import('../site/js/coverage.js');

const omni = NAV.flatMap(g => g.pages).find(p => p.product && p.label === 'Omni');
// the page's cards (share.json)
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
    // sentence case: after the first word only names and acronyms keep their capital
    for (const w of c.title.split(/\s+/).slice(1)) assert.ok(w === w.toLowerCase() || /^(Hyperliquid|Binance|CEXs|DEXs),?$/.test(w), `${c.id}: ${w}`);
    assert.ok(c.title.split(/\s+/).length <= 7, c.id);
    assert.ok(c.info.split(/\s+/).length <= 50, `${c.id}: ${c.info.split(/\s+/).length} words`);
    assert.ok(!c.headline || c.form === 'stat', `${c.id}: a chart carries no headline`);
  }
  assert.deepEqual(assertResidency(), []);
  // the ranked table closes the page: the overview across venues, with no block of cards on a single venue
  // (the owner removed the Hyperliquid by-market cards on 1 Dec 2026)
  const all = cardsOf('omni/share').map(c => c.id);
  assert.deepEqual(all.slice(all.indexOf('sh.table') + 1), []);
  assert.ok(cardsOf('omni/share').every(c => c.file === 'share'));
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

const exchangeShare = COVERAGE[cards.find(c => c.id === 'sh.vol_ex').coverage];
const dexOiShare = COVERAGE[cards.find(c => c.id === 'sh.oi_dex').coverage];

test('volume titles distinguish per-venue and combined shares', () => {
  const cex = cards.find(c => c.id === 'sh.vol_ex');
  const dex = cards.find(c => c.id === 'sh.vol_dex');
  assert.equal(cex.title, 'Volume against CEXs, 7-day average');
  assert.equal(COVERAGE[cex.coverage].title, 'Omni volume share against CEXs, 7-day average');
  assert.equal(COVERAGE[dex.coverage].title, 'Omni volume share against perp DEXs, 7-day average');
});

function shareLevels() {
  const dates = Array.from({ length: 11 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
  const column = value => dates.map(() => value);
  const block = (own, rivals) => ({
    dates: [...dates], omni: column(own),
    venues: Object.entries(rivals).map(([key, value]) => ({ key, values: column(value), pct: column(0.9999) })),
  });
  const volume = block(10.01, { binance: 100.01, okx: 20.5, bybit: 21, hyperliquid: 200 });
  volume.omni[9] = 20.02;
  volume.omni[10] = 100;
  volume.venues.find(v => v.key === 'okx').values[4] = null;
  const oi = block(4, { hyperliquid: 8, aster: 6, lighter: 2, binance: 200 });
  oi.omni[9] = 5;
  oi.omni[10] = 100;
  oi.venues.find(v => v.key === 'hyperliquid').values[5] = null;
  return { volume_7d: volume, oi_dex: oi, oi_exchange: block(999, { binance: 999, okx: 999, bybit: 999 }) };
}

test('the three configured share views use their own archive and exchange OI stays per venue', () => {
  const dexVolumeShare = COVERAGE[cards.find(c => c.id === 'sh.vol_dex').coverage];
  assert.deepEqual(dexVolumeShare.files, ['fixed-basket-volume']);
  assert.equal(dexVolumeShare.includeReferenceDay, true);
  assert.equal(cards.find(c => c.id === 'sh.oi_ex').coverage, undefined);
  for (const spec of [exchangeShare, dexOiShare]) {
    assert.deepEqual(spec.files, ['share_levels']);
    assert.equal(spec.view, 'four-venue');
    assert.equal(spec.original, 'Per venue');
    assert.equal(spec.label, 'Four-venue share');
    assert.equal(coverageWindow('7d', '2026-12-11', !spec.includeReferenceDay).end, '2026-12-10');
  }
});

test('exchange volume uses aligned seven-day sums in cents and compares complete window end dates', () => {
  const window = coverageWindow('30d', '2026-12-11', !exchangeShare.includeReferenceDay);
  const result = exchangeShare.build([shareLevels()], window, { compare: '7' });
  const { view } = result;
  assert.equal(result.asOf, '2026-12-10');
  assert.equal(view.x.at(-1).key, '2026-12-10');
  assert.equal(view.unitLabel, '7D volume');
  assert.equal(view.series[0].draw[4], null);
  assert.equal(view.series[0].breaks, true);
  assert.equal(view.emptyTip(4), 'Incomplete four-venue window');
  assert.equal(view.headline.value, 2002 / 16153);
  assert.equal(view.plotSummary.date, '2026-12-03');
  assert.equal(view.plotSummary.change, 2002 / 16153 - 1001 / 15152);
  assert.deepEqual(view.tipExtra.map(t => [t.label, t.values.at(-1), t.values[4]]), [
    ['Combined 7D volume', 161.53, null], ['Omni 7D volume', 20.02, null],
  ]);
});

test('perp DEX open interest uses each UTC day-end and no volume or exchange input', () => {
  const window = coverageWindow('7d', '2026-12-11', !dexOiShare.includeReferenceDay);
  const result = dexOiShare.build([shareLevels()], window, {});
  const { view } = result;
  assert.equal(result.asOf, '2026-12-10');
  assert.deepEqual(view.x.map(point => point.key), shareLevels().oi_dex.dates.slice(3, 10));
  assert.equal(view.unitLabel, 'Open interest');
  assert.equal(view.series[0].draw[2], null);
  assert.equal(view.series[0].path[2], null);
  assert.equal(view.emptyTip(2), 'Incomplete four-venue observation');
  assert.equal(view.headline.value, 5 / 21);
  assert.equal(view.plotSummary.date, '2026-12-04');
  assert.equal(view.plotSummary.change, 5 / 21 - 4 / 20);
  assert.deepEqual(view.tipExtra.map(t => [t.label, t.values.at(-1), t.values[2]]), [
    ['Combined open interest', 21, null], ['Omni open interest', 5, null],
  ]);
});

test('known zero is preserved and incomplete dates cannot produce a partial basket', () => {
  const window = coverageWindow('7d', '2026-12-11', !dexOiShare.includeReferenceDay);
  const levels = shareLevels();
  levels.oi_dex.omni.fill(null);
  levels.oi_dex.omni[7] = 0;
  const { view } = dexOiShare.build([levels], window, {});
  assert.deepEqual(view.x.map(point => point.key), ['2026-12-08']);
  assert.deepEqual(view.series[0].draw, [0]);
  assert.equal(view.series[0].gappy, true);
  assert.equal(view.headline.value, 0);
  assert.equal(view.headline.delta, null);
  for (const venue of levels.oi_dex.venues) venue.values[7] = 0;
  assert.deepEqual(dexOiShare.build([levels], window, {}), {});
});

test('four-venue shares reject malformed values and require the exact dated venue set', () => {
  const window = coverageWindow('30d', '2026-12-11', !exchangeShare.includeReferenceDay);
  for (const corrupt of [
    block => block.venues.shift(),
    block => block.venues.push(block.venues[0]),
    block => block.venues[0].values.pop(),
    block => { block.venues[0].values[6] = '100.01'; },
    block => { block.venues[0].values[6] = -1; },
    block => { block.venues[0].values[6] = 1.001; },
    block => { block.venues[0].values[6] = Number.MAX_SAFE_INTEGER; },
    block => { block.dates[6] = block.dates[7]; },
  ]) {
    const levels = shareLevels();
    corrupt(levels.volume_7d);
    assert.throws(() => exchangeShare.build([levels], window, {}), /Malformed coverage archive/);
  }
  const levels = shareLevels();
  delete levels.oi_dex;
  assert.throws(() => dexOiShare.build([levels], window, {}), /Malformed coverage archive/);
});
