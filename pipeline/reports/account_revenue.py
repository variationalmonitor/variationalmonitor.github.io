"""revenue_accounts.json: gross revenue by account, per calendar month, from the Protocol Treasury's spread pulls.

Input: <VM_ONCHAIN_DATA>/paying.json (pipeline/onchain: each closed month's spread pulls per account, the largest
sums, the accounts that paid half, the median, and the pulls by the month each account was first funded) and the
report periods of financials.json for the treasury share.

A month is shown when it is closed, comes after the first whole month of treasury pulls, and every one of its days
has the same treasury share, the share in force that day as spreads_daily.json dates it (the newest period's share
after the newest report). Under one share a share of the month's gross revenue is the same
share of its spread pulls, and an account's gross revenue is its spread pulls divided by the share. Every other
closed month is listed in `left_out` with the reason. No account is named.
"""
from __future__ import annotations

import calendar
import os
from datetime import date, timedelta
from pathlib import Path

from .spreads import shares_in_force
from .util import ROOT, money, read_json_or_none

ONCHAIN_DATA = Path(os.environ.get("VM_ONCHAIN_DATA") or ROOT / "data" / "onchain")
# months between the month of the revenue and the month the account was first funded: key, from, to (None = open).
# Oldest first: the base of the stack.
AGE_GROUPS = [("age_12", 12, None), ("age_6_11", 6, 11), ("age_3_5", 3, 5), ("age_1_2", 1, 2), ("age_0", 0, 0)]
# revenue: the month's implied gross revenue (its spread pulls divided by the share), the other part of per_account
MONTHLY_KEYS = (["months", "accounts", "revenue", "per_account", "median", "half", "top10", "top100", "top1000"]
                + [g[0] for g in AGE_GROUPS] + ["treasury_share"])
PAYING_COLUMNS = ["month", "payers", "spread_pulls_usd", "top10_usd", "top100_usd", "top1000_usd", "half_accounts", "median_usd"]


def month_number(month: str) -> int:
    return int(month[:4]) * 12 + int(month[5:7]) - 1


def next_month(month: str) -> str:
    y, m = int(month[:4]), int(month[5:7])
    return "%04d-%02d" % (y + m // 12, m % 12 + 1)


def days_of(month: str) -> list[str]:
    y, m = int(month[:4]), int(month[5:7])
    return ["%s-%02d" % (month, d) for d in range(1, calendar.monthrange(y, m)[1] + 1)]


def first_whole_month(first_day: str) -> str:
    """The treasury began pulling partway through its first day: the first month that starts after it."""
    start = (date.fromisoformat(first_day) + timedelta(days=1)).isoformat()
    return start[:7] if start[8:] == "01" else next_month(start[:7])


def load_paying():
    return read_json_or_none(ONCHAIN_DATA / "paying.json")


def build(fin: dict, paying: dict) -> dict:
    if not isinstance(paying, dict) or not paying.get("first_day") or paying.get("months_columns") != PAYING_COLUMNS:
        raise ValueError("paying.json missing or not in the expected shape")
    share_of = shares_in_force(fin["periods"])
    latest_end, latest_share = fin["periods"][-1]["end"], fin["periods"][-1]["treasury_share"]
    first = first_whole_month(paying["first_day"])
    by_cohort = {r["month"]: r["by_cohort"] for r in paying["revenue_by_cohort"]}
    out = {k: [] for k in MONTHLY_KEYS}
    left_out = []
    for raw in paying["months"]:
        m = dict(zip(PAYING_COLUMNS, raw))
        month = m["month"]
        shares = {share_of.get(d, latest_share if d > latest_end else None) for d in days_of(month)}
        if month < first:
            left_out.append({"month": month, "reason": "before the first whole month of treasury pulls"})
        elif None in shares:
            left_out.append({"month": month, "reason": "no reported treasury share for some of its days"})
        elif len(shares) > 1:
            left_out.append({"month": month, "reason": "the treasury share changed within the month (%s)" % ", ".join("%g" % s for s in sorted(shares))})
        else:
            share, total, n = shares.pop(), m["spread_pulls_usd"], month_number(month)
            out["months"].append(month)
            out["accounts"].append(m["payers"])
            out["revenue"].append(money(total / share))
            out["per_account"].append(money(total / share / m["payers"]))
            out["median"].append(money(m["median_usd"] / share))
            out["half"].append(m["half_accounts"])
            for k in ("10", "100", "1000"):
                out["top" + k].append(round(m["top%s_usd" % k] / total, 4))
            # accounts with no user deposit yet have no month first funded: shares are of the others' revenue
            funded = {c: v for c, v in by_cohort[month].items() if c != "none"}
            base = sum(funded.values())
            for key, lo, hi in AGE_GROUPS:
                part = sum(v for c, v in funded.items() if lo <= n - month_number(c) and (hi is None or n - month_number(c) <= hi))
                out[key].append(round(part / base, 4))
            out["treasury_share"].append(share)
    last = out["months"][-1] if out["months"] else None
    return {"as_of": "%s-01T00:00:00Z" % next_month(last) if last else None, "monthly": out, "left_out": left_out}


def check(doc, fin: dict, paying) -> list[str]:
    if not isinstance(doc, dict) or list(doc) != ["as_of", "monthly", "left_out"] or list(doc["monthly"]) != MONTHLY_KEYS:
        return ["revenue_accounts.json missing or malformed"]
    errors = []
    mo = doc["monthly"]
    n = len(mo["months"])
    if not n or any(len(mo[k]) != n for k in MONTHLY_KEYS):
        errors.append("revenue_accounts: no month, or arrays of different lengths")
    try:
        want = build(fin, paying)
    except (ValueError, KeyError, TypeError) as exc:
        return errors + ["revenue_accounts: %s" % exc]
    if want != doc:
        errors.append("revenue_accounts.json differs from a rebuild from paying.json and financials.json")
    shown, left = set(mo["months"]), {x["month"] for x in doc["left_out"]}
    if shown & left or shown | left != {m[0] for m in paying["months"]}:
        errors.append("revenue_accounts: every closed month of paying.json must be shown or left out, once")
    for i, month in enumerate(mo["months"]):
        if not 0 < mo["top10"][i] <= mo["top100"][i] <= mo["top1000"][i] <= 1:
            errors.append("revenue_accounts %s: the largest accounts' shares do not nest in 0..1" % month)
        if abs(sum(mo[g[0]][i] for g in AGE_GROUPS) - 1) > 0.0006:
            errors.append("revenue_accounts %s: the months first funded do not add up to the whole" % month)
        if abs(mo["top10"][i] - 0.5) > 0.0001 and (mo["half"][i] <= 10) != (mo["top10"][i] > 0.5):
            errors.append("revenue_accounts %s: accounts paying half (%s) against the largest ten's share %s" % (month, mo["half"][i], mo["top10"][i]))
        if abs(mo["revenue"][i] / mo["accounts"][i] - mo["per_account"][i]) > 0.011:
            errors.append("revenue_accounts %s: revenue %s over %s accounts is not per_account %s" % (month, mo["revenue"][i], mo["accounts"][i], mo["per_account"][i]))
        if not (mo["median"][i] > 0 and mo["per_account"][i] > 0 and 0 < mo["half"][i] <= mo["accounts"][i]):
            errors.append("revenue_accounts %s: a figure per account is not positive, or more accounts pay half than pay" % month)
    return errors
