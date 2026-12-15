"""Publish wallet counts and price complete wallet-age weeks at each day's Treasury share."""
from collections import Counter, defaultdict
from datetime import date, timedelta
from decimal import Decimal
from pathlib import Path

from . import spreads
from .util import read_json_or_none

WEEKLY = "weekly-trader-retention"
RETENTION = "first-trade-retention"
REVENUE = "first-trade-revenue"
FILES = (WEEKLY, RETENTION, REVENUE)
FIRST = date(2026, 1, 24)
RATE_NOTE = {"start": FIRST.isoformat(), "end": "2026-02-20", "share": 0.1,
             "method": "assumed_continuity", "source_url": "https://t.me/variational_io/266"}


def require(ok, reason):
    if not ok:
        raise ValueError("trader cohort " + reason)


def day(value):
    result = date.fromisoformat(value)
    require(result.isoformat() == value, "date must be YYYY-MM-DD")
    return result


def count(value):
    return type(value) is int and value >= 0


def stamp(close):
    return (close + timedelta(days=1)).isoformat() + "T00:00:00Z"


def build(source: Path, fin, close_day):
    weekly, cohorts, ledger = [read_json_or_none(source / (name + ".json"))
                               for name in (WEEKLY, RETENTION, "first-trade-pulls")]
    close = day(close_day)
    require(weekly and cohorts and ledger, "archive inputs missing")
    require(cohorts["as_of"] == ledger["as_of"] == close_day and
            cohorts["first_reliable"] == ledger["first_reliable"] == FIRST.isoformat(), "archive close mismatch")
    sunday = close - timedelta(days=(close.weekday() + 1) % 7)
    require(weekly["as_of"] == sunday.isoformat(), "weekly series missing latest complete Sunday")
    rows = []
    start = FIRST + timedelta(days=(-FIRST.weekday()) % 7 + 7)
    for item in weekly["rows"]:
        p, n, r = (item[k] for k in ("prior", "current", "returned"))
        end = start + timedelta(days=6)
        require(item["week"] == start.isoformat() and item["through"] == end.isoformat() and end <= sunday
                and all(count(v) for v in (p, n, r)) and r <= min(p, n)
                and (not rows or rows[-1]["current"] == p), "invalid weekly interval or counts")
        share = r / p if p else None
        require(item["share"] == share, "invalid weekly share")
        rows.append(dict(week=start.isoformat(), through=end.isoformat(), prior=p, current=n, returned=r, share=share))
        start += timedelta(days=7)
    require(rows and rows[-1]["through"] == weekly["as_of"], "incomplete weekly history")
    periods = fin["periods"]
    rates = spreads.shares_in_force(periods)
    starts = defaultdict(dict)
    for stamp_day, number in ledger["first_trade_counts"]:
        d = day(stamp_day)
        by_day = starts[stamp_day[:7]]
        require(FIRST <= d <= close and count(number) and number and d not in by_day, "invalid first-trade count")
        by_day[d] = number

    amounts = defaultdict(Decimal)
    prev = None
    for dated, month, age, micro in ledger["pulls"]:
        key = (dated, month, age)
        d = day(dated)
        require(month in starts and type(age) is int and age > 0 and count(micro) and
                (prev is None or prev < key) and FIRST < d <= close, "invalid dated spread")
        require(min(starts[month]) + timedelta(days=(age-1)*7+1) <= d <=
                max(starts[month]) + timedelta(days=age*7), "spread outside wallet-age week")
        rate = (RATE_NOTE["share"] if dated < spreads.SERIES_START else
                rates.get(dated, periods[-1]["treasury_share"] if dated > periods[-1]["end"] else None))
        require(rate is not None and 0 < rate <= 1, "missing valid daily Treasury share")
        amounts[month, age] += Decimal(micro) / Decimal(str(rate))
        prev = key

    counts, revenue = [], []
    require([r["month"] for r in cohorts["cohorts"]] == sorted(starts), "missing first-trade months")
    ages = (close - FIRST).days // 7
    for row in cohorts["cohorts"]:
        month = row["month"]
        dated = sorted(starts[month].items(), reverse=True)
        size = sum(n for _, n in dated)
        require(count(row["size"]) and row["size"] == size and len(row["returned"]) == len(row["eligible"]) == ages,
                "invalid cohort dimensions")
        eligible = size
        values, flags = [], []
        for age, (n, expected) in enumerate(zip(row["returned"], row["eligible"]), 1):
            cutoff = close - timedelta(days=age * 7)
            while dated and dated[0][0] > cutoff:
                eligible -= dated.pop(0)[1]
            require(count(expected) and eligible == expected and
                    ((count(n) and n <= eligible) if eligible else n is None or (count(n) and n == 0)),
                    "invalid eligible or returning count")
            amount = amounts.pop((month, age), Decimal(0))
            require(bool(amount) == bool(n), "spread and returning traders disagree")
            values.append(float((amount / 1000000).quantize(Decimal("0.01"))) if eligible else None)
            flags.append(bool(eligible and dated[-1][0] + timedelta(days=(age - 1)*7 + 1) < day(spreads.SERIES_START)))
        counts.append(dict(month=month, size=size, eligible=row["eligible"], returned=row["returned"]))
        money_row = dict(month=month, revenue=values)
        if any(flags):
            money_row["estimated"] = flags
        revenue.append(money_row)
    require(not amounts, "spread outside published cohorts")
    return {
        WEEKLY: dict(as_of=stamp(sunday), through=weekly["as_of"], rows=rows),
        RETENTION: dict(as_of=stamp(close), through=close_day, first_reliable=FIRST.isoformat(), cohorts=counts),
        REVENUE: dict(as_of=stamp(close), through=close_day, coverage_start=FIRST.isoformat(),
                      historical_rate=RATE_NOTE, cohorts=revenue),
    }


def check_public(name, doc, *, require_days=False):
    """These three public files carry only dated aggregate counts and amounts."""
    close = day(doc["through"])
    require(doc["as_of"] == stamp(close), "public timestamp does not match its close")
    common = {"through", "as_of"}
    if name == WEEKLY:
        require(set(doc) == common | {"rows"}, "unexpected weekly fields")
        for row in doc["rows"]:
            require(set(row) == {"week", "through", "prior", "current", "returned", "share"}
                    and day(row["through"]) == day(row["week"]) + timedelta(days=6)
                    and all(count(row[k]) for k in ("prior", "returned", "current"))
                    and row["returned"] <= min(row["current"], row["prior"])
                    and (row["share"] == row["returned"] / row["prior"] if row["prior"] else row["share"] is None),
                    "invalid public weekly row")
        return
    retention = name == RETENTION
    require(set(doc) == common | ({"first_reliable", "cohorts"} if retention else
                                 {"coverage_start", "historical_rate", "cohorts"}), "unexpected cohort fields")
    require(doc["first_reliable" if retention else "coverage_start"] == FIRST.isoformat(), "unexpected coverage start")
    if not retention:
        require(doc["historical_rate"] == RATE_NOTE, "unexpected rate metadata")
    for row in doc["cohorts"]:
        day(row["month"] + "-01")
        if retention:
            fields = {"month", "size", "returned", "eligible"}
            if require_days or "days" in row:
                fields.add("days")
                days = row.get("days")
                require(isinstance(days, list) and len(days) == len(row["returned"]) == len(row["eligible"])
                        and all(d is None or (count(n) and n >= 5 and count(d) and n <= d <= 7 * n)
                                for n, d in zip(row["returned"], days)), "invalid active days")
            require(set(row) == fields and count(row["size"])
                    and all(count(v) for v in row["eligible"]) and
                    all(v is None or count(v) for v in row["returned"]), "unexpected retention payload")
        else:
            require(set(row) in ({"month", "revenue"}, {"month", "revenue", "estimated"})
                    and all(v is None or (type(v) in (float, int) and 0 <= v < float("inf")) for v in row["revenue"])
                    and all(type(v) is bool for v in row.get("estimated", [])), "unexpected revenue payload")
