"""spreads_daily.json and the on-chain view of each report period.

Input: site/data/treasury.json from the on-chain package ({as_of, dates, inflow, …}:
USDC the Protocol Treasury received per UTC day). A report period's days are
start + 1 … end, the convention of the on-chain builder's residual table.

Implied spreads paid for a day = that day's treasury inflow ÷ the treasury share
in force that day. The share is never a constant: it is the `treasury_share`
of the report period whose days contain the date (reported Protocol Treasury
inflow ÷ reported spreads paid, 4 decimals).

How a change of share is dated: the reports state a share only per two-week
period, so a new share applies to every day of the first period that reports
it (from that period's start + 1), unless the change is dated in SHARE_CHANGES.
In a period that holds a dated change, the days before it take the share of the
period before and the days from it the share of the period after. Days after the
newest report use the newest period's share until the next report covers them;
if that report states a different share, those days are recomputed with it.

25 Mar 2026. Variational's post 293 (25 Mar 2026, 01:24 UTC) ends loss refunds
and sends what they received to the Protocol Treasury, "doubling the percentage
of revenue contributed to the treasury". The reports state 10% for the periods
ending 6 and 20 Mar, a mixed 16.9% for the one ending 3 Apr and 20% from then on.
On chain, treasury inflow per dollar of volume steps from 0.19 bps on 24 Mar to
0.38 bps on 25 Mar and stays there, and the last loss refund is paid on 24 Mar.
Split there, the period ending 3 Apr implies 1,559,577 against 1,556,120 reported
(+0.22%). One 16.9% on every day would give 1,571,953 (+1.0%) and put 41% too
little on 21 to 24 Mar and 18% too much on each later day.

The series starts on 21 Feb 2026, the first day of the first period that reports
gross revenue as spreads paid (the update of 6 Mar 2026). Earlier updates state
revenue under another definition.
"""
from __future__ import annotations

from datetime import timedelta
from pathlib import Path

from .util import money, parse_date, read_json_or_none

SERIES_START = "2026-02-21"
# a change of treasury share inside a report period: date -> source (see above)
SHARE_CHANGES = {"2026-03-25": "https://t.me/variational_io/293"}
TOLERANCE = 0.05            # implied daily sum against reported spreads paid, per period


def load_treasury(site_data: Path):
    """({date: inflow} over complete UTC days, as_of) or (None, reason)."""
    doc = read_json_or_none(site_data / "treasury.json")
    if not isinstance(doc, dict):
        return None, "treasury.json missing"
    if doc.get("fixture") is True:
        return None, "treasury.json is a frontend fixture"
    dates, inflow, as_of = doc.get("dates"), doc.get("inflow"), doc.get("as_of")
    if not isinstance(dates, list) or not isinstance(inflow, list) or len(dates) != len(inflow) or not isinstance(as_of, str):
        return None, "treasury.json has no daily inflow series"
    days = {}
    for d, v in zip(dates, inflow):
        if d == as_of[:10]:                 # the day of as_of is still in progress
            continue
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            days[d] = v
    return days, as_of


def period_days(start: str, end: str) -> list[str]:
    """The UTC days of a report period: start + 1 … end."""
    a, b = parse_date(start), parse_date(end)
    return [(a + timedelta(days=i)).isoformat() for i in range(1, (b - a).days + 1)]


def period_inflow(days: dict | None, start: str, end: str):
    """On-chain treasury inflow over the period's days; None unless every day is covered."""
    if days is None:
        return None
    wanted = period_days(start, end)
    if not wanted or any(d not in days for d in wanted):
        return None
    return money(sum(days[d] for d in wanted))


def shares_in_force(periods: list[dict]) -> dict:
    """{date: treasury share} over every day of every report period (see the module's notes)."""
    share_of = {}
    for i, p in enumerate(periods):
        days = period_days(p["start"], p["end"])
        change = next((c for c in sorted(SHARE_CHANGES) if c in days), None)
        if change is not None and not 0 < i < len(periods) - 1:
            raise ValueError("share change %s needs a report period on each side of %s to %s" % (change, p["start"], p["end"]))
        for d in days:
            if change is None:
                share_of[d] = p["treasury_share"]
            else:
                share_of[d] = periods[i - 1]["treasury_share"] if d < change else periods[i + 1]["treasury_share"]
    return share_of


def build(fin: dict, site_data: Path):
    """Returns (spreads_daily.json object, validation rows). Raises ValueError without a treasury series.

    A validation row is (start, end, reported spreads paid, implied sum, difference as a fraction),
    for every report period whose days all lie on or after SERIES_START.
    """
    days, as_of = load_treasury(site_data)
    if days is None:
        raise ValueError(as_of)
    periods = fin["periods"]
    share_of = shares_in_force(periods)
    latest_end, latest_share = periods[-1]["end"], periods[-1]["treasury_share"]
    dates, implied, share = [], [], []
    for d in sorted(days):
        if d < SERIES_START:
            continue
        s = share_of.get(d, latest_share if d > latest_end else None)
        if not s:
            raise ValueError("no treasury share for %s" % d)
        dates.append(d)
        implied.append(money(days[d] / s))
        share.append(s)
    if not dates:
        raise ValueError("treasury.json has no day on or after %s" % SERIES_START)
    for a, b in zip(dates, dates[1:]):
        if (parse_date(b) - parse_date(a)).days != 1:
            raise ValueError("treasury.json skips from %s to %s" % (a, b))
    doc = {"as_of": as_of, "dates": dates, "implied": implied, "share": share}
    return doc, validation(doc, fin)


def validation(doc: dict, fin: dict) -> list[tuple]:
    by_day = dict(zip(doc["dates"], doc["implied"]))
    rows = []
    for p in fin["periods"]:
        wanted = period_days(p["start"], p["end"])
        if wanted[0] < SERIES_START or any(d not in by_day for d in wanted):
            continue
        total = money(sum(by_day[d] for d in wanted))
        rows.append((p["start"], p["end"], p["spreads_paid"], total, round(total / p["spreads_paid"] - 1, 4)))
    return rows


CHECK_COLUMNS = ["start", "end", "reported", "daily_sum", "difference"]


def reconciliation(doc: dict, fin: dict) -> dict:
    """revenue_check.json, a file the page does not read: for every closed report period whose days the daily series
    covers, the daily figures added up from the day after the previous report's end (its start + 1) through its end,
    against the gross revenue it reports. Overview's Gross revenue draws the daily figure (the owner, 4 Dec 2026); this
    is how the backend verifies it, period by period (ci/report_alert.py warns and alerts on it, never blocking)."""
    return {"as_of": doc["as_of"], "columns": CHECK_COLUMNS, "rows": [list(r) for r in validation(doc, fin)]}


def check(doc: dict, fin: dict, site_data: Path) -> list[str]:
    errors = []
    if not isinstance(doc, dict) or list(doc.keys()) != ["as_of", "dates", "implied", "share"]:
        return ["spreads_daily.json missing or malformed"]
    n = len(doc["dates"])
    if not n or len(doc["implied"]) != n or len(doc["share"]) != n:
        return ["spreads_daily: arrays differ in length"]
    if doc["dates"][0] < SERIES_START:
        errors.append("spreads_daily: starts before %s" % SERIES_START)
    if any(v is None or v < 0 for v in doc["implied"]) or any(not s or not 0 < s <= 1 for s in doc["share"]):
        errors.append("spreads_daily: implied must be non-negative and share a fraction")
    try:
        want, rows = build(fin, site_data)
    except ValueError as exc:
        return errors + ["spreads_daily: %s" % exc]
    if want != doc:
        errors.append("spreads_daily.json differs from a rebuild from treasury.json and financials.json")
    rows = validation(doc, fin)
    if not rows:
        errors.append("spreads_daily: no report period is covered, nothing validates the series")
    for start, end, reported, total, diff in rows:
        if abs(diff) > TOLERANCE:
            errors.append("spreads_daily: %s to %s implied %s against reported %s (%+.2f%%, tolerance %.0f%%)"
                          % (start, end, total, reported, diff * 100, TOLERANCE * 100))
    return errors


def table(rows: list[tuple]) -> str:
    lines = ["  %-10s  %-10s  %14s  %16s  %7s" % ("start", "end", "reported", "implied daily sum", "diff")]
    for start, end, reported, total, diff in rows:
        lines.append("  %-10s  %-10s  %14s  %16s  %+6.2f%%" % (start, end, "{:,}".format(reported), "{:,.2f}".format(total), diff * 100))
    if rows:
        rep, imp = sum(r[2] for r in rows), sum(r[3] for r in rows)
        lines.append("  %-10s  %-10s  %14s  %16s  %+6.2f%%" % ("all", "%d periods" % len(rows), "{:,}".format(rep), "{:,.2f}".format(imp), (imp / rep - 1) * 100))
    return "\n".join(lines)
