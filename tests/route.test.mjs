// The router (site/js/route.js): addresses are paths under the site's root; an old #/ link lands on the matching path
// with its parameters and without a history entry of its own; an unknown path opens the front page; a market path keeps
// a ticker with odd characters and refuses one the router cannot open. Run against stand-ins for the browser's
// location and history.
import test from 'node:test';
import assert from 'node:assert/strict';

// route.js reads the faces from the page's tokens when it loads
globalThis.document = { documentElement: {} };
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
const calls = [];
function at(href) {
  const u = new URL(href, 'https://varmonitor.xyz');
  globalThis.location = { origin: u.origin, pathname: u.pathname, search: u.search, hash: u.hash, href: u.href };
  globalThis.history = {
    state: null, length: 1,
    replaceState(state, _t, to) { calls.push(['replace', to]); at(to); },
    pushState(state, _t, to) { calls.push(['push', to]); at(to); this.length++; },
  };
}
at('/');
const R = await import('../site/js/route.js');
const { HOME } = await import('../site/js/catalog.js');
const route = href => { at(href); return R.parse(); };
const q = p => Object.fromEntries(p.params);

test('a path is its page, with its parameters', () => {
  const r = route('/omni/markets?range=30d&asset=tradfi&inst=perp');
  assert.equal(r.tab, 'omni/markets');
  assert.equal(r.sub, '');
  assert.deepEqual(q(r), { range: '30d', asset: 'tradfi', inst: 'perp' });
  assert.equal(route('/omni/markets/').tab, 'omni/markets');            // a trailing slash is the same page
  assert.equal(route('/omni/markets/index.html').tab, 'omni/markets');  // and so is its file
  assert.equal(route('/financials/results').tab, 'financials/results');
});

test('the Retention page and old Accounts links open the requested card and controls', () => {
  const retention = route('/omni/retention?range=7d');
  assert.equal(retention.tab, 'omni/retention');
  assert.equal(R.pageOf(retention.tab).label, 'Retention');
  assert.equal(R.pageOf(retention.tab).section, 'Omni');
  assert.equal(route('/omni/accounts').tab, 'omni/accounts');

  const weekly = route('/omni/accounts?range=7d&card=ac.weekly_retention');
  assert.equal(weekly.tab, 'omni/retention');
  assert.equal(weekly.target.id, 'ac.weekly_retention');
  assert.equal(weekly.params.get('range'), '7d');

  const cohort = route('/omni/accounts?range=all&card=ac.trader_cohorts&measure=revenue');
  assert.equal(cohort.tab, 'omni/retention');
  assert.equal(cohort.target.id, 'ac.trader_cohorts');
  assert.equal(cohort.params.get('measure'), 'revenue');

  const formerView = route('/omni/accounts?range=90d&card=ac.weekly_retention&view=cohorts');
  assert.equal(formerView.tab, 'omni/retention');
  assert.equal(formerView.target.id, 'ac.trader_cohorts');
  assert.deepEqual(q(formerView), { range: '90d', card: 'ac.trader_cohorts' });
  const alias = route('/#/accounts?card=ac.cohorts');
  assert.equal(alias.tab, 'omni/retention');
  assert.equal(alias.target.id, 'ac.trader_cohorts');

  for (const original of ['', '&measure=weekly']) {
    const size = route(`/omni/retention?range=90d&card=ac.size_cohorts&tier=frequency&baseline=20261129${original}`);
    assert.equal(size.tab, 'omni/retention');
    assert.equal(size.target.id, 'rt.compare');
    assert.deepEqual(q(size), { range: '90d', card: 'rt.compare', tier: 'frequency', baseline: '20261129' });
  }
  for (const measure of ['retention', 'revenue']) {
    const size = route(`/#/omni/accounts?range=all&card=ac.size_cohorts&measure=${measure}&tier=spend&baseline=20261129`);
    assert.equal(size.tab, 'omni/retention');
    assert.equal(size.target.id, 'rt.trend');
    assert.deepEqual(q(size), { range: 'all', card: 'rt.trend', view: 'fixed', measure, tier: 'spend', baseline: '20261129' });
  }
  const trend = route('/omni/retention?card=rt.trend&tier=frequency&segment=frequency1');
  assert.equal(trend.target.id, 'rt.trend');
  assert.deepEqual(q(trend), { card: 'rt.trend', tier: 'frequency', segment: 'frequency1' });
});

test('an old #/ link names the same page as its path, its own parameters kept', () => {
  for (const [old, path] of [
    ['/#/omni/markets?range=30d', '/omni/markets?range=30d'],
    ['/#/omni/markets/BTC-PERP?range=30d&at=2026-11-30', '/omni/markets/BTC-PERP?range=30d&at=2026-11-30'],
    ['/#/financials/results?card=fin.waterfall&range=all', '/financials/results?card=fin.waterfall&range=all'],
    ['/index.html#/omni/share', '/omni/share'],
    ['/?utm_source=x#/token/var?range=7d', '/token/var?range=7d'],
  ]) {
    assert.deepEqual({ ...route(old), params: q(route(old)) }, { ...route(path), params: q(route(path)) }, old);
  }
  // routes and card ids of earlier versions still land where they did
  const tradfi = route('/#/omni/tradfi?range=90d');
  assert.equal(tradfi.tab, 'omni/markets');
  assert.deepEqual(q(tradfi), { range: '90d', asset: 'tradfi', inst: 'perp' });
  const market = route('/#/markets/BTC-PERP');
  assert.deepEqual([market.tab, market.sub], ['omni/markets', 'BTC-PERP']);
  const card = route('/#/financials?card=fin.waterfall');
  assert.deepEqual([card.tab, card.target && card.target.id], ['financials/results', 'fin.waterfall']);
  // the same old routes typed as paths (a link without the #) land the same way
  assert.deepEqual([route('/markets/BTC-PERP').tab, route('/markets/BTC-PERP').sub], ['omni/markets', 'BTC-PERP']);
});

test('adopt turns an old link into its path in place: one replaceState, no new entry', () => {
  calls.length = 0;
  at('/#/omni/markets?range=30d');
  assert.equal(R.adopt(), true);
  assert.deepEqual(calls, [['replace', '/omni/markets?range=30d']]);
  assert.equal(location.hash, '');
  assert.equal(history.length, 1);
  calls.length = 0;
  at('/omni/markets?range=30d');
  assert.equal(R.adopt(), false);
  at('/omni/share#');
  assert.equal(R.adopt(), false);
  assert.deepEqual(calls, []);
});

test('a fragment on a page\'s own path is not a route; on the front page any fragment was one', () => {
  assert.equal(route('/omni/markets#top').tab, 'omni/markets');
  assert.equal(route('/omni/markets/BTC-PERP#x').sub, 'BTC-PERP');
  assert.equal(route('/#omni/share').tab, 'omni/share');            // the first version's #page
  calls.length = 0;
  at('/omni/markets#top');
  assert.equal(R.adopt(), false);
  assert.deepEqual(calls, []);
  at('/omni/markets#/omni/share');
  assert.equal(R.adopt(), true);                                       // a #/ route wins wherever it is
  assert.equal(location.pathname, '/omni/share');
});

test('an unknown path opens the front page', () => {
  for (const p of ['/', '/nothing-here', '/omni/nowhere/at/all', '/#/', '/#']) assert.equal(route(p).tab, HOME, p);
});

test('a market path keeps a ticker with odd characters and refuses one the router cannot open', () => {
  for (const t of ['RE_ETH-PERP', 'OPN_OPINION-PERP', '1000000MOG-PERP', 'BRK.B-PERP', 'x-y.z_1']) {
    const r = route(`/omni/markets/${t}?range=7d`);
    assert.deepEqual([r.tab, r.sub, r.params.get('range')], ['omni/markets', t, '7d'], t);
  }
  assert.equal(route('/omni/markets/RE%5FETH-PERP').sub, 'RE_ETH-PERP');    // percent-encoded, as a browser may send it
  for (const bad of ['BTC%20PERP', 'a%2Fb', '%3Cscript%3E', 'x'.repeat(81)]) assert.equal(route(`/omni/markets/${bad}`).sub, '', bad);
  assert.equal(route('/omni/markets?m=BTC-PERP').sub, 'BTC-PERP');           // the first version's ?m=
});

test('pathTo and routeOf are each other\'s inverse under the root', () => {
  for (const r of ['overview', 'omni/markets/BTC-PERP?range=30d', 'data', 'token/var?card=var.fdv']) {
    at(R.pathTo(r));
    assert.equal(R.routeOf(), r);
  }
  assert.equal(R.pathTo('#/omni/share'), '/omni/share');
  assert.equal(R.pathTo('/omni/share'), '/omni/share');
});

test('a link to a page is followed in place; a file or another site is not', () => {
  at('/overview');
  const u = s => new URL(s, 'https://varmonitor.xyz/overview');
  for (const s of ['/omni/markets', '/omni/markets/BTC-PERP?range=30d', '/omni/retention', '/data', '/#/omni/share', '/markets'])
    assert.equal(R.isRoute(u(s)), true, s);
  for (const s of ['/data/meta.json', '/data/meta.json#x', '/og/overview.png', '/store/manifest.json', '/sitemap.xml', '/favicon.svg',
    '/css/base.css', 'https://arbiscan.io/address/0x1', 'https://research.example/piece'])
    assert.equal(R.isRoute(u(s)), false, s);
});

test('every data file is asked for from the site\'s root, never relative to the page\'s path', async () => {
  // a page path (/omni/markets) would turn data/meta.json into /omni/data/meta.json: a 404 every five minutes on
  // every page path, from the shell's check for a new build (builder T's fix on tge2)
  const { readFile, readdir } = await import('node:fs/promises');
  const dir = new URL('../site/js/', import.meta.url);
  for (const f of (await readdir(dir)).filter(n => n.endsWith('.js'))) {
    const src = await readFile(new URL(f, dir), 'utf8');
    assert.ok(!/fetch\(\s*['"`](\.\/)?data\//.test(src), `${f} fetches a data file relative to the page`);
  }
  const app = await readFile(new URL('app.js', dir), 'utf8');
  assert.match(app, /fetch\(`\$\{ROOT\}data\/meta\.json`/);
});

test('an unknown route, card or filter name is unknown, whatever JavaScript\'s objects inherit (audit B41, S12)', async () => {
  // a name an object inherits (`constructor`, `toString`, `__proto__`) once resolved to a function and threw while the page
  // started: it opens the front page, as any unknown name does
  for (const p of ['/constructor', '/toString', '/__proto__', '/hasOwnProperty/x', '/valueOf?range=7d']) {
    const r = route(p);
    assert.deepEqual([r.tab, r.sub, r.target], [HOME, '', null], p);
  }
  for (const id of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) assert.equal(route(`/overview?card=${id}`).target, null, id);
  const { byId, aliasQuery } = await import('../site/js/catalog.js');
  assert.equal(byId('constructor'), undefined);
  assert.equal(aliasQuery('__proto__'), '');
  assert.equal(byId('ov.peers').id, 'mk.peers', 'a real alias still lands');
  // nothing is asked for under a filter value the page does not offer: the scope its default names, never a file that
  // does not exist
  globalThis.window = { innerWidth: 1440, innerHeight: 900 };
  globalThis.document.fonts = { load: async () => {}, ready: Promise.resolve() };
  const asked = [], was = globalThis.fetch;
  globalThis.fetch = async u => { asked.push(String(u)); return { ok: false }; };
  try {
    for (const [href, file] of [['/omni/markets?asset=nope&inst=perp', 'all.perp'], ['/omni/markets?asset=constructor', 'all.all'], ['/omni/markets?asset=tradfi&inst=swap', 'tradfi.swap']]) {
      asked.length = 0;
      R.prefetch(route(href));
      await new Promise(r => setTimeout(r, 10));
      assert.deepEqual(asked.filter(u => /markets_scope\//.test(u)).map(u => u.replace(/^.*markets_scope\/|\.json$/g, '')), [file], href);
    }
  } finally { globalThis.fetch = was; }
});
