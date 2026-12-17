"""Weekly aggregate movements from the same frozen payer groups as size-cohorts."""
from datetime import timedelta

from . import retention_activity, trader_cohorts as trade

NAME = "payer-migration"
PAY_SPLIT = ("<$10", "$10–<$100", "$100–<$1K", "$1K–<$10K", "$10K–<$100K", "≥$100K")
SPLITS = ("fresh", "recent", "reactivated")
WIDTH = len(PAY_SPLIT)


def transition(before, after, first, revived, end):
    """Rows are last week's payers. Columns are this week's tier or absent."""
    origins = {owner: i for i, group in enumerate(before) for owner in group}
    destinations = {owner: i for i, group in enumerate(after) for owner in group}
    for groups, wallets in ((before, origins), (after, destinations)):
        trade.require(len(groups) == WIDTH and sum(map(len, groups)) == len(wallets), "overlapping tiers")
    counts = [[0] * (WIDTH + 1) for _ in before]
    for owner, i in origins.items():
        counts[i][destinations.get(owner, WIDTH)] += 1
    arrivals = {key: [0] * WIDTH for key in SPLITS}
    monday = (end - timedelta(days=6)).toordinal()
    for owner, j in destinations.items():
        if owner in origins:
            continue
        category = "reactivated" if owner in revived else "fresh" if first[owner] >= monday else "recent"
        arrivals[category][j] += 1
    return dict(end=end.isoformat(), counts=counts, **arrivals)


def baseline_counts(prior):
    """Independent margins from the published size cohorts, including the first 28-day week."""
    return [[g["n"], g["active"][0]] for g in prior["spend"]]


def check(row, prior, trends, index):
    """Reconcile both edges of the matrix to independently published weekly figures."""
    trade.require(set(row) == {"end", "counts", "baseline", *SPLITS} and row["end"] == trends["dates"][index],
                  "invalid migration fields or date")
    trade.require(row["baseline"] == baseline_counts(prior)
                  and all(trade.count(n) for pair in row["baseline"] for n in pair), "invalid migration baseline")
    cells = row["counts"]
    trade.require(isinstance(cells, list) and len(cells) == WIDTH and tuple(g["label"] for g in prior["spend"]) == PAY_SPLIT
                  and trade.day(prior["end"]) + retention_activity.WEEK == trade.day(row["end"]), "invalid prior week")
    for i, (group, values) in enumerate(zip(prior["spend"], cells)):
        trade.require(isinstance(values, list) and len(values) == WIDTH + 1 and all(map(trade.count, values))
                      and sum(values) == group["n"] and sum(values[:-1]) == group["active"][0],
                      "origin totals differ")
        if index:
            trade.require(sum(values) == trends[f"pay{i}"][index - 1], "prior payer totals differ")
    for key in SPLITS:
        trade.require(isinstance(row[key], list) and len(row[key]) == WIDTH and all(map(trade.count, row[key]))
                      and sum(row[key]) == trends[key][index], "arrival totals differ")
    for j in range(WIDTH):
        incoming = sum(r[j] for r in cells) + sum(row[key][j] for key in SPLITS)
        trade.require(incoming == trends[f"pay{j}"][index], "destination totals differ")
    trade.require(sum(sum(r[:-1]) for r in cells) == trends["continued"][index], "return totals differ")


def check_public(doc, cohorts, trends):
    """Validate the published document against the matching cohort and activity snapshots."""
    trade.require(set(doc) == {"as_of", "through", "weeks"} and isinstance(doc["weeks"], list)
                  and doc["as_of"] == cohorts["as_of"] == trends["as_of"] == trade.stamp(trade.day(doc["through"]))
                  and doc["through"] == cohorts["through"] == trends["through"] == trends["dates"][-1],
                  "migration coverage differs")
    baselines = [w for w in cohorts["weeks"] if w["spend"]]
    trade.require(len(doc["weeks"]) == len(baselines) == len(trends["dates"]), "missing migration weeks")
    for index, (row, prior) in enumerate(zip(doc["weeks"], baselines)):
        check(row, prior, trends, index)
