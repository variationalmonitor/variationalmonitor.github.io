"""Observe payment days privately and publish aggregate trading activity."""
from collections import Counter, defaultdict
from datetime import date, timedelta

from . import trader_cohorts as trade

NAME = "retention-trends"
START = date(2026, 3, 1)
WEEK = timedelta(days=7)
LOOKBACK = 28
# The first public build of frequency uses the 14 Dec close. All older completions
# appear together, so differences only become observable after that close.
INITIAL_CLOSE = date(2026, 12, 14).toordinal()
GROUPS = ("continued", "fresh", "recent", "reactivated")
PAYER_COLUMNS = tuple(f"pay{i}" for i in range(6))
COLUMNS = (*GROUPS, "again", "follow", *PAYER_COLUMNS, "payAll")


class Activity:
    def __init__(self, close):
        self.close = close.toordinal()
        self.first = {}
        self.previous = {}
        self.months = {}
        self.wallet_days, self.wallets = Counter(), Counter()
        self.completed = defaultdict(Counter)
        self.weekly_days = defaultdict(Counter)
        self.categories = defaultdict(Counter)
        self.reactivated = defaultdict(set)

    def observe(self, days):
        for day, paid, tiers in days:
            ordinal = day.toordinal()
            self.months[ordinal] = day.isoformat()[:7]
            sunday = day + timedelta(days=6 - day.weekday())
            prior_monday = sunday.toordinal() - 13
            days_this_week = self.weekly_days[sunday]
            counts = self.categories[sunday]
            for wallet in paid:
                previous = self.previous.get(wallet)
                first = self.first.setdefault(wallet, ordinal)
                self.previous[wallet] = ordinal
                if not days_this_week[wallet]:
                    if previous is None:
                        counts["fresh"] += 1
                    elif previous >= prior_monday:
                        counts["continued"] += 1
                    elif ordinal - previous > LOOKBACK:
                        counts["reactivated"] += 1
                        self.reactivated[sunday].add(wallet)
                    else:
                        counts["recent"] += 1
                days_this_week[wallet] += 1

                elapsed = ordinal - first
                if elapsed:
                    age = (elapsed - 1) // 7 + 1
                    if first + age * 7 <= self.close:
                        key = self.months[first], age
                        self.wallet_days[key] += 1
                        if previous <= first + (age - 1) * 7:
                            self.wallets[key] += 1
                            self.completed[key][max(INITIAL_CLOSE, first + age * 7)] += 1
            yield day, paid, tiers

    def first_trade_days(self, doc, minimum):
        trade.require(doc["through"] == date.fromordinal(self.close).isoformat(), "activity close differs")
        cohorts, matched = [], 0
        for row in doc["cohorts"]:
            days = []
            for age, expected in enumerate(row["returned"], 1):
                key = row["month"], age
                wallets, wallet_days = self.wallets[key], self.wallet_days[key]
                trade.require(wallets == (expected or 0) and wallets <= wallet_days <= 7 * wallets,
                              "activity days and returning traders differ")
                matched += bool(wallets)
                # The difference between two public totals must also cover a group.
                # Replay close dates in order so rebuilds do not need yesterday's site.
                pending = 0
                for _, added in sorted(self.completed[key].items()):
                    pending += added
                    if pending >= minimum:
                        pending = 0
                days.append(wallet_days if wallets and not pending else None)
            cohorts.append(dict(row, days=days))
        trade.require(matched == len(self.wallets) == len(self.wallet_days), "missing activity cells")
        return dict(doc, cohorts=cohorts)

    def trends(self, weeks, counts_by_end, reference):
        output = dict(as_of=reference["as_of"], through=reference["through"], dates=[], **{col: [] for col in COLUMNS})
        for row in reference["rows"]:
            end = trade.day(row["through"])
            if end < START:
                continue
            output["dates"].append(row["through"])
            categories = self.categories[end]
            trade.require(sum(categories.values()) == row["current"] == len(self.weekly_days[end])
                          and categories["continued"] == row["returned"], "weekly activity counts differ")
            for col in GROUPS:
                output[col].append(categories[col])
            revived = self.reactivated[end]
            next_week = weeks.get(end + WEEK)
            again = None if next_week is None else len(revived & next_week.keys())
            output["again"].append(again)
            output["follow"].append(again / len(revived) if again is not None and revived else None)

            payer_counts = counts_by_end[end]
            trade.require(sum(payer_counts) == row["current"], "weekly payer counts differ")
            for i, col in enumerate(PAYER_COLUMNS):
                output[col].append(payer_counts[i])
            output["payAll"].append(row["current"])
        check_public(output)
        return output


def check_public(doc):
    trade.require(set(doc) == {"as_of", "through", "dates", *COLUMNS}, "invalid trends document")
    close = trade.day(doc["through"])
    dates = doc["dates"]
    trade.require(isinstance(dates, list) and dates and doc["as_of"] == trade.stamp(close)
                  and all(isinstance(doc[col], list) and len(doc[col]) == len(dates) for col in COLUMNS),
                  "invalid trends dimensions or close")
    trade.require(trade.day(dates[-1]) == close, "trends missing latest close")
    for i, day in enumerate(dates):
        trade.require(trade.day(day) == START + i * WEEK, "trends missing weekly interval")
        groups = [doc[col][i] for col in GROUPS]
        payers = [doc[col][i] for col in PAYER_COLUMNS]
        total = doc["payAll"][i]
        trade.require(all(trade.count(n) for n in (*groups, *payers, total))
                      and sum(groups) == sum(payers) == total, "invalid trends totals")
        again, follow = doc["again"][i], doc["follow"][i]
        if i + 1 == len(dates):
            trade.require(again is None and follow is None, "trends includes an incomplete follow-up")
            continue
        revived = groups[-1]
        trade.require(trade.count(again) and again <= revived and again <= doc["payAll"][i + 1]
                      and (type(follow) in (float, int) and follow == again / revived if revived else follow is None),
                      "invalid trends follow-up")
