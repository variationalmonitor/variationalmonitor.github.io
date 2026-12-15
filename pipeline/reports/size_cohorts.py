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

from . import spreads, trader_cohorts as trade

NAME = "size-cohorts"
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


def protect(rows):
    """A known total could reveal a lone withheld amount. Also mask its smallest positive neighbour."""
    for i in range(len(rows[0]["active"])):
        positive = sorted((r["active"][i], j) for j, r in enumerate(rows) if r["active"][i])
        if positive and positive[0][0] < MINIMUM:
            for rank, (n, j) in enumerate(positive):
                if n < MINIMUM or rank < 2:
                    rows[j]["revenue"][i] = None


def eligible(group, next_week):
    return len(group.intersection(next_week)) >= MINIMUM


def split_week(weeks, groups, ends, i):
    end = ends[i]
    base = weeks[end]
    later = [weeks[d] for d in ends[i+1:]]
    result = {"end": end.isoformat(), "spend": []}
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
    if i >= 3:
        # The 28 days include the starting week. Only wallets trading in that week enter the denominator.
        trailing = [weeks[d] for d in ends[i-3:i+1]]
        paid = [set() for _ in range(len(PAY)+1)]
        thresholds = tuple(x * MICRO for x in PAY)
        for owner in base:
            paid[bisect_right(thresholds, sum(w.get(owner, 0) for w in trailing))].add(owner)
        if all(eligible(g, later[0]) for g in paid[-2:]):
            result["weeklyTop"] = [measure(label, g, base, later[:1]) for label, g in zip(TOP, paid[-2:])]
        highest = paid.pop()
        paid[-1].update(highest)
        result["spend"] = [measure(label, g, base, later) for label, g in zip(PAY_LABELS, paid)]
        protect(result["spend"])
        if result["spend"][-1]["revenue"][0] is None:
            for row in result.get("weeklyTop", ()):
                row["revenue"][0] = None
    return result


def build(source, fin, close_day, reference):
    from itertools import chain
    close = trade.day(close_day)
    seed = source.parent / "seed" / SEED
    tail = json.loads((source / "size-tail.json").read_text()) if close > END else {"days": []}
    daily = json.loads((source / "daily.json").read_text())
    weeks, groups = weekly_inputs(chain(seed_days(seed), tail_days(tail)), daily, fin["periods"], close)
    ends = sorted(weeks)
    doc = dict(as_of=trade.stamp(ends[-1]), through=ends[-1].isoformat(),
               weeks=[split_week(weeks, groups, ends, i) for i in range(len(ends)-1)])
    check_public(doc)
    require(len(doc["weeks"]) == len(reference["rows"]) and doc["through"] == reference["through"],
            "weekly history differs")
    for week, ref in zip(doc["weeks"], reference["rows"]):
        for rows in (week["balance"], week["spend"]):
            if rows:
                require(sum(r["n"] for r in rows) == ref["prior"] and sum(r["active"][0] for r in rows) == ref["returned"]
                        and trade.day(week["end"]) + WEEK == trade.day(ref["through"]), "weekly counts differ")
    return doc


def check_public(doc):
    """Allow only aggregate metrics, exact bucket names and completed dates."""
    def money(v):
        return type(v) in (float, int) and 0 <= v and math.isfinite(v)
    require(set(doc) == {"as_of", "through", "weeks"} and doc["weeks"], "invalid document")
    end = trade.day(doc["through"])
    require(doc["as_of"] == trade.stamp(end), "timestamp differs from weekly close")
    expected = date(2026, 2, 1)
    for week in doc["weeks"]:
        require(set(week) in ({"end", "spend", "balance"}, {"end", "spend", "balance", "weeklyTop"})
                and trade.day(week["end"]) == expected, "invalid baseline")
        span = (end - expected).days // 7
        require(span > 0 and end.weekday() == 6, "incomplete week")
        for key in ("balance", "spend", "weeklyTop"):
            if key == "weeklyTop" and key not in week:
                continue
            rows = week[key]
            labels = tuple(r["label"] for r in rows)
            if key == "balance":
                require(labels in (BAL_LABELS, BAL_LABELS[:-2] + ("≥$100K",)), "invalid collateral bands")
            elif key == "spend":
                require(labels == (PAY_LABELS if expected >= date(2026, 2, 22) else ()), "invalid payer bands")
            else:
                require(labels == TOP and week["spend"], "invalid weekly bands")
            for row in rows:
                require(set(row) == {"label", "n", "base", "active", "revenue"} and trade.count(row["n"])
                        and row["n"] >= MINIMUM and money(row["base"]), "unsafe group")
                require(len(row["active"]) == len(row["revenue"]) == (1 if key == "weeklyTop" else span),
                        "invalid follow-up length")
                for n, value in zip(row["active"], row["revenue"]):
                    require(trade.count(n) and n <= row["n"] and (value is None or
                            (money(value) and (n >= MINIMUM or (n == 0 and value == 0)))), "unsafe cell")
            if rows and key != "weeklyTop":
                for i in range(span):
                    positives = [r for r in rows if r["active"][i]]
                    hidden = sum(r["revenue"][i] is None for r in positives)
                    require(hidden != 1 or len(positives) == 1, "missing companion suppression")
            if key == "weeklyTop":
                require(all(r["active"][0] >= MINIMUM for r in rows), "insufficient weekly tier")
                combined = week["spend"][-1]
                require(sum(r["n"] for r in rows) == combined["n"] and
                        sum(r["active"][0] for r in rows) == combined["active"][0], "inconsistent weekly tier")
                for name in ("base", "revenue"):
                    total = combined[name] if name == "base" else combined[name][0]
                    parts = [r[name] if name == "base" else r[name][0] for r in rows]
                    if total is None:
                        require(all(v is None for v in parts), "disclosed suppressed parent")
                    else:
                        require(all(money(v) for v in parts) and abs(sum(parts) - total) < 0.010001,
                                "inconsistent weekly dollars")
        expected += WEEK
    require(expected == end, "missing baseline")
