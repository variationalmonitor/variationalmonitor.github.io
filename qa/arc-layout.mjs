// Exercise the desktop rail and the compact Overview across live resizes.
// Run against a built site: node qa/arc-layout.mjs http://127.0.0.1:8000
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.argv[2];
if (!base) throw new Error('Supply the URL of the running build');
const browser = await chromium.launch(process.env.VM_BROWSER_EXECUTABLE ? { executablePath: process.env.VM_BROWSER_EXECUTABLE } : {});
const errors = [];
async function overview(mobile) {
  const page = await browser.newPage({ isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce',
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 720 } });
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(new URL('/overview?range=180d', base).href);
  await page.locator('[data-card="ov.volume"] canvas').first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  return page;
}

try {
  const page = await overview(false);
  for (const [width, height] of [[1159, 768], [1160, 768], [1239, 720], [1240, 720], [1241, 720], [1279, 720], [1280, 720], [1280, 800],
    [1366, 768], [1439, 900], [1440, 900], [1440, 959], [1440, 960], [1512, 982], [1920, 1080]]) {
    await page.setViewportSize({ width, height });
    const dims = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rect = s => document.querySelector(s).getBoundingClientRect();
      const rail = document.querySelector('.rail');
      const oi = '[data-card="ov.oi"]';
      const volume = rect('[data-card="ov.volume"]');
      return {
        width: rect('.rail').width, overflow: document.documentElement.scrollWidth > innerWidth,
        brandFits: rect('.rail .lk').right < rect('.rail').right && rect('.rail .lk').left > 0,
        linkSize: getComputedStyle(rail.querySelector('.nav-a')).fontSize,
        railFits: rail.scrollHeight <= rail.clientHeight + 1,
        // A later launch can add links, in which case the rail scrolls.
        links: rail.querySelectorAll('.nav .nav-a, .nav .nav-p').length,
        aligned: Math.abs(volume.top - rect(oi).top) < 1 && Math.abs(volume.bottom - rect('[data-card="ov.tvl"]').bottom) < 1,
        oneRow: rect(oi + ' .card-t').right <= rect(oi + ' .card-ctl').left && rect(oi + ' .card-head').height < 32,
        fits: volume.bottom <= innerHeight + 1,
        plotHeight: rect(oi + ' .plot').height,
      };
    });
    const at = width + 'x' + height;
    assert.equal(dims.width, width >= 1440 ? 280 : 264, at);
    assert.equal(dims.linkSize, '17px', at);
    assert.ok(!dims.overflow && dims.brandFits, at);
    if (dims.links === 15) assert.ok(dims.railFits, 'rail at ' + at);
    if (width >= 1160) {
      assert.ok(dims.aligned && dims.oneRow && dims.fits, 'Overview at ' + at + ' ' + JSON.stringify(dims));
      assert.equal(dims.plotHeight, width >= 1440 && height >= 960 ? 145 : 133, at);
    }
  }
  await page.setViewportSize({ width: 1180, height: 600 });
  const last = page.locator('.rail-foot .nav-a');
  await last.scrollIntoViewIfNeeded();
  assert.ok(await last.evaluate(a => a.getBoundingClientRect().bottom <= innerHeight), 'last link can be reached');

  await page.setViewportSize({ width: 1540, height: 960 });
  await page.locator('.rail a[href^="/omni/share"]').click();
  const shareTitle = page.locator('[data-card="sh.t_vol_hl"] .card-title');
  await shareTitle.waitFor();
  for (const width of [1540, 1599, 1600]) {
    await page.setViewportSize({ width, height: 960 });
    assert.ok(await shareTitle.evaluate(el => {
      const style = getComputedStyle(el);
      return el.scrollHeight <= parseFloat(style.lineHeight) + 1 && el.scrollWidth <= el.clientWidth + 1;
    }), 'market share title at ' + width);
  }

  const phone = await overview(true);
  assert.equal(await phone.locator('#menu').getAttribute('aria-expanded'), 'false');
  await phone.locator('#menu').tap();
  const retention = phone.locator('.rail a[href^="/omni/retention"]');
  assert.equal(await retention.evaluate(a => getComputedStyle(a).fontSize), '14px');
  await retention.tap();
  await phone.locator('#title').filter({ hasText: 'Retention' }).waitFor();
  assert.equal(await phone.locator('#menu').getAttribute('aria-expanded'), 'false');
  assert.deepEqual(errors, []);
  console.log('Arc layout passed across laptop and desktop resizes, short rail scroll and phone navigation');
} finally {
  await browser.close();
}
