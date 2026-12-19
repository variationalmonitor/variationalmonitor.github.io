"""Execution snapshot and historical comparison: execution_compare.json (Execution, ex.venue).
The snapshot shows one observed all-in cost per market, size and venue at markets_latest's UTC
boundary. Only a validated, contemporary quote may contribute a point.
Binance readings join matching slots without changing existing medians, verdicts or funding.
Daily market files retain the original three venues.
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
  binance/YYYYMMDDTHHMMZ.json     optional, validated single-slot aggregates in the schema of cex.py.
                                  No raw books, no funding. Uses the existing historical universe and clock.
  Every line of a reading (snap), market and size is kept: observe() takes one observation per venue from them.

Rows: the Omni markets with at least one sample, listed in the latest table, ranked by its 24-hour volume. Keep up to CAP
in each group (crypto perpetuals, TradFi perpetuals, swaps), counted per venue for TradFi perpetuals. Crypto perpetuals are paired by
symbol (pipeline/capture_panel.py's rule: Hyperliquid's main dex, "k" a thousand units; Lighter by symbol; mark prices
within 2%); TradFi swaps only where venues.json or pipeline/config/compare_pairs.json (same shape, not read by the
collector) carries a reviewed pair, TradFi perpetuals from pipeline/config/hl_pairs.json (Hyperliquid, the highest-volume
verified builder-dex market at the reading) and pipeline/config/lighter_pairs.json (Lighter, same underlying).

Figures, per range (7D to All, ending on the build's day `range_end`: the latest table's day, or the newest reading's when
that is later; `as_of` and `readings.last` keep the newest reading's time and day apart, so a stalled feed empties 7D
instead of filling it with old samples), market and size
  One observation per venue and reading (observe): of a reading's lines (the compare line first, then the exec lines as
  written), for each venue the first on which its cost counts against a usable Omni quote, else the first on which it
  counts at all; Omni's quote from the first line holding a usable one against which a venue counts. Each keeps the Omni
  quote it was paired with. Before spec 50 one line stood for the whole reading (the compare line, else the matched
  exec line) and the venues it missed were dropped (spec 50, B28).
  A venue counts in a sample when its book cost exists and its book was read within window_s (45) of Omni's quote: where
  Omni quoted the size, the capture's own verdict (`matched`, `lighter_matched`, decided on the unrounded times); where it
  did not, the stored gap, rounded to the millisecond, and a stored 45.000 s (which may be a hair past) does not count.
  Omni counts in a sample when it quoted the size with a usable quote (the market pages' two-sided rule: bid at least half
  the ask, pipeline/market/common.py spread_bps) and at least one venue counts.
  omni, hl, lighter     medians over the samples each counts in (bps of mid, round trip, full bid-ask)
  hl_all, lighter_all   with fees: the median of the counted samples' own all-in costs, each its book cost plus two of
                        its own fee reading, verified for the instrument priced (own_fees); null where the fee cannot be
                        stated for the range (the page draws the book cost, "fee not included"). Equal to the venue's
                        median plus hl_fee while the fee holds.
  hl_fee, lighter_fee   two base taker fees in bps at the range's newest counted sample (the rate in force), null where
                        the venue's _all is null
  hl_round              the median of the samples' hl_round_bps over the same counted samples, 0 where the finest book
                        filled (pipeline/capture_hl.py: a coarser view is read only where the finest cannot fill the size;
                        it never understates). The page says `coarser book` on a dot where it is above 0. A venue whose
                        samples carry no rounding (Lighter's books are exact price levels) has no such field.
  cheapest, cheapest_fee   the verdict, fees excluded and included: true where Omni's unrounded median is below every
                        venue's unrounded median lower bound (each counted sample's own cost, with fees its all-in cost,
                        less that sample's own rounding), false where it is not, null where Omni or every venue has no
                        figure. The page counts from these only: a difference the rounding of a coarser book could explain
                        is never Omni's, and two figures that print alike are still told apart (spec 50, B26, B27).
  omni_n, hl_n, lighter_n   the samples behind each median
  The floor: a median (with its fee and rounding) is published only from FLOOR (8) samples, about five hours of readings;
  below it, null, so a market enters the chart and the count at a size only once it has a figure resting on that many
  (one reading agreed with a market's whole-history verdict 92.7% of the time, a day of them 99.0%: spec 46); a venue below
  it takes no part in the verdict.
  funding               mean of each venue's readings over the range (omni, hl, lighter), each from FLOOR readings
                        holding a value; n the readings, <venue>_n the valid count per venue.
  common_n              half-hour slots shared by all displayed venues, for coverage only

The same figures per UTC day for one market, fees added (daily, the market page's cost card): market_cost/<TICKER>.json
for every market page with such a day, and market_cost/index.json listing them. One observation per venue and reading, a
day's figure with fees the median of its samples' own all-in costs, as above. No floor there; the publish switch applies
(it reads the same samples).
"""
import glob
import gzip
import json
import math
import os
import re
import sys
from datetime import date, datetime, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cex  # noqa: E402
from market.classify import sum_group  # noqa: E402
from market.common import MAX_SPREAD_BPS  # noqa: E402  (the market pages' two-sided rule)

CAP = 50
SIZES = ["1k", "100k", "1m"]
WINDOW_S = 45
VENUES = ("hl", "lighter")
GAP = {"hl": "gap_s", "lighter": "lighter_gap_s"}
BOOK = {"hl": "hl_book_bps", "lighter": "lighter_book_bps"}
FEE = {"hl": "hl_fee_side_bps", "lighter": "lighter_fee_side_bps"}
FLAG = {"hl": "matched", "lighter": "lighter_matched"}   # the capture's own verdict: both costs and the unrounded gap in window
# A venue whose capture writes no fee only where its own market list gave one this file has not verified (Lighter:
# pipeline/capture_hl.py lighter_reading, a taker_fee other than zero or unreadable); a list it could not read is written
# as the configured zero, so missing and verified zero are one value in the store until the collector says which.
# Hyperliquid writes no fee where it could not read the market's settings: missing.
UNREAD_IS_CHANGED = {"lighter"}
SPREAD_LIMIT = round(MAX_SPREAD_BPS, 4)   # omni_bps is stored to four decimals
ROUND = {"hl": "hl_round_bps"}      # a venue whose book may be read aggregated: how much that can overstate its cost
FLOOR = 8                           # samples (or funding readings) a published median or mean rests on, at the least
SETTINGS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config", "compare.json")
PUBLISH_VAR = "VM_COMPARE_PUBLISH"  # `on` or `off` for one build (a private preview of the wider set); else the setting
RANGES = [("7D", 7), ("30D", 30), ("90D", 90), ("180D", 180), ("YTD", "ytd"), ("1Y", 365), ("All", None)]
GROUP = {"crypto_majors": "crypto", "other_crypto": "crypto", "unclassified": "crypto", "tradfi_perp": "tradfi_perp",
         "tradfi_swap": "swap"}       # the page's Markets control: crypto is one group
# reviewed pairs beyond venues.json's nine, in its shape (three swaps on 2 Dec 2026); the collector does not read it
PAIRS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config", "compare_pairs.json")
LIGHTER_PAIRS = os.path.join(os.path.dirname(PAIRS), "lighter_pairs.json")


_PAIRS_READ = {}


def _pairs(path, field, default):
    """Read each reviewed list once while its file stands (spec 50, E10)."""
    try:
        st = os.stat(path)
        stamp = (st.st_mtime_ns, st.st_size)
    except OSError:
        return default
    if _PAIRS_READ.get(path, (None,))[0] != stamp:
        try:
            with open(path) as handle:
                pairs = json.load(handle).get(field, default)
        except (OSError, ValueError):
            pairs = default
        _PAIRS_READ[path] = (stamp, pairs)
    return _PAIRS_READ[path][1]


def reviewed(config):
    """venues.json's reviewed markets and compare_pairs.json's, one list."""
    extra = _pairs(PAIRS, "markets", [])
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


def rank(tickers, rows, pairing):
    """The latest table's tickers by volume, keeping up to CAP per group and per venue for TradFi perpetuals."""
    ordered = sorted((tk for tk in tickers if tk in rows), key=lambda tk: (-(rows[tk].get("vol24h") or 0), tk))
    seen, out = {}, []
    for tk in ordered:
        g = group_of(rows[tk])
        pair = pairing.get(tk, {})
        lanes = [(g, v) for v in VENUES if pair.get(v)] if g == "tradfi_perp" else []
        groups = [k for k in lanes or [(g, "hl")] if seen.get(k, 0) < CAP]
        if groups:
            for k in groups:
                seen[k] = seen.get(k, 0) + 1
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
    """({(ticker, size): {snap: [line, ...]}}, {ticker: {snap: funding line}}, {ticker: pairing}, counts). Every line of a
    reading is kept, the compare line first, then the exec lines in the order written (observe takes one observation per
    venue from them); `exec` counts the readings with an exec line and no compare line. compare/ is read only while the
    publish switch is on (`wider`, publish_wider() when None)."""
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
                cost.setdefault((tk, row["size"]), {}).setdefault(snap, []).append(dict(row, day=day, src_store="compare"))
            else:
                continue
            pair = pairing.setdefault(tk, {"hl": row.get("hl"), "lighter": row.get("lighter"), "pair": row.get("pair")})
            for venue in VENUES:
                if not pair[venue] and row.get(venue):
                    pair[venue] = row[venue]
    for path in sorted(glob.glob(os.path.join(store, "exec", "*.jsonl"))):
        day = os.path.basename(path)[:10]
        for row in _lines(path):
            m = by_omni.get(row.get("key"))
            if not m or row.get("size") not in SIZES or not row.get("snap"):
                continue
            tk = m["omni"]
            lines = cost.setdefault((tk, row["size"]), {}).setdefault(row["snap"], [])
            if not any(x["src_store"] == "compare" for x in lines):
                snaps["exec"].add(row["snap"])
            lines.append(dict(row, key=tk, day=day, src_store="exec"))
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
    """The venue's cost counts in this line: it exists and its book was read within the window of Omni's quote. Where Omni
    quoted the size the capture's own verdict decides (FLAG: it compared the unrounded times; spec 50, B40); elsewhere the
    stored gap, rounded to the millisecond, so a stored 45.000 s, which may be a hair past the window, does not count."""
    if row.get(BOOK[venue]) is None:
        return False
    if row.get("omni_bps") is not None and FLAG[venue] in row:
        return bool(row[FLAG[venue]])
    gap = row.get(GAP[venue])
    return gap is not None and abs(gap) < window


def usable(row):
    """Omni quoted the size with a quote the market pages count (pipeline/market/common.py spread_bps: bid at least half
    the ask, so at most MAX_SPREAD_BPS); a wider one has a placeholder bid and is no quote here either (spec 50, B39)."""
    q = row.get("omni_bps")
    return q is not None and q <= SPREAD_LIMIT


def observe(lines, binance=None):
    """One reading's lines (read(): the compare line first, then the exec lines as written) -> one observation per venue:
    {"snap", "day", "omni": Omni's bps or None, "hl": line or None, "lighter": line or None}. A venue's line is the first
    on which its cost counts against a usable Omni quote, else the first on which it counts at all; Omni's quote comes
    from the first line holding a usable one against which a venue counts. Each keeps the Omni quote it was paired with."""
    out = {"snap": lines[0]["snap"], "day": lines[0]["day"]}
    for v in VENUES:
        out[v] = next((r for r in lines if counts(r, v) and usable(r)), None) or next((r for r in lines if counts(r, v)), None)
    om = next((r for r in lines if usable(r) and any(counts(r, v) for v in VENUES)), None)
    out["omni"] = om["omni_bps"] if om else None
    # Use the very same Omni clock selected above. As for existing peer-only costs, the
    # listing's quote clock is usable when that size is unavailable. Never add an Omni sample.
    if binance:
        clock = _utc((om or lines[0]).get("omni_at"))
        if clock and abs((_utc(binance["at"]) - clock).total_seconds()) < WINDOW_S:
            out["binance"] = binance
    return out


def observations(held, binance=None):
    """{snap: [line, ...]} -> [observation], oldest reading first."""
    return [observe(held[snap], binance.get(snap) if binance else None) for snap in sorted(held)]


def fee_rates(config, ticker):
    """Verified per-side rates for a recorded (venue, instrument) in this market."""
    pair = next((m for m in reviewed(config) if m["omni"] == ticker), None)
    lighter_pair = (pair or {}).get("lighter") or {}
    lighter_tradfi = _pairs(LIGHTER_PAIRS, "pairs", {}).get(ticker)
    hl_rates = config["hyperliquid"]["verified_taker_bps"]
    lighter_rates = config["lighter"]["verified_taker_bps"]

    def rates(venue, instrument):
        if not isinstance(instrument, str) or not instrument or any(ch.isspace() for ch in instrument):
            return ()
        if venue == "lighter":
            if pair and (lighter_pair.get("taker_fee_bps") is None or lighter_pair.get("symbol") != instrument):
                return ()
            if lighter_tradfi and lighter_tradfi["symbol"] != instrument:
                return ()
            return lighter_rates
        if pair and (pair.get("taker_fee_bps") is None or pair.get("hl") != instrument):
            return ()
        dex, sep, coin = instrument.partition(":")
        if not sep:
            return hl_rates["core"]
        if not dex or dex == "core" or not coin or ":" in coin:
            return ()
        return hl_rates.get(dex, ())

    return rates


def own_fees(rates, venue, rows):
    """Each sample's own per-side fee in time order, or None if any cannot be verified. For missing Hyperliquid fees,
    take the nearest earlier reading for the same instrument, or its earliest later reading if there is none."""
    if not rows:
        return None
    raw, last = [], {}
    for row in rows:
        instrument, value = row.get(venue), row.get(FEE[venue])
        verified = rates(venue, instrument)
        if not verified or (value is None and venue in UNREAD_IS_CHANGED):
            return None
        if value is not None:
            if type(value) not in (int, float) or not any(abs(value - rate) < 1e-6 for rate in verified):
                return None
            last.setdefault(instrument, value)
        raw.append((instrument, value))
    out = []
    for instrument, value in raw:
        if value is not None:
            last[instrument] = value
        if instrument not in last:
            return None
        out.append(last[instrument])
    return out


def fee(rates, venue, rows):
    """Two taker fees in bps at the newest of `rows` (time order), the rate in force; None where own_fees is None."""
    fees = own_fees(rates, venue, rows)
    return None if fees is None else 2 * fees[-1]


def cell(rates, obs, floor=0):
    """The figures of one market and size over observations (oldest first), each median from `floor` samples, and the
    verdict on the unrounded figures (module text)."""
    out = {}
    omni = [o["omni"] for o in obs if o["omni"] is not None]
    om = median(omni) if len(omni) >= max(floor, 1) else None
    out["omni"], out["omni_n"] = r2(om), len(omni)
    low = {}
    for v in VENUES:
        vr = [o[v] for o in obs if o[v] is not None]
        out[v + "_n"] = len(vr)
        if len(vr) < max(floor, 1):
            out[v], out[v + "_all"], out[v + "_fee"] = None, None, None
            if v in ROUND:
                out[v + "_round"] = None
            continue
        book = [r[BOOK[v]] for r in vr]
        rnd = [(r.get(ROUND[v]) or 0.0) if v in ROUND else 0.0 for r in vr]
        fees = own_fees(rates, v, vr)
        allin = None if fees is None else [b + 2 * f for b, f in zip(book, fees)]
        out[v] = r2(median(book))
        out[v + "_all"] = None if allin is None else r2(median(allin))
        out[v + "_fee"] = None if fees is None else r2(2 * fees[-1])
        if v in ROUND:          # over the same samples as the cost; a sample on the finest book carries 0
            out[v + "_round"] = r2(median(rnd))
        # the lower bound: each sample's own cost less its own rounding; with fees, its all-in cost (the book alone where
        # the fee cannot be stated, as the page draws it)
        low[v] = (median([b - x for b, x in zip(book, rnd)]), median([a - x for a, x in zip(allin or book, rnd)]))
    if om is None or not low:
        out["cheapest"] = out["cheapest_fee"] = None
    else:
        out["cheapest"] = all(om < lo for lo, _ in low.values())
        out["cheapest_fee"] = all(om < lo for _, lo in low.values())
    if floor:
        # A coverage diagnostic only. Medians and verdicts retain their original populations.
        out["common_n"] = (sum(o["omni"] is not None and all(o[v] is not None for v in low) for o in obs)
                           if om is not None and low else None)
    if floor and any("binance" in o for o in obs):
        # Preserve the original medians and verdicts. Split orders belong in Snapshot only.
        samples = [o["binance"] for o in obs if "binance" in o]
        eligible = [p for p in samples if not p["split"]]
        out.update(binance_n=len(eligible), binance_split_n=len(samples) - len(eligible),
                   binance=None, binance_fee=None, binance_all=None, binance_common_n=None,
                   cheapest_binance=None, cheapest_fee_binance=None)
        if len(eligible) >= floor:
            book = median([p["bps"] - 2 * p["fee"] for p in eligible])
            total = median([p["bps"] for p in eligible])
            out.update(binance=r2(book), binance_fee=r2(2 * eligible[-1]["fee"]), binance_all=r2(total))
            if om is not None:
                out["binance_common_n"] = sum(o["omni"] is not None and "binance" in o and not o["binance"]["split"]
                                              and all(o[v] is not None for v in low) for o in obs)
                out["cheapest_binance"] = om < book and all(om < lo for lo, _ in low.values())
                if all(out[v + "_all"] is not None for v in low):
                    out["cheapest_fee_binance"] = om < total and all(om < lo for _, lo in low.values())
    return out


def fund(lines):
    """Each venue's mean funding over the readings that hold one, from FLOOR such readings; n the readings."""
    out = {"n": len(lines)}
    for k, field in (("omni", "omni_funding"), ("hl", "hl_funding"), ("lighter", "lighter_funding")):
        vals = [x[field] for x in lines if is_funding_rate(x.get(field))]
        out[k + "_n"] = len(vals)
        out[k] = r6(sum(vals) / len(vals)) if len(vals) >= FLOOR else None
    shown = [k + "_funding" for k in ("omni", "hl", "lighter") if out[k] is not None]
    out["common_n"] = (sum(all(is_funding_rate(x.get(k)) for k in shown) for x in lines)
                       if out["omni"] is not None and len(shown) > 1 else None)
    return out


def is_funding_rate(value):
    return type(value) in (int, float) and math.isfinite(value)


def start_of(label, span, last):
    if span is None:
        return None
    if span == "ytd":
        return last.replace(month=1, day=1).isoformat()
    return (last - timedelta(days=span - 1)).isoformat()


def range_end(latest, last):
    """The day every range ends on: the build's day (the latest table's, markets_latest.json `as_of`), or the newest
    reading's day `last` when that is later or the table has none. A stalled feed so leaves 7D empty instead of filling
    it with its old samples (spec 50, B30)."""
    try:
        built = date.fromisoformat(str(latest.get("as_of") or "")[:10]).isoformat()
    except ValueError:
        built = None
    return max(d for d in (built, last) if d) if (built or last) else None


def _utc(value):
    """Keep milliseconds for the match test. Stored public timestamps must be UTC."""
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:[.][0-9]{1,6})?Z", value):
        return None
    try:
        return datetime.fromisoformat(value[:-1] + "+00:00")
    except ValueError:
        return None


def _number(value):
    # Do not coerce booleans or untrusted large integers to floats.
    return type(value) is int or (type(value) is float and math.isfinite(value))


def _point(symbol, at, book, fee, rounding=0, gap=0, matched=True):
    """The complete public projection. Never copy a capture, price level, order or response."""
    point = {"symbol": symbol, "at": at, "bps": round(book + 2 * fee, 6), "fee": fee,
             "unit": "USD", "coarse": rounding > 0,
             "gap_s": gap, "matched": matched}
    if rounding:
        point["roundingBps"] = rounding
    return point


def snapshot(config, latest, cost, store=None):
    """Single readings from the latest market boundary, independent of historical median eligibility.

    Prefer the wider simultaneous capture, otherwise the latest exec refresh at this boundary.
    Never mix book levels or fees across observations. The market table can supply a fresh Omni
    quote where the paired capture has none. Its timestamp is whole seconds, so a match at the
    45-second edge requires the collector's own verdict on the exact observation.
    """
    out = {"boundary": None, "asof": None, "venues": ["Omni", "Hyperliquid", "Lighter"], "rows": []}
    boundary = _utc(latest.get("as_of"))
    if not boundary:
        return out
    out["boundary"] = latest["as_of"]
    snap = boundary.strftime("%Y%m%dT%H%MZ")
    peers = cex.read_snapshot(store, snap).get("Binance", {}) if publish_wider() else {}
    has_peer = False
    pairs = {m["omni"]: m for m in reviewed(config)}
    hl_pairs = {m["omni"]: m["hl"] for m in _pairs(os.path.join(os.path.dirname(PAIRS), "hl_pairs.json"), "pairs", [])}
    lt_pairs = _pairs(LIGHTER_PAIRS, "pairs", {})

    def fresh(at, regular=False):
        when = _utc(at)
        # Regular quotes precede the boundary. The comparison can finish just after the boundary.
        return when and -90 <= (when - boundary).total_seconds() <= (0 if regular else 120)

    def verified(ticker, group, venue, symbol):
        if not isinstance(symbol, str) or not symbol:
            return False
        pair = pairs.get(ticker)
        if pair:
            spec = pair if venue == "hl" else pair.get("lighter") or {}
            return spec.get("underlying", {}).get("match") != "proxy" and symbol == spec.get("hl" if venue == "hl" else "symbol")
        if group == "tradfi_perp":
            return symbol in hl_pairs.get(ticker, []) if venue == "hl" else symbol == lt_pairs.get(ticker, {}).get("symbol")
        # Same native units as capture_compare.hl_symbol, including contracts on 1,000 tokens.
        if venue == "hl" and symbol.startswith("k") and symbol[1:2].isupper():
            symbol = "1000" + symbol[1:]
        return group == "crypto" and ticker == symbol + "-PERP"

    for market in latest.get("rows", []):
        ticker, group = market["ticker"], group_of(market)
        kind = sum_group(market.get("group")) if group == "crypto" else market.get("cls")
        if ticker in cex.FX:
            kind = "fx"
        kinds = ("crypto_majors", "other_crypto") if group == "crypto" else ("index", "equity", "etf", "commodity", "fx", "pre_ipo")
        if kind not in kinds:
            continue
        row = {"id": ticker, "group": group, "kind": kind}
        sampled = False
        rates = fee_rates(config, ticker)
        for size in ("100k", "1m"):
            lines = cost.get((ticker, size), {}).get(snap, [])
            same = [r for r in lines if r.get("omni") == ticker]
            sample = next((r for r in same if r.get("src_store") == "compare"), same[-1] if same else {})
            sampled |= bool(sample)
            quote, at = sample.get("omni_bps"), sample.get("omni_at")
            omni = None
            captured = sample.get("omni_status") == "ok" and _number(quote) and 0 < quote <= SPREAD_LIMIT and fresh(at)
            if captured:
                omni = _point(ticker, at, quote, 0)
            else:
                quote, at = market.get("ba" + size + "_bps"), market.get("quote_at")
                if _number(quote) and 0 < quote <= round(MAX_SPREAD_BPS, 2) and fresh(at, regular=True):
                    omni = _point(ticker, at, quote, 0)
            cells = row[size] = [omni, None, None]
            for i, venue in enumerate(VENUES, 1):
                symbol, stamp = sample.get(venue), sample.get(venue + "_at")
                fee, book = sample.get(FEE[venue]), sample.get(BOOK[venue])
                rounding = sample.get(ROUND[venue]) if venue in ROUND else 0
                if (sample.get(venue + "_status") != "ok" or not fresh(stamp) or
                        not verified(ticker, group, venue, symbol) or not _number(fee) or fee not in rates(venue, symbol) or
                        not _number(book) or not 0 < book <= 20000 - 2 * fee or
                        not _number(rounding) or not 0 <= rounding <= 20000):
                    continue
                gap = abs((_utc(stamp) - _utc(at)).total_seconds()) if omni else None
                paired = captured and sample.get(FLAG[venue]) is True
                matched = gap is not None and gap <= WINDOW_S and bool(paired)
                cells[i] = _point(symbol, stamp, book, fee, rounding, gap, matched)
            if peers:
                price = peers.get(ticker, {}).get(size) if cex.agrees(ticker, market.get("group")) else None
                if price:
                    gap = abs((_utc(price["at"]) - _utc(omni["at"])).total_seconds()) if omni else None
                    matched = gap is not None and gap <= (WINDOW_S if captured else WINDOW_S - 1)
                    # Project only the named fields from the validated aggregate.
                    price = dict(price, gap_s=gap, matched=matched)
                    has_peer = sampled = True
                cells.append(price)
        # Use the reviewed comparison universe, plus every swap and any other market
        # quoting $1M. Keep this universe constant when switching between quote sizes.
        if not sampled and group != "swap" and not row["1m"][0]:
            continue
        stamps = [p["at"] for size in ("100k", "1m") for p in row[size] if p]
        if stamps or group == "swap":
            out["rows"].append(row)
        if stamps:
            out["asof"] = max(stamps + ([out["asof"]] if out["asof"] else []), key=_utc)
    if not out["asof"]:
        out["rows"] = []
    if has_peer:
        out["venues"].append("Binance")
    elif peers:
        for row in out["rows"]:
            for size in ("100k", "1m"):
                row[size].pop()
    return out


def _binance_history(store, cost, ranked, latest):
    """Only exact shared readings, read each eligible file once. No historical store migration."""
    result = {}
    through = _utc(latest.get("as_of"))
    if not through or not store or not publish_wider():
        return result
    last = through.strftime("%Y%m%dT%H%MZ")
    files = glob.glob(os.path.join(store, "binance", "*.json"))
    if not files:
        return result
    groups = {m["ticker"]: m.get("group") for m in latest["rows"]}
    eligible = {tk for tk in ranked if cex.agrees(tk, groups[tk])}
    slots = {snap for tk in eligible for size in SIZES for snap in cost.get((tk, size), {}) if snap <= last}
    for path in files:
        snap = os.path.basename(path)[:-5]
        if snap not in slots:
            continue
        for tk, cells in cex.read_snapshot(store, snap).get("Binance", {}).items():
            for size, point in cells.items():
                if point and tk in eligible and snap in cost.get((tk, size), {}):
                    result.setdefault((tk, size), {})[snap] = point
    return result


def build(config, store, latest, samples=None):
    """The document, from the store (or `samples`, what read() returned) and the latest table (markets_latest.json, as
    written)."""
    cost, funding, pairing, n_snaps = samples or read(store, config)
    rows = {r["ticker"]: r for r in latest.get("rows", [])}
    with_data = {tk for (tk, _), s in cost.items() if s} | {tk for tk, s in funding.items() if s}
    ranked = rank(with_data, rows, pairing)
    every = [line for d in cost.values() for lines in d.values() for line in lines]
    days = sorted({s["day"] for s in every} | {f["day"] for d in funding.values() for f in d.values()})
    stamps = [s.get(k) for s in every for k in ("omni_at", "hl_at", "lighter_at") if s.get(k)]
    stamps += [f.get(k) for d in funding.values() for f in d.values() for k in ("omni_at", "hl_at", "lighter_at") if f.get(k)]
    doc = {"as_of": (max(stamps)[:19] + "Z") if stamps else latest.get("as_of"), "window_s": WINDOW_S, "sizes": SIZES,
           "venues": notes(config, ranked, cost), "markets": [], "range": {label: {} for label, _ in RANGES},
           "readings": dict(n_snaps, first=days[0] if days else None, last=days[-1] if days else None),
           "range_end": range_end(latest, days[-1]) if days else None}
    # Snapshot quotes are independent of range selection, sample floors and historical rankings.
    doc["snapshot"] = snapshot(config, latest, cost, store)
    for tk in ranked:
        p = pairing.get(tk, {})
        doc["markets"].append({"key": tk, "name": rows[tk].get("name"), "type": rows[tk].get("type"), "group": group_of(rows[tk]),
                               "vol24h": rows[tk].get("vol24h"),
                               "hl": p.get("hl"), "lighter": p.get("lighter"), "pair": p.get("pair")})
    if not days:
        return doc
    last = date.fromisoformat(doc["range_end"])
    extra = _binance_history(store, cost, ranked, latest)
    obs = {(tk, size): observations(cost.get((tk, size)) or {}, extra.get((tk, size))) for tk in ranked for size in SIZES}
    rates = {tk: fee_rates(config, tk) for tk in ranked}
    for label, span in RANGES:
        start = start_of(label, span, last)
        block = doc["range"][label]
        for tk in ranked:
            m = {}
            for size in SIZES:
                m[size] = cell(rates[tk], [o for o in obs[(tk, size)] if start is None or o["day"] >= start], FLOOR)
            m["funding"] = fund([f for f in (funding.get(tk) or {}).values() if start is None or f["day"] >= start])
            block[tk] = m
    for market in doc["markets"]:
        ticker = market["key"]
        if any(doc["range"]["All"][ticker][size].get("binance") is not None for size in SIZES):
            market["binance"] = cex.instrument(ticker)[2]
    if any("binance" in m for m in doc["markets"]):
        doc["venues"].append({"key": "binance", "label": "Binance",
                              "fee_note": "Regular taker fees per side are 5 bps for crypto and 4 bps for TradFi. USDT except USDC for FX. No conversion or discounts. Split orders excluded."})
    return doc


def daily(config, store, tickers, as_of=None, samples=None):
    """{ticker: market_cost document}: a market's own history of the same figures, one point per UTC day (the market
    page's cost card). For every market with a market page (`tickers`) and at least one day on which another venue's
    book counts at some size:
      dates                   the UTC days on which a venue counts at a size the file carries, ascending
      cost.<size>.omni        Omni's daily median (bps of mid, round trip), over the samples where it quoted and a venue counts
      cost.<size>.<venue>     the venue's daily median of its samples' own all-in costs (book cost plus two of the sample's
                              own taker fee: cell's <venue>_all), on the days the fee can be stated; null on the others
      cost.<size>.<venue>_book  in its place, the book cost alone, for a venue whose fee is verified on no day of the
                              market at that size (a builder dex venues.json has not verified)
      cost.<size>.<venue>_n   observations by venue. The legacy n is their maximum.
    A size is carried when a venue counts at it on some day; a venue column when it has a figure on some day."""
    cost, _, _, _ = samples or read(store, config)
    per = {}
    for (tk, size), held in cost.items():
        if tk in tickers:
            for o in observations(held):
                per.setdefault(tk, {}).setdefault(size, {}).setdefault(o["day"], []).append(o)
    out = {}
    for tk in sorted(per):
        rates = fee_rates(config, tk)
        cells = {size: {day: cell(rates, rows) for day, rows in per[tk][size].items()} for size in SIZES if size in per[tk]}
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
                if any(c.get(v + "_all") is not None for c in at if c.get(v) is not None):
                    cols[v] = [c.get(v + "_all") for c in at]
                else:
                    cols[v + "_book"] = [c.get(v) for c in at]
            for v in ("omni", *VENUES):
                cols[v + "_n"] = [c.get(v + "_n", 0) for c in at]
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


def notes(config, ranked, cost):
    """[{key, label, fee_note}]: the fee each venue's dots carry, in one sentence each."""
    core, dexes, unverified = False, {}, []
    for tk in ranked:
        rows = [r for size in SIZES for snap, lines in sorted((cost.get((tk, size)) or {}).items()) for r in lines
                if r.get("hl_book_bps") is not None]
        rows.sort(key=lambda r: r["snap"])          # the rate in force: the newest reading's
        if not rows:
            continue
        coin = rows[-1].get("hl")
        rate = fee(fee_rates(config, tk), "hl", [r for r in rows if r.get("hl") == coin])
        label = next((m["label"] for m in reviewed(config) if m["omni"] == tk), None)
        name = label or tk.rsplit("-", 1)[0]
        if rate is None:
            unverified.append(name)
        elif ":" not in coin:
            core = True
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
            text = "Lighter Standard charges no taker fee on regular orders."
            if delay:
                text += " Book prices exclude moves during the %d ms order delay." % delay
        out.append({"key": v["key"], "label": v["label"], "fee_note": text})
    return out


def check(config, store, doc, latest):
    """Failures of the written document: its shape, its counts and medians, and equality with a rebuild."""
    errors = []
    for name in ("as_of", "window_s", "sizes", "venues", "markets", "range", "readings", "range_end", "snapshot"):
        if name not in doc:
            errors.append("execution_compare: missing key " + name)
    if errors:
        return errors
    last = (doc.get("readings") or {}).get("last")
    if (doc["range_end"] is None) != (last is None) or (last is not None and doc["range_end"] < last):
        errors.append("execution_compare: range_end %r is not the build's day on or after the newest reading's %r" % (doc["range_end"], last))
    keys = [m["key"] for m in doc["markets"]]
    per = {}
    for m in doc["markets"]:
        per[m.get("group")] = per.get(m.get("group"), 0) + 1
    if len(keys) != len(set(keys)) or any(n > (2 * CAP if g == "tradfi_perp" else CAP) for g, n in per.items()) or not set(per) <= set(GROUP.values()):
        errors.append("execution_compare: market keys repeat, a group exceeds its venue limits or is unknown")
    vols = [m.get("vol24h") or 0 for m in doc["markets"]]
    if vols != sorted(vols, reverse=True):
        errors.append("execution_compare: markets are not ranked by 24-hour volume")
    if sorted(doc["range"]) != sorted(label for label, _ in RANGES):
        errors.append("execution_compare: range keys")
    # A range can price multiple instruments. Check that the fee is a configured rate here and tie it to the
    # newest counted sample via the rebuild below.
    verified = {"hl": [rate for rates in config["hyperliquid"]["verified_taker_bps"].values() for rate in rates],
                "lighter": config["lighter"]["verified_taker_bps"]}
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
                for v in VENUES:
                    f = c.get(v + "_fee")
                    if f is not None and ((c.get(v + "_n") or 0) < FLOOR or not any(abs(f - 2 * r) < 0.005 for r in verified[v])):
                        errors.append("execution_compare %s %s %s: %s fee is not two verified taker fees" % (label, tk, size, v))
                    a = c.get(v + "_all")
                    if (a is None) != (f is None) or (a is not None and (c.get(v) is None or a < 0 or round(a, 2) != a)):
                        errors.append("execution_compare %s %s %s: %s_all must be a non-negative bps figure exactly where its "
                                      "fee is published" % (label, tk, size, v))
                shown = c.get("omni") is not None and any(c.get(v) is not None for v in VENUES)
                for k in ("cheapest", "cheapest_fee"):
                    if c.get(k, "absent") not in ((True, False) if shown else (None,)):
                        errors.append("execution_compare %s %s %s: %s must be true or false exactly where Omni and a venue "
                                      "have a figure" % (label, tk, size, k))
            fu = m.get("funding") or {}
            if any(fu.get(k) is not None and (not is_funding_rate(fu[k]) or abs(fu[k]) > 50) for k in ("omni", "hl", "lighter")):
                errors.append("execution_compare %s %s: invalid funding or funding beyond 5000%% a year" % (label, tk))
    if not errors and build(config, store, latest) != doc:
        errors.append("execution_compare.json differs from a rebuild of the store: run pipeline/build_execution.py")
    return errors
