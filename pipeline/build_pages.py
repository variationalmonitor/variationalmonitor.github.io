#!/usr/bin/python3
"""A file for every page address: <site>/<page path>/index.html, sitemap.xml, robots.txt, 404.html and og/index.json.
Python standard library only.

    /usr/bin/python3 pipeline/build_pages.py            write them from the data files and site/index.html
    /usr/bin/python3 pipeline/build_pages.py --check    build them in memory and compare with the files on disk

The site routes by path (`/omni/markets/BTC-PERP?range=30d`, site/js/route.js). Each page and each market page gets
its own copy of site/index.html, identical byte for byte except the block between `<!--head` and `<!--/head-->`: its
title (the one the page sets itself), a description written from the data (pipeline/config/pages.json), its canonical
address, and the Open Graph and X tags naming its preview image. Assets and data are addressed from the site's root,
so the copy serves its path as the front page serves `/`. A path without a file (a market listed since the build) gets
404.html, the same shell with the general head, and the page routes it as usual (hosting/wrangler.toml).

Preview images (qa/og/pages.mjs draws them in the publish job, after the gate): og/<page path>.png for every page and
for the 30 largest markets by the latest table's 24-hour volume (ties by ticker, as market/<TICKER>.json `facts.rank`
orders them); every other market names the Markets page's image. og/index.json lists the images to draw; ci/live.py og
keeps the deployed image wherever one was not drawn. The image address carries the data's UTC day (`?v=20261203`): a
preview cached by its image address is at most a day old, and the 700-odd page files change once a day, not at every
hourly deploy (the images themselves are redrawn every hour at the same address).

Pages come from the navigation in site/js/catalog.js (NAV and FOOT); markets from market/index.json, with their name
and type from markets_latest.json, or from their own file once they are no longer listed. Paths: VM_SITE_DATA (the
data folder); the site root is VM_SITE_ROOT, else the data folder's parent (site/ on the runner, the preview folder).

It never holds the build: a failure is printed and the gate's page check (qa/gate.py check_pages) holds the deploy.
"""
import argparse
import datetime as dt
import html
import json
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
TEMPLATE = os.path.join(ROOT, "site", "index.html")
CATALOG = os.path.join(ROOT, "site", "js", "catalog.js")
CONFIG = os.path.join(HERE, "config", "pages.json")
SITE_DATA = os.environ.get("VM_SITE_DATA") or os.path.join(ROOT, "site", "data")
SITE_ROOT = os.environ.get("VM_SITE_ROOT") or os.path.dirname(os.path.abspath(SITE_DATA))
OWN_IMAGES = 30                       # markets with a preview image of their own, by rank
SITE_NAME = "Variational Monitor"
HEAD = re.compile(r"(?s)  <!--head\b.*?<!--/head-->\n")
MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
TICKER = re.compile(r"^[A-Za-z0-9._-]{1,80}$")     # what the router accepts as a market key (site/js/route.js)


def read_json(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def pages_of(text):
    """The pages of the navigation in catalog.js order (NAV, then FOOT): [{id, label, section, sub}]. A page's section is
    the product it sits under (Omni), else its section header, as the catalog's `flat` gives it."""
    nav = text[text.index("export const NAV"):text.index("export const FOOT")]
    foot = text[text.index("export const FOOT"):].split("\n", 1)[0]
    token = re.compile(r"section:\s*'([^']+)'|label:\s*'([^']+)',\s*product:\s*true|"
                       r"\bid:\s*'([a-z][a-z0-9/]*)',\s*label:\s*'([^']+)'((?:,\s*\w+:\s*'[^']*')*)")
    out, section = [], None
    for part, src in ((nav, True), (foot, False)):
        for m in token.finditer(part):
            if m.group(1) or m.group(2):
                section = m.group(1) or m.group(2)
                continue
            props = dict(re.findall(r"(\w+):\s*'([^']*)'", m.group(5) or ""))
            # `liveOnly: true` (a page of the $VAR group that exists once the token trades), anywhere in its entry
            entry = part[m.end():part.find("}", m.end())]
            out.append({"id": m.group(3), "label": m.group(4), "section": section if src and out else None,
                        "sub": props.get("sub"), "heading": props.get("heading"), "live_only": bool(re.search(r"\bliveOnly:\s*true", entry))})
    ids = [p["id"] for p in out]
    if not out or len(set(ids)) != len(ids):
        raise ValueError("catalog.js: no pages, or a page twice, in NAV and FOOT")
    return out


def page_title(page, home):
    """The title the page sets itself (site/js/app.js build): its heading (the $VAR group's Price page is `$VAR`) or its
    label, then the site's name; the front page its name."""
    return SITE_NAME if page["id"] == home else "%s, %s" % (page.get("heading") or page["label"], SITE_NAME)


def fmt_date(day):
    return "%d %s %s" % (int(day[8:10]), MONTHS[int(day[5:7]) - 1], day[:4])


def ranked(rows):
    """Listed tickers by the latest table's 24-hour volume, largest first, ties by ticker (pipeline/market/facts.py)."""
    return [r["ticker"] for r in sorted(rows, key=lambda r: (-(r.get("vol24h") or 0), r["ticker"]))]


def swap_phrase(name):
    return "the swap on " + name[len("Swap on "):] if name.startswith("Swap on ") else "the %s swap" % name


def market_text(cfg, ticker, info):
    name = (info.get("name") or ticker).strip()
    swap = info.get("type") == "swap"
    removed = info.get("removed")
    key = ("removed_swap" if swap else "removed") if removed else ("swap" if swap else "perp")
    return cfg["market"][key].format(ticker=ticker, name=swap_phrase(name) if swap else name,
                                     removed=fmt_date(removed) if removed else "")


def origin_of(template):
    m = re.search(r'<meta property="og:url" content="(https://[^/"]+)/', template)
    if not m:
        raise ValueError("site/index.html: no og:url to take the site's address from")
    return m.group(1)


def head_block(title, desc, url, image, alt, noindex=False):
    e = lambda s: html.escape(s, quote=True)
    lines = ["  <!--head: written by pipeline/build_pages.py for this address -->",
             '  <meta name="description" content="%s">' % e(desc)]
    if noindex:
        lines.append('  <meta name="robots" content="noindex">')
    if url:
        lines.append('  <link rel="canonical" href="%s">' % e(url))
    lines += ['  <meta property="og:type" content="website">',
              '  <meta property="og:site_name" content="%s">' % SITE_NAME,
              '  <meta property="og:title" content="%s">' % e(title),
              '  <meta property="og:description" content="%s">' % e(desc)]
    if url:
        lines.append('  <meta property="og:url" content="%s">' % e(url))
    lines += ['  <meta property="og:image" content="%s">' % e(image),
              '  <meta property="og:image:width" content="1200">',
              '  <meta property="og:image:height" content="630">',
              '  <meta property="og:image:alt" content="%s">' % e(alt),
              '  <meta name="twitter:card" content="summary_large_image">',
              '  <meta name="twitter:title" content="%s">' % e(title),
              '  <meta name="twitter:description" content="%s">' % e(desc),
              '  <meta name="twitter:image" content="%s">' % e(image),
              "  <title>%s</title>" % e(title),
              "  <!--/head-->", ""]
    return "\n".join(lines)


def figures_of(cfg, page, data):
    """What a page's preview image prints: the figures of the cards pages.json names once the page is live (`live`: its
    state file holds a value at its path), else none for a `bare` page, else the first two headline figures (True)."""
    live = (cfg.get("live") or {}).get(page)
    if live:
        try:
            doc = read_json(os.path.join(data, live["file"] + ".json"))
        except (OSError, ValueError):
            doc = None
        node = doc
        for k in live["path"].split("."):
            node = node.get(k) if isinstance(node, dict) else None
        if node is not None:
            return list(live["figures"])
    return page not in cfg.get("bare", [])


def build(data=SITE_DATA):
    """{relative path: text} of every file this builder writes, and the manifest of images."""
    with open(TEMPLATE, encoding="utf-8") as fh:
        template = fh.read()
    if len(HEAD.findall(template)) != 1:
        raise ValueError("site/index.html: expected one <!--head ... <!--/head--> block")
    with open(CATALOG, encoding="utf-8") as fh:
        pages = pages_of(fh.read())
    cfg = read_json(CONFIG)
    meta = read_json(os.path.join(data, "meta.json"))
    latest = read_json(os.path.join(data, "markets_latest.json")).get("rows") or []
    tickers = read_json(os.path.join(data, "market", "index.json")).get("tickers") or []
    origin = origin_of(template)
    as_of = meta.get("data_as_of") or meta.get("built_at") or ""
    # the data's UTC day (20261203): a cached preview is at most a day old, and the page files change once a day
    version = re.sub(r"\D", "", as_of[:10]) or "0"
    home = pages[0]["id"]
    markets_page = next((p for p in pages if p.get("sub") == "market"), None)
    missing = [p["id"] for p in pages if p["id"] not in cfg["pages"]]
    if missing:
        raise ValueError("pipeline/config/pages.json has no description for %s" % ", ".join(missing))

    image_of = lambda path: "%s/og/%s.png?v=%s" % (origin, path, version)
    files, images = {}, []
    shell = lambda block: HEAD.sub(lambda _: block, template, count=1)
    # Dormant until launch: before the $VAR page's launch facts name anything (var_live's token, var_launch.json), a
    # page that exists only once the token trades (`liveOnly`) is its group's home to a reader and a crawler: the home's
    # title, description, address and image, marked noindex, and in neither the sitemap nor the images to draw
    def doc_of(name):
        try:
            d = read_json(os.path.join(data, name + ".json"))
            return d if isinstance(d, dict) else {}
        except (OSError, ValueError):
            return {}
    dormant = doc_of("var_live").get("token") is None and not doc_of("var_launch")
    by_id = {p["id"]: p for p in pages}
    asleep = {p["id"] for p in pages if p.get("live_only") and dormant}
    for p in pages:
        if p["id"] in asleep:
            g = by_id.get(p["id"].rsplit("/", 1)[0]) or by_id[home]
            gt = page_title(g, home)
            files[p["id"] + "/index.html"] = shell(head_block(gt, cfg["pages"][g["id"]].format(listed=len(latest)), "%s/%s" % (origin, g["id"]), image_of(g["id"]), gt, noindex=True))
            continue
        title = page_title(p, home)
        desc = cfg["pages"][p["id"]].format(listed=len(latest))
        files[p["id"] + "/index.html"] = shell(head_block(title, desc, "%s/%s" % (origin, p["id"]), image_of(p["id"]), title))
        images.append({"file": "og/%s.png" % p["id"], "path": "/" + p["id"], "title": title, "name": p["label"],
                       "section": p["section"], "figures": figures_of(cfg, p["id"], data)})

    if markets_page:
        rows = {r["ticker"]: r for r in latest}
        # the 30 largest by rank (facts.rank counts every listed market); one without a page file has no image either
        top = [t for t in ranked(latest)[:OWN_IMAGES] if t in tickers and TICKER.match(t)]
        own = set(top)
        for t in top:
            images.append({"file": "og/%s/%s.png" % (markets_page["id"], t), "path": "/%s/%s" % (markets_page["id"], t),
                           "title": "%s, %s" % (t, SITE_NAME), "name": t, "sub": rows[t].get("name") or "",
                           "section": None, "market": True})
        for t in tickers:
            if not TICKER.match(t):
                continue        # the router would not open it either
            info = rows.get(t)
            if info is None:
                try:
                    doc = read_json(os.path.join(data, "market", t + ".json"))
                except (OSError, ValueError):
                    doc = {}
                info = {"name": doc.get("name"), "type": doc.get("type"), "removed": (doc.get("facts") or {}).get("removed")}
            path = "%s/%s" % (markets_page["id"], t)
            title = "%s, %s" % (t, SITE_NAME)
            image = image_of(path) if t in own else image_of(markets_page["id"])
            files[path + "/index.html"] = shell(head_block(title, market_text(cfg, t, info), "%s/%s" % (origin, path), image, title))

    files["404.html"] = shell(head_block(SITE_NAME, cfg["fallback"], None, origin + "/og.png", SITE_NAME, noindex=True))
    paths = [p["id"] for p in pages if p["id"] not in asleep] + (["%s/%s" % (markets_page["id"], t) for t in tickers if TICKER.match(t)] if markets_page else [])
    stamp = as_of if re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$", as_of) else None
    files["sitemap.xml"] = "".join(
        ['<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n']
        + ["  <url><loc>%s/%s</loc>%s</url>\n" % (origin, html.escape(x), "<lastmod>%s</lastmod>" % stamp if stamp else "") for x in paths]
        + ["</urlset>\n"])
    files["robots.txt"] = "User-agent: *\nAllow: /\nDisallow: /store/\n\nSitemap: %s/sitemap.xml\n" % origin
    files["og/index.json"] = json.dumps({"as_of": as_of, "origin": origin, "images": images}, indent=1) + "\n"
    return files


def owned_dirs(pages):
    """The top folders of the page paths (overview, omni, ...); `data` holds the data files and is never removed."""
    return sorted({p["id"].split("/")[0] for p in pages} - {"data"})


def clear(site, pages):
    """Remove the page files of an earlier build (a market since gone), leaving anything that is not one alone."""
    for top in owned_dirs(pages):
        folder = os.path.join(site, top)
        if not os.path.isdir(folder) or os.path.islink(folder):
            continue
        names = [n for _, _, fs in os.walk(folder) for n in fs]
        if names and all(n == "index.html" for n in names):
            shutil.rmtree(folder)
        else:
            for dirpath, _, fs in os.walk(folder):
                if "index.html" in fs:
                    os.remove(os.path.join(dirpath, "index.html"))


def write(site, files):
    for rel, text in files.items():
        path = os.path.join(site, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path + ".tmp", "w", encoding="utf-8") as fh:
            fh.write(text)
        os.replace(path + ".tmp", path)


def check(site, files):
    bad = []
    for rel, text in files.items():
        try:
            with open(os.path.join(site, rel), encoding="utf-8") as fh:
                if fh.read() != text:
                    bad.append("%s differs" % rel)
        except OSError:
            bad.append("%s missing" % rel)
    return bad


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--offline", action="store_true", help="accepted for build.py; this builder reads no network")
    args = parser.parse_args()
    try:
        files = build()
        if args.check:
            bad = check(SITE_ROOT, files)
            for b in bad[:20]:
                print("FAIL " + b)
            print("pages: %d files, %s" % (len(files), "%d problems" % len(bad) if bad else "all as built"))
            return 1 if bad else 0
        with open(CATALOG, encoding="utf-8") as fh:
            clear(SITE_ROOT, pages_of(fh.read()))
        write(SITE_ROOT, files)
        n = sum(1 for k in files if k.endswith("/index.html"))
        print("pages: %d page files, 404.html, sitemap.xml, robots.txt, og/index.json (%d images to draw) in %s"
              % (n, len(json.loads(files["og/index.json"])["images"]), SITE_ROOT))
    except Exception as exc:  # noqa: BLE001  (never holds the build: the gate's page check holds the deploy)
        print("pages: FAILED, no page files written (%s: %s)" % (type(exc).__name__, exc))
        return 1 if args.check else 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
