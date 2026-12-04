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

Descriptions with figures (pages.json `described` and `market_described`): a page's description carries two or three of
its own headline figures as of the latest complete UTC day, the day before meta.json's data_as_of, read from the files the
page reads and formatted as the page formats them (fmt, site/js/format.js's rules); a figure that is missing, or a text
that runs to 160 characters, leaves the page its sentence without figures. The gate's page check ties each figure to its
file. No valuation figure on the $VAR page's description.

Pages come from the navigation in site/js/catalog.js (NAV and FOOT); markets from market/index.json, with their name
and type from markets_latest.json, or from their own file once they are no longer listed. Paths: VM_SITE_DATA (the
data folder); the site root is VM_SITE_ROOT, else the data folder's parent (site/ on the runner, the preview folder).

It never holds the build: a failure is printed and the gate's page check (qa/gate.py check_pages) holds the deploy.
"""
import argparse
import datetime as dt
from decimal import Decimal, ROUND_HALF_UP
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


# ---- figures as the page prints them (site/js/format.js fmt): three significant digits, K, M, B or T from 10,000 up
MINUS = "\u2212"
UNITS = [(1e12, "T"), (1e9, "B"), (1e6, "M"), (1e3, "K")]
DESC_MAX = 160          # a description with figures runs to fewer characters than this


def to_fixed(x, n):
    """JavaScript's Number.prototype.toFixed for x >= 0: the exact binary value, a tie rounded up."""
    return str(Decimal(x).quantize(Decimal(1).scaleb(-n), rounding=ROUND_HALF_UP))


def _group(text):
    head, dot, tail = text.partition(".")
    return re.sub(r"\B(?=(\d{3})+(?!\d))", ",", head) + dot + tail


def _trim(text):
    return re.sub(r"\.?0+$", "", text) if "." in text else text


def _sig3(a):
    return to_fixed(a, 0) if a >= 100 else to_fixed(a, 1) if a >= 10 else to_fixed(a, 2)


def _compact(a):
    for i, (div, suf) in enumerate(UNITS):
        if a >= div or i == len(UNITS) - 1:
            text = _sig3(a / div)
            if float(text) >= 1000 and i > 0:
                return _sig3(a / UNITS[i - 1][0]) + UNITS[i - 1][1]
            return text + suf
    return str(a)


def fmt(value, unit):
    """A figure as the page prints it: usd ($4.18B, $609M, $1,234, $12.50), count (12,982), pct (11.8%), date (3 Dec
    2026), plain (51)."""
    if unit == "date":
        return fmt_date(value)
    if unit == "plain":
        return str(int(value)) if float(value).is_integer() else str(value)
    a = abs(value)
    if unit == "usd":
        body = ("$" + _compact(a) if a >= 9999.5 else "$0" if a < 0.005 else "$" + _group(to_fixed(a, 0)) if a >= 100
                else "$" + to_fixed(a, 2))
    elif unit == "count":
        body = _group(to_fixed(a, 0) if float(a).is_integer() or a >= 100 else _trim(to_fixed(a, 1)))
    elif unit == "pct":
        p = a * 100
        body = _group(to_fixed(p, 0)) + "%" if p >= 999.95 else to_fixed(p, 1) + "%"
    else:
        raise ValueError("unit " + unit)
    return body if not re.search(r"[1-9]", body) else (MINUS if value < 0 else "") + body


def latest_day(as_of):
    """The latest complete UTC day: the day before the data's day (a reading at 00:00 closes the day before it)."""
    return (dt.date.fromisoformat(as_of[:10]) - dt.timedelta(days=1)).isoformat() if re.match(r"^\d{4}-\d\d-\d\d", as_of or "") else None


def _pick(doc, path):
    for k in path.split("."):
        doc = doc.get(k) if isinstance(doc, dict) else None
    return doc


def figure(spec, read, day, ticker=None):
    """(value, text) of one figure of pages.json as of `day` (an ISO day), or None when the file does not hold it.
    `read(name)` gives a data file (None when it is missing)."""
    doc = read(spec["file"].replace("<TICKER>", ticker or ""))
    if not isinstance(doc, dict) or not day:
        return None
    try:
        if "col" in spec:
            root = doc.get(spec["root"]) if spec.get("root") else doc
            dates, col = root.get("dates") or [], _pick(root, spec["col"])
            if not isinstance(col, list) or len(col) != len(dates) or day not in dates or col[dates.index(day)] is None:
                return None
            days = spec.get("days")
            if days is None:
                value = col[dates.index(day)]
            else:
                start = dates[0] if days == "all" else (dt.date.fromisoformat(day) - dt.timedelta(days=days - 1)).isoformat()
                if start < dates[0]:
                    return None             # the file does not reach back over the whole window
                value = 0.0
                for d, v in zip(dates, col):     # in date order, as the page adds a range up
                    if start <= d <= day and v is not None:
                        value += v
            if spec.get("scale"):
                value = value * spec["scale"][0] / spec["scale"][1]
        elif "list" in spec:
            key = spec.get("date", "end")
            items = [x for x in (doc.get(spec["list"]) or []) if isinstance(x, dict) and isinstance(x.get(key), str) and x[key][:10] <= day]
            if not items or items[-1].get(spec["field"]) is None:
                return None
            value = items[-1][spec["field"]]
        else:
            value = _pick(doc, spec["path"])
            dated = _pick(doc, spec["dated"]) if spec.get("dated") else None
            if value is None or (spec.get("dated") and not (isinstance(dated, str) and dated[:10] <= day)):
                return None
            if spec.get("of"):
                whole = _pick(doc, spec["of"])
                if whole is None:
                    return None
                return (value, whole), "%s of %s" % (fmt(value, spec["unit"]), fmt(whole, spec["unit"]))
        return value, fmt(value, spec["unit"])
    except (TypeError, ValueError, KeyError, AttributeError):
        return None


def described(entry, read, day, fields, ticker=None):
    """A description with its figures as of `day`, or None (a figure missing, or 160 characters or more)."""
    if not entry or not day:
        return None
    texts = {}
    for name, spec in entry["figures"].items():
        got = figure(spec, read, day, ticker)
        if got is None:
            return None
        texts[name] = got[1]
    text = entry["text"].format(day=fmt_date(day), **dict(fields, **texts))
    return text if len(text) < DESC_MAX else None


def ranked(rows):
    """Listed tickers by the latest table's 24-hour volume, largest first, ties by ticker (pipeline/market/facts.py)."""
    return [r["ticker"] for r in sorted(rows, key=lambda r: (-(r.get("vol24h") or 0), r["ticker"]))]


def swap_phrase(name):
    return "the swap on " + name[len("Swap on "):] if name.startswith("Swap on ") else "the %s swap" % name


def market_text(cfg, ticker, info, read=None, day=None):
    name = (info.get("name") or ticker).strip()
    swap = info.get("type") == "swap"
    removed = info.get("removed")
    key = ("removed_swap" if swap else "removed") if removed else ("swap" if swap else "perp")
    fields = {"ticker": ticker, "name": swap_phrase(name) if swap else name}
    # a listed market's page carries its day's volume and open interest (pages.json market_described)
    if not removed and read is not None:
        text = described((cfg.get("market_described") or {}).get(key), read, day, fields, ticker)
        if text:
            return text
    return cfg["market"][key].format(removed=fmt_date(removed) if removed else "", **fields)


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
    cache = {}

    def read(name):
        """A data file by name (market/BTC-PERP), read once; None when it is missing or not JSON."""
        if name not in cache:
            try:
                cache[name] = read_json(os.path.join(data, name + ".json"))
            except (OSError, ValueError):
                cache[name] = None
        return cache[name]
    day = latest_day(as_of)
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
    # a description written for the dormant state (`dormant_only`: the $VAR page's points before the launch) is not used
    # once the token trades
    for_now = lambda entry: entry if entry and not (entry.get("dormant_only") and not dormant) else None
    # a page's plain description: once the launch is named, its launch-state one where it has one (`pages_live`)
    plain = lambda pid: ((None if dormant else (cfg.get("pages_live") or {}).get(pid)) or cfg["pages"][pid]).format(listed=len(latest))
    desc_of = lambda pid: described(for_now((cfg.get("described") or {}).get(pid)), read, day, {"listed": len(latest)}) or plain(pid)
    for p in pages:
        if p["id"] in asleep:
            # exactly its group home's head (the home's own description, figures included), noindex
            g = by_id.get(p["id"].rsplit("/", 1)[0]) or by_id[home]
            gt = page_title(g, home)
            files[p["id"] + "/index.html"] = shell(head_block(gt, desc_of(g["id"]), "%s/%s" % (origin, g["id"]), image_of(g["id"]), gt, noindex=True))
            continue
        title = page_title(p, home)
        desc = desc_of(p["id"])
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
                doc = read("market/" + t) or {}
                info = {"name": doc.get("name"), "type": doc.get("type"), "removed": (doc.get("facts") or {}).get("removed")}
            path = "%s/%s" % (markets_page["id"], t)
            title = "%s, %s" % (t, SITE_NAME)
            image = image_of(path) if t in own else image_of(markets_page["id"])
            files[path + "/index.html"] = shell(head_block(title, market_text(cfg, t, info, read, day), "%s/%s" % (origin, path), image, title))
            cache.pop("market/" + t, None)      # 700 market files: keep none of them once its page is written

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
