"""Complete UTC cohorts from classified Treasury spread collections.

The checkpoint identifies an owner by their first pool's creation-order index.
That index survives SQLite bootstrap and never appears in the aggregate files.
Only completed wallet-relative weeks contribute their counts and collections.
Amounts stay in integer micro-USDC, bucketed by collection date for later pricing.
"""
from array import array
from base64 import b64decode, b64encode
from collections import Counter, defaultdict
from datetime import date, timedelta
import sys

FIRST = date(2026, 1, 24)
DAY = timedelta(days=1)
FIRST_FULL_SUNDAY = FIRST + (6 - FIRST.weekday() + 7) * DAY
WEEKLY, RETENTION, PULLS = ("weekly-trader-retention.json", "first-trade-retention.json", "first-trade-pulls.json")
FILES = WEEKLY, RETENTION, PULLS
SEED_SHA256 = "61e3a0a0b53d2ae638862fc5ada5a3ebd89f2a2290ca7b0cc4075e370caf1582"  # digest of the verified private cold-start checkpoint


def vector(text):
    values = array("i")
    values.frombytes(b64decode(text, validate=True))
    if sys.byteorder != "little":
        values.byteswap()
    return values


def encoded(values):
    if sys.byteorder != "little":
        values = array("i", values)
        values.byteswap()
    return b64encode(values.tobytes()).decode()


class FirstTrade:
    def __init__(self):
        self.day = -1
        self.first = array("i")
        self.last = array("i")
        self.first_counts = Counter()
        self.returns = Counter()
        self.pending_returns = defaultdict(Counter)
        self.pulls = Counter()
        self.pending_pulls = defaultdict(Counter)
        self.week = set()
        self.previous_week = None
        self.weekly = []
        self.owners = None
        self.months = []

    def begin(self, pool_owners):
        """Map each pool in factory order to the first pool owned by its wallet."""
        first_pool = {}
        self.owners = [first_pool.setdefault(owner, i) for i, owner in enumerate(pool_owners)]
        if len(self.first) > len(self.owners):
            raise ValueError("first-trade state is ahead of the factory registry")
        self.months = [self.as_date(i).isoformat()[:7] for i in range(self.day + 1)]

    @staticmethod
    def as_date(day):
        return FIRST + day * DAY

    def record(self, day, paid):
        """Fold one verified complete UTC day. `paid` maps pool index to spread micro-USDC."""
        d = date.fromisoformat(day)
        if d < FIRST:
            return
        day_index = (d - FIRST).days
        if day_index != self.day + 1:
            raise ValueError("first-trade state does not cover the prior UTC day")
        self.day = day_index
        month = day[:7]
        self.months.append(month)
        wallets = Counter()
        for pool, amount in paid.items():
            if amount <= 0:
                raise ValueError("nonpositive first-trade spread amount")
            wallets[self.owners[pool]] += amount
        for owner, amount in wallets.items():
            missing = owner + 1 - len(self.first)
            if missing > 0:
                self.first.extend([-1] * missing)
                self.last.extend([-1] * missing)
            first, previous = self.first[owner], self.last[owner]
            self.last[owner] = day_index
            if first == -1:
                self.first[owner] = day_index
                self.first_counts[day_index] += 1
                continue
            age = 1 + (day_index - first - 1) // 7
            week_close = first + 7 * age
            key = self.months[first], age
            if previous == first or 1 + (previous - first - 1) // 7 != age:
                self.pending_returns[week_close][key] += 1
            self.pending_pulls[week_close][(day_index, *key)] += amount
        self.returns.update(self.pending_returns.pop(day_index, {}))
        self.pulls.update(self.pending_pulls.pop(day_index, {}))
        self.week.update(wallets)
        if d.weekday() == 6:
            if d >= FIRST_FULL_SUNDAY:
                if self.previous_week is not None:
                    prior, returned, current = len(self.previous_week), len(self.previous_week & self.week), len(self.week)
                    self.weekly.append({"week": (d - 6 * DAY).isoformat(), "through": day, "prior": prior,
                                        "returned": returned, "current": current,
                                        "share": returned / prior if prior else None})
                self.previous_week = self.week
            self.week = set()

    def snapshot(self):
        return {
            "day": self.day,
            "first": encoded(self.first),
            "last": encoded(self.last),
            "first_counts": sorted(self.first_counts.items()),
            "returns": [(*key, count) for key, count in sorted(self.returns.items())],
            "pending_returns": [(close, *key, count) for close, pending in sorted(self.pending_returns.items())
                                 for key, count in sorted(pending.items())],
            "pulls": [(*key, count) for key, count in sorted(self.pulls.items())],
            "pending_pulls": [(close, *key, count) for close, pending in sorted(self.pending_pulls.items())
                              for key, count in sorted(pending.items())],
            "week": sorted(self.week),
            "previous_week": None if self.previous_week is None else sorted(self.previous_week),
            "weekly": self.weekly,
        }

    @classmethod
    def load(cls, doc):
        state = cls()
        state.day = doc["day"]
        state.first, state.last = vector(doc["first"]), vector(doc["last"])
        if len(state.first) != len(state.last):
            raise ValueError("first-trade checkpoint wallet vectors have different lengths")
        state.first_counts.update(dict(doc["first_counts"]))
        state.returns.update({(month, age): count for month, age, count in doc["returns"]})
        for close, month, age, count in doc["pending_returns"]:
            state.pending_returns[close][month, age] = count
        state.pulls.update({(day, month, age): amount for day, month, age, amount in doc["pulls"]})
        for close, day, month, age, amount in doc["pending_pulls"]:
            state.pending_pulls[close][day, month, age] = amount
        state.week = set(doc["week"])
        previous = doc["previous_week"]
        state.previous_week = None if previous is None else set(previous)
        state.weekly = doc["weekly"]
        return state

    def outputs(self):
        if self.day < 0:
            return {}
        through = self.as_date(self.day).isoformat()
        counts_by_month = defaultdict(list)
        first_dates = []
        for first, count in sorted(self.first_counts.items()):
            day = self.as_date(first).isoformat()
            first_dates.append([day, count])
            counts_by_month[day[:7]].append((first, count))
        cohorts = []
        ages = range(1, max(((self.day - first) // 7 for first in self.first_counts), default=0) + 1)
        for month, counts in sorted(counts_by_month.items()):
            eligible = [sum(n for first, n in counts if first + 7 * age <= self.day) for age in ages]
            returned = [self.returns[month, age] if count else None for age, count in zip(ages, eligible)]
            if any(n is not None and not 0 <= n <= count for n, count in zip(returned, eligible)):
                raise ValueError("first-trade returned counts lie outside the eligible population")
            cohorts.append({"month": month, "size": sum(n for _, n in counts), "returned": returned, "eligible": eligible})

        head = {"as_of": through, "first_reliable": FIRST.isoformat()}
        pulls = [[self.as_date(d).isoformat(), month, age, amount]
                 for (d, month, age), amount in sorted(self.pulls.items())]
        return {
            WEEKLY: {"as_of": self.weekly[-1]["through"] if self.weekly else None, "rows": self.weekly},
            RETENTION: dict(head, cohorts=cohorts),
            PULLS: dict(head, first_trade_counts=first_dates, pulls=pulls),
        }
