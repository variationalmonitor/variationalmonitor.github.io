"""Aggregate implied gross revenue movements over closed, covered periods.

Wallet histories exist only in the private build. Keep report/month accumulators
in memory; publish dollars and counts for the requested comparisons only.
"""
from collections import Counter, defaultdict
from datetime import date, timedelta
from decimal import Decimal

from . import spreads, trader_cohorts as trade

DAY = timedelta(days=1)
MICRO = 1_000_000


def usd(micro):
    return float((Decimal(micro) / MICRO).quantize(Decimal("0.01")))


def require(ok, message):
    if not ok:
        raise ValueError("payer attribution: " + message)


def cents(value):
    require(type(value) in (int, float), "invalid amount")
    money = Decimal(str(value))
    require(money.is_finite() and money.as_tuple().exponent >= -2, "invalid amount")
    return int(money * 100)


def movement(baseline, current, members, *, detailed=False):
    """Measure a fixed group against the following period, with no wallet output."""
    prior = sum(baseline[w] for w in members)
    continuing = inactive = now = up = down = up_n = down_n = back = 0
    for wallet in members:
        if wallet not in current:
            inactive -= baseline[wallet]
            continue
        back += 1
        after = current[wallet]
        now += after
        difference = after - baseline[wallet]
        continuing += difference
        if detailed:
            if difference > 0:
                up += difference
                up_n += 1
            elif difference < 0:
                down += difference
                down_n += 1
    result = dict(prior=usd(prior), now=usd(now), count=len(members), back=back,
                  continuing=usd(continuing), inactive=usd(inactive))
    if detailed:
        result.update(up=usd(up), down=usd(down), upN=up_n, downN=down_n)
    return result


def report_windows(periods):
    return [(trade.day(p["start"]) + DAY, trade.day(p["end"])) for p in periods]


def calendar_windows(first, last, months):
    for year in range(first.year, last.year + 1):
        for month in range(1, 13, months):
            start = date(year, month, 1)
            end = date(year + (month + months > 12), (month + months - 1) % 12 + 1, 1) - DAY
            if start >= first and end <= last:
                yield start, end


def key(previous, current):
    return '_'.join(str(d) for d in (previous[0], current[0], current[1]))


def calendar_pairs(first, last, months):
    windows = list(calendar_windows(first, last, months))
    return list(zip(windows, windows[1:]))


def comparisons(reports, first, last):
    """All completed adjacent reports and calendar pairs, plus adjacent latest equal report bundles."""
    reports = [r for r in reports if first <= r[0] <= r[1] <= last]
    pairs = list(zip(reports, reports[1:]))
    # The range selection bundles the latest N reports and the preceding N.
    for n in range(2, len(reports) // 2 + 1):
        pairs.append(((reports[-2 * n][0], reports[-n - 1][1]), (reports[-n][0], reports[-1][1])))
    for months in (1, 3, 6, 12):
        pairs.extend(calendar_pairs(first, last, months))
    return [(a, b) for a, b in pairs if a[1] + DAY == b[0]]


class Ledger:
    """Accumulate each repriced day once into its report and calendar month."""
    def __init__(self, periods, close, first_seen):
        self.reports = report_windows(periods)
        self.first = max(self.reports[0][0], trade.FIRST, trade.day(spreads.SERIES_START))
        self.last = min(self.reports[-1][1], close)
        self.first_seen = first_seen
        self.by_report = defaultdict(Counter)
        self.by_month = defaultdict(Counter)
        self.report_by_day = {}
        for start, end in self.reports:
            if self.first <= start and end <= self.last:
                for i in range((end - start).days + 1):
                    self.report_by_day[start + i * DAY] = start

    def observe(self, day, gross):
        if not self.first <= day <= self.last:
            return
        report = self.report_by_day.get(day)
        if report is not None:
            self.by_report[report].update(gross)
        self.by_month[day.replace(day=1)].update(gross)

    def bridge(self, previous, current, baseline, now):
        new = rejoined = new_n = rejoined_n = 0
        for owner in now.keys() - baseline.keys():
            if self.first_seen[owner] >= current[0].toordinal():
                new += now[owner]
                new_n += 1
            else:
                rejoined += now[owner]
                rejoined_n += 1
        result = movement(baseline, now, baseline.keys(), detailed=True)
        result.update(now=usd(sum(now.values())), new=usd(new), rejoined=usd(rejoined),
                      newN=new_n, rejoinedN=rejoined_n, **{"from": str(current[0]), "end": str(current[1]),
                                                         "before": str(previous[0]), "prevEnd": str(previous[1])})
        return result

    def build(self):
        result = {}
        reports = [r for r in self.reports if self.first <= r[0] <= r[1] <= self.last]
        for previous, current in zip(reports, reports[1:]):
            if previous[1] + DAY == current[0]:
                result[key(previous, current)] = self.bridge(previous, current, self.by_report[previous[0]], self.by_report[current[0]])
        for n in range(2, len(reports) // 2 + 1):
            prior = reports[-2 * n:-n]
            recent = reports[-n:]
            previous, current = (prior[0][0], prior[-1][1]), (recent[0][0], recent[-1][1])
            if previous[1] + DAY != current[0]:
                continue
            baseline, now = Counter(), Counter()
            for p in prior:
                baseline.update(self.by_report[p[0]])
            for p in recent:
                now.update(self.by_report[p[0]])
            result[key(previous, current)] = self.bridge(previous, current, baseline, now)
        for months in (1, 3, 6, 12):
            previous = None
            baseline = Counter()
            for current in calendar_windows(self.first, self.last, months):
                now = Counter()
                start = current[0]
                for i in range(months):
                    offset = start.month - 1 + i
                    now.update(self.by_month[date(start.year + offset // 12, offset % 12 + 1, 1)])
                if previous is not None:
                    result[key(previous, current)] = self.bridge(previous, current, baseline, now)
                previous, baseline = current, now
        expected = {key(a, b) for a, b in comparisons(self.reports, self.first, self.last)}
        require(set(result) == expected, "incomplete covered comparisons")
        return result


TIER_FIELDS = {"prior", "now", "count", "back", "continuing", "inactive"}
FIELDS = TIER_FIELDS | {"up", "down", "upN", "downN", "new", "rejoined", "newN", "rejoinedN", "from", "end", "before", "prevEnd"}


def check_movement(row, *, financial=False):
    require(isinstance(row, dict) and set(row) == (FIELDS if financial else TIER_FIELDS), "unsafe movement fields")
    require(all(trade.count(row[name]) for name in ("count", "back")) and row["back"] <= row["count"], "invalid counts")
    prior, now, continuing, inactive = (cents(row[k]) for k in ("prior", "now", "continuing", "inactive"))
    require(prior >= 0 and now >= 0 and -prior <= inactive <= 0, "invalid dollars")
    require((row["count"] or prior == 0) and (row["count"] != row["back"] or inactive == 0), "invalid inactive dollars")
    total = prior + continuing + inactive
    if financial:
        require(all(trade.count(row[name]) for name in ("upN", "downN", "newN", "rejoinedN"))
                and row["upN"] + row["downN"] <= row["back"], "invalid changed counts")
        up, down, new, rejoined = (cents(row[k]) for k in ("up", "down", "new", "rejoined"))
        require(up >= 0 and down <= 0 and new >= 0 and rejoined >= 0 and abs(up + down - continuing) <= 1,
                "invalid movement dollars")
        for amount, name in ((up, "upN"), (down, "downN"), (new, "newN"), (rejoined, "rejoinedN")):
            require(row[name] or amount == 0, "nonzero dollars for an empty group")
        total += new + rejoined
    elif not row["back"]:
        require(now == continuing == 0, "nonzero returning dollars for an empty group")
    require(abs(now - total) <= (3 if financial else 2), "movement dollars do not reconcile")


def check_public(attribution, periods):
    """Check only approved aggregate fields, with the private rebuild checking actual coverage and values."""
    require(isinstance(attribution, dict) and periods, "invalid document")
    reports = report_windows(periods)
    # Permit a private close that lags the report date. The gate rebuild checks the exact covered set.
    first = max(reports[0][0], trade.FIRST, trade.day(spreads.SERIES_START))
    for name, row in attribution.items():
        check_movement(row, financial=True)
        require(all(isinstance(row[k], str) for k in ("before", "prevEnd", "from", "end")), "invalid comparison dates")
        previous = trade.day(row["before"]), trade.day(row["prevEnd"])
        current = trade.day(row["from"]), trade.day(row["end"])
        require(current[1] <= reports[-1][1] and name == key(previous, current)
                and (previous, current) in comparisons(reports, first, current[1]),
                "invalid comparison dates")
