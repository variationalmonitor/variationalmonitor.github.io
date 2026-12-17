"""The Markets page's later cards: markets listed and removed, and volume to open interest. Built from the days with
per-market rows (history.per_market_days) and the scopes' own bands; integer cents throughout, rounded once on the way
out.

  flow.json      per calendar month from May 2026: markets first and last in the daily market data, with the markets
                 themselves and those days (the drill-down panel lists them), and the median volume a month's new
                 markets traded in their first 30 days
  turnover       a key of every markets_scope block (scope.build), added here
"""
from datetime import timedelta

from .common import r2, r4, to_date, usd

WINDOW = 7
FLOW_FROM = "2026-05"
FIRST_DAYS = 30
MILLION_C = 100000000            # $1,000,000 in cents
TURNOVER_FROM_C = MILLION_C      # a turnover line begins once the band's seven-day average open interest reaches this
CRYPTO_PARTS = ("all_crypto", "crypto_majors", "other_crypto")   # a group scope's crypto bands: one line, `crypto`


def flow_json(rows_days, latest_tickers, as_of):
    """flow.json, shape `monthly`. Per calendar month from FLOW_FROM: markets whose first row in the daily market data
    falls in it (listed), markets absent from the latest reading whose last row falls in it (removed), and the median
    volume (USD) the month's new markets traded over their first FIRST_DAYS days, for months whose new markets all
    have that many days. listed_markets and removed_markets name them per month as [ticker, first or last day], in the
    order of that day, then the ticker."""
    first, last = {}, {}
    for d in sorted(rows_days):
        for tk in rows_days[d]["rows"]:
            first.setdefault(tk, d)
            last[tk] = d
    end = max(rows_days) if rows_days else None
    months = []
    if end:
        y, m = int(FLOW_FROM[:4]), int(FLOW_FROM[5:])
        while "%04d-%02d" % (y, m) <= end[:7]:
            months.append("%04d-%02d" % (y, m))
            y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    listed_m = [sorted([[tk, d] for tk, d in first.items() if d[:7] == mo], key=lambda x: (x[1], x[0])) for mo in months]
    removed_m = [sorted([[tk, d] for tk, d in last.items() if d[:7] == mo and tk not in latest_tickers], key=lambda x: (x[1], x[0]))
                 for mo in months]
    listed = [len(x) for x in listed_m]
    removed = [len(x) for x in removed_m]
    # Per listing, compare launch week with the next 23 days. Only complete
    # calendar windows are published. An observed day without the contract
    # contributes no volume, a missing day's file invalidates the window.
    launch = {}
    med = []
    for tickers in listed_m:
        vols = []
        for tk, start in tickers:
            span = [(to_date(start) + timedelta(days=k)).isoformat() for k in range(FIRST_DAYS)]
            daily = [rows_days[d]["rows"].get(tk, {}).get("vol_c", 0) if d in rows_days else None for d in span]
            week = sum(daily[:7]) if None not in daily[:7] else None
            month = sum(daily) if None not in daily else None
            launch[tk] = [usd(v) if v is not None else None for v in (week, month)]
            vols.append(month)
        if not vols or None in vols:
            med.append(None)
            continue
        vols.sort()
        k = len(vols) // 2
        med.append(usd(vols[k] if len(vols) % 2 else (vols[k - 1] + vols[k]) // 2))
    return {"as_of": as_of, "monthly": {"months": months, "listed": listed, "removed": removed, "first30_median": med, "launch_volume": launch,
                                        "listed_markets": listed_m, "removed_markets": removed_m}}


def crypto_band(bands):
    """The page's one Crypto band from a group scope's crypto bands (CRYPTO_PARTS: `all_crypto` on the days before the
    first TradFi listing whose crypto is not split, crypto majors and other crypto on the others): per day the sum of
    those that hold a value, None where none does. None when the scope has no crypto band."""
    parts = [bands[k] for k in CRYPTO_PARTS if bands.get(k) is not None]
    if not parts:
        return None
    out = []
    for vals in zip(*parts):
        held = [int(round(x * 100)) for x in vals if x is not None]
        out.append(usd(sum(held)) if held else None)
    return out


def add_scope_series(block, band_keys):
    """turnover in one markets_scope block: per band of the scope's volume card, volume summed over the trailing seven
    days over one-sided open interest summed over the same days, when every day has both; two decimals. The crypto
    bands make one line, `crypto` (crypto_band), as the page draws them. A band's line begins on the first day its
    seven-day average open interest reaches $1M (TURNOVER_FROM_C): a launch week's ratios of 10 and more would flatten
    the rest."""
    dates = block["dates"]
    at = {d: i for i, d in enumerate(dates)}

    def line(vb, ob):
        out, begun = [], False
        for d in dates:
            win = [(to_date(d) - timedelta(days=k)).isoformat() for k in range(WINDOW)]
            idx = [at.get(x) for x in win]
            if any(i is None or vb[i] is None or ob[i] is None for i in idx):
                out.append(None)
                continue
            v = sum(int(round(vb[i] * 100)) for i in idx)
            o = sum(int(round(ob[i] * 100)) for i in idx)
            begun = begun or o >= WINDOW * TURNOVER_FROM_C
            out.append(r2(v / float(o)) if begun and o > 0 else None)
        return out

    turn = {}
    vbands, obands = block["volume"]["bands"], block["oi"]["bands"]
    if any(b in CRYPTO_PARTS for b in band_keys):
        vb, ob = crypto_band(vbands), crypto_band(obands)
        if vb is not None and ob is not None:
            turn["crypto"] = line(vb, ob)
    for b in band_keys:
        if b in CRYPTO_PARTS:
            continue
        vb, ob = vbands.get(b), obands.get(b)
        if vb is None or ob is None:
            continue
        turn[b] = line(vb, ob)
    block["turnover"] = turn
