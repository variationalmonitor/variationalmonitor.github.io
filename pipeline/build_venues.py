#!/usr/bin/env python3
"""Omni against Hyperliquid, same market, same reading: site/data/venues.json. Python standard library only.

  /usr/bin/python3 pipeline/build_venues.py            rebuild venues.json from the store (no network)
  /usr/bin/python3 pipeline/build_venues.py --check    validate it against its sources

Reads, for every reading the collector has saved Hyperliquid's panel at (<store>/panel/<day>.jsonl.gz, from 30 Nov
2026 06:30 UTC), the raw Omni snapshot that reading names, and compares each pair of pipeline/config/hl_pairs.json:
Omni's volume_24h against Hyperliquid's dayNtlVlm (the sum over the pair's Hyperliquid markets), as a ratio. Both are a
rolling 24 hours of USD notional with each trade counted once (the config's volume_basis says how that was checked).

Open interest is compared one-sided on both venues: Omni's long plus short (traders' positions; OLP holds the other
side) against Hyperliquid's openInterest x markPx halved, since that field counts both sides of each contract (the
config's oi_basis gives the evidence; Hyperliquid's docs do not define it).

A pair is left out of a reading when a market of it is missing there, or when the two mark prices differ by more than
the config's tolerance (a market that changed under the same ticker). venues.json:
  {as_of, sources, reading, rows, won, of, lead, share, readings, first_reading, top, top_oi, history, history_oi}
  rows      the latest reading: [{ticker, name, cls, hl, match, omni_vol, hl_vol, ratio, omni_oi, hl_oi, oi_ratio}], Omni's
            largest first (match: null, or how a reviewed pair that is not the same instrument is matched)
  won, of   markets where Omni's 24-hour volume was above Hyperliquid's, of the pairs read at the latest reading
  lead      Omni's largest shared market: {ticker, label, ratio}
  share     Omni's 24-hour volume in all the shared markets over Hyperliquid's in the same markets
  top       the 20 largest by Omni volume, as {label, ratio}; top_oi the 20 largest by Omni's open interest, as
            {label, ratio}: the cross-sections the page draws while history is short
  history   {dates, won, of, tickers, series}: the UTC days with a reading at 00:00, the same count at that reading,
            and the volume ratio at that reading for the five largest markets now ({ticker: [ratio]}); history_oi
            {dates, tickers, series} the open interest ratio for the five largest by open interest
"""
import argparse
import glob
import gzip
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
STORE = os.environ.get("VM_STORE") or os.path.join(ROOT, ".cache", "store")
OUT = os.environ.get("VM_SITE_DATA") or os.path.join(ROOT, "site", "data")
SNAPSHOT_DIRS = [p for p in os.environ.get("VM_SNAPSHOTS", "").split(os.pathsep) if p] or [
    os.path.join(ROOT, ".cache", "snapshots_seed"), os.path.join(ROOT, ".cache", "snapshots"), os.path.join(STORE, "snapshots")]
PAIRS = os.path.join(HERE, "config", "hl_pairs.json")
TOP_N = 20
SERIES_N = 5


def stamp_iso(snap):
    """'20261130T0630Z' -> '2026-11-30T06:30:00Z'."""
    return "%s-%s-%sT%s:%s:00Z" % (snap[:4], snap[4:6], snap[6:8], snap[9:11], snap[11:13])


def panel_lines(store):
    out = []
    for path in sorted(glob.glob(os.path.join(store, "panel", "*.jsonl.gz"))):
        with gzip.open(path, "rt", encoding="utf-8") as fh:
            out += [json.loads(line) for line in fh if line.strip()]
    return sorted(out, key=lambda l: l["snap"])


def snapshot(snap):
    for d in SNAPSHOT_DIRS:
        path = os.path.join(d, snap + ".json.gz")
        if os.path.exists(path):
            with gzip.open(path, "rt", encoding="utf-8") as fh:
                return json.load(fh)
    return None


def num(v):
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return x if x == x and x not in (float("inf"), float("-inf")) else None


def hl_row(line, name):
    """(dayNtlVlm, markPx, openInterest) of one Hyperliquid market at a reading, or None."""
    dex = name.split(":", 1)[0] if ":" in name else ""
    part = (line.get("hl") or {}).get(dex) or {}
    fields, row = part.get("fields") or [], (part.get("rows") or {}).get(name)
    if not row or "dayNtlVlm" not in fields or "markPx" not in fields:
        return None
    oi = num(row[fields.index("openInterest")]) if "openInterest" in fields else None
    return num(row[fields.index("dayNtlVlm")]), num(row[fields.index("markPx")]), oi


def omni_oi(it):
    """Omni's one-sided open interest of a listing in USD: traders' long plus short; None when it carries neither."""
    o = it.get("open_interest") or {}
    lo, sh = num(o.get("long_open_interest")), num(o.get("short_open_interest"))
    return None if lo is None and sh is None else (lo or 0) + (sh or 0)


def compare(line, listings, pairs, tolerance):
    """{ticker: (omni_vol, hl_vol, omni_oi, hl_oi)} for the pairs read whole at one reading, prices within tolerance.
    Open interest is one-sided on both: Hyperliquid's openInterest x markPx counts both sides, so it is halved."""
    out = {}
    for p in pairs:
        it = listings.get(p["omni"])
        if not it:
            continue
        ov, op = num(it.get("volume_24h")), num(it.get("mark_price"))
        parts = [hl_row(line, name) for name in p["hl"]]
        if ov is None or not op or any(x is None or x[0] is None or not x[1] for x in parts):
            continue
        if any(abs(x[1] / op - 1) > tolerance for x in parts):
            continue
        hoi = None if any(x[2] is None for x in parts) else sum(x[2] * x[1] for x in parts) / 2
        out[p["omni"]] = (ov, sum(x[0] for x in parts), omni_oi(it), hoi)
    return out


def matched_readings(store, cfg):
    readings = []
    for line in panel_lines(store):
        snap = snapshot(line["snap"])
        if not snap:
            continue
        listings = {it.get("ticker"): it for it in snap.get("listings") or []}
        got = compare(line, listings, cfg["pairs"], cfg["price_tolerance"])
        if got:
            readings.append((line["snap"], got, listings))
    return readings


def build(store=None, *, readings=None):
    store = store or STORE
    with open(PAIRS) as fh:
        cfg = json.load(fh)
    pairs = cfg["pairs"]
    if readings is None:
        readings = matched_readings(store, cfg)
    latest = {}
    try:
        with open(os.path.join(OUT, "markets_latest.json")) as fh:
            latest = {r["ticker"]: r for r in json.load(fh)["rows"]}
    except (OSError, ValueError, KeyError):
        pass
    if not readings:
        return None, "no reading with Hyperliquid's panel and its Omni snapshot"
    snap, got, listings = readings[-1]
    by = {p["omni"]: p for p in pairs}
    rows = []
    rnd = lambda v: None if v is None else round(v, 2)
    ratio = lambda a, b: round(a / b, 6) if a is not None and b else None
    for t, (ov, hv, ooi, hoi) in got.items():
        meta = latest.get(t) or {}
        rows.append({"ticker": t, "name": meta.get("name") or listings[t].get("name"), "cls": meta.get("cls"), "hl": by[t]["hl"],
                     "match": by[t].get("match"), "omni_vol": rnd(ov), "hl_vol": rnd(hv), "ratio": ratio(ov, hv),
                     "omni_oi": rnd(ooi), "hl_oi": rnd(hoi), "oi_ratio": ratio(ooi, hoi)})
    rows.sort(key=lambda r: (-r["omni_vol"], r["ticker"]))
    won = sum(1 for r in rows if r["hl_vol"] is not None and r["omni_vol"] > r["hl_vol"])
    label = lambda t: t.rsplit("-", 1)[0] if t.endswith("-PERP") else t
    lead = next(({"ticker": r["ticker"], "label": label(r["ticker"]).replace("-SWAP", ""), "ratio": r["ratio"]} for r in rows if r["ratio"] is not None), None)
    both = [r for r in rows if r["hl_vol"]]
    by_oi = sorted([r for r in rows if r["oi_ratio"] is not None], key=lambda r: (-r["omni_oi"], r["ticker"]))
    # daily: the 00:00 reading of each UTC day
    days = [(s, g) for s, g, _ in readings if s[9:13] == "0000"]
    names = [r["ticker"] for r in rows if r["ratio"] is not None][:SERIES_N]
    names_oi = [r["ticker"] for r in by_oi][:SERIES_N]
    doc = {
        "as_of": stamp_iso(snap), "sources": ["Omni API", "Hyperliquid API"], "reading": snap,
        "rows": rows, "won": won, "of": len(rows), "lead": lead,
        "share": round(sum(r["omni_vol"] for r in both) / sum(r["hl_vol"] for r in both), 6) if both else None,
        "readings": len(readings), "first_reading": readings[0][0],
        "top": [{"label": label(r["ticker"]), "ratio": r["ratio"]} for r in rows if r["ratio"] is not None][:TOP_N],
        "top_oi": [{"label": label(r["ticker"]), "ratio": r["oi_ratio"]} for r in by_oi][:TOP_N],
        "history": {
            "dates": ["%s-%s-%s" % (s[:4], s[4:6], s[6:8]) for s, _ in days],
            "won": [sum(1 for x in g.values() if x[0] > x[1]) for _, g in days],
            "of": [len(g) for _, g in days],
            "tickers": names,
            "series": {t: [round(g[t][0] / g[t][1], 6) if t in g and g[t][1] > 0 else None for _, g in days] for t in names},
        },
        "history_oi": {
            "dates": ["%s-%s-%s" % (s[:4], s[4:6], s[6:8]) for s, _ in days],
            "tickers": names_oi,
            "series": {t: [round(g[t][2] / g[t][3], 6) if t in g and g[t][2] is not None and g[t][3] else None for _, g in days] for t in names_oi},
        },
    }
    return doc, None


def write(doc):
    os.makedirs(OUT, exist_ok=True)
    path = os.path.join(OUT, "venues.json")
    with open(path + ".tmp", "w") as fh:
        json.dump(doc, fh, separators=(",", ":"))
        fh.write("\n")
    os.replace(path + ".tmp", path)


def check():
    path = os.path.join(OUT, "venues.json")
    if not os.path.exists(path):
        print("venues: no venues.json (no panel reading yet); nothing to check")
        return 0
    with open(path) as fh:
        doc = json.load(fh)
    with open(PAIRS) as fh:
        readings = matched_readings(STORE, json.load(fh))
    want, why = build(readings=readings)
    bad = []
    if want is None:
        bad.append("venues.json exists but its sources give none: %s" % why)
    elif doc != want:
        diff = [k for k in want if doc.get(k) != want[k]] + [k for k in doc if k not in want]
        bad.append("venues.json differs from a rebuild from the store in %s" % ", ".join(diff))
    else:
        # The API can report fractions of a cent. Check ratios at source precision, even when a
        # nonzero denominator displays as $0.00. Only the published ratio is rounded to six decimals.
        raw = readings[-1][1]
        for r in doc["rows"]:
            ov, hv, ooi, hoi = raw[r["ticker"]]
            for key, numerator, denominator in (("ratio", ov, hv), ("oi_ratio", ooi, hoi)):
                expected = round(numerator / denominator, 6) if numerator is not None and denominator else None
                if r[key] != expected:
                    bad.append("%s: %s differs from the source amounts" % (r["ticker"], key))
        if doc["won"] != sum(1 for r in doc["rows"] if r["omni_vol"] > r["hl_vol"]) or doc["of"] != len(doc["rows"]):
            bad.append("won / of do not count the rows")
        hist, ho = doc["history"], doc["history_oi"]
        both = [r for r in doc["rows"] if r["hl_vol"]]
        if both and abs(doc["share"] - sum(r["omni_vol"] for r in both) / sum(r["hl_vol"] for r in both)) > 1e-6:
            bad.append("share is not the shared markets' volumes divided")
        if any(len(v) != len(hist["dates"]) for v in [hist["won"], hist["of"]] + list(hist["series"].values()) + list(ho["series"].values())):
            bad.append("a daily series is not as long as dates")
    for b in bad:
        print("FAIL " + b)
    if not bad:
        print("venues: %d pairs at %s, Omni ahead on %d; %d readings since %s" % (doc["of"], doc["as_of"], doc["won"], doc["readings"], doc["first_reading"]))
    return 1 if bad else 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--offline", action="store_true", help="accepted for build.py; this builder reads only the store")
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    if args.check:
        return check()
    doc, why = build()
    if doc is None:
        path = os.path.join(OUT, "venues.json")
        if os.path.exists(path):
            os.remove(path)
        print("venues: not built (%s)" % why)
        return 0
    write(doc)
    print("venues: %d pairs at %s, Omni ahead on %d; %d readings since %s" % (doc["of"], doc["as_of"], doc["won"], doc["readings"], doc["first_reading"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
