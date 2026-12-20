"""Frozen weekly wallet groups. Keep the seed, owner indices and daily ledger private."""
import gzip
import hashlib
import json
import struct
from bisect import bisect_right
from collections import Counter
from datetime import date, timedelta
from decimal import Decimal
from itertools import chain

from . import payer_attribution, payer_migration, retention_activity, spreads, trader_cohorts as trade

NAME = "size-cohorts"
TRENDS = retention_activity.NAME
SEED = "size-seed.bin.gz"
DIGEST = "bec0da903488f238a8287d2ccbde143db46f5db6a14052001e2ad90ab9a5e26a"
END = date(2026, 12, 14)
DAY = timedelta(days=1)
WEEK = 7 * DAY
FIRST_TRADE_MINIMUM = 5
MICRO = 1_000_000
BAL = (100, 1000, 10_000, 100_000, 1_000_000)
PAY = (10, 100, 1000, 10_000, 100_000)
BAL_LABELS = ("<$100", "$100–<$1K", "$1K–<$10K", "$10K–<$100K", "$100K–<$1M", "≥$1M")
PAY_SPLIT = payer_migration.PAY_SPLIT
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


def weekly_inputs(days, daily, periods, close, attribution=None):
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
        gross = {owner: micro * factor for owner, micro in paid.items()}
        amounts.update(gross)
        if attribution is not None:
            attribution.observe(d, gross)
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


def bands(baseline, trailing, edges):
    groups = [set() for _ in range(len(edges) + 1)]
    for owner in baseline:
        total = sum(week.get(owner, 0) for week in trailing)
        groups[bisect_right(edges, total)].add(owner)
    return groups


def split_week(weeks, groups, ends, i, paid, weekly_days):
    end = ends[i]
    base = weeks[end]
    later = [weeks[d] for d in ends[i+1:]]
    result = {"end": end.isoformat(), "spend": [], "frequency": []}
    balances = [set() for _ in BAL_LABELS]
    for owner, tier in groups[end].items():
        balances[tier].add(owner)
    result["balance"] = [measure(label, group, base, later) for label, group in zip(BAL_LABELS, balances)]
    partitions = {"balance": balances}
    if paid is not None:
        result["spend"] = [measure(label, group, base, later) for label, group in zip(PAY_SPLIT, paid)]
        frequency = bands(base, [weekly_days[d] for d in ends[i-3:i+1]], FREQ_EDGES)
        result["frequency"] = [measure(label, group, base, later) for label, group in zip(FREQ_LABELS, frequency)]
        partitions.update(spend=paid, frequency=frequency)
    # Use the same frozen memberships as the comparison cards. The combined
    # largest bands are computed directly for the matching inspector selection.
    attribution = {}
    for kind, groups in partitions.items():
        for i, members in enumerate(reversed(groups)):
            attribution[kind + str(i)] = payer_attribution.movement(base, later[0], members)
        if kind != "frequency":
            attribution[kind + "6"] = payer_attribution.movement(base, later[0], groups[-2] | groups[-1])
    result["attribution"] = attribution
    return result


def build(source, fin, close_day, reference):
    return build_bundle(source, fin, close_day, reference)[NAME]


def build_bundle(source, fin, close_day, reference, first_trade=None):
    """Read the pinned history and complete daily tail once for all weekly and first-trade reports."""
    close = trade.day(close_day)
    seed = source.parent / "seed" / SEED
    tail = json.loads((source / "size-tail.json").read_text()) if close > END else {"days": []}
    daily = json.loads((source / "daily.json").read_text())
    require(daily["coverage"]["last_complete_day"] == close_day, "daily snapshot close differs")
    activity = retention_activity.Activity(close)
    days = activity.observe(chain(seed_days(seed), tail_days(tail)))
    ledger = payer_attribution.Ledger(fin["periods"], close, activity.first) if first_trade is not None else None
    weeks, groups = weekly_inputs(days, daily, fin["periods"], close, ledger)
    ends = sorted(weeks)
    require(len(ends) > 1 and all(b-a == WEEK for a, b in zip(ends, ends[1:])), "incomplete weekly history")
    rows, payer_counts = [], {}
    migrations, previous = [], None
    for i, end in enumerate(ends):
        paid = None
        if i >= 3:
            # Freeze the trailing 28 days of spend at Sunday's close, for that week's traders only.
            paid = bands(weeks[end], [weeks[d] for d in ends[i-3:i+1]], PAY_EDGES)
            payer_counts[end] = tuple(map(len, paid))
            if first_trade is not None and previous is not None:
                row = payer_migration.transition(previous, paid, activity.first, activity.reactivated[end], end)
                row["baseline"] = payer_migration.baseline_counts(rows[-1])
                migrations.append(row)
            previous = paid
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
        outputs[trade.RETENTION] = activity.first_trade_days(first_trade, FIRST_TRADE_MINIMUM)
        migration = dict(as_of=doc["as_of"], through=doc["through"], weeks=migrations)
        payer_migration.check_public(migration, doc, outputs[TRENDS])
        outputs[payer_migration.NAME] = migration
        attribution = ledger.build()
        payer_attribution.check_public(attribution, fin["periods"])
        outputs["financials"] = dict(fin, attribution=attribution)
    return outputs


def check_trends(doc):
    retention_activity.check_public(doc)


def amount_cents(value):
    require(type(value) in (float, int), "invalid amount")
    money = Decimal(str(value))
    require(money.is_finite() and money >= 0 and money.as_tuple().exponent >= -2, "invalid amount")
    return int(money * 100)


def partition_totals(rows, span):
    counts = [0] * (span + 1)
    cents = [0] * (span + 1)
    nonempty = [0] * (span + 1)
    for row in rows:
        require(set(row) == {"label", "n", "base", "active", "revenue"} and trade.count(row["n"]), "unsafe group")
        require(all(isinstance(row[key], list) and len(row[key]) == span for key in ("active", "revenue")),
                "invalid follow-up length")
        for i, (n, amount) in enumerate(zip([row["n"], *row["active"]], [row["base"], *row["revenue"]])):
            require(trade.count(n) and n <= row["n"], "invalid returning count")
            value = amount_cents(amount)
            require(n or value == 0, "nonzero dollars for an empty group")
            counts[i] += n
            cents[i] += value
            nonempty[i] += bool(n)
    # Each nonempty group can round by at most half a cent. Work in half-cents to compare totals exactly.
    ranges = [(2 * total - n, 2 * total + n) for total, n in zip(cents, nonempty)]
    return counts, ranges


def check_public(doc):
    """Allow only aggregate metrics, complete bands and completed dates."""
    require(set(doc) == {"as_of", "through", "weeks"} and isinstance(doc["weeks"], list) and doc["weeks"],
            "invalid document")
    end = trade.day(doc["through"])
    require(doc["as_of"] == trade.stamp(end), "timestamp differs from weekly close")
    expected = date(2026, 2, 1)
    for week in doc["weeks"]:
        require(set(week) == {"end", "spend", "balance", "frequency", "attribution"}
                and trade.day(week["end"]) == expected, "invalid baseline")
        span = (end - expected).days // 7
        require(span > 0 and end.weekday() == 6, "incomplete week")
        mature = expected >= date(2026, 2, 22)
        partitions = {"balance": BAL_LABELS, "spend": PAY_SPLIT if mature else (),
                      "frequency": FREQ_LABELS if mature else ()}
        totals = []
        for key, labels in partitions.items():
            rows = week[key]
            require(isinstance(rows, list) and tuple(r["label"] for r in rows) == labels, "invalid " + key + " bands")
            if rows:
                totals.append(partition_totals(rows, span))
        counts, ranges = zip(*totals)
        require(all(count[0] == counts[0][0] for count in counts), "baseline counts differ")
        require(all(count[1:] == counts[0][1:] for count in counts), "returning counts differ")
        for i, bounds in enumerate(zip(*ranges)):
            require(max(lo for lo, _ in bounds) <= min(hi for _, hi in bounds),
                    ("baseline" if i == 0 else "returning") + " dollars differ")
        check_attribution(week)
        expected += WEEK
    require(expected == end, "missing baseline")


def check_attribution(week):
    expected = {}
    for kind in ("balance", "spend", "frequency"):
        rows = week[kind]
        for i, row in enumerate(reversed(rows)):
            expected[kind + str(i)] = [row]
        if rows and kind != "frequency":
            expected[kind + "6"] = rows[-2:]
    attribution = week["attribution"]
    require(isinstance(attribution, dict) and set(attribution) == set(expected), "invalid attribution groups")
    for key, rows in expected.items():
        value = attribution[key]
        payer_attribution.check_movement(value)
        require(value["count"] == sum(r["n"] for r in rows)
                and value["back"] == sum(r["active"][0] for r in rows), "attribution counts differ")
        for field, amounts in (("prior", [r["base"] for r in rows]), ("now", [r["revenue"][0] for r in rows])):
            require(abs(amount_cents(value[field]) - sum(map(amount_cents, amounts))) <= len(rows) - 1,
                    "attribution dollars differ")
    for kind in ("balance", "spend"):
        if not week[kind]:
            continue
        combined = attribution[kind + "6"]
        for field in ("continuing", "inactive"):
            amounts = [payer_attribution.cents(attribution[kind + str(i)][field]) for i in (0, 1)]
            require(abs(payer_attribution.cents(combined[field]) - sum(amounts)) <= 1, "combined attribution dollars differ")
    # Every partition covers the same prior-week wallets. Signed movement totals
    # may differ by at most the independent rounding in each band.
    for field in ("continuing", "inactive"):
        bounds = []
        for kind in ("balance", "spend", "frequency"):
            rows = week[kind]
            if rows:
                total = sum(payer_attribution.cents(attribution[kind + str(i)][field]) for i in range(len(rows)))
                bounds.append((2 * total - len(rows), 2 * total + len(rows)))
        require(max(lo for lo, _ in bounds) <= min(hi for _, hi in bounds), "attribution dollars differ across partitions")
