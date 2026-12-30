import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOG, byId } from '../site/js/catalog.js';
import { announcementState, termsUnderReview } from '../qa/var-review.mjs';

const rows = [{ label: 'Genesis distribution', pct: 0.32 }, { label: 'Others', pct: 0.68 }];
const token = { allocation: rows };
const file = { announcement: null, unlock: { status: 'unverified', rows } };
const pending = { id: 'var.calc', title: 'Points calculator', empty: true, nodata: 'Pending verification',
  reviewOnly: true, figures: [], plots: [], rows: 0, cells: 0 };

test('review requires an explicit hold, matching allocations and no published announcement or terms', () => {
  assert.equal(termsUnderReview(file, structuredClone(token)), true);
  for (const f of [null, {}, { unlock: file.unlock }, { ...file, announcement: { supply: 1e9 } },
    { ...file, unlock: { rows, status: 'unknown' } }, { ...file, unlock: { ...file.unlock, team_lock_months: 12 } }]) {
    assert.equal(termsUnderReview(f, token), false);
  }
  for (const allocation of [null, [], rows.slice(1), rows.slice().reverse(), [{ label: 'X', pct: 2 }]]) {
    assert.equal(termsUnderReview(file, { allocation }), false);
  }
});

test('only the four prelaunch cards can show a review notice and only while withheld', () => {
  const cards = CATALOG.filter(c => c.requiresAnnouncement);
  assert.deepEqual(cards.map(c => c.id), ['var.t_supply', 'var.t_genesis', 'var.launch', 'var.calc']);
  for (const entry of cards) {
    const card = { ...pending, id: entry.id, title: entry.title };
    for (const suffix of ['', '/buyback', '/genesis', '/holders']) {
      const url = '/token/var' + suffix + '?range=30d';
      assert.equal(announcementState(entry, card, true, true, url), 'pending');
      assert.equal(announcementState(entry, card, true, false, url), 'invalid');
    }
    for (const url of ['/overview', '/token/rewards', '/token/var/other', '/token/various']) {
      assert.equal(announcementState(entry, card, true, true, url), 'invalid');
    }
    assert.equal(announcementState({ ...entry, tab: 'overview' }, card, true, true, '/token/var'), 'invalid');
    assert.equal(announcementState({ ...entry, state: 'live' }, card, true, true, '/token/var'), 'invalid');
    assert.equal(announcementState(entry, card, false, true, '/token/var'), 'invalid');
    assert.equal(announcementState(entry, { ...card, empty: false, reviewOnly: false }, false, true, '/token/var'), 'ordinary');
    assert.ok(entry.definition && !/\d/.test(entry.definition), 'static definitions contain no dated terms');
  }
  for (const entry of CATALOG.filter(c => !c.requiresAnnouncement)) {
    assert.equal(announcementState(entry, { ...pending, id: entry.id }, true), 'ordinary');
  }
});

test('missing notice, old values, interactive remnants and concealed data still block', () => {
  for (const bad of [{ empty: false }, { title: '' }, { title: 'TGE on 20 January 2027' }, { loading: true }, { nodata: 'No data yet' },
    { reviewOnly: false }, { figures: [{ value: 320e6 }] }, { rows: 1 }, { cells: 1 }, { plots: [{}] }]) {
    assert.equal(announcementState(byId(pending.id), { ...pending, ...bad }, true, true, '/token/var'), 'invalid');
  }
});
