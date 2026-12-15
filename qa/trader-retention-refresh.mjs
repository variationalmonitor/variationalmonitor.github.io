// Run against a built site: node qa/trader-retention-refresh.mjs http://127.0.0.1:8896
// Advance the browser's five-minute data refresh across a Sunday UTC close without changing the page code.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.argv[2]?.replace(/\/$/, '');
if (!base) throw new Error('Supply the URL of the running build');

const browser = await chromium.launch(process.env.VM_BROWSER_EXECUTABLE ? { executablePath: process.env.VM_BROWSER_EXECUTABLE } : {});
const retention = 'omni/retention', weeklyCard = 'ac.weekly_retention', cohortCard = 'ac.trader_cohorts';
const firstWeek = { week: '2026-11-23', through: '2026-11-29', prior: 200, returned: 120, current: 250, share: 0.6 };
const nextWeek = { week: '2026-11-30', through: '2026-12-06', prior: 250, returned: 175, current: 275, share: 0.7 };
const novemberMoney = [123456.78, 156789.12];
const cases = [
  { page: retention, focus: cohortCard, range: '30d', measure: 'retention', weekly: weeklyCard },
  { page: retention, focus: cohortCard, range: '30d', measure: 'revenue', weekly: weeklyCard },
  { page: retention, focus: 'rt.trend', range: '30d', measure: 'fixed', weekly: weeklyCard },
  { page: 'overview', focus: 'ov.weekly_retention', range: '7d', weekly: 'ov.weekly_retention' },
];

const amount = n => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
const select = id => `[data-card="${id}"]`;
const cellSelector = `${select(cohortCard)} td[data-row="0"][data-week="0"]`;

function snapshot(meta, later) {
  const through = later ? '2026-12-06' : '2026-12-05';
  const as_of = later ? '2026-12-07T00:00:00Z' : '2026-12-06T00:00:00Z';
  const endWeek = later ? nextWeek : firstWeek;
  const firstWeekEligible = later ? 100 : 90;
  const firstWeekReturned = later ? 60 : 45;
  const row = (n, active, base, revenue) => ({ label: '≥$1M', n, active, base, revenue });
  const weeks = [{ end: '2026-11-22', balance: [row(10, later ? [8, 6] : [8], 100, later ? [90, 50] : [90])] }];
  if (later) weeks.push({ end: '2026-11-29', balance: [row(12, [9], 200, [120])] });
  const current = (a, b) => later ? [a, b] : [a];
  return {
    'size-cohorts': { as_of, through: endWeek.through, weeks },
    'retention-trends': {
      as_of, through: endWeek.through, dates: current(firstWeek.through, nextWeek.through),
      continued: current(120, 175), fresh: current(70, 45), recent: current(40, 25),
      reactivated: current(20, 30), payAll: current(250, 275), pay5: current(4, 7),
    },
    meta: { ...meta, built_at: as_of, data_as_of: as_of },
    'weekly-trader-retention': {
      through: endWeek.through,
      as_of: later ? '2026-12-07T00:00:00Z' : '2026-11-30T00:00:00Z',
      rows: later ? [firstWeek, nextWeek] : [firstWeek],
    },
    'first-trade-retention': {
      through, as_of, first_reliable: '2026-01-24',
      cohorts: [{ month: '2026-11', size: 120, eligible: [firstWeekEligible, 25], returned: [firstWeekReturned, 8] }],
    },
    'first-trade-revenue': {
      through, as_of, coverage_start: '2026-02-21',
      cohorts: [{ month: '2026-11', revenue: [novemberMoney[Number(later)], 41000.11] }],
    },
  };
}

function expectedFor(snap, measure) {
  const week = snap['weekly-trader-retention'].rows.at(-1);
  const cohort = snap['first-trade-retention'].cohorts[0];
  const gross = snap['first-trade-revenue'].cohorts[0].revenue[0];
  return {
    weekly: { through: week.through, share: week.share },
    cohort: measure ? { through: snap['first-trade-retention'].through,
      reading: measure === 'revenue' ? `${amount(gross)} implied gross revenue` : `${cohort.returned[0]} of ${cohort.eligible[0]} eligible traders returned`,
      number: measure === 'revenue' ? amount(gross) : `${(cohort.returned[0] / cohort.eligible[0] * 100).toFixed(1)}%`,
    } : null,
  };
}

async function verify(page, test, expected) {
  const weekly = page.locator(select(test.weekly));
  const headline = `${(expected.weekly.share * 100).toFixed(1)}%`;
  await page.waitForFunction(({ id, cutoff, share, headline }) => {
    const el = document.querySelector(`[data-card="${id}"]`);
    const chart = el?.querySelector('.plot')?.__chart;
    const figure = el?.querySelector('.hl-v');
    return chart?.model?.x.at(-1)?.key === cutoff && Number(figure?.dataset.value) === share && figure?.innerText === headline;
  }, { id: test.weekly, cutoff: expected.weekly.through, share: expected.weekly.share, headline });
  assert.equal(await weekly.locator('.hl-v').innerText(), headline);
  await page.locator('#range').getByRole('button', { name: test.range.toUpperCase(), exact: true, pressed: true }).waitFor();
  if (!expected.cohort) return;
  // The auto refresh redraws the default comparison and also extends a pinned cohort in place.
  await page.waitForFunction(({ fixed, cutoff }) => {
    const card = id => document.querySelector('[data-card="' + id + '"]')?.__card?.view;
    const newer = cutoff === '2026-12-06';
    const mix = card('rt.activity'), pay = card('rt.tiers');
    const compare = card('rt.compare'), trend = card('rt.trend');
    const newest = v => v?.x?.at(-1)?.key === cutoff;
    return newest(mix) && mix.headline.value === (newer ? 30 : 20) &&
      newest(pay) && pay.headline.value === (newer ? 7 : 4) &&
      compare?.rows?.[0]?.returned[0] === (newer ? 9 : 8) &&
      compare.rows[0].revenue[0] === (newer ? 120 : 90) &&
      (fixed ? trend?.rows?.[0]?.active.at(-1) === (newer ? 0.5 : 0.9) &&
        trend.rows[0].base === 100 && trend.width === (newer ? 2 : 1)
        : newest(trend) && trend.series[0].values.at(-1) === (newer ? 0.75 : 0.8) &&
          trend.series[1].values.at(-1) === (newer ? 0.6 : 0.9));
  }, { fixed: test.measure === 'fixed', cutoff: expected.weekly.through });
  assert.equal(await page.locator('[data-card]').count(), 6);

  await page.waitForFunction(({ cell, box, through, reading }) => {
    const card = document.querySelector(box);
    return card?.__card?.view?.observedThrough === through && document.querySelector(cell)?.getAttribute('aria-label')?.includes(reading);
  }, { cell: cellSelector, box: select(cohortCard), ...expected.cohort });
  const card = page.locator(select(cohortCard));
  const measureLabel = test.measure === 'revenue' ? 'Implied gross revenue' : 'Retention';
  await card.getByRole('button', { name: `Measure: ${measureLabel}` }).waitFor();
  await page.locator(cellSelector).hover();
  await card.locator('.hm-tip .tip-v').filter({ hasText: expected.cohort.number }).waitFor();
  if (test.measure === 'retention') assert.match(await card.locator('.hm-tip').innerText(), /eligible traders/);
  await page.mouse.move(0, 0);
}

try {
  const response = await browser.newContext().then(async context => {
    try {
      const res = await context.request.get(`${base}/data/meta.json`);
      assert.ok(res.ok(), 'the built site serves its metadata');
      return await res.json();
    } finally { await context.close(); }
  });
  const before = snapshot(response, false), after = snapshot(response, true);
  for (const test of cases) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage(), errors = [], updated = new Set();
      page.on('pageerror', error => errors.push(error.message));
      let served = before;
      await context.route(`${base}/data/*.json`, route => {
        const name = new URL(route.request().url()).pathname.split('/').at(-1).slice(0, -5);
        if (!Object.hasOwn(served, name)) return route.continue();
        if (served === after) updated.add(name);
        return route.fulfill({ json: served[name] });
      });
      await page.clock.install({ time: new Date('2026-12-07T00:15:00Z') });
      const query = new URLSearchParams({ range: test.range, card: test.focus });
      if (test.measure === 'revenue') query.set('measure', 'revenue');
      if (test.measure === 'fixed') {
        query.set('view', 'fixed');
        query.set('measure', 'revenue');
        query.set('baseline', '20261122');
      }
      await page.goto(`${base}/${test.page}/?${query}`);
      await page.locator('html.is-ready').waitFor();
      const start = expectedFor(before, test.measure), end = expectedFor(after, test.measure);
      await verify(page, test, start);
      const originalUrl = page.url();
      const ids = test.measure ? [test.weekly, 'rt.activity', 'rt.tiers', 'rt.compare', 'rt.trend', cohortCard] : [test.weekly];
      await page.evaluate(ids => {
        window.retentionRefreshNodes = ids.map(id => document.querySelector(`[data-card="${id}"]`));
      }, ids);

      served = after;
      const received = page.waitForResponse(res => res.url().endsWith('/data/meta.json') && res.ok());
      await page.clock.fastForward(5 * 60000 + 1000);
      await received;
      await verify(page, test, end);
      assert.equal(page.url(), originalUrl);
      assert.ok(await page.evaluate(ids => window.retentionRefreshNodes?.length === ids.length && ids.every((id, i) =>
        window.retentionRefreshNodes[i] === document.querySelector(`[data-card="${id}"]`)), ids), 'document and card nodes stay mounted');
      for (const name of ['meta', 'weekly-trader-retention', ...(test.measure ? ['first-trade-retention', 'first-trade-revenue', 'retention-trends', 'size-cohorts'] : [])]) {
        assert.ok(updated.has(name), `${name} was requested during the automatic refresh`);
      }
      assert.deepEqual(errors, []);
      const weekly = `${start.weekly.through} ${start.weekly.share * 100}% → ${end.weekly.through} ${end.weekly.share * 100}%`;
      const cohort = start.cohort ? `; ${start.cohort.through} ${start.cohort.number} → ${end.cohort.through} ${end.cohort.number}` : '';
      console.log(`${test.page}, ${test.range}${test.measure ? ` / ${test.measure}` : ''}: ${weekly}${cohort}; same document, cards and selection`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
