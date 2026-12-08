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
  {"state": "ok"}       files downloaded: every file of FILES the site serves (a 404 is listed in `missing`), its
                        market/index.json and day/index.json, and the market and day files those two indexes list
  {"state": "none"}     meta.json answers 404: no build there
  {"state": "invalid"}  meta.json answers, but is not a Variational Monitor v2 meta.json (`why` says how)
  {"state": "error"}    the site could not be read, or an index, or a file an index lists, could not be fetched
                        (`errors`)
The gate fails on every state but ok: the site has been up since 23 Nov 2026, so a previous deployment that cannot be
read is an error, never a first deployment. A first deployment to a new address is said by hand (qa/gate.py
--first-deploy), never inferred. `age`, the standby and ci/hosting.py read the same states through live_meta().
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
         "revenue_accounts", "cohorts_traded", "share", "rewards-depth"]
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


def meta_problem(meta):
    """Why a parsed meta.json is not a Variational Monitor v2 one, or None when it is."""
    if not isinstance(meta, dict):
        return "it is not an object"
    try:
        dt.datetime.strptime(str(meta.get("built_at")), "%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return "built_at %r is not a UTC time" % (meta.get("built_at"),)
    try:
        dt.date.fromisoformat(str(meta.get("continuous_start")))
    except ValueError:
        return "continuous_start %r is not a date" % (meta.get("continuous_start"),)
    return None


def read_meta():
    """(state, meta, why): ok with the parsed meta.json; none (HTTP 404, no build there); invalid (it answers with
    something that is not a v2 meta.json: an older site, a page, a broken file); error (it could not be read)."""
    status, body = get("meta")
    if status == 404:
        return "none", None, "meta.json answers HTTP 404"
    if status != 200:
        return "error", None, "meta.json: %s" % body.decode("utf-8", "replace")[:200]
    try:
        meta = json.loads(body.decode("utf-8"))
    except ValueError:
        return "invalid", None, "meta.json is not JSON"
    why = meta_problem(meta)
    if why:
        return "invalid", None, "meta.json is not a Variational Monitor v2 build's: %s" % why
    return "ok", meta, ""


def live_meta():
    """(ok | none | invalid | error, meta or None): read_meta without the reason."""
    state, meta, _ = read_meta()
    return state, meta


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


def read_index(name, errors):
    """The deployed index file `name` as a dict, or None with the reason added to errors: the site has served
    market/index.json and day/index.json since before 23 Nov 2026, so a 404 or an unreadable one is an error."""
    status, body = get(name)
    if status != 200:
        errors.append("%s: %s" % (name, "HTTP 404" if status == 404 else body.decode("utf-8", "replace")[:200]))
        return None
    try:
        doc = json.loads(body.decode("utf-8"))
    except ValueError:
        doc = None
    if not isinstance(doc, dict):
        errors.append("%s: not a JSON object" % name)
        return None
    return doc


def fetch(args):
    os.makedirs(os.path.join(args.out, "market"), exist_ok=True)
    os.makedirs(os.path.join(args.out, "day"), exist_ok=True)
    state, meta, why = read_meta()
    doc = {"state": state, "base": BASE, "fetched": [], "missing": [], "errors": []}
    if why:
        doc["why"] = why
    if state == "error":
        doc["errors"].append(why)
    if state == "ok":
        names = list(FILES)
        # the market and day files the deployment's own indexes list: one that is not served is an error, never a
        # file left out of the comparison
        listed = set()
        day = dt.datetime.utcnow().strftime("%Y-%m-%d")
        index = read_index("market/index", doc["errors"])
        tickers = (index or {}).get("tickers")
        if index is not None and not (isinstance(tickers, list) and all(isinstance(t, str) for t in tickers)):
            doc["errors"].append("market/index: no list of tickers")
            tickers = []
        # a fixed set plus a sample that rotates with the day, so every listing is compared over time
        ranked = sorted(tickers or [], key=lambda t: hashlib.sha256((day + t).encode()).hexdigest())
        for t in [t for t in ALWAYS if t in (tickers or [])] + ranked[:SAMPLE]:
            listed.add("market/" + t)
            if "market/" + t not in names:
                names.append("market/" + t)
        index = read_index("day/index", doc["errors"])
        if index is not None:
            days = day_names(index, day)
            if not days:
                doc["errors"].append("day/index: no first and last date")
            names += ["day/index"] + days
            listed.update(days)
        for name in names:
            status, body = get(name)
            if status == 200:
                with open(os.path.join(args.out, name + ".json"), "wb") as fh:
                    fh.write(body)
                doc["fetched"].append(name)
            elif status == 404 and name not in listed:
                doc["missing"].append(name)
            else:
                doc["errors"].append("%s: %s%s" % (name, "HTTP 404" if status == 404 else body.decode("utf-8", "replace")[:200],
                                                   ", listed by the deployment's own index" if name in listed else ""))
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
    started, kept, general, missing, named = time.time(), 0, 0, 0, 0
    fallback = os.path.join(site, "og.png")
    for it in images:
        rel = str(it.get("file") or "")
        target = os.path.abspath(os.path.join(site, rel))
        if not rel.endswith(".png") or not target.startswith(os.path.join(os.path.abspath(site), "og") + os.sep):
            continue        # only images under og/
        named += 1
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
    print("og: %d images; %d drawn (or already in the folder), %d kept from %s, %d with the general image%s"
          % (named, named - kept - general - missing, kept, BASE, general, ", %d missing" % missing if missing else ""))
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
