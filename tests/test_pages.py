"""A file for every page address (pipeline/build_pages.py), the gate's check of them (qa/gate.py check_pages), and the
preview images a build did not draw (ci/live.py og). Invented markets only.

    /usr/bin/python3 -m unittest tests.test_pages
"""
import html
import importlib.util
import json
import os
import re
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "pipeline"))
sys.path.insert(0, os.path.join(ROOT, "ci"))
import build_pages as B  # noqa: E402
import live  # noqa: E402

SPEC = importlib.util.spec_from_file_location("gate_pages", os.path.join(ROOT, "qa", "gate.py"))
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)

AS_OF = "2026-12-03T02:00:00Z"
PNG = b"\x89PNG\r\n\x1a\n" + b"x" * 20


def write(path, doc):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as fh:
        json.dump(doc, fh)


class Fixture(unittest.TestCase):
    """35 listed markets (BIG00 the largest), one removed, one the router could not open."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.site = self.tmp.name
        self.data = os.path.join(self.site, "data")
        rows = [{"ticker": "BIG%02d-PERP" % i, "name": "Big %d" % i, "type": "perp", "vol24h": 1000.0 - i} for i in range(34)]
        rows.append({"ticker": "XAU-SWAP", "name": "Swap on Gold Spot", "type": "swap", "vol24h": 1000.0 - 3})   # ties BIG03
        ranked = sorted(rows, key=lambda r: (-r["vol24h"], r["ticker"]))
        write(os.path.join(self.data, "meta.json"), {"data_as_of": AS_OF, "built_at": "2026-12-03T02:05:00Z"})
        write(os.path.join(self.data, "markets_latest.json"), {"as_of": AS_OF, "rows": rows})
        self.tickers = [r["ticker"] for r in rows] + ["OLD-PERP", "BAD TICKER"]
        write(os.path.join(self.data, "market", "index.json"), {"tickers": self.tickers})
        for k, r in enumerate(ranked):
            write(os.path.join(self.data, "market", r["ticker"] + ".json"), {"ticker": r["ticker"], "name": r["name"], "type": r["type"],
                                                                            "facts": {"rank": k + 1, "removed": None}})
        write(os.path.join(self.data, "market", "OLD-PERP.json"), {"ticker": "OLD-PERP", "name": "Old Coin", "type": "perp",
                                                                   "facts": {"rank": None, "removed": "2026-01-22"}})
        self.top = [r["ticker"] for r in ranked[:30]]
        self.files = B.build(self.data)
        with open(B.CATALOG) as fh:
            self.pages = B.pages_of(fh.read())
        B.write(self.site, self.files)

    def read(self, rel):
        with open(os.path.join(self.site, rel)) as fh:
            return fh.read()

    def head(self, rel):
        return B.HEAD.findall(self.read(rel))[0]

    def tag(self, rel, pattern):
        m = re.search(pattern, self.head(rel))
        return html.unescape(m.group(1)) if m else None


class Pages(Fixture):
    def test_the_pages_come_from_the_navigation_in_its_order(self):
        ids = [p["id"] for p in self.pages]
        self.assertEqual(ids[0], "overview")
        self.assertEqual(ids[-1], "data")
        self.assertIn("omni/markets", ids)
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual([p for p in self.pages if p["sub"] == "market"][0]["id"], "omni/markets")
        self.assertEqual({p["id"]: p["section"] for p in self.pages}["financials/results"], "Financials")
        self.assertEqual({p["id"]: p["section"] for p in self.pages}["omni/share"], "Omni")

    def test_every_page_and_market_has_its_file_the_shell_with_its_own_head(self):
        with open(B.TEMPLATE) as fh:
            shell = B.HEAD.sub("", fh.read())
        for p in self.pages:
            text = self.read(p["id"] + "/index.html")
            self.assertEqual(B.HEAD.sub("", text), shell, p["id"])
            # before launch a page of the $VAR group that exists once the token trades is its group's home (dormant)
            want = p["id"].rsplit("/", 1)[0] if p.get("live_only") else p["id"]
            self.assertEqual(self.tag(p["id"] + "/index.html", r'<link rel="canonical" href="([^"]+)"'), "https://varmonitor.xyz/" + want)
        for t in self.tickers[:-1]:
            self.assertEqual(B.HEAD.sub("", self.read("omni/markets/%s/index.html" % t)), shell, t)
        self.assertFalse(os.path.exists(os.path.join(self.site, "omni", "markets", "BAD TICKER")))

    def test_titles_are_the_ones_the_pages_set_themselves(self):
        self.assertEqual(self.tag("overview/index.html", r"<title>([^<]+)</title>"), "Variational Monitor")
        self.assertEqual(self.tag("omni/markets/index.html", r"<title>([^<]+)</title>"), "Markets, Variational Monitor")
        self.assertEqual(self.tag("token/var/index.html", r"<title>([^<]+)</title>"), "$VAR, Variational Monitor")
        self.assertEqual(self.tag("omni/markets/XAU-SWAP/index.html", r"<title>([^<]+)</title>"), "XAU-SWAP, Variational Monitor")

    def test_descriptions_are_written_from_the_data(self):
        d = lambda rel: self.tag(rel, r'<meta name="description" content="([^"]+)"')
        self.assertEqual(d("omni/markets/BIG00-PERP/index.html"),
                         "Trading volume, open interest and funding for BIG00-PERP, the Big 0 perpetual, on Variational Omni.")
        self.assertEqual(d("omni/markets/XAU-SWAP/index.html"),
                         "Trading volume, open interest and financing for XAU-SWAP, the swap on Gold Spot, on Variational Omni.")
        self.assertIn("removed from Variational Omni on 22 Jan 2026", d("omni/markets/OLD-PERP/index.html"))
        self.assertIn("the 35 markets", d("omni/markets/index.html"))

    def test_the_30_largest_markets_have_their_own_image_the_rest_the_markets_page(self):
        img = lambda t: self.tag("omni/markets/%s/index.html" % t, r'<meta property="og:image" content="([^"]+)"')
        for t in self.top:
            self.assertEqual(img(t), "https://varmonitor.xyz/og/omni/markets/%s.png?v=20261203" % t)
        for t in set(self.tickers[:-1]) - set(self.top):
            self.assertEqual(img(t), "https://varmonitor.xyz/og/omni/markets.png?v=20261203")
        manifest = json.loads(self.read("og/index.json"))["images"]
        self.awake = [p for p in self.pages if not p.get("live_only")]
        self.assertEqual(len(manifest), len(self.awake) + 30)
        self.assertEqual(manifest[0]["file"], "og/overview.png")
        self.assertEqual(manifest[len(self.awake)]["path"], "/omni/markets/BIG00-PERP")
        self.assertEqual(manifest[len(self.awake)]["title"], "BIG00-PERP, Variational Monitor")
        # the $VAR page's first figures are multiples: its image carries its name only, and its text names no FDV
        bare = {m["path"]: m["figures"] for m in manifest[:len(self.awake)]}
        self.assertIs(bare["/token/var"], False)
        # the $VAR group's other pages (spec 37) carry their name alone before the launch too
        var_group = {"/token/var", "/token/var/buyback", "/token/var/genesis", "/token/var/holders"}
        self.assertTrue(all(bare[k] is False for k in var_group if k in bare))
        self.assertEqual(sorted(k for k in var_group if k not in bare), ["/token/var/buyback", "/token/var/genesis", "/token/var/holders"], "dormant: no image to draw")
        self.assertTrue(all(v for k, v in bare.items() if k not in var_group))
        self.assertNotIn("FDV", self.tag("token/var/index.html", r'<meta name="description" content="([^"]+)"'))

    def test_a_live_page_prints_the_figures_its_config_names(self):
        cfg = B.read_json(B.CONFIG)
        self.assertIs(B.figures_of(cfg, "token/var", self.data), False)         # before launch: its name only
        with open(os.path.join(self.data, "var_live.json"), "w") as fh:
            json.dump({"as_of": "2026-12-03T00:00:00Z", "token": {"symbol": "VAR"}}, fh)
        self.assertEqual(B.figures_of(cfg, "token/var", self.data), ["var.t_price", "var.t_volume"])
        self.assertEqual(B.figures_of(cfg, "token/var/genesis", self.data), ["var.t_claimed", "var.t_held"])
        self.assertIs(B.figures_of(cfg, "overview", self.data), True)

    def test_once_the_launch_is_named_the_group_pages_are_their_own(self):
        # dormant until launch: once var_launch.json names the launch, each page of the group has its own head and image
        write(os.path.join(self.data, "var_launch.json"), {"at": "2026-12-10T12:00Z", "venues": [{"venue": "bybit", "symbol": "VARUSDT"}]})
        files = B.build(self.data)
        head = B.HEAD.findall(files["token/var/holders/index.html"])[0]
        self.assertIn('<link rel="canonical" href="https://varmonitor.xyz/token/var/holders">', head)
        self.assertNotIn("noindex", head)
        self.assertIn("https://varmonitor.xyz/token/var/holders</loc>", files["sitemap.xml"])
        self.assertIn('"og/token/var/holders.png"', files["og/index.json"])

    def test_fallback_sitemap_and_robots(self):
        self.assertIn('content="noindex"', self.head("404.html"))
        self.assertNotIn("canonical", self.head("404.html"))
        locs = re.findall(r"<loc>([^<]+)</loc>", self.read("sitemap.xml"))
        self.assertEqual(len(locs), len([p for p in self.pages if not p.get("live_only")]) + len(self.tickers) - 1, "dormant pages are not in the sitemap")
        self.assertIn('content="noindex"', self.head("token/var/holders/index.html"))
        self.assertEqual(self.tag("token/var/holders/index.html", r"<title>([^<]+)</title>"), "$VAR, Variational Monitor")
        self.assertIn("https://varmonitor.xyz/omni/markets/OLD-PERP", locs)
        self.assertIn("Sitemap: https://varmonitor.xyz/sitemap.xml", self.read("robots.txt"))
        self.assertNotIn("Disallow: /data/", self.read("robots.txt"))     # a crawler that renders the page reads the data

    def test_a_market_gone_from_the_index_loses_its_file_and_the_data_folder_is_kept(self):
        os.makedirs(os.path.join(self.site, "omni", "markets", "GONE-PERP"))
        with open(os.path.join(self.site, "omni", "markets", "GONE-PERP", "index.html"), "w") as fh:
            fh.write("old")
        B.clear(self.site, self.pages)
        B.write(self.site, self.files)
        self.assertFalse(os.path.exists(os.path.join(self.site, "omni", "markets", "GONE-PERP")))
        self.assertTrue(os.path.exists(os.path.join(self.data, "meta.json")))
        self.assertTrue(os.path.exists(os.path.join(self.site, "data", "index.html")))
        self.assertEqual(B.check(self.site, self.files), [])

    def test_a_folder_with_other_files_keeps_them(self):
        keep = os.path.join(self.site, "omni", "notes.txt")
        with open(keep, "w") as fh:
            fh.write("not a page file")
        B.clear(self.site, self.pages)
        self.assertTrue(os.path.exists(keep))
        self.assertFalse(os.path.exists(os.path.join(self.site, "omni", "markets", "BIG00-PERP", "index.html")))


class GateCheck(Fixture):
    def run_check(self):
        old = gate.SITE_ROOT, gate.SITE_DATA
        gate.SITE_ROOT, gate.SITE_DATA = self.site, self.data
        try:
            rep = gate.Report()
            docs = gate.load_site(rep)
            gate.check_pages(rep, docs)
            return rep.rows[-1]
        finally:
            gate.SITE_ROOT, gate.SITE_DATA = old

    def test_passes_on_what_the_builder_wrote(self):
        section, _, status, details = self.run_check()
        self.assertEqual((section, status), ("page", "pass"), details)

    def test_a_missing_file_a_wrong_image_or_an_edited_body_fails(self):
        os.remove(os.path.join(self.site, "omni", "markets", "BIG05-PERP", "index.html"))
        rel = os.path.join(self.site, "omni", "markets", "BIG33-PERP", "index.html")
        with open(rel) as fh:
            text = fh.read()
        with open(rel, "w") as fh:
            fh.write(text.replace("og/omni/markets.png", "og/omni/markets/BIG33-PERP.png"))
        share = os.path.join(self.site, "omni", "share", "index.html")
        with open(share) as fh:
            text = fh.read()
        with open(share, "w") as fh:
            fh.write(text.replace("</body>", "<p>extra</p></body>"))
        _, _, status, details = self.run_check()
        self.assertEqual(status, "fail")
        text = "\n".join(details)
        self.assertIn("BIG05-PERP/index.html is missing", text)
        self.assertIn("BIG33-PERP/index.html: og:image", text)
        self.assertIn("omni/share/index.html is not site/index.html", text)

    def test_the_markets_with_an_image_follow_the_market_files_ranking(self):
        # the builder ranks by the latest table; if a market file's rank disagrees, the check says so
        last = self.top[-1]
        write(os.path.join(self.data, "market", last + ".json"), {"ticker": last, "name": "x", "type": "perp", "facts": {"rank": 31}})
        _, _, status, details = self.run_check()
        self.assertEqual(status, "fail")
        self.assertTrue(any("og/index.json lists" in d for d in details), details)
        self.assertTrue(any(last + "/index.html: og:image" in d for d in details), details)


class KeepTheDeployedImage(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.site = self.tmp.name
        write(os.path.join(self.site, "og", "index.json"), {"images": [
            {"file": "og/overview.png"}, {"file": "og/omni/markets.png"}, {"file": "og/omni/share.png"}, {"file": "../escape.png"}]})
        with open(os.path.join(self.site, "og.png"), "wb") as fh:
            fh.write(b"GENERAL")
        with open(os.path.join(self.site, "og", "overview.png"), "wb") as fh:
            fh.write(b"DRAWN")
        self.real = live.get_file
        self.addCleanup(setattr, live, "get_file", self.real)

    def test_drawn_kept_deployed_copy_else_the_general_image(self):
        asked = []

        def fake(rel, timeout=15):
            asked.append(rel)
            return (200, PNG) if rel == "og/omni/markets.png" else (404, b"<!doctype html>")
        live.get_file = fake

        class Args:
            site = self.site
        self.assertEqual(live.og(Args), 0)
        def read(rel):
            with open(os.path.join(self.site, rel), "rb") as fh:
                return fh.read()
        self.assertEqual(read("og/overview.png"), b"DRAWN")            # drawn by this build: untouched, not asked for
        self.assertEqual(read("og/omni/markets.png"), PNG)              # the deployed copy
        self.assertEqual(read("og/omni/share.png"), b"GENERAL")         # none deployed (a 404 page is not an image)
        self.assertEqual(sorted(asked), ["og/omni/markets.png", "og/omni/share.png"])
        self.assertFalse(os.path.exists(os.path.join(os.path.dirname(self.site), "escape.png")))

    def test_no_manifest_is_not_an_error(self):
        os.remove(os.path.join(self.site, "og", "index.json"))

        class Args:
            site = self.site
        self.assertEqual(live.og(Args), 0)


if __name__ == "__main__":
    unittest.main()
