"""Omni against Hyperliquid and Lighter on every market they share: execution_compare.json (Execution, ex.venue).
Python standard library only. Built by pipeline/build_execution.py, after the market builder (it ranks by the latest
table's 24-hour volume).

Input, from the store
  compare/YYYY-MM-DD.jsonl[.gz]   one reading per line kind, keyed by the Omni ticker (`key`):
      a cost line per market and size ($1K, $100K, $1M): the sample pipeline/capture_hl.py `build_samples` writes
        (omni_bps, omni_at, hl_book_bps, gap_s, lighter_book_bps, lighter_gap_s, the fees per side, ...);
      a funding line per market ("kind": "funding"): omni_funding (a perpetual's last applied rate, a swap's long
        financing as the latest table prints it), hl_funding and lighter_funding, each annualised on 365 days.
    The collector writes it once the repository variable VM_COMPARE is `on`. It is read only while the publish switch
    is on (publish_wider: pipeline/config/compare.json `publish`, off by default; VM_COMPARE_PUBLISH `on` or `off` for
    one build, a private preview), so the owner sees the wider set before the public does. Off, only:
  exec/YYYY-MM-DD.jsonl           the collector's samples of the nine pairs in pipeline/config/venues.json at $100K
                                  and $1M (pipeline/capture_hl.py), mapped to their Omni tickers. No funding.
  One sample per reading (snap), market and size: a compare line where there is one (switch on), else the exec line.

Rows: the Omni markets with at least one sample, listed in the latest table, ranked by its 24-hour volume; at most CAP
in each group the page offers (`group`: crypto perpetuals, TradFi perpetuals, swaps). Crypto perpetuals are paired by
symbol (pipeline/capture_panel.py's rule: Hyperliquid's main dex, "k" a thousand units; Lighter by symbol; mark prices
within 2%); TradFi swaps only where venues.json or pipeline/config/compare_pairs.json (same shape, not read by the
collector) carries a reviewed pair, TradFi perpetuals where
pipeline/config/hl_pairs.json does (Hyperliquid builder-dex markets whose deployer's docs name the same security; of
several, the one with the most 24-hour volume at the reading is priced).

Figures, per range (7D to All, ending on the newest reading's day), market and size
  A venue counts in a sample when its book cost exists and its book was read within window_s (45) of Omni's quote.
  Omni counts in a sample when it quoted the size and at least one venue counts.
  omni, hl, lighter     medians over the samples each counts in (bps of mid, round trip, full bid-ask)
  hl_fee, lighter_fee   two base taker fees in bps (median of the fee readings of the counted samples), null when
                        no sample carries one or one is not a verified rate
  hl_round              the most Hyperliquid's book aggregation can overstate `hl` (bps): the median of the samples'
                        hl_round_bps over the same counted samples, 0 where the finest book filled (pipeline/capture_hl.py:
                        a coarser view is read only where the finest cannot fill the size; it never understates). A venue
                        whose samples carry no rounding (Lighter's books are exact price levels) has no such field. The
                        page counts a market cheapest on Omni only where Omni's cost is below every venue's cost less its
                        rounding, so a difference the rounding could explain is never Omni's.
  omni_n, hl_n, lighter_n   the samples behind each median
  The floor: a median (with its fee and rounding) is published only from FLOOR (8) samples, about five hours of readings;
  below it, null, so a market enters the chart and the count at a size only once it has a figure resting on that many
  (one reading agreed with a market's whole-history verdict 92.7% of the time, a day of them 99.0%: spec 46).
  funding               mean of each venue's readings over the range (omni, hl, lighter), each from FLOOR readings
                        holding a value; n the readings

The same figures per UTC day for one market, fees added (daily, the market page's cost card): market_cost/<TICKER>.json
for every market page with such a day, and market_cost/index.json listing them. No floor there; the publish switch
applies (it reads the same samples).
"""
import glob
import gzip
import json
import os
from datetime import date, timedelta

CAP = 50
SIZES = ["1k", "100k", "1m"]
WINDOW_S = 45
VENUES = ("hl", "lighter")
GAP = {"hl": "gap_s", "lighter": "lighter_gap_s"}
BOOK = {"hl": "hl_book_bps", "lighter": "lighter_book_bps"}
FEE = {"hl": "hl_fee_side_bps", "lighter": "lighter_fee_side_bps"}
ROUND = {"hl": "hl_round_bps"}      # a venue whose book may be read aggregated: how much that can overstate its cost
FLOOR = 8                           # samples (or funding readings) a published median or mean rests on, at the least
SETTINGS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config", "compare.json")
PUBLISH_VAR = "VM_COMPARE_PUBLISH"  # `on` or `off` for one build (a private preview of the wider set); else the setting
RANGES = [("7D", 7), ("30D", 30), ("90D", 90), ("180D", 180), ("YTD", "ytd"), ("1Y", 365), ("All", None)]
GROUP = {"crypto_majors": "crypto", "other_crypto": "crypto", "unclassified": "crypto", "tradfi_perp": "tradfi_perp",
         "tradfi_swap": "swap"}       # the page's Markets control: crypto is one group
# reviewed pairs beyond venues.json's nine, in its shape (three swaps on 2 Dec 2026); the collector does not read it
PAIRS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config", "compare_pairs.json")


def reviewed(config):
    """venues.json's reviewed markets and compare_pairs.json's, one list."""
    try:
        with open(PAIRS) as handle:
            extra = json.load(handle).get("markets", [])
    except (OSError, ValueError):
        extra = []
    return list(config["markets"]) + [m for m in extra if m["omni"] not in {x["omni"] for x in config["markets"]}]


def publish_wider(env=None):
    """Whether the files take the wider set from compare/ (True) or stay on the nine pairs of exec/ (False): the build's
    VM_COMPARE_PUBLISH when it is `on` or `off`, else pipeline/config/compare.json `publish` (off when missing)."""
    value = str((os.environ if env is None else env).get(PUBLISH_VAR, "")).strip().lower()
    if value in ("on", "off"):
        return value == "on"
    try:
        with open(SETTINGS) as handle:
            return json.load(handle).get("publish") == "on"
    except (OSError, ValueError, AttributeError):
        return False


def group_of(row):
    return GROUP.get(row.get("group"), "crypto")


def rank(tickers, rows):
    """The tickers listed in the latest table, by its 24-hour volume, at most CAP in each group."""
    ordered = sorted((tk for tk in tickers if tk in rows), key=lambda tk: (-(rows[tk].get("vol24h") or 0), tk))
    seen, out = {}, []
    for tk in ordered:
        g = group_of(rows[tk])
        if seen.get(g, 0) < CAP:
            seen[g] = seen.get(g, 0) + 1
            out.append(tk)
    return out


def _lines(path):
    opener = gzip.open if path.endswith(".gz") else open
    with opener(path, "rt") as handle:
        for line in handle:
            if line.strip():
                try:
                    yield json.loads(line)
                except ValueError:
                    continue


def read(store, config, wider=None):
    """({(ticker, size): {snap: sample}}, {ticker: {snap: funding line}}, {ticker: pairing}, counts). compare/ is read only
    while the publish switch is on (`wider`, publish_wider() when None)."""
    by_omni = {m["key"]: m for m in config["markets"]}
    cost, funding, pairing, snaps = {}, {}, {}, {"compare": set(), "exec": set()}
    wider = publish_wider() if wider is None else wider
    for path in sorted(glob.glob(os.path.join(store, "compare", "*.jsonl*"))) if wider else []:
        day = os.path.basename(path)[:10]
        for row in _lines(path):
            tk, snap = row.get("key"), row.get("snap")
            if not tk or not snap:
                continue
            snaps["compare"].add(snap)
            if row.get("kind") == "funding":
                funding.setdefault(tk, {})[snap] = dict(row, day=day)
            elif row.get("size") in SIZES:
                cost.setdefault((tk, row["size"]), {})[snap] = dict(row, day=day)
                pairing.setdefault(tk, {"hl": row.get("hl"), "lighter": row.get("lighter"), "pair": row.get("pair")})
    for path in sorted(glob.glob(os.path.join(store, "exec", "*.jsonl"))):
        day = os.path.basename(path)[:10]
        for row in _lines(path):
            m = by_omni.get(row.get("key"))
            if not m or row.get("size") not in SIZES or not row.get("snap"):
                continue
            tk = m["omni"]
            held = cost.setdefault((tk, row["size"]), {})
            if row["snap"] in held and held[row["snap"]].get("src_store") != "exec":
                continue           # the compare reading of the same snapshot wins
            prev = held.get(row["snap"])
            if prev is None or (row.get("matched") and not prev.get("matched")):
                held[row["snap"]] = dict(row, key=tk, day=day, src_store="exec")
                snaps["exec"].add(row["snap"])
            pairing.setdefault(tk, {"hl": m["hl"], "lighter": (m.get("lighter") or {}).get("symbol"), "pair": "venues.json"})
    return cost, funding, pairing, {k: len(v) for k, v in snaps.items()}


def median(values):
    s = sorted(values)
    h = len(s) // 2
    return None if not s else s[h] if len(s) % 2 else (s[h - 1] + s[h]) / 2


def r2(v):
    return None if v is None else round(v + 0.0, 2)


def r6(v):
    return None if v is None else round(v + 0.0, 6)


def counts(row, venue, window=WINDOW_S):
    """The venue's cost counts in this sample: it exists and its book is within the window of Omni's quote."""
    gap = row.get(GAP[venue])
    return row.get(BOOK[venue]) is not None and gap is not None and abs(gap) <= window


def spec(config, ticker, coin=None):
    """Fee settings for one market: a reviewed pair (venues.json, compare_pairs.json); else by the Hyperliquid market
    priced (`coin`): a validator-operated perpetual at the base rate, a builder dex whose rates venues.json has verified
    (the documented formula on the dex's live settings, checked against them), or no fee for any other dex. Lighter: the
    Standard account."""
    for m in reviewed(config):
        if m["omni"] == ticker:
            return {"hl": m.get("taker_fee_bps"), "hl_rates": config["hyperliquid"]["verified_taker_bps"][m["hl_dex"] or "core"],
                    "lighter": (m.get("lighter") or {}).get("taker_fee_bps"), "lighter_rates": config["lighter"]["verified_taker_bps"]}
    rates = config["hyperliquid"]["verified_taker_bps"]
    dex = coin.split(":", 1)[0] if coin and ":" in coin else None
    hl, hl_rates = ((config["hyperliquid"]["base_taker_bps"], rates["core"]) if dex is None
                    else ("formula", rates[dex]) if dex in rates else (None, []))
    return {"hl": hl, "hl_rates": hl_rates, "lighter": config["lighter"]["taker_fee_bps"], "lighter_rates": config["lighter"]["verified_taker_bps"]}


def fee(sp, venue, rows):
    """Two taker fees in bps: the median of the fee readings the counted samples carry, or None when none carries one
    or any reading is not a verified rate. A sample that priced the book without reading the fee (two of each swap's
    first twelve, 11 Nov 2026) does not withhold the fee the others carry: until 4 Dec 2026 it did, so every range
    reaching back to that day drew the swaps on Hyperliquid without their fee and the Fees control changed nothing."""
    if sp[venue] is None:
        return None
    fees = [f for f in (row.get(FEE[venue]) for row in rows) if f is not None]
    if not fees or any(not any(abs(f - r) < 1e-6 for r in sp[venue + "_rates"]) for f in fees):
        return None
    return 2 * median(fees)


def cell(sp, rows):
    out = {}
    venue_rows = {v: [r for r in rows if counts(r, v)] for v in VENUES}
    omni = [r["omni_bps"] for r in rows if r.get("omni_bps") is not None and any(counts(r, v) for v in VENUES)]
    out["omni"], out["omni_n"] = r2(median(omni)), len(omni)
    for v in VENUES:
        vr = venue_rows[v]
        out[v] = r2(median([r[BOOK[v]] for r in vr]))
        out[v + "_fee"] = r2(fee(sp, v, vr)) if vr else None
        out[v + "_n"] = len(vr)
        if v in ROUND:          # over the same samples as the cost; a sample on the finest book carries 0
            out[v + "_round"] = r2(median([r.get(ROUND[v]) or 0.0 for r in vr])) if vr else None
    return out


def fund(lines):
    """Each venue's mean funding over the readings that hold one, from FLOOR such readings; n the readings."""
    out = {"n": len(lines)}
    for k, field in (("omni", "omni_funding"), ("hl", "hl_funding"), ("lighter", "lighter_funding")):
        vals = [x[field] for x in lines if x.get(field) is not None]
        out[k] = r6(sum(vals) / len(vals)) if len(vals) >= FLOOR else None
    return out


def floored(c):
    """A range cell with every median that rests on fewer than FLOOR samples taken out (with its fee and rounding): below
    the floor a figure is absent, so the market is drawn and counted at that size only from enough samples."""
    out = dict(c)
    if (out.get("omni_n") or 0) < FLOOR:
        out["omni"] = None
    for v in VENUES:
        if (out.get(v + "_n") or 0) < FLOOR:
            out[v], out[v + "_fee"] = None, None
            if v in ROUND:
                out[v + "_round"] = None
    return out


def start_of(label, span, last):
    if span is None:
        return None
    if span == "ytd":
        return last.replace(month=1, day=1).isoformat()
    return (last - timedelta(days=span - 1)).isoformat()


def build(config, store, latest, samples=None):
    """The document, from the store (or `samples`, what read() returned) and the latest table (markets_latest.json, as
    written)."""
    cost, funding, pairing, n_snaps = samples or read(store, config)
    rows = {r["ticker"]: r for r in latest.get("rows", [])}
    with_data = {tk for (tk, _), s in cost.items() if s} | {tk for tk, s in funding.items() if s}
    ranked = rank(with_data, rows)
    days = sorted({s["day"] for d in cost.values() for s in d.values()} | {f["day"] for d in funding.values() for f in d.values()})
    stamps = [s.get(k) for d in cost.values() for s in d.values() for k in ("omni_at", "hl_at", "lighter_at") if s.get(k)]
    stamps += [f.get(k) for d in funding.values() for f in d.values() for k in ("omni_at", "hl_at", "lighter_at") if f.get(k)]
    doc = {"as_of": (max(stamps)[:19] + "Z") if stamps else latest.get("as_of"), "window_s": WINDOW_S, "sizes": SIZES,
           "venues": notes(config, ranked, cost, pairing), "markets": [], "range": {label: {} for label, _ in RANGES},
           "readings": dict(n_snaps, first=days[0] if days else None, last=days[-1] if days else None)}
    for tk in ranked:
        p = pairing.get(tk, {})
        doc["markets"].append({"key": tk, "name": rows[tk].get("name"), "type": rows[tk].get("type"), "group": group_of(rows[tk]),
                               "vol24h": rows[tk].get("vol24h"),
                               "hl": p.get("hl"), "lighter": p.get("lighter"), "pair": p.get("pair")})
    if not days:
        return doc
    last = date.fromisoformat(days[-1])
    for label, span in RANGES:
        start = start_of(label, span, last)
        block = doc["range"][label]
        for tk in ranked:
            sp = spec(config, tk, pairing.get(tk, {}).get("hl"))
            m = {}
            for size in SIZES:
                rs = [s for s in (cost.get((tk, size)) or {}).values() if start is None or s["day"] >= start]
                m[size] = floored(cell(sp, rs))
            m["funding"] = fund([f for f in (funding.get(tk) or {}).values() if start is None or f["day"] >= start])
            block[tk] = m
    return doc


def daily(config, store, tickers, as_of=None, samples=None):
    """{ticker: market_cost document}: a market's own history of the same figures, one point per UTC day (the market
    page's cost card). For every market with a market page (`tickers`) and at least one day on which another venue's
    book counts at some size:
      dates                   the UTC days on which a venue counts at a size the file carries, ascending
      cost.<size>.omni        Omni's daily median (bps of mid, round trip), over the samples where it quoted and a venue counts
      cost.<size>.<venue>     the venue's daily median book cost plus its two base taker fees (cell's <venue>_fee), on the
                              days that fee is verified; null on the others
      cost.<size>.<venue>_book  in its place, the book cost alone, for a venue whose fee is verified on no day of the
                              market at that size (a builder dex venues.json has not verified)
      cost.<size>.n           the samples behind the day: the most any of Omni and the venues counts in
    A size is carried when a venue counts at it on some day; a venue column when it has a figure on some day."""
    cost, _, pairing, _ = samples or read(store, config)
    per = {}
    for (tk, size), held in cost.items():
        if tk in tickers:
            for s in held.values():
                per.setdefault(tk, {}).setdefault(size, {}).setdefault(s["day"], []).append(s)
    out = {}
    for tk in sorted(per):
        sp = spec(config, tk, pairing.get(tk, {}).get("hl"))
        cells = {size: {day: cell(sp, rows) for day, rows in per[tk][size].items()} for size in SIZES if size in per[tk]}
        cells = {size: by for size, by in cells.items() if any(c[v + "_n"] for c in by.values() for v in VENUES)}
        days = sorted({day for by in cells.values() for day, c in by.items() if any(c[v + "_n"] for v in VENUES)})
        if not days:
            continue
        block = {}
        for size in SIZES:
            if size not in cells:
                continue
            at = [cells[size].get(day) or {} for day in days]
            cols = {"omni": [c.get("omni") for c in at]}
            for v in VENUES:
                if not any(c.get(v) is not None for c in at):
                    continue
                if any(c.get(v + "_fee") is not None for c in at if c.get(v) is not None):
                    cols[v] = [r2(c[v] + c[v + "_fee"]) if c.get(v) is not None and c.get(v + "_fee") is not None else None for c in at]
                else:
                    cols[v + "_book"] = [c.get(v) for c in at]
            cols["n"] = [max([c.get("omni_n") or 0] + [c.get(v + "_n") or 0 for v in VENUES]) for c in at]
            block[size] = cols
        out[tk] = {"as_of": as_of, "ticker": tk, "window_s": WINDOW_S, "dates": days,
                   "venues": [{"key": v["key"], "label": v["label"]} for v in config["venues"]], "cost": block}
    return out


def check_daily(config, store, docs, index, tickers, as_of=None):
    """Failures of the written market_cost files: their shape, and equality with a rebuild of the store."""
    errors = []
    for tk, doc in docs.items():
        n = len(doc.get("dates") or [])
        if not n or doc.get("dates") != sorted(set(doc["dates"])):
            errors.append("market_cost/%s: dates missing, repeated or out of order" % tk)
        for size, cols in (doc.get("cost") or {}).items():
            if size not in SIZES or any(len(v) != n for v in cols.values()):
                errors.append("market_cost/%s %s: a size outside %s or a column not the length of dates" % (tk, size, SIZES))
                continue
            for k, vals in cols.items():
                if k != "n" and any(v is not None and (v < 0 or round(v, 2) != v) for v in vals):
                    errors.append("market_cost/%s %s %s: not a non-negative bps figure" % (tk, size, k))
            if any(v and not cols.get("n", [0] * n)[i] for k, vals in cols.items() if k != "n" for i, v in enumerate(vals)):
                errors.append("market_cost/%s %s: a figure on a day without samples" % (tk, size))
    if index.get("tickers") != sorted(docs):
        errors.append("market_cost/index.json does not list the market_cost files")
    if not errors and daily(config, store, tickers, as_of) != docs:
        errors.append("market_cost/ differs from a rebuild of the store: run pipeline/build_execution.py")
    return errors


def notes(config, ranked, cost, pairing):
    """[{key, label, fee_note}]: the fee each venue's dots carry, in one sentence each."""
    core, dexes, unverified = False, {}, []
    for tk in ranked:
        rows = [r for size in SIZES for r in (cost.get((tk, size)) or {}).values() if r.get("hl_book_bps") is not None]
        if not rows:
            continue
        coin = pairing.get(tk, {}).get("hl") or ""
        if ":" not in coin:
            core = True
            continue
        rate = fee(spec(config, tk, coin), "hl", rows)
        label = next((m["label"] for m in reviewed(config) if m["omni"] == tk), None)
        name = label or tk.rsplit("-", 1)[0]
        if rate is None:
            unverified.append(name)
        else:
            dexes.setdefault(coin.split(":")[0], {}).setdefault(rate / 2, []).append(name)
    names = lambda xs: ", ".join(xs[:6]) + (" and %d more" % (len(xs) - 6) if len(xs) > 6 else "")
    parts = ["%g bps on validator-operated perpetuals" % config["hyperliquid"]["base_taker_bps"]] if core else []
    for dex, by_rate in sorted(dexes.items()):
        venue = "trade[XYZ]" if dex == "xyz" else dex
        parts.append("on %s %s" % (venue, " and ".join("%g bps (%s)" % (r, names(sorted(xs))) for r, xs in sorted(by_rate.items()))))
    if unverified:
        parts.append("not verified (%s)" % names(sorted(unverified)))
    out = []
    for v in config["venues"]:
        if v["key"] == "hl":
            text = ("Hyperliquid base-tier taker fee per side: %s; volume, staking and referral discounts not applied." % "; ".join(parts)
                    if parts else "Hyperliquid taker fee not verified.")
        else:
            delay = (config.get("lighter") or {}).get("taker_latency_ms")
            text = ("Lighter Standard account, the default: no maker or taker fee on regular orders%s; opt-in Premium accounts pay a "
                    "taker fee%s and are not shown." % (", taker orders delayed %d ms" % delay if delay else "", " for a shorter delay" if delay else ""))
        out.append({"key": v["key"], "label": v["label"], "fee_note": text})
    return out


def check(config, store, doc, latest):
    """Failures of the written document: its shape, its counts and medians, and equality with a rebuild."""
    errors = []
    for name in ("as_of", "window_s", "sizes", "venues", "markets", "range", "readings"):
        if name not in doc:
            errors.append("execution_compare: missing key " + name)
    if errors:
        return errors
    keys = [m["key"] for m in doc["markets"]]
    per = {}
    for m in doc["markets"]:
        per[m.get("group")] = per.get(m.get("group"), 0) + 1
    if len(keys) != len(set(keys)) or any(n > CAP for n in per.values()) or not set(per) <= set(GROUP.values()):
        errors.append("execution_compare: market keys repeat, a group exceeds %d or is unknown" % CAP)
    vols = [m.get("vol24h") or 0 for m in doc["markets"]]
    if vols != sorted(vols, reverse=True):
        errors.append("execution_compare: markets are not ranked by 24-hour volume")
    if sorted(doc["range"]) != sorted(label for label, _ in RANGES):
        errors.append("execution_compare: range keys")
    for label, block in doc["range"].items():
        for tk, m in block.items():
            for size in SIZES:
                c = m.get(size) or {}
                for k in ("omni", "hl", "lighter"):
                    n, v = c.get(k + "_n"), c.get(k)
                    if not isinstance(n, int) or (n < FLOOR) != (v is None):
                        errors.append("execution_compare %s %s %s: %s must be null exactly where its count is below %d" % (label, tk, size, k, FLOOR))
                    if v is not None and (v < 0 or round(v, 2) != v):
                        errors.append("execution_compare %s %s %s: %s is not a non-negative bps figure" % (label, tk, size, k))
                for k in ROUND:
                    n, v = c.get(k + "_n"), c.get(k + "_round")
                    if ((n or 0) < FLOOR) != (v is None) or (v is not None and (v < 0 or round(v, 2) != v)):
                        errors.append("execution_compare %s %s %s: %s_round must be a non-negative bps figure exactly where "
                                      "its count reaches %d" % (label, tk, size, k, FLOOR))
                coin = next((m.get("hl") for m in doc["markets"] if m["key"] == tk), None)
                for v in VENUES:
                    f = c.get(v + "_fee")
                    if f is not None and ((c.get(v + "_n") or 0) < FLOOR or not any(abs(f - 2 * r) < 0.005 for r in spec(config, tk, coin)[v + "_rates"])):
                        errors.append("execution_compare %s %s %s: %s fee is not two verified taker fees" % (label, tk, size, v))
            fu = m.get("funding") or {}
            if any(fu.get(k) is not None and abs(fu[k]) > 50 for k in ("omni", "hl", "lighter")):
                errors.append("execution_compare %s %s: funding beyond 5000%% a year" % (label, tk))
    if not errors and build(config, store, latest) != doc:
        errors.append("execution_compare.json differs from a rebuild of the store: run pipeline/build_execution.py")
    return errors
