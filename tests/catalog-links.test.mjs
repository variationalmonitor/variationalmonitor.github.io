// Old card links (`?card=<id>`) keep landing on a card: every alias names a card the catalog has.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOG, CARD_ALIAS, byId } from '../site/js/catalog.js';

test('every card alias opens a card the catalog has, and no alias is also a card', () => {
  for (const [old, to] of Object.entries(CARD_ALIAS)) {
    assert.ok(!CATALOG.some(c => c.id === old), `${old} is both a card and an alias`);
    assert.ok(byId(old), `${old} -> ${to} names no card`);
  }
});

test('the cards removed on 3 Dec 2026 open the card nearest to them', () => {
  assert.deepEqual(['ac.active', 'ov.active', 'mk.listed', 'tf.listed', 'tr.share', 'ov.live'].map(id => byId(id).id),
    ['ac.traded', 'ov.traded', 'mk.flow', 'mk.flow', 'tr.t_share', 'ov.t_volume']);
  assert.equal(byId('ov.live').tab, 'overview');
  assert.equal(byId('ov.traded').pointer, 'ac.traded');
});
