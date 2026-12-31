"""Long histories that mix sources: daily volume, one-sided open interest, markets listed, peers.

Source order, best first, per UTC day:
  volume  omni (exact day from the Omni API) > variational (the daily rows per market Variational's team
          supplied, 24 Jan to 16 Oct 2026, sources/variational.py: archived readings of the same API) > omni
          (an approximate sealed day: its own trailing 24 hours, so 22 Jan 2026) > report_avg (the reported
          two-week total averaged per day)
  OI      omni (exact sealed day) > variational > omni (approximate sealed day) > report_half (report
          dates only)
  listed  report (until the first Omni day) > omni
DefiLlama is not a source of Omni's own volume or open interest (owner, 2 Dec 2026); code 1 stays reserved
for it in `sources` so that the other codes keep their meaning. On a variational day the day's total is the
sum of the supplied rows, so the listings sum to the day; an approximate sealed day the rows cover takes their
volume and open interest and keeps its own bid-ask and rates (`team_days`).

Report periods. A report period runs from one report's publication time to the next (the counter in a
report is read at publication: 13 Nov 2026 18:51 UTC reads $475.77B and the API counter was $471.31B at
19:00 UTC two days earlier, on a run rate of about $2.2B a day); a day the periods cover and no daily source
reaches takes the period's average rate. The cumulative series does not add up the daily totals: between two
consecutive counter readings (reports and Omni snapshots) the daily totals give only the shape, and
one scale factor per interval makes the line meet both readings exactly (`build_cumulative`).
"""
import os
from datetime import timedelta
from decimal import Decimal, InvalidOperation

from . import financing, store
from .classify import first_tradfi, sum_group
from .common import (ROOT, STORE, GROUPS, CLASSES, TRADFI_CLASSES, TRADFI_GROUPS, MIDNIGHT_TOLERANCE, MAX_SPREAD_BPS, allocate, cents,
                     day_start, daterange, parse_iso, read_json, to_date)

SPLIT_TOLERANCE_PCT = 1           # inclusive, using integer cents on both sides
COVER_TOLERANCE = timedelta(minutes=30)
# "Total Tokens Currently Listed" (reports to 29 May 2026) and "Total Markets Currently Listed"
# (from 12 Jun 2026) are read as one counter: the count rose 456 -> 465 across the first RWA
# listings while still labelled tokens. Set False to start the series on 12 Jun 2026.
INCLUDE_TOKENS_LISTED = True


# ---------- reports ----------

def load_reports():
    """[{t, cum, oi, markets, tokens, url}] sorted by publication time, and the file used."""
    path = os.path.join(STORE, "reports.json")
    out = []
    if os.path.exists(path):
        for r in read_json(path):
            # A delayed release gives no intraday observation time. Never
            # anchor the live counters to a rounded reading from days ago.
            if r.get("date_issue") or r.get("metrics_date", r["published_at"][:10]) != r["published_at"][:10]:
                continue
            out.append({"t": parse_iso(r["published_at"]), "cum": r.get("cumulative_volume"),
                        "oi": r.get("dual_sided_oi"), "markets": r.get("markets"),
                        "tokens": r.get("tokens_listed"), "url": r.get("source_url")})
        used = "store/reports.json"
    else:
        path = os.path.join(ROOT, "public", "data", "official-activity.json")
        for r in read_json(path)["reports"]:
            m = r["metrics"]
            g = lambda k: (m[k]["value"] if m.get(k) else None)
            out.append({"t": parse_iso(r["published_at"]), "cum": g("cumulative_volume"),
                        "oi": g("dual_sided_oi"), "markets": g("markets"),
                        "tokens": g("tokens_listed"), "url": (r.get("source_urls") or [None])[0]})
        used = "public/data/official-activity.json"
    for r in out:
        for k in ("cum", "oi"):
            r[k] = Decimal(str(r[k])) if r[k] is not None else None
        for k in ("markets", "tokens"):
            r[k] = int(Decimal(str(r[k]))) if r[k] is not None else None
    out.sort(key=lambda r: r["t"])
    return out, used


# ---------- report periods ----------

def report_periods(reports, omni_close):
    """One row per report period, plus the open period closed by the newest Omni counter reading:
    {start, end, closed_by, reported (the change in the counter), days}."""
    counters = [(r["t"], r["cum"], "report") for r in reports if r["cum"] is not None]
    if omni_close and counters and omni_close[0] > counters[-1][0]:
        counters.append((omni_close[0], omni_close[1], "omni"))
    return [{"start": ta, "end": tb, "closed_by": kind, "reported": float(cb - ca), "days": (tb - ta).total_seconds() / 86400.0}
            for (ta, ca, _), (tb, cb, kind) in zip(counters, counters[1:])]


def omni_counter_for(platform_rows):
    """The newest Omni cumulative-volume reading (a repeated response is not one)."""
    best = None
    for k, r in platform_rows.items():
        t = parse_iso(k)
        if not r.get("dup") and (best is None or t > best[0]):
            best = (t, Decimal(r["cumulative_volume"]))
    return best


def _avg_day(d, periods):
    """Average-rate volume for a UTC day, or None if the periods do not cover it."""
    lo, hi = day_start(d), day_start(d) + timedelta(days=1)
    covered, v = timedelta(0), 0.0
    for p in periods:
        a, b = max(lo, p["start"]), min(hi, p["end"])
        if b > a:
            covered += b - a
            v += (b - a).total_seconds() / 86400.0 * p["reported"] / p["days"]
    return v if (hi - lo) - covered <= COVER_TOLERANCE else None


# ---------- store days ----------

def load_days(classifier):
    """Sealed days with integer-cent figures and the current classification applied."""
    days = {}
    for ds in store.sealed_days():
        raw = store.load_day(ds)
        rows = {}
        for tk, r in raw["listings"].items():
            group, cls = classifier.at_close(tk, r, exact=not raw["approx"])[:2]
            # Newly configured FX financing can be read from the original payments.
            # Asset-class history is an independent series and never selects a payment rule.
            if (r.get("fin_basis") == "unconfigured" and r["type"] == "swap"
                    and classifier.fin_cfg.get(tk, {}).get("family") == "fx"):
                r = financing.recover_fx(classifier.fin_cfg.get(tk), parse_iso(raw["boundary"]), r)
            lc, sc = cents(r["oi_long"]) or 0, cents(r["oi_short"]) or 0
            rows[tk] = dict(r, group=group, cls=cls, sgroup=sum_group(group),
                            vol_c=cents(r["vol24h"]) or 0, long_c=lc, short_c=sc)
        days[ds] = {"raw": raw, "rows": rows, "approx": raw["approx"],
                    "boundary": parse_iso(raw["boundary"])}
    return days


def _by(rows, key, field, keys):
    out = {k: 0 for k in keys}
    for r in rows.values():
        out[r[key]] += r[field]
    return out


# ---------- the supplied daily rows per market ----------

def ba100k(slip_median):
    """The $100K bid-ask in bps from a supplied day's median slippage (half the width): twice it, or None outside
    the two-sided range, where a median above a third of the mid means a day of placeholder quotes that
    common.spread_bps would refuse."""
    if slip_median is None:
        return None
    ba = 2.0 * slip_median
    return ba if 0 <= ba <= MAX_SPREAD_BPS else None


def team_days(supplied, days, classifier, names=None):
    """Per-market days from Variational's supplied rows ({date: {ticker: row}}, sources/variational.py).

    Returns ({date: day}, notes). A day is shaped as load_days shapes a sealed day (rows with integer-cent figures and
    the current classification), with `team` True and no `raw`. Our own exact days are never replaced. An approximate
    sealed day the rows cover is merged: the supplied listings, each with the supplied volume and open interest and
    our own row's name, rates and bid-ask; it is no longer approximate, and keeps its `raw`. Any other supplied day
    takes everything from the rows: the $100K bid-ask is twice the day's median slippage (none outside the two-sided
    range); a perpetual's funding is the row's `funding_rate_annual_pct` / 100 (one end-of-day print, about ten
    minutes after our own reading; owner, 2 Dec 2026); a swap's financing and the $1K and $1M bid-ask are unknown (the
    file's two swap rates are on another basis than ours). `names`: {ticker: name} for listings our snapshots never
    named.
    """
    names = names or {}
    out, notes = {}, {"merged": [], "dropped": {}, "added": 0}
    for ds in sorted(supplied):
        own = days.get(ds)
        if own and not own["approx"]:
            continue
        end = day_start(to_date(ds)) + timedelta(days=1)
        rows = {}
        for tk, s in supplied[ds].items():
            lc, sc, vc = cents(s["oi_long"]), cents(s["oi_short"]), cents(s["vol24h"])
            mine = own["rows"].get(tk) if own else None
            if mine is not None:
                rows[tk] = dict(mine, vol24h=s["vol24h"], oi_long=s["oi_long"], oi_short=s["oi_short"],
                                vol_c=vc, long_c=lc, short_c=sc)
                continue
            typ = "swap" if tk.endswith("-SWAP") else "perp"
            name = names.get(tk)
            group, cls = classifier.get(tk, typ, name)[:2]
            ba = ba100k(s["slip_med"])
            fund = float(Decimal(s["funding_pct"]) / 100) if typ == "perp" and s.get("funding_pct", "") != "" else None
            rows[tk] = {"name": name, "type": typ, "group": group, "cls": cls, "sgroup": sum_group(group),
                        "vol24h": s["vol24h"], "oi_long": s["oi_long"], "oi_short": s["oi_short"],
                        "vol_c": vc, "long_c": lc, "short_c": sc,
                        "funding_ann": fund, "fin_long_ann": None, "fin_short_ann": None,
                        "ba": {"100k": [round(ba, 6), None, None, None]} if ba is not None else {}}
            notes["added"] += 1
        if own:
            notes["merged"].append(ds)
            gone = sorted(set(own["rows"]) - set(rows))
            if gone:
                notes["dropped"][ds] = gone
        out[ds] = {"rows": rows, "approx": False, "boundary": end, "raw": own["raw"] if own else None,
                   "team": True, "merged": bool(own)}
    return out, notes


def per_market_days(days, team):
    """Our sealed days with the supplied days laid over them: every day that has per-market rows."""
    out = dict(days)
    out.update(team or {})
    return {d: out[d] for d in sorted(out)}


def _cuts(rows, field):
    """(groups, classes, TradFi classes) of one cent field, summed over a day's rows."""
    g = {x: 0 for x in GROUPS}
    c = {x: 0 for x in CLASSES}
    tf = {x: 0 for x in TRADFI_CLASSES}
    for r in rows.values():
        v = r[field] if isinstance(field, str) else field(r)
        g[r["sgroup"]] += v
        c[r["cls"]] += v
        if r["sgroup"] in TRADFI_GROUPS:
            tf[r["cls"]] += v
    return g, c, tf


# ---------- volume ----------

VOLUME_SOURCES = ["omni", "defillama", "report_avg", "variational"]
OI_SOURCES = ["omni", "defillama", "report_half", "variational"]
TEAM = VOLUME_SOURCES.index("variational")
assert OI_SOURCES.index("variational") == TEAM


def _market_close(day, ds, total_c):
    """Unallocated closing-market volumes in cents, only from a complete exact sealed snapshot."""
    raw = day.get("raw") or {}
    end = day_start(to_date(ds)) + timedelta(days=1)
    if (day.get("approx") is not False or raw.get("approx") is not False or raw.get("date") != ds
            or day.get("boundary") != end or raw.get("boundary") != end.strftime("%Y-%m-%dT%H:%M:%SZ")
            or raw.get("offset_minutes") != 0):
        return None
    platform, listings, rows = raw.get("platform") or {}, raw.get("listings"), day.get("rows")
    if (platform.get("vol_method") != "cumulative_diff" or not isinstance(listings, dict) or not listings
            or type(platform.get("markets")) is not int or platform["markets"] != len(listings)
            or not isinstance(rows, dict) or set(rows) != set(listings)):
        return None

    def amount(value):
        if type(value) not in (str, int, float):
            raise ValueError("missing volume")
        value = Decimal(str(value))
        if not value.is_finite() or value < 0:
            raise ValueError("invalid volume")
        return value

    groups = {"crypto": Decimal(0), "tradfi_perp": Decimal(0), "swap": Decimal(0)}
    try:
        for ticker, listing in listings.items():
            vol = amount(listing["vol24h"])
            row = rows[ticker]
            group = row["sgroup"]
            if (group not in GROUPS or listing["type"] not in ("perp", "swap")
                    or (listing["type"] == "swap") != (group == "tradfi_swap") or row["vol_c"] != cents(vol)):
                return None
            key = "swap" if group == "tradfi_swap" else "tradfi_perp" if group == "tradfi_perp" else "crypto"
            groups[key] += vol
        close = amount(platform["volume_24h_close"])
        total = amount(platform["volume_utc_day"])
        summed = sum(groups.values())
        rounded = {name: cents(vol) for name, vol in groups.items()}
        if (cents(summed) != cents(close) or summed >= total or cents(total) != total_c
                or not 0 < sum(rounded.values()) == cents(close) < total_c
                or total_c - cents(close) != cents(total - close)):
            return None
        return rounded
    except (KeyError, TypeError, ValueError, InvalidOperation, OverflowError):
        return None


def build_volume(reports, days, platform_rows, log=print, team=None):
    """Daily volume in integer cents. `team`: the supplied days (team_days), whose rows sum to the day."""
    team = team or {}
    last_store = max(days) if days else None
    periods = report_periods(reports, omni_counter_for(platform_rows))

    first = (reports[0]["t"] + timedelta(days=1)).date()
    candidates = [first]
    if last_store:
        candidates.append(to_date(last_store))
    if team:
        candidates.append(to_date(max(team)))
    last = max(candidates)

    out = {"dates": [], "total": [], "src": [], "approx": [], "tradfi_cls": [], "market_close": {},
           "group": {g: [] for g in GROUPS}, "cls": {c: [] for c in CLASSES}}
    notes = {"split_days": [], "split_dropped": [], "gaps": [], "provisional": [], "team_days": []}
    first_tf = first_tradfi()
    newest = None
    for d in daterange(first, last):
        ds = d.isoformat()
        sd, td = days.get(ds), team.get(ds)
        total_c, src, tf = None, None, None
        method = sd["raw"]["platform"]["vol_method"] if sd else None
        if sd and method in ("cumulative_diff", "trailing24h_at_close"):
            total_c, src = cents(sd["raw"]["platform"]["volume_utc_day"]), 0
            stamp = sd["boundary"]
        elif td:
            # the supplied rows: their sum is the day, so the listings sum to it
            total_c, src = sum(r["vol_c"] for r in td["rows"].values()), TEAM
            stamp = day_start(d) + timedelta(days=1)
            notes["team_days"].append(ds)
        elif sd:
            # our own approximate snapshot (22 Jan 2026), or a snapshot day no daily figure reaches yet: the snapshot's
            # own trailing 24 hours, ahead of a report's average (owner, 2 Dec 2026)
            total_c, src = sum(r["vol_c"] for r in sd["rows"].values()), 0
            stamp = sd["boundary"]
            notes["provisional"].append(ds)
        else:
            v = _avg_day(d, periods)
            if v is not None:
                total_c, src = cents(repr(v)), 2
                stamp = day_start(d) + timedelta(days=1)
        if total_c is None:
            # no source at all: the series stops here until the day can be filled
            notes["gaps"] = [x.isoformat() for x in daterange(d, last)]
            break
        newest = stamp if newest is None or stamp > newest else newest
        split = None
        rows_day = td if src == TEAM else sd
        if rows_day:
            weights = {tk: r["vol_c"] for tk, r in rows_day["rows"].items() if r["vol_c"] > 0}
            wsum = sum(weights.values())
            if wsum > 0:
                if src in (0, TEAM) and 100 * abs(total_c - wsum) > SPLIT_TOLERANCE_PCT * wsum:
                    notes["split_dropped"].append((ds, total_c / wsum))
                    if src == 0 and total_c > wsum and first_tf and ds >= first_tf:
                        close = _market_close(sd, ds, total_c)
                        if close is not None:
                            out["market_close"][ds] = close
                else:
                    alloc = allocate(total_c, weights)
                    g = {x: 0 for x in GROUPS}
                    c = {x: 0 for x in CLASSES}
                    tf = {x: 0 for x in TRADFI_CLASSES}
                    for tk, v in alloc.items():
                        r = rows_day["rows"][tk]
                        g[r["sgroup"]] += v
                        c[r["cls"]] += v
                        if r["sgroup"] in TRADFI_GROUPS:
                            tf[r["cls"]] += v
                    split = (g, c)
                    if src != TEAM:
                        notes["split_days"].append({"date": ds, "boundary": sd["raw"]["boundary"],
                                                    "approx": sd["approx"], "snapshot_24h": wsum / 100.0,
                                                    "total": total_c / 100.0, "factor": total_c / wsum,
                                                    "src": VOLUME_SOURCES[src]})
        out["dates"].append(ds)
        out["total"].append(total_c)
        out["src"].append(src)
        out["approx"].append(bool(src != TEAM and sd and sd["approx"] and split))
        out["tradfi_cls"].append(tf if split else None)
        for x in GROUPS:
            out["group"][x].append(split[0][x] if split else None)
        for x in CLASSES:
            out["cls"][x].append(split[1][x] if split else None)
    out["as_of"] = newest
    out["cumulative"], out["anchors"], notes["cumulative"] = build_cumulative(
        out["dates"], out["total"], reports, platform_rows)
    return out, periods, notes


# ---------- cumulative volume ----------

REPORT_SUPERSEDED_WITHIN = timedelta(hours=6)


def counter_anchors(reports, platform_rows):
    """Known readings of the cumulative-volume counter, in time order: (time, cents, source).

    Every stored Omni snapshot is an anchor (a repeated response is not). A report is an anchor at
    its publication time unless an Omni snapshot lies within six hours of it: the report quotes the
    same counter rounded to $10M and read at an unstated minute, so next to an exact reading it
    would only bend the line. An anchor that would make the counter fall is dropped (the report of
    the pair, or the later of two Omni readings). Returns (anchors, superseded, dropped).
    """
    omni = sorted((parse_iso(k), cents(r["cumulative_volume"]), "omni")
                  for k, r in platform_rows.items() if not r.get("dup"))
    times = [t for t, _, _ in omni]
    out, superseded, dropped = list(omni), [], []
    for r in reports:
        if r["cum"] is None:
            continue
        a = (r["t"], cents(r["cum"]), "report")
        if any(abs(r["t"] - t) <= REPORT_SUPERSEDED_WITHIN for t in times):
            superseded.append(a)
        else:
            out.append(a)
    out.sort()
    clean = []
    for a in out:
        while clean and a[1] < clean[-1][1] and clean[-1][2] == "report" and a[2] == "omni":
            dropped.append(clean.pop())
        if clean and (a[1] < clean[-1][1] or a[0] == clean[-1][0]):
            dropped.append(a)
            continue
        clean.append(a)
    return clean, superseded, dropped


def _profile_weight(a, b, totals, first, last):
    """Sum over UTC days of (seconds of the day inside [a, b)) x (that day's total, in cents).

    A day outside the series takes the total of the nearest date in it, which makes the stretch
    before the first date and after the last one linear in time. Integers throughout.
    """
    w = 0
    for d in daterange(a.date(), b.date()):
        lo, hi = max(a, day_start(d)), min(b, day_start(d) + timedelta(days=1))
        if hi > lo:
            key = min(max(d, first), last)
            w += int((hi - lo).total_seconds()) * totals[key]
    return w


def cumulative_at(m, anchors, totals, first, last):
    """Counter value in cents at instant m, and the anchors that fix it.

    Within a UTC day volume is taken to accrue evenly. Between two consecutive anchors the daily
    totals give the shape and one scale factor for that interval makes the line meet both anchors.
    Past the last anchor the totals are added unscaled.
    """
    left = right = None
    for a in anchors:            # anchors are few around any one midnight; a scan keeps this plain
        if a[0] <= m:
            left = a
        else:
            right = a
            break
    if left is None:
        return None, []
    if left[0] == m:
        return left[1], [left]
    w1 = _profile_weight(left[0], m, totals, first, last)
    if right is None:
        return left[1] + (2 * w1 + 86400) // (2 * 86400), [left]
    w2 = _profile_weight(left[0], right[0], totals, first, last)
    if w2 <= 0:
        return left[1], [left, right]
    gain = right[1] - left[1]
    return left[1] + (2 * gain * w1 + w2) // (2 * w2), [left, right]


def build_cumulative(dates, total_c, reports, platform_rows):
    anchors, superseded, dropped = counter_anchors(reports, platform_rows)
    days = [to_date(d) for d in dates]
    totals = dict(zip(days, total_c))
    first, last = days[0], days[-1]
    cum, used, unanchored = [], {}, []
    # bisect-free but linear overall: walk the anchors once alongside the dates
    i = 0
    for d in days:
        m = day_start(d) + timedelta(days=1)
        while i + 1 < len(anchors) and anchors[i + 1][0] <= m:
            i += 1
        window = anchors[max(i - 1, 0): i + 2]
        value, fixed = cumulative_at(m, window, totals, first, last)
        if len(fixed) == 1 and fixed[0][0] != m:
            unanchored.append(d.isoformat())
        for a in fixed:
            used[a[0]] = a
        cum.append(value)
    notes = {"anchors_total": len(anchors), "anchors_omni": sum(1 for a in anchors if a[2] == "omni"),
             "superseded": superseded, "dropped": dropped, "unanchored": unanchored}
    return cum, [used[k] for k in sorted(used)], notes


# ---------- open interest ----------

def build_oi(reports, days, team=None):
    """One-sided open interest per UTC day in integer cents. `team`: the supplied days (team_days), which come
    before an approximate sealed day; an exact sealed day comes before them. Elsewhere the reported dual-sided
    figure, halved, on the day of the report: only on a day before the last sealed or supplied day, so a report
    posted today adds no unfinished day. Returns (series, checks: our days against the API's dual-sided figure)."""
    team = team or {}
    rep = {}
    for r in reports:
        if r["oi"] is not None:
            rep[r["t"].date().isoformat()] = cents(r["oi"] / 2)
    covered = set(days) | set(team)
    last_cov = max(covered) if covered else "0000-00-00"
    keys = sorted({ds for ds in rep if ds < last_cov} | covered)
    rep_dual = {r["t"].date().isoformat(): cents(r["oi"]) for r in reports if r["oi"] is not None}
    out = {"dates": [], "total": [], "src": [], "long": [], "short": [], "approx": [], "tradfi_cls": [], "dual": [],
           "group": {g: [] for g in GROUPS}, "cls": {c: [] for c in CLASSES}}
    checks = []
    if not keys:
        return out, checks
    newest = None
    side = lambda r: r["long_c"] + r["short_c"]
    for d in daterange(to_date(keys[0]), to_date(keys[-1])):
        ds = d.isoformat()
        sd, td = days.get(ds), team.get(ds)
        g = c = tf = None
        lg = sh = None
        rows_day = sd if sd and (not sd["approx"] or not td) else td
        if rows_day:
            lg = sum(r["long_c"] for r in rows_day["rows"].values())
            sh = sum(r["short_c"] for r in rows_day["rows"].values())
            total, src = lg + sh, (0 if rows_day is sd else TEAM)
            g, c, tf = _cuts(rows_day["rows"], side)
            stamp = sd["boundary"] if src == 0 else day_start(d) + timedelta(days=1)
            if src == 0:
                checks.append({"date": ds, "omni": total / 100.0,
                               "api_dual_half": float(Decimal(sd["raw"]["platform"]["dual_sided_oi"]) / 2),
                               "approx": sd["approx"], "offset_min": sd["raw"]["offset_minutes"]})
        elif ds in rep:
            total, src = rep[ds], 2
            stamp = [r["t"] for r in reports if r["t"].date() == d][-1]
        else:
            total, src, stamp = None, None, None
        if stamp is not None and (newest is None or stamp > newest):
            newest = stamp
        out["dates"].append(ds)
        out["total"].append(total)
        out["src"].append(src)
        # dual-sided: the figure as reported where the source is a report, else twice the one-sided total
        out["dual"].append(None if total is None else rep_dual[ds] if src == 2 else 2 * total)
        out["long"].append(lg)
        out["short"].append(sh)
        out["approx"].append(bool(src == 0 and sd["approx"]))
        out["tradfi_cls"].append(tf)
        for x in GROUPS:
            out["group"][x].append(g[x] if g else None)
        for x in CLASSES:
            out["cls"][x].append(c[x] if c else None)
    out["as_of"] = newest
    return out, checks


# ---------- markets listed ----------

def build_listed(reports, days, swaps_launch):
    first_omni = min(days) if days else "9999-12-31"
    out = {"dates": [], "total": [], "src": [], "perp": [], "swap": []}
    newest = None
    for r in reports:
        ds = r["t"].date().isoformat()
        n = r["markets"] if r["markets"] is not None else (r["tokens"] if INCLUDE_TOKENS_LISTED else None)
        if n is None or ds >= first_omni:
            continue
        before_swaps = bool(swaps_launch) and ds < swaps_launch
        out["dates"].append(ds)
        out["total"].append(n)
        out["src"].append(0)
        out["perp"].append(n if before_swaps else None)
        out["swap"].append(0 if before_swaps else None)
        newest = r["t"]
    for ds in sorted(days):
        p = days[ds]["raw"]["platform"]
        tie = p["perp"] + p["swap"] == p["markets"]
        out["dates"].append(ds)
        out["total"].append(p["markets"])
        out["src"].append(1)
        out["perp"].append(p["perp"] if tie else None)
        out["swap"].append(p["swap"] if tie else None)
        newest = days[ds]["boundary"]
    out["as_of"] = newest
    return out
