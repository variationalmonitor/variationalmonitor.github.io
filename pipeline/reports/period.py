"""period.json: the reporting period in progress on Overview, as its card draws it.

Built every run by the reports builder, after spreads_daily.json, from two files it has already written:
  financials.json     the report periods: the latest one is the previous period, and the period in progress follows it
  spreads_daily.json  implied gross revenue per UTC day (Protocol Treasury inflow / the treasury share in force)

Convention (as branch `next` settled it, pipeline/reports/home.py): a report period's days are start + 1 to end
(reports/spreads.py period_days). Over the 17 periods ending 17 Apr to 27 Nov 2026 the daily sums land a median 1.07%
from the reported figure this way, against 1.78% for start to end - 1. So day 1 of the period in progress is the day
after the latest report's end date, and it runs PERIOD_DAYS days, to the date the next report is due.

  current     start (the latest report's end), end (start + 14 days), days (its 14 dates), cumulative (implied gross
              revenue summed over its complete UTC days, in order, stopping at the first day without a figure),
              complete_days and to_date (the last cumulative figure; null before the first complete day)
  previous    the latest reported period: start, end, days and cumulative, as above, over all its days
  comparison  day (complete days so far), previous_at_day (the previous period's cumulative figure at that day) and
              change (to_date / previous_at_day - 1, four places); null before the first complete day

A complete day is a date of spreads_daily.json before the UTC day of its as_of. Money is summed in integer cents. No
projection, no forecast, no score against a report: the card draws the two periods and the one comparison.
"""
from __future__ import annotations

from datetime import date, timedelta

from .spreads import period_days
from .util import iso_z, parse_time

PERIOD_DAYS = 14
PLACES = 4
KEYS = ["as_of", "days", "current", "previous", "comparison"]


def _cents(x) -> int:
    return int(round(x * 100))


def _usd(c: int) -> float:
    return round(c / 100.0, 2)


def complete_days(spreads_daily: dict) -> dict:
    """{date: implied gross revenue} of the complete UTC days (before the as_of day) that have a figure."""
    cut = spreads_daily["as_of"][:10]
    return {d: v for d, v in zip(spreads_daily["dates"], spreads_daily["implied"]) if d < cut and v is not None}


def cumulative(by_day: dict, days: list) -> list:
    """The running sum over `days` in order, while each day has a figure (stops at the first day without one)."""
    out, run = [], 0
    for d in days:
        if d not in by_day:
            break
        run += _cents(by_day[d])
        out.append(_usd(run))
    return out


def build(fin: dict, spreads_daily: dict) -> dict:
    periods = fin["periods"]
    if not periods:
        raise ValueError("period: financials.json has no periods")
    last = periods[-1]
    by_day = complete_days(spreads_daily)
    start = last["end"]
    end = (date.fromisoformat(start) + timedelta(days=PERIOD_DAYS)).isoformat()
    days = period_days(start, end)
    cur = cumulative(by_day, days)
    prev_days = period_days(last["start"], last["end"])
    prev = cumulative(by_day, prev_days)
    k = len(cur)
    to_date = cur[-1] if k else None
    base = prev[min(k, len(prev)) - 1] if k and prev else None
    comparison = None
    if k:
        comparison = {"day": k, "previous_at_day": base,
                      "change": round(to_date / base - 1, PLACES) if base is not None and base > 0 else None}
    as_of = max(parse_time(fin["as_of"]), parse_time(spreads_daily["as_of"]))
    return {
        "as_of": iso_z(as_of),
        "days": PERIOD_DAYS,
        "current": {"start": start, "end": end, "days": days, "cumulative": cur, "complete_days": k, "to_date": to_date},
        "previous": {"start": last["start"], "end": last["end"], "days": prev_days, "cumulative": prev},
        "comparison": comparison,
    }


def check(doc: dict, fin: dict, spreads_daily: dict) -> list[str]:
    """Schema, the ties to financials.json and spreads_daily.json, and equality with a rebuild (empty = pass)."""
    if not isinstance(doc, dict) or list(doc) != KEYS:
        return ["period.json missing or malformed"]
    errors = []
    cur, prev, last = doc["current"], doc["previous"], fin["periods"][-1]
    if cur["start"] != last["end"] or (prev["start"], prev["end"]) != (last["start"], last["end"]):
        errors.append("period: the current period does not follow the latest report period (%s to %s)" % (last["start"], last["end"]))
    if len(cur["days"]) != PERIOD_DAYS or cur["days"][0] <= cur["start"]:
        errors.append("period: the current period's days are not the %d days after %s" % (PERIOD_DAYS, cur["start"]))
    for name, block in (("current", cur), ("previous", prev)):
        if len(block["cumulative"]) > len(block["days"]):
            errors.append("period: %s cumulative series is longer than its days" % name)
    if cur["complete_days"] != len(cur["cumulative"]) or cur["to_date"] != (cur["cumulative"][-1] if cur["cumulative"] else None):
        errors.append("period: to_date or complete_days does not follow from the cumulative series")
    if doc != build(fin, spreads_daily):
        errors.append("period.json differs from a rebuild from financials.json and spreads_daily.json")
    return errors
