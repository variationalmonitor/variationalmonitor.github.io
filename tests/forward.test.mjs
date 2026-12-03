// forward/index.html: the old address's forwarder keeps the path, the query and the #/... route, and stays on the new
// address whatever the path looks like. The new address serves every page at its path and turns an old #/ route into
// its path itself (site/js/route.js), so both arrive where they pointed. The page's own script runs here against a stand-in location.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const template = readFileSync(new URL("../forward/index.html", import.meta.url), "utf8");
const page = template.replaceAll("__SITE_URL__", "https://example.com");   // as ci/hosting.py forward fills it in
const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

function forwardFrom(oldUrl) {
  const u = new URL(oldUrl);
  let target = null;
  const location = { pathname: u.pathname, search: u.search, hash: u.hash, replace: (to) => { target = to; } };
  for (const code of scripts) vm.runInNewContext(code, { location });
  return target;
}

test("one inline script, and the no-JavaScript fallback goes to the front page", () => {
  assert.equal(scripts.length, 1);
  assert.match(page, /<noscript><meta http-equiv="refresh" content="0; url=https:\/\/example\.com\/"><\/noscript>/);
  assert.ok(!page.includes("__SITE_URL__"));
});

test("the front page and a #/ route", () => {
  assert.equal(forwardFrom("https://variationalmonitor.github.io/"), "https://example.com/");
  assert.equal(forwardFrom("https://variationalmonitor.github.io/#/markets/BTC-PERP?range=30d"),
    "https://example.com/#/markets/BTC-PERP?range=30d");
});

test("a path and a query are kept", () => {
  assert.equal(forwardFrom("https://variationalmonitor.github.io/data/meta.json?t=1"), "https://example.com/data/meta.json?t=1");
  assert.equal(forwardFrom("https://variationalmonitor.github.io/index.html?utm=x#/overview"),
    "https://example.com/index.html?utm=x#/overview");
});

test("a page path, as the site now writes its addresses, is kept with its query", () => {
  assert.equal(forwardFrom("https://variationalmonitor.github.io/omni/markets/RE_ETH-PERP?range=30d&at=2026-11-30"),
    "https://example.com/omni/markets/RE_ETH-PERP?range=30d&at=2026-11-30");
});

test("a path that looks like another host stays on the new address", () => {
  const to = forwardFrom("https://variationalmonitor.github.io//evil.example/x");
  assert.equal(new URL(to).host, "example.com");
});
