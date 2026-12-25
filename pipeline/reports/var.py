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
    announcement  the reviewed prelaunch calendar and supply, never a live switch

var_live.json, the page's launch state: the page draws its live cards when `token` is not null. Until the launch indexer
is built it is {as_of, token: null} (build_live). The shape that indexer will write is LIVE_KEYS, held by check_live;
preview/rehearsal.py writes that shape from a past launch for a preview build only. No valuation of any kind is in it:
no market cap, no FDV, no multiple, no Polymarket figure (VALUATION_KEYS; the owner, 3 Dec 2026).
"""
from __future__ import annotations

import re
from datetime import datetime, timezone

from sources import docs

from .token import COUNT, points_declaration
from .util import iso_z, parse_time, utc_now

# Announced distributions that are not in the weekly posts token.json reads. Each is read from the store's posts,
# word for word; a post that cannot be found stops the build rather than leave the total short without saying so.
EXTRA = [
    {"label": "Retroactive", "week": None, "re": r"([\d,]+(?:\.\d+)?) points have been retroactively distributed"},
    {"label": "Week 3", "week": 3, "re": r"Week 3's existing (\d+)k distribution", "scale": 1000},
    {"label": "Week 3.5", "week": None, "re": r"resulted in ([\d,]+(?:\.\d+)?) additional points"},
]
TREASURY_DAYS = 30
FINAL_POINTS_AT = "2027-01-15T00:00:00Z"
# Only a final, explicitly pre-slashing program total may supersede the
# subtotal. An outstanding balance or the size of a final week is not one.
FINAL_POINTS = re.compile(
    r"^(?:The )?final (?:total (?:of )?|number of )Omni points "
    r"(?:before|prior to) (?:any )?slashing(?: is | was |: *)"
    rf"(?P<total>{COUNT}(?:\.[0-9]{{1,2}})?)(?: points)?\.?$", re.IGNORECASE)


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
    by_week = {r["week"]: r["points"] for r in weekly}
    if len(by_week) != len(weekly):
        raise ValueError("var: duplicate weekly points")
    for row in rows:
        if row["week"] in by_week and row["points"] != by_week[row["week"]]:
            raise ValueError(f"var: conflicting amounts for {row['label']}")
    rows = [r for r in rows if r["week"] not in by_week]
    weeks = sorted({r["week"] for r in weekly} | {r["week"] for r in rows if r["week"]})
    last = weeks[-1]
    total = sum(r["points"] for r in rows) + sum(r["points"] for r in weekly)
    result = {
        "total": round(total, 2),
        "announced": rows,
        "weekly": sum(r["points"] for r in weekly),
        "weeks": len(weekly),
        "first_week": min(r["week"] for r in weekly),
        "last_week": last,
        "through": max(r["date"] for r in weekly),
        "unannounced": [w for w in range(1, last + 1) if w not in weeks],
    }
    finals = {}
    for post in posts:
        match = FINAL_POINTS.fullmatch(points_declaration(post["text"]))
        if match and parse_time(post["time"]) >= parse_time(FINAL_POINTS_AT):
            amount = _num(match["total"])
            day = parse_time(post["time"]).date().isoformat()
            finals[amount] = max(day, finals.get(amount, day))
    if len(finals) == 1:
        amount, day = next(iter(finals.items()))
        if amount >= result["total"] and day >= result["through"]:
            result.update(total=amount, through=day, final_before_slashing=True)
    return result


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


def announcement(terms: dict, share: float) -> dict | None:
    """Display only. https://x.com/variational_io/status/2136226676518363566

    The 24 Dec post accompanies the reviewed split schedule. No times were
    given for either delivery or the burn. Never copy these into var_launch.
    """
    if (terms.get("status") or terms.get("reserve") != "first_year_grants_excluding_liquidity_loans"
            or share != 0.32 or terms.get("genesis_unlocked") != 1):
        return None
    supply = 1_000_000_000
    return {
        "as_of": "2026-12-24T22:25:03Z",
        "supply": supply, "genesis_tokens": round(supply * share),
        "dates": {
            "initial_cutoff": "2027-01-07T00:00:00Z",
            "final_points": FINAL_POINTS_AT,
            "tge": "2027-01-20",
            "late_cutoff": "2027-02-27T00:00:00Z",
            "follow_up": "2027-03-01",
            "burn": "2027-03-04",
        },
    }


def build(token: dict, financials: dict, treasury: dict, posts: list[dict], docs_text: str) -> dict:
    if token["allocation"] != docs.allocation(docs_text):
        raise ValueError("var: allocation differs from the documentation")
    alloc = {a["label"].lower(): a["pct"] for a in token["allocation"]}
    share = alloc.get("genesis distribution")
    if share is None:
        raise ValueError("var: no Genesis Distribution in the allocation")
    try:
        terms = docs.unlocks(docs_text)
    except docs.UnknownUnlockTerms:
        # Never keep an obsolete schedule or make a new one up. The verified
        # allocation, points and other pages are independent of release timing.
        terms = {"status": "unverified"}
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
        "announcement": announcement(terms, share),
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
        "unlock": {"rows": [dict(a) for a in token["allocation"]], **terms},
    }


def check(var: dict, token: dict) -> list[str]:
    errors = []
    keys = ["as_of", "points", "genesis_share", "fdv", "per_point", "revenue", "revenue_end", "inflow", "inflow_through",
            "fdv_revenue", "inflow_fdv", "history", "calc", "unlock", "announcement"]
    if sorted(var) != sorted(keys):
        return ["var: top-level keys %s" % sorted(var)]
    p = var["points"]
    if {r["week"] for r in p["announced"]} & {r["week"] for r in token["points"]}:
        errors.append("var: a week was counted twice")
    subtotal = round(sum(r["points"] for r in p["announced"]) + p["weekly"], 2)
    if p.get("final_before_slashing") is True:
        if p["total"] < subtotal or p["through"] < FINAL_POINTS_AT[:10]:
            errors.append("var: invalid final pre-slashing total")
    elif abs(subtotal - p["total"]) > 0.01:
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
    unlock = var["unlock"]
    share = next((a["pct"] for a in token["allocation"] if a["label"].lower() == "genesis distribution"), None)
    if var["genesis_share"] != share or var["announcement"] != announcement(unlock, share):
        errors.append("var: supply or calendar differs from the reviewed announcement")
    if unlock["rows"] != token["allocation"]:
        errors.append("var: unlock rows differ from token.json")
    if abs(sum(r["pct"] for r in unlock["rows"]) - 1) > 1e-9:
        errors.append("var: unlock rows do not sum to 1")
    if "status" in unlock and (unlock["status"] != "unverified" or set(unlock) != {"status", "rows"}):
        errors.append("var: unverified unlocks must omit all terms")
    return errors


# ------------------------------------------------------------------ launch state (var_live.json)

LIVE_KEYS = ["as_of", "token", "market", "candles", "events", "claims_latest", "chain", "genesis", "burn", "did", "bands", "top",
             "hourly", "daily", "holders"]
VALUATION_KEYS = {"market_cap", "fdv", "polymarket", "valuation", "multiple", "mcap", "implied"}
WHERE = ["held", "locked", "exchange", "pool", "elsewhere"]
_STAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z")
_DAY = re.compile(r"\d{4}-\d{2}-\d{2}")


# ------------------------------------------------------------------ the launch file (var_launch.json, spec 33)

LAUNCH_VENUES = {"bybit", "binance", "okx", "upbit", "bithumb", "coinbase", "kucoin", "gate", "bitget", "mexc", "hyperliquid"}   # the relay's (relay/venues.js)
_LAUNCH_AT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z")


def _valid_launch_time(value):
    if not isinstance(value, str) or not _LAUNCH_AT.fullmatch(value):
        return False
    try:
        datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ" if len(value) == 20 else "%Y-%m-%dT%H:%MZ")
    except ValueError:
        return False
    return True


# a venue's symbol: the relay's own pattern (relay/venues.js SYMBOL, entry 13): letters, digits and - _ / . : @, 1 to 40,
# at least one letter or digit
_SYMBOL = re.compile(r"(?=.*[A-Za-z0-9])[A-Za-z0-9@._:/-]{1,40}")


def _followed(v) -> bool:
    """A venue the relay follows: one of its adapters and a symbol of its shape (relay/worker.js factsOf)."""
    return (isinstance(v, dict) and isinstance(v.get("venue"), str) and v["venue"] in LAUNCH_VENUES
            and isinstance(v.get("symbol"), str) and bool(_SYMBOL.fullmatch(v["symbol"])))
_ADDR = re.compile(r"0x[0-9a-fA-F]{40}")


def build_launch(cfg: dict | None) -> dict:
    """The launch file the page switches itself on from (site/js/launch.js), from pipeline/config/var_launch.json, which
    the launch watcher or a person fills: `at` (UTC), `venues` [{venue, symbol}], and when known `chain` {name,
    explorer, rpc, decimals}, `token`, `distributor`, `burn`, `from_block` (where the token's history starts), `from_time`
    (that block's time), `supply`. Empty ({}) until the launch is announced: the page is the before-launch page."""
    if not cfg:
        return {}
    # only the venues the relay follows (relay/worker.js factsOf: an adapter's own name, a symbol of SYMBOL's shape)
    out = {"venues": [{"venue": v["venue"], "symbol": v["symbol"]} for v in cfg.get("venues", []) if _followed(v)]}
    # the time is optional, as for the relay (relay/worker.js factsOf), which opens the venues at once without one
    if cfg.get("at") not in (None, ""):
        out["at"] = cfg["at"]
    for k in ("chain", "token", "distributor", "burn", "from_block", "from_time", "supply"):
        if cfg.get(k) is not None:
            out[k] = cfg[k].lower() if k in ("token", "distributor", "burn") else cfg[k]
    return out


def check_launch(doc) -> list[str]:
    """The launch file's contract (empty = pass): what the page reads, well formed, and never a valuation."""
    if not isinstance(doc, dict):
        return ["var_launch: not an object"]
    if not doc:
        return []
    errors = []
    banned = sorted(_keys(doc, set()) & VALUATION_KEYS)
    if banned:
        errors.append("var_launch: carries a valuation (%s)" % ", ".join(banned))
    unknown = sorted(set(doc) - {"at", "venues", "chain", "token", "distributor", "burn", "from_block", "from_time", "supply", "public_armed"})
    if unknown:
        errors.append("var_launch: unknown keys %s" % ", ".join(unknown))
    if "public_armed" in doc and doc["public_armed"] is not True:
        errors.append("var_launch: public_armed must be true when present")
    # the relay's rule (relay/worker.js factsOf; tests/fixtures/launch_facts.json): the time may be left out (the venues
    # open at once), and a venue is followed with a symbol of the relay's shape (_SYMBOL; Hyperliquid's index `@107`)
    if "at" in doc and not _valid_launch_time(doc["at"]):
        errors.append("var_launch: `at` is not a UTC time (2026-12-10T12:00Z)")
    venues = doc.get("venues")
    if not isinstance(venues, list) or not any(_followed(v) for v in venues):
        errors.append("var_launch: `venues` must name a venue the page reads (%s) and its symbol" % ", ".join(sorted(LAUNCH_VENUES)))
    for k in ("token", "distributor", "burn"):
        if k in doc and not (isinstance(doc[k], str) and _ADDR.fullmatch(doc[k])):
            errors.append("var_launch: `%s` is not an address" % k)
    if ("token" in doc) != ("chain" in doc):
        errors.append("var_launch: `token` and `chain` come together")
    c = doc.get("chain")
    if c is not None and (not isinstance(c, dict) or not isinstance(c.get("name"), str)
                          or not all(isinstance(u, str) and u.startswith("https://") for u in c.get("rpc", []))):
        errors.append("var_launch: `chain` needs a name and https endpoints")
    if "from_block" in doc and not (isinstance(doc["from_block"], int) and doc["from_block"] > 0):
        errors.append("var_launch: `from_block` is not a block number")
    if "from_time" in doc and not _valid_launch_time(doc["from_time"]):
        errors.append("var_launch: `from_time` is not a UTC time")
    return errors


def build_live(now=None) -> dict:
    """The launch state before launch: the page stays in its before-launch state."""
    return {"as_of": iso_z(now or utc_now()), "token": None}


def _keys(node, out):
    if isinstance(node, dict):
        for k, v in node.items():
            out.add(str(k).lower())
            _keys(v, out)
    elif isinstance(node, list):
        for v in node:
            _keys(v, out)
    return out


def _close(a, b, tol):
    return a is not None and b is not None and abs(a - b) <= tol * max(1.0, abs(b))


RELAY_STATE = "https://varmonitor.xyz/live/state.json"
PUBLIC_ARM = "https://varmonitor.xyz/live/var-arm"


def _relay_version(value) -> bool:
    # The browser orders snapshots with this counter. Booleans and integers outside its exact range are unusable.
    return type(value) is int and 0 <= value <= 2**53 - 1


def fallback_from_state(state) -> dict | None:
    """var_live.json once the token trades (spec 48): the relay's current figures as the hourly publish job saves them, for
    a reader whose socket and snapshot both fail: the time they are of, the token's facts, and under `fallback` the
    relay's own parts (lg, lgl, lgs, tk, market, launch, and `first` where it sends one) exactly as the relay sends them.
    None when the relay names no token or its ledger has given nothing yet (then nothing is saved)."""
    if not isinstance(state, dict):
        return None
    launch, lg = state.get("launch"), state.get("lg")
    if not isinstance(launch, dict) or not launch.get("token") or not isinstance(lg, dict) or not lg.get("ts"):
        return None
    at = state.get("at")
    at_iso = iso_z(datetime.fromtimestamp(at / 1000, timezone.utc)) if isinstance(at, (int, float)) else lg["ts"]
    # relay5's `first` (the first trade and the launch price, audit B06) is kept where the relay sends it; a relay4 state
    # has none, and the file then names none, so the page reads it as it always has
    first = {"first": state["first"]} if "first" in state else {}
    epoch = {"epoch": state["epoch"]} if isinstance(state.get("epoch"), str) and state["epoch"] else {}
    if epoch and _relay_version(state.get("ver")):
        epoch["ver"] = state["ver"]
    return {"as_of": lg["ts"], "token": {"contract": launch["token"], "chain": launch.get("chain"), "distributor": launch.get("distributor")},
            "fallback": {"at": at_iso, **epoch, **{k: state.get(k) for k in ("lg", "lgl", "lgs", "tk", "market", "launch")}, **first}}


def is_relay_snapshot(state) -> bool:
    if not isinstance(state, dict):
        return False
    return ("launch" in state and "lg" in state) or (state.get("t") == "snap" and any(k in state for k in ("epoch", "launch", "first")))


def public_armed(state, now) -> bool:
    """Only a recent public relay observation can authorize a published token artifact."""
    if not is_relay_snapshot(state):
        return False
    launch, src, at = state.get("launch"), state.get("src"), state.get("at")
    if not isinstance(launch, dict) or launch.get("public_armed") is not True or not isinstance(src, dict) or src.get("role") != "live":
        return False
    return type(at) in (int, float) and -2 <= now.timestamp() - at / 1000 <= 60


def _token_identity(facts, address):
    """The relay reader follows this chain, token and distributor. EVM address case is immaterial."""
    if not isinstance(facts, dict):
        return None
    chain, token, distributor = facts.get("chain"), facts.get(address), facts.get("distributor")
    if not isinstance(chain, str) or not chain or not isinstance(token, str) or not token:
        return None
    if distributor is not None and not isinstance(distributor, str):
        return None
    return chain.lower(), token.lower(), (distributor or "").lower()


def reusable_fallback(live, state) -> bool:
    """Can these dated figures still describe the relay? Old files with no epoch need one fresh snapshot to establish it."""
    fb = live.get("fallback") if isinstance(live, dict) else None
    if not isinstance(fb, dict) or not isinstance(fb.get("epoch"), str) or not fb["epoch"]:
        return False
    identity = _token_identity(fb.get("launch"), "token")
    if not identity or identity != _token_identity(live.get("token"), "contract"):
        return False
    if not is_relay_snapshot(state):       # offline, no answer, or a response without the snapshot envelope
        return True
    if state.get("epoch") != fb["epoch"] or ("launch" in state and _token_identity(state["launch"], "token") != identity):
        return False
    if "first" in state and ("first" not in fb or state["first"] != fb["first"]):
        return False
    return all(k not in state or state[k] is not None or fb.get(k) is None for k in ("lg", "lgl", "lgs", "tk", "market"))


def read_relay_state(url=RELAY_STATE, timeout=10):
    """The relay's snapshot over HTTP (a short timeout); None when it does not answer."""
    import json as _json
    import urllib.request as _u
    try:
        headers = {"User-Agent": "variationalmonitor-publish/1.0", "Cache-Control": "no-cache", "Pragma": "no-cache"}
        with _u.urlopen(_u.Request(url, headers=headers), timeout=timeout) as r:
            return _json.loads(r.read().decode("utf-8"))
    except Exception:  # noqa: BLE001 - the relay never holds the build
        return None


def read_public_arm(url=PUBLIC_ARM, timeout=3) -> bool:
    """Check current operator authorization independently of the possibly cached relay snapshot."""
    result = read_relay_state(url, timeout)
    return isinstance(result, dict) and result.get("public_armed") is True


def check_live(live: dict) -> list[str]:
    """The launch state's contract, for the pipeline's file and the preview's rehearsal file alike (empty = pass)."""
    if not isinstance(live, dict):
        return ["var_live: not an object"]
    if "fallback" in live:
        # the relay's figures saved by the publish job: its time, the token, and the relay's own parts
        fb = live.get("fallback") or {}
        bad = [] if _STAMP.match(str(live.get("as_of", ""))[:16] + "Z") or isinstance(live.get("as_of"), str) else ["var_live: as_of"]
        if not (live.get("token") or {}).get("contract"):
            bad.append("var_live: the fallback names no token")
        if not isinstance(fb.get("lg"), dict):
            bad.append("var_live: the fallback carries no ledger figures")
        if "ver" in fb and (not isinstance(fb.get("epoch"), str) or not fb["epoch"] or not _relay_version(fb["ver"])):
            bad.append("var_live: invalid relay epoch or version")
        if sorted(_keys(live, set()) & VALUATION_KEYS):
            bad.append("var_live: a valuation key")
        return bad
    banned = sorted(_keys(live, set()) & VALUATION_KEYS)
    if banned:
        return ["var_live: carries a valuation (%s)" % ", ".join(banned)]
    if live.get("token") is None:
        return [] if sorted(live) == ["as_of", "token"] else ["var_live: before launch it holds only as_of and token"]
    lacking = [k for k in LIVE_KEYS if k not in live]
    if lacking:
        return ["var_live: lacks %s" % ", ".join(lacking)]
    errors = []
    tok, m, g, b, did, hr, dy = (live[k] for k in ("token", "market", "genesis", "burn", "did", "hourly", "daily"))
    supply = tok.get("supply")
    ts = hr.get("ts") or []
    if not ts or ts != sorted(set(ts)) or not all(_STAMP.fullmatch(t or "") for t in ts):
        errors.append("var_live: hourly.ts is not ascending UTC hours")
    for k in ("claimed_share", "held_share", "holders"):
        if len(hr.get(k) or []) != len(ts):
            errors.append("var_live: hourly.%s has %d values for %d hours" % (k, len(hr.get(k) or []), len(ts)))
    dates = dy.get("dates") or []
    if not dates or not all(_DAY.fullmatch(d or "") for d in dates) or dates != sorted(set(dates)):
        errors.append("var_live: daily.dates is not ascending UTC days")
    for k in ("burned",):
        if len(dy.get(k) or []) != len(dates):
            errors.append("var_live: daily.%s has %d values for %d days" % (k, len(dy.get(k) or []), len(dates)))
    for name, c in (live["candles"] or {}).items():
        n = len(c.get("ts") or [])
        if any(len(c.get(k) or []) != n for k in "ohlcv") or c.get("ts") != sorted(set(c.get("ts") or [])):
            errors.append("var_live: candles.%s is not aligned ascending candles" % name)
        elif any(not (c["l"][i] <= min(c["o"][i], c["c"][i]) <= max(c["o"][i], c["c"][i]) <= c["h"][i]) for i in range(n)):
            errors.append("var_live: candles.%s has a candle whose high and low do not hold its open and close" % name)
    if errors:
        return errors
    share = hr["claimed_share"]
    if any(y < x - 1e-9 for x, y in zip(share, share[1:])):
        errors.append("var_live: hourly.claimed_share is cumulative but falls")
    if any(h > c + 1e-6 for h, c in zip(hr["held_share"], share)):
        errors.append("var_live: hourly.held_share exceeds the share claimed")
    if not g.get("tokens") or not _close(g["claimed"] / g["tokens"], g["share"], 1e-4):
        errors.append("var_live: genesis.share is not claimed / tokens")
    if share and not _close(share[-1], g["share"], 1e-4):
        errors.append("var_live: hourly.claimed_share does not end at genesis.share")
    if g["claimed"] and not _close(g["held"] / g["claimed"], g["held_share"], 1e-4):
        errors.append("var_live: genesis.held_share is not held / claimed")
    if hr["held_share"] and not _close(hr["held_share"][-1], g["held"] / g["tokens"], 1e-4):
        errors.append("var_live: hourly.held_share does not end at genesis.held / tokens")
    if not _close(sum(dy["burned"]), b["tokens"], 1e-6):
        errors.append("var_live: burn.tokens is not the sum of daily.burned")
    if not supply or not _close(b["tokens"] / supply, b["share"], 1e-4):
        errors.append("var_live: burn.share is not burn.tokens / token.supply")
    burns = b.get("list") or []
    if not _close(sum(x["tokens"] for x in burns), b["tokens"], 1e-6):
        errors.append("var_live: burn.list does not add up to burn.tokens")
    if [x["ts"] for x in burns] != sorted((x["ts"] for x in burns), reverse=True):
        errors.append("var_live: burn.list is not newest first")
    end = parse_time(live["as_of"])
    in_last = lambda days: sum(x["tokens"] for x in burns if (end - parse_time(x["ts"])).total_seconds() <= days * 86400)
    if not _close(in_last(1), b["last_24h"], 1e-6):
        errors.append("var_live: burn.last_24h is not the burns of the 24 hours to as_of")
    if not _close(in_last(1) / 24, b["per_hour"], 1e-6):
        errors.append("var_live: burn.per_hour is not the last 24 hours / 24")
    if not _close(in_last(7) / 7, b["per_day"], 1e-6):
        errors.append("var_live: burn.per_day is not the last 7 days / 7")
    rows = did.get("rows") or []
    if [r.get("key") for r in rows] != WHERE:
        errors.append("var_live: did rows are not %s" % ", ".join(WHERE))
    elif abs(sum(r["share"] for r in rows) - 1) > 1e-3 or not _close(sum(r["tokens"] for r in rows), g["claimed"], 1e-4):
        errors.append("var_live: did rows do not add up to the tokens claimed")
    elif not _close(rows[0]["tokens"] + rows[1]["tokens"], g["held"], 1e-4):
        errors.append("var_live: held and locked do not add up to genesis.held")
    bands = live["bands"]
    if sum(x["recipients"] for x in bands["rows"]) != g["recipients"] or not _close(sum(x["tokens"] for x in bands["rows"]), g["claimed"], 1e-4):
        errors.append("var_live: the allocation bands do not add up to the recipients and the tokens claimed")
    if bands.get("median") != g.get("median"):
        errors.append("var_live: bands.median is not genesis.median")
    top = live["top"]
    if [r["tokens"] for r in top] != sorted((r["tokens"] for r in top), reverse=True):
        errors.append("var_live: top is not ranked by tokens received")
    for r in top:
        if r["held"] > r["tokens"] + 1e-6 or not _close(r["tokens"] / g["tokens"], r["share"], 1e-3):
            errors.append("var_live: a top row holds more than it received, or its share is not tokens / genesis.tokens")
            break
        w = r.get("where") or {}
        if sorted(w) != sorted(WHERE) or (r["tokens"] > 0 and abs(sum(w.values()) - 1) > 2e-3):
            errors.append("var_live: a top row's where does not split its claim")
            break
    c = live["candles"]
    last = max((x for x in (("m1", 60), ("m5", 300), ("h1", 3600)) if c.get(x[0], {}).get("ts")),
               key=lambda x: parse_time(c[x[0]]["ts"][-1]).timestamp() + x[1], default=None)
    if last is None or not _close(c[last[0]]["c"][-1], m["price"], 1e-9):
        errors.append("var_live: market.price is not the last closed candle's close")
    if c.get("m5", {}).get("c") and not _close(m["launch_price"], c["m5"]["c"][0], 1e-9):
        errors.append("var_live: market.launch_price is not the first five-minute close")
    if not _close(m["price"] / m["launch_price"] - 1, m["since_launch"], 1e-4):
        errors.append("var_live: market.since_launch is not price / launch_price - 1")
    if m["low"] is not None and m["high"] is not None and not m["low"] <= m["high"]:
        errors.append("var_live: market.low is above market.high")
    cl = live["claims_latest"]
    if [x["ts"] for x in cl] != sorted((x["ts"] for x in cl), reverse=True) or len(cl) > 5:
        errors.append("var_live: claims_latest is not the latest claims, newest first")
    if not isinstance(live["chain"].get("block"), int):
        errors.append("var_live: chain.block, the block live events are counted from, is not a block number")
    hd = live["holders"]
    if hd["count"] != hr["holders"][-1] or sum(x["holders"] for x in hd["bands"]) != hd["count"]:
        errors.append("var_live: holders.count is not the last hourly count, or the balance bands do not add up to it")
    if [x["balance"] for x in hd["top"]] != sorted((x["balance"] for x in hd["top"]), reverse=True):
        errors.append("var_live: holders.top is not ranked by balance")
    if supply and any(not _close(x["balance"] / supply, x["share"], 1e-3) for x in hd["top"]):
        errors.append("var_live: a largest holder's share is not its balance / token.supply")
    if any(not {"ts", "label", "on"} <= set(e) or e["on"] not in ("price", "claimed") for e in live["events"]):
        errors.append("var_live: an event lacks its time, label or chart")
    return errors
