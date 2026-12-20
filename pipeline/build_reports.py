#!/usr/bin/python3
"""Reports, token and research package: rebuilds its files from the store.

    /usr/bin/python3 pipeline/build_reports.py                   refresh sources, rebuild, verify
    /usr/bin/python3 pipeline/build_reports.py --offline         rebuild from the store only (no network)
    /usr/bin/python3 pipeline/build_reports.py --check           verify the written files, change nothing
    /usr/bin/python3 pipeline/build_reports.py --clob            also read Polymarket's CLOB price history (off by default)

Writes  <store>/reports.json
        site/data/financials.json, site/data/spreads_daily.json, site/data/revenue_check.json (the daily figure's
        period-by-period verification, which no page reads), site/data/token.json,
        site/data/revenue_accounts.json (gross revenue by account, per month, see reports/account_revenue.py),
        site/data/research.json (the Research Library: a plain list of pieces, see reports/research.py),
        site/data/var.json (the $VAR page beyond Polymarket, see reports/var.py),
        site/data/var_live.json (the $VAR page's launch state: {as_of, token: null} until the token trades)
Reads   pipeline/config/research/<slug>.json (one per piece); site/data/treasury.json from the on-chain
        package (run that builder first) for the on-chain inflow per period and spreads_daily.json;
        <VM_ONCHAIN_DATA>/paying.json (the on-chain aggregates) for revenue_accounts.json
Store   <store>/telegram/, <store>/polymarket/, <store>/docs/
        (<store> is .cache/store, or $VM_STORE; site/data can be moved with $VM_SITE_DATA)

Exit status is non-zero when a file could not be built or a check fails.
Python standard library only. Safe to re-run.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from pipeline.onchain import retention  # noqa: E402
from reports import account_revenue, collect, financials, research, spreads, token, size_cohorts, trader_cohorts, var, var_treasury, xposts   # noqa: E402
from reports.util import (CONFIG, SITE_DATA, STORE, TELEGRAM_CACHE, parse_time,  # noqa: E402
                          read_json_or_none, utc_now, write_json)
from sources import docs, polymarket, telegram                           # noqa: E402

DOCS_REFRESH_HOURS = 12


def say(msg: str = "") -> None:
    print(msg, flush=True)


def _strict(doc) -> bool:
    """True when doc is JSON as the gate reads it: no NaN or Infinity (Python's json would write and read them), nothing
    that is not a JSON type."""
    try:
        json.dumps(doc, allow_nan=False)
        return True
    except (TypeError, ValueError):
        return False


def write_optional(name: str, doc, empty, check):
    """Write site/data/<name>.json, one of the $VAR page's files, which must never hold the site (audit B31): `doc` when
    it is strict JSON and passes `check` (its contract: a list of errors), else `empty`, its pre-launch state, with a
    warning naming why. Returns what was written."""
    try:
        if not _strict(doc):
            raise ValueError("it holds a value that is not JSON (NaN, Infinity or another type)")
        errors = check(doc)
        if errors:
            raise ValueError("; ".join(errors))
    except Exception as exc:  # noqa: BLE001 - never holds the build
        say("::warning title=%s::%s.json could not be written as built (%s); written in its empty state"
            % (name, name, str(exc)[:160]))
        doc = empty
    write_json(SITE_DATA / ("%s.json" % name), doc)
    return doc


def write_var_live(offline: bool, now, *, with_opening=False, with_authority=False, with_retention=False):
    """Keep the hourly relay figures as of their own time through an outage. A current snapshot can retract them."""
    empty = {"as_of": var.iso_z(now), "token": None}
    state = None
    armed = False
    try:
        saved = STORE / "var" / "live_fallback.json"
        state = None if offline else var.read_relay_state()
        armed = var.public_armed(state, utc_now()) and var.read_public_arm()
        try:
            fb = var.fallback_from_state(state) if armed else None
            if fb and (not _strict(fb) or var.check_live(fb)):
                raise ValueError("the relay's figures do not satisfy the JSON contract")
        except (TypeError, ValueError, OverflowError, OSError) as exc:
            say("::warning title=var_live::the relay's figures could not be saved (%s)" % str(exc)[:160])
            fb = None
        if fb:
            write_json(saved, fb)
            live = fb
            say("VarLive the relay's figures as of %s saved" % fb["as_of"])
        else:
            last = read_json_or_none(saved)
            if armed and (last or {}).get("fallback", {}).get("launch", {}).get("public_armed") is True and var.reusable_fallback(last, state) and _strict(last) and not var.check_live(last):
                live = last
            else:
                live = empty
                if armed and var.is_relay_snapshot(state):
                    saved.unlink(missing_ok=True)   # the next offline build must respect this retraction too
    except Exception as exc:  # noqa: BLE001 - never holds the build
        say("VarLive could not be built (%s); written in its pre-launch state" % str(exc)[:160])
        live = empty
    live = write_optional("var_live", live, empty, var.check_live)
    opening = treasury_opening(live, state) if armed else None
    if with_retention:
        return live, opening, armed, retention.identity((state or {}).get("launch")) if armed else None
    if with_authority:
        return live, opening, armed
    return (live, opening) if with_opening else live


def write_var_trading(payout_identity):
    """Use the aggregate's original cutoff while the current public payout identity remains authorized."""
    empty = {"as_of": None, "token": None, "trading": {"daily": []}}
    source = Path(os.environ.get("VM_ONCHAIN_DATA") or Path(__file__).resolve().parents[1] / "data" / "onchain")
    doc = empty
    if payout_identity:
        try:
            saved = read_json_or_none(source / retention.FILE)
            if isinstance(saved, dict) and saved.get("key") == payout_identity:
                chain, contract, _, _, _, history = json.loads(payout_identity)
                candidate = saved.get("public")
                if retention.validate_public(candidate) and candidate["token"] == {"address": contract, "chain": chain, "payout_history": history}:
                    doc = candidate
        except (OSError, TypeError, ValueError):
            say("VarTrading: saved retention artifact is unavailable")
    return write_optional("var_trading", doc, empty, lambda value: [] if retention.validate_public(value) else
                          ["invalid trading retention artifact"])


def treasury_opening(live, state):
    """Use the observed first trade, including when the ledger is still warming. The venue schedule is a separate fact."""
    if var.is_relay_snapshot(state) and ("first" in state or "launch" in state or not (live or {}).get("fallback")):
        first = state.get("first")
        return first.get("trade") if isinstance(first, dict) else None
    fb = (live or {}).get("fallback")
    if fb and "first" in fb:
        first = fb["first"]
        return first.get("trade") if isinstance(first, dict) else None
    trade = ((live or {}).get("market") or {}).get("first_trade")
    return trade or var_treasury.KEEP_ORIGIN


# ------------------------------------------------------------------ refresh

def refresh_sources(now, clob: bool = False) -> None:
    say("Sources")
    try:
        r = telegram.refresh(STORE, TELEGRAM_CACHE)
        say("  telegram   %d posts (%d new, %d revised, %d pages read) checked %s"
            % (r["posts"], r["new"], r["revised"], r["pages"], r["checked_at"]))
    except Exception as exc:                       # network trouble: keep the store
        say("  telegram   refresh failed, using the store: %s" % exc)
    r = xposts.refresh(STORE)
    if r["fetched"] or r["failed"]:
        say("  x          fetched %d, failed %d" % (len(r["fetched"]), len(r["failed"])))
    for slug in (polymarket.EVENT_FDV, polymarket.EVENT_LAUNCH):
        ok = polymarket.fetch_event(STORE, slug)
        say("  polymarket %s %s" % (slug, "fetched" if ok else "fetch failed, using the store"))
    events = [polymarket.load_event(STORE, s) for s in (polymarket.EVENT_FDV, polymarket.EVENT_LAUNCH)]
    polymarket.append_snapshot(STORE, events)
    if clob:                                       # explicit opt-in only
        open_markets = [m for ev in events if ev for m in ev["markets"] if not m["closed"]]
        h = polymarket.fetch_history(STORE, open_markets)
        say("  polymarket CLOB price history: %d markets fetched, last HTTP status %s" % (h["fetched"], h["status"]))
    _, meta = docs.load(STORE)
    if meta is None or now - parse_time(meta["fetched_at"]) > timedelta(hours=DOCS_REFRESH_HOURS):
        say("  docs       %s" % ("fetched" if docs.fetch(STORE) else "fetch failed, using the store"))


# -------------------------------------------------------------------- build

def build(args) -> int:
    now = utc_now()
    failures = []
    if not args.offline:
        refresh_sources(now, clob=args.clob)

    # 1. reports.json (other packages read it)
    records = collect.collect(STORE, TELEGRAM_CACHE)
    collect.write(STORE, records)
    full = [r for r in records if r["full"]]
    say("Reports    %d report posts, %d full financial updates, newest %s -> %s"
        % (len(records), len(full), records[-1]["published_at"], STORE / "reports.json"))
    for r in records:
        for w in r["warnings"]:
            say("  %s %s: %s" % (r["published_at"][:10], r["id"], w))
        if r["filled_from_x"]:
            say("  %s %s: filled from the X post: %s" % (r["published_at"][:10], r["id"], ", ".join(r["filled_from_x"])))

    # 2. financials.json
    try:
        treasury_days, treasury_note = spreads.load_treasury(SITE_DATA)
        fin = financials.build(records, treasury_days)
        errors = financials.check(fin)
        if errors:
            raise ValueError("; ".join(errors))
        write_json(SITE_DATA / "financials.json", fin)
        say("Financials %d periods, as of %s" % (len(fin["periods"]), fin["as_of"]))
        say(financials.table(fin))
        if treasury_days is None:
            say("  on-chain treasury inflow per period: not available (%s)" % treasury_note)
    except Exception as exc:
        fin = None
        failures.append("financials.json: %s" % exc)

    # 2b. spreads_daily.json (needs the on-chain package's treasury.json)
    try:
        if fin is None:
            raise ValueError("financials.json was not built")
        daily, rows = spreads.build(fin, SITE_DATA)
        say("Spreads    implied daily spreads paid, %s to %s, treasury share %s; against reported spreads paid per period:"
            % (daily["dates"][0], daily["dates"][-1], ", ".join(sorted({"%.4g" % s for s in daily["share"]}))))
        say(spreads.table(rows))
        # the period-by-period verification of the daily figure, written whatever the periods say (never blocking)
        write_json(SITE_DATA / "revenue_check.json", spreads.reconciliation(daily, fin))
        # A period that disagrees with its report no longer stops the build (the owner, 4 Dec 2026: "warning"); only a
        # series no report period covers does, since nothing would then verify it. ci/report_alert.py warns and alerts.
        if not rows:
            raise ValueError("no report period covered")
        write_json(SITE_DATA / "spreads_daily.json", daily)
    except Exception as exc:
        failures.append("spreads_daily.json: %s" % exc)

    try:
        account_dates = read_json_or_none(SITE_DATA / "accounts.json")["dates"]
        source = Path(os.environ.get("VM_ONCHAIN_DATA") or Path(__file__).resolve().parents[1] / "data" / "onchain")
        outputs = trader_cohorts.build(source, fin, account_dates[-1])
        outputs.update(size_cohorts.build_bundle(source, fin, account_dates[-1], outputs[trader_cohorts.WEEKLY],
                                                outputs[trader_cohorts.RETENTION]))
        for name, document in outputs.items():
            write_json(SITE_DATA / (name + ".json"), document)
    except Exception as exc:
        failures.append("trader cohorts: %s" % exc)

    # 2c. revenue_accounts.json (the on-chain aggregates' spread pulls by account, at the treasury share in force)
    try:
        if fin is None:
            raise ValueError("financials.json was not built")
        rev = account_revenue.build(fin, account_revenue.load_paying())
        errors = account_revenue.check(rev, fin, account_revenue.load_paying())
        if errors:
            raise ValueError("; ".join(errors))
        write_json(SITE_DATA / "revenue_accounts.json", rev)
        mo = rev["monthly"]
        say("Accounts   gross revenue by account, %s to %s (%d months; left out: %s)" % (
            mo["months"][0], mo["months"][-1], len(mo["months"]), ", ".join(x["month"] for x in rev["left_out"]) or "none"))
    except Exception as exc:
        failures.append("revenue_accounts.json: %s" % exc)

    # 3. token.json
    try:
        posts = telegram.load(STORE, TELEGRAM_CACHE)["posts"]
        tok = token.build(STORE, posts, use_clob=args.clob)
        errors = token.check(tok)
        if errors:
            raise ValueError("; ".join(errors))
        write_json(SITE_DATA / "token.json", tok)
        token.write_points_archive(SITE_DATA / "omni-points-history.csv", tok["points"])
        say("Token      as of %s" % tok["as_of"])
        say("  FDV above strike: " + "  ".join("%s %.4f" % (s["label"], s["p"]) for s in tok["fdv"]["strikes"]))
        say("  implied median: %s; daily history %d days (%s to %s)" % (
            "{:,.2f}".format(tok["fdv"]["median"]) if tok["fdv"]["median"] is not None else "null",
            len(tok["fdv"]["history"]["dates"]),
            tok["fdv"]["history"]["dates"][0] if tok["fdv"]["history"]["dates"] else "-",
            tok["fdv"]["history"]["dates"][-1] if tok["fdv"]["history"]["dates"] else "-"))
        for m in tok["launch"]:
            say("  launch by %s: %.4f; history %d days" % (m["label"], m["p"], len(m["dates"])))
        say("  points: %d weeks (week %d to %d); allocation %s" % (
            len(tok["points"]), tok["points"][0]["week"], tok["points"][-1]["week"],
            ", ".join("%s %s" % (a["label"], a["pct"]) for a in tok["allocation"])))
    except Exception as exc:
        tok = None
        failures.append("token.json: %s" % exc)

    # 3b. var.json (the $VAR page: points announced, value per point, FDV against revenue, unlock terms)
    try:
        if tok is None or fin is None:
            raise ValueError("token.json or financials.json was not built")
        treasury_file = read_json_or_none(SITE_DATA / "treasury.json")
        if treasury_file is None:
            raise ValueError("treasury.json is missing (run the chain builder first)")
        text, _ = docs.load(STORE)
        if text is None:
            raise ValueError("docs are not in the store; run without --offline once")
        v = var.build(tok, fin, treasury_file, posts, text)
        errors = var.check(v, tok)
        if errors:
            raise ValueError("; ".join(errors))
        write_json(SITE_DATA / "var.json", v)
        p = v["points"]
        say("Var        %s points announced (to week %d, through %s; weeks never announced: %s); value per point %s; "
            "FDV to gross revenue %s; treasury inflow to FDV %s" % (
                "{:,.2f}".format(p["total"]), p["last_week"], p["through"], ", ".join(map(str, p["unannounced"])) or "none",
                v["per_point"], v["fdv_revenue"], v["inflow_fdv"]))
    except Exception as exc:
        failures.append("var.json: %s" % exc)

    # 3c. the $VAR live page's three files (specs 33 and 36). None of them can hold the build: a file that cannot be
    # made is written in its empty state and the reason said (the page then keeps its pre-launch state, takes the launch
    # facts from the relay, or shows no treasury figure)
    live, launch_at, public_armed, payout_identity = write_var_live(args.offline, now, with_retention=True)
    write_var_trading(payout_identity)
    try:
        # the launch file the page switches itself on from (spec 33): the config the launch watcher or a person fills
        launch = var.build_launch(read_json_or_none(CONFIG / "var_launch.json")) if public_armed else {}
        if launch:
            launch["public_armed"] = True
        errors = var.check_launch(launch)
        if errors:
            raise ValueError("; ".join(errors))
    except Exception as exc:  # noqa: BLE001 - an operator's typo never holds the build; the relay's facts stand
        say("VarLaunch: pipeline/config/var_launch.json is not usable (%s); written empty" % str(exc)[:160])
        launch = {}
    launch = write_optional("var_launch", launch, {}, var.check_launch)
    try:
        # the Protocol Treasury's base for the $VAR page (spec 36): read on each hour from the stored state; a failed
        # read keeps the state's last base, a missing state an empty file (the page then shows no treasury figure)
        treasury_file = read_json_or_none(SITE_DATA / "treasury.json")
        try:
            vt = var_treasury.build(STORE, treasury_file, args.offline, launch_at=launch_at)
        except Exception as e:  # noqa: BLE001 - the treasury's endpoints never hold the build
            say("VarTreasury could not be read (%s); the stored base stays" % str(e)[:160])
            vt = var_treasury.build(STORE, treasury_file, True, launch_at=launch_at)
        errors = var_treasury.check(vt)
        if errors:
            raise ValueError("; ".join(errors))
    except Exception as exc:  # noqa: BLE001 - never holds the build
        say("VarTreasury base not usable (%s); written empty" % str(exc)[:160])
        vt = {}
    vt = write_optional("var_treasury", vt, {}, lambda d: var_treasury.check(d) if d else [])
    if vt:
        say("VarTreasury block %d, as of %s: 24h $%s, today $%s" % (vt["treasury"]["block"], vt["treasury"]["as_of"],
            "{:,.0f}".format(vt["treasury"]["inflow_24h"]), "{:,.0f}".format(vt["treasury"]["today"])))

    # 4. research library: the list of pieces from their configs
    try:
        index = research.build(now)
        removed = research.write(SITE_DATA, index)
        stale = SITE_DATA / "thesis.json"          # the single Thesis page is gone
        if stale.exists():
            stale.unlink()
        errors = research.check(SITE_DATA, now)
        if errors:
            raise ValueError("; ".join(errors))
        say("research.json  %d piece(s): %s" % (len(index["pieces"]), "; ".join(
            "%s %s %s" % (p["slug"], p["status"], p["date"]) for p in index["pieces"]) or "none"))
        if removed:
            say("  removed the per-piece files: %s" % ", ".join(removed))
    except Exception as exc:
        failures.append("research: %s" % exc)

    for f in failures:
        say("FAILED     " + f)
    return 1 if failures else 0


# -------------------------------------------------------------------- check

def check() -> int:
    """Re-verify the written outputs against the store. No network, no writes."""
    errors = []

    stored = read_json_or_none(STORE / "reports.json")
    records = collect.collect(STORE, TELEGRAM_CACHE)
    if stored is None:
        errors.append("reports.json missing")
    elif stored != records:
        errors.append("reports.json differs from a fresh parse of the store")

    fin = read_json_or_none(SITE_DATA / "financials.json")
    if fin is None:
        errors.append("financials.json missing")
    elif fin.get("fixture") is True:
        errors.append("financials.json is a fixture")
    else:
        errors += financials.check(fin)
        # Reports reconstruct every statement field. The gate separately rebuilds all
        # payer movements (including this file's attribution) from the private daily ledger.
        if "attribution" not in fin:
            errors.append("financials.json is missing payer attribution")
        statement = {k: v for k, v in fin.items() if k != "attribution"}
        if statement != financials.build(records, spreads.load_treasury(SITE_DATA)[0]):
            errors.append("financials.json differs from a rebuild from reports.json and treasury.json")
        errors += spreads.check(read_json_or_none(SITE_DATA / "spreads_daily.json"), fin, SITE_DATA)
        sd, rc = read_json_or_none(SITE_DATA / "spreads_daily.json"), read_json_or_none(SITE_DATA / "revenue_check.json")
        if sd is not None and rc != spreads.reconciliation(sd, fin):
            errors.append("revenue_check.json is missing or differs from a rebuild from spreads_daily.json and financials.json")
        errors += account_revenue.check(read_json_or_none(SITE_DATA / "revenue_accounts.json"), fin, account_revenue.load_paying())

    tok = read_json_or_none(SITE_DATA / "token.json")
    if tok is None:
        errors.append("token.json missing")
    elif tok.get("fixture") is True:
        errors.append("token.json is a fixture")
    else:
        errors += token.check(tok)
        posts = telegram.load(STORE, TELEGRAM_CACHE)["posts"]
        want_points = sorted(
            ({"date": p["time"][:10], "week": int(m.group("week")),
              "accounts": int(m.group("accounts").replace(",", "")),
              "points": int(m.group("points").replace(",", ""))}
             for p in posts for m in [token.POINTS.search(p["text"])] if m),
            key=lambda r: r["week"])
        if tok["points"] != want_points:
            errors.append("token: points differ from the Telegram store")
        text, _ = docs.load(STORE)
        if text is None:
            errors.append("token: docs not in the store")
        elif tok["allocation"] != docs.allocation(text):
            errors.append("token: allocation differs from the docs in the store")
        for slug, markets in ((polymarket.EVENT_FDV, tok["fdv"]["strikes"]), (polymarket.EVENT_LAUNCH, tok["launch"])):
            ev = polymarket.load_event(STORE, slug)
            if ev is None:
                errors.append("token: %s not in the store" % slug)
                continue
            live = sorted(round(m["p"], 4) for m in ev["markets"] if not m["closed"] and m["p"] is not None)
            if live != sorted(m["p"] for m in markets):
                errors.append("token: probabilities differ from the stored %s response" % slug)
        vf, treasury_file = read_json_or_none(SITE_DATA / "var.json"), read_json_or_none(SITE_DATA / "treasury.json")
        if vf is None or fin is None or treasury_file is None or text is None:
            errors.append("var.json, financials.json, treasury.json or the docs are missing")
        else:
            errors += var.check(vf, tok)
            if vf != dict(var.build(tok, fin, treasury_file, posts, text), as_of=vf["as_of"]):
                errors.append("var.json differs from a rebuild from token.json, financials.json, treasury.json and the store")
        # the $VAR live page's three files: what is wrong with them is said, never a failed check (they cannot hold the
        # site; the gate's own checks of them are warnings, and its rehearsal check stands apart)
        notes = []
        live = read_json_or_none(SITE_DATA / "var_live.json")
        if live is None:
            notes.append("var_live.json missing")
        else:
            notes += var.check_live(live)
            if live.get("token") is not None:
                notes.append("var_live.json is in its launch state, but no launch indexer is built")
        launch = read_json_or_none(SITE_DATA / "var_launch.json")
        if launch is None:
            notes.append("var_launch.json missing")
        else:
            notes += var.check_launch(launch)
        vt = read_json_or_none(SITE_DATA / "var_treasury.json")
        notes += ["var_treasury.json missing"] if vt is None else var_treasury.check(vt)
        rr = read_json_or_none(SITE_DATA / retention.FILE)
        if not retention.validate_public(rr):
            notes.append("var_trading.json is missing or invalid")
        for n in notes:
            say("NOTE  " + n)

    errors += research.check(SITE_DATA, utc_now())

    if errors:
        for e in errors:
            say("CHECK FAILED  " + e)
        return 1
    say("check passed: reports.json, financials.json (%d periods, identities exact), spreads_daily.json, revenue_accounts.json, token.json, "
        "var.json, var_live.json, research.json (%d piece(s))" % (len(fin["periods"]), len(research.load_pieces(utc_now()))))
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--offline", action="store_true", help="rebuild from the store, no network")
    ap.add_argument("--check", action="store_true", help="verify the written files and exit")
    ap.add_argument("--clob", action="store_true", help="also read Polymarket's CLOB price history (off by default)")
    args = ap.parse_args()
    if args.check:
        if args.clob or args.offline:
            ap.error("--check runs alone")
        return check()
    return build(args)


if __name__ == "__main__":
    sys.exit(main())
