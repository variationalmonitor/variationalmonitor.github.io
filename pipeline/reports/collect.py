"""Normalise every report-like post into `<store>/reports.json`.

A post is report-like when it prints `Total Volume Traded`. Telegram (the
Discord announcement, mirrored) is the main source; the X post of the same
update, when it is in the store, fills figures the Telegram post leaves blank
and is compared line by line. Where both print a figure and they differ, the
Telegram figure is kept and the difference is recorded.

Output: a JSON list, oldest first. Each record starts with
  published_at, source_url, cumulative_volume, dual_sided_oi, tvl, markets, tokens_listed
(null when not printed), then every other line the post prints, then
  id, full (a full financial update), x_url, x_published_at, filled_from_x,
  x_differences, edited, raw (the printed strings), warnings.
Amounts keep their printed sign: costs printed in parentheses are negative.
"""
from __future__ import annotations

from pathlib import Path

from sources import telegram

from . import financials, parse, xposts
from .util import parse_date, parse_time, write_json

HEAD = ("cumulative_volume", "dual_sided_oi", "tvl", "markets", "tokens_listed")
MATCH_WINDOW_DAYS = 2      # an X post and a Telegram post are the same update within this


def _read_cutoff(rec, text, published):
    """A malformed date is a report problem, never a reason to guess a window."""
    try:
        day = parse.metrics_date(text)
    except ValueError:
        rec["date_issue"] = "invalid or conflicting metrics dates"
        return
    if day is None:
        return
    if day > min(published[:10], rec["published_at"][:10]):
        rec["date_issue"] = "metrics dated after publication"
    elif day != rec.get("metrics_date", day):
        rec["date_issue"] = "sources disagree on metrics date"
    else:
        rec["metrics_date"] = day


def _dated_revision(rec, post):
    """seen_at marks when the stored text was replaced. Ignore cosmetic edits."""
    for old in reversed(post.get("revisions", [])):
        fields = parse.parse_post(old["text"])["fields"]
        try:
            same_date = parse.metrics_date(old["text"]) == rec.get("metrics_date")
        except ValueError:
            same_date = False
        if not same_date or any(fields.get(k) != rec.get(k) for k in ("cumulative_volume", *parse.FULL_REPORT_FIELDS)):
            rec["available_at"] = max(rec["published_at"], old["seen_at"])
            return


def _record(pid, when, url, parsed, edited=False, *, text=""):
    rec = {"published_at": when, "source_url": url}
    _read_cutoff(rec, text, when)
    for key in HEAD:
        rec[key] = parsed["fields"].get(key)
    for key, value in parsed["fields"].items():
        if key not in HEAD:
            rec[key] = value
    rec.update({
        "id": pid,
        "full": parse.is_full_report(parsed),
        "x_url": None,
        "x_published_at": None,
        "filled_from_x": [],
        "x_differences": {},
        "edited": bool(edited),
        "raw": dict(parsed["raw"]),
        "warnings": [],
    })
    if parsed["blank"]:
        rec["warnings"].append("printed without a figure: " + ", ".join(parsed["blank"]))
    if parsed["unmapped"]:
        rec["warnings"].append("not read: " + "; ".join("%s = %s" % (a, b) for a, b in parsed["unmapped"]))
    if parsed["duplicates"]:
        rec["warnings"].append("printed twice with different values: " + ", ".join(parsed["duplicates"]))
    return rec


def collect(store: Path, cache_dir: Path | None = None) -> list[dict]:
    posts = telegram.load(store, cache_dir)["posts"]
    records = []
    for post in posts:
        parsed = parse.parse_post(post["text"])
        if not parse.is_report(parsed):
            continue
        rec = _record("telegram:%d" % post["id"], post["time"],
                      telegram.POST_URL.format(id=post["id"]), parsed,
                      post.get("edited"), text=post["text"])
        _dated_revision(rec, post)
        records.append(rec)

    for xp in xposts.load(store):
        parsed = parse.parse_post(xp["text"])
        if not parse.is_report(parsed):
            raise ValueError("X post %s is not a report" % xp["id"])
        when = parse_time(xp["time"])
        match = None
        for rec in records:
            if rec["id"].startswith("telegram:") and rec["x_url"] is None \
                    and rec["cumulative_volume"] == parsed["fields"]["cumulative_volume"] \
                    and abs((parse_time(rec["published_at"]) - when).total_seconds()) <= MATCH_WINDOW_DAYS * 86400:
                match = rec
                break
        if match is None:
            rec = _record("x:" + xp["id"], xp["time"], xp["url"], parsed, text=xp["text"])
            rec["x_url"] = xp["url"]
            rec["x_published_at"] = xp["time"]
            records.append(rec)
            continue
        match["x_url"] = xp["url"]
        match["x_published_at"] = xp["time"]
        had_cutoff = "metrics_date" in match
        _read_cutoff(match, xp["text"], xp["time"])
        for key, value in parsed["fields"].items():
            mine = match.get(key)
            if mine is None:
                match[key] = value
                match["raw"][key] = parsed["raw"][key]
                match["filled_from_x"].append(key)
            elif mine != value:
                match["x_differences"][key] = {"telegram": mine, "x": value}
        match["full"] = all(match.get(f) is not None for f in parse.FULL_REPORT_FIELDS)
        if match["filled_from_x"] and xp["time"][:10] < match.get("metrics_date", match["published_at"][:10]):
            match["date_issue"] = "supplementary figures predate the report cutoff"
        if ((not had_cutoff and "metrics_date" in match)
                or any(k in parse.FULL_REPORT_FIELDS for k in match["filled_from_x"])):
            # Do not backdate a statement that needed its second source.
            match["available_at"] = max(match.get("available_at", match["published_at"]), xp["time"])

    records.sort(key=lambda r: r["published_at"])
    # two reports can never share a publication time; cumulative volume never falls
    for a, b in zip(records, records[1:]):
        if a["published_at"] == b["published_at"]:
            raise ValueError("duplicate report time %s" % a["published_at"])
        if b["cumulative_volume"] < a["cumulative_volume"]:
            b["warnings"].append("cumulative volume below the previous report")

    # A statement outside the established 13–15 day cadence would leave
    # uncovered or overlapping days. Stage it like an incomplete update so
    # the report alert fires. Each build retries from the original posts.
    last = None
    for rec in records:
        day = parse_date(rec.get("metrics_date") or rec["published_at"])
        if rec["full"] and last and not financials.MIN_DAYS <= (day - last).days <= financials.MAX_DAYS:
            rec.setdefault("date_issue", "report dates do not form a continuous two-week period")
        if rec.get("date_issue"):
            rec["full"] = False
            rec["warnings"].append(rec["date_issue"])
        elif rec["full"]:
            last = day
    return records


def write(store: Path, records: list[dict]) -> Path:
    path = store / "reports.json"
    write_json(path, records)
    return path
