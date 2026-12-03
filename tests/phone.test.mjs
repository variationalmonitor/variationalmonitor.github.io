// A phone, X's in-app browser included (390 x 670): the controls that answer a tap 44 px square keep their rules, and
// the Markets table puts Volume and Open interest straight after the pinned Market column. The page checks measure the
// rest on screen; this keeps the rules from being dropped by an edit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = f => readFile(new URL(`../site/${f}`, import.meta.url), 'utf8');
const phoneBlock = (css, marker) => {
  const i = css.indexOf(marker);
  assert.ok(i >= 0, `no block "${marker}"`);
  const j = css.indexOf('@media (max-width: 760px)', i);
  return css.slice(j, css.indexOf('\n}\n', j) + 2);
};

test('the phone block gives every listed control a 44 px tap', async () => {
  const css = phoneBlock(await read('css/components.css'), "a phone, X's in-app browser included");
  for (const rule of [
    '.subhead #range button::before { inset: -6px -1px; }',
    '.tabs button { height: 44px; }',
    '.icon-btn.info::before { inset: -14px 0 -6px -20px; }',
    '.card-ctl .more, .card-ctl .cam { width: 44px; height: 44px;',
    '.card-ctl .cam { top: var(--sp-2); right: calc(var(--sp-1) + 44px); }',
    '.mbar .menu-btn { width: 44px; height: 44px;',
    '.pager .icon-btn { width: 44px; height: 44px;',
    '.mk-step .icon-btn { width: 44px; height: 44px;',
    '.ctl::before { inset: -10px 0 -8px; }',
  ]) assert.ok(css.includes(rule), rule);
  // the visible background stays where it was: the larger boxes paint only their content box
  assert.equal((css.match(/background-clip: content-box/g) || []).length, 3);
});

test('the drill-down sheet: 44 px header buttons and rows', async () => {
  const css = await read('css/inspect.css');
  assert.ok(css.includes('.ins-ctl .icon-btn { width: 44px; height: 44px; padding: var(--sp-2); background-clip: content-box; }'));
  // its rows are the Markets table's (tbl-mk), 44 px tall at every width (components.css)
  const js = await read('js/inspect.js');
  assert.ok(js.includes("t.classList.add('tbl-mk')"));
  assert.ok((await read('css/components.css')).includes('.tbl-mk th, .tbl-mk td { height: 44px; }'));
});

test('on a phone the Markets table reads Market, Volume, Open interest, then Type and Class', async () => {
  const js = await read('js/markets.js');
  assert.ok(/if \(this\.narrow\.matches\) cols\.splice\(1, 0, \.\.\.cols\.splice\(3, 2\)\);/.test(js));
  const cols = ['ticker', 'type', 'cls', 'vol24h', 'oi', 'long'];
  cols.splice(1, 0, ...cols.splice(3, 2));
  assert.deepEqual(cols, ['ticker', 'vol24h', 'oi', 'type', 'cls', 'long']);
  // the order in the source the splice relies on
  const order = [...js.matchAll(/\{ key: '(\w+)', label:/g)].map(m => m[1]);
  assert.deepEqual(order.slice(0, 5), ['ticker', 'type', 'cls', 'vol24h', 'oi']);
});
