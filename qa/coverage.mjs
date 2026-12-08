// Browser checks for the four alternate coverage views against a running build.
// Run: node qa/coverage.mjs http://127.0.0.1:8000
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { dayNum, fmtMonth, fmtSpan, isoDay } from '../site/js/format.js';

const base = process.argv[2]?.replace(/\/$/, '');
if (!base) throw new Error('Supply the URL of the running build');
const browser = await chromium.launch(process.env.VM_BROWSER_EXECUTABLE ? { executablePath: process.env.VM_BROWSER_EXECUTABLE } : {});
const go = (page, route) => page.goto(`${base}/${route}`);
const card = (page, id) => page.locator(`[data-card="${id}"]`);
const ruler = (section, key) => section.locator(`[data-coverage-control="${key}"]`);
const mode = section => ruler(section, 'coverageView');
const headline = section => section.locator('.hl-v');
const graph = section => section.locator('.plot');
const awaitMode = (section, label) => section.getByRole('heading', { name: label, exact: true }).waitFor();

async function data(context, name) {
  const res = await context.request.get(`${base}/data/${name}.json`);
  assert.equal(res.ok(), true, name);
  return res.json();
}
async function select(page, button, label) {
  await button.click();
  await page.getByRole('menuitemradio', { name: label, exact: true }).click();
}
async function syncChart(section) {
  await graph(section).locator('canvas').first().waitFor();
}
async function range(page, label) {
  await page.locator('#range').getByRole('button', { name: label, exact: true }).click();
}
async function bitmap(section) {
  const [file] = await Promise.all([section.page().waitForEvent('download'), section.getByRole('button', { name: /^Download PNG/ }).click()]);
  const image = await readFile(await file.path());
  assert.equal(image.subarray(1, 4).toString(), 'PNG');
  assert.ok(image.length > 10000);
}
async function size(section) {
  return section.evaluate(el => {
    const box = el.getBoundingClientRect(), plot = el.querySelector('.plot').getBoundingClientRect();
    return { width: box.width, plotWidth: plot.width, plotHeight: plot.height, offset: plot.top - box.top };
  });
}
async function modelDates(section) {
  return graph(section).evaluate(el => el.__chart.model.x.map(point => point.key));
}
async function checkWeeks(section, weeks) {
  const latest = weeks.at(-1), period = fmtSpan(latest.week, latest.through);
  await section.getByText(period, { exact: true }).waitFor();
  await section.page().waitForFunction(length => {
    const model = document.querySelector('[data-card="rw.paid"] .plot')?.__chart?.model;
    return model?.grain === 'w' && model.x.length === length;
  }, weeks.length);
  const model = await graph(section).evaluate(el => {
    const { grain, x, series, total, tipExtra } = el.__chart.model;
    return { grain, x, first: series[0].values, returning: series[1].values, distinct: total.values, extra: tipExtra.map(row => row.values) };
  });
  assert.equal(model.grain, 'w');
  assert.deepEqual(model.x.map(({ key, from, to, label }) => [key, from, to, label]),
    weeks.map(({ week, through }) => [week, week, through, `${fmtSpan(week, through)} UTC`]));
  assert.deepEqual(model.first, weeks.map(row => row.first));
  assert.deepEqual(model.returning, weeks.map(row => row.returning));
  assert.deepEqual(model.distinct, weeks.map(row => row.distinctWallets));
  assert.deepEqual(model.extra, [weeks.map(row => row.distinctWallets ? row.returning / row.distinctWallets : null),
    weeks.map(row => row.claims), weeks.map(row => row.paid)]);
  assert.equal(Number(await headline(section).getAttribute('data-value')), latest.distinctWallets);
}
async function sumFlow(section) {
  return section.locator('.flow-scroll').evaluate(el => ['.flow-in', '.flow-out'].map(side =>
    Array.from(el.querySelectorAll(`tbody ${side} [data-value]`)).reduce((sum, row) => sum + Math.round(Number(row.dataset.value) * 1e6), 0)));
}
function flowExpected(raw, from, through) {
  return Object.entries(raw.days).filter(([date]) => date >= from && date <= through)
    .flatMap(([, values]) => Object.values(values)).reduce(([deposits, withdrawals], [d, w]) => [deposits + d, withdrawals + w], [0, 0]);
}

try {
  for (const width of [1440, 1024, 390]) {
    const mobile = width < 760;
    const context = await browser.newContext({ viewport: { width, height: 940 }, isMobile: mobile, hasTouch: mobile, acceptDownloads: true });
    const [meta, share, flows, collateral, referrals, rewardDepth] = await Promise.all(
      ['meta', 'fixed-basket-volume', 'flows-daily', 'collateral-depth', 'rewards-daily', 'rewards-depth'].map(name => data(context, name)));
    const page = await context.newPage();
    const failures = [];
    page.on('pageerror', err => failures.push(err.message));
    const complete = isoDay(dayNum(meta.data_as_of.slice(0, 10)) - 1);
    const seven = isoDay(dayNum(complete) - 6);
    const latestShare = share.rows.findLast(row => Number.isFinite(row[1]) && row[2] > 0 && row[0] <= meta.data_as_of.slice(0, 10));

    await go(page, 'omni/share');
    const dominance = card(page, 'sh.vol_dex');
    await awaitMode(dominance, 'Volume vs each perp DEX, 7D avg');
    await select(page, mode(dominance), 'Four-venue share');
    await awaitMode(dominance, 'Omni volume share vs perp DEXs, 7D avg');
    await syncChart(dominance);
    assert.equal(await dominance.count(), 1);
    assert.equal(Number(await dominance.locator('.share-value').getAttribute('data-value')), latestShare[1] / latestShare[2]);
    const neighbor = card(page, 'sh.vol_ex');
    await syncChart(neighbor);
    const a = await size(dominance), b = await size(neighbor);
    assert.equal(a.width, b.width);
    assert.equal(a.plotWidth, b.plotWidth);
    assert.equal(a.plotHeight, b.plotHeight);
    if (!mobile) assert.equal(a.offset, b.offset);
    const prior = isoDay(dayNum(latestShare[0]) - 7);
    if ((await modelDates(dominance)).includes(prior)) {
      await select(page, ruler(dominance, 'compare'), '7 days earlier');
      await page.waitForURL('**compare=7');
      await page.reload();
      await awaitMode(dominance, 'Omni volume share vs perp DEXs, 7D avg');
      await ruler(dominance, 'compare').getByText('7D', { exact: true }).waitFor();
    }
    await dominance.getByRole('button', { name: /^About/ }).click();
    await page.getByRole('tooltip').getByText(/Hyperliquid, Aster and Lighter/).waitFor();
    await page.keyboard.press('Escape');
    if (width === 1440) await bitmap(dominance);
    await select(page, mode(dominance), 'Per venue');
    await awaitMode(dominance, 'Volume vs each perp DEX, 7D avg');

    await go(page, 'omni/deposits?range=7d&card=dp.flows&view=funding-cohorts');
    const funding = card(page, 'dp.flows');
    await awaitMode(funding, 'Deposits and withdrawals by funding cohort');
    const table = funding.locator('.flow-scroll');
    await table.locator('tbody tr').first().waitFor();
    assert.equal(await table.getAttribute('data-start'), seven);
    assert.equal(await table.getAttribute('data-end'), complete);
    assert.deepEqual(await sumFlow(funding), flowExpected(flows, seven, complete));
    const geometry = await table.evaluate(el => {
      const [left, right] = ['.flow-out', '.flow-in'].map(side => el.querySelector(`tbody ${side} .cell-bar`).getBoundingClientRect());
      return [left.width, right.width, left.height, right.height, el.scrollWidth - el.clientWidth];
    });
    assert.ok(Math.abs(geometry[0] - geometry[1]) < 2);
    assert.deepEqual(geometry.slice(2), [12, 12, 0]);
    // A complete archive month predating the selected 7D stays selectable and survives changes to the top-level range.
    const fullMonth = isoDay(dayNum(`${complete.slice(0, 7)}-01`) - 33).slice(0, 7);
    const monthStart = `${fullMonth}-01`;
    const expectedEnd = Object.keys(flows.days).findLast(day => day.startsWith(fullMonth));
    await select(page, ruler(funding, 'month'), fmtMonth(fullMonth));
    await table.locator('tbody tr').first().waitFor();
    assert.equal(await table.getAttribute('data-start'), monthStart);
    assert.equal(await table.getAttribute('data-end'), expectedEnd);
    assert.deepEqual(await sumFlow(funding), flowExpected(flows, monthStart, expectedEnd));
    await range(page, '30D');
    assert.equal(await table.getAttribute('data-start'), monthStart);
    await page.reload();
    await awaitMode(funding, 'Deposits and withdrawals by funding cohort');
    await table.locator('tbody tr').first().waitFor();
    assert.equal(await table.getAttribute('data-start'), monthStart);
    await select(page, ruler(funding, 'month'), 'Selected range');
    await funding.locator('.flow-scroll[data-start="' + isoDay(dayNum(complete) - 29) + '"]').waitFor();
    await select(page, mode(funding), 'Total flows');
    await awaitMode(funding, 'Deposits and withdrawals');

    await go(page, 'omni/deposits?range=7d&card=dp.tiers&view=concentration');
    const pools = card(page, 'dp.tiers');
    await awaitMode(pools, 'Balance share of the largest pools');
    await syncChart(pools);
    const lastPool = collateral.daily.findLast(row => row.day <= complete);
    assert.equal((await modelDates(pools)).at(-1), lastPool.day);
    assert.equal(Number(await headline(pools).getAttribute('data-value')), lastPool.shares[collateral.ranks.indexOf(100)]);
    const nextRank = collateral.ranks.find(rank => rank !== 100);
    await select(page, ruler(pools, 'pools'), `Top ${nextRank}`);
    await page.waitForURL(`**pools=${nextRank}`);
    assert.equal(Number(await headline(pools).getAttribute('data-value')), lastPool.shares[collateral.ranks.indexOf(nextRank)]);
    await range(page, '90D');
    await select(page, ruler(pools, 'coverageInterval'), 'Month-end');
    await page.waitForURL('**coverageInterval=monthly');
    await page.reload();
    await awaitMode(pools, 'Balance share of the largest pools');
    await ruler(pools, 'coverageInterval').getByText('Month-end', { exact: true }).waitFor();
    if (width === 1440) await bitmap(pools);
    await select(page, mode(pools), 'Pool size');
    await awaitMode(pools, 'Balances by pool size');
    const snapshot = await data(context, 'pools_snapshot');
    const rankPicker = pools.locator('.hl button');
    const sizeBars = () => graph(pools).evaluate(el => [el.__chart.model.cats, el.__chart.model.values]);
    await syncChart(pools);
    const tiers = await sizeBars();
    for (const rank of [10, 100, 1000]) {
      const label = 'Top ' + rank.toLocaleString('en-US') + ' share';
      await select(page, rankPicker, label);
      await rankPicker.getByText(label, { exact: true }).waitFor();
      assert.equal(Number(await headline(pools).getAttribute('data-value')), snapshot.top_share[rank]);
      assert.deepEqual(await sizeBars(), tiers);
    }
    assert.equal(await pools.locator('.card-ctl').getByRole('button', { name: /^Pool share/ }).count(), 0);


    await go(page, 'token/rewards?range=7d&card=rw.paid&view=recipients');
    const rewards = card(page, 'rw.paid');
    await awaitMode(rewards, 'Referral reward recipients');
    await syncChart(rewards);
    const lastReward = referrals.rows.findLast(row => row.day <= complete);
    assert.equal((await modelDates(rewards)).at(-1), lastReward.day);
    assert.equal(Number(await headline(rewards).getAttribute('data-value')), lastReward.distinctWallets);
    const interval = ruler(rewards, 'coverageInterval');
    const weeks7d = rewardDepth.weeks.filter(row => row.through >= seven && row.through <= complete);
    const weeks90d = rewardDepth.weeks.filter(row => row.through >= isoDay(dayNum(complete) - 89) && row.through <= complete);
    if (weeks7d.length) {
      await interval.getByText('Daily', { exact: true }).waitFor();
      await select(page, interval, 'Weekly');
      await page.waitForURL('**coverageInterval=weekly');
      await checkWeeks(rewards, weeks7d);
      await page.reload();
      await awaitMode(rewards, 'Referral reward recipients');
      await checkWeeks(rewards, weeks7d);
      await range(page, '90D');
      await checkWeeks(rewards, weeks90d);
    } else assert.equal(await interval.count(), 0);
    await go(page, 'token/rewards?range=90d&card=rw.paid&view=recipients');
    await awaitMode(rewards, 'Referral reward recipients');
    await interval.getByText('Monthly', { exact: true }).waitFor();
    await select(page, interval, 'Weekly');
    await checkWeeks(rewards, weeks90d);
    if (width === 1440) await bitmap(rewards);
    await select(page, interval, 'Daily');
    await page.waitForURL('**coverageInterval=daily');
    await page.reload();
    await awaitMode(rewards, 'Referral reward recipients');
    await interval.getByText('Daily', { exact: true }).waitFor();
    if (width === 1440) await bitmap(rewards);
    await select(page, mode(rewards), 'Payouts');
    await awaitMode(rewards, 'Reward payouts by type');
    assert.deepEqual(failures, []);
    console.log(`${width}px: view switches, range, exact values, links, and layout passed`);
    await context.close();
  }

  const broken = await browser.newPage();
  await broken.route('**/data/fixed-basket-volume.json', request => request.fulfill({ status: 404, body: '{}' }));
  await go(broken, 'omni/share?card=sh.vol_dex&view=four-venue');
  const section = card(broken, 'sh.vol_dex');
  await awaitMode(section, 'Omni volume share vs perp DEXs, 7D avg');
  await section.getByText('No archive data in this range', { exact: true }).waitFor();
  await select(broken, mode(section), 'Per venue');
  await awaitMode(section, 'Volume vs each perp DEX, 7D avg');
  await syncChart(section);
  await broken.close();
  console.log('Archive failure offers the working original view');

  const malformed = await browser.newPage();
  await malformed.route('**/data/flows-daily.json', request => request.fulfill({
    json: { start: '2026-12-01', end: '2026-12-07', days: { '2026-12-01': null } },
  }));
  await go(malformed, 'omni/deposits?range=7d&card=dp.flows');
  const funding = card(malformed, 'dp.flows');
  await awaitMode(funding, 'Deposits and withdrawals');
  await headline(funding).waitFor();
  await syncChart(funding);
  await select(malformed, mode(funding), 'Funding cohorts');
  await awaitMode(funding, 'Deposits and withdrawals by funding cohort');
  await funding.getByText('Archive data unavailable', { exact: true }).waitFor();
  assert.equal(await headline(funding).count(), 0);
  assert.equal(await graph(funding).count(), 0);
  assert.equal(await funding.locator('.legend').isVisible(), false);
  await funding.getByRole('button', { name: /^About/ }).click();
  const info = malformed.getByRole('tooltip');
  await info.getByText(/Gross user deposits and withdrawals grouped/).waitFor();
  assert.equal(await info.getByText('As of', { exact: true }).count(), 0);
  await malformed.keyboard.press('Escape');
  await select(malformed, mode(funding), 'Total flows');
  await awaitMode(funding, 'Deposits and withdrawals');
  await syncChart(funding);
  await malformed.close();
  console.log('Malformed archive clears the original chart, figure, legend, and source time');

  const inconsistent = await browser.newPage();
  await inconsistent.route('**/data/rewards-daily.json', async request => {
    const response = await request.fetch();
    const original = await response.json();
    const latest = original.rows.at(-1);
    latest.returning = latest.distinctWallets + 1;
    await request.fulfill({ response, json: original });
  });
  await go(inconsistent, 'token/rewards?range=7d&card=rw.paid&view=recipients');
  const recipients = card(inconsistent, 'rw.paid');
  await awaitMode(recipients, 'Referral reward recipients');
  await recipients.getByText('Archive data unavailable', { exact: true }).waitFor();
  assert.equal(await headline(recipients).count(), 0);
  await select(inconsistent, mode(recipients), 'Payouts');
  await awaitMode(recipients, 'Reward payouts by type');
  await inconsistent.close();
  console.log('Recipient components must reconcile before a share is shown');
} finally {
  await browser.close();
}
