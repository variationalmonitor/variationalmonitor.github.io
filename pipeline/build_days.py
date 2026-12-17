#!/usr/bin/python3
"""One small file per UTC day, what that day was made of: site/data/day/<YYYY-MM-DD>.json and day/index.json.

    /usr/bin/python3 pipeline/build_days.py            write the day files from the files the other builders wrote
    /usr/bin/python3 pipeline/build_days.py --check    rebuild them in memory and compare with the files on disk

Runs after the market, chain and reports builders (pipeline/build.py). It reads only their outputs in site/data
(volume_daily, oi_daily, spreads_daily, accounts, tvl, treasury, financials, events, markets_latest, market/index and
market/<TICKER>), and for the prices the store's sealed days (<VM_STORE>/days) and the raw readings they name and pipeline/config/classification.json (the first TradFi listing); it calls nothing and never opens
the store or the team's supplied rows, so a day file holds nothing the site does not already publish for that day.
The page's drill-down panel reads one file when a reader opens a day; it adds nothing up itself.

A file for every date of volume_daily.json; a key is written only where its source has a figure for the day (absent
means no data, never zero):
  date
  volume    total (volume_daily.total); segments {crypto, tradfi_perp, swap}, the Markets page's three (crypto majors
            plus other crypto, TradFi perpetuals, swaps); classes {crypto, equity, etf, index, commodity, fx, pre_ipo}
            (volume_daily.cls); market_total {crypto, tradfi_perp, swap}, the volume of the day's markets (below)
            summed per segment, which a market's share is of in the drill-down panel (per-market days only)
  oi        the same for one-sided open interest at the day's end (oi_daily), without market_total
  markets   every market with a row in the market files that day, largest volume first (ties by ticker), as [ticker,
            segment, class, volume, open interest, long share, long open interest] (per-market days only): the market
            file's vol24h, oi and oi_long in whole dollars and its long_share, null where the file has none (long
            minus short is twice the long less the open interest, which is long plus short). From 17 Oct 2026, when
            our own readings begin, two more: [..., open, close], Omni's own mark price at the reading that opens the
            UTC day and at the one that opens the next (the sealed days' boundary readings, within their ten-minute
            tolerance), to eight significant digits, null where the market has no such reading (listed or removed in
            the day, a reading missing). A day's close is the next day's open. Before 17 Oct 2026 no day has a price:
            the team's rows carry none, and our lone early reading (22 Jan 2026, 45 minutes from midnight) opens no day. A market's volume is its market file's:
            on our own days from 17 Oct 2026 its 24-hour volume at the day's boundary reading, so the markets need not
            sum to the day's total, which is the counter's difference. The panel compares one day's markets with
            another's for the change of each
  revenue   {implied}: spreads_daily.implied
  accounts  {traded, active, first_funded}: accounts.json traded_1d, active_1d, first_funded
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

site/data/month/<YYYY-MM>.json, for every calendar month whose every day is a per-market day: {month, days, markets},
each market of its days as [ticker, segment, class, volume], its volume the sum of its days' whole dollars (null where
no day has one), its segment and class its last day's, largest first (ties by ticker). A month whose first day has
prices (from November 2026) adds [..., open, close]: the open of its first day and the close of its last. The drill-down panel reads a
month of a flow's chart from it in place of its thirty-odd day files.

Money is copied as the source files round it (cents), a market's figures to whole dollars; a segment is a sum in
integer cents, market_total a sum of the markets' whole dollars. A file whose text did not
change is not rewritten; files for dates no longer in volume_daily are removed. Python standard library only.
"""
import argparse
import calendar
import glob
import gzip
import json
import os
import sys
import time
from datetime import date, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from decimal import Decimal   # noqa: E402

from market import classify, participation   # noqa: E402
from market.common import MIDNIGHT_TOLERANCE, SNAPSHOT_DIRS, STORE   # noqa: E402
from market.common import CLASSES, read_json, write_if_changed   # noqa: E402
from reports.spreads import period_days   # noqa: E402
from sources.variational import COMPLETE_FROM   # noqa: E402  (a date only; the sealed rows are never opened here)

FOLDER = "day"
MONTHS = "month"
PRICES_FROM = "2026-10-17"   # our own readings, continuous from here; the team's rows before carry no price
INDEX = "index.json"
SEGMENTS = (("crypto", ("crypto_majors", "other_crypto")), ("tradfi_perp", ("tradfi_perp",)), ("swap", ("tradfi_swap",)))
# a market file's group to the segment its row counts in (unclassified listings count under other crypto)
SEGMENT_OF = {"crypto_majors": "crypto", "other_crypto": "crypto", "unclassified": "crypto",
              "tradfi_perp": "tradfi_perp", "tradfi_swap": "swap"}
SOURCES = ["volume_daily", "oi_daily", "spreads_daily", "accounts", "tvl", "treasury", "financials", "events",
           "markets_latest", "market/index"]
KEYS = ["date", "volume", "oi", "markets", "revenue", "accounts", "flows", "tvl", "treasury", "listed", "removed", "events",
        "period"]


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
    """{date: [(ticker, volume, open interest, segment, class, long share, long open interest)]} from the market files'
    daily arrays."""
    rows = {}
    for tk in sorted(markets):
        f = markets[tk]
        seg = SEGMENT_OF.get(f.get("group"))
        if seg is None:
            raise ValueError("market/%s.json: group %r has no segment" % (tk, f.get("group")))
        ls, lo = f.get("long_share") or [], f.get("oi_long") or []
        for i, d in enumerate(f.get("dates") or []):
            rows.setdefault(d, []).append((tk, f["vol24h"][i], f["oi"][i], seg, f.get("cls"), ls[i] if i < len(ls) else None,
                                           lo[i] if i < len(lo) else None))
    return rows


def dollars(x):
    return None if x is None else int(round(x))


def price(x):
    """A mark price as the API gives it (a string), to eight significant digits."""
    return None if x in (None, "") else float(format(Decimal(str(x)), ".8g"))


def reading_path(src):
    """The raw reading a sealed day names (`snapshots_seed/20261018T0000Z.json.gz`), in the snapshot folders."""
    folder, name = os.path.split(src)
    for d in SNAPSHOT_DIRS:
        if os.path.basename(os.path.normpath(d)) == folder and os.path.exists(os.path.join(d, name)):
            return os.path.join(d, name)
    for d in SNAPSHOT_DIRS:
        if os.path.exists(os.path.join(d, name)):
            return os.path.join(d, name)
    return None


def boundary_marks(store=None):
    """{date: {ticker: mark price}} at each sealed day's boundary reading (the one that opens the next day), for the
    days from the day before PRICES_FROM whose boundary is within the ten-minute tolerance of midnight."""
    folder = os.path.join(store or STORE, "days")
    out = {}
    first = (date.fromisoformat(PRICES_FROM) - timedelta(days=1)).isoformat()
    for path in sorted(glob.glob(os.path.join(folder, "*.json"))):
        d = os.path.basename(path)[:10]
        if d < first:
            continue
        day = read_json(path)
        if day.get("approx") or abs(day.get("offset_minutes") or 0) > MIDNIGHT_TOLERANCE.total_seconds() / 60:
            continue
        src = reading_path(day.get("boundary_src") or "")
        if not src:
            continue
        with gzip.open(src, "rt", encoding="utf-8") as fh:
            raw = json.load(fh)
        out[d] = {l["ticker"]: price(l.get("mark_price")) for l in raw.get("listings", [])}
    return out


def day_prices(marks, d):
    """({ticker: open}, {ticker: close}) of a day: the marks at the readings that open it and the next day."""
    before = (date.fromisoformat(d) - timedelta(days=1)).isoformat()
    return marks.get(before, {}), marks.get(d, {})


def markets_of(rows, prices=None):
    """Every market of a day as [ticker, segment, class, volume, open interest, long share, long open interest], largest
    volume first (a market without volume last), ties by ticker; money in whole dollars. With `prices` ({ticker: open},
    {ticker: close}), each row ends with the market's open and close."""
    xs = sorted(rows, key=lambda r: (r[1] is None, -(r[1] or 0), r[0]))
    out = [[r[0], r[3], r[4], dollars(r[1]), dollars(r[2]), r[5], dollars(r[6])] for r in xs]
    if prices is not None:
        for m in out:
            m += [prices[0].get(m[0]), prices[1].get(m[0])]
    return out


def market_total(markets):
    """{crypto, tradfi_perp, swap}: the markets' whole-dollar volume summed per segment."""
    tot = {k: 0 for k, _ in SEGMENTS}
    for m in markets:
        if m[3] is not None:
            tot[m[1]] += m[3]
    return {k: float(v) for k, v in tot.items()}


def markets_from(dates, have):
    """First day of the unbroken run of per-market days that ends on the last date, or None."""
    start = None
    for d in reversed(dates):
        if d not in have:
            break
        start = d
    return start


def block(series, i, day, first_tf):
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
    return b


def pick(doc, i, fields):
    """{key: doc[field][i]} for the fields that hold a figure on that index; None when none does."""
    if i is None:
        return None
    out = {k: doc[f][i] for k, f in fields if doc[f][i] is not None}
    return out or None


def build(out=None, first_tf=None, marks=None):
    """(index, {date: day file}) from the files in `out` (and the store's boundary readings for the prices, or `marks`)."""
    out = out or out_dir()
    docs, markets = load(out)
    marks = boundary_marks() if marks is None else marks
    first_tf = first_tf if first_tf is not None else classify.first_tradfi()
    vol, oi = docs["volume_daily"], docs["oi_daily"]
    sp, ac, tvl, tr = docs["spreads_daily"], docs["accounts"], docs["tvl"], docs["treasury"]
    vi, oi_i, sp_i, ac_i, tv_i, tr_i = at(vol), at(oi), at(sp), at(ac), at(tvl), at(tr)
    rows = market_rows(markets)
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
        ms = markets_of(rd, day_prices(marks, d) if d >= PRICES_FROM and marks else None) if rd is not None else None
        v = block(vol, vi[d], d, first_tf)
        if v is not None:
            if ms is not None:
                v["market_total"] = market_total(ms)
            doc["volume"] = v
        o = block(oi, oi_i.get(d), d, first_tf)
        if o is not None:
            doc["oi"] = o
        if ms is not None:
            doc["markets"] = ms
        j = sp_i.get(d)
        if j is not None and sp["implied"][j] is not None:
            doc["revenue"] = {"implied": sp["implied"][j]}
        a = pick(ac, ac_i.get(d), (("traded", "traded_1d"), ("active", "active_1d"), ("first_funded", "first_funded")))
        if a:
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


def month_sums(index, days):
    """{YYYY-MM: month file} for every calendar month whose every day has markets and is complete (up to the index's
    last day): each market's volume added up over its days."""
    by = {}
    for d in sorted(days):
        by.setdefault(d[:7], []).append(d)
    out = {}
    for mo, ds in by.items():
        if len(ds) != calendar.monthrange(int(mo[:4]), int(mo[5:]))[1] or ds[-1] > index["last"] \
                or any("markets" not in days[d] for d in ds):
            continue
        vol, meta = {}, {}
        for d in ds:
            for t, seg, cls, v in (m[:4] for m in days[d]["markets"]):
                meta[t] = (seg, cls)
                if v is not None:
                    vol[t] = vol.get(t, 0) + v
                else:
                    vol.setdefault(t, None)
        rows = sorted(meta, key=lambda t: (vol[t] is None, -(vol[t] or 0), t))
        priced = ds[0] >= PRICES_FROM
        opens = {m[0]: m[7] for m in days[ds[0]]["markets"] if len(m) == 9}
        closes = {m[0]: m[8] for m in days[ds[-1]]["markets"] if len(m) == 9}
        out[mo] = {"month": mo, "days": len(ds), "markets": [[t, meta[t][0], meta[t][1], vol[t]] + ([opens.get(t), closes.get(t)] if priced else [])
                                                             for t in rows]}
    return out


def write_months(out, months):
    """(written, removed, bytes) after writing every month file into out/month/."""
    folder = os.path.join(out, MONTHS)
    os.makedirs(folder, exist_ok=True)
    written = size = 0
    for mo, doc in months.items():
        written += 1 if write_if_changed(os.path.join(folder, mo + ".json"), doc) else 0
    stale = sorted(f for f in os.listdir(folder) if f.endswith(".json") and f[:-5] not in months)
    for f in stale:
        os.remove(os.path.join(folder, f))
    for f in os.listdir(folder):
        size += os.path.getsize(os.path.join(folder, f))
    return written, len(stale), size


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
        # a market's figure may be null (its file has none that day); nothing else may
        if has_null({k: v for k, v in doc.items() if k != "markets"}):
            bad.append("day/%s: a null value (an absent key means no data)" % d)
        for name in ("volume", "oi"):
            b = doc.get(name)
            if not b:
                continue
            for part in ("segments", "classes"):
                if part in b and sum(c(x) for x in b[part].values()) != c(b["total"]):
                    bad.append("day/%s: %s %s sum to %.2f, total %.2f" % (d, name, part, sum(b[part].values()), b["total"]))
        b = doc.get("volume") or {}
        if "segments" in b:
            i = vi[d]
            s = b["segments"]
            if c(s["crypto"]) != c(vol["split"]["crypto"][i]) or c(s["tradfi_perp"]) + c(s["swap"]) != c(vol["split"]["tradfi"][i]):
                bad.append("day/%s: volume segments do not match volume_daily.split" % d)
        ms = doc.get("markets")
        if ms is not None:
            vals = [m[3] for m in ms if m[3] is not None]
            if any(len(m) != (9 if d >= PRICES_FROM and len(ms[0]) == 9 else 7) or not isinstance(m[0], str) or m[1] not in dict(SEGMENTS) for m in ms) \
                    or vals != sorted(vals, reverse=True) or len({m[0] for m in ms}) != len(ms):
                bad.append("day/%s: markets not one row per ticker, largest volume first, in a known segment" % d)
            if any(m[6] is not None and (m[4] is None or not -1 <= m[6] <= m[4] + 1) for m in ms if len(m) >= 7):
                bad.append("day/%s: a market's long open interest outside 0 to its open interest" % d)
            if d < PRICES_FROM and any(len(m) > 7 for m in ms):
                bad.append("day/%s: a price before %s, when our own readings begin" % (d, PRICES_FROM))
            if any(len(m) == 9 and any(x is not None and not x > 0 for x in m[7:]) for m in ms):
                bad.append("day/%s: a price not above zero" % d)
            # what a market's share is of: the markets' own volume per segment, exactly
            if "volume" in doc and b.get("market_total") != market_total(ms):
                bad.append("day/%s: market_total %s, the markets sum to %s" % (d, b.get("market_total"), market_total(ms)))
        elif "market_total" in b:
            bad.append("day/%s: market_total without markets" % d)
    # a day's close is the next day's open, market by market, wherever both are there
    for d, doc in days.items():
        nxt = (date.fromisoformat(d) + timedelta(days=1)).isoformat()
        a, b = doc.get("markets") or [], (days.get(nxt) or {}).get("markets") or []
        opens = {m[0]: m[7] for m in b if len(m) == 9}
        off = [m[0] for m in a if len(m) == 9 and m[8] is not None and opens.get(m[0]) is not None and opens[m[0]] != m[8]]
        if off:
            bad.append("day/%s: close is not %s's open for %s" % (d, nxt, ", ".join(off[:3])))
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
    months, mfolder = month_sums(index, days), os.path.join(out, MONTHS)
    m_disk = set(f[:-5] for f in os.listdir(mfolder) if f.endswith(".json")) if os.path.isdir(mfolder) else set()
    m_bad = sorted(mo for mo in months if mo not in m_disk or read_json(os.path.join(mfolder, mo + ".json")) != months[mo])
    if m_bad or m_disk - set(months):
        bad.append("month files missing or differing from a rebuild: %s; stale: %s" % (", ".join(m_bad[:5]), ", ".join(sorted(m_disk - set(months))[:5])))
    for b in bad:
        print("FAIL " + b)
    if not bad:
        print(summary(index, days))
    return 1 if bad else 0


def summary(index, days, extra=""):
    with_m = [len(doc["markets"]) for doc in days.values() if "markets" in doc]
    return "days: %d files %s to %s%s; %d with markets (up to %d a day), unbroken from %s" % (
        len(days), index["first"], index["last"], extra, len(with_m), max(with_m or [0]), index.get("markets_from"))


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
    months = month_sums(index, days)
    m_written, m_removed, m_size = write_months(out, months)
    participation.build(out)
    print(summary(index, days, " (written %d, unchanged %d, stale removed %d; %.2f MB in %.1fs)"
                  % (written, unchanged, removed, size / 1e6, time.time() - t0)))
    print("months: %d files %s (written %d, stale removed %d; %.0f KB)" % (len(months), ", ".join(sorted(months)[:1] + ["..."] + sorted(months)[-1:]) if months else "",
                                                                      m_written, m_removed, m_size / 1e3))
    return 0


if __name__ == "__main__":
    sys.exit(main())
