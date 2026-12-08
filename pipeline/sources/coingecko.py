"""CoinGecko public API: Variational Omni daily volume. Stdlib only, keyless, cached.

Two calls per refresh (at most), never more often than `max_age_hours`:
  GET /exchanges/variational-omni/volume_chart?days=365   daily exchange volume in BTC
  GET /coins/bitcoin/market_chart?vs_currency=usd&days=365&interval=daily   BTC price at 00:00 UTC

Reading. The point stamped 00:00 UTC of day D is the trailing 24 hours to that instant, which is
UTC day D-1; it is converted with the BTC price of the same stamp. Checked on 22 Nov 2026: the
point stamped 22 Nov gives $1,241.3M against $1,243.5M reported by the Omni API for the 24 hours
to 21 Nov 23:47 UTC.

The cache is append-only for history: a stamp older than three days keeps the value first seen,
and a later disagreement of more than 0.5% is recorded under `revisions` rather than applied.
This module does not decide which days are usable; that is the acceptance test in
`market/history.py`.

The second half of this module reads the other venues for Market Share (see the block comment there).
"""
import gzip
import json
import math
import os
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta

API = "https://api.coingecko.com/api/v3"
EXCHANGE = "variational-omni"
UA = "Mozilla/5.0 (compatible; stats-builder/1.0)"
FREEZE_AFTER_DAYS = 3


def _get(url, tries=2, wait=20):
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=40) as r:
                return json.loads(r.read().decode("utf-8"))
        except (urllib.error.URLError, urllib.error.HTTPError, ValueError, OSError) as e:
            last = e
            if i + 1 < tries:
                time.sleep(wait)
    raise RuntimeError("coingecko: %s" % last)


def _path(store):
    return os.path.join(store, "coingecko", "variational_omni.json")


def _midnight_points(pairs):
    out = {}
    for ms, v in pairs:
        t = datetime.utcfromtimestamp(ms / 1000.0)
        if (t.hour, t.minute, t.second) == (0, 0, 0):
            out[t.strftime("%Y-%m-%d")] = v
    return out


def _merge(old, new, cutoff, revisions, label):
    for stamp, v in new.items():
        if stamp in old and stamp < cutoff:
            a, b = float(old[stamp]), float(v)
            if a and abs(b / a - 1) > 0.005:
                rec = {"series": label, "stamp": stamp, "kept": old[stamp], "seen": v}
                if rec not in revisions:
                    revisions.append(rec)
            continue
        old[stamp] = v


def load(store, max_age_hours=6, refresh=False, offline=False, log=print):
    """Return the cache, refreshing it when stale. Falls back to the cache if the fetch fails."""
    path = _path(store)
    cache = {"fetched_at": None, "volume_btc": {}, "btc_usd": {}, "revisions": []}
    if os.path.exists(path):
        with open(path, encoding="utf-8") as fh:
            cache = json.load(fh)
    now = datetime.utcnow().replace(microsecond=0)
    fresh = cache["fetched_at"] and \
        now - datetime.strptime(cache["fetched_at"], "%Y-%m-%dT%H:%M:%SZ") < timedelta(hours=max_age_hours)
    if offline or (fresh and not refresh):
        return cache
    try:
        vol = _get("%s/exchanges/%s/volume_chart?days=365" % (API, EXCHANGE))
        time.sleep(3)
        btc = _get("%s/coins/bitcoin/market_chart?vs_currency=usd&days=365&interval=daily" % API)
    except RuntimeError as e:
        log("  coingecko fetch failed (%s); using cache from %s" % (e, cache["fetched_at"]))
        return cache
    cutoff = (now - timedelta(days=FREEZE_AFTER_DAYS)).strftime("%Y-%m-%d")
    _merge(cache["volume_btc"], _midnight_points(vol), cutoff, cache["revisions"], "volume_btc")
    _merge(cache["btc_usd"], _midnight_points(btc["prices"]), cutoff, cache["revisions"], "btc_usd")
    cache["fetched_at"] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(cache, fh, separators=(",", ":"), sort_keys=True)
    os.replace(tmp, path)
    return cache


def daily_usd(cache):
    """{UTC day 'YYYY-MM-DD': USD volume}: the stamp of day D+1 times the BTC price of the same stamp."""
    out = {}
    for stamp, btc in cache["volume_btc"].items():
        px = cache["btc_usd"].get(stamp)
        if px is None:
            continue
        day = (datetime.strptime(stamp, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")
        out[day] = float(btc) * float(px)
    return out


def as_of(cache):
    """End of the newest UTC day covered, as an ISO time."""
    stamps = [s for s in cache["volume_btc"] if s in cache["btc_usd"]]
    return max(stamps) + "T00:00:00Z" if stamps else None


# ---------------------------------------------------------------- other venues (Market Share, 30 Nov 2026)
#
# The owner approved CoinGecko for the other venues' totals on Market Share (30 Nov 2026). Omni's own figures never
# come from here: they are the site's own series.
#
# Every publish (at most one reading per READING_GAP_MIN):
#   GET /derivatives/exchanges?order=open_interest_btc_desc&per_page=250&page=1   every derivatives venue in one
#       answer: open_interest_btc and trade_volume_24h_btc, the trailing 24 hours at CoinGecko's last update
#   GET /simple/price?ids=bitcoin&vs_currencies=usd&include_last_updated_at=true   the BTC price that converts it
#   Saved as <store>/coingecko/derivatives/<YYYYMMDDTHHMMZ>.json.gz, every venue's entry as returned except the
#   descriptive text fields in DROP_FIELDS (3 KB a reading against 21 KB), so open interest history accrues: CoinGecko
#   keeps none.
# Once per UTC day, per venue id and for the BTC price, with hourly retries for a missing latest close:
#   GET /exchanges/<id>/volume_chart?days=365      daily volume in BTC
#   GET /coins/bitcoin/market_chart?vs_currency=usd&days=365&interval=daily
#   Kept in <store>/coingecko/venue_volume.json, append-only like the cache above.
#
# Day stamp, checked 30 Nov 2026 against Omni's sealed days (the site's volume_daily, Omni-sourced days from 17 Oct):
# a volume_chart point stamped 00:00 UTC of day D is UTC day D-1 (44 days: median difference 0.23%, 41 within 1%,
# largest 3.5%); read as day D the median difference is 27%. The oldest point of a 365-day answer covers part of a day
# (Hyperliquid's read 27,834 BTC against 115,773 the next day) and is dropped.
#
# The keyless API allows a few calls a minute and may answer 429 to a GitHub runner: a call backs off (Retry-After,
# else 15, 30, 60 s) inside one time budget per run; whatever fails keeps the last good copy and is tried again on the
# next run. Nothing here raises into the build.
LIST_URL = API + "/derivatives/exchanges?order=open_interest_btc_desc&per_page=250&page=1"
PRICE_URL = API + "/simple/price?ids=bitcoin&vs_currencies=usd&include_last_updated_at=true"
VOLUME_URL = API + "/exchanges/%s/volume_chart?days=365"
BTC_URL = API + "/coins/bitcoin/market_chart?vs_currency=usd&days=365&interval=daily"
DROP_FIELDS = ("image", "description", "url", "country", "year_established")
READINGS_DIR = "derivatives"
VOLUMES_FILE = "venue_volume.json"
READING_GAP_MIN = 20          # a publish within this many minutes of the last reading takes none
BUDGET_S = 240                # all CoinGecko calls of one run
CALL_GAP_S = 3                # between two calls
BACKOFF_S = (15, 30, 60)
_sleep = time.sleep
_clock = time.time


def _utcnow():
    return datetime.utcnow().replace(microsecond=0)


def _fetch(url, deadline):
    """Parsed JSON, retrying a 429, a 5xx or a network error with backoff while the run's budget lasts."""
    for attempt in range(len(BACKOFF_S) + 1):
        remaining = deadline - _clock()
        if remaining <= 0:
            raise RuntimeError("coingecko: time budget exhausted for %s" % url)
        wait = BACKOFF_S[min(attempt, len(BACKOFF_S) - 1)]
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=min(40, remaining)) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code != 429 and e.code < 500:
                raise RuntimeError("coingecko: HTTP %d for %s" % (e.code, url))
            after = (e.headers or {}).get("Retry-After") if hasattr(e, "headers") else None
            if after and str(after).isdecimal():
                wait = max(1, float(after))
            last = "HTTP %d" % e.code
        except (urllib.error.URLError, ValueError, OSError) as e:
            last = str(e)[:80]
        if attempt == len(BACKOFF_S) or _clock() + wait >= deadline:
            raise RuntimeError("coingecko: %s for %s" % (last, url))
        _sleep(wait)
    raise RuntimeError("coingecko: no answer for %s" % url)


def _stamp(t):
    return t.strftime("%Y%m%dT%H%MZ")


def _readings_dir(store):
    return os.path.join(store, "coingecko", READINGS_DIR)


def reading_files(store):
    folder = _readings_dir(store)
    return sorted(os.path.join(folder, f) for f in os.listdir(folder) if f.endswith(".json.gz")) if os.path.isdir(folder) else []


def trim(entries):
    """The list's entries as returned, without the descriptive text fields."""
    return [{k: v for k, v in e.items() if k not in DROP_FIELDS} for e in entries]


def take_reading(store, now=None, deadline=None, log=print):
    """One reading of every derivatives venue, saved to the store. Returns its path, or None (too soon, or failed)."""
    now = now or _utcnow()
    files = reading_files(store)
    try:
        last = datetime.strptime(os.path.basename(files[-1])[:14], "%Y%m%dT%H%MZ") if files else None
    except ValueError:
        last = None
    if last is not None:
        if now - last < timedelta(minutes=READING_GAP_MIN):
            log("  coingecko venues: last reading %s is under %d minutes old; none taken" % (_stamp(last), READING_GAP_MIN))
            return None
    deadline = deadline or _clock() + BUDGET_S
    try:
        entries = _fetch(LIST_URL, deadline)
        if not isinstance(entries, list) or not entries or not all(isinstance(e, dict) and "id" in e for e in entries):
            raise RuntimeError("coingecko: the venues list has an unexpected shape")
        fetched = _utcnow()
    except RuntimeError as e:
        log("  coingecko venues fetch failed (%s); the last reading stays" % e)
        return None
    price = None
    try:
        _sleep(CALL_GAP_S)
        p = _fetch(PRICE_URL, deadline)
        if float(p["bitcoin"]["usd"]) > 0:
            price = {"usd": p["bitcoin"]["usd"], "last_updated_at": p["bitcoin"].get("last_updated_at")}
    except (RuntimeError, KeyError, TypeError, ValueError) as e:
        log("  coingecko BTC price failed (%s); the reading is kept without it and is not used" % e)
    doc = {"fetched_at": fetched.strftime("%Y-%m-%dT%H:%M:%SZ"), "url": LIST_URL, "dropped_fields": list(DROP_FIELDS),
           "btc_usd": price, "exchanges": trim(entries)}
    folder = _readings_dir(store)
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, _stamp(fetched) + ".json.gz")
    tmp = path + ".tmp"
    with gzip.open(tmp, "wt", encoding="utf-8") as fh:
        json.dump(doc, fh, separators=(",", ":"), sort_keys=True)
    os.replace(tmp, path)
    log("  coingecko venues: %d venues at %s, BTC $%s" % (len(entries), doc["fetched_at"], price and price["usd"]))
    return path


def load_readings(store):
    """Every saved reading, oldest first: [{"fetched_at": datetime, "btc_usd": float or None, "venues": {id: entry}}]."""
    out = []
    for path in reading_files(store):
        try:
            with gzip.open(path, "rt", encoding="utf-8") as fh:
                d = json.load(fh)
            px = d.get("btc_usd") or {}
            out.append({"fetched_at": datetime.strptime(d["fetched_at"], "%Y-%m-%dT%H:%M:%SZ"), "path": path,
                        "btc_usd": float(px["usd"]) if px.get("usd") else None,
                        "venues": {e["id"]: e for e in d.get("exchanges") or []}})
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return out


def venue_btc(reading, ids, field):
    """A venue's figure in BTC from one reading: the sum over its CoinGecko ids, None unless every id carries it."""
    total = 0.0
    for i in ids:
        v = (reading["venues"].get(i) or {}).get(field)
        if v is None or v == "":
            return None
        total += float(v)
    return total


def _volumes_path(store):
    return os.path.join(store, "coingecko", VOLUMES_FILE)


def load_volumes(store):
    path = _volumes_path(store)
    if os.path.exists(path):
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    return {"btc_usd": {"fetched_at": None, "points": {}}, "venues": {}, "revisions": []}


def _complete_points(pairs):
    """{stamp: value} for the 00:00 UTC points of an answer, without its oldest point (a part of a day) and without
    null points (Robinhood Chain Lighter's first 26 days read null)."""
    pts = _midnight_points(pairs)
    if pts:
        del pts[min(pts)]
    return {s: v for s, v in pts.items() if v is not None}


def refresh_volumes(store, ids, now=None, deadline=None, log=print):
    """Refresh each feed daily and retry a missing UTC close at most hourly. Return the cache."""
    read_time = _utcnow if now is None else lambda: now
    started = read_time()
    today = started.date().isoformat()
    timestamp_format = "%Y-%m-%dT%H:%M:%SZ"
    cache = load_volumes(store)
    deadline = _clock() + BUDGET_S if deadline is None else deadline
    cutoff = (started - timedelta(days=FREEZE_AFTER_DAYS)).date().isoformat()

    def usable_close(value, btc):
        try:
            amount = float(value)
        except (TypeError, ValueError, OverflowError):
            return False
        return not isinstance(value, bool) and math.isfinite(amount) and (amount > 0 if btc else amount >= 0)

    feeds = [(None, cache["btc_usd"])] + [(i, cache["venues"].get(i)) for i in dict.fromkeys(ids)]
    due = []
    for i, block in feeds:
        fetched_at = (block or {}).get("fetched_at") or ""
        if fetched_at[:10] != today:
            due.append((i, block, False))
        elif not usable_close(block["points"].get(today), i is None):
            last = max(fetched_at, block.get("close_retry_at") or "")
            if started - datetime.strptime(last, timestamp_format) >= timedelta(hours=1):
                due.append((i, block, True))

    changed, failed = [], []
    recorded_retry = False
    for i, block, close_only in due:
        if changed or failed:
            if _clock() + CALL_GAP_S >= deadline:
                break
            _sleep(CALL_GAP_S)
        if _clock() >= deadline:
            break
        btc = i is None
        label = "btc_usd" if btc else i
        try:
            ans = _fetch(BTC_URL if btc else VOLUME_URL % i, deadline)
            pts = _complete_points(ans["prices"] if btc else ans)
            if today in pts and not usable_close(pts[today], btc):
                del pts[today]
            if close_only:
                # Keep the whole history from the regular daily read and fill only its missing close.
                if today not in pts:
                    raise RuntimeError("coingecko: no usable 00:00 UTC point stamped %s" % today)
                pts = {today: pts[today]}
            if not pts:
                raise RuntimeError("coingecko: no 00:00 UTC points for %s" % label)
        except (RuntimeError, KeyError, TypeError, ValueError, OverflowError, OSError) as e:
            if close_only:
                block["close_retry_at"] = read_time().strftime(timestamp_format)
                recorded_retry = True
            failed.append(label)
            log("  coingecko daily volume failed for %s (%s); the last copy stays" % (i or "the BTC price", e))
            continue

        if block is None:
            block = cache["venues"].setdefault(i, {"fetched_at": None, "points": {}})
        received = read_time().strftime(timestamp_format)
        _merge(block["points"], pts, cutoff, cache["revisions"], label)
        if close_only and received[:10] != today:
            block["close_retry_at"] = received       # the new UTC day still gets its full daily read
        else:
            block.pop("close_retry_at", None)
            block["fetched_at"] = received
        changed.append(label)
    if changed or recorded_retry:
        path = _volumes_path(store)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(cache, fh, separators=(",", ":"), sort_keys=True)
        os.replace(tmp, path)
    if due:
        log("  coingecko daily volume: refreshed %s%s" % (", ".join(changed) or "nothing",
                                                          "; failed %s" % ", ".join(failed) if failed else ""))
    return cache


def day_of_stamp(stamp):
    """The UTC day a volume_chart point stamped 00:00 of `stamp` covers: the day before."""
    return (datetime.strptime(stamp, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")


def venue_daily_usd(cache, ids):
    """{UTC day: USD volume} for a venue: its ids' BTC volume added, converted at the BTC price of the same stamp.

    A day needs every id that already existed: an id whose first point comes after another id's first point (a venue
    that opened a second market, Lighter on Robinhood Chain) counts as zero before that point; inside its span a missing
    point leaves the day out."""
    series = [{s: v for s, v in ((cache["venues"].get(i) or {}).get("points") or {}).items() if v is not None} for i in ids]
    if not series or not all(series):
        return {}
    starts = [min(s) for s in series]
    first = min(starts)
    px = cache["btc_usd"]["points"]
    out = {}
    for stamp in sorted(set().union(*series)):
        if stamp not in px:
            continue
        total, ok = 0.0, True
        for s, start in zip(series, starts):
            if stamp in s:
                total += float(s[stamp])
            elif stamp < start and start > first:
                continue
            else:
                ok = False
                break
        if ok:
            out[day_of_stamp(stamp)] = total * float(px[stamp])
    return out
