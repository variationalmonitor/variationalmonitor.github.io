"""Frozen weekly wallet groups. Keep the seed, owner indices and daily ledger private."""
import gzip
import hashlib
import json
import math
import struct
from bisect import bisect_right
from collections import Counter
from datetime import date, timedelta
from decimal import Decimal
from itertools import chain

from . import retention_activity, spreads, trader_cohorts as trade

NAME = "size-cohorts"
TRENDS = retention_activity.NAME
SEED = "size-seed.bin.gz"
DIGEST = "bec0da903488f238a8287d2ccbde143db46f5db6a14052001e2ad90ab9a5e26a"
END = date(2026, 12, 14)
DAY = timedelta(days=1)
WEEK = 7 * DAY
MINIMUM = 5
MICRO = 1_000_000
BAL = (100, 1000, 10_000, 100_000, 1_000_000)
PAY = (10, 100, 1000, 10_000, 100_000)
BAL_LABELS = ("<$100", "$100–<$1K", "$1K–<$10K", "$10K–<$100K", "$100K–<$1M", "≥$1M")
PAY_LABELS = ("<$10", "$10–<$100", "$100–<$1K", "$1K–<$10K", "≥$10K")
TOP = ("$10K–<$100K", "≥$100K")
PAY_SPLIT = PAY_LABELS[:-1] + TOP
PAY_EDGES = tuple(x * MICRO for x in PAY)
FREQ_EDGES = (2, 5, 10, 20)
FREQ_LABELS = ("1 day", "2–4 days", "5–9 days", "10–19 days", "20–28 days")


def require(ok, message):
    if not ok:
        raise ValueError("size cohorts: " + message)


def seed_days(path):
    """Pinned history. Per date, two little-endian counts, pulls in micro-USDC and Sunday tier indices."""
    require(hashlib.sha256(path.read_bytes()).hexdigest() == DIGEST, "seed digest mismatch")
    with gzip.open(path, "rb") as raw:
        require(raw.read(5) == b"VMTS1", "invalid seed header")
        d = trade.FIRST
        while d <= END:
            n, k = struct.unpack("<II", raw.read(8))
            paid = dict(struct.iter_unpack("<Iq", raw.read(n * 12)))
            groups = dict(struct.iter_unpack("<IB", raw.read(k * 5)))
            require(len(paid) == n and len(groups) == k, "duplicate or missing wallet")
            yield d, paid, groups
            d += DAY
        require(not raw.read(1), "extra seed data")


def tail_days(doc):
    edges = tuple(x * MICRO for x in BAL)
    for day, pulls, balances in doc["days"]:
        paid, settled = dict(pulls), dict(balances)
        require(len(paid) == len(pulls) and len(settled) == len(balances)
                and all(trade.count(w) and type(v) is int for group in (paid, settled) for w, v in group.items()),
                "invalid wallet records")
        yield trade.day(day), paid, {w: bisect_right(edges, v) for w, v in settled.items()}


def weekly_inputs(days, daily, periods, close):
    """Reprice each day when a report supersedes the provisional share. Discard the unfinished week."""
    col = daily["columns"].index("fees_to_treasury_spread_usd")
    totals = {r[0]: r[col] for r in daily["rows"] if not r[3]}
    shares = spreads.shares_in_force(periods)
    amounts, weeks, groups = Counter(), {}, {}
    expected = trade.FIRST
    for d, paid, tier in days:
        key = d.isoformat()
        require(d == expected and d <= close, "gap or duplicate daily close")
        expected += DAY
        require(all(v > 0 for v in paid.values()) and abs(sum(paid.values()) / MICRO - totals[key]) < 0.00501,
                "spread reconciliation failed on " + key)
        share = (trade.RATE_NOTE["share"] if key < spreads.SERIES_START else
                 periods[-1]["treasury_share"] if key > periods[-1]["end"] else shares.get(key))
        require(share and 0 < share <= 1, "missing Treasury share")
        # Integer factors on observed dates. Preserve decimal precision for future fractional shares.
        factor = Decimal(1) / Decimal(str(share))
        if factor == int(factor):
            factor = int(factor)
        for owner, micro in paid.items():
            amounts[owner] += micro * factor
        if d.weekday() == 6:
            if d >= trade.FIRST + WEEK:
                require(amounts.keys() == tier.keys() and all(0 <= t <= len(BAL) for t in tier.values()),
                        "Sunday balances do not cover the week's traders")
                weeks[d], groups[d] = amounts, tier
            amounts = Counter()
        else:
            require(not tier, "unexpected balance day")
    require(expected == close + DAY, "missing latest close")
    return weeks, groups


def usd(micro):
    return float((Decimal(micro) / MICRO).quantize(Decimal("0.01")))


def measure(label, members, baseline, later):
    active, revenue = [], []
    for week in later:
        returned = members.intersection(week)
        active.append(len(returned))
        revenue.append(usd(sum(week[w] for w in returned)))
    return dict(label=label, n=len(members), base=usd(sum(baseline[w] for w in members)),
                active=active, revenue=revenue)


def protected_indices(counts):
    """A known total could reveal one hidden amount. Also mask its smallest positive neighbour."""
    positive = sorted((n, j) for j, n in enumerate(counts) if n)
    if not positive or positive[0][0] >= MINIMUM:
        return set()
    return {j for rank, (n, j) in enumerate(positive) if n < MINIMUM or rank < 2}


def protect(rows):
    for i in range(len(rows[0]["active"])):
        for j in protected_indices([r["active"][i] for r in rows]):
            rows[j]["revenue"][i] = None


def eligible(group, next_week):
    return len(group.intersection(next_week)) >= MINIMUM


def bands(baseline, trailing, edges):
    groups = [set() for _ in range(len(edges) + 1)]
    for owner in baseline:
        total = sum(week.get(owner, 0) for week in trailing)
        groups[bisect_right(edges, total)].add(owner)
    return groups


def spend_rows(paid, baseline, later):
    upper = paid[-2] | paid[-1]
    can_split = min(len(group) for group in paid[-2:]) >= MINIMUM
    if not can_split:
        rows = [measure(label, group, baseline, later) for label, group in zip(PAY_LABELS, [*paid[:-2], upper])]
        protect(rows)
        return rows

    rows = [measure(label, group, baseline, later) for label, group in zip(PAY_SPLIT, paid)]
    # Preserve the suppression of the earlier merged payer chart, including any companion tier.
    merged = [dict(row, revenue=row["revenue"].copy()) for row in rows[:-2]]
    merged.append(measure(PAY_LABELS[-1], upper, baseline, later))
    protect(merged)
    protect(rows)
    for row, previous in zip(rows[:-2], merged[:-1]):
        for i, value in enumerate(previous["revenue"]):
            if value is None:
                row["revenue"][i] = None
    low, high = (row["revenue"] for row in rows[-2:])
    for i, parent in enumerate(merged[-1]["revenue"]):
        if parent is None or low[i] is None or high[i] is None:
            # A previously published merged total could reveal a lone withheld child by subtraction.
            low[i] = high[i] = None
    return rows


def split_week(weeks, groups, ends, i, paid, weekly_days):
    end = ends[i]
    base = weeks[end]
    later = [weeks[d] for d in ends[i+1:]]
    result = {"end": end.isoformat(), "spend": [], "frequency": []}
    balances = [set() for _ in BAL_LABELS]
    for owner, tier in groups[end].items():
        balances[tier].add(owner)
    labels = BAL_LABELS
    if not all(eligible(g, later[0]) for g in balances[-2:]):
        highest = balances.pop()
        balances[-1].update(highest)
        labels = BAL_LABELS[:-2] + ("≥$100K",)
    result["balance"] = [measure(label, g, base, later) for label, g in zip(labels, balances)]
    protect(result["balance"])
    if paid is not None:
        result["spend"] = spend_rows(paid, base, later)
        frequency = bands(base, [weekly_days[d] for d in ends[i-3:i+1]], FREQ_EDGES)
        result["frequency"] = [measure(label, group, base, later) for label, group in zip(FREQ_LABELS, frequency)]
        protect(result["frequency"])
    return result


def build(source, fin, close_day, reference):
    return build_bundle(source, fin, close_day, reference)[NAME]


def build_bundle(source, fin, close_day, reference, first_trade=None):
    """Read the pinned history and complete daily tail once for all three public reports."""
    close = trade.day(close_day)
    seed = source.parent / "seed" / SEED
    tail = json.loads((source / "size-tail.json").read_text()) if close > END else {"days": []}
    daily = json.loads((source / "daily.json").read_text())
    activity = retention_activity.Activity(close)
    days = activity.observe(chain(seed_days(seed), tail_days(tail)))
    weeks, groups = weekly_inputs(days, daily, fin["periods"], close)
    ends = sorted(weeks)
    require(len(ends) > 1 and all(b-a == WEEK for a, b in zip(ends, ends[1:])), "incomplete weekly history")
    rows, payer_counts = [], {}
    for i, end in enumerate(ends):
        paid = None
        if i >= 3:
            # Freeze the trailing 28 days of spend at Sunday's close, for that week's traders only.
            paid = bands(weeks[end], [weeks[d] for d in ends[i-3:i+1]], PAY_EDGES)
            payer_counts[end] = tuple(map(len, paid))
        if i + 1 < len(ends):
            rows.append(split_week(weeks, groups, ends, i, paid, activity.weekly_days))
    doc = dict(as_of=trade.stamp(ends[-1]), through=ends[-1].isoformat(), weeks=rows)
    check_public(doc)
    require(len(doc["weeks"]) == len(reference["rows"]) and doc["through"] == reference["through"],
            "weekly history differs")
    for week, ref in zip(doc["weeks"], reference["rows"]):
        for rows in (week["balance"], week["spend"], week["frequency"]):
            if rows:
                require(sum(r["n"] for r in rows) == ref["prior"] and sum(r["active"][0] for r in rows) == ref["returned"]
                        and trade.day(week["end"]) + WEEK == trade.day(ref["through"]), "weekly counts differ")
    outputs = {NAME: doc}
    if first_trade is not None:
        outputs[TRENDS] = activity.trends(weeks, payer_counts, reference)
        outputs[trade.RETENTION] = activity.first_trade_days(first_trade, MINIMUM)
    return outputs


def check_trends(doc):
    retention_activity.check_public(doc)


def check_public(doc):
    """Allow only aggregate metrics, exact bucket names and completed dates."""
    def money(v):
        return type(v) in (float, int) and 0 <= v and math.isfinite(v)
    require(set(doc) == {"as_of", "through", "weeks"} and doc["weeks"], "invalid document")
    end = trade.day(doc["through"])
    require(doc["as_of"] == trade.stamp(end), "timestamp differs from weekly close")
    expected = date(2026, 2, 1)
    for week in doc["weeks"]:
        require(set(week) == {"end", "spend", "balance", "frequency"}
                and trade.day(week["end"]) == expected, "invalid baseline")
        span = (end - expected).days // 7
        require(span > 0 and end.weekday() == 6, "incomplete week")
        mature = expected >= date(2026, 2, 22)
        for key in ("balance", "spend", "frequency"):
            rows = week[key]
            labels = tuple(r["label"] for r in rows)
            if key == "balance":
                require(labels in (BAL_LABELS, BAL_LABELS[:-2] + ("≥$100K",)), "invalid collateral bands")
            elif key == "spend":
                require(labels in ((PAY_LABELS, PAY_SPLIT) if mature else ((),)), "invalid payer bands")
            else:
                require(labels == (FREQ_LABELS if mature else ()), "invalid frequency bands")
            for row in rows:
                require(set(row) == {"label", "n", "base", "active", "revenue"} and trade.count(row["n"])
                        and row["n"] >= MINIMUM and money(row["base"]), "unsafe group")
                require(len(row["active"]) == len(row["revenue"]) == span,
                        "invalid follow-up length")
                for n, value in zip(row["active"], row["revenue"]):
                    require(trade.count(n) and n <= row["n"] and (value is None or
                            (money(value) and (n >= MINIMUM or (n == 0 and value == 0)))), "unsafe cell")
            if rows:
                for i in range(span):
                    positives = [r for r in rows if r["active"][i]]
                    hidden = sum(r["revenue"][i] is None for r in positives)
                    require(hidden != 1 or len(positives) == 1, "missing companion suppression")
                    counts = [r["active"][i] for r in rows]
                    masked = protected_indices(counts)
                    if key == "spend" and labels == PAY_SPLIT:
                        # A prior combined tier may already be public. Preserve its
                        # companion masks even if a different tier is now smaller.
                        masked |= protected_indices(counts[:-2] + [sum(counts[-2:])])
                    require(all(rows[j]["revenue"][i] is None for j in masked), "disclosed suppressed amount")
            if key == "spend" and labels == PAY_SPLIT:
                lower, upper = (row["revenue"] for row in rows[-2:])
                require(all((a is None) == (b is None) for a, b in zip(lower, upper)), "disclosed suppressed payer split")
        # The same starting wallets are partitioned three ways. All counts must tie
        # at every age. Allow half a cent of rounding per printed group for dollars.
        reference = week["balance"]
        for rows in (week["spend"], week["frequency"]):
            if not rows:
                continue
            require(sum(r["n"] for r in rows) == sum(r["n"] for r in reference), "baseline counts differ")
            tolerance = 0.005 * (len(reference) + len(rows)) + 1e-6
            require(abs(sum(r["base"] for r in rows) - sum(r["base"] for r in reference)) <= tolerance,
                    "baseline dollars differ")
            for i in range(span):
                require(sum(r["active"][i] for r in rows) == sum(r["active"][i] for r in reference),
                        "returning counts differ")
                if all(r["revenue"][i] is not None for r in rows + reference):
                    require(abs(sum(r["revenue"][i] for r in rows) -
                                sum(r["revenue"][i] for r in reference)) <= tolerance, "returning dollars differ")
        expected += WEEK
    require(expected == end, "missing baseline")
