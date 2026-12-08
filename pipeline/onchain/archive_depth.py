"""Daily on-chain aggregates derived from the existing classified settlement pool fold."""
from collections import defaultdict
from datetime import date, timedelta
from heapq import nlargest
from math import fsum, isfinite
import re

from common import REFERRAL_POOL

RANKS = (10, 100, 1000)
FILES = ('flows-daily.json', 'collateral-depth.json', 'rewards-daily.json', 'rewards-depth.json')
SOURCE = 'Arbitrum One'
MONTH = re.compile(r'[0-9]{4}-(?:0[1-9]|1[0-2])')
METADATA = {'as_of', 'ledgerThrough', 'source'}
TOP_LEVEL = (
    {'start', 'end', 'checkedDays', 'days', 'as_of'},
    METADATA | {'ranks', 'rows', 'daily'},
    METADATA | {'rows'},
    METADATA | {'contract', 'rows', 'weeks'},
)
BALANCE_KEYS = {'day', 'block', 'balance', 'fundedPools', 'amounts', 'shares'}
RECIPIENT_KEYS = {'block', 'distinctWallets', 'first', 'returning', 'claims', 'paid'}


def following_day(day):
    return (date.fromisoformat(day) + timedelta(days=1)).isoformat()


def month_end(day):
    return following_day(day)[:7] != day[:7]


def week_start(day):
    day = date.fromisoformat(day)
    return (day - timedelta(days=day.weekday())).isoformat()


def usd(micro):
    return round(micro / 1_000_000, 2)


class Depth:
    def __init__(self, saved=None):
        fresh = saved is None
        saved = saved or {}
        self.flows = saved.get('flows', {})
        self.collateral = saved.get('collateral', [])
        self.referral_days = saved.get('referral_days', [])
        self.referral_months = saved.get('referral_months', [])
        # Persist existing pool ordinals and counts at the month boundary. The owner join only lives in memory.
        self.month_baseline = {int(pool): count for pool, count in saved.get('month_baseline', {}).items()}
        self.month_count = saved.get('month_count', 0)
        self.month_micro = saved.get('month_micro', 0)
        self.referral_weeks = saved.get('referral_weeks', [] if fresh else None)
        self.week_claimants = set()
        self.week_count = self.week_micro = 0
        if not fresh and self.referral_weeks is not None:
            self.week_claimants = set(saved['week_claimants'])
            self.week_count = saved['week_count']
            self.week_micro = saved['week_micro']

    def snapshot(self):
        saved = dict(flows=self.flows, collateral=self.collateral, referral_days=self.referral_days,
                     referral_months=self.referral_months, month_baseline=self.month_baseline,
                     month_count=self.month_count, month_micro=self.month_micro)
        if self.referral_weeks is not None:
            saved.update(referral_weeks=self.referral_weeks, week_claimants=sorted(self.week_claimants),
                         week_count=self.week_count, week_micro=self.week_micro)
        return saved

    def begin(self, owners, claims):
        self.owners = owners
        self.paid_owners = {owners[pool] for pool in claims}

    @staticmethod
    def recipient_counts(wallets, prior_wallets, count, micro):
        first = len(wallets - prior_wallets)
        return dict(distinctWallets=len(wallets), first=first, returning=len(wallets) - first,
                    claims=count, paid=usd(micro))

    def record(self, state, day, block, deposits, withdrawals, claimants, claim_count, claim_micro):
        if self.flows and day != following_day(next(reversed(self.flows))):
            raise ValueError(f'non-contiguous depth day {day}')
        groups = defaultdict(lambda: [0, 0])
        for side, amounts in enumerate((deposits, withdrawals)):
            for pool, amount in amounts.items():
                first = state.first_dep[pool]
                cohort = state.day_names[first][:7] if first >= 0 else 'unassigned'
                groups[cohort][side] += amount
        self.flows[day] = dict(groups)

        positive = [balance for balance in state.bal if balance > 0]
        total = sum(positive)
        largest = nlargest(RANKS[-1], positive)
        sums = [sum(largest[:rank]) for rank in RANKS]
        self.collateral.append(dict(day=day, block=block, balance=usd(total), fundedPools=len(positive),
                                    amounts=[usd(value) for value in sums],
                                    shares=[round(value / total, 8) if total else None for value in sums]))

        self.month_count += claim_count
        self.month_micro += claim_micro
        if claim_count or self.referral_days:
            wallets = {self.owners[pool] for pool in claimants}
            self.referral_days.append(dict(day=day, block=block,
                                           **self.recipient_counts(wallets, self.paid_owners, claim_count, claim_micro)))
            self.paid_owners.update(wallets)
        if self.referral_weeks is not None:
            self.record_week(day, block, claimants, claim_count, claim_micro)
        if month_end(day):
            if self.referral_days:
                month_wallets = {self.owners[pool] for pool, (count, _) in state.claims.items()
                                 if count > self.month_baseline.get(pool, 0)}
                prior_wallets = {self.owners[pool] for pool in self.month_baseline}
                self.referral_months.append(dict(month=day[:7], through=day, block=block, **self.recipient_counts(
                    month_wallets, prior_wallets, self.month_count, self.month_micro)))
            self.month_baseline = {pool: count for pool, (count, _) in state.claims.items()}
            self.month_count = self.month_micro = 0

    def record_week(self, day, block, claimants, claim_count, claim_micro):
        # Only pool ordinals are kept across UTC closes. The owner set exists in memory when a week closes.
        self.week_claimants.update(claimants)
        self.week_count += claim_count
        self.week_micro += claim_micro
        if date.fromisoformat(day).weekday() != 6:
            return
        monday = week_start(day)
        if self.referral_days and monday in self.flows:
            distinct = len({self.owners[pool] for pool in self.week_claimants})
            first = sum(row['first'] for row in self.referral_days[-7:])
            self.referral_weeks.append(dict(week=monday, through=day, block=block,
                                            distinctWallets=distinct, first=first, returning=distinct - first,
                                            claims=self.week_count, paid=usd(self.week_micro)))
        self.week_claimants.clear()
        self.week_count = self.week_micro = 0

    def validate_pending_week(self, claims):
        last = next(reversed(self.flows))
        monday = week_start(following_day(last))
        pending = [row for row in self.referral_days[-6:] if row['day'] >= monday]
        if (self.referral_weeks is None or type(self.week_count) is not int or type(self.week_micro) is not int or
                self.week_micro < 0 or self.week_count != sum(row['claims'] for row in pending) or
                not max((row['distinctWallets'] for row in pending), default=0) <= len(self.week_claimants) <= self.week_count or
                any(type(pool) is not int or pool not in claims for pool in self.week_claimants) or
                (self.week_count == 0 and self.week_micro != 0) or
                abs(usd(self.week_micro) - fsum(row['paid'] for row in pending)) > 0.0051 * (len(pending) + 1)):
            raise ValueError('invalid pending referral week in checkpoint')

    def outputs(self):
        if not self.flows:
            return {}
        first, last = next(iter(self.flows)), next(reversed(self.flows))
        as_of = following_day(last) + 'T00:00:00Z'
        metadata = dict(ledgerThrough=last, source=SOURCE, as_of=as_of)
        periods = dict(metadata, contract=REFERRAL_POOL, rows=self.referral_months)
        if self.referral_weeks is not None:
            periods['weeks'] = self.referral_weeks
        return dict(zip(FILES, (
            dict(start=first, end=last, checkedDays=len(self.flows), days=self.flows, as_of=as_of),
            dict(metadata, ranks=list(RANKS), rows=[r for r in self.collateral if month_end(r['day'])], daily=self.collateral),
            dict(metadata, rows=self.referral_days),
            periods,
        )))


def validate(outputs, daily):
    """Tie the four-file bundle to the same completed UTC ledger prefix before adoption or publish."""
    def require(condition, problem):
        if not condition:
            raise ValueError(problem)

    cols = daily['columns']
    complete = [row for row in daily['rows'] if not row[cols.index('partial')]]
    rows = {row[0]: dict(zip(cols, row)) for row in complete}
    require(bool(rows) and len(rows) == len(complete), 'depth needs distinct complete ledger days')
    days = list(rows)
    last = days[-1]
    require(last == daily['coverage']['last_complete_day'], 'depth ledger frontier disagrees with coverage')
    require(all(following_day(a) == b for a, b in zip(days, days[1:])), 'depth ledger dates have a gap')
    as_of = following_day(last) + 'T00:00:00Z'
    for name, keys in zip(FILES, TOP_LEVEL):
        doc = outputs[name]
        require(isinstance(doc, dict) and set(doc) == keys, f'invalid public keys in {name}')
    flow, collateral, rewards, months = (outputs[name] for name in FILES)
    require(all(doc['source'] == SOURCE for doc in (collateral, rewards, months)) and
            months['contract'] == REFERRAL_POOL, 'depth source or referral contract does not match')
    require(all(doc['as_of'] == as_of for doc in outputs.values()), 'depth bundle has mixed cutoffs')
    require(all(doc['ledgerThrough'] == last for doc in (collateral, rewards, months)), 'depth coverage mismatch')
    require(flow['start'] == days[0] and flow['end'] == last and flow['checkedDays'] == len(days)
            and list(flow['days']) == days, 'funding cohort coverage mismatch')
    for day, bins in flow['days'].items():
        require(all((key == 'unassigned' or MONTH.fullmatch(key) is not None and days[0][:7] <= key <= day[:7])
                    and isinstance(pair, list) and len(pair) == 2
                    and all(type(value) is int and value >= 0 for value in pair) for key, pair in bins.items()),
                f'invalid funding cohort bins on {day}')
        for i, key in enumerate(('user_deposits_usd', 'user_withdrawals_usd')):
            require(usd(sum(pair[i] for pair in bins.values())) == rows[day][key], f'funding cohorts do not tie on {day}')

    balances = collateral['daily']
    require(all(isinstance(row, dict) and set(row) == BALANCE_KEYS for row in balances), 'invalid public collateral row keys')
    require(collateral['ranks'] == list(RANKS) and [r['day'] for r in balances] == days, 'collateral coverage mismatch')
    require(collateral['rows'] == [r for r in balances if month_end(r['day'])], 'collateral monthly closes do not tie')
    for row in balances:
        day = row['day']
        metrics = rows[day]
        total = row['balance']
        require(row['block'] == metrics['last_block'] and row['fundedPools'] == metrics['pools_live'] and total >= metrics['pool_tvl_usd'] and
                (metrics['pools_negative'] or total == metrics['pool_tvl_usd']), f'collateral balance does not tie on {day}')
        amounts, shares = row['amounts'], row['shares']
        require(len(amounts) == len(shares) == len(RANKS), f'invalid collateral ranks on {day}')
        if not row['fundedPools']:
            require(total == 0 and amounts == [0] * len(RANKS) and shares == [None] * len(RANKS),
                    f'invalid empty collateral observation on {day}')
        else:
            require(amounts == sorted(amounts) and shares == sorted(shares) and
                    all(0 <= amount <= total and isfinite(share) and 0 <= share <= 1 and
                        abs(amount - total * share) <= 0.011 + total * 0.0000000051 for amount, share in zip(amounts, shares)),
                    f'invalid collateral shares on {day}')

    def count_ok(row):
        first, returning, distinct, claims = (row[key] for key in ('first', 'returning', 'distinctWallets', 'claims'))
        return all(type(n) is int and n >= 0 for n in (first, returning, distinct, claims)) and first + returning == distinct <= claims

    start = next((i for i, day in enumerate(days) if rows[day]['referral_claims_count']), len(days))
    dailies = rewards['rows']
    require(all(isinstance(row, dict) and set(row) == RECIPIENT_KEYS | {'day'} for row in dailies), 'invalid public referral day keys')
    require([r['day'] for r in dailies] == days[start:], 'referral day coverage mismatch')
    by_month, by_week = defaultdict(list), defaultdict(list)
    for row in dailies:
        day = row['day']
        metrics = rows[day]
        require(count_ok(row) and row['block'] == metrics['last_block'] and row['claims'] == metrics['referral_claims_count'] and
                row['paid'] == metrics['referral_claims_usd'] and row['distinctWallets'] <= metrics['referral_unique_claimants'],
                f'referral day does not tie on {day}')
        by_month[day[:7]].append(row)
        by_week[week_start(day)].append(row)
    require(all(isinstance(row, dict) and set(row) == RECIPIENT_KEYS | {'month', 'through'} for row in months['rows']),
            'invalid public referral month keys')
    require([r['through'] for r in months['rows']] == [day for day in days[start:] if month_end(day)], 'referral month coverage mismatch')
    for row in months['rows']:
        require(row['month'] == row['through'][:7] and MONTH.fullmatch(row['month']) is not None, 'invalid referral month')
        group = by_month[row['month']]
        require(count_ok(row) and row['through'] == group[-1]['day'] and row['block'] == group[-1]['block'] and
                row['claims'] == sum(r['claims'] for r in group) and row['first'] == sum(r['first'] for r in group) and
                max(r['distinctWallets'] for r in group) <= row['distinctWallets'] <= sum(r['distinctWallets'] for r in group) and
                abs(row['paid'] - fsum(r['paid'] for r in group)) <= 0.0051 * (len(group) + 1),
                f"invalid referral month {row['month']}")
    weeks = months['weeks']
    require(isinstance(weeks, list) and all(isinstance(row, dict) and set(row) == RECIPIENT_KEYS | {'week', 'through'}
                                            for row in weeks), 'invalid public referral week keys')
    closes = [day for day in days[start:] if date.fromisoformat(day).weekday() == 6 and week_start(day) >= days[0]]
    require([r['through'] for r in weeks] == closes, 'referral week coverage mismatch')
    for row in weeks:
        require(row['week'] == week_start(row['through']), 'invalid referral week')
        group = by_week[row['week']]
        require(count_ok(row) and row['block'] == group[-1]['block'] and row['claims'] == sum(r['claims'] for r in group) and
                row['first'] == sum(r['first'] for r in group) and
                max(r['distinctWallets'] for r in group) <= row['distinctWallets'] <= sum(r['distinctWallets'] for r in group) and
                type(row['paid']) in (int, float) and isfinite(row['paid']) and row['paid'] >= 0 and
                abs(row['paid'] - fsum(r['paid'] for r in group)) <= 0.0051 * (len(group) + 1),
                f"invalid referral week {row['week']}")
