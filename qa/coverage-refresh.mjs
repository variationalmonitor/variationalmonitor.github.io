// Exercise the application's five-minute refresh using two real consecutive observations.
// Run: node qa/coverage-refresh.mjs http://127.0.0.1:8000
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { dayNum, isoDay } from '../site/js/format.js';

const base = process.argv[2]?.replace(/\/$/, '');
if (!base) throw new Error('Supply the URL of the running build');
const browser = await chromium.launch(process.env.VM_BROWSER_EXECUTABLE ? { executablePath: process.env.VM_BROWSER_EXECUTABLE } : {});
try {
  const context = await browser.newContext();
  const names = ['meta', 'fixed-basket-volume', 'flows-daily', 'collateral-depth', 'rewards-daily', 'rewards-depth'];
  const current = Object.fromEntries(await Promise.all(names.map(async name => {
    const response = await context.request.get(`${base}/data/${name}.json`);
    assert.equal(response.ok(), true);
    return [name, await response.json()];
  })));
  const date = isoDay(dayNum(current.meta.data_as_of.slice(0, 10)) - 1);
  const previous = isoDay(dayNum(date) - 1);
  const prior = structuredClone(current);
  prior.meta.built_at = new Date(Date.parse(current.meta.built_at) - 86400000).toISOString();
  prior.meta.data_as_of = `${date}${current.meta.data_as_of.slice(10)}`;
  const latestShare = current['fixed-basket-volume'].rows.findLast(row => row[1] != null && row[2] > 0);
  const previousShare = current['fixed-basket-volume'].rows.findLast(row => row[0] < latestShare[0] && row[1] != null && row[2] > 0);
  prior['fixed-basket-volume'].rows = prior['fixed-basket-volume'].rows.filter(row => row[0] <= previousShare[0]);
  prior['flows-daily'].days = Object.fromEntries(Object.entries(prior['flows-daily'].days).filter(([day]) => day <= previous));
  prior['flows-daily'].checkedDays = Object.keys(prior['flows-daily'].days).length;
  prior['flows-daily'].end = previous;
  for (const name of ['collateral-depth', 'rewards-daily', 'rewards-depth']) prior[name].ledgerThrough = previous;
  prior['collateral-depth'].daily = prior['collateral-depth'].daily.filter(row => row.day <= previous);
  prior['collateral-depth'].rows = prior['collateral-depth'].rows.filter(row => row.day <= previous);
  prior['rewards-daily'].rows = prior['rewards-daily'].rows.filter(row => row.day <= previous);
  prior['rewards-depth'].rows = prior['rewards-depth'].rows.filter(row => row.through <= previous);

  let advanced = false;
  await context.route(`${base}/data/*.json`, async route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1).replace(/\.json$/, '');
    if (!Object.hasOwn(current, name)) return route.continue();
    return route.fulfill({ json: (advanced ? current : prior)[name] });
  });
  const getFlow = (archive, end) => Object.entries(archive.days).filter(([day]) => day >= isoDay(dayNum(end) - 6) && day <= end)
    .flatMap(([, cohorts]) => Object.values(cohorts)).reduce((sum, [deposits]) => sum + deposits, 0);
  const pool = archive => {
    const row = archive.daily.at(-1);
    return [row.day, row.shares[archive.ranks.indexOf(100)]];
  };
  const recipients = archive => [archive.rows.at(-1).day, archive.rows.at(-1).distinctWallets];
  const cases = [
    { route: 'omni/share', id: 'sh.vol_dex', view: 'four-venue', start: [previousShare[0], previousShare[1] / previousShare[2]],
      end: [latestShare[0], latestShare[1] / latestShare[2]], share: true },
    { route: 'omni/deposits', id: 'dp.flows', view: 'funding-cohorts', start: [previous, getFlow(prior['flows-daily'], previous)],
      end: [date, getFlow(current['flows-daily'], date)], flows: true },
    { route: 'omni/deposits', id: 'dp.tiers', view: 'concentration', start: pool(prior['collateral-depth']), end: pool(current['collateral-depth']) },
    { route: 'token/rewards', id: 'rw.paid', view: 'recipients', start: recipients(prior['rewards-daily']), end: recipients(current['rewards-daily']) },
  ];
  for (const test of cases) {
    const page = await context.newPage();
    const failures = [];
    page.on('pageerror', err => failures.push(err.message));
    advanced = false;
    await page.clock.install({ time: new Date() });
    await page.goto(`${base}/${test.route}?range=7d&card=${test.id}&view=${test.view}`);
    await page.locator('html.is-ready').waitFor();
    const read = () => page.evaluate(({ id, flow, share }) => {
      const card = document.querySelector(`[data-card="${id}"]`);
      const date = flow ? card.querySelector('.flow-scroll')?.dataset.end : card.querySelector('.plot')?.__chart?.model?.x.at(-1)?.key;
      const value = flow ? Array.from(card.querySelectorAll('tbody .flow-in [data-value]'))
        .reduce((sum, cell) => sum + Math.round(Number(cell.dataset.value) * 1e6), 0)
        : Number(card.querySelector(share ? '.share-value' : '.hl-v')?.dataset.value);
      return [date, value];
    }, { id: test.id, flow: test.flows, share: test.share });
    assert.deepEqual(await read(), test.start);
    assert.notDeepEqual(test.end, test.start);
    const marker = await page.evaluate(id => {
      const card = document.querySelector(`[data-card="${id}"]`);
      window.coverageRefreshMarker = Math.random().toString(36);
      card.dataset.refreshMarker = window.coverageRefreshMarker;
      return window.coverageRefreshMarker;
    }, test.id);
    advanced = true;
    const received = page.waitForResponse(response => response.url().endsWith('/data/meta.json') && response.ok());
    await page.clock.fastForward(5 * 60000 + 1000);
    await received;
    await page.waitForFunction(({ id, day, flow }) => {
      const card = document.querySelector(`[data-card="${id}"]`);
      return (flow ? card.querySelector('.flow-scroll')?.dataset.end : card.querySelector('.plot')?.__chart?.model?.x.at(-1)?.key) === day;
    }, { id: test.id, day: test.end[0], flow: test.flows });
    assert.deepEqual(await read(), test.end);
    assert.equal(await page.evaluate(() => window.coverageRefreshMarker), marker);
    assert.equal(await page.locator(`[data-card="${test.id}"]`).getAttribute('data-refresh-marker'), marker);
    assert.equal(new URL(page.url()).searchParams.get('view'), test.view);
    assert.deepEqual(failures, []);
    console.log(`${test.id}: ${test.start.join(' / ')} → ${test.end.join(' / ')} on the same card and document`);
    await page.close();
  }
  await context.close();
} finally {
  await browser.close();
}
