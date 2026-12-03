"""runrate.json: the run-rate strip at the top of Overview, exactly as it prints.

Built every run, after var.json, from files already built in this run:
  financials.json   the latest two-week period: volume, gross revenue (spreads paid), net profit and Protocol Treasury
                    inflow, each times 26 (the statement's "Latest x 26"); gross revenue per dollar of volume, the net
                    profit margin and the treasury's share of gross revenue of that period; the running totals
  accounts.json     accounts that traded in the last 30 days (traded_30d on its latest day); accounts funded
  var.json          the Polymarket-implied FDV and FDV to gross revenue
  volume_daily.json cumulative volume on its latest day

Each stage but FDV carries its change against the same measure 12 weeks earlier: the period six before the latest
(84 days at two weeks a period), and for accounts the 30-day count 84 days before the latest day. `spark` is the
stage's own series: the last eight periods times 26, the 30-day count over the last 90 days, the FDV's daily history
from the start of those eight periods. `all_time` is what the four all-time tiles print, for the strip's second
variant. Nothing on the page computes a figure.
"""
from __future__ import annotations

from datetime import date, timedelta

from .util import iso_z, money, parse_time

PER_YEAR = 26               # two-week periods a year (financials.PERIODS_PER_YEAR)
SPARK_PERIODS = 8
CHANGE_PERIODS = 6          # 12 weeks back
CHANGE_DAYS = 84
ACCOUNTS_SPARK_DAYS = 90
STAGES = ["accounts", "volume", "gross_revenue", "net_profit", "treasury", "fdv"]
FIELDS = {"volume": "volume", "gross_revenue": "spreads_paid", "net_profit": "net_profit", "treasury": "treasury_inflow"}
CUMULATIVE = {"gross_revenue": "spreads_paid", "net_profit": "net_profit"}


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


def _period_stage(periods, key, cumulative):
    field = FIELDS[key]
    last = periods[-1]
    base = periods[-1 - CHANGE_PERIODS] if len(periods) > CHANGE_PERIODS else None
    times = lambda p: money(p[field] * PER_YEAR) if p is not None and p.get(field) is not None else None
    value, prior = times(last), times(base)
    spark = periods[-SPARK_PERIODS:]
    out = {
        "value": value,
        "end": last["end"],
        "base": prior,
        "base_end": base["end"] if base is not None else None,
        "change": change(value, prior),
        "spark": {"dates": [p["end"] for p in spark], "values": [times(p) for p in spark]},
    }
    if key in CUMULATIVE:
        out["all_time"] = cumulative[CUMULATIVE[key]][-1]
    return out


def build(fin: dict, var: dict, accounts: dict, volume_daily: dict) -> dict:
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
        "all_time": sum(v for v in accounts["first_funded"] if v is not None),
    }

    for key in ("volume", "gross_revenue", "net_profit", "treasury"):
        stages[key] = _period_stage(periods, key, fin["cumulative"])
    vi = _last(volume_daily["dates"], volume_daily["cumulative"])
    stages["volume"]["all_time"] = volume_daily["cumulative"][vi] if vi >= 0 else None
    stages["volume"]["all_time_date"] = volume_daily["dates"][vi] if vi >= 0 else None

    # the market's price: Polymarket's implied median, and its daily history since the first sparkline period began
    since = periods[-SPARK_PERIODS:][0]["start"]
    hist = var["history"]
    kept = [k for k, d in enumerate(hist["dates"]) if d >= since and hist["fdv"][k] is not None]
    stages["fdv"] = {
        "value": var["fdv"],
        "date": hist["dates"][kept[-1]] if kept else None,
        "spark": {"dates": [hist["dates"][k] for k in kept], "values": [hist["fdv"][k] for k in kept]},
    }

    as_of = max(parse_time(x["as_of"]) for x in (fin, var, accounts, volume_daily))
    return {
        "as_of": iso_z(as_of),
        "period": {"start": last["start"], "end": last["end"]},
        "per_year": PER_YEAR,
        "stages": stages,
        # the rate between two stages, printed between them: gross revenue per dollar of volume (bps), the net profit
        # margin and the treasury's share of gross revenue of the latest period, and FDV to gross revenue (times)
        "rates": {
            "per_dollar": last["spreads_bps"],
            "margin": last["net_profit_margin"],
            "treasury_share": last["treasury_share"],
            "fdv_revenue": var["fdv_revenue"],
        },
    }


def check(rr: dict, fin: dict, var: dict, accounts: dict, volume_daily: dict) -> list[str]:
    """Schema, the ties to the statement and var.json, and equality with a rebuild (empty = pass)."""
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
    if s["fdv"]["value"] != var["fdv"] or rr["rates"]["fdv_revenue"] != var["fdv_revenue"]:
        errors.append("runrate: FDV or FDV to gross revenue differs from var.json")
    if s["accounts"]["value"] != accounts["traded_30d"][_last(accounts["dates"], accounts["traded_30d"])]:
        errors.append("runrate: accounts is not accounts.json's latest traded_30d")
    for key in STAGES[:-1]:
        st = s[key]
        if st["change"] != change(st["value"], st["base"]):
            errors.append("runrate: %s change does not follow from its value and base" % key)
        sp = st["spark"]
        if len(sp["dates"]) != len(sp["values"]) or not sp["values"] or sp["values"][-1] != st["value"]:
            errors.append("runrate: %s sparkline misaligned or not ending on the figure" % key)
    if rr != build(fin, var, accounts, volume_daily):
        errors.append("runrate.json differs from a rebuild from financials.json, var.json, accounts.json and volume_daily.json")
    return errors
