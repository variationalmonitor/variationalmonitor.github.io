// The $VAR page's launch state (specs 21 and 26): clean data only, one page with two states, the rehearsal files read as
// the cards read them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fmt, RANGE_DAYS } from '../site/js/format.js';
import { frame, windowOf } from '../site/js/data.js';
import { xTicks } from '../site/js/ticks.js';
import { CATALOG, PAGES } from '../site/js/catalog.js';
import { PUBLISHERS, fillInfo } from '../site/js/publishers.js';

const page = PAGES.find(p => p.id === 'token/var');
const cards = state => CATALOG.filter(c => c.tab === 'token/var' && (!c.state || c.state === state)).map(c => c.id);
const words = s => String(s || '').split(/\s+/).filter(Boolean).length;
const read = async name => JSON.parse(await readFile(new URL(`../preview/${name}`, import.meta.url), 'utf8'));

test('token amounts are compact from 10,000, without a currency sign', () => {
  assert.equal(fmt(11130761.44, 'tokens'), '11.1M');
  assert.equal(fmt(857777.08, 'tokens'), '858K');
  assert.equal(fmt(5000, 'tokens'), '5,000');
  assert.equal(fmt(0, 'tokens'), '0');
});

test('the calendar and estimates appear only before launch', () => {
  assert.deepEqual(page.state, { file: 'var_live', live: 'token', ranges: ['24h', '7d', '30d', 'all'], range: 'all', span: 'hourly.ts' });
  assert.equal(page.tag, 'Not Live');
  assert.equal(RANGE_DAYS['24h'], 1);
  assert.deepEqual(cards('before'), ['var.t_supply', 'var.t_genesis', 'var.t_points', 'var.t_fdvrev', 'var.t_inflow', 'var.launch', 'var.calc', 'var.fdv', 'var.alloc', 'var.unlock', 'var.multiples']);
  // five tiles, the buyback third; $VAR price, then the buyback and burn, the Genesis Distribution and the holders; the
  // unlocks and the perp DEX tokens are not in the live state (the owner, 4 Dec 2026: "useless after tge")
  // since spec 37 the live state is a group of four pages; each tile sits on the page it belongs to (the owner, 4 Dec
  // 2026: "they need to be moved where they belong"), Price keeps the price and the volume
  assert.deepEqual(cards('live'), ['var.t_price', 'var.t_volume', 'var.t_net', 'var.price', 'var.net', 'var.venues']);
  const on = tab => CATALOG.filter(c => c.tab === tab).map(c => c.id);
  assert.deepEqual(on('token/var/buyback'), ['var.t_burn24', 'var.t_burn_all', 'var.burn', 'var.burn_days']);
  assert.deepEqual(on('token/var/genesis'), ['var.t_claimed', 'var.t_recipients', 'var.t_held', 'var.t_venues', 'var.t_exited', 'var.claimed', 'var.where', 'var.bands', 'var.top', 'var.traded_again']);
  assert.deepEqual(on('token/var/holders'), ['var.t_holders', 'var.t_wallets', 'var.holders', 'var.holder_bands', 'var.holders_top']);
  assert.deepEqual(PAGES.filter(p => p.section === '$VAR').map(p => [p.id, p.label]),
    [['token/var', 'Price'], ['token/var/buyback', 'Buyback and Burn'], ['token/var/genesis', 'Genesis Distribution'], ['token/var/holders', 'Holders']]);
  assert.ok(PAGES.filter(p => p.section === '$VAR').every(p => JSON.stringify(p.state) === JSON.stringify(page.state)), 'one state for the group');
  assert.ok(!CATALOG.some(c => c.pointer && c.tab.startsWith('token/')), 'no copies on the $VAR pages');
  assert.equal(CATALOG.find(c => c.id === 'var.price').title, '$VAR price');
  assert.equal(CATALOG.find(c => c.id === 'var.burn').title, 'Buyback and burn');
  assert.equal(CATALOG.find(c => c.id === 'var.t_burn24').title, 'Buyback funds received, 24h');
  assert.equal(CATALOG.find(c => c.id === 'var.t_burn_all').title, 'Buyback funds received since launch');
  assert.ok(!CATALOG.find(c => c.id === 'var.t_burn24').titleShort && !CATALOG.find(c => c.id === 'var.t_burn_all').titleShort, 'the same title at every width');
  assert.equal(CATALOG.find(c => c.id === 'var.unlock').state, 'before');
  assert.ok(!CATALOG.some(c => c.form === 'index' || c.id === 'var.peers'));
});

test('the live cards are clean data: no valuation, no sentence on the face, figures from var_live', () => {
  const live = CATALOG.filter(c => c.state === 'live');
  for (const c of live) {
    assert.equal(c.file, c.id === 'var.traded_again' ? 'var_trading' : 'var_live', c.id);
    const face = [c.title, c.titleShort, c.figure && c.figure.label, c.figure && c.figure.or && c.figure.or.label, c.headline && c.headline.label,
      ...(c.rates || []).map(r => r.label), c.tape && c.tape.title, ...(c.controls || []).flatMap(k => k.options.map(o => o.label))]
      .concat((c.columns || []).map(x => x.label)).filter(Boolean).join(' | ');
    assert.doesNotMatch(face + ' ' + c.info, /\b(FDV|market cap|Polymarket|valuation|multiple|implied)\b/i, c.id);
    assert.doesNotMatch(c.title, /[:?]/, c.id);
    assert.ok(words(c.title) <= 7, c.id);
    // an info text naming the exchanges (publishers.js): within budget on every chain, and with none named
    for (const ch of [null, ...Object.keys(PUBLISHERS)]) assert.ok(words(fillInfo(c.info, ch)) <= 50, `${c.id} on ${ch}: ${words(fillInfo(c.info, ch))} words`);
    for (const part of face.split(' | ')) assert.doesNotMatch(part, /\.\s|\.$/, `${c.id}: "${part}" reads as a sentence`);
  }
  // the price card never prints the price (the tile does): its header is High, Low and Since launch
  const price = CATALOG.find(c => c.id === 'var.price');
  assert.equal(price.headline, undefined);
  assert.deepEqual(price.rates.map(r => r.path), ['market.high', 'market.low', 'market.since_launch']);
});

test('the rehearsal files read as the cards read them', async () => {
  for (const name of ['var-rehearsal.json', 'var-rehearsal-day1.json']) {
    const doc = await read(name);
    const daily = frame(doc, 'sub:daily'), hourly = frame(doc, 'sub:hourly');
    assert.equal(daily.grain, 'd', name);
    assert.equal(hourly.grain, 'i', name);
    assert.equal(hourly.col('held_share').filter(v => v != null).length, doc.hourly.held_share.length, name);
    assert.equal(hourly.col('holders').filter(v => v != null).length, doc.hourly.holders.length, name);
    assert.equal(doc.holders.count, doc.hourly.holders[doc.hourly.holders.length - 1], name);
    // the first trade is marked on the price chart, claiming opened on the claimed chart (it came before any trade)
    assert.deepEqual(doc.events.map(e => [e.label, e.on]).slice(0, 2), [['Claiming opened', 'claimed'], ['First trade', 'price']], name);
    // the last 24 hours of an hourly series are a time window, not the calendar day of its last point
    const w = windowOf(hourly, '24h');
    assert.ok(Date.parse(hourly.dates[w.i1]) - Date.parse(hourly.dates[w.i0]) <= 864e5, name);
    // the candles the price card reads: five-minute while young, hourly throughout
    assert.equal(doc.candles.m5.step, 5);
    assert.equal(doc.candles.h1.step, 60);
  }
  const day1 = await read('var-rehearsal-day1.json');
  assert.equal(day1.candles.m5.ts.length, 72);                  // six hours of five-minute candles
  assert.equal(day1.market.change_24h, null);
  const apr14 = await read('var-rehearsal.json');
  assert.ok(apr14.events.some(e => e.label === 'First burn' && e.on === 'price' && e.ts.startsWith('2026-04-03')));
  assert.equal(apr14.burn.spent_24h, null, 'what the buyback cost is not on chain for EDGE: the tile reads Tokens');
});

test('five-minute candles tick on whole hours', () => {
  const keys = Array.from({ length: 72 }, (_, i) => new Date(Date.UTC(2026, 2, 31, 12, 30 + 5 * i)).toISOString().slice(0, 16) + 'Z');
  const x = keys.map(k => ({ key: k }));
  const geo = { plotW: 1000, room: { left: 40, right: 12 }, place: i => (i + 0.5) * (1000 / 72), measure: t => t.length * 7 };
  const ticks = [...xTicks(x, 'i', 8, 'all', geo).values()];
  assert.ok(ticks.length >= 2, ticks.join(','));
  assert.ok(ticks.every(t => /^\d{2}:00$/.test(t)), ticks.join(','));
});

test('no label on the Buyback and Burn page begins with For (the owner, 4 Dec 2026)', () => {
  const labels = [];
  const walk = v => { if (typeof v === 'string') labels.push(v); else if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (k !== 'info' && k !== 'source') walk(x); };
  CATALOG.filter(c => c.tab === 'token/var/buyback').forEach(c => walk({ ...c, info: undefined }));
  assert.deepEqual(labels.filter(s => /^For\b/.test(s)), []);
  const usd = CATALOG.find(c => c.id === 'var.burn').controls[0].options.find(o => o.v === 'usd');
  assert.deepEqual(usd.set.series.map(s => s.label), ['Funds received', 'Spent']);
});

// The owner's rule 21 (4 Dec 2026): on a token page the concept is "buyback and burn"; the source ("Protocol Treasury",
// "revenue directed") goes in the info text, in the docs' own words, and the as-of label inside the info popover, never on
// a face: no title, tile or headline label, rate, unit line, table header, legend, control option, description or preview
// image (which prints the titles and headline labels).
test('the treasury\'s name only inside a token card\'s info, never on a face (the owner\'s rule 21)', async () => {
  const { readFileSync } = await import('node:fs');
  const banned = /protocol treasury|revenue directed/i;
  const faces = [];
  const walk = (v, where) => {
    if (typeof v === 'string') { if (banned.test(v)) faces.push(`${where}: ${v}`); return; }
    if (Array.isArray(v)) { v.forEach((x, k) => walk(x, `${where}[${k}]`)); return; }
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (!['info', 'source', 'asOfAlso'].includes(k)) walk(x, `${where}.${k}`);
  };
  CATALOG.filter(c => String(c.tab || c.route || '').startsWith('token/var')).forEach(c => walk(c, c.id));
  const pages = JSON.parse(readFileSync(new URL('../pipeline/config/pages.json', import.meta.url), 'utf8'));
  for (const block of ['pages', 'pages_live']) for (const [k, t] of Object.entries(pages[block] || {})) if (k.startsWith('token/var') && banned.test(t)) faces.push(`${block}.${k}: ${t}`);
  for (const [k, e] of Object.entries(pages.described || {})) if (k.startsWith('token/var') && banned.test(e.text || '')) faces.push(`described.${k}: ${e.text}`);
  assert.deepEqual(faces, []);
  assert.equal(pages.pages_live['token/var/buyback'], 'Funds received for $VAR buybacks over 24 hours and since launch, alongside confirmed token burns.');
});
