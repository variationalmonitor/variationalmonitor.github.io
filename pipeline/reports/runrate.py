"""runrate.json: the run-rate strip at the top of Overview, exactly as it prints.

Built every run, after financials.json, from files already built in this run:
  financials.json   the latest two-week period: volume, gross revenue (spreads paid), net profit and Protocol Treasury
                    inflow, each times 26 (the statement's "Latest x 26"); gross revenue per dollar of volume, the net
                    profit margin and the treasury's share of gross revenue of that period
  accounts.json     accounts that traded in the last 30 days (traded_30d on its latest day)

Five stages, each with its change against the same measure 12 weeks earlier: the period six before the latest (84 days
at two weeks a period), and for accounts the 30-day count 84 days before the latest day. `spark` is the stage's own
series: the last eight periods times 26, the 30-day count over the last 90 days. No valuation (owner, 3 Dec 2026), and
no all-time figure: the four Overview tiles print those. Nothing on the page computes a figure.
"""
from __future__ import annotations

from datetime import date, timedelta

from .util import iso_z, money, parse_time

PER_YEAR = 26               # two-week periods a year (financials.PERIODS_PER_YEAR)
SPARK_PERIODS = 8
CHANGE_PERIODS = 6          # 12 weeks back
CHANGE_DAYS = 84
ACCOUNTS_SPARK_DAYS = 90
STAGES = ["accounts", "volume", "gross_revenue", "net_profit", "treasury"]
FIELDS = {"volume": "volume", "gross_revenue": "spreads_paid", "net_profit": "net_profit", "treasury": "treasury_inflow"}


def change(value, base):
    """value / base - 1, four places; None when either is missing or the base is not positive."""
    if value is None or base is None or base <= 0:
        return None
    return round(value / base - 1, 4)


def _day(s: str) -> date:
    return date.fromisoformat(s[:10])


def _at(dates, values, day):
    """The value on `day` (an ISO date), or None."""
    try:
        return values[dates.index(day)]
    except ValueError:
        return None


def _last(dates, values):
    for i in range(len(values) - 1, -1, -1):
        if values[i] is not None:
            return i
    return -1


def _period_stage(periods, key):
    field = FIELDS[key]
    last = periods[-1]
    base = periods[-1 - CHANGE_PERIODS] if len(periods) > CHANGE_PERIODS else None
    times = lambda p: money(p[field] * PER_YEAR) if p is not None and p.get(field) is not None else None
    value, prior = times(last), times(base)
    spark = periods[-SPARK_PERIODS:]
    return {
        "value": value,
        "end": last["end"],
        "base": prior,
        "base_end": base["end"] if base is not None else None,
        "change": change(value, prior),
        "spark": {"dates": [p["end"] for p in spark], "values": [times(p) for p in spark]},
    }


def build(fin: dict, accounts: dict) -> dict:
    periods = fin["periods"]
    if not periods:
        raise ValueError("runrate: financials.json has no periods")
    last = periods[-1]
    stages = {}

    # accounts that traded: the 30-day count on the latest day that has one, against 84 days before
    ad, a30 = accounts["dates"], accounts["traded_30d"]
    i = _last(ad, a30)
    if i < 0:
        raise ValueError("runrate: accounts.json has no traded_30d")
    day = ad[i]
    back = (_day(day) - timedelta(days=CHANGE_DAYS)).isoformat()
    first = (_day(day) - timedelta(days=ACCOUNTS_SPARK_DAYS - 1)).isoformat()
    window = [k for k, d in enumerate(ad[:i + 1]) if d >= first]
    stages["accounts"] = {
        "value": a30[i], "date": day,
        "base": _at(ad, a30, back), "base_date": back,
        "change": change(a30[i], _at(ad, a30, back)),
        "spark": {"dates": [ad[k] for k in window], "values": [a30[k] for k in window]},
    }

    for key in ("volume", "gross_revenue", "net_profit", "treasury"):
        stages[key] = _period_stage(periods, key)

    as_of = max(parse_time(x["as_of"]) for x in (fin, accounts))
    return {
        "as_of": iso_z(as_of),
        "period": {"start": last["start"], "end": last["end"]},
        "per_year": PER_YEAR,
        "stages": stages,
        # the rate between two stages, printed between them: gross revenue per dollar of volume (bps), the net profit
        # margin and the treasury's share of gross revenue of the latest period
        "rates": {
            "per_dollar": last["spreads_bps"],
            "margin": last["net_profit_margin"],
            "treasury_share": last["treasury_share"],
        },
    }


def check(rr: dict, fin: dict, accounts: dict) -> list[str]:
    """Schema, the ties to the statement and accounts.json, and equality with a rebuild (empty = pass)."""
    if not isinstance(rr, dict) or sorted(rr) != ["as_of", "per_year", "period", "rates", "stages"]:
        return ["runrate.json missing or malformed"]
    errors = []
    if sorted(rr["stages"]) != sorted(STAGES):
        errors.append("runrate: stages are %s" % sorted(rr["stages"]))
        return errors
    ann, last, s = fin["annualised"], fin["periods"][-1], rr["stages"]
    for key in ("gross_revenue", "net_profit", "treasury"):
        if s[key]["value"] != ann[FIELDS[key]]:
            errors.append("runrate: %s %r is not financials.json's annualised %r" % (key, s[key]["value"], ann[FIELDS[key]]))
    if last["volume"] is not None and s["volume"]["value"] != money(last["volume"] * PER_YEAR):
        errors.append("runrate: volume is not the latest period's volume times 26")
    if s["accounts"]["value"] != accounts["traded_30d"][_last(accounts["dates"], accounts["traded_30d"])]:
        errors.append("runrate: accounts is not accounts.json's latest traded_30d")
    if sorted(rr["rates"]) != ["margin", "per_dollar", "treasury_share"]:
        errors.append("runrate: rates are %s" % sorted(rr["rates"]))
    for key in STAGES:
        st = s[key]
        if st["change"] != change(st["value"], st["base"]):
            errors.append("runrate: %s change does not follow from its value and base" % key)
        sp = st["spark"]
        if len(sp["dates"]) != len(sp["values"]) or not sp["values"] or sp["values"][-1] != st["value"]:
            errors.append("runrate: %s sparkline misaligned or not ending on the figure" % key)
    if rr != build(fin, accounts):
        errors.append("runrate.json differs from a rebuild from financials.json and accounts.json")
    return errors
