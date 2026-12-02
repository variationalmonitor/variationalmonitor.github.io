"""The Markets page's later cards: young markets' share of volume, weekend volume, markets listed and removed, breadth
and volume to open interest. Built from the days with per-market rows (history.per_market_days) and the files already
written; integer cents throughout, rounded once on the way out.

  young.json     share of volume traded in markets listed within the previous 90 days, trailing seven days
  weekend.json   per complete Monday-to-Sunday UTC week, over the trailing four: weekend average daily volume over weekdays'
  flow.json      per calendar month from May 2026: markets first and last in the daily market data, and the median
                 volume a month's new markets traded in their first 30 days
  breadth, turnover   keys of every markets_scope block (scope.build), added here
"""
from datetime import timedelta

from .common import iso, r2, r4, to_date, usd

COMPLETE_FROM = "2026-04-03"     # sources/variational.COMPLETE_FROM: from this day every listed market has a row every day
AGE_DAYS = 90
WINDOW = 7
WEEKS = 4                        # weekend.json: trailing complete weeks per point
FLOW_FROM = "2026-05"
FIRST_DAYS = 30
MILLION_C = 100000000            # $1,000,000 in cents
TURNOVER_FROM_C = MILLION_C      # a turnover line begins once the band's seven-day average open interest reaches this
DAILY_SOURCES = ("omni", "variational")    # volume_daily sources that are true daily figures


def listing_dates(rows_days, cfg_listings, latest_listed):
    """{ticker: date}: the earliest of classification.json's listing date, the latest table's and the first day the
    market has a row. A first row is an upper bound (a market appears once it trades), so it corrects a date that
    only an archived snapshot gave."""
    first = {}
    for d in sorted(rows_days):
        for tk in rows_days[d]["rows"]:
            first.setdefault(tk, d)
    out = {}
    for tk, d in first.items():
        stored = ((cfg_listings.get(tk) or {}).get("listed") or {}).get("date")
        cands = [d] + [x for x in (stored, latest_listed.get(tk)) if x]
        out[tk] = min(cands)
    return out


def young_json(rows_days, listed, as_of):
    """young.json. A market is young on a day within AGE_DAYS from its listing date. Ages are known for every market
    from COMPLETE_FROM + AGE_DAYS (a market listed before COMPLETE_FROM is old by then); the share over the trailing
    seven days starts once all seven are on or after that day and have per-market rows."""
    start = (to_date(COMPLETE_FROM) + timedelta(days=AGE_DAYS)).isoformat()
    daily = {}
    for d in sorted(rows_days):
        if d < start:
            continue
        y = t = 0
        for tk, r in rows_days[d]["rows"].items():
            t += r["vol_c"]
            age = (to_date(d) - to_date(listed[tk])).days
            if 0 <= age < AGE_DAYS:
                y += r["vol_c"]
        daily[d] = (y, t)
    dates, share = [], []
    for d in sorted(daily):
        win = [(to_date(d) - timedelta(days=k)).isoformat() for k in range(WINDOW)]
        if not all(x in daily for x in win):
            continue
        y = sum(daily[x][0] for x in win)
        t = sum(daily[x][1] for x in win)
        dates.append(d)
        share.append(r4(y / float(t)) if t > 0 else None)
    return {"as_of": as_of, "start": start, "dates": dates, "share_7d": share}


def weekend_json(vj, first_tradfi, as_of):
    """weekend.json, shape `periods`. One point per complete Monday-to-Sunday UTC week, over the trailing WEEKS complete
    weeks ending with it (all 28 days daily figures, not a report's two-week average): average daily volume on their
    eight weekend days over the average on their twenty weekdays, for crypto (majors plus other crypto; the whole total
    before the first TradFi listing) and TradFi perpetuals (once all WEEKS weeks begin on or after the first TradFi
    listing). `start` and `end` are the point's own week; `from` the Monday the trailing weeks begin. Null where a
    day lacks the figure."""
    src = {d: vj["sources"][s] for d, s in zip(vj["dates"], vj["src"])}
    crypto = dict(zip(vj["dates"], vj["split"]["crypto"]))
    tfp = dict(zip(vj["dates"], vj["group"]["tradfi_perp"]))
    days = sorted(vj["dates"])
    periods = []
    if not days:
        return {"as_of": as_of, "periods": periods}
    d = to_date(days[0])
    d += timedelta(days=(7 - d.weekday()) % 7)          # the first Monday
    last = to_date(days[-1])
    while d + timedelta(days=7 * WEEKS - 1) <= last:
        span = [(d + timedelta(days=k)).isoformat() for k in range(7 * WEEKS)]
        if all(src.get(x) in DAILY_SOURCES for x in span):
            def ratio(col, ok=True):
                vals = [col.get(x) for x in span]
                if not ok or any(v is None for v in vals):
                    return None
                cents_ = [int(round(v * 100)) for v in vals]
                wk = sum(c for k, c in enumerate(cents_) if k % 7 < 5) / (5.0 * WEEKS)
                we = sum(c for k, c in enumerate(cents_) if k % 7 >= 5) / (2.0 * WEEKS)
                return r4(we / wk) if wk > 0 else None
            periods.append({"start": span[-7], "end": span[-1], "from": span[0], "crypto": ratio(crypto),
                            "tradfi_perp": ratio(tfp, bool(first_tradfi) and span[0] >= first_tradfi)})
        d += timedelta(days=7)
    return {"as_of": as_of, "periods": periods}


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


def add_scope_series(block, rows_days, members, band_keys):
    """breadth and turnover in one markets_scope block.

    breadth: markets in the scope with more than $1M of volume on a UTC day, averaged over the trailing seven days
    (every one of them with per-market rows), one decimal. turnover: per band of the scope's volume card (not the
    `all_crypto` fill-in), volume summed over the trailing seven days over one-sided open interest summed over the
    same days, when every day has both; two decimals. A band's line begins on the first day its seven-day average
    open interest reaches $1M (TURNOVER_FROM_C): a launch week's ratios of 10 and more would flatten the rest."""
    dates = block["dates"]
    at = {d: i for i, d in enumerate(dates)}
    # counted on every day with rows, so a scope's first week counts the days before its first market as zero
    count = {d: sum(1 for r in rows_days[d]["rows"].values() if r["sgroup"] in members and r["vol_c"] > MILLION_C)
             for d in rows_days}
    breadth = []
    for d in dates:
        win = [(to_date(d) - timedelta(days=k)).isoformat() for k in range(WINDOW)]
        breadth.append(round(sum(count[x] for x in win) / float(WINDOW), 1) if all(x in count for x in win) else None)
    block["breadth"] = breadth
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
