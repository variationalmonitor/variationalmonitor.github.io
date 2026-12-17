import test from 'node:test';
import assert from 'node:assert/strict';
import { fmt } from '../site/js/format.js';

test('weekly share changes preserve small moves without changing other charts', () => {
  const badge = v => fmt(v, 'pp', { sign: true, smallPP: true });
  assert.equal(badge(0.00038), '+0.04\u00a0pp');
  assert.equal(badge(-0.00038), '−0.04\u00a0pp');
  assert.equal(badge(0.0591), '+5.9\u00a0pp');
  assert.equal(badge(0), '0.0\u00a0pp');
  assert.equal(fmt(0.00038, 'pp'), '0.0\u00a0pp');
});
