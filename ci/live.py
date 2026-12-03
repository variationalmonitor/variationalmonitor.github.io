#!/usr/bin/env python3
"""Read the deployed site. Python standard library only.

    ci/live.py age                      minutes since the deployed build (meta.json built_at); writes age_min and
                                        fresh=1|0 to $GITHUB_OUTPUT (fresh: younger than --fresh-minutes)
    ci/live.py fetch --out qa/out/previous
                                        download the deployed data files the gate compares history against: the
                                        whole-history files, market/<TICKER> and day/<date> files on a sample
    ci/live.py og --site site           every preview image og/index.json names that the image step did not draw
                                        (qa/og/pages.mjs): the deployed copy, else the site's general og.png, so a
                                        page's file never names a missing image. Never fails (exit 0).

The base URL is $SITE_URL (default https://varmonitor.xyz). `fetch` writes _status.json:
  {"state": "ok"}       files downloaded
  {"state": "none"}     no Variational Monitor v2 build is deployed there (first deploy): the gate skips the comparison
  {"state": "error"}    the site could not be read: the gate treats that as a failure, it never skips silently
"""
import argparse
import datetime as dt
import hashlib
import json
import os
import shutil
import sys
import time
import urllib.error
import urllib.request

BASE = os.environ.get("SITE_URL", "https://varmonitor.xyz").rstrip("/")
FILES = ["meta", "events", "volume_daily", "oi_daily", "peers_oi", "markets_latest", "markets_listed",
         "swap_pairs", "tradfi", "concentration", "execution_venue", "olp_market", "financials", "treasury", "olp_chain",
         "accounts", "pools_snapshot", "tvl", "cohorts", "rewards", "spreads_daily", "token", "research", "market/index",
         "revenue_accounts", "cohorts_traded", "share"]
ALWAYS = ["BTC-PERP", "ETH-PERP", "SOL-PERP", "HYPE-PERP", "XAU-PERP", "XAU-SWAP", "US500-SWAP"]
SAMPLE = 12
# day/<date> files (pipeline/build_days.py): the newest few, still provisional in volume_daily, and a sample of the rest
# that rotates with the day; a site that has no day/index.json yet (deployed before the folder existed) has none to compare
DAY_LAST = 3
DAY_SAMPLE = 12


def day_names(index, today):
    """The day files to compare, from the deployed day/index.json ({first, last, ...}): the DAY_LAST newest dates and
    DAY_SAMPLE others ranked by a hash of today's date, so every day is compared over time."""
    try:
        a, b = dt.date.fromisoformat(index["first"]), dt.date.fromisoformat(index["last"])
    except (KeyError, TypeError, ValueError):
        return []
    dates = [(a + dt.timedelta(days=k)).isoformat() for k in range((b - a).days + 1)]
    newest, rest = dates[-DAY_LAST:], dates[:-DAY_LAST]
    ranked = sorted(rest, key=lambda d: hashlib.sha256((today + d).encode()).hexdigest())
    return ["day/" + d for d in sorted(ranked[:DAY_SAMPLE]) + newest]


def get(path, tries=3):
    """(status, bytes). 404 is returned as such; other failures are retried."""
    url = "%s/data/%s.json?t=%d" % (BASE, path, int(time.time()))
    last = None
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Cache-Control": "no-cache"})
            with urllib.request.urlopen(req, timeout=30) as resp:
                return 200, resp.read()
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return 404, b""
            last = "HTTP %d" % exc.code
        except (urllib.error.URLError, OSError) as exc:
            last = str(exc)
        time.sleep(3 * (attempt + 1))
    return 0, (last or "error").encode()


def live_meta():
    status, body = get("meta")
    if status == 404:
        return "none", None
    if status != 200:
        return "error", None
    try:
        meta = json.loads(body.decode("utf-8"))
    except ValueError:
        return "none", None          # the old site answers with something else
    if not isinstance(meta, dict) or "continuous_start" not in meta or "built_at" not in meta:
        return "none", None
    return "ok", meta


def age(args):
    state, meta = live_meta()
    minutes = 99999
    if state == "ok":
        built = dt.datetime.strptime(meta["built_at"], "%Y-%m-%dT%H:%M:%SZ")
        minutes = int((dt.datetime.utcnow() - built).total_seconds() // 60)
    fresh = 1 if minutes < args.fresh_minutes else 0
    print("deployed build: %s, %s minutes old (%s)" % (state, minutes, "fresh" if fresh else "due"))
    target = os.environ.get("GITHUB_OUTPUT")
    if target:
        with open(target, "a") as fh:
            fh.write("age_min=%d\nfresh=%d\n" % (minutes, fresh))
    return 0


def fetch(args):
    os.makedirs(os.path.join(args.out, "market"), exist_ok=True)
    os.makedirs(os.path.join(args.out, "day"), exist_ok=True)
    state, meta = live_meta()
    doc = {"state": state, "base": BASE, "fetched": [], "missing": [], "errors": []}
    if state == "ok":
        names = list(FILES)
        status, body = get("market/index")
        tickers = []
        if status == 200:
            try:
                tickers = json.loads(body.decode("utf-8")).get("tickers", [])
            except ValueError:
                tickers = []
        # a fixed set plus a sample that rotates with the day, so every listing is compared over time
        day = dt.datetime.utcnow().strftime("%Y-%m-%d")
        ranked = sorted(tickers, key=lambda t: hashlib.sha256((day + t).encode()).hexdigest())
        for t in [t for t in ALWAYS if t in tickers] + ranked[:SAMPLE]:
            if "market/" + t not in names:
                names.append("market/" + t)
        status, body = get("day/index")
        if status == 200:
            try:
                names += ["day/index"] + day_names(json.loads(body.decode("utf-8")), day)
            except ValueError:
                names.append("day/index")         # unreadable: fetched again below, and the gate says so
        elif status == 404:
            doc["missing"].append("day/index")    # deployed before the day files existed: nothing to compare
        else:
            doc["errors"].append("day/index: %s" % body.decode("utf-8", "replace"))
        for name in names:
            status, body = get(name)
            if status == 200:
                with open(os.path.join(args.out, name + ".json"), "wb") as fh:
                    fh.write(body)
                doc["fetched"].append(name)
            elif status == 404:
                doc["missing"].append(name)
            else:
                doc["errors"].append("%s: %s" % (name, body.decode("utf-8", "replace")))
        if doc["errors"]:
            doc["state"] = "error"
        doc["built_at"] = meta.get("built_at")
    with open(os.path.join(args.out, "_status.json"), "w") as fh:
        json.dump(doc, fh, indent=1)
    print("previous deployment: %s (%d files, %d missing, %d errors) from %s"
          % (doc["state"], len(doc["fetched"]), len(doc["missing"]), len(doc["errors"]), BASE))
    return 0


OG_BUDGET_S = 90           # the whole fill; an image not fetched by then takes og.png


def get_file(rel, timeout=15):
    """(status, bytes) of a deployed file, one try."""
    url = "%s/%s" % (BASE, rel)
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "variational-monitor-deploy", "Cache-Control": "no-cache"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, b""
    except (urllib.error.URLError, OSError):
        return 0, b""


def og(args):
    """Fill the preview images the image step left out: the deployed one, else og.png. Exit 0 whatever happens."""
    site = args.site
    try:
        with open(os.path.join(site, "og", "index.json")) as fh:
            images = json.load(fh).get("images") or []
    except (OSError, ValueError) as exc:
        print("og: no og/index.json in %s (%s); nothing to fill" % (site, exc))
        return 0
    started, kept, general, missing = time.time(), 0, 0, 0
    fallback = os.path.join(site, "og.png")
    for it in images:
        rel = str(it.get("file") or "")
        target = os.path.abspath(os.path.join(site, rel))
        if not rel.endswith(".png") or not target.startswith(os.path.join(os.path.abspath(site), "og") + os.sep):
            continue        # only images under og/
        if os.path.isfile(target):
            continue
        body = b""
        if time.time() - started < OG_BUDGET_S:
            status, body = get_file(rel)
            if status != 200 or not body.startswith(b"\x89PNG"):
                body = b""
        os.makedirs(os.path.dirname(target), exist_ok=True)
        if body:
            with open(target + ".tmp", "wb") as fh:
                fh.write(body)
            os.replace(target + ".tmp", target)
            kept += 1
        elif os.path.isfile(fallback):
            shutil.copyfile(fallback, target)
            general += 1
        else:
            missing += 1
    drawn = len(images) - kept - general - missing
    print("og: %d images; %d drawn (or already in the folder), %d kept from %s, %d with the general image%s"
          % (len(images), drawn, kept, BASE, general, ", %d missing" % missing if missing else ""))
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("age")
    p.add_argument("--fresh-minutes", type=int, default=50)
    p = sub.add_parser("fetch")
    p.add_argument("--out", required=True)
    p = sub.add_parser("og")
    p.add_argument("--site", required=True)
    args = parser.parse_args()
    return {"age": age, "fetch": fetch, "og": og}[args.cmd](args)


if __name__ == "__main__":
    sys.exit(main())
