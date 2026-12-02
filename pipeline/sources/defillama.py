"""DefiLlama open-interest endpoints. Stdlib only, keyless, cached.

  GET /summary/open-interest/variational   Variational daily open interest from 4 Jan 2026
  GET /overview/open-interest              every venue DefiLlama tracks, with a daily breakdown

Reading. DefiLlama's Variational figure is one-sided (traders only): on 21 Nov 2026 it reads
$620.6M against $621.5M from the Omni API (half of the dual-sided field) at 23:47 UTC. The value
stamped day D is the last reading of UTC day D. The stamp of the day the fetch is made is still
moving (the API's own `totalLastFullDay` skips it), so it is dropped here.

DefiLlama is not a source of Omni's own volume or open interest (owner, 2 Dec 2026): the Variational series
fetched here only bounds the peers' window and dates the cache (`as_of`). The owner's CSV export of DefiLlama's
Perp Volume chart, which earlier filled Omni's daily volume before our counter days, is no longer read.

Peer venues. The rule: every perpetuals venue once, with all of its markets. DefiLlama's Hyperliquid
figure (`Hyperliquid Perps`, adapter open-interest/hyperliquid-perp-oi.ts) is the main perp dex plus
every HIP-3 dex, trade[XYZ] among them, all halved by DefiLlama's one-sided convention. Checked
30 Nov 2026: $5.30B stamped 30 Nov, against ($6.23B main + $4.36B HIP-3) / 2 = $5.29B from the
Hyperliquid API's metaAndAssetCtxs per dex at 04:30 UTC; the main dex alone halved is $3.12B. DefiLlama
also lists the larger HIP-3 dexs on their own, unhalved, under category `Interface` (trade[XYZ] $4.23B,
entropy.io, Paragon, Kinetiq Markets) and leaves them out of the overview's daily breakdown. Adding
them would count those positions a second time, so they stay out. The HIP-3 dexs entered
DefiLlama's Hyperliquid figure on 26 Jan 2026 (adapter commit 3b23b8a, "add hip3 oi to hl"): through
January up to 25 Jan it is half of Hyperliquid's own stats chart (d2v1fiwobg9w6.cloudfront.net/
open_interest, main dex only) within 4% a day; from 26 Jan it sits above that by about half of
trade[XYZ]. Before that day trade[XYZ]'s positions are in no venue's figure, so the peers series
starts on PEERS_FROM.

From the breakdown this module keeps DefiLlama category `Derivatives` only, which removes `Prediction
Market`, `Options`, `Interest Rate Derivatives`, `Synthetics` and `Trading App` (no perpetuals venue
among them; Kalshi and Derive V3 Options are the largest). Entries that share a DefiLlama parent
(Lighter Perps and Lighter Robinhood Perps; GMX EVM and GMX Solana) are one venue: their
chain-separate figures are added and the venue takes the parent's name.
"""
import json
import os
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta

API = "https://api.llama.fi"
SLUG = "variational"
UA = "Mozilla/5.0 (compatible; stats-builder/1.0)"
KEEP_CATEGORY = "Derivatives"
BREAKDOWN_FROM = "2025-12-01"
PEERS_FROM = "2026-01-26"   # first day DefiLlama's Hyperliquid figure includes its HIP-3 dexs (see above)


def _get(url, tries=2, wait=10):
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=90) as r:
                return json.loads(r.read().decode("utf-8"))
        except (urllib.error.URLError, urllib.error.HTTPError, ValueError, OSError) as e:
            last = e
            if i + 1 < tries:
                time.sleep(wait)
    raise RuntimeError("defillama: %s" % last)


def _path(store):
    return os.path.join(store, "defillama", "open_interest.json")


def _day(ts):
    return datetime.utcfromtimestamp(ts).strftime("%Y-%m-%d")


def _parse(summary, overview, today):
    variational = {}
    for ts, v in summary.get("totalDataChart", []):
        if ts % 86400 == 0 and _day(ts) < today and v is not None:
            variational[_day(ts)] = v
    venues, dropped = {}, {}
    for p in overview.get("protocols", []):
        name, cat = p.get("name"), p.get("category")
        if cat != KEEP_CATEGORY:
            dropped[name] = cat
            continue
        linked = p.get("linkedProtocols") or []
        venues[name] = {"venue": linked[0] if p.get("parentProtocol") and linked else name,
                        "parent": p.get("parentProtocol")}
    series = {}
    for ts, row in overview.get("totalDataChartBreakdown", []):
        d = _day(ts)
        if ts % 86400 or d >= today or d < BREAKDOWN_FROM:
            continue
        for name, v in row.items():
            if name in venues and v is not None:
                series.setdefault(name, {})[d] = v
    return {"variational": variational, "venues": venues, "series": series,
            "dropped_categories": sorted(set(c for c in dropped.values() if c))}


def load(store, max_age_hours=6, refresh=False, offline=False, log=print):
    path = _path(store)
    cache = None
    if os.path.exists(path):
        with open(path, encoding="utf-8") as fh:
            cache = json.load(fh)
    now = datetime.utcnow().replace(microsecond=0)
    if cache:
        age = now - datetime.strptime(cache["fetched_at"], "%Y-%m-%dT%H:%M:%SZ")
        # a cache from an earlier UTC day would lack yesterday's close: refresh across midnight
        same_day = cache["fetched_at"][:10] == now.strftime("%Y-%m-%d")
        if offline or (age < timedelta(hours=max_age_hours) and same_day and not refresh):
            return cache
    elif offline:
        raise RuntimeError("defillama: no cache and offline")
    try:
        summary = _get("%s/summary/open-interest/%s" % (API, SLUG))
        overview = _get("%s/overview/open-interest" % API)
    except RuntimeError as e:
        if cache:
            log("  defillama fetch failed (%s); using cache from %s" % (e, cache["fetched_at"]))
            return cache
        raise
    cache = _parse(summary, overview, now.strftime("%Y-%m-%d"))
    cache["fetched_at"] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(cache, fh, separators=(",", ":"), sort_keys=True)
    os.replace(tmp, path)
    return cache


def peer_venues(cache, exclude=("Variational",), top=6, window=30):
    """Largest `top` other venues by average open interest over the last `window` complete days.

    Returns (dates, [{"name", "members", "avg", "values": {date: value}}]) with venues ordered by
    that average. A day on which a venue has no figure counts as zero in the average.
    """
    venues = {}
    for name, days in cache["series"].items():
        if name in exclude:
            continue
        v = venues.setdefault(cache["venues"][name]["venue"], {"members": [], "values": {}})
        v["members"].append(name)
        for d, x in days.items():
            v["values"][d] = v["values"].get(d, 0) + x
    all_days = sorted({d for v in venues.values() for d in v["values"]})
    last = all_days[-window:]
    ranked = []
    for name, v in venues.items():
        v["name"] = name
        v["members"].sort()
        v["avg"] = sum(v["values"].get(d, 0) for d in last) / float(len(last))
        ranked.append(v)
    ranked.sort(key=lambda v: (-v["avg"], v["name"]))
    return last, ranked[:top], ranked[top:top + 4]


def as_of(cache):
    days = sorted(cache["variational"])
    if not days:
        return None
    end = datetime.strptime(days[-1], "%Y-%m-%d") + timedelta(days=1)
    return end.strftime("%Y-%m-%dT%H:%M:%SZ")
