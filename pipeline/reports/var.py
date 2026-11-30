"""var.json: the $VAR page's figures beyond the Polymarket markets (token.json).

Built every run from files already built in this run and from the store:
  points        the points Variational has announced, in full: the retroactive distribution (17 Dec 2025), Week 3 and
                its Week 3.5 correction (posts of 2 and 6 Jan 2026), and every weekly distribution in token.json. Weeks
                that were distributed but never announced with a figure are listed in `points.unannounced`; referral
                points, boosts and campaign points are not published as totals and are not in it.
  fdv           Polymarket-implied FDV one day after launch, now (token.json fdv.median)
  per_point     value per point at that FDV: fdv x Genesis Distribution share / points.total
  revenue       gross revenue annualised: the latest two-week period x 26 (financials.json annualised.spreads_paid)
  inflow        Protocol Treasury inflow annualised: the last 30 days x 365 / 30 (treasury.json inflow)
  fdv_revenue   fdv / revenue (times)
  inflow_fdv    inflow / fdv (share)
  history       the last two per day of the Polymarket FDV history, each day against the revenue and inflow known then
  calc          what the calculator offers: Polymarket's strikes as other FDVs, the Genesis Distribution share
  unlock        the $VAR docs' unlock terms, as far as they are fixed
"""
from __future__ import annotations

import re

from sources import docs

from .util import iso_z, parse_time

# Announced distributions that are not in the weekly posts token.json reads. Each is read from the store's posts,
# word for word; a post that cannot be found stops the build rather than leave the total short without saying so.
EXTRA = [
    {"label": "Retroactive", "week": None, "re": r"([\d,]+(?:\.\d+)?) points have been retroactively distributed"},
    {"label": "Week 3", "week": 3, "re": r"Week 3's existing (\d+)k distribution", "scale": 1000},
    {"label": "Week 3.5", "week": None, "re": r"resulted in ([\d,]+(?:\.\d+)?) additional points"},
]
TREASURY_DAYS = 30


def _num(text: str) -> float:
    return float(text.replace(",", ""))


def announced(posts: list[dict], weekly: list[dict]) -> dict:
    """The points Variational has announced: the EXTRA posts plus token.json's weekly rows."""
    rows = []
    for x in EXTRA:
        hit = next(((p, m) for p in posts for m in [re.search(x["re"], p.get("text", ""))] if m), None)
        if hit is None:
            raise ValueError("var: the %s points post is not in the store" % x["label"])
        post, m = hit
        rows.append({"label": x["label"], "week": x["week"], "date": post["time"][:10],
                     "points": round(_num(m.group(1)) * x.get("scale", 1), 2)})
    if not weekly:
        raise ValueError("var: token.json has no weekly points")
    weeks = sorted({r["week"] for r in weekly} | {r["week"] for r in rows if r["week"]})
    last = weeks[-1]
    total = sum(r["points"] for r in rows) + sum(r["points"] for r in weekly)
    return {
        "total": round(total, 2),
        "announced": rows,
        "weekly": sum(r["points"] for r in weekly),
        "weeks": len(weekly),
        "first_week": min(r["week"] for r in weekly),
        "last_week": last,
        "through": max(r["date"] for r in weekly),
        "unannounced": [w for w in range(1, last + 1) if w not in weeks],
    }


def per_point(fdv, share, points):
    """Value of one point: FDV x the Genesis Distribution's share of supply / points. None when an input is missing."""
    if fdv is None or share is None or not points:
        return None
    return fdv * share / points


def trailing_inflow(dates: list[str], inflow: list, upto: str, days: int = TREASURY_DAYS):
    """The Protocol Treasury's inflow over the `days` days ending on the last day on or before `upto`, scaled to a
    year. None when fewer than `days` days are on file by then."""
    idx = [i for i, d in enumerate(dates) if d <= upto and inflow[i] is not None]
    if not idx:
        return None
    z = idx[-1]
    if z < days - 1:
        return None
    window = [v for v in inflow[z - days + 1: z + 1] if v is not None]
    return sum(window) * 365 / days


def annual_revenue(periods: list[dict], upto: str):
    """Gross revenue of the latest two-week period ending on or before `upto`, times 26, and that period's end."""
    known = [p for p in periods if p["end"] <= upto and p.get("spreads_paid") is not None]
    if not known:
        return None, None
    p = known[-1]
    return p["spreads_paid"] * 26, p["end"]


def _ratio(a, b, places):
    return round(a / b, places) if a is not None and b else None


def build(token: dict, financials: dict, treasury: dict, posts: list[dict], docs_text: str) -> dict:
    alloc = {a["label"].lower(): a["pct"] for a in token["allocation"]}
    share = alloc.get("genesis distribution")
    if share is None:
        raise ValueError("var: no Genesis Distribution in the allocation")
    terms = docs.unlocks(docs_text)
    pts = announced(posts, token["points"])

    fdv = token["fdv"]["median"]
    days = [d for d, v in zip(treasury["dates"], treasury["inflow"]) if v is not None]
    inflow = trailing_inflow(treasury["dates"], treasury["inflow"], days[-1]) if days else None
    revenue, rev_end = annual_revenue(financials["periods"], "9999-12-31")
    if revenue is not None and financials.get("annualised", {}).get("spreads_paid") not in (None, revenue):
        raise ValueError("var: annualised gross revenue differs from financials.json's")

    hd, hm = token["fdv"]["history"]["dates"], token["fdv"]["history"]["median"]
    history = {"dates": hd, "fdv": hm, "fdv_revenue": [], "inflow_fdv": []}
    for d, f in zip(hd, hm):
        r, _ = annual_revenue(financials["periods"], d)
        i = trailing_inflow(treasury["dates"], treasury["inflow"], d)
        history["fdv_revenue"].append(_ratio(f, r, 2))
        history["inflow_fdv"].append(_ratio(i, f, 4))

    pp = per_point(fdv, share, pts["total"])
    as_of = max(parse_time(token["as_of"]), parse_time(financials["as_of"]), parse_time(treasury["as_of"]))
    return {
        "as_of": iso_z(as_of),
        "points": pts,
        "genesis_share": share,
        "fdv": fdv,
        "per_point": round(pp, 4) if pp is not None else None,
        "revenue": round(revenue, 2) if revenue is not None else None,
        "revenue_end": rev_end,
        "inflow": round(inflow, 2) if inflow is not None else None,
        "inflow_through": days[-1] if days else None,
        "fdv_revenue": _ratio(fdv, revenue, 2),
        "inflow_fdv": _ratio(inflow, fdv, 4),
        "history": history,
        "calc": {"strikes": [{"label": s["label"], "fdv": s["strike"], "p": s["p"]} for s in token["fdv"]["strikes"]]},
        "unlock": {
            "rows": [{"label": a["label"], "pct": a["pct"]} for a in token["allocation"]],
            "genesis_unlocked": terms["genesis_unlocked"],
            "reserve": terms["reserve"],
            "team_lock_months": terms["team_lock_months"],
            "team_min_years": terms["team_min_years"],
        },
    }


def check(var: dict, token: dict) -> list[str]:
    errors = []
    keys = ["as_of", "points", "genesis_share", "fdv", "per_point", "revenue", "revenue_end", "inflow", "inflow_through",
            "fdv_revenue", "inflow_fdv", "history", "calc", "unlock"]
    if sorted(var) != sorted(keys):
        return ["var: top-level keys %s" % sorted(var)]
    p = var["points"]
    if abs(sum(r["points"] for r in p["announced"]) + p["weekly"] - p["total"]) > 0.01:
        errors.append("var: points.total is not the sum of its parts")
    if p["weekly"] != sum(r["points"] for r in token["points"]):
        errors.append("var: weekly points differ from token.json")
    if var["fdv"] != token["fdv"]["median"]:
        errors.append("var: fdv differs from token.json's median")
    want = per_point(var["fdv"], var["genesis_share"], p["total"])
    if (want is None) != (var["per_point"] is None) or (want is not None and abs(round(want, 4) - var["per_point"]) > 1e-9):
        errors.append("var: per_point does not follow from fdv, share and points")
    h = var["history"]
    if not all(len(h[k]) == len(h["dates"]) for k in ("fdv", "fdv_revenue", "inflow_fdv")):
        errors.append("var: history arrays misaligned")
    if h["dates"] and h["dates"] == token["fdv"]["history"]["dates"] and h["fdv"] != token["fdv"]["history"]["median"]:
        errors.append("var: history fdv differs from token.json")
    if abs(sum(r["pct"] for r in var["unlock"]["rows"]) - 1) > 1e-9:
        errors.append("var: unlock rows do not sum to 1")
    return errors
