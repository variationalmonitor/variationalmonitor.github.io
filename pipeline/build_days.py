#!/usr/bin/python3
"""One small file per UTC day, what that day was made of: site/data/day/<YYYY-MM-DD>.json and day/index.json.

    /usr/bin/python3 pipeline/build_days.py            write the day files from the files the other builders wrote
    /usr/bin/python3 pipeline/build_days.py --check    rebuild them in memory and compare with the files on disk

Runs after the market, chain and reports builders (pipeline/build.py). It reads only their outputs in site/data
(volume_daily, oi_daily, spreads_daily, accounts, tvl, treasury, financials, events, markets_latest, markets_scope,
market/index and market/<TICKER>) and pipeline/config/classification.json (the first TradFi listing); it calls nothing and never opens
the store or the team's supplied rows, so a day file holds nothing the site does not already publish for that day.
The page's drill-down panel reads one file when a reader opens a day; it adds nothing up itself.

A file for every date of volume_daily.json; a key is written only where its source has a figure for the day (absent
means no data, never zero):
  date
  volume    total (volume_daily.total); segments {crypto, tradfi_perp, swap}, the Markets page's three (crypto majors
            plus other crypto, TradFi perpetuals, swaps); classes {crypto, equity, etf, index, commodity, fx, pre_ipo}
            (volume_daily.cls); markets, the 25 largest by the day's volume as [ticker, value, segment, class] from the
            market files, and n, the markets with a row that day (per-market days only). A market's value is its
            market file's: on our own days from 17 Oct 2026 its 24-hour volume at the day's boundary reading, so the
            rows need not sum to the day's total, which is the counter's difference; market_total {crypto, tradfi_perp,
            swap}, those rows' volume summed per segment (every market with a row that day, not only the 25), which a
            market's share is of in the drill-down panel (per-market days only)
  oi        the same for one-sided open interest at the day's end (oi_daily; markets by open interest, each row with
            the market file's long_share as a fifth element where it has one), without n and market_total
  turnover  {<scope>: {<band>: {volume, oi}}}: for each markets_scope scope and each line of its Volume to open interest
            card (crypto as one band, market/extra.py), the seven-day averages of the band's volume and one-sided open
            interest that the line divides, on the days the line has a value (extra.add_scope_series's rule)
  revenue   {implied, period_to_date}: spreads_daily.implied, and implied gross revenue summed over the report period's
            days up to this one (a reported period's days start + 1 to end; after the latest report, the 14 days of the
            period in progress), stopping at the first day without a figure (reports/period.py's rule)
  accounts  {traded, active, first_funded, funded_to_date}: accounts.json traded_1d, active_1d, first_funded, and
            first_funded summed over every date to this one
  flows     {deposits, withdrawals}: accounts.json
  tvl       tvl.json total
  treasury  {balance, inflow}: treasury.json
  listed    tickers whose listing date (markets_latest.json `listed`, the date a market page names) is the day
  removed   tickers absent from the latest reading whose last row in the market files is the day (flow.json's rule),
            from 3 Apr 2026 (sources/variational.py COMPLETE_FROM: before it some listed markets have no row on some
            days, so a last row says nothing about a removal)
  events    labels of events.json dated the day
  period    end date of the two-week report period whose days (start + 1 to end) hold the day (financials.json)
Segments and classes sum to the total to the cent, as the groups and classes do in volume_daily and oi_daily. Before
the first TradFi listing (classify.first_tradfi) every market was crypto (AGENTS.md rule 7): a day with no group split
there takes crypto as its total and TradFi at zero, as volume_daily.split and markets_scope's all_crypto band do; its
classes are left out, as volume_daily.cls leaves them. listed and removed are written on every per-market day from
3 Apr 2026 (empty when none); listed also on any other day that has one; events only when not empty.

index.json: {as_of (volume_daily.as_of), first, last, markets_from}: markets_from is the first day of the unbroken run
of per-market days that ends on the last day (24 Jan 2026; our lone snapshot day of 22 Jan 2026 stands before a day
with no rows and carries its markets too).

Money is copied as the source files round it (cents); a segment is a sum in integer cents. A file whose text did not
change is not rewritten; files for dates no longer in volume_daily are removed. Python standard library only.
"""
import argparse
import os
import sys
import time
from datetime import date, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from market import classify   # noqa: E402
from market.common import CLASSES, read_json, write_if_changed   # noqa: E402
from market.extra import CRYPTO_PARTS, WINDOW, crypto_band   # noqa: E402
from reports.spreads import period_days   # noqa: E402
from sources.variational import COMPLETE_FROM   # noqa: E402  (a date only; the sealed rows are never opened here)

FOLDER = "day"
INDEX = "index.json"
TOP_N = 25
SEGMENTS = (("crypto", ("crypto_majors", "other_crypto")), ("tradfi_perp", ("tradfi_perp",)), ("swap", ("tradfi_swap",)))
# a market file's group to the segment its row counts in (unclassified listings count under other crypto)
SEGMENT_OF = {"crypto_majors": "crypto", "other_crypto": "crypto", "unclassified": "crypto",
              "tradfi_perp": "tradfi_perp", "tradfi_swap": "swap"}
SOURCES = ["volume_daily", "oi_daily", "spreads_daily", "accounts", "tvl", "treasury", "financials", "events",
           "markets_latest", "markets_scope", "market/index"]
KEYS = ["date", "volume", "oi", "turnover", "revenue", "accounts", "flows", "tvl", "treasury", "listed", "removed", "events",
        "period"]
PERIOD_DAYS = 14             # the period in progress after the latest report (reports/period.py)


def out_dir():
    return os.environ.get("VM_SITE_DATA") or os.path.join(os.path.dirname(HERE), "site", "data")


def c(x):
    return int(round(x * 100))


def usd(cents):
    return round(cents / 100.0, 2)


def load(out):
    """{name: doc} for every source file and {ticker: market file}. Raises ValueError naming a missing file."""
    docs = {}
    for name in SOURCES:
        path = os.path.join(out, name + ".json")
        if not os.path.exists(path):
            raise ValueError("%s.json is missing in %s" % (name, out))
        docs[name] = read_json(path)
    markets = {}
    for tk in docs["market/index"]["tickers"]:
        markets[tk] = read_json(os.path.join(out, "market", tk + ".json"))
    return docs, markets


def at(doc, key="dates"):
    return {d: i for i, d in enumerate(doc.get(key) or [])}


def segments_of(doc, i, total, day, first_tf):
    """{crypto, tradfi_perp, swap} in USD, or None where the file carries no split for the day."""
    g = doc["group"]
    if g["crypto_majors"][i] is not None:
        return {k: usd(sum(c(g[x][i]) for x in parts)) for k, parts in SEGMENTS}
    if first_tf and day < first_tf:          # every market was crypto (rule 7)
        return {"crypto": total, "tradfi_perp": 0.0, "swap": 0.0}
    return None


def classes_of(doc, i):
    cls = doc["cls"]
    if cls["crypto"][i] is None:
        return None
    return {k: cls[k][i] for k in CLASSES}


def market_rows(markets):
    """{date: [(ticker, volume, open interest, segment, class, long share)]} from the market files' daily arrays."""
    rows = {}
    for tk in sorted(markets):
        f = markets[tk]
        seg = SEGMENT_OF.get(f.get("group"))
        if seg is None:
            raise ValueError("market/%s.json: group %r has no segment" % (tk, f.get("group")))
        ls = f.get("long_share") or []
        for i, d in enumerate(f.get("dates") or []):
            rows.setdefault(d, []).append((tk, f["vol24h"][i], f["oi"][i], seg, f.get("cls"), ls[i] if i < len(ls) else None))
    return rows


def largest(rows, k):
    """The TOP_N rows with the largest positive figure at position k, largest first, ties by ticker; a row of open
    interest (k == 2) carries the market's long share as a fifth element where its file has one."""
    xs = sorted((r for r in rows if r[k] is not None and r[k] > 0), key=lambda r: (-r[k], r[0]))
    return [[r[0], r[k], r[3], r[4]] + ([r[5]] if k == 2 and r[5] is not None else []) for r in xs[:TOP_N]]


def market_total(rows):
    """{crypto, tradfi_perp, swap}: the day's market rows' volume summed per segment, in cents."""
    tot = {k: 0 for k, _ in SEGMENTS}
    for r in rows:
        if r[1] is not None:
            tot[r[3]] += c(r[1])
    return {k: usd(v) for k, v in tot.items()}


def turnover_bases(scopes):
    """{date: {scope: {band: {volume, oi}}}}: the seven-day averages each Volume to open interest line divides, on
    the days the line has a value. The bands and the crypto line as market/extra.py add_scope_series has them."""
    out = {}
    for name in sorted(scopes):
        sc = scopes[name]
        dates, turn = sc["dates"], sc.get("turnover") or {}
        vb, ob = sc["volume"]["bands"], sc["oi"]["bands"]
        for band in sorted(turn):
            if band == "crypto" and "crypto" not in vb:
                v, o = crypto_band(vb), crypto_band(ob)
            else:
                v, o = vb.get(band), ob.get(band)
            if v is None or o is None:
                continue
            for i, d in enumerate(dates):
                if turn[band][i] is None or i < WINDOW - 1:
                    continue
                idx = range(i - WINDOW + 1, i + 1)
                if any(v[j] is None or o[j] is None for j in idx):
                    continue
                avg = lambda arr: usd(int(round(sum(c(arr[j]) for j in idx) / float(WINDOW))))
                out.setdefault(d, {}).setdefault(name, {})[band] = {"volume": avg(v), "oi": avg(o)}
    return out


def period_to_date(spreads, periods):
    """{date: implied gross revenue summed over its report period's days up to it}: reported periods' days start + 1
    to end, then the PERIOD_DAYS days after the latest report; a period's sum stops at its first day without a figure."""
    by_day = {d: v for d, v in zip(spreads.get("dates") or [], spreads.get("implied") or []) if v is not None}
    spans = [period_days(p["start"], p["end"]) for p in periods]
    if periods:
        last = periods[-1]["end"]
        spans.append(period_days(last, (date.fromisoformat(last) + timedelta(days=PERIOD_DAYS)).isoformat()))
    out = {}
    for days in spans:
        run = 0
        for d in days:
            if d not in by_day:
                break
            run += c(by_day[d])
            out[d] = usd(run)
    return out


def markets_from(dates, have):
    """First day of the unbroken run of per-market days that ends on the last date, or None."""
    start = None
    for d in reversed(dates):
        if d not in have:
            break
        start = d
    return start


def block(series, i, day, first_tf, rows, k, with_n):
    """The volume or oi block of a day, or None when the series has no total for it."""
    if i is None or series["total"][i] is None:
        return None
    total = series["total"][i]
    b = {"total": total}
    seg = segments_of(series, i, total, day, first_tf)
    if seg is not None:
        b["segments"] = seg
    cls = classes_of(series, i)
    if cls is not None:
        b["classes"] = cls
    if rows is not None:
        b["markets"] = largest(rows, k)
        if with_n:
            b["n"] = len(rows)
    return b


def pick(doc, i, fields):
    """{key: doc[field][i]} for the fields that hold a figure on that index; None when none does."""
    if i is None:
        return None
    out = {k: doc[f][i] for k, f in fields if doc[f][i] is not None}
    return out or None


def build(out=None, first_tf=None):
    """(index, {date: day file}) from the files in `out`."""
    out = out or out_dir()
    docs, markets = load(out)
    first_tf = first_tf if first_tf is not None else classify.first_tradfi()
    vol, oi = docs["volume_daily"], docs["oi_daily"]
    sp, ac, tvl, tr = docs["spreads_daily"], docs["accounts"], docs["tvl"], docs["treasury"]
    vi, oi_i, sp_i, ac_i, tv_i, tr_i = at(vol), at(oi), at(sp), at(ac), at(tvl), at(tr)
    rows = market_rows(markets)
    turn = turnover_bases(docs["markets_scope"]["scopes"])
    to_date = period_to_date(sp, docs["financials"]["periods"])
    funded, run = {}, 0
    for d, v in zip(ac["dates"], ac["first_funded"]):
        if v is not None:
            run += v
            funded[d] = run
    latest = {r["ticker"] for r in docs["markets_latest"]["rows"]}
    listed, removed = {}, {}
    for r in docs["markets_latest"]["rows"]:
        if r.get("listed"):
            listed.setdefault(r["listed"], []).append(r["ticker"])
    for tk, f in markets.items():
        if f.get("dates") and tk not in latest and f["dates"][-1] >= COMPLETE_FROM:
            removed.setdefault(f["dates"][-1], []).append(tk)
    events = {}
    for e in docs["events"]:
        events.setdefault(e["date"], []).append(e["label"])
    period = {}
    for p in docs["financials"]["periods"]:
        for d in period_days(p["start"], p["end"]):
            period[d] = p["end"]
    days = {}
    for d in vol["dates"]:
        rd = rows.get(d)
        doc = {"date": d}
        v = block(vol, vi[d], d, first_tf, rd, 1, True)
        if v is not None:
            if rd is not None:
                v["market_total"] = market_total(rd)
            doc["volume"] = v
        o = block(oi, oi_i.get(d), d, first_tf, rd, 2, False)
        if o is not None:
            doc["oi"] = o
        if d in turn:
            doc["turnover"] = turn[d]
        j = sp_i.get(d)
        if j is not None and sp["implied"][j] is not None:
            doc["revenue"] = {"implied": sp["implied"][j]}
            if d in to_date:
                doc["revenue"]["period_to_date"] = to_date[d]
        a = pick(ac, ac_i.get(d), (("traded", "traded_1d"), ("active", "active_1d"), ("first_funded", "first_funded")))
        if a:
            if "first_funded" in a:
                a["funded_to_date"] = funded[d]
            doc["accounts"] = a
        fl = pick(ac, ac_i.get(d), (("deposits", "deposits"), ("withdrawals", "withdrawals")))
        if fl:
            doc["flows"] = fl
        j = tv_i.get(d)
        if j is not None and tvl["total"][j] is not None:
            doc["tvl"] = tvl["total"][j]
        t = pick(tr, tr_i.get(d), (("balance", "balance"), ("inflow", "inflow")))
        if t:
            doc["treasury"] = t
        whole = rd is not None and d >= COMPLETE_FROM      # every listed market has a row: a list may be empty
        if whole or d in listed:
            doc["listed"] = sorted(listed.get(d, []))
        if whole:
            doc["removed"] = sorted(removed.get(d, []))
        if d in events:
            doc["events"] = events[d]
        if d in period:
            doc["period"] = period[d]
        days[d] = doc
    dates = vol["dates"]
    index = {"as_of": vol["as_of"], "first": dates[0], "last": dates[-1]}
    mf = markets_from(dates, rows)
    if mf:
        index["markets_from"] = mf
    return index, days


def write(out, index, days):
    """(written, unchanged, removed, bytes) after writing every day file and the index into out/day/."""
    folder = os.path.join(out, FOLDER)
    os.makedirs(folder, exist_ok=True)
    written = unchanged = size = 0
    for d, doc in days.items():
        if write_if_changed(os.path.join(folder, d + ".json"), doc):
            written += 1
        else:
            unchanged += 1
    write_if_changed(os.path.join(folder, INDEX), index)
    keep = {d + ".json" for d in days} | {INDEX}
    stale = sorted(f for f in os.listdir(folder) if f.endswith(".json") and f not in keep)
    for f in stale:
        os.remove(os.path.join(folder, f))
    for f in os.listdir(folder):
        if f.endswith(".json"):
            size += os.path.getsize(os.path.join(folder, f))
    return written, unchanged, len(stale), size


def has_null(node):
    if node is None:
        return True
    if isinstance(node, dict):
        return any(has_null(v) for v in node.values())
    if isinstance(node, list):
        return any(has_null(v) for v in node)
    return False


def invariants(index, days, docs):
    """Failures of the rules every day file keeps, whatever built it."""
    bad = []
    vol = docs["volume_daily"]
    vi = at(vol)
    if list(days) != vol["dates"]:
        bad.append("day files are not one per date of volume_daily.json")
    for d, doc in days.items():
        if list(doc) != [k for k in KEYS if k in doc] or doc.get("date") != d:
            bad.append("day/%s: keys %s" % (d, list(doc)))
        if has_null(doc):
            bad.append("day/%s: a null value (an absent key means no data)" % d)
        for name in ("volume", "oi"):
            b = doc.get(name)
            if not b:
                continue
            for part in ("segments", "classes"):
                if part in b and sum(c(x) for x in b[part].values()) != c(b["total"]):
                    bad.append("day/%s: %s %s sum to %.2f, total %.2f" % (d, name, part, sum(b[part].values()), b["total"]))
            ms = b.get("markets")
            if ms is not None:
                vals = [m[1] for m in ms]
                if len(ms) > TOP_N or vals != sorted(vals, reverse=True) or any(m[2] not in dict(SEGMENTS) for m in ms):
                    bad.append("day/%s: %s markets not the largest first, or a segment unknown" % (d, name))
        b = doc.get("volume") or {}
        if "segments" in b:
            i = vi[d]
            s = b["segments"]
            if c(s["crypto"]) != c(vol["split"]["crypto"][i]) or c(s["tradfi_perp"]) + c(s["swap"]) != c(vol["split"]["tradfi"][i]):
                bad.append("day/%s: volume segments do not match volume_daily.split" % d)
        if "markets" in b and b["n"] < len(b["markets"]):
            bad.append("day/%s: n %d below the markets listed" % (d, b["n"]))
        # what a market's share is of: present with the markets, and never below the markets it lists
        if ("market_total" in b) != ("markets" in b):
            bad.append("day/%s: market_total present %s, markets present %s" % (d, "market_total" in b, "markets" in b))
        elif "market_total" in b:
            listed = {}
            for m in b["markets"]:
                listed[m[2]] = listed.get(m[2], 0) + c(m[1])
            if any(c(b["market_total"].get(k, 0)) < v for k, v in listed.items()):
                bad.append("day/%s: market_total %s below the markets it lists" % (d, b["market_total"]))
        # each seven-day average pair divides to the Volume to open interest line of its scope that day
        scopes = (docs.get("markets_scope") or {}).get("scopes") or {}
        for name, bands in (doc.get("turnover") or {}).items():
            sc = scopes.get(name) or {}
            i = (sc.get("dates") or []).index(d) if d in (sc.get("dates") or []) else None
            for band, x in bands.items():
                line = ((sc.get("turnover") or {}).get(band) or [None] * (i + 1 if i is not None else 1))[i] if i is not None else None
                if line is None or not x["oi"] or abs(x["volume"] / x["oi"] - line) > 0.011:
                    bad.append("day/%s: turnover %s %s %s does not divide to the line %s" % (d, name, band, x, line))
    # removed per calendar month: flow.json's count, where flow.json has the month
    flow = docs.get("flow")
    if flow:
        per = {}
        for d, doc in days.items():
            per[d[:7]] = per.get(d[:7], 0) + len(doc.get("removed", []))
        for mo, n in zip(flow["monthly"]["months"], flow["monthly"]["removed"]):
            if per.get(mo, 0) != n:
                bad.append("day files remove %d markets in %s, flow.json %d" % (per.get(mo, 0), mo, n))
    if index.get("first") != vol["dates"][0] or index.get("last") != vol["dates"][-1] or index.get("as_of") != vol["as_of"]:
        bad.append("day/index.json: first, last or as_of is not volume_daily's")
    return bad


def check(out=None, first_tf=None):
    """1 on a failure: a day file that differs from a rebuild, is missing or stale, or breaks a rule."""
    out = out or out_dir()
    try:
        index, days = build(out, first_tf)
        docs, _ = load(out)
        flow = os.path.join(out, "flow.json")
        if os.path.exists(flow):
            docs["flow"] = read_json(flow)
    except (ValueError, OSError, KeyError) as exc:
        print("FAIL day files: their sources cannot be read: %s" % exc)
        return 1
    bad = invariants(index, days, docs)
    folder = os.path.join(out, FOLDER)
    on_disk = set(f[:-5] for f in os.listdir(folder) if f.endswith(".json")) if os.path.isdir(folder) else set()
    missing = sorted(set(days) - on_disk)
    stale = sorted(on_disk - set(days) - {INDEX[:-5]})
    if missing:
        bad.append("%d day files missing: %s" % (len(missing), ", ".join(missing[:5])))
    if stale:
        bad.append("%d day files for dates not in volume_daily: %s" % (len(stale), ", ".join(stale[:5])))
    differ = []
    for d, want in days.items():
        if d in on_disk and read_json(os.path.join(folder, d + ".json")) != want:
            differ.append(d)
    if differ:
        bad.append("%d day files differ from a rebuild from site/data: %s" % (len(differ), ", ".join(differ[:5])))
    if INDEX[:-5] not in on_disk or read_json(os.path.join(folder, INDEX)) != index:
        bad.append("day/index.json is missing or differs from a rebuild")
    for b in bad:
        print("FAIL " + b)
    if not bad:
        print(summary(index, days))
    return 1 if bad else 0


def summary(index, days, extra=""):
    with_m = sum(1 for doc in days.values() if "markets" in (doc.get("volume") or {}))
    return "days: %d files %s to %s%s; %d with markets, unbroken from %s" % (
        len(days), index["first"], index["last"], extra, with_m, index.get("markets_from"))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--offline", action="store_true", help="accepted for build.py; this builder reads only site/data")
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    if args.check:
        return check()
    t0 = time.time()
    out = out_dir()
    try:
        index, days = build(out)
    except (ValueError, OSError, KeyError) as exc:
        print("days: not built: %s" % exc)
        return 1
    written, unchanged, removed, size = write(out, index, days)
    print(summary(index, days, " (written %d, unchanged %d, stale removed %d; %.2f MB in %.1fs)"
                  % (written, unchanged, removed, size / 1e6, time.time() - t0)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
