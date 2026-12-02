"""The Markets page's later cards: markets listed and removed, and volume to open interest. Built from the days with
per-market rows (history.per_market_days) and the scopes' own bands; integer cents throughout, rounded once on the way
out.

  flow.json      per calendar month from May 2026: markets first and last in the daily market data, and the median
                 volume a month's new markets traded in their first 30 days
  turnover       a key of every markets_scope block (scope.build), added here
"""
from datetime import timedelta

from .common import r2, r4, to_date, usd

WINDOW = 7
FLOW_FROM = "2026-05"
FIRST_DAYS = 30
MILLION_C = 100000000            # $1,000,000 in cents
TURNOVER_FROM_C = MILLION_C      # a turnover line begins once the band's seven-day average open interest reaches this


def flow_json(rows_days, latest_tickers, as_of):
    """flow.json, shape `monthly`. Per calendar month from FLOW_FROM: markets whose first row in the daily market data
    falls in it (listed), markets absent from the latest reading whose last row falls in it (removed), and the median
    volume (USD) the month's new markets traded over their first FIRST_DAYS days, for months whose new markets all
    have that many days."""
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
    listed = [sum(1 for tk, d in first.items() if d[:7] == mo) for mo in months]
    removed = [sum(1 for tk, d in last.items() if d[:7] == mo and tk not in latest_tickers) for mo in months]
    med = []
    for mo in months:
        new = [tk for tk, d in first.items() if d[:7] == mo]
        vols = []
        for tk in new:
            span = [(to_date(first[tk]) + timedelta(days=k)).isoformat() for k in range(FIRST_DAYS)]
            if span[-1] > end:
                vols = None
                break
            vols.append(sum(rows_days[x]["rows"][tk]["vol_c"] for x in span if x in rows_days and tk in rows_days[x]["rows"]))
        if not vols:
            med.append(None)
            continue
        vols.sort()
        k = len(vols) // 2
        med.append(usd(vols[k] if len(vols) % 2 else (vols[k - 1] + vols[k]) // 2))
    return {"as_of": as_of, "monthly": {"months": months, "listed": listed, "removed": removed, "first30_median": med}}


def add_scope_series(block, band_keys):
    """turnover in one markets_scope block: per band of the scope's volume card (not the `all_crypto` fill-in), volume
    summed over the trailing seven days over one-sided open interest summed over the same days, when every day has
    both; two decimals. A band's line begins on the first day its seven-day average
    open interest reaches $1M (TURNOVER_FROM_C): a launch week's ratios of 10 and more would flatten the rest."""
    dates = block["dates"]
    at = {d: i for i, d in enumerate(dates)}
    turn = {}
    for b in band_keys:
        if b == "all_crypto":
            continue
        vb, ob = block["volume"]["bands"].get(b), block["oi"]["bands"].get(b)
        if vb is None or ob is None:
            continue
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
        turn[b] = out
    block["turnover"] = turn
