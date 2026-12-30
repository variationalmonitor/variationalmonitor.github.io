#!/usr/bin/python3
"""The deploy gate for Variational Monitor: numbers first, then the page. Python standard library only.

    /usr/bin/python3 qa/gate.py                         check site/data against the store (local layout)
    /usr/bin/python3 qa/gate.py --render                also run qa/render.mjs (Playwright) and merge its findings
    /usr/bin/python3 qa/gate.py --previous DIR          compare history with the previously deployed files
                                                        (DIR is what `ci/live.py fetch --out DIR` wrote; a site
                                                        that serves no build there fails, see check_history)
    /usr/bin/python3 qa/gate.py --previous DIR --first-deploy   by hand only, for a first deployment to a new address
    /usr/bin/python3 qa/gate.py --now 2026-11-22T10:00:00Z   freshness against a fixed time (testing)

Exit status is 1 when any blocking check fails, otherwise 0. Warnings never change the exit status.
Writes <out>/report.md and <out>/report.json ({"numbers_ok", "page_ok", "blocking", "warnings"}); the publish
job reads report.json: the store is saved when numbers_ok, the site is deployed only when everything passed.

Blocking
  builders     every builder's own --check
  files        every contract file present, strict JSON, no "fixture": true anywhere, as_of on every file
  schema       contract keys, aligned arrays, ascending dates, group and class keys, rounding, value ranges
  identities   recomputed here, not by the builders: split sums (volume_daily.split: crypto + TradFi = total),
               long + short, statement identities, per-dollar figures, flow legs, tiers, match rate
  ties         across files and against the raw store: oi_daily against the listings' long and short,
               olp_market against oi_daily and the listings, peers against oi_daily, markets_listed against
               the listings, markets_latest against the newest raw snapshot (every figure, quotes recomputed with
               the two-sided rule), monthly volume against volume_daily, swap_pairs against the listings,
               tradfi against the group and class splits, dual-sided open interest, every venue of
               execution_venue against the sample store, on-chain treasury inflow against the reported
               two-week inflow, no Omni volume or open interest from DefiLlama, volume_daily's and oi_daily's Variational days
               against the daily rows per market Variational supplied (pipeline/supplied/variational, re-read
               here), research.json against its configs, share.json
               (Market Share) against volume_daily, oi_daily, peers_oi, the raw snapshot and the stored CoinGecko copies,
               funding_map against the market files, execution_compare and market_cost recomputed from the
               sample store, each market file's facts (rank, share, neighbours, removal, same underlying) against
               the latest table and swap_pairs, every day/<date> file against the daily series (its markets'
               volume summed per segment to its market totals on every day, and every market against the market files
               on a sample of days), flow's markets per month against the market files, tradfi's seven-day sums
               against tradfi and volume_daily, accounts' depositors and withdrawers against the on-chain aggregates,
               share_levels (the figures behind Market Share's ratios) against share, the site's files and the stored
               CoinGecko copies
  freshness    newest snapshot under 90 minutes old, on-chain under 26 hours, reports parsed; the intraday window
               (markets_scope.json, scope all.all) ends within 90 minutes of the data time and, once capture has
               run seven days, spans at least 6.5 days: a window cut short by missing raw snapshots fails
  history      values already deployed may not change beyond the tolerances in HISTORY (a date whose source
               source changed is a restatement the contract defines: reported, not blocked); no date may vanish; a
               day/<date> file's figures follow the rule of the series they copy (DAY_HISTORY)
  page         the page files (pipeline/build_pages.py): one per page and market address, site/index.html with its own
               head (title, canonical, preview image: the market's own for the 30 largest by facts.rank, else the
               Markets page's), 404.html, sitemap.xml, robots.txt, og/index.json;
               qa/render.mjs: every route, range and width; console errors; empty cards; horizontal scroll; residency;
               old #/ links landing on their paths
Warnings: word budgets, banned words, colons in titles, non-monotone Polymarket strikes, stale external caches,
          a venue without a matched sample in 48 hours (a venue that refuses the runner's location is expected),
          a report post newer than the newest full report that is not full, or no full report for over 16 days
          (ci/report_alert.py; the publish job also keeps a report-alert issue from it), CoinGecko copies past their
          age for Market Share, or CoinGecko's figures off the basis checked on 30 Nov 2026 (venue panel, Omni's own).

Paths: VM_SITE_DATA, VM_STORE, VM_SNAPSHOTS, VM_ONCHAIN_DATA (see ci/env.sh), with the local layout as default.
"""
from bisect import bisect_right
from pathlib import Path
import argparse
import calendar
import csv
import datetime as dt
import decimal
import functools
import glob
import gzip
import hashlib
import html
import importlib.util
import io
import json
import lzma
import math
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
sys.path.insert(0, ROOT)
from pipeline.onchain import retention  # noqa: E402
from pipeline.market import participation  # noqa: E402
from pipeline import cex  # noqa: E402

SITE_DATA = os.environ.get("VM_SITE_DATA") or os.path.join(ROOT, "site", "data")
STORE = os.environ.get("VM_STORE") or os.path.join(ROOT, ".cache", "store")
SNAPSHOT_DIRS = [p for p in os.environ.get("VM_SNAPSHOTS", "").split(os.pathsep) if p] or [
    os.path.join(ROOT, ".cache", "snapshots_seed"), os.path.join(ROOT, ".cache", "snapshots"), os.path.join(STORE, "snapshots")]
ONCHAIN_DATA = os.environ.get("VM_ONCHAIN_DATA") or os.path.join(ROOT, "data", "onchain")

GROUPS = ["crypto_majors", "other_crypto", "tradfi_perp", "tradfi_swap"]
CLASSES = ["crypto", "equity", "etf", "index", "commodity", "fx", "pre_ipo"]      # Variational's own class names (contract v3)
TRADFI_CLASSES = CLASSES[1:]
TIERS = ["Under $100", "$100 to $1K", "$1K to $10K", "$10K to $100K", "$100K to $1M", "$1M or more"]
OTHER_VENUES_STALE_H = 48          # a venue with no matched sample for this long is a warning
INFLOW_TOLERANCE, INFLOW_TOLERANCE_TOTAL = 0.05, 0.01      # on-chain treasury inflow against the reported two-week inflow
TOP_GROUPS = ["crypto_majors", "other_crypto", "tradfi"]   # contract v3.1: the three groups of the Markets page
SPREADS_START = "2026-02-21"                               # spreads_daily: first day of the first period reporting spreads paid
SHARE_CHANGES = ["2026-03-25"]                             # treasury share doubles inside a period (Variational post 293)
PEERS_START = "2026-01-26"                                 # peers_oi: first day DefiLlama's Hyperliquid holds its HIP-3 dexs
SPREADS_TOLERANCE, SPREADS_TOLERANCE_TOTAL = 0.05, 0.015   # implied spreads against reported spreads paid: per period, overall
LIFETIME_PRINT_TOLERANCE = 500                             # a stated lifetime OLP figure against the previous one plus the period's PnL
PERIODS_PER_YEAR = 26
DOLLAR_LINES = ["spreads_paid", "net_revenue", "net_profit", "treasury_inflow", "olp_pnl"]
RANGE_KEYS = ["7D", "30D", "90D", "180D", "YTD", "1Y", "All"]
# the page's ranges in days up to the latest date; YTD from 1 Jan of that date's year (site/js/format.js rangeDays)
RANGE_SPANS = (("7D", 7), ("30D", 30), ("90D", 90), ("180D", 180), ("YTD", "ytd"), ("1Y", 365), ("All", None))


def span_days(span, last):
    return (last - last.replace(month=1, day=1)).days + 1 if span == "ytd" else span
BUILDERS = ["market", "venues", "execution", "chain", "reports", "days"]
BANNED = ["revolutionary", "game-changing", "notably", "comprehensive", "robust", "landscape", "delve"]

INTRADAY_DAYS = 7                 # the intraday series: one point per snapshot over the trailing seven days
INTRADAY_MIN_SPAN_DAYS = 6.5      # once capture has run for seven days, the window must be at least this long
INTRADAY_MAX_LAG_MIN = 90         # and must end this close to the data time
INTRADAY_MAX_MISSING = 0.10       # share of the raw snapshots in the window that may be absent (repeated API responses)
MAX_SNAPSHOT_AGE_MIN = 90
MAX_ONCHAIN_AGE_H = 26
MAX_TELEGRAM_CHECK_H = 3
MAX_EXTERNAL_AGE_D = 3
RECONCILE_MAX_SHARE = 1e-4        # on-chain ledger against balanceOf: unexplained USD over all pool balances

# The $VAR live page's files and their keys: checked as warnings, never blocking (none of them may hold the site; the
# build writes each in its empty state when it cannot make it). var_live: {as_of, token: null} before launch;
# var_launch: {} until the launch is announced (spec 33); var_treasury: {} until the publish job has read the treasury
# once (spec 36)
VAR_FILES = {"var_live": ["as_of", "token"], "var_launch": [], "var_treasury": [],
             "var_trading": ["as_of", "token", "trading"]}

# Contract keys per file (extra keys are allowed and listed as information).
REQUIRED = {
    "meta": ["built_at", "code", "data_as_of", "publication_date", "article_url", "split_start", "continuous_start",
             "stale_after_minutes", "sources"],
    "volume_daily": ["as_of", "sources", "dates", "total", "cumulative", "src", "group", "cls", "top", "split", "approx", "market_close"],
    "oi_daily": ["as_of", "sources", "dates", "total", "src", "group", "cls", "top", "long", "short", "dual"],
    "peers_oi": ["as_of", "dates", "variational", "venues"],
    "markets_latest": ["as_of", "rows"],
    "markets_listed": ["as_of", "sources", "dates", "total", "src", "perp", "swap"],
    "market/index": ["tickers"],
    "swap_pairs": ["as_of", "pairs", "dates", "perp", "swap", "range", "approx"],
    "execution_venue": ["as_of", "fee_note", "venues", "markets", "dates", "by", "range", "match"],
    "financials": ["as_of", "periods", "lifetime_olp_pnl", "olp_summary", "cumulative", "annualised"],
    "spreads_daily": ["as_of", "dates", "implied", "share"],
    "treasury": ["as_of", "dates", "balance", "inflow", "outflow", "reported"],
    "olp_market": ["as_of", "dates", "net_long", "matched_share"],
    "olp_chain": ["as_of", "dates", "vault_balance", "settlement"],
    "accounts": ["as_of", "dates", "first_funded", "active_1d", "active_7d", "active_30d", "traded_1d", "traded_7d", "traded_30d",
                 "deposits", "withdrawals", "depositors", "withdrawers", "net_new", "net_returning", "pool_balance", "monthly", "states"],
    "pools_snapshot": ["as_of", "total_balance", "tiers", "top_share", "top"],
    "token": ["as_of", "fdv", "launch", "points", "allocation"],
    "research": ["as_of", "pieces"],
    "tvl": ["as_of", "dates", "total"],
    "weekly-trader-retention": ["as_of", "through", "rows"],
    "size-cohorts": ["as_of", "through", "weeks"],
    "payer-migration": ["as_of", "through", "weeks"],
    **{"participation-" + scope: ["as_of", "days"] for scope in participation.SCOPES},
    "retention-trends": ["as_of", "through", "dates", "continued", "fresh", "recent", "reactivated",
                         "again", "follow", "pay0", "pay1", "pay2", "pay3", "pay4", "pay5", "payAll"],
    "first-trade-retention": ["as_of", "through", "first_reliable", "cohorts"],
    "first-trade-revenue": ["as_of", "through", "coverage_start", "historical_rate", "cohorts"],
    "cohorts": ["as_of", "cohorts"],
    "cohorts_traded": ["as_of", "cohorts"],
    "revenue_accounts": ["as_of", "monthly", "left_out"],
    "rewards": ["as_of", "dates", "referral", "loss_refund", "claimants", "top10_share"],
    "markets_scope": ["as_of", "scopes"],
    "tradfi": ["as_of", "dates", "share_volume", "share_oi", "volume_cls", "oi_cls", "volume_inst", "oi_inst", "approx", "listed"],
    "concentration": ["as_of", "dates", "top10_share", "approx"],
    "share": ["as_of", "sources", "venues", "latest", "dates", "volume_7d", "oi"],
    "var": ["as_of", "points", "genesis_share", "fdv", "per_point", "revenue", "inflow", "fdv_revenue", "inflow_fdv", "history",
            "calc", "unlock", "announcement"],
    "flow": ["as_of", "monthly"],
    # the figures behind Market Share's ratios, per day, read only by the drill-down panel (market/share.py)
    "fixed-basket-volume": ["as_of", "venueNames", "rows"],
    "flows-daily": ["as_of", "start", "end", "checkedDays", "days"],
    "collateral-depth": ["as_of", "ledgerThrough", "source", "ranks", "rows", "daily"],
    "rewards-daily": ["as_of", "source", "ledgerThrough", "rows"],
    "rewards-depth": ["as_of", "source", "contract", "ledgerThrough", "rows", "weeks"],
    "share_levels": ["as_of", "volume_7d", "oi_exchange", "oi_dex", "peers"],
    "funding_map": ["as_of", "window_days", "groups", "tickers", "vol_window", "dates", "rate",
                    "avg7d_as_of", "avg7d", "avg7d_count", "swaps"],
    # range_end: the day every range ends on, the build's (spec 50); as_of and readings keep the newest reading apart
    "execution_compare": ["as_of", "window_s", "sizes", "venues", "markets", "range", "readings", "range_end", "snapshot"],
    # one file per UTC day, day/<YYYY-MM-DD>.json beside it (pipeline/build_days.py; check_days)
    "day/index": ["as_of", "first", "last", "markets_from"],
    "market_cost/index": ["as_of", "tickers"],
}
# Market Share (share.json, 30 Nov 2026): Omni against other venues. The other venues' figures are CoinGecko's, read by
# the publish job into <store>/coingecko/; a stale copy is a warning past these ages, never a block.
SHARE_READING_MAX_AGE_H = 3        # the latest CoinGecko reading the page shows
SHARE_VOLUME_MAX_AGE_H = 50        # the charted venues' daily volume (fetched once a UTC day)
SHARE_PAIR_MIN = 40                # a reading pairs with the newest Omni snapshot at most this many minutes before it
# CoinGecko's basis, checked 30 Nov 2026, guarded against the venue panel the collector saves at the same reading
# (Omni-listed markets only, so the full venue sits a little above the panel): Hyperliquid half of its API figure
# (all perp dexes), Lighter its API figure, and Omni's own entry within this of the site's own reading.
SHARE_BASIS = {"hyperliquid": (0.97, 1.25), "lighter": (0.97, 1.40), "omni": 0.10}
RESEARCH_KEYS = ["slug", "title", "author", "publisher", "date", "url", "status"]        # research.json: one entry per piece
RESEARCH_CONFIG_KEYS = {"title", "author", "publisher", "published_at", "scheduled_for", "url"}
VOLUME_SOURCES = ["omni", "defillama", "report_avg", "variational"]
OI_SOURCES = ["omni", "defillama", "report_half", "variational"]
SUPPLIED = os.path.join(ROOT, "pipeline", "supplied", "variational")      # Variational's daily rows per market, sealed on main


def _seal():
    """pipeline/supplied/seal.py, the one implementation of the sealed format (standard library only)."""
    spec = importlib.util.spec_from_file_location("vm_seal", os.path.join(ROOT, "pipeline", "supplied", "seal.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod
SPLIT_KEYS = ["crypto", "tradfi"]                          # volume_daily.split: crypto majors + other crypto, TradFi perps + swaps
DEFILLAMA_RESIDUAL_WARN = 0.07                             # DefiLlama's daily volume against a reported two-week total
ROW_KEYS = ["ticker", "name", "type", "group", "cls", "vol24h", "oi_long", "oi_short", "funding_ann", "fin_long_ann",
            "fin_short_ann", "ba1k_bps", "ba100k_bps", "ba1m_bps", "quote_at", "turnover", "long_share", "listed"]
MARKET_KEYS = ["ticker", "name", "type", "group", "cls", "dates", "vol24h", "oi_long", "oi_short", "funding_ann",
               "fin_long_ann", "fin_short_ann", "ba1k_bps", "ba100k_bps", "ba1m_bps"]
PERIOD_KEYS = ["end", "start", "days", "volume", "spreads_paid", "mm_costs", "rewards", "treasury_inflow", "olp_pnl",
               "net_revenue", "net_profit", "spreads_bps", "net_revenue_bps", "net_profit_bps", "olp_bps", "cost_share",
               "net_revenue_margin", "net_profit_margin", "rewards_share", "treasury_share", "treasury_inflow_onchain",
               "lifetime_olp_pnl", "source_url", "notes"]

# History against the previous deployment. Per file: series paths ("a.*" = every key under a), relative and
# absolute tolerance for settled dates, how many trailing dates of the previous file are still provisional and
# the relative tolerance there. `src` names the array of source codes: a date whose code changed is a
# restatement by the contract's source order and is reported, not blocked. `reanchor` names series that the
# pipeline re-ties to a newer counter reading (volume_daily.cumulative after a new report or snapshot).
HISTORY = {
    "volume_daily": {"series": ["total", "group.*", "cls.*", "top.*", "split.*"], "rel": 0.005, "abs": 1.0, "recent": 3, "recent_rel": 0.35,
                     "src": "src", "reanchor": ["cumulative"], "reanchor_days": 16, "reanchor_rel": 0.02},
    "oi_daily": {"series": ["total", "long", "short", "dual", "group.*", "cls.*", "top.*"], "rel": 0.005, "abs": 1.0, "recent": 3,
                 "recent_rel": 0.15, "src": "src"},
    # peers_oi.variational is oi_daily.total (tied above), so only the other venues are compared here
    "peers_oi": {"series": [], "rel": 0.02, "abs": 1.0, "recent": 3, "recent_rel": 0.25},
    "markets_listed": {"series": ["total", "perp", "swap"], "rel": 0.0, "abs": 0.0, "recent": 1, "recent_rel": 0.05, "src": "src"},
    "olp_market": {"series": ["net_long.total", "net_long.group.*", "matched_share"], "rel": 0.0, "abs": 0.011, "recent": 0, "recent_rel": 0.0},
    "swap_pairs": {"series": ["perp.ba100k.*", "perp.carry.*", "swap.ba100k.*", "swap.carry.*"], "rel": 0.0, "abs": 0.011, "recent": 0, "recent_rel": 0.0},
    "tradfi": {"series": ["share_volume", "share_oi", "volume_cls.*", "oi_cls.*", "volume_inst.*", "oi_inst.*"], "rel": 0.005, "abs": 1.0,
               "recent": 3, "recent_rel": 0.35},
    "concentration": {"series": ["top10_share"], "rel": 0.0, "abs": 0.00011, "recent": 0, "recent_rel": 0.0},
    # ratios to other venues: the last ten days move with Omni's provisional days, CoinGecko's three unfrozen days and
    # the current day's latest reading; settled days follow volume_daily and peers_oi
    "share": {"series": ["volume_7d.*", "oi.*"], "rel": 0.02, "abs": 0.0002, "recent": 10, "recent_rel": 0.5},
    "tvl": {"series": ["total"], "rel": 1e-6, "abs": 1.0, "recent": 0, "recent_rel": 0.0},
    # days after the newest report use its treasury share until the next report states its own: those are recomputed
    "spreads_daily": {"series": ["implied", "share"], "rel": 1e-6, "abs": 1.0, "recent": 16, "recent_rel": 1.0},
    "rewards": {"series": ["referral", "loss_refund"], "rel": 1e-6, "abs": 1.0, "recent": 0, "recent_rel": 0.0},
    "treasury": {"series": ["balance", "inflow", "outflow"], "rel": 1e-6, "abs": 1.0, "recent": 0, "recent_rel": 0.0},
    "olp_chain": {"series": ["vault_balance"], "rel": 1e-6, "abs": 1.0, "recent": 0, "recent_rel": 0.0},
    "accounts": {"series": ["first_funded", "active_1d", "active_7d", "active_30d", "traded_1d", "traded_7d", "traded_30d", "deposits",
                            "withdrawals", "net_new", "net_returning", "pool_balance", "states.*"], "rel": 1e-6, "abs": 1.0, "recent": 0, "recent_rel": 0.0},
}
MARKET_HISTORY = {"series": ["vol24h", "oi_long", "oi_short", "funding_ann", "fin_long_ann", "fin_short_ann", "ba1k_bps",
                             "ba100k_bps", "ba1m_bps", "turnover", "long_share"], "rel": 0.0, "abs": 0.011, "recent": 0, "recent_rel": 0.0}


# ---------------------------------------------------------------- report

class Report:
    def __init__(self):
        self.rows = []          # (section, name, status, [detail lines])

    def add(self, section, name, status, details=None):
        self.rows.append((section, name, status, list(details or [])))

    def check(self, section, name, problems, ok_note=None, warn=False):
        """Record one check. `problems` is a list of strings; empty means it passed."""
        problems = list(problems)
        if problems:
            self.add(section, name, "warn" if warn else "fail", problems)
        else:
            self.add(section, name, "pass", [ok_note] if ok_note else [])
        return not problems

    def count(self, status, page=None):
        return sum(1 for s, _, st, _ in self.rows if st == status and (page is None or (s == "page") == page))

    def render(self, head):
        lines = [head, ""]
        fails = [r for r in self.rows if r[2] == "fail"]
        warns = [r for r in self.rows if r[2] == "warn"]
        skips = [r for r in self.rows if r[2] == "skip"]
        passes = [r for r in self.rows if r[2] == "pass"]

        def block(title, rows, cap):
            if not rows:
                return
            lines.append(title)
            for section, name, _, details in rows:
                lines.append("  [%s] %s" % (section, name))
                for d in details[:cap]:
                    lines.append("      " + d)
                if len(details) > cap:
                    lines.append("      ... and %d more" % (len(details) - cap))
            lines.append("")

        block("BLOCKING (%d)" % len(fails), fails, 12)
        block("WARNINGS (%d)" % len(warns), warns, 8)
        block("NOT RUN (%d)" % len(skips), skips, 3)
        lines.append("PASSED (%d)" % len(passes))
        for section, name, _, details in passes:
            lines.append("  [%s] %s%s" % (section, name, ("  ·  " + details[0]) if details else ""))
        return "\n".join(lines) + "\n"


# ---------------------------------------------------------------- helpers

def strict_load(path):
    def refuse(token):
        raise ValueError("%s is not JSON" % token)
    with open(path, encoding="utf-8") as fh:
        return json.load(fh, parse_constant=refuse)


def parse_time(s):
    return dt.datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ")


def is_time(s):
    try:
        parse_time(s)
        return True
    except (TypeError, ValueError):
        return False


def is_date(s):
    try:
        return isinstance(s, str) and len(s) == 10 and bool(dt.date.fromisoformat(s))
    except ValueError:
        return False


def num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def pick(obj, path):
    cur = obj
    for part in path.split("."):
        if isinstance(cur, list):
            try:
                cur = cur[int(part)]
            except (ValueError, IndexError):
                return None
        elif isinstance(cur, dict):
            if part not in cur:
                return None
            cur = cur[part]
        else:
            return None
    return cur


def expand(doc, patterns):
    """Series paths, with 'a.*' expanded to every key of the object at a."""
    out = []
    for p in patterns:
        if p.endswith(".*"):
            node = pick(doc, p[:-2])
            if isinstance(node, dict):
                out += ["%s.%s" % (p[:-2], k) for k in node]
        else:
            out.append(p)
    return out


def decimals_ok(v, places):
    return v is None or (num(v) and abs(round(v, places) - v) < 1e-9)


def close(a, b, tol=0.011):
    return a is not None and b is not None and abs(a - b) <= tol


def median(values):
    s = sorted(values)
    n = len(s)
    if not n:
        return None
    return s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2.0


def two_sided_bps(quote):
    """Full quoted bid-ask over mid in bps under the contract's rule; None when it is not a two-sided quote."""
    if not isinstance(quote, dict):
        return None
    try:
        bid, ask = float(quote.get("bid")), float(quote.get("ask"))
    except (TypeError, ValueError):
        return None
    if bid <= 0 or ask <= 0 or bid < ask / 2.0 or ask < bid:
        return None
    return round((ask - bid) / ((ask + bid) / 2.0) * 1e4, 2)


def fmt_age(delta):
    minutes = delta.total_seconds() / 60.0
    if minutes < 180:
        return "%.0f minutes" % minutes
    if minutes < 72 * 60:
        return "%.1f hours" % (minutes / 60.0)
    return "%.0f days" % (minutes / 1440.0)


# ---------------------------------------------------------------- A. builders

def check_builders(rep):
    for name in BUILDERS:
        script = os.path.join(ROOT, "pipeline", "build_%s.py" % name)
        proc = subprocess.run([sys.executable or "python3", script, "--check"], stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, universal_newlines=True)
        lines = [l for l in proc.stdout.splitlines() if l.strip()]
        if proc.returncode == 0:
            rep.check("builders", "build_%s.py --check" % name, [], (lines[-1] if lines else "ok")[:140])
        else:
            bad = [l.strip() for l in lines if re.search(r"FAIL|failed|Error|differs|missing", l)] or lines[-6:]
            rep.check("builders", "build_%s.py --check" % name, ["exit %d" % proc.returncode] + [b[:220] for b in bad])


# ---------------------------------------------------------------- B. files and schema

def load_site(rep):
    """Every JSON file under site/data, parsed strictly. Returns {name: doc}."""
    docs, problems, fixtures = {}, [], []
    for path in sorted(glob.glob(os.path.join(SITE_DATA, "**", "*.json"), recursive=True)):
        name = os.path.relpath(path, SITE_DATA)[:-5].replace(os.sep, "/")
        try:
            docs[name] = strict_load(path)
        except (ValueError, OSError) as exc:
            problems.append("%s.json: %s" % (name, str(exc)[:120]))
            continue
        if has_fixture(docs[name]):
            fixtures.append("%s.json carries \"fixture\": true" % name)
    missing = ["%s.json is missing" % n for n in list(REQUIRED) + ["events"] if n not in docs]
    # every file a catalog card reads must be produced
    wanted = catalog_files()
    missing += ["%s.json is read by a card in site/js/catalog.js but is not produced" % f
                for f in wanted if f not in docs and f not in REQUIRED and f not in VAR_FILES]
    missing += ["%s.json is still in site/data: the per-piece research files are gone from the contract" % n
                for n in docs if n.startswith("research/")]
    rep.check("files", "every contract file is present and strict JSON", problems + missing,
              "%d files in %s; the catalog reads %d files" % (len(docs), os.path.relpath(SITE_DATA, ROOT) if SITE_DATA.startswith(ROOT) else SITE_DATA, len(wanted)))
    rep.check("files", "no file carries \"fixture\": true", fixtures)
    var_missing = ["%s.json is missing" % n for n in VAR_FILES if n not in docs]
    var_missing += ["%s.json lacks %s" % (n, ", ".join(k for k in keys if k not in docs[n])) for n, keys in VAR_FILES.items()
                    if isinstance(docs.get(n), dict) and any(k not in docs[n] for k in keys)]
    # dated: var_live by its as_of, a filled treasury base by its treasury's as_of (the launch facts are the operator's)
    if isinstance(docs.get("var_live"), dict) and not is_time(docs["var_live"].get("as_of")):
        var_missing.append("var_live.json: as_of %r is not a UTC time" % docs["var_live"].get("as_of"))
    vtd = docs.get("var_treasury")
    if isinstance(vtd, dict) and vtd and not is_time((vtd.get("treasury") or {}).get("as_of")):
        var_missing.append("var_treasury.json: treasury.as_of is not a UTC time")
    rep.check("files", "the $VAR page's files are present, with their keys and times (a warning: they never hold the site)", var_missing, warn=True)
    rr = docs.get("var_trading")
    if rr is not None:
        issues = []
        if not retention.validate_public(rr):
            issues.append("var_trading.json is not the daily trading retention contract")
        elif rr["token"]:
            live = docs.get("var_live") or {}
            facts = (live.get("fallback") or {}).get("launch") or {}
            if facts and (facts.get("public_armed") is not True or
                          rr["token"] != {"address": facts.get("token"), "chain": facts.get("chain"), "payout_history": facts.get("payout_history")}):
                issues.append("var_trading.json does not match the authorized relay token")
            try:
                stored = strict_load(os.path.join(ONCHAIN_DATA, retention.FILE))
            except (OSError, ValueError):
                stored = None
            if (not isinstance(stored, dict) or stored.get("public") != rr
                    or (facts and stored.get("key") != retention.identity(facts))):
                issues.append("var_trading.json does not match the verified on-chain aggregate")
        rep.check("files", "daily $VAR trading retention matches the on-chain aggregate", issues)
    # the $VAR launch rehearsal (preview/var-rehearsal.json) is for preview builds only and must never be in a build
    rehearsal = ["%s.json carries rehearsal data (%r)" % (n, d.get("rehearsal")) for n, d in docs.items() if isinstance(d, dict) and "rehearsal" in d]
    rehearsal += ["site/preview is in the site folder"] if os.path.isdir(os.path.join(ROOT, "site", "preview")) else []
    rehearsal += ["%s is in the site folder" % os.path.relpath(f, ROOT) for f in glob.glob(os.path.join(ROOT, "site", "**", "var-rehearsal*"), recursive=True)
                  if os.path.isfile(f)]
    try:
        with open(os.path.join(ROOT, "site", "index.html"), encoding="utf-8") as fh:
            rehearsal += ["site/index.html carries the preview switch"] if 'name="vm-preview"' in fh.read() else []
    except OSError:
        pass
    rep.check("files", "no rehearsal data and no preview switch in the build", rehearsal)
    return docs


def catalog_files():
    """Data files named by the cards in site/js/catalog.js (file: '<name>'); market/<TICKER> is left out."""
    try:
        with open(os.path.join(ROOT, "site", "js", "catalog.js"), encoding="utf-8") as fh:
            return sorted({m for m in re.findall(r"\bfile:\s*'([A-Za-z0-9_/]+)'", fh.read())})
    except OSError:
        return []


def has_fixture(node):
    if isinstance(node, dict):
        return node.get("fixture") is True or any(has_fixture(v) for v in node.values())
    if isinstance(node, list):
        return any(has_fixture(v) for v in node)
    return False


def scope_walk(name, path, node, dates, problems):
    """Every array under an object is as long as its calendar: `dates`, or `ts` inside an intraday block."""
    if isinstance(node, dict):
        if isinstance(node.get("ts"), list):
            dates = node["ts"]
        for k, v in node.items():
            if k not in ("dates", "ts", "tickers"):
                scope_walk(name, path + "." + k, v, dates, problems)
    elif isinstance(node, list) and not (node and all(isinstance(v, dict) for v in node)) and len(node) != len(dates):
        problems.append("%s.json: %s has %d values for %d dates" % (name, path, len(node), len(dates)))


def check_schema(rep, docs, now):
    problems, extra = [], []
    for name, keys in REQUIRED.items():
        doc = docs.get(name)
        if not isinstance(doc, dict):
            continue
        lacking = [k for k in keys if k not in doc]
        if lacking:
            problems.append("%s.json lacks %s" % (name, ", ".join(lacking)))
        more = [k for k in doc if k not in keys]
        if more:
            extra.append("%s: %s" % (name, ", ".join(more)))
    for p in (docs.get("research") or {}).get("pieces") or []:
        if not isinstance(p, dict) or list(p) != RESEARCH_KEYS:
            problems.append("research.json: a piece has keys %s, the contract has %s" % (list(p) if isinstance(p, dict) else p, RESEARCH_KEYS))
    if list((docs.get("volume_daily") or {}).get("split") or {}) != SPLIT_KEYS:
        problems.append("volume_daily.json: split keys %s" % list((docs.get("volume_daily") or {}).get("split") or {}))
    if (docs.get("volume_daily") or {}).get("sources") != VOLUME_SOURCES:
        problems.append("volume_daily.json: sources %s, the contract has %s" % ((docs.get("volume_daily") or {}).get("sources"), VOLUME_SOURCES))
    for row in (docs.get("markets_latest") or {}).get("rows", [])[:1]:
        if [k for k in ROW_KEYS if k not in row]:
            problems.append("markets_latest.json rows lack %s" % ", ".join(k for k in ROW_KEYS if k not in row))
    rep.check("schema", "contract keys present in every file", problems,
              ("extra keys (allowed): " + "; ".join(extra))[:200] if extra else None)

    # as_of everywhere, well formed, not in the future
    problems = []
    for name, doc in docs.items():
        # the contract gives market/<TICKER> files no as_of of their own: they carry the dates of the sealed days; a
        # day/<date> file is its date and a month/<YYYY-MM> file its month (day/index carries the as_of)
        if name in ("events", "meta") or name.startswith("market/") or name.startswith("month/") or (name.startswith("day/") and name != "day/index") \
                or not isinstance(doc, dict):
            continue
        # the $VAR page's files are dated in their own warning check (VAR_FILES): they never hold the site
        if name in VAR_FILES:
            continue
        as_of = doc.get("as_of")
        if not is_time(as_of):
            problems.append("%s.json: as_of %r is not a UTC time" % (name, as_of))
        elif parse_time(as_of) > now + dt.timedelta(minutes=10):
            problems.append("%s.json: as_of %s is in the future" % (name, as_of))
    meta = docs.get("meta") or {}
    for key in ("built_at", "data_as_of"):
        if not is_time(meta.get(key)):
            problems.append("meta.json: %s %r is not a UTC time" % (key, meta.get(key)))
    rep.check("schema", "as_of on every file, in UTC, not in the future", problems)

    # dates ascending and every daily array aligned
    problems = []
    for name, doc in docs.items():
        if name == "markets_scope" and isinstance(doc, dict):
            # one calendar per scope
            for key, scope in (doc.get("scopes") or {}).items():
                sd = scope.get("dates") if isinstance(scope, dict) else None
                if not isinstance(sd, list) or any(a >= b for a, b in zip(sd, sd[1:])):
                    problems.append("markets_scope.json: scope %s has no ascending dates" % key)
                else:
                    scope_walk(name, "scopes." + key, scope, sd, problems)
            continue
        if not isinstance(doc, dict) or not isinstance(doc.get("dates"), list):
            continue
        dates = doc["dates"]
        if not all(is_date(d) for d in dates):
            problems.append("%s.json: a date is not YYYY-MM-DD" % name)
            continue
        if any(a >= b for a, b in zip(dates, dates[1:])):
            problems.append("%s.json: dates are not strictly ascending" % name)
        # a listing on its first UTC day has no sealed day yet: its market file holds intraday points only
        first_day = name.startswith("market/") and isinstance(doc.get("intraday"), dict) \
            and isinstance(doc["intraday"].get("ts"), list) and len(doc["intraday"]["ts"]) > 0
        if not dates and name != "treasury" and not first_day:
            problems.append("%s.json: no dates" % name)

        def walk(node, path, dates):
            if isinstance(node, dict):
                if path and isinstance(node.get("dates"), list):
                    dates = node["dates"]             # an object with its own calendar, e.g. tradfi.listed
                if isinstance(node.get("ts"), list):
                    dates = node["ts"]                # intraday points: one per snapshot, their own calendar
                for k, v in node.items():
                    if k in ("dates", "ts", "tickers") or (path == "" and k in ("monthly", "range", "match", "markets", "pairs", "anchors",
                                                             "sources", "reported", "venues", "claimants", "top", "cohorts", "pieces",
                                                             "groups")):
                        continue
                    walk(v, (path + "." + k) if path else k, dates)
            elif isinstance(node, list) and node and all(isinstance(v, dict) for v in node):
                for i, v in enumerate(node):          # a list of objects: check the arrays inside each
                    walk({k: x for k, x in v.items() if isinstance(x, list)}, "%s[%d]" % (path, i), dates)
            elif isinstance(node, list) and len(node) != len(dates):
                problems.append("%s.json: %s has %d values for %d dates" % (name, path, len(node), len(dates)))
        walk(doc, "", dates)
        if name == "peers_oi":
            for v in doc.get("venues", []):
                if len(v.get("values", [])) != len(dates):
                    problems.append("peers_oi.json: venue %s has %d values for %d dates" % (v.get("name"), len(v.get("values", [])), len(dates)))
    rep.check("schema", "dates ascending, every daily array as long as its dates", problems)

    # group and class keys
    problems = []
    for name in ("volume_daily", "oi_daily"):
        doc = docs.get(name) or {}
        if list((doc.get("group") or {}).keys()) != GROUPS:
            problems.append("%s.json: group keys %s" % (name, list((doc.get("group") or {}).keys())))
        if list((doc.get("cls") or {}).keys()) != CLASSES:
            problems.append("%s.json: cls keys %s" % (name, list((doc.get("cls") or {}).keys())))
    if list((pick(docs.get("olp_market") or {}, "net_long.group") or {}).keys()) != GROUPS:
        problems.append("olp_market.json: net_long.group keys")
    for name in ("volume_daily", "oi_daily"):
        if list(((docs.get(name) or {}).get("top") or {}).keys()) != TOP_GROUPS:
            problems.append("%s.json: top keys %s" % (name, list(((docs.get(name) or {}).get("top") or {}).keys())))
    for key in ("volume_cls", "oi_cls"):
        if list(((docs.get("tradfi") or {}).get(key) or {}).keys()) != TRADFI_CLASSES:
            problems.append("tradfi.json: %s keys %s" % (key, list(((docs.get("tradfi") or {}).get(key) or {}).keys())))
    for key in ("volume_inst", "oi_inst"):
        if list(((docs.get("tradfi") or {}).get(key) or {}).keys()) != ["perp", "swap"]:
            problems.append("tradfi.json: %s keys" % key)
    for name, m in docs.items():
        if name.startswith("market/") and name != "market/index" and isinstance(m, dict) \
                and (m.get("cls") not in CLASSES or m.get("group") not in GROUPS + ["unclassified"]):
            problems.append("%s.json: group %r, cls %r" % (name, m.get("group"), m.get("cls")))
    for row in (docs.get("markets_latest") or {}).get("rows", []):
        if row.get("group") not in GROUPS + ["unclassified"] or row.get("cls") not in CLASSES or row.get("type") not in ("perp", "swap"):
            problems.append("markets_latest.json: %s has group %r, cls %r, type %r" % (row.get("ticker"), row.get("group"), row.get("cls"), row.get("type")))
    rep.check("schema", "group, class and type keys are the contract's", problems)

    # rounding: money to cents, shares to four decimals inside 0..1, bps to two decimals
    problems = []

    def each(name, path, places, lo=None, hi=None):
        node = pick(docs.get(name) or {}, path)
        values = node if isinstance(node, list) else [node]
        for v in values:
            if v is None:
                continue
            if not num(v) or not decimals_ok(v, places):
                problems.append("%s.json %s: %r is not a number with at most %d decimals" % (name, path, v, places))
                return
            if (lo is not None and v < lo) or (hi is not None and v > hi):
                problems.append("%s.json %s: %r is outside %s..%s" % (name, path, v, lo, hi))
                return
    for name, paths in (("volume_daily", ["total", "cumulative", "group.*", "cls.*"]),
                        ("oi_daily", ["total", "long", "short", "group.*", "cls.*"]),
                        ("peers_oi", ["variational"]), ("olp_market", ["net_long.total", "net_long.group.*"]),
                        ("treasury", ["balance"]), ("olp_chain", ["vault_balance"]),
                        ("accounts", ["deposits", "withdrawals", "net_new", "net_returning", "pool_balance",
                                      "monthly.volume", "monthly.vol_per_active"]),
                        ("pools_snapshot", ["total_balance"])):
        for path in expand(docs.get(name) or {}, paths):
            each(name, path, 2)
    each("olp_market", "matched_share", 4, 0, 1)
    for k in ("1", "10", "100", "1000"):
        each("pools_snapshot", "top_share." + k, 4, 0, 1)
    for path in expand(docs.get("swap_pairs") or {}, ["perp.ba100k.*", "swap.ba100k.*"]):
        each("swap_pairs", path, 2)
    for name, paths in (("tradfi", ["volume_cls.*", "oi_cls.*", "volume_inst.*", "oi_inst.*"]), ("tvl", ["total"]),
                        ("volume_daily", ["top.*", "split.*"]), ("oi_daily", ["top.*"]), ("spreads_daily", ["implied"]),
                        ("treasury", ["inflow", "outflow"]), ("rewards", ["referral", "loss_refund"]), ("oi_daily", ["dual"])):
        for path in expand(docs.get(name) or {}, paths):
            each(name, path, 2)
    for path in ("share_volume", "share_oi"):
        each("tradfi", path, 4, 0, 1)
    each("concentration", "top10_share", 4, 0, 1)
    # share.json: ratios to other venues may exceed 1 (a venue smaller than Omni)
    for path in expand(docs.get("share") or {}, ["volume_7d.*", "oi.*"]):
        each("share", path, 4, 0)
    for r in ((docs.get("share") or {}).get("latest") or {}).get("rows", []):
        for key, places in (("volume_24h", 2), ("oi", 2), ("vol_pct", 4), ("oi_pct", 4)):
            if not decimals_ok(r.get(key), places) or (r.get(key) is not None and r[key] < 0):
                problems.append("share.json latest %s: %s %r" % (r.get("key"), key, r.get(key)))
                break
    for path in ("revenue", "per_account", "median"):
        each("revenue_accounts", "monthly." + path, 2, 0)
    for path in ("top10", "top100", "top1000", "age_12", "age_6_11", "age_3_5", "age_1_2", "age_0"):
        each("revenue_accounts", "monthly." + path, 4, 0, 1)
    for i, p in enumerate((docs.get("financials") or {}).get("periods", [])):
        for key, places in (("spreads_bps", 2), ("net_revenue_bps", 2), ("cost_share", 4)):
            if not decimals_ok(p.get(key), places):
                problems.append("financials.json period %s: %s %r" % (p.get("end"), key, p.get(key)))
    for row in (docs.get("markets_latest") or {}).get("rows", []):
        for key, places in (("vol24h", 2), ("oi_long", 2), ("oi_short", 2), ("ba1k_bps", 2), ("ba100k_bps", 2), ("ba1m_bps", 2)):
            if not decimals_ok(row.get(key), places):
                problems.append("markets_latest.json %s: %s %r" % (row.get("ticker"), key, row.get(key)))
                break
    rep.check("schema", "money to cents, shares to four decimals in 0..1, bps to two decimals", problems)


def first_tradfi():
    """The first TradFi listing date: the earliest `listed` date of a TradFi entry in classification.json, the one place
    the builder reads it from too (pipeline/market/classify.py, first_tradfi). Before it every market was crypto."""
    try:
        cfg = strict_load(os.path.join(ROOT, "pipeline", "config", "classification.json"))["listings"]
    except (OSError, ValueError, KeyError):
        return None
    dates = [e["listed"]["date"] for e in cfg.values() if e.get("group") in ("tradfi_perp", "tradfi_swap") and (e.get("listed") or {}).get("date")]
    return min(dates) if dates else None


# ---------------------------------------------------------------- C. identities

def check_identities(rep, docs):
    vol, oi = docs.get("volume_daily") or {}, docs.get("oi_daily") or {}

    def split_sums(name, doc):
        bad = []
        dates, total = doc.get("dates", []), doc.get("total", [])
        for split in ("group", "cls"):
            parts = doc.get(split) or {}
            for i, day in enumerate(dates):
                vals = [arr[i] for arr in parts.values() if i < len(arr)]
                if all(v is None for v in vals):
                    continue
                if any(v is None for v in vals):
                    bad.append("%s %s %s: some keys are null and some are not" % (name, split, day))
                elif total[i] is None or abs(sum(vals) - total[i]) > 0.011:
                    bad.append("%s %s %s: keys sum to %.2f, total is %s" % (name, split, day, sum(vals), total[i]))
        return bad
    n_split = sum(1 for v in (vol.get("group") or {}).get("crypto_majors", []) if v is not None)
    rep.check("identities", "volume_daily and oi_daily: group and class keys sum to the total on every split date",
              split_sums("volume_daily", vol) + split_sums("oi_daily", oi), "%d split dates in volume_daily" % n_split)

    # the three groups of the Markets page: the two crypto groups as they are, TradFi perpetuals and swaps together
    bad, n_top = [], 0
    for name, doc in (("volume_daily", vol), ("oi_daily", oi)):
        top, group = doc.get("top") or {}, doc.get("group") or {}
        for i, day in enumerate(doc.get("dates", [])):
            vals = [(top.get(k) or [None] * (i + 1))[i] for k in TOP_GROUPS]
            g = [(group.get(k) or [None] * (i + 1))[i] for k in GROUPS]
            if all(v is None for v in vals) and all(v is None for v in g):
                continue
            n_top += 1
            if any(v is None for v in vals) or any(v is None for v in g):
                bad.append("%s %s: top and group are not null together" % (name, day))
            elif abs(sum(vals) - doc["total"][i]) > 0.011:
                bad.append("%s %s: top sums to %.2f, total is %s" % (name, day, sum(vals), doc["total"][i]))
            elif abs(vals[0] - g[0]) > 0.011 or abs(vals[1] - g[1]) > 0.011 or abs(vals[2] - (g[2] + g[3])) > 0.011:
                bad.append("%s %s: top %s differs from the market groups %s" % (name, day, vals, g))
    rep.check("identities", "volume_daily.top and oi_daily.top: three groups sum to the total and tie to the market groups", bad,
              "%d split dates across both files" % n_top)

    # crypto against TradFi: crypto majors + other crypto, TradFi perpetuals + swaps; null together where the groups are null,
    # except before the first TradFi listing, when every market was crypto: crypto is the total and TradFi zero exactly
    bad, n_sp, n_pre = [], 0, 0
    sp, group = vol.get("split") or {}, vol.get("group") or {}
    ftf = first_tradfi()
    for i, day in enumerate(vol.get("dates", [])):
        cr, tf = [(sp.get(k) or [None] * (i + 1))[i] for k in SPLIT_KEYS]
        g = [(group.get(k) or [None] * (i + 1))[i] for k in GROUPS]
        if ftf and day < ftf:
            n_pre += 1
            if cr is None or tf != 0 or round(cr * 100) != round(vol["total"][i] * 100):
                bad.append("volume_daily %s: before the first TradFi listing (%s) crypto %s and TradFi %s, total %s" % (day, ftf, cr, tf, vol["total"][i]))
            elif all(v is not None for v in g) and (round(g[2] * 100) or round(g[3] * 100)):
                bad.append("volume_daily %s: TradFi groups %s before the first TradFi listing" % (day, g[2:]))
            continue
        if cr is None and tf is None and all(v is None for v in g):
            continue
        n_sp += 1
        if cr is None or tf is None or any(v is None for v in g):
            bad.append("volume_daily %s: split and group are not null together" % day)
        elif round(cr * 100) + round(tf * 100) != round(vol["total"][i] * 100):
            bad.append("volume_daily %s: crypto %.2f + TradFi %.2f = %.2f, total is %s" % (day, cr, tf, cr + tf, vol["total"][i]))
        elif round(cr * 100) != round(g[0] * 100) + round(g[1] * 100) or round(tf * 100) != round(g[2] * 100) + round(g[3] * 100):
            bad.append("volume_daily %s: split %s differs from the market groups %s" % (day, [cr, tf], g))
    rep.check("identities", "volume_daily.split: crypto + TradFi = total on every split date, and ties to the market groups", bad,
              "%d split dates; %d days before the first TradFi listing (%s), crypto the whole total" % (n_sp, n_pre, ftf))

    bad = []
    for i, day in enumerate(oi.get("dates", [])):
        lo, sh, tot = oi["long"][i], oi["short"][i], oi["total"][i]
        if (lo is None) != (sh is None):
            bad.append("%s: long and short are not null together" % day)
        elif lo is not None and (tot is None or abs(lo + sh - tot) > 0.011):
            bad.append("%s: long + short = %.2f, total = %s" % (day, lo + sh, tot))
    rep.check("identities", "oi_daily: long + short = total", bad)

    bad = []
    cum = vol.get("cumulative", [])
    for i in range(1, len(cum)):
        if cum[i] is None or cum[i - 1] is None or cum[i] < cum[i - 1]:
            bad.append("cumulative falls or is null on %s" % vol["dates"][i])
    if any(v is None or v < 0 for v in vol.get("total", [])):
        bad.append("total has a null or negative day")
    for name, doc in (("volume_daily", vol), ("oi_daily", oi), ("markets_listed", docs.get("markets_listed") or {})):
        n = len(doc.get("sources", []))
        if any(s is not None and (not isinstance(s, int) or not 0 <= s < n) for s in doc.get("src", [])):
            bad.append("%s: a src code is not an index into sources" % name)
    rep.check("identities", "volume_daily: cumulative never falls, totals present, source codes valid", bad)

    listed = docs.get("markets_listed") or {}
    bad = ["%s: perp %s + swap %s != total %s" % (d, p, s, t) for d, t, p, s in
           zip(listed.get("dates", []), listed.get("total", []), listed.get("perp", []), listed.get("swap", []))
           if p is not None and s is not None and p + s != t]
    rep.check("identities", "markets_listed: perpetuals + swaps = total", bad)

    fin = docs.get("financials") or {}
    bad = []
    periods = fin.get("periods", [])
    for p in periods:
        lacking = [k for k in PERIOD_KEYS if k not in p]
        if lacking:
            bad.append("%s: lacks %s" % (p.get("end"), ", ".join(lacking)))
            continue
        e = p["end"]
        if abs(p["spreads_paid"] - (p["mm_costs"] + p["rewards"] + p["treasury_inflow"] + p["olp_pnl"])) > 0.005:
            bad.append("%s: spreads_paid != mm_costs + rewards + treasury_inflow + olp_pnl" % e)
        if abs(p["net_profit"] - (p["treasury_inflow"] + p["olp_pnl"])) > 0.005:
            bad.append("%s: net_profit != treasury_inflow + olp_pnl" % e)
        if abs(p["net_revenue"] - (p["net_profit"] + p["rewards"])) > 0.005:
            bad.append("%s: net_revenue != net_profit + rewards" % e)
        if p["rewards"] < 0:
            bad.append("%s: rewards is negative (it is a cost, stored positive)" % e)
        if not p["spreads_paid"] or p["cost_share"] != round(p["mm_costs"] / p["spreads_paid"], 4):
            bad.append("%s: cost_share != mm_costs / spreads_paid" % e)
        if not (is_date(p["start"]) and is_date(e)) or (dt.date.fromisoformat(e) - dt.date.fromisoformat(p["start"])).days != p["days"]:
            bad.append("%s: days != end - start" % e)
        if p["volume"]:
            if p["spreads_bps"] != round(p["spreads_paid"] / p["volume"] * 1e4, 2):
                bad.append("%s: spreads_bps != spreads_paid / volume" % e)
            if p["net_revenue_bps"] != round(p["net_revenue"] / p["volume"] * 1e4, 2):
                bad.append("%s: net_revenue_bps != net_revenue / volume" % e)
        elif p["spreads_bps"] is not None or p["net_revenue_bps"] is not None:
            bad.append("%s: a per-dollar figure without a volume" % e)
        want = round(p["olp_pnl"] / p["volume"] * 1e4, 2) if p["volume"] else None
        if p["olp_bps"] != want:
            bad.append("%s: olp_bps %r != olp_pnl / volume = %r" % (e, p["olp_bps"], want))
        want = round(p["net_profit"] / p["volume"] * 1e4, 2) if p["volume"] else None
        if p["net_profit_bps"] != want:
            bad.append("%s: net_profit_bps %r != net_profit / volume = %r" % (e, p["net_profit_bps"], want))
        for key, line in (("net_revenue_margin", "net_revenue"), ("net_profit_margin", "net_profit"),
                          ("rewards_share", "rewards"), ("treasury_share", "treasury_inflow")):
            want = round(p[line] / p["spreads_paid"], 4) if p["spreads_paid"] else None
            if p[key] != want:
                bad.append("%s: %s %r != %s / spreads_paid = %r" % (e, key, p[key], line, want))
        if not str(p.get("source_url") or "").startswith("https://"):
            bad.append("%s: source_url is not a link" % e)
    if any(a["end"] >= b["end"] for a, b in zip(periods, periods[1:])):
        bad.append("periods are not in ascending order of end date")
    summ = fin.get("olp_summary")
    if summ is not None and periods and all("olp_pnl" in p for p in periods):
        want = {"latest": periods[-1]["olp_pnl"], "lifetime": (fin.get("lifetime_olp_pnl") or {}).get("value"),
                "lifetime_as_of": (fin.get("lifetime_olp_pnl") or {}).get("as_of"),
                "positive": sum(1 for p in periods if p["olp_pnl"] > 0), "periods": len(periods)}
        for key, value in want.items():
            if summ.get(key) != value:
                bad.append("olp_summary.%s is %r, the periods give %r" % (key, summ.get(key), value))
        if sorted(summ) != sorted(want):
            bad.append("olp_summary keys are %s" % sorted(summ))
    life = fin.get("lifetime_olp_pnl") or {}
    complete = bool(periods) and all(all(k in p for k in PERIOD_KEYS) for p in periods)
    cum, ann = fin.get("cumulative") or {}, fin.get("annualised") or {}
    if complete:
        if cum.get("ends") != [p["end"] for p in periods] or sorted(k for k in cum if k != "ends") != sorted(DOLLAR_LINES):
            bad.append("cumulative is not aligned to the period ends or lacks a line")
        else:
            for line in DOLLAR_LINES:
                run = 0
                for i, p in enumerate(periods):
                    run += round(p[line] * 100)
                    if len(cum[line]) != len(periods) or round(cum[line][i] * 100) != run:
                        bad.append("cumulative.%s at %s is %r, the periods sum to %.2f" % (line, p["end"], cum[line][i] if i < len(cum[line]) else None, run / 100.0))
                        break
        for line in DOLLAR_LINES:
            if ann.get(line) is None or round(ann[line] * 100) != round(periods[-1][line] * 100) * PERIODS_PER_YEAR:
                bad.append("annualised.%s is %r, the latest period times %d is %s" % (line, ann.get(line), PERIODS_PER_YEAR, periods[-1][line] * PERIODS_PER_YEAR))
        if sorted(ann) != sorted(DOLLAR_LINES):
            bad.append("annualised keys are %s" % sorted(ann))
        # the lifetime OLP figure stated in each update: the previous one plus the period's OLP PnL, to print rounding
        if periods[-1]["lifetime_olp_pnl"] != life.get("value"):
            bad.append("the latest period's lifetime_olp_pnl %r differs from lifetime_olp_pnl.value %r" % (periods[-1]["lifetime_olp_pnl"], life.get("value")))
        for a, b in zip(periods, periods[1:]):
            if a["lifetime_olp_pnl"] is not None and b["lifetime_olp_pnl"] is not None \
                    and abs(b["lifetime_olp_pnl"] - a["lifetime_olp_pnl"] - b["olp_pnl"]) > LIFETIME_PRINT_TOLERANCE:
                bad.append("%s: lifetime OLP PnL moves by %s, the period's OLP PnL is %s" % (b["end"], b["lifetime_olp_pnl"] - a["lifetime_olp_pnl"], b["olp_pnl"]))
    if not num(life.get("value")) or not is_date(life.get("as_of")):
        bad.append("lifetime_olp_pnl needs a value and a date")
    rep.check("identities", "financials: statement identities, margins, per-dollar figures, cumulative, annualised, lifetime OLP and olp_summary recomputed", bad,
              "%d periods; latest OLP PnL %s; olp_summary %s" % (len(periods), "{:,.0f}".format(periods[-1]["olp_pnl"]) if periods else "n/a",
                                                                "tied" if summ is not None else "absent"))

    ac = docs.get("accounts") or {}
    bad = []
    try:
        for i, day in enumerate(ac.get("dates", [])):
            if abs((ac["net_new"][i] + ac["net_returning"][i]) - (ac["deposits"][i] - ac["withdrawals"][i])) > 0.011:
                bad.append("%s: net_new + net_returning != deposits - withdrawals" % day)
            if not ac["active_1d"][i] <= ac["active_7d"][i] <= ac["active_30d"][i]:
                bad.append("%s: active 1d <= 7d <= 30d broken" % day)
            # the traded windows open one after another (1, 7, then 30 days of treasury pulls): null until then, never after
            w = [ac["traded_1d"][i], ac["traded_7d"][i], ac["traded_30d"][i]]
            if None not in w and not w[0] <= w[1] <= w[2]:
                bad.append("%s: traded 1d <= 7d <= 30d broken" % day)
            if any(w[k - 1] is None and w[k] is not None for k in (1, 2)):
                bad.append("%s: a longer traded window has a value where a shorter one is null" % day)
            if i and any(ac[k][i] is None and ac[k][i - 1] is not None for k in ("traded_1d", "traded_7d", "traded_30d")):
                bad.append("%s: a traded window turns null after it has started" % day)
            if any(t is not None and t > a for t, a in zip(w, (ac["active_1d"][i], ac["active_7d"][i], ac["active_30d"][i]))):
                bad.append("%s: more accounts traded than were active in a window" % day)
            if ac["deposits"][i] < 0 or ac["withdrawals"][i] < 0:
                bad.append("%s: deposits and withdrawals are stored positive" % day)
        m = ac.get("monthly") or {}
        for month, v, a, r in zip(m.get("months", []), m.get("volume", []), m.get("active_30d", []), m.get("vol_per_active", [])):
            want = round(v / a, 2) if (v is not None and a) else None
            if (r is None) != (want is None) or (r is not None and abs(r - want) > 0.011):
                bad.append("monthly %s: vol_per_active %s != volume / active_30d = %s" % (month, r, want))
    except (KeyError, IndexError, TypeError) as exc:
        bad.append("accounts.json is not shaped as the contract says (%s)" % exc)
    rep.check("identities", "accounts: flow legs, active and traded windows, monthly ratio", bad)

    ps = docs.get("pools_snapshot") or {}
    bad = []
    tiers = ps.get("tiers", [])
    if [t.get("label") for t in tiers] not in (TIERS, TIERS[:-1] + ["Over $1M"]):
        bad.append("tier labels differ from the contract")
    elif abs(sum(t["balance"] for t in tiers) - (ps.get("total_balance") or 0)) > 0.05:
        bad.append("tier balances sum to %.2f, total_balance is %s" % (sum(t["balance"] for t in tiers), ps.get("total_balance")))
    shares = [(ps.get("top_share") or {}).get(k) for k in ("1", "10", "100", "1000")]
    if any(s is None for s in shares) or shares != sorted(shares):
        bad.append("top_share must rise from 1 to 1000: %s" % shares)
    rep.check("identities", "pools_snapshot: tiers sum to the total, top shares rise", bad)

    olp = docs.get("olp_market") or {}
    bad = []
    for i, day in enumerate(olp.get("dates", [])):
        parts = [arr[i] for arr in (pick(olp, "net_long.group") or {}).values()]
        tot = pick(olp, "net_long.total")[i]
        if any(v is None for v in parts) or tot is None or abs(sum(parts) - tot) > 0.011:
            bad.append("%s: net_long groups do not sum to the total" % day)
    rep.check("identities", "olp_market: group keys sum to the total", bad)

    ev = docs.get("execution_venue") or {}
    bad = []
    match = ev.get("match") or {}
    if not match.get("quoted") or match.get("rate") != round(match.get("matched", 0) / match["quoted"], 4):
        bad.append("match.rate != matched / quoted")
    if list((ev.get("by") or {}).keys()) != [m.get("key") for m in ev.get("markets", [])] or not ev.get("markets"):
        bad.append("`by` keys %s differ from the markets list" % list((ev.get("by") or {}).keys()))
    if sorted((ev.get("range") or {}).keys()) != sorted(RANGE_KEYS):
        bad.append("range keys are %s" % list((ev.get("range") or {}).keys()))
    for key, sizes in (ev.get("by") or {}).items():
        for size, cols in sizes.items():
            for i, n in enumerate(cols.get("n", [])):
                if not isinstance(n, int) or n < 0:
                    bad.append("%s %s: n is not a count" % (key, size))
                    break
                if (n == 0) != (cols["omni"][i] is None) or (n == 0) != (cols["hl_book"][i] is None):
                    bad.append("%s %s %s: medians and n disagree about having samples" % (key, size, ev["dates"][i]))
                    break
                if n > (cols.get("quoted") or [n])[i]:
                    bad.append("%s %s %s: more matched than quoted samples" % (key, size, ev["dates"][i]))
                    break
    # the other venues: the same rules as Hyperliquid, each on its own columns
    venues = [v.get("key") for v in ev.get("venues", [])]
    if not venues or venues[0] != "hl" or len(venues) != len(set(venues)) or any(not v.get("label") for v in ev.get("venues", [])):
        bad.append("venues must start with hl and carry distinct keys and labels: %s" % venues)
    listed = {m.get("key"): m for m in ev.get("markets", [])}
    mv = match.get("venues") or {}
    if sorted(mv) != sorted(venues):
        bad.append("match.venues keys %s differ from the venues list" % sorted(mv))
    for v in venues:
        block = mv.get(v) or {}
        want = round(block["matched"] / block["quoted"], 4) if block.get("quoted") else None
        if block.get("rate") != want or not isinstance(block.get("unavailable", 0), int) or block.get("matched", 0) > block.get("quoted", 0):
            bad.append("match.venues.%s: rate %r, matched %r of quoted %r" % (v, block.get("rate"), block.get("matched"), block.get("quoted")))
        total = 0
        for key, sizes in (ev.get("by") or {}).items():
            for size, cols in sizes.items():
                ns = cols.get("n" if v == "hl" else v + "_n")
                book, omni = cols.get(v + "_book"), cols.get("omni" if v == "hl" else v + "_omni")
                fee = cols.get(v + "_fee")
                if not all(isinstance(x, list) and len(x) == len(ev.get("dates", [])) for x in (ns, book, omni, fee)):
                    bad.append("%s %s: a %s column is missing or misaligned" % (key, size, v))
                    continue
                total += sum(ns)
                for i, n in enumerate(ns):
                    if not isinstance(n, int) or n < 0 or (n == 0) != (book[i] is None) or (n == 0) != (omni[i] is None) or (n == 0 and fee[i] is not None):
                        bad.append("%s %s %s: %s medians and its sample count disagree" % (key, size, ev["dates"][i], v))
                        break
                    if n > cols["quoted"][i]:
                        bad.append("%s %s %s: more %s matches than quoted samples" % (key, size, ev["dates"][i], v))
                        break
                if v != "hl" and listed.get(key, {}).get(v) is None and (sum(ns) or any(x is not None for x in book)):
                    bad.append("%s %s: %s figures for a market the venue does not list" % (key, size, v))
                if v == "hl" and cols.get("hl_n") != ns:
                    bad.append("%s %s: hl_n differs from n" % (key, size))
                for rk, node in (ev.get("range") or {}).items():
                    r = ((node.get(key) or {}).get(size) or {})
                    rn = r.get("n" if v == "hl" else v + "_n")
                    if rn is None or (rn == 0) != (r.get(v + "_book") is None) or (rk == "All" and rn != sum(ns)):
                        bad.append("range %s %s %s: %s pooled figures and sample count disagree with the daily columns" % (rk, key, size, v))
        if total != block.get("matched"):
            bad.append("match.venues.%s.matched is %r, the daily columns sum to %d" % (v, block.get("matched"), total))
    hl = mv.get("hl") or {}
    if any(hl.get(k) != match.get(k) for k in ("quoted", "matched", "rate")):
        bad.append("match.venues.hl differs from the top-level match block")
    rep.check("identities", "execution_venue: for every venue, match rate, columns, medians present exactly where samples exist", bad,
              "; ".join("%s matched %s of %s" % (v, (mv.get(v) or {}).get("matched"), (mv.get(v) or {}).get("quoted")) for v in venues))

    tok = docs.get("token") or {}
    bad, soft = [], []
    alloc = tok.get("allocation", [])
    if not alloc or abs(sum(a.get("pct", 0) for a in alloc) - 1) > 1e-9:
        bad.append("allocation does not sum to 100%")
    strikes = (tok.get("fdv") or {}).get("strikes", [])
    if any(not num(s.get("p")) or not 0 <= s["p"] <= 1 for s in strikes):
        bad.append("a strike probability is outside 0..1")
    ordered = sorted(strikes, key=lambda s: s.get("strike") or 0)
    if any(a["p"] < b["p"] - 1e-9 for a, b in zip(ordered, ordered[1:]) if num(a.get("p")) and num(b.get("p"))):
        soft.append("Polymarket prices a higher strike above a lower one (market noise, shown as priced)")
    if any(not num(m.get("p")) or not 0 <= m["p"] <= 1 or len(m.get("dates", [])) != len(m.get("history", [])) for m in tok.get("launch", [])):
        bad.append("a launch market has a probability outside 0..1 or misaligned history")
    weeks = [p.get("week") for p in tok.get("points", [])]
    if weeks != sorted(set(weeks)):
        bad.append("points weeks are not strictly ascending")
    hist = (tok.get("fdv") or {}).get("history") or {}
    if len(hist.get("dates", [])) != len(hist.get("median", [])):
        bad.append("fdv.history is misaligned")
    rep.check("identities", "token: allocation sums to 100%, probabilities in 0..1, weeks ascending", bad)

    # var.json: the Polymarket FDV is token.json's, the weekly points are token.json's, value per point follows
    v, bad = docs.get("var") or {}, []
    if v:
        if v.get("fdv") != (tok.get("fdv") or {}).get("median"):
            bad.append("var.fdv %r is not token.json's median %r" % (v.get("fdv"), (tok.get("fdv") or {}).get("median")))
        pts = v.get("points") or {}
        if pts.get("weekly") != sum(p.get("points", 0) for p in tok.get("points", [])):
            bad.append("var.points.weekly differs from token.json's weekly points")
        if num(v.get("fdv")) and num(v.get("genesis_share")) and num(pts.get("total")) and pts["total"] > 0:
            if not num(v.get("per_point")) or abs(v["fdv"] * v["genesis_share"] / pts["total"] - v["per_point"]) > 1e-4:
                bad.append("var.per_point %r is not fdv x genesis_share / points.total" % v.get("per_point"))
        share = next((a.get("pct") for a in alloc if str(a.get("label", "")).lower() == "genesis distribution"), None)
        if v.get("genesis_share") != share:
            bad.append("var.genesis_share %r is not the allocation's Genesis Distribution %r" % (v.get("genesis_share"), share))
        unlock = v.get("unlock") or {}
        if unlock.get("rows") != alloc:
            bad.append("var.unlock rows differ from token.json's allocation")
        if "status" in unlock:
            if (unlock.get("status") != "unverified" or set(unlock) != {"status", "rows"}
                    or v.get("announcement") is not None):
                bad.append("var.unlock contains an invalid schedule status or unverified terms")
            else:
                rep.add("identities", "VAR unlock schedule", "warn", ["Unrecognised terms, schedule withheld for review"])
    rep.check("identities", "var: FDV, weekly points and Genesis Distribution share are token.json's; value per point follows", bad)

    # var_live.json: the $VAR page's launch state. Until a launch indexer is built it holds only its time and a null
    # token; at no time does it carry a valuation (no market cap, FDV, multiple or Polymarket figure: the owner)
    lv, bad = docs.get("var_live"), []
    if isinstance(lv, dict):
        def keys_of(node, out):
            if isinstance(node, dict):
                for k, x in node.items():
                    out.add(str(k).lower())
                    keys_of(x, out)
            elif isinstance(node, list):
                for x in node:
                    keys_of(x, out)
            return out
        banned = sorted(keys_of(lv, set()) & {"market_cap", "fdv", "polymarket", "valuation", "multiple", "mcap", "implied"})
        if banned:
            bad.append("var_live carries a valuation (%s)" % ", ".join(banned))
        if "fallback" in lv:
            # once the token trades: the relay's figures saved by the publish job (spec 48), of a time not too old
            fb = lv.get("fallback") or {}
            if not (lv.get("token") or {}).get("contract") or not isinstance(fb.get("lg"), dict):
                bad.append("var_live's fallback names no token or carries no ledger figures")
            elif is_time(lv.get("as_of")) and dt.datetime.now(dt.timezone.utc) - parse_time(lv["as_of"]) > dt.timedelta(hours=3):
                bad.append("var_live's fallback is more than three hours old (the relay's figures as of %s)" % lv["as_of"])
        elif lv.get("token") is not None or sorted(lv) != ["as_of", "token"]:
            bad.append("var_live is neither {as_of, token: null} nor the relay's saved figures")
    rep.check("identities", "var_live: before launch {as_of, token: null}, after it the relay's saved figures; never a valuation", bad, warn=True)

    # var_launch.json: empty, or the time and a venue the page reads, every address well formed, never a valuation
    la, bad = docs.get("var_launch"), []
    if isinstance(la, dict) and la:
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z", str(la.get("at", ""))):
            bad.append("var_launch.at is not a UTC time")
        if not la.get("venues") or any(v.get("venue") not in ("bybit", "binance", "okx", "upbit", "bithumb", "coinbase", "kucoin", "gate", "bitget", "mexc", "hyperliquid") for v in la["venues"]):
            bad.append("var_launch.venues names no venue the page reads")
        for k in ("token", "distributor", "burn"):
            if k in la and not re.fullmatch(r"0x[0-9a-f]{40}", str(la[k])):
                bad.append("var_launch.%s is not a lowercase address" % k)
        if {"market_cap", "fdv", "polymarket", "valuation", "multiple", "mcap", "implied"} & {str(k).lower() for k in la}:
            bad.append("var_launch carries a valuation")
    elif not isinstance(la, dict):
        bad.append("var_launch is not an object")
    rep.check("identities", "var_launch: empty, or a time and a venue the page reads", bad, warn=True)
    if soft:
        rep.check("identities", "token: strike probabilities fall as the strike rises", soft, warn=True)

    events = docs.get("events")
    bad = []
    if not isinstance(events, list) or len(events) > 5:
        bad.append("events.json must be a list of at most five")
    else:
        bad += ["event %r: label over three words or bad date" % e for e in events
                if not is_date(e.get("date")) or len(str(e.get("label", "")).split()) > 3 or set(e) != {"date", "label"}]
    meta = docs.get("meta") or {}
    if meta.get("publication_date") != "2026-11-24" or meta.get("stale_after_minutes") != 120:
        bad.append("meta: publication_date or stale_after_minutes differs from the contract")
    want = ["omni", "onchain", "onchain_block", "reports", "defillama", "polymarket", "hyperliquid", "telegram"]
    if sorted((meta.get("sources") or {}).keys()) != sorted(want):
        bad.append("meta.sources keys are %s" % sorted((meta.get("sources") or {}).keys()))
    rep.check("identities", "events and meta constants", bad)


# ---------------------------------------------------------------- D. ties

def market_files(docs):
    return {n[len("market/"):]: d for n, d in docs.items() if n.startswith("market/") and n != "market/index"}


def check_ties(rep, docs):
    markets = market_files(docs)
    oi, olp = docs.get("oi_daily") or {}, docs.get("olp_market") or {}
    listed, peers = docs.get("markets_listed") or {}, docs.get("peers_oi") or {}

    # market files: index, keys, alignment
    bad = []
    tickers = (docs.get("market/index") or {}).get("tickers", [])
    if sorted(tickers) != sorted(markets):
        bad.append("market/index.json lists %d tickers, %d files are on disk" % (len(tickers), len(markets)))
    for t, m in markets.items():
        lacking = [k for k in MARKET_KEYS if k not in m]
        if lacking or m.get("ticker") != t:
            bad.append("market/%s.json: lacks %s or names another ticker" % (t, ", ".join(lacking)))
    latest_rows = {r.get("ticker"): r for r in (docs.get("markets_latest") or {}).get("rows", [])}
    not_filed = sorted(t for t in latest_rows if t not in markets)
    if not_filed:
        bad.append("listed now but without a market file: %s" % ", ".join(not_filed[:8]))
    # a market page reads its listing date from its own file: the latest table's, none for a listing not in it
    off = sorted(t for t, m in markets.items() if m.get("listed", "absent") != (latest_rows[t].get("listed") if t in latest_rows else None))
    if off:
        bad.append("market files whose listed date is not the latest table's: %s" % ", ".join(off[:8]))
    rep.check("ties", "market/<TICKER> files match the index and the latest table", bad, "%d listings" % len(markets))

    # what places a market on its page (facts): rank and share of the latest table's 24-hour volume, the markets either
    # side by that rank, the last daily date of a removed market, the other instrument of a swap_pairs.json pair
    bad = []
    cents = lambda v: int(round((v or 0) * 100))
    # a tie at the cent keeps the table's order: the API's own volume, then ticker (check_latest_against_raw holds it)
    ranked = sorted(latest_rows, key=lambda t: -cents(latest_rows[t].get("vol24h")))
    at, total = {t: i for i, t in enumerate(ranked)}, sum(cents(r.get("vol24h")) for r in latest_rows.values())
    twin = {}
    for p in (docs.get("swap_pairs") or {}).get("pairs") or []:
        twin[p.get("perp")], twin[p.get("swap")] = p.get("swap"), p.get("perp")
    for t, m in sorted(markets.items()):
        fx, i = m.get("facts") or {}, at.get(t)
        if i is not None:
            want = {"rank": i + 1, "of": len(ranked), "share": round(cents(latest_rows[t].get("vol24h")) / float(total), 6) if total else None,
                    "prev": ranked[i - 1] if i else None, "next": ranked[i + 1] if i + 1 < len(ranked) else None, "removed": None}
        else:
            ts = ((m.get("intraday") or {}).get("ts") or [None])[-1]
            want = {"rank": None, "of": None, "share": None, "prev": None, "next": None,
                    "removed": m["dates"][-1] if m.get("dates") else ts[:10] if ts else None}
        want["twin"] = twin.get(t) if twin.get(t) in markets else None
        if fx != want:
            bad.append("market/%s.json: facts %s, the latest table and swap_pairs.json give %s" % (t, fx, want))
    rep.check("ties", "market/<TICKER> facts (rank, share, neighbours, removal, same underlying) against the latest table and swap_pairs", bad[:8],
              "%d ranked, %d removed" % (len(ranked), sum(1 for t in markets if t not in at)))

    # the Markets page reads one scope at a time: markets_scope/<scope>.json is that scope of markets_scope.json
    whole, bad = docs.get("markets_scope") or {}, []
    scopes = whole.get("scopes") or {}
    parts = {n[len("markets_scope/"):]: d for n, d in docs.items() if n.startswith("markets_scope/")}
    if sorted(parts) != sorted(scopes):
        bad.append("markets_scope/ holds %s, markets_scope.json has the scopes %s" % (sorted(parts), sorted(scopes)))
    for key, d in sorted(parts.items()):
        if d != {"as_of": whole.get("as_of"), "sources": whole.get("sources"), "notes": whole.get("notes"), "scope": scopes.get(key)}:
            bad.append("markets_scope/%s.json is not that scope of markets_scope.json" % key)
    rep.check("ties", "markets_scope/<scope> files are the scopes of markets_scope.json", bad, "%d scopes" % len(parts))

    # per-date sums over the listings
    by_date = {}
    for t, m in markets.items():
        for j, day in enumerate(m.get("dates", [])):
            agg = by_date.setdefault(day, {"long": 0.0, "short": 0.0, "min": 0.0, "max": 0.0, "n": 0})
            lo, sh = m["oi_long"][j], m["oi_short"][j]
            agg["n"] += 1
            if lo is not None and sh is not None:
                agg["long"] += lo
                agg["short"] += sh
                agg["min"] += min(lo, sh)
                agg["max"] += max(lo, sh)

    omni = (oi.get("sources") or []).index("omni") if "omni" in (oi.get("sources") or []) else None
    team = (oi.get("sources") or []).index("variational") if "variational" in (oi.get("sources") or []) else None
    bad, n = [], 0
    for i, day in enumerate(oi.get("dates", [])):
        if oi["src"][i] is None or oi["src"][i] not in (omni, team):
            continue
        agg = by_date.get(day)
        if agg is None:
            bad.append("%s: oi_daily is sourced from %s but no listing has that date" % (day, oi["sources"][oi["src"][i]]))
            continue
        n += 1
        if not close(oi["total"][i], agg["long"] + agg["short"], 0.02):
            bad.append("%s: oi_daily total %.2f, listings' long + short %.2f" % (day, oi["total"][i], agg["long"] + agg["short"]))
        if oi["long"][i] is not None and (not close(oi["long"][i], agg["long"], 0.02) or not close(oi["short"][i], agg["short"], 0.02)):
            bad.append("%s: oi_daily long or short differs from the listings' sums" % day)
    rep.check("ties", "oi_daily against the sum of long and short in each day's listings", bad, "%d Omni- or Variational-sourced dates" % n)

    bad = []
    oi_at = {d: i for i, d in enumerate(oi.get("dates", []))}
    for i, day in enumerate(olp.get("dates", [])):
        net = pick(olp, "net_long.total")[i]
        j = oi_at.get(day)
        if j is None or oi["long"][j] is None:
            bad.append("%s: olp_market has a date that oi_daily has no long and short for" % day)
        elif not close(net, oi["long"][j] - oi["short"][j], 0.02):
            bad.append("%s: net_long %.2f, oi_daily long - short %.2f" % (day, net, oi["long"][j] - oi["short"][j]))
        agg = by_date.get(day)
        if olp["matched_share"][i] is None:
            bad.append("%s: matched_share is null" % day)
        elif agg and agg["max"] > 0 and abs(round(agg["min"] / agg["max"], 4) - olp["matched_share"][i]) > 0.00011:
            bad.append("%s: matched_share %s, listings give %.4f" % (day, olp["matched_share"][i], agg["min"] / agg["max"]))
    rep.check("ties", "olp_market against oi_daily and the listings (net long, matched share)", bad, "%d dates" % len(olp.get("dates", [])))

    bad = []
    for i, day in enumerate(peers.get("dates", [])):
        j = oi_at.get(day)
        if j is not None and not close(peers["variational"][i], oi["total"][j], 0.011):
            bad.append("%s: peers_oi variational %s, oi_daily %s" % (day, peers["variational"][i], oi["total"][j]))
    venues = peers.get("venues", [])
    if len(venues) != 6 or any(len(v.get("values", [])) != len(peers.get("dates", [])) for v in venues):
        bad.append("peers_oi needs six venues aligned with dates")
    # DefiLlama's Hyperliquid figure holds its HIP-3 dexs (trade[XYZ] among them) from this day only
    if peers.get("dates") and peers["dates"][0] < PEERS_START:
        bad.append("peers_oi starts %s, before %s" % (peers["dates"][0], PEERS_START))
    rep.check("ties", "peers_oi variational against oi_daily", bad)

    bad = []
    omni_l = (listed.get("sources") or []).index("omni") if "omni" in (listed.get("sources") or []) else None
    for i, day in enumerate(listed.get("dates", [])):
        if listed["src"][i] == omni_l and omni_l is not None and day in by_date and by_date[day]["n"] != listed["total"][i]:
            bad.append("%s: markets_listed %d, listings with that date %d" % (day, listed["total"][i], by_date[day]["n"]))
    rep.check("ties", "markets_listed against the listings", bad)

    # monthly volume in accounts against volume_daily
    vol, ac = docs.get("volume_daily") or {}, docs.get("accounts") or {}
    by_month, days_in = {}, {}
    for day, total in zip(vol.get("dates", []), vol.get("total", [])):
        if total is not None:
            by_month[day[:7]] = by_month.get(day[:7], 0.0) + total
            days_in[day[:7]] = days_in.get(day[:7], 0) + 1
    bad = []
    m = ac.get("monthly") or {}
    for month, v in zip(m.get("months", []), m.get("volume", [])):
        if v is not None and abs(v - by_month.get(month, 0.0)) > 0.02:
            bad.append("%s: accounts.monthly.volume %.2f, volume_daily sums to %.2f over %d days"
                       % (month, v, by_month.get(month, 0.0), days_in.get(month, 0)))
    rep.check("ties", "accounts monthly volume against volume_daily", bad)

    meta, latest = docs.get("meta") or {}, docs.get("markets_latest") or {}
    bad = []
    if not (meta.get("data_as_of") == latest.get("as_of") == (meta.get("sources") or {}).get("omni")):
        bad.append("meta.data_as_of %s, meta.sources.omni %s, markets_latest.as_of %s"
                   % (meta.get("data_as_of"), (meta.get("sources") or {}).get("omni"), latest.get("as_of")))
    if is_time(meta.get("built_at")) and is_time(meta.get("data_as_of")) and parse_time(meta["built_at"]) < parse_time(meta["data_as_of"]):
        bad.append("meta.built_at is before data_as_of")
    rep.check("ties", "meta against markets_latest", bad)


def find_snapshot(stamp):
    for folder in SNAPSHOT_DIRS:
        path = os.path.join(folder, stamp + ".json.gz")
        if os.path.exists(path):
            return path
    return None


def check_latest_against_raw(rep, docs):
    """markets_latest.json against the raw snapshot it names, re-read here from the gzip."""
    latest = docs.get("markets_latest") or {}
    if not is_time(latest.get("as_of")):
        rep.add("ties", "markets_latest against the newest raw snapshot", "fail", ["markets_latest.as_of is missing"])
        return
    stamp = parse_time(latest["as_of"]).strftime("%Y%m%dT%H%MZ")
    path = find_snapshot(stamp)
    if path is None:
        rep.add("ties", "markets_latest against the newest raw snapshot", "fail",
                ["no raw snapshot %s.json.gz in %s" % (stamp, ", ".join(SNAPSHOT_DIRS))])
        return
    with gzip.open(path, "rt", encoding="utf-8") as fh:
        raw = json.load(fh)
    bad = []
    listings = {l["ticker"]: l for l in raw["listings"]}
    rows = latest.get("rows", [])
    if sorted(listings) != sorted(r["ticker"] for r in rows):
        bad.append("%d rows, %d listings in the snapshot" % (len(rows), len(listings)))
    if abs(sum(r["vol24h"] or 0 for r in rows) - float(raw["total_volume_24h"])) > 1.0:
        bad.append("rows' 24h volume %.2f, API total %.2f" % (sum(r["vol24h"] or 0 for r in rows), float(raw["total_volume_24h"])))
    one_sided = sum((r["oi_long"] or 0) + (r["oi_short"] or 0) for r in rows)
    if abs(2 * one_sided - float(raw["open_interest"])) > 1.0:
        bad.append("rows' long + short doubled %.2f, API dual-sided open interest %.2f" % (2 * one_sided, float(raw["open_interest"])))
    for r in rows:
        l = listings.get(r["ticker"])
        if l is None:
            continue
        o = l.get("open_interest") or {}
        q = l.get("quotes") or {}
        f = (l.get("funding") or {}).get("last") or {}
        want = {
            "vol24h": round(float(l["volume_24h"]), 2),
            "oi_long": round(float(o["long_open_interest"]), 2) if o.get("long_open_interest") is not None else None,
            "oi_short": round(float(o["short_open_interest"]), 2) if o.get("short_open_interest") is not None else None,
            "ba1k_bps": two_sided_bps(q.get("size_1k")), "ba100k_bps": two_sided_bps(q.get("size_100k")),
            "ba1m_bps": two_sided_bps(q.get("size_1m")),
            "type": "swap" if l.get("contract_type") == "swap" else "perp",
        }
        if want["type"] == "perp":
            want["funding_ann"] = float(f["annualized_rate"]) if f.get("annualized_rate") is not None else None
        for key, value in want.items():
            have = r.get(key)
            # a raw figure that sits exactly on half a cent rounds either way (133.475 is 133.48 in decimal and
            # 133.47 as a float), so the two rounded figures may differ by one cent: the tolerance of close()
            if have != value and not (num(have) and num(value) and abs(have - value) < 0.011):
                bad.append("%s %s: file %r, snapshot %r" % (r["ticker"], key, have, value))
        # ratios divided at the API's own precision and rounded once (audit B43), to the four decimals they are written
        # with: a ratio of the cents above is off for a market with little open interest (UB-PERP 211.8889 for 202.0)
        x = lambda v: float(v) if v is not None else None
        lg, sh, vol = x(o.get("long_open_interest")), x(o.get("short_open_interest")), x(l.get("volume_24h"))
        one = (lg or 0) + (sh or 0)
        ratios = {"turnover": round((vol or 0) / one, 4) if one > 0 else None,
                  "long_share": round((lg or 0) / one, 4) if one > 0 else None,
                  "ls_ratio": round(lg / sh, 4) if lg is not None and sh else None}
        for key, value in ratios.items():
            have = r.get(key)
            if (have is None) != (value is None) or (value is not None and not (num(have) and abs(have - value) <= 6e-5)):
                bad.append("%s %s: file %r, the snapshot's own figures give %r" % (r["ticker"], key, have, value))
    # the rows in the order of the snapshot's 24-hour volume at its precision, ties by ticker: the page's ranks (facts)
    # follow this order, so two markets that print the same cent keep their true order
    want_order = [t for t, _ in sorted(((t, decimal.Decimal(str(l.get("volume_24h") or 0))) for t, l in listings.items()),
                                       key=lambda z: (-z[1], z[0]))]
    have_order = [r["ticker"] for r in rows]
    if sorted(have_order) == sorted(want_order) and have_order != want_order:
        k = next(i for i, (a, b) in enumerate(zip(have_order, want_order)) if a != b)
        bad.append("rows are not ranked by the snapshot's 24-hour volume: place %d holds %s, the snapshot's figures put %s there"
                   % (k + 1, have_order[k], want_order[k]))
    # nothing newer on disk may be a different reading (a newer file with the same counters is a repeated response)
    newer = []
    for folder in SNAPSHOT_DIRS:
        for p in glob.glob(os.path.join(folder, "*.json.gz")):
            if os.path.basename(p)[:14] > stamp:
                newer.append(p)
    for p in sorted(newer):
        try:
            with gzip.open(p, "rt", encoding="utf-8") as fh:
                d = json.load(fh)
            if (d["cumulative_volume"], d["total_volume_24h"], d["open_interest"]) != (raw["cumulative_volume"], raw["total_volume_24h"], raw["open_interest"]):
                bad.append("a newer snapshot %s is in the store but markets_latest was built from %s" % (os.path.basename(p), stamp))
                break
        except (OSError, ValueError, KeyError):
            bad.append("snapshot %s is unreadable" % os.path.basename(p))
    rep.check("ties", "markets_latest against the newest raw snapshot (every listing, quotes recomputed)", bad,
              "%d listings, snapshot %s" % (len(rows), stamp))


def first_listing_snapshots(tickers):
    """({ticker: stamp}, stamps, unreadable): the first raw snapshot on disk (any folder of VM_SNAPSHOTS) that lists
    each ticker, the stamps of every raw snapshot on disk, oldest first, and the files that could not be read."""
    want = set(tickers)
    paths = sorted((os.path.basename(p)[:14], p) for folder in SNAPSHOT_DIRS for p in glob.glob(os.path.join(folder, "*.json.gz")))
    found, unreadable = {}, []
    for stamp, p in paths:
        if want <= set(found):
            break
        try:
            with gzip.open(p, "rt", encoding="utf-8") as fh:
                have = {l.get("ticker") for l in json.load(fh)["listings"]}
        except (OSError, ValueError, KeyError, TypeError):
            unreadable.append(os.path.basename(p))
            continue
        for tk in want & have:
            found.setdefault(tk, stamp)
    return found, [s for s, _ in paths], unreadable


def store_posts():
    """The Telegram posts in the store (the builder reads the same file), [] when there are none."""
    for path in (os.path.join(STORE, "telegram", "posts.json"), os.path.join(ROOT, ".cache", "telegram", "posts.json")):
        if os.path.exists(path):
            try:
                d = strict_load(path)
                return d["posts"] if isinstance(d, dict) else d
            except (OSError, ValueError, KeyError):
                return []
    return []


def names_listing(text, ticker, name):
    """True when a post names the listing: its symbol ($PFE, an Omni link or the bare symbol), or the first word or
    the last two words of its name, on word boundaries and in any case."""
    body = (text or "").split("X (formerly Twitter)")[0]
    words = re.findall(r"[A-Za-z0-9]+", (name or "").replace("Swap on ", ""))
    probes = [ticker.rsplit("-", 1)[0]] + [p for p in words[:1] + ([" ".join(words[-2:])] if len(words) > 1 else []) if len(p) >= 3]
    return any(re.search(r"(?<![A-Za-z0-9])%s(?![A-Za-z0-9])" % re.escape(p), body, re.I) for p in probes)


def unfiled_listing_dates(rows, data_day):
    """Problems with the listing dates of markets_latest rows that are not in classification.json.

    The builder dates such a listing by the earliest of its announcement, a report naming it and the UTC day of
    the first raw snapshot that lists it. That snapshot is found here in the raw files themselves. Raw snapshots
    are kept 14 days: once it has been removed, the store's own index (listings_seen.json, `first`) stands in for
    it, provided no file on disk contradicts the index. A date before that day must be the day of a post in the
    store that names the listing, so with no such post the date is that day.
    """
    if not rows:
        return []
    bad = []
    found, stamps, unreadable = first_listing_snapshots(r["ticker"] for r in rows)
    bad += ["raw snapshot %s is unreadable" % f for f in unreadable]
    on_disk = set(stamps)
    day_of = lambda stamp: "%s-%s-%s" % (stamp[:4], stamp[4:6], stamp[6:8])
    first_stored = day_of(stamps[0]) if stamps else None
    try:
        seen = strict_load(os.path.join(STORE, "listings_seen.json"))
    except (OSError, ValueError) as exc:
        seen = {}
        bad.append("listings_seen.json unreadable: %s" % exc)
    posts = None
    for r in rows:
        tk, listed = r["ticker"], r.get("listed")
        raw = found.get(tk)
        idx = (seen.get(tk) or {}).get("first")
        idx = parse_time(idx).strftime("%Y%m%dT%H%MZ") if is_time(idx) else None
        if raw is not None and raw == idx:
            first = raw
        elif idx is not None and idx not in on_disk and (raw is None or idx < raw):
            first = idx                  # no longer on disk: the index records it
        else:
            bad.append("%s: the store's index has its first snapshot at %s, the raw files at %s" % (tk, idx, raw))
            continue
        day = day_of(first)
        if listed is None:
            if first_stored is None or day > first_stored:
                bad.append("%s: not in classification.json and listed is null, first raw snapshot %s" % (tk, first))
        elif not is_date(listed):
            bad.append("%s: listed %r is not a date" % (tk, listed))
        elif first_stored is None or not first_stored <= listed <= data_day:
            bad.append("%s: listed %s, outside the first stored snapshot day %s to the data day %s" % (tk, listed, first_stored, data_day))
        elif listed > day:
            bad.append("%s: listed %s, after its first raw snapshot %s" % (tk, listed, first))
        elif listed < day:
            posts = store_posts() if posts is None else posts
            if not any(str(p.get("time"))[:10] == listed and names_listing(p.get("text"), tk, r.get("name")) for p in posts):
                bad.append("%s: listed %s, before its first raw snapshot %s, and no post in the store that day names it" % (tk, listed, first))
    return bad


def close_volume_matches(day, markets, actual, total):
    """Check the three displayed amounts against unrounded readings and drill-down classifications."""
    keys = ("crypto", "tradfi_perp", "swap")
    if (not isinstance(actual, dict) or set(actual) != set(keys)
            or any(not num(v) or v < 0 or not decimals_ok(v, 2) for v in actual.values())):
        return False
    platform, listings = day["platform"], day["listings"]
    if (day["boundary"] != _day(day["date"], 1) + "T00:00:00Z"
            or day.get("offset_minutes") != 0 or day.get("approx") is not False
            or platform.get("vol_method") != "cumulative_diff"
            or not markets or len(markets) != len(listings) or len(listings) != platform["markets"]):
        return False
    groups = {m[0]: m[1] for m in markets}
    if groups.keys() != listings.keys() or not set(groups.values()) <= set(keys):
        return False
    sums = dict.fromkeys(keys, decimal.Decimal(0))
    weights = 0
    for ticker, row in listings.items():
        value = decimal.Decimal(str(row["vol24h"]))
        if not value.is_finite() or value < 0:
            return False
        sums[groups[ticker]] += value
        weights += round(value * 100)
    cents = lambda v: round(decimal.Decimal(str(v)) * 100)
    close = decimal.Decimal(str(platform["volume_24h_close"]))
    raw_total = decimal.Decimal(str(platform["volume_utc_day"]))
    return (0 < weights * 101 < cents(total) * 100 and cents(raw_total) == cents(total)
            and all(cents(sums[k]) == cents(actual[k]) for k in keys)
            and cents(sum(sums.values())) == cents(close)
            and 0 < sum(map(cents, actual.values())) == cents(close) < cents(total)
            and cents(total) - cents(close) == cents(raw_total - close))


def check_sealed_volume(rep, docs):
    """volume_daily against the sealed day files for days measured as the change in the API counter."""
    from decimal import Decimal
    vol = docs.get("volume_daily") or {}
    at = {d: i for i, d in enumerate(vol.get("dates", []))}
    closes = vol.get("market_close", {})
    checked = set()
    bad, n = [], 0
    for path in sorted(glob.glob(os.path.join(STORE, "days", "*.json"))):
        try:
            day = strict_load(path)
        except (ValueError, OSError):
            bad.append("%s is unreadable" % os.path.basename(path))
            continue
        p = day.get("platform") or {}
        if p.get("vol_method") != "cumulative_diff" or day.get("approx"):
            continue
        n += 1
        want = float(Decimal(p["cumulative_volume_close"]) - Decimal(p["cumulative_volume_open"]))
        i = at.get(day["date"])
        if i is None:
            bad.append("%s: sealed with an exact volume but absent from volume_daily" % day["date"])
        elif abs(vol["total"][i] - want) > 0.011:
            bad.append("%s: volume_daily %.2f, change in the API counter %.2f" % (day["date"], vol["total"][i], want))
        elif abs(vol["cumulative"][i] - float(Decimal(p["cumulative_volume_close"]))) > 0.011:
            bad.append("%s: cumulative %.2f, API counter at the day's end %.2f" % (day["date"], vol["cumulative"][i], float(p["cumulative_volume_close"])))
        elif day["date"] in closes:
            d = day["date"]
            if vol["split"]["crypto"][i] is not None or not close_volume_matches(
                    day, docs.get("day/" + d, {}).get("markets"), closes[d], vol["total"][i]):
                bad.append("%s: volume breakdown differs from the closing market readings" % d)
            checked.add(d)
    scope = (docs.get("markets_scope") or {}).get("scopes", {}).get("all.all", {})
    if not isinstance(closes, dict) or set(closes) != checked or scope.get("market_close", {}) != closes:
        bad.append("volume_daily: unverified closing volumes or different breakdowns on Overview and Markets")
    rep.check("ties", "volume_daily against the API counter on exactly measured days (sealed day files)", bad,
              "%d exactly measured days so far" % n)


# ---- the contract's v2 additions (all required and blocking since the on-chain files became current)

def check_v2(rep, docs):
    """Ties for the files and fields the contract added in v2."""
    results = []        # (name, problems, note)
    vol, oi, ac = docs.get("volume_daily") or {}, docs.get("oi_daily") or {}, docs.get("accounts") or {}
    markets = market_files(docs)

    def at(doc):
        return {d: i for i, d in enumerate(doc.get("dates", []))}

    tf = docs.get("tradfi")
    if isinstance(tf, dict):
        bad = []
        for label, share_key, cls_key, inst_key, base in (("volume", "share_volume", "volume_cls", "volume_inst", vol),
                                                          ("open interest", "share_oi", "oi_cls", "oi_inst", oi)):
            ix = at(base)
            for i, day in enumerate(tf.get("dates", [])):
                j = ix.get(day)
                share = tf[share_key][i]
                parts = [tf[cls_key][k][i] for k in TRADFI_CLASSES]
                perp, swap = tf[inst_key]["perp"][i], tf[inst_key]["swap"][i]
                if j is None or base["group"]["tradfi_perp"][j] is None:
                    if share is not None:
                        bad.append("%s: a TradFi share of %s without a group split in the source file" % (day, label))
                    continue
                tradfi = base["group"]["tradfi_perp"][j] + base["group"]["tradfi_swap"][j]
                want = round(tradfi / base["total"][j], 4) if base["total"][j] else None
                if (share is None) != (want is None) or (share is not None and abs(share - want) > 0.00011):
                    bad.append("%s: %s %s, groups give %s" % (day, share_key, share, want))
                if any(v is None for v in parts) or abs(sum(parts) - tradfi) > 0.03:
                    bad.append("%s: %s classes sum to %s, TradFi %s is %.2f" % (day, cls_key, parts, label, tradfi))
                elif any(abs(tf[cls_key][k][i] - base["cls"][k][j]) > 0.011 for k in TRADFI_CLASSES):
                    bad.append("%s: %s differs from the same classes in the source file" % (day, cls_key))
                # instruments: perpetuals and swaps are the two TradFi groups, and together the TradFi total
                if perp is None or swap is None or abs(perp - base["group"]["tradfi_perp"][j]) > 0.011 \
                        or abs(swap - base["group"]["tradfi_swap"][j]) > 0.011 or abs(perp + swap - tradfi) > 0.011:
                    bad.append("%s: %s perp %s + swap %s, TradFi %s is %.2f" % (day, inst_key, perp, swap, label, tradfi))
        listed = tf.get("listed") or {}
        n = len(listed.get("dates", []))
        if any(len(listed.get(k, [])) != n for k in TRADFI_CLASSES) or len(listed.get("src", [])) != n:
            bad.append("listed: a class or src is not aligned with listed.dates")
        elif isinstance(listed.get("evidence"), dict) and all(len(v) == n for v in listed["evidence"].values()):
            for i in range(n):
                if sum(listed[k][i] for k in TRADFI_CLASSES) != sum(v[i] for v in listed["evidence"].values()):
                    bad.append("listed %s: classes and evidence counts disagree" % listed["dates"][i])
                    break
        # the headline's share per range: TradFi volume over the range (zero before the first TradFi listing) over ALL
        # volume in the range, volume_daily.total on every day of it
        ftf, vd = first_tradfi(), vol.get("dates", [])
        last = dt.date.fromisoformat(vd[-1]) if vd else None
        got = tf.get("share_volume_range") or {}
        if sorted(got) != sorted(RANGE_KEYS):
            bad.append("share_volume_range keys are %s" % sorted(got))
        for label, span in RANGE_SPANS:
            span = span_days(span, last) if last else span
            num_c = den_c = 0
            known = True
            for i, day in enumerate(vd):
                if span is not None and (last - dt.date.fromisoformat(day)).days >= span:
                    continue
                den_c += round(vol["total"][i] * 100)
                if ftf and day < ftf:
                    continue
                p_, s_ = vol["group"]["tradfi_perp"][i], vol["group"]["tradfi_swap"][i]
                if p_ is None or s_ is None:
                    known = False
                else:
                    num_c += round(p_ * 100) + round(s_ * 100)
            want = round(num_c / den_c, 4) if known and den_c else None
            have = got.get(label)
            if (have is None) != (want is None) or (have is not None and abs(have - want) > 0.00011):
                bad.append("share_volume_range %s: %s, volume_daily gives %s" % (label, have, want))
        results.append(("tradfi: shares, class sums and instrument pairs against volume_daily and oi_daily; the share per range recomputed",
                        bad, "%d dates; All %s" % (len(tf.get("dates", [])), got.get("All"))))

    conc = docs.get("concentration")
    if isinstance(conc, dict):
        bad = []
        for i, day in enumerate(conc.get("dates", [])):
            vols = sorted((m["vol24h"][m["dates"].index(day)] or 0.0 for m in markets.values() if day in m.get("dates", [])), reverse=True)
            have = conc["top10_share"][i]
            if have is not None and not 0 <= have <= 1:
                bad.append("%s: top10_share %s is outside 0..1" % (day, have))
            elif have is not None and vols and sum(vols) > 0 and abs(sum(vols[:10]) / sum(vols) - have) > 0.00011:
                bad.append("%s: top10_share %s, the listings give %.4f" % (day, have, sum(vols[:10]) / sum(vols)))
        results.append(("concentration: ten largest listings' share against the listings", bad, "%d dates" % len(conc.get("dates", []))))

    tvl = docs.get("tvl")
    if isinstance(tvl, dict):
        bad = []
        parts = [(at(ac), ac.get("pool_balance", [])), (at(docs.get("olp_chain") or {}), (docs.get("olp_chain") or {}).get("vault_balance", [])),
                 (at(docs.get("treasury") or {}), (docs.get("treasury") or {}).get("balance", []))]
        for i, day in enumerate(tvl.get("dates", [])):
            floor = sum(arr[ix[day]] for ix, arr in parts if day in ix and arr[ix[day]] is not None)
            if tvl["total"][i] is None or tvl["total"][i] < floor - 0.02:
                bad.append("%s: TVL %s is below pools + vault + treasury %.2f" % (day, tvl["total"][i], floor))
        results.append(("tvl: never below settlement pools + Core OLP Vault + Protocol Treasury", bad, "%d dates" % len(tvl.get("dates", []))))

    tre = docs.get("treasury") or {}
    if "inflow" in tre or "outflow" in tre:
        bad = []
        bal, inflow, outflow = tre.get("balance", []), tre.get("inflow", []), tre.get("outflow", [])
        if any(v is None or v < 0 for v in inflow + outflow):
            bad.append("inflow and outflow are stored positive, without nulls")
        for i in range(1, min(len(bal), len(inflow), len(outflow))):
            if abs((bal[i] - bal[i - 1]) - (inflow[i] - outflow[i])) > 0.02:
                bad.append("%s: balance change %.2f, inflow - outflow %.2f" % (tre["dates"][i], bal[i] - bal[i - 1], inflow[i] - outflow[i]))
        for r in tre.get("reported", []):
            if not is_date(r.get("date")) or not num(r.get("holdings")):
                bad.append("reported entry %r needs a date and holdings" % r)
        results.append(("treasury: inflow less outflow is the change in the balance", bad, "%d reported markers" % len(tre.get("reported", []))))

    states = ac.get("states")
    if isinstance(states, dict):
        bad = []
        if sorted(states) != ["emptied", "holding", "never_funded"]:
            bad.append("states keys are %s" % sorted(states))
        elif any(not isinstance(v, int) or v < 0 for arr in states.values() for v in arr):
            bad.append("a pool count is not a non-negative integer")
        else:
            tot = [a + b + c for a, b, c in zip(states["holding"], states["emptied"], states["never_funded"])]
            if any(y < x for x, y in zip(tot, tot[1:])):
                bad.append("the number of pools ever created falls on some date")
        results.append(("accounts.states: three counts per date, pools ever created never fall", bad, None))

    ps = docs.get("pools_snapshot") or {}
    if "top" in ps:
        bad = []
        top = ps.get("top") or []
        if len(top) > 100 or any(a["balance"] < b["balance"] for a, b in zip(top, top[1:])):
            bad.append("top must hold at most 100 pools in descending order of balance")
        elif ps.get("total_balance") and len(top) == 100 and abs(sum(t["balance"] for t in top) / ps["total_balance"] - ps["top_share"]["100"]) > 0.00011:
            bad.append("the 100 pools hold %.4f of balances, top_share.100 is %s" % (sum(t["balance"] for t in top) / ps["total_balance"], ps["top_share"]["100"]))
        if ps.get("total_balance") and any(abs(t["balance"] / ps["total_balance"] - t["share"]) > 0.00011 for t in top if num(t.get("share"))):
            bad.append("a pool's share is not its balance over total_balance")
        results.append(("pools_snapshot.top: ordered, shares tie to total_balance and top_share", bad, "%d pools" % len(top)))

    rw = docs.get("rewards")
    if isinstance(rw, dict):
        bad = []
        if any(v is None or v < 0 for v in rw.get("referral", []) + rw.get("loss_refund", [])):
            bad.append("referral and loss_refund are stored positive, without nulls")
        cl = rw.get("claimants") or []
        if len(cl) > 25 or any(a["total"] < b["total"] for a, b in zip(cl, cl[1:])):
            bad.append("claimants must hold at most 25 wallets in descending order of total")
        if not num(rw.get("top10_share")) or not 0 <= rw["top10_share"] <= 1:
            bad.append("top10_share %r is outside 0..1" % rw.get("top10_share"))
        elif len(cl) >= 10 and all(num(c.get("share")) for c in cl) and abs(sum(c["share"] for c in cl[:10]) - rw["top10_share"]) > 0.0011:
            bad.append("the ten largest claimants' shares sum to %.4f, top10_share is %s" % (sum(c["share"] for c in cl[:10]), rw["top10_share"]))
        results.append(("rewards: positive flows, claimants ordered, top ten share ties", bad, "%d claimants" % len(cl)))

    for name in ("cohorts", "cohorts_traded"):
        co = docs.get(name)
        if not isinstance(co, dict):
            continue
        bad = []
        rows = co.get("cohorts") or []
        if [r.get("month") for r in rows] != sorted({r.get("month") for r in rows}):
            bad.append("cohort months are not strictly ascending")
        for r in rows:
            if not isinstance(r.get("size"), int) or r["size"] < 0 or any(v is not None and not 0 <= v <= 1 for v in r.get("active", [])):
                bad.append("cohort %s: size must be a count and active shares must lie in 0..1" % r.get("month"))
        results.append(("%s: months ascending, shares in 0..1" % name, bad, "%d cohorts" % len(rows)))

    # markets_latest's turnover, long_share and ls_ratio are tied to the raw snapshot's own figures at four decimals in
    # check_latest_against_raw (audit B43): recomputed here from the written cents they would be off for a market with
    # little open interest

    for name, problems, note in results:
        rep.check("ties", name, problems, note)


def month_after(month):
    year, mon = int(month[:4]), int(month[5:7])
    return "%04d-%02d" % (year + mon // 12, mon % 12 + 1)


def check_paying(rep, docs):
    """Accounts that paid a spread: the store's on-chain aggregates against themselves and the site files.

    In <VM_ONCHAIN_DATA>: every day's pool -> treasury pulls are its spread pulls plus its $0.10 fee sweeps; each closed
    month of paying.json sums its days' spread pulls, its largest-account sums nest, and its cohorts' revenue adds up
    to the month. Then accounts.json (traded windows) and cohorts_traded.json against those figures."""
    try:
        daily = strict_load(os.path.join(ONCHAIN_DATA, "daily.json"))
        paying = strict_load(os.path.join(ONCHAIN_DATA, "paying.json"))
    except (OSError, ValueError) as exc:
        rep.check("ties", "accounts that paid a spread against the on-chain aggregates", ["aggregates unreadable at %s: %s" % (ONCHAIN_DATA, str(exc)[:120])])
        return
    bad = []
    cols = daily.get("columns", [])
    need = ["date", "partial", "fees_to_treasury_usd", "fees_to_treasury_spread_usd", "fees_to_treasury_transfer_fee_usd",
            "accounts_paid", "accounts_paid_7d", "accounts_paid_30d"]
    if any(c not in cols for c in need):
        rep.check("ties", "accounts that paid a spread against the on-chain aggregates", ["daily.json lacks %s" % [c for c in need if c not in cols]])
        return
    rows = [dict(zip(cols, r)) for r in daily["rows"]]
    by_day = {r["date"]: r for r in rows if not r["partial"]}
    spread_by_month = {}
    for r in rows:
        if abs(r["fees_to_treasury_spread_usd"] + r["fees_to_treasury_transfer_fee_usd"] - r["fees_to_treasury_usd"]) > 0.011:
            bad.append("%s: spread pulls %s + transfer fees %s != pool -> treasury %s" % (r["date"], r["fees_to_treasury_spread_usd"],
                                                                                     r["fees_to_treasury_transfer_fee_usd"], r["fees_to_treasury_usd"]))
        if r["fees_to_treasury_transfer_fee_usd"] < 0 or abs(round(r["fees_to_treasury_transfer_fee_usd"] * 10) - r["fees_to_treasury_transfer_fee_usd"] * 10) > 1e-6:
            bad.append("%s: transfer fees %s are not a whole number of $0.10 fees" % (r["date"], r["fees_to_treasury_transfer_fee_usd"]))
        if not r["accounts_paid"] <= r["accounts_paid_7d"] <= r["accounts_paid_30d"] or (r["accounts_paid"] == 0) != (r["fees_to_treasury_spread_usd"] == 0):
            bad.append("%s: accounts paid %s / %s / %s against spread pulls %s" % (r["date"], r["accounts_paid"], r["accounts_paid_7d"],
                                                                                 r["accounts_paid_30d"], r["fees_to_treasury_spread_usd"]))
        if not r["partial"]:
            spread_by_month[r["date"][:7]] = spread_by_month.get(r["date"][:7], 0.0) + r["fees_to_treasury_spread_usd"]
    first = next((r["date"] for r in rows if r["accounts_paid"]), None)
    if paying.get("first_day") != first:
        bad.append("paying.json first_day %s, the first day with a spread pull is %s" % (paying.get("first_day"), first))
    if paying.get("months_columns") != ["month", "payers", "spread_pulls_usd", "top10_usd", "top100_usd", "top1000_usd", "half_accounts", "median_usd"]:
        bad.append("paying.json months_columns %s" % paying.get("months_columns"))
    closed = {}
    for m in paying.get("months", []):
        month, payers, total, t10, t100, t1000, half, med = m
        closed[month] = m
        days = [d for d in by_day if d[:7] == month]
        if len(days) != calendar.monthrange(int(month[:4]), int(month[5:]))[1]:
            bad.append("%s: a closed month without every day complete in daily.json" % month)
        if abs(spread_by_month.get(month, 0.0) - total) > 0.005 * max(1, len(days)):
            bad.append("%s: spread pulls %.2f, its days sum to %.2f" % (month, total, spread_by_month.get(month, 0.0)))
        if not (0 < med <= total and t10 <= t100 <= t1000 <= total + 0.011 and 1 <= half <= payers):
            bad.append("%s: payers %s, total %s, top 10/100/1000 %s/%s/%s, half %s, median %s do not nest" % (month, payers, total, t10, t100, t1000, half, med))
        elif half > 10 and t10 * 2 >= total + 0.02 or half <= 10 and t10 * 2 < total - 0.02:
            bad.append("%s: accounts that paid half (%s) against the top ten's %s of %s" % (month, half, t10, total))
    for item in paying.get("revenue_by_cohort", []):
        if item["month"] not in closed:
            bad.append("revenue_by_cohort %s is not a closed month" % item["month"])
        elif abs(sum(item["by_cohort"].values()) - closed[item["month"]][2]) > 0.005 * max(1, len(item["by_cohort"])):
            bad.append("%s: revenue by cohort sums to %.2f, the month's spread pulls are %s" % (item["month"], sum(item["by_cohort"].values()), closed[item["month"]][2]))
        elif any(k != "none" and k > item["month"] for k in item["by_cohort"]):
            bad.append("%s: revenue from accounts first funded after the month" % item["month"])
    for c in paying.get("cohorts", []):
        if any(n > c["size"] or month < c["cohort"] for month, n in c["paying"]):
            bad.append("cohort %s: more paying accounts than its size, or a month before funding" % c["cohort"])

    # the site files
    ac, co = docs.get("accounts") or {}, docs.get("cohorts_traded") or {}
    start = (dt.date.fromisoformat(first) + dt.timedelta(days=1)).isoformat() if first else None
    for key, col, span in (("traded_1d", "accounts_paid", 1), ("traded_7d", "accounts_paid_7d", 7), ("traded_30d", "accounts_paid_30d", 30)):
        begin = (dt.date.fromisoformat(start) + dt.timedelta(days=span - 1)).isoformat() if start else "9999"
        for day, v in zip(ac.get("dates", []), ac.get(key, [])):
            want = by_day[day][col] if day in by_day and day >= begin else None
            if v != want:
                bad.append("accounts %s %s: %s, the aggregates give %s (null before %s)" % (key, day, v, want, begin))
                break
    first_month = (start[:7] if start[8:] == "01" else month_after(start[:7])) if start else "9999"
    src = {c["cohort"]: c for c in paying.get("cohorts", [])}
    for row in co.get("cohorts", []):
        c = src.get(row.get("month"))
        if row.get("month", "") < first_month or c is None or c["size"] != row.get("size"):
            bad.append("cohorts_traded %s: not a cohort of paying.json from %s, or a different size" % (row.get("month"), first_month))
            continue
        counts, month = dict(c["paying"]), row["month"]
        for k, v in enumerate(row.get("active") or []):
            if v is None or abs(v - counts.get(month, 0) / c["size"]) > 0.00005:
                bad.append("cohorts_traded %s month %d: %s, paying.json gives %.4f" % (row["month"], k, v, counts.get(month, 0) / c["size"]))
                break
            month = month_after(month)
    rep.check("ties", "accounts that traded: on-chain aggregates tie, and accounts and cohorts_traded tie to them", bad,
              "%d closed months, first day %s" % (len(closed), first))


REVENUE_AGES = [("age_12", 12, None), ("age_6_11", 6, 11), ("age_3_5", 3, 5), ("age_1_2", 1, 2), ("age_0", 0, 0)]


def check_revenue_accounts(rep, docs):
    """revenue_accounts.json against paying.json and the treasury share of spreads_daily.json, recomputed here.

    Every closed month of paying.json is shown or left out, once. A month shown has one treasury share on every one
    of its days in spreads_daily.json (which the gate ties to the reports); its accounts, accounts paying half,
    largest-account shares and shares by month first funded are paying.json's; its revenue, per account and median are
    its spread pulls divided by that share."""
    name = "revenue_accounts: against paying.json and the treasury share of spreads_daily"
    doc = docs.get("revenue_accounts")
    if not isinstance(doc, dict):
        return
    try:
        paying = strict_load(os.path.join(ONCHAIN_DATA, "paying.json"))
    except (OSError, ValueError) as exc:
        rep.check("ties", name, ["paying.json unreadable at %s: %s" % (ONCHAIN_DATA, str(exc)[:120])])
        return
    bad = []
    mo = doc.get("monthly") or {}
    months = mo.get("months") or []
    closed = {m[0]: dict(zip(paying.get("months_columns", []), m)) for m in paying.get("months", [])}
    left = [x.get("month") for x in doc.get("left_out") or []]
    if sorted(months + left) != sorted(closed) or len(set(months + left)) != len(months + left):
        bad.append("months shown %s and left out %s are not the closed months of paying.json %s" % (months, left, sorted(closed)))
    if any(not x.get("reason") for x in doc.get("left_out") or []):
        bad.append("a month left out without a reason")
    sp = docs.get("spreads_daily") or {}
    share_on = dict(zip(sp.get("dates", []), sp.get("share", [])))
    by_cohort = {r["month"]: r["by_cohort"] for r in paying.get("revenue_by_cohort", [])}
    num = lambda m: int(m[:4]) * 12 + int(m[5:7]) - 1  # noqa: E731
    for i, month in enumerate(months):
        src = closed.get(month)
        days = ["%s-%02d" % (month, d) for d in range(1, calendar.monthrange(int(month[:4]), int(month[5:]))[1] + 1)]
        shares = {share_on.get(d) for d in days}
        try:
            share = mo["treasury_share"][i]
            if src is None or None in shares or shares != {share}:
                bad.append("%s: shown, but its days carry treasury shares %s in spreads_daily (file says %s)" % (month, sorted(shares, key=str), share))
                continue
            total = src["spread_pulls_usd"]
            want = {"accounts": src["payers"], "half": src["half_accounts"]}
            for k, v in want.items():
                if mo[k][i] != v:
                    bad.append("%s: %s %s, paying.json has %s" % (month, k, mo[k][i], v))
            for k in ("10", "100", "1000"):
                if abs(mo["top" + k][i] - src["top%s_usd" % k] / total) > 0.00006:
                    bad.append("%s: top%s %s, paying.json gives %.4f" % (month, k, mo["top" + k][i], src["top%s_usd" % k] / total))
            if abs(mo["revenue"][i] - total / share) > 0.011:
                bad.append("%s: revenue %s is not the spread pulls %s over the share %s" % (month, mo["revenue"][i], total, share))
            if abs(mo["per_account"][i] - total / share / src["payers"]) > 0.011 or abs(mo["median"][i] - src["median_usd"] / share) > 0.011:
                bad.append("%s: per account %s and median %s are not the spread pulls over the share %s" % (month, mo["per_account"][i], mo["median"][i], share))
            funded = {c: v for c, v in (by_cohort.get(month) or {}).items() if c != "none"}
            base = sum(funded.values())
            for key, lo, hi in REVENUE_AGES:
                part = sum(v for c, v in funded.items() if lo <= num(month) - num(c) and (hi is None or num(month) - num(c) <= hi))
                if not base or abs(mo[key][i] - part / base) > 0.00006:
                    bad.append("%s: %s %s, paying.json gives %s" % (month, key, mo[key][i], round(part / base, 4) if base else None))
        except (KeyError, IndexError, TypeError) as exc:
            bad.append("%s: not shaped as the contract says (%s)" % (month, exc))
    if months and doc.get("as_of") != "%s-01T00:00:00Z" % month_after(months[-1]):
        bad.append("as_of %s is not the end of the last month shown, %s" % (doc.get("as_of"), months[-1]))
    rep.check("ties", name, bad, "%d months shown, %d left out" % (len(months), len(left)))


# ---- the contract's v3 additions

def exec_samples():
    """Every (day, market, size, snapshot) of <store>/exec/*.jsonl with its lines in the order written: [[line, ...]]."""
    held = {}
    for path in sorted(glob.glob(os.path.join(STORE, "exec", "*.jsonl"))):
        day = os.path.basename(path)[:-len(".jsonl")]
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                if not line.strip():
                    continue
                try:
                    row = json.loads(line)
                    ident = (day, row["key"], row["size"], row["snap"])
                except (ValueError, KeyError):
                    continue
                held.setdefault(ident, []).append(row)
    return list(held.values())


def exec_line(lines, venue):
    """A snapshot's observation of one venue: the first line it matched on (the capture's flag, its book and a two-sided
    Omni quote by the market pages' rule), or None; each venue on its own line (spec 50, B28)."""
    flag = "matched" if venue == "hl" else venue + "_matched"
    for r in lines:
        q = r.get("omni_bps")
        if r.get(flag) and r.get(venue + "_book_bps") is not None and q is not None and q <= COMPARE_SPREAD_LIMIT:
            return r
    return None


def check_v3(rep, docs, now):
    oi, markets = docs.get("oi_daily") or {}, market_files(docs)

    # dual-sided open interest: twice the one-sided total everywhere, and the API's own figure on Omni-sourced days
    bad, n = [], 0
    dual = oi.get("dual", [])
    for i, day in enumerate(oi.get("dates", [])):
        t, d = oi["total"][i], dual[i] if i < len(dual) else None
        if (t is None) != (d is None) or (t is not None and abs(d - 2 * t) > 0.011):
            bad.append("%s: dual %s, one-sided %s" % (day, d, t))
    at = {d: i for i, d in enumerate(oi.get("dates", []))}
    omni = (oi.get("sources") or []).index("omni") if "omni" in (oi.get("sources") or []) else None
    for path in sorted(glob.glob(os.path.join(STORE, "days", "*.json"))):
        try:
            day = strict_load(path)
        except (ValueError, OSError):
            continue
        i = at.get(day.get("date"))
        if i is None or oi["src"][i] != omni or i >= len(dual) or dual[i] is None:
            continue
        n += 1
        api = float((day.get("platform") or {}).get("dual_sided_oi") or 0)
        if abs(dual[i] - api) > 1.0:
            bad.append("%s: dual %.2f, the API's dual-sided open interest at the day's end %.2f" % (day["date"], dual[i], api))
    rep.check("ties", "oi_daily.dual: twice the one-sided total, and the API's dual-sided figure on Omni-sourced days", bad,
              "%d dates, %d against the API" % (len(dual), n))

    # swap_pairs: both legs against the listings' own files, range medians recomputed
    sp = docs.get("swap_pairs") or {}
    bad = []
    keys = [p.get("key") for p in sp.get("pairs", [])]
    for leg in ("perp", "swap"):
        for metric in ("ba100k", "carry"):
            if list(((sp.get(leg) or {}).get(metric) or {}).keys()) != keys:
                bad.append("%s.%s keys differ from the pairs list" % (leg, metric))
    if sorted(sp.get("range") or {}) != sorted(RANGE_KEYS):
        bad.append("range keys are %s" % list((sp.get("range") or {}).keys()))
    dates = sp.get("dates", [])
    sealed = {}
    for path in glob.glob(os.path.join(STORE, "days", "*.json")):
        try:
            sealed[os.path.basename(path)[:10]] = strict_load(path).get("pairs") or {}
        except (ValueError, OSError):
            pass
    if not bad:
        for p in sp.get("pairs", []):
            k = p["key"]
            for leg, rate, scale in (("perp", "funding_ann", 1.0), ("swap", "fin_long_ann", 365.0 / 360.0)):
                m = markets.get(p.get(leg))
                if m is None:
                    bad.append("%s: no market file for %s" % (k, p.get(leg)))
                    continue
                mi = {d: i for i, d in enumerate(m.get("dates", []))}
                for i, day in enumerate(dates):
                    j = mi.get(day)
                    ba, carry = sp[leg]["ba100k"][k][i], sp[leg]["carry"][k][i]
                    # a leg's bid-ask is its median over the snapshots in which both legs were quoted: the sealed day holds it
                    med = (sealed.get(day, {}).get(k) or {}).get("%s_ba100k_med" % leg)
                    want_ba = round(med, 2) if med is not None else None
                    want_carry = m[rate][j] * scale if j is not None and m[rate][j] is not None else None
                    if day not in sealed:
                        bad.append("%s: swap_pairs has a date with no sealed day file" % day)
                    elif ba != want_ba and not (num(ba) and num(want_ba) and abs(ba - want_ba) < 0.006):
                        bad.append("%s %s %s: bid-ask %r, the sealed day has %r" % (k, leg, day, ba, want_ba))
                    if (sp["perp"]["ba100k"][k][i] is None) != (sp["swap"]["ba100k"][k][i] is None):
                        bad.append("%s %s: one bid-ask leg without the other" % (k, day))
                    if (carry is None) != (want_carry is None) or (carry is not None and abs(carry - want_carry) > 2e-5):
                        bad.append("%s %s %s: carry %r, the listing's rate on a 365-day basis is %r" % (k, leg, day, carry, want_carry))
            if dates:
                last = dt.date.fromisoformat(dates[-1])
                for rk, span in RANGE_SPANS:
                    span = span_days(span, last)
                    idx = [i for i, d in enumerate(dates) if span is None or (last - dt.date.fromisoformat(d)).days < span]
                    node = (sp["range"].get(rk) or {}).get(k) or {}
                    for leg in ("perp", "swap"):
                        for metric, places in (("ba100k", 2), ("carry", 6)):
                            # the median runs over the dates in range on which both legs carry that figure
                            vals = [sp[leg][metric][k][i] for i in idx
                                    if sp["perp"][metric][k][i] is not None and sp["swap"][metric][k][i] is not None]
                            want = round(median(vals), places) if vals else None
                            have = node.get("%s_%s" % (leg, metric))
                            if (have is None) != (want is None) or (have is not None and abs(have - want) > 10 ** -places):
                                bad.append("range %s %s: %s_%s %r, the median of the dates in range is %r" % (rk, k, leg, metric, have, want))
                    both = sum(1 for i in idx if sp["perp"]["ba100k"][k][i] is not None and sp["swap"]["ba100k"][k][i] is not None)
                    if node.get("n") != both:
                        bad.append("range %s %s: n %r, dates with both legs quoted %d" % (rk, k, node.get("n"), both))
    rep.check("ties", "swap_pairs: bid-ask legs against the sealed days, carry against the listings on a 365-day basis, range medians recomputed", bad,
              "%d pairs, %d dates" % (len(keys), len(dates)))

    # markets_latest: class, group and listing date against classification.json
    bad = []
    try:
        cfg = strict_load(os.path.join(ROOT, "pipeline", "config", "classification.json"))["listings"]
    except (OSError, ValueError, KeyError) as exc:
        cfg = None
        bad.append("classification.json unreadable: %s" % exc)
    if cfg is not None:
        first_snapshot = min((v["listed"]["date"] for v in cfg.values() if (v.get("listed") or {}).get("evidence") == "snapshot"), default=None)
        dated = 0
        unfiled = []
        for r in (docs.get("markets_latest") or {}).get("rows", []):
            c = cfg.get(r.get("ticker"))
            if c is None:
                unfiled.append(r)                # classified and dated by rule: its date is checked against the store below
                continue
            if r.get("cls") != c.get("cls") or r.get("group") != c.get("group"):
                bad.append("%s: group %s and class %s, classification.json has %s and %s" % (r["ticker"], r.get("group"), r.get("cls"), c.get("group"), c.get("cls")))
            known = c.get("listed") or {}
            if r.get("listed") is not None:
                dated += 1
                if r["listed"] != known.get("date"):
                    bad.append("%s: listed %s, classification.json has %s" % (r["ticker"], r["listed"], known.get("date")))
            elif known.get("date") and not (known.get("evidence") == "snapshot" and known["date"] == first_snapshot):
                # only a listing already present in the first snapshot has an unknown listing date
                bad.append("%s: listed is null, classification.json dates it %s (%s)" % (r["ticker"], known["date"], known.get("evidence")))
        bad += unfiled_listing_dates(unfiled, ((docs.get("markets_latest") or {}).get("as_of") or "")[:10])
        note = "%d rows dated; a listing already in the first snapshot (%s) has no known date" % (dated, first_snapshot)
        if unfiled:
            note += "; %d not in the file, dated against the raw store: %s" % (
                len(unfiled), ", ".join("%s %s" % (r["ticker"], r.get("listed")) for r in unfiled[:5]))
    rep.check("ties", "markets_latest: group, class and listing date against classification.json", bad, note if cfg is not None else None)

    # Protocol Treasury: on-chain inflow per report period against the reported two-week inflow
    tre, fin = docs.get("treasury") or {}, docs.get("financials") or {}
    by_day = dict(zip(tre.get("dates", []), tre.get("inflow", [])))
    bad, apart, covered, sum_rep, sum_chain = [], [], 0, 0.0, 0.0     # apart: the differences, a warning (the owner, 4 Dec 2026)
    for p in fin.get("periods", []):
        reported = p.get("treasury_inflow")
        if not reported or not is_date(p.get("start")) or not is_date(p.get("end")):
            continue
        day, total, complete = dt.date.fromisoformat(p["start"]) + dt.timedelta(days=1), 0.0, True
        while day <= dt.date.fromisoformat(p["end"]):          # reports are cut during their day: UTC days start+1..end
            if day.isoformat() not in by_day or by_day[day.isoformat()] is None:
                complete = False
                break
            total += by_day[day.isoformat()]
            day += dt.timedelta(days=1)
        if not complete:
            continue
        covered += 1
        sum_rep += reported
        sum_chain += total
        if abs(total / reported - 1) > INFLOW_TOLERANCE:
            apart.append("%s to %s: on-chain inflow %.2f is %+.2f%% from the reported %s (past %.0f%%)"
                         % (p["start"], p["end"], total, 100 * (total / reported - 1), reported, 100 * INFLOW_TOLERANCE))
    if covered and abs(sum_chain / sum_rep - 1) > INFLOW_TOLERANCE_TOTAL:
        apart.append("all covered periods: on-chain %.2f is %+.2f%% from the reported %.0f (past %.0f%%)"
                     % (sum_chain, 100 * (sum_chain / sum_rep - 1), sum_rep, 100 * INFLOW_TOLERANCE_TOTAL))
    if not covered:
        bad.append("no report period is covered by the on-chain inflow series")
    try:
        want = sorted(({"date": r.get("metrics_date") or r["published_at"][:10], "holdings": r["treasury_holdings"]}
                       for r in strict_load(os.path.join(STORE, "reports.json"))
                       if r.get("treasury_holdings") is not None and r.get("published_at") and not r.get("date_issue")), key=lambda x: x["date"])
        if tre.get("reported") != want:
            bad.append("treasury.reported differs from the holdings printed in the reports store (%d against %d)" % (len(tre.get("reported", [])), len(want)))
    except (OSError, ValueError, KeyError) as exc:
        bad.append("reports store unreadable: %s" % str(exc)[:100])
    # the owner, 4 Dec 2026: a difference between the two is told, it never holds the site; that a period is covered at
    # all, and the reported holdings, still block
    rep.check("ties", "treasury: a report period covered by the on-chain inflow series; reported holdings from the reports", bad,
              "%d periods covered" % covered if covered else None)
    rep.check("ties", "treasury: on-chain inflow within %.0f%% of each reported two-week inflow and %.0f%% in total (a warning: it never holds the site)"
              % (100 * INFLOW_TOLERANCE, 100 * INFLOW_TOLERANCE_TOTAL), apart,
              "%d periods, on-chain %+.2f%% in total" % (covered, 100 * (sum_chain / sum_rep - 1)) if covered else None, warn=True)

    # execution_venue against the sample store, venue by venue; refused ticks are counted, never failed
    ev = docs.get("execution_venue") or {}
    venues = [v.get("key") for v in ev.get("venues", [])]
    samples = exec_samples()
    bad, soft = [], []
    # The builder dates the file by the newest moment of a matched pair (build_execution.py: omni_at and the venue's
    # own stamp), so the file is current when no matched pair in the store is newer than its as_of. Tick names cannot
    # decide this, and both ways of reading them held the site: a tick on which no pair matched leaves as_of at an
    # earlier tick (23 Nov 2026 21:00 UTC: the Omni reading was 78 s older than the books), and a book read just
    # before the tick dates the file a second before the tick's name (24 Nov 2026 00:00 UTC: as_of 23:59:59).
    moments = [m for lines in samples for v in venues for r in [exec_line(lines, v)] if r
               for m in (r.get("omni_at"), r.get("hl_at" if v == "hl" else v + "_at")) if m]
    moment = max(moments)[:19] + "Z" if moments else None
    current = moment is None or (is_time(ev.get("as_of")) and is_time(moment) and parse_time(moment) <= parse_time(ev["as_of"]))
    for v in venues:
        status = None if v == "hl" else v + "_status"
        matched = sum(1 for lines in samples if exec_line(lines, v))
        # a refusal is read where the venue matched on no line: from the first matched line, else the first
        seen = [exec_line(lines, v) or next((r for r in lines if r.get("matched")), lines[0]) for lines in samples]
        refused = sum(1 for r in seen if status and r.get(status) == "venue_unavailable")
        block = ((ev.get("match") or {}).get("venues") or {}).get(v) or {}
        if current:                                # the file is current with the store: counts must agree
            if block.get("matched") != matched:
                bad.append("%s: the file counts %r matched samples, the store has %d" % (v, block.get("matched"), matched))
            if v != "hl" and block.get("unavailable") != refused:
                bad.append("%s: the file counts %r refused samples, the store has %d" % (v, block.get("unavailable"), refused))
        last = max((r["snap"] for r in (exec_line(lines, v) for lines in samples) if r), default=None)
        age = now - dt.datetime.strptime(last[:14], "%Y%m%dT%H%MZ") if last else None
        if age is None or age > dt.timedelta(hours=OTHER_VENUES_STALE_H):
            all_refused = sum(1 for r in seen if status and r.get(status) == "venue_unavailable")
            soft.append("%s: no matched sample %s (%d ticks refused by the venue for this location)"
                        % (v, "in the store" if last is None else "since %s, %s ago" % (last, fmt_age(age)), all_refused))
    if not current:
        bad.append("execution_venue.json was built before the newest matched sample (%s after %s): rebuild" % (moment, ev.get("as_of")))
    rep.check("ties", "execution_venue: every venue's matched and refused samples against the sample store", bad,
              "%d samples; %s" % (len(samples), ", ".join(venues)))
    if soft:
        rep.check("freshness", "every venue has a matched sample in the last %d hours" % OTHER_VENUES_STALE_H, soft, warn=True)


# ---- Execution: the funding heatmap and the comparison of every shared market (preview, 2 Dec 2026)

FUNDING_MAP_ROWS, FUNDING_MAP_DAYS = 15, 30
COMPARE_CAP, COMPARE_SIZES = 50, ("1k", "100k", "1m")
COMPARE_RANGES = (("7D", 7), ("30D", 30), ("90D", 90), ("180D", 180), ("YTD", "ytd"), ("1Y", 365), ("All", None))


def funding_detail_errors(fm, latest, markets):
    """Independent replay from published intraday samples and the two normalized daily financing legs."""
    errors = []
    clock = latest.get("as_of")
    if not clock or fm.get("avg7d_as_of") != clock:
        return ["7D funding clock differs from the latest market snapshot"]
    end = dt.datetime.strptime(clock, "%Y-%m-%dT%H:%M:%SZ")
    leaders = set(fm.get("tickers", []))
    means, counts = fm.get("avg7d") or {}, fm.get("avg7d_count") or {}
    if set(means) != leaders or set(counts) != leaders:
        errors.append("7D funding has a different universe from the heatmap")
    for ticker in leaders:
        intra = markets.get(ticker, {}).get("intraday", {})
        slots = {}
        # The market-file gate checks that the samples are sorted. Last valid sample wins each slot.
        for ts, rate in zip(intra.get("ts", []), intra.get("funding_ann", [])):
            try:
                delta = end - dt.datetime.strptime(ts, "%Y-%m-%dT%H:%MZ")
                valid_rate = type(rate) in (float, int) and math.isfinite(rate)
            except (TypeError, ValueError, OverflowError):
                continue
            slot = delta // dt.timedelta(minutes=30)
            if 0 <= slot < 336 and valid_rate:
                slots[slot] = rate
        count = len(slots)
        complete = count / 336 >= .8 and all(any(i in slots for i in range(first, first + 48))
                                              for first in range(0, 336, 48))
        got = means.get(ticker)
        valid = (type(got) in (float, int) and abs(got - math.fsum(slots.values()) / count) <= 5.01e-10
                 if complete else got is None)
        if not valid or type(counts.get(ticker)) is not int or counts[ticker] != count:
            errors.append("%s: 7D funding or valid slot count differs" % ticker)

    active = {r["ticker"] for r in latest.get("rows", []) if r.get("type") == "swap"}
    last = max(m["dates"][-1] for m in markets.values() if m.get("dates"))
    cutoff = (dt.date.fromisoformat(last) - dt.timedelta(days=29)).isoformat()
    volumes, legs, first = {}, {}, None
    for ticker in active:
        m = markets.get(ticker, {})
        if m.get("type") != "swap":
            errors.append("%s: expected an active swap file" % ticker)
        ds = m.get("dates", [])
        volumes[ticker] = sum(round(100 * v) for d, v in zip(ds, m.get("vol24h", [])) if d >= cutoff and v)
        for side in ("long", "short"):
            values = dict(zip(ds, m.get("fin_" + side + "_ann", [])))
            legs[ticker, side] = values
            for d, value in values.items():
                if value is not None and (first is None or d < first):
                    first = d
    dates = []
    while first and first <= last:
        dates.append(first)
        first = (dt.date.fromisoformat(first) + dt.timedelta(days=1)).isoformat()
    swaps = fm.get("swaps") or {}
    if swaps.get("tickers") != sorted(active, key=lambda t: (-volumes[t], t)) or swaps.get("dates") != dates:
        errors.append("active swaps, 30-day volume order or financing date coverage differs")
    for side in ("long", "short"):
        expected = {t: [legs[t, side].get(d) for d in dates] for t in active}
        if swaps.get(side) != expected:
            errors.append("swap %s financing differs from normalized market files" % side)
    return errors


def check_funding_map(rep, docs):
    """funding_map against the market files: the 15 perpetuals with the most volume over the last 30 days of the files,
    overall and among crypto and among TradFi perpetuals, and each one's end-of-day funding on every date."""
    fm, bad = docs.get("funding_map") or {}, []
    perps = {t: m for t, m in market_files(docs).items() if m.get("type") == "perp" and m.get("dates")}
    last = max((m["dates"][-1] for m in perps.values()), default=None)
    if last is None:
        rep.check("ties", "funding_map against the market files", ["no perpetual market file"])
        return
    since = (dt.date.fromisoformat(last) - dt.timedelta(days=FUNDING_MAP_DAYS - 1)).isoformat()
    vol = {t: sum(v or 0 for d, v in zip(m["dates"], m["vol24h"]) if since <= d <= last) for t, m in perps.items()}
    ordered = sorted((t for t in vol if vol[t] > 0), key=lambda t: (-vol[t], t))
    members = {"all": None, "crypto": ("crypto_majors", "other_crypto", "unclassified"), "tradfi_perp": ("tradfi_perp",)}
    want = {g: [t for t in ordered if m is None or perps[t].get("group") in m][:FUNDING_MAP_ROWS] for g, m in members.items()}
    if fm.get("groups") != want:
        bad.append("groups %s, the market files' leaders over %d days %s" % (fm.get("groups"), FUNDING_MAP_DAYS, want))
    if fm.get("tickers") != [t for t in ordered if any(t in v for v in want.values())]:
        bad.append("tickers are not the groups' union by volume")
    dates = fm.get("dates") or []
    if dates and dates[0] < "2026-01-24":
        bad.append("dates start %s, before daily funding per market exists (24 Jan 2026)" % dates[0])
    if dates and (dates[-1] != last or len(dates) != (dt.date.fromisoformat(dates[-1]) - dt.date.fromisoformat(dates[0])).days + 1):
        bad.append("dates %s to %s (%d) are not every day to the market files' last day %s" % (dates[0], dates[-1], len(dates), last))
    for t in fm.get("tickers") or []:
        have = dict(zip(perps.get(t, {}).get("dates", []), perps.get(t, {}).get("funding_ann", [])))
        got = (fm.get("rate") or {}).get(t) or []
        off = [d for d, v in zip(dates, got) if v != have.get(d)]
        if len(got) != len(dates) or off:
            bad.append("%s: %d dates differ from market/%s.json (%s)" % (t, len(off), t, ", ".join(off[:3])))
        if abs((fm.get("vol_window") or {}).get(t, -1) - vol.get(t, 0)) > 0.05:
            bad.append("%s: vol_window %s, the market files give %.2f" % (t, (fm.get("vol_window") or {}).get(t), vol.get(t, 0)))
    bad.extend(funding_detail_errors(fm, docs.get("markets_latest") or {}, market_files(docs)))
    rep.check("ties", "funding_map against the market files (30-day leaders, daily and 7D funding, swap financing)", bad,
              "%d markets, %s to %s" % (len(fm.get("tickers") or []), dates[0] if dates else "-", dates[-1] if dates else "-"))


def _jsonl(path):
    opener = gzip.open if path.endswith(".gz") else open
    with opener(path, "rt") as fh:
        for line in fh:
            if line.strip():
                try:
                    yield json.loads(line)
                except ValueError:
                    continue


COMPARE_FLOOR = 8      # a published median or funding mean rests on this many samples or readings at least (spec 46)


def compare_wider():
    """The publish switch of the wider comparison, read here on its own: VM_COMPARE_PUBLISH `on` or `off` for this run,
    else pipeline/config/compare.json `publish`, off by default."""
    value = os.environ.get("VM_COMPARE_PUBLISH", "").strip().lower()
    if value in ("on", "off"):
        return value == "on"
    try:
        return strict_load(os.path.join(ROOT, "pipeline", "config", "compare.json")).get("publish") == "on"
    except (OSError, ValueError, AttributeError):
        return False


_COMPARE_READ = {}
COMPARE_SPREAD_LIMIT = round(2.0 / 3.0 * 1e4, 4)   # the two-sided rule (two_sided_bps: bid at least half the ask), 4 decimals


def compare_samples(cfg):
    """The comparison lines of the store, every line of a reading kept: ({(ticker, size): {snap: [(day, row, folder), ...]}},
    {ticker: {snap: (day, funding row)}}), a reading's compare line first, then its exec lines as written. compare/ only
    while the publish switch is on (compare_wider); exec/ for the nine pairs. Read once a run while the files stand: the
    two ties share it and neither changes it (spec 50, E11)."""
    pairs = {m["key"]: m for m in cfg["markets"]}
    wider = compare_wider()
    paths = (sorted(glob.glob(os.path.join(STORE, "compare", "*.jsonl*"))) if wider else []) + sorted(glob.glob(os.path.join(STORE, "exec", "*.jsonl")))
    try:
        stamp = (STORE, wider, tuple(sorted((k, m["omni"]) for k, m in pairs.items())),
                 tuple((p, os.stat(p).st_mtime_ns, os.stat(p).st_size) for p in paths))
    except OSError:
        stamp = None
    if stamp is not None and stamp in _COMPARE_READ:
        return _COMPARE_READ[stamp]
    cost, fund = {}, {}
    for path in paths:
        day = os.path.basename(path)[:10]
        folder = "exec" if os.path.basename(os.path.dirname(path)) == "exec" else "compare"
        for r in _jsonl(path):
            if folder == "compare":
                if not r.get("key") or not r.get("snap"):
                    continue
                if r.get("kind") == "funding":
                    fund.setdefault(r["key"], {})[r["snap"]] = (day, r)
                elif r.get("size") in COMPARE_SIZES:
                    cost.setdefault((r["key"], r["size"]), {}).setdefault(r["snap"], []).append((day, r, "compare"))
            else:
                m = pairs.get(r.get("key"))
                if m and r.get("size") in COMPARE_SIZES and r.get("snap"):
                    cost.setdefault((m["omni"], r["size"]), {}).setdefault(r["snap"], []).append((day, r, "exec"))
    _COMPARE_READ.clear()
    if stamp is not None:
        _COMPARE_READ[stamp] = (cost, fund)
    return _COMPARE_READ.get(stamp) or (cost, fund)


def compare_counts(r, v, win):
    """A venue's cost counts on a line: its book cost exists and was read within `win` of Omni's quote; where Omni quoted the
    size, the capture's own flag (`matched`, `<venue>_matched`) says so, elsewhere the stored gap, strictly inside."""
    if r.get(v + "_book_bps") is None:
        return False
    flag = "matched" if v == "hl" else v + "_matched"
    if r.get("omni_bps") is not None and flag in r:
        return bool(r[flag])
    gap = r.get("gap_s" if v == "hl" else v + "_gap_s")
    return gap is not None and abs(gap) < win


def compare_obs(lines, win):
    """One reading's lines -> {"day", "omni", "hl", "lighter"}: per venue the first line it counts on against a two-sided
    Omni quote, else the first it counts on; Omni's quote from the first line with a two-sided one and a venue counting."""
    rows = [r for _, r, _ in lines]
    quote = lambda r: r.get("omni_bps") is not None and r["omni_bps"] <= COMPARE_SPREAD_LIMIT
    o = {"day": lines[0][0]}
    for v in ("hl", "lighter"):
        o[v] = next((r for r in rows if compare_counts(r, v, win) and quote(r)), None) or next((r for r in rows if compare_counts(r, v, win)), None)
    q = next((r for r in rows if quote(r) and (compare_counts(r, "hl", win) or compare_counts(r, "lighter", win))), None)
    o["omni"] = q["omni_bps"] if q else None
    o["clock"] = (q or rows[0]).get("omni_at")
    return o


def compare_lighter_pairs():
    try:
        pairs = strict_load(os.path.join(ROOT, "pipeline", "config", "lighter_pairs.json")).get("pairs", {})
    except (OSError, ValueError):
        return {}
    return {ticker: pair["symbol"] for ticker, pair in pairs.items()}


def compare_rates(cfg, lighter_pairs=None):
    """Verified per-side taker rates for the individual instrument a sample priced."""
    try:
        extra = strict_load(os.path.join(ROOT, "pipeline", "config", "compare_pairs.json")).get("markets", [])
    except (OSError, ValueError):
        extra = []
    reviewed = {m["omni"]: m for m in extra}
    reviewed.update({m["omni"]: m for m in cfg["markets"]})
    hl_ok, lt_ok = cfg["hyperliquid"]["verified_taker_bps"], list(cfg["lighter"]["verified_taker_bps"])
    if lighter_pairs is None:
        lighter_pairs = compare_lighter_pairs()

    def rates(t, v, instrument):
        m = reviewed.get(t)
        if v == "lighter":
            if t in lighter_pairs and lighter_pairs[t] != instrument:
                return []
            lt = (m.get("lighter") or {}) if m else None
            return lt_ok if lt is None or (lt.get("taker_fee_bps") is not None and lt.get("symbol") == instrument) else []
        if m and (m.get("taker_fee_bps") is None or m.get("hl") != instrument):
            return []
        parts = instrument.split(":")
        if len(parts) == 1:
            return hl_ok["core"]
        if len(parts) == 2 and parts[0] and parts[0] != "core" and parts[1]:
            return hl_ok.get(parts[0], [])
        return []
    return rates


def compare_fees(rates, t, v, rows):
    """Verify and fill fee readings independently within each recorded instrument, then restore the time order."""
    if not rows:
        return None
    by_instrument = {}
    fee_field = v + "_fee_side_bps"
    for i, row in enumerate(rows):
        instrument = row.get(v)
        if not isinstance(instrument, str) or instrument.split() != [instrument]:
            return None
        by_instrument.setdefault(instrument, []).append((i, row.get(fee_field)))
    out = [None] * len(rows)
    for instrument, indexed in by_instrument.items():
        verified = rates(t, v, instrument)
        read = [f for _, f in indexed if f is not None]
        if not read or (v == "lighter" and len(read) != len(indexed)):
            return None
        if any(type(f) not in (int, float) or not any(abs(f - x) < 1e-6 for x in verified) for f in read):
            return None
        last = read[0]
        for i, f in indexed:
            if f is not None:
                last = f
            out[i] = last
    return out


def compare_optional_samples(cost, obs, through, window, markets):
    """Join optional quotes to the same reading's clock, without affecting the baseline medians."""
    if not through or not compare_wider():
        return
    end = str(through).replace("-", "").replace(":", "")[:13] + "Z"
    files = {os.path.basename(p)[:-5] for p in glob.glob(os.path.join(STORE, "binance", "*.json"))}
    if not files:
        return
    by_slot = {}
    for key, readings in obs.items():
        if not cex.agrees(key[0], markets[key[0]].get("group")):
            continue
        for stamp, entry in zip(sorted(cost[key]), readings):
            if stamp in files and stamp <= end and entry["clock"]:
                by_slot.setdefault(stamp, {})[key] = entry
    for stamp, entries in by_slot.items():
        quotes = cex.read_snapshot(STORE, stamp).get("Binance", {})
        for (ticker, size), row in entries.items():
            price = quotes.get(ticker, {}).get(size)
            if price:
                try:
                    observed = dt.datetime.fromisoformat(price["at"].replace("Z", "+00:00"))
                    reference = dt.datetime.fromisoformat(row["clock"].replace("Z", "+00:00"))
                    if abs((observed - reference).total_seconds()) < window:
                        row["binance"] = price
                except (TypeError, ValueError, AttributeError):
                    continue


def compare_optional_costs(observations, omni, lower, expected):
    quotes = [o["binance"] for o in observations if "binance" in o]
    if not quotes:
        return {}
    orders = [p for p in quotes if not p["split"]]
    result = dict(binance=None, binance_all=None, binance_fee=None, binance_n=len(orders),
                  binance_split_n=len(quotes) - len(orders), cheapest_binance=None,
                  cheapest_fee_binance=None, binance_common_n=None)
    if len(orders) >= COMPARE_FLOOR:
        fee = 2 * orders[-1]["fee"]
        price = median([x["bps"] for x in orders])
        book = median([x["bps"] - 2 * x["fee"] for x in orders])
        result.update(binance=round(book, 2), binance_all=round(price, 2), binance_fee=fee)
        if omni is not None:
            result["binance_common_n"] = sum(all(o[v] is not None for v in ["omni", *lower])
                                              for o in observations if o.get("binance") and not o["binance"]["split"])
            result["cheapest_binance"] = omni < min([book] + [bounds[0] for bounds in lower.values()])
            if all(expected[v + "_all"] is not None for v in lower):
                result["cheapest_fee_binance"] = omni < min([price] + [bounds[1] for bounds in lower.values()])
    return result


def check_execution_compare(rep, docs):
    """execution_compare recomputed from the sample store: compare/ readings and the nine pairs' exec/ lines, one observation
    per venue and reading; rows ranked by the latest table's 24-hour volume; ranges ending on the build's day (the latest
    table's, or the newest reading's when later); medians per venue over the samples it counts in (the capture's own
    window verdict where Omni quoted), Omni's over those where it quoted two-sided and a venue counts; Hyperliquid's
    rounding (hl_round, the median of hl_round_bps over the samples its cost counts); each venue's all-in median and fee from
    each sample's own fee reading; the verdicts, fees excluded and included, on the unrounded figures, each sample's cost
    less its own rounding; funding means; each only from 8 samples or readings (the floor), and compare/ only while the
    publish switch is on. Rows: at most 50 per group and per venue for TradFi perpetuals."""
    doc, bad = docs.get("execution_compare") or {}, []
    try:
        cfg = strict_load(os.path.join(ROOT, "pipeline", "config", "venues.json"))
    except (OSError, ValueError) as exc:
        rep.check("ties", "execution_compare against the sample store", ["venues.json unreadable: %s" % exc])
        return
    win = doc.get("window_s")
    if win != cfg.get("match_window_s"):
        bad.append("window_s %r, venues.json match_window_s %r" % (win, cfg.get("match_window_s")))
    cost, fund = compare_samples(cfg)
    lighter_pairs = compare_lighter_pairs()
    rates = compare_rates(cfg, lighter_pairs)
    rows = {r.get("ticker"): r for r in (docs.get("markets_latest") or {}).get("rows", [])}
    tradfi = {t for t, row in rows.items() if row.get("group") == "tradfi_perp"}
    hl_tradfi = {t for (t, _), held in cost.items() if t in tradfi and any(r.get("hl") for ls in held.values() for _, r, _ in ls)}
    hl_tradfi.update(t for t, held in fund.items() if t in tradfi and any(r.get("hl") for _, r in held.values()))
    instruments = {(t, r.get("lighter")) for (t, _), held in cost.items() if t in tradfi
                   for ls in held.values() for _, r, _ in ls if r.get("lighter") or r.get("lighter_book_bps") is not None}
    instruments.update((t, r.get("lighter")) for t, held in fund.items() if t in tradfi for _, r in held.values()
                       if r.get("lighter") or r.get("lighter_funding") is not None or r.get("lighter_funding_next") is not None)
    wrong = [(t, str(symbol)) for t, symbol in instruments if t not in lighter_pairs or symbol != lighter_pairs[t]]
    if wrong:
        bad.append("unreviewed Lighter TradFi pairs in the sample store: %s" % sorted(wrong)[:6])
    lt_tradfi = {t for t, symbol in instruments if symbol}
    have = {t for (t, _), v in cost.items() if v} | {t for t, v in fund.items() if v}
    group = lambda r: {"tradfi_perp": "tradfi_perp", "tradfi_swap": "swap"}.get(r.get("group"), "crypto")
    want, per = [], {}
    for t in sorted((t for t in have if t in rows), key=lambda t: (-(rows[t].get("vol24h") or 0), t)):
        g = group(rows[t])
        counts = [(g, "hl")]
        if g == "tradfi_perp" and t in lt_tradfi:
            counts = counts + [(g, "lighter")] if t in hl_tradfi else [(g, "lighter")]
        eligible = [key for key in counts if per.get(key, 0) < COMPARE_CAP]
        if eligible:
            for key in eligible:
                per[key] = per.get(key, 0) + 1
            want.append(t)
    off = [m.get("key") for m in doc.get("markets") or [] if m.get("key") in rows and m.get("group") != group(rows[m["key"]])]
    if off:
        bad.append("markets in another group than the latest table gives: %s" % ", ".join(off[:6]))
    keys = [m.get("key") for m in doc.get("markets") or []]
    if keys != want:
        bad.append("markets %s, the store's shared markets by 24-hour volume %s" % (keys[:6], want[:6]))
    days = sorted({ls[0][0] for v in cost.values() for ls in v.values()} | {d for v in fund.values() for d, _ in v.values()})

    def med(xs):
        xs = sorted(xs)
        return None if not xs else (xs[len(xs) // 2] if len(xs) % 2 else (xs[len(xs) // 2 - 1] + xs[len(xs) // 2]) / 2)

    built = str((docs.get("markets_latest") or {}).get("as_of") or "")[:10]
    end = max(d for d in (built if re.match(r"^\d{4}-\d\d-\d\d$", built) else None, days[-1]) if d) if days else None
    if doc.get("range_end") != end:
        bad.append("range_end %r, the build's day is %r (the latest table's, or the newest reading's when later)" % (doc.get("range_end"), end))
    n = 0
    if days:
        last = dt.date.fromisoformat(end)
        obs = {(t, size): [compare_obs(held[s], win or 0) for s in sorted(held)] for (t, size), held in cost.items() if t in want}
        compare_optional_samples(cost, obs, (docs.get("markets_latest") or {}).get("as_of"), win or 0, rows)
        for label, span in COMPARE_RANGES:
            start = None if span is None else (last.replace(month=1, day=1) if span == "ytd" else last - dt.timedelta(days=span - 1)).isoformat()
            block = (doc.get("range") or {}).get(label) or {}
            for t in want:
                got = block.get(t) or {}
                for size in COMPARE_SIZES:
                    os_ = [o for o in obs.get((t, size), []) if start is None or o["day"] >= start]
                    c = got.get(size) or {}
                    # each median only from the floor's samples: below it the figure is absent
                    omni = [o["omni"] for o in os_ if o["omni"] is not None]
                    om = med(omni) if len(omni) >= COMPARE_FLOOR else None
                    exp, low = {"omni": om, "omni_n": len(omni)}, {}
                    for v in ("hl", "lighter"):
                        vr = [o[v] for o in os_ if o[v] is not None]
                        exp[v + "_n"] = len(vr)
                        if len(vr) < COMPARE_FLOOR:
                            exp.update({v: None, v + "_all": None, v + "_fee": None})
                            if v == "hl":
                                exp["hl_round"] = None
                            continue
                        book = [r[v + "_book_bps"] for r in vr]
                        rnd = [(r.get("hl_round_bps") or 0.0) if v == "hl" else 0.0 for r in vr]
                        fees = compare_fees(rates, t, v, vr)
                        allin = [b + 2 * f for b, f in zip(book, fees)] if fees else None
                        exp[v] = med(book)
                        exp[v + "_all"] = med(allin) if allin else None
                        exp[v + "_fee"] = 2 * fees[-1] if fees else None
                        if v == "hl":
                            # how much Hyperliquid's aggregated book can overstate its cost, over the same samples (0 on the
                            # finest book): the page says `coarser book` where it is above 0
                            exp["hl_round"] = med(rnd)
                        low[v] = (med([b - x for b, x in zip(book, rnd)]), med([a - x for a, x in zip(allin or book, rnd)]))
                    optional = compare_optional_costs(os_, om, low, exp)
                    if {k: v for k, v in c.items() if "binance" in k} != optional:
                        bad.append("%s %s %s: Binance medians, fees, eligibility or verdicts differ" % (label, t, size))
                    for k, x in exp.items():
                        n += 1
                        if (x is None) != (c.get(k) is None) or (x is not None and abs(x - c[k]) > 0.011):
                            bad.append("%s %s %s %s: %r, the store gives %r" % (label, t, size, k, c.get(k), x))
                    common = None
                    if om is not None and low:
                        common = len([o for o in os_ if all(o[v] is not None for v in ["omni", *low])])
                    if c.get("common_n", -1) != common:
                        bad.append("%s %s %s common_n differs from shared slots" % (label, t, size))
                    # the verdict, on the unrounded figures: Omni below every venue's lower bound
                    for k, i in (("cheapest", 0), ("cheapest_fee", 1)):
                        x = None if om is None or not low else all(om < lo[i] for lo in low.values())
                        n += 1
                        if c.get(k, "absent") is not x:
                            bad.append("%s %s %s %s: %r, the store gives %r" % (label, t, size, k, c.get(k, "absent"), x))
                fl = [r for d, r in (fund.get(t) or {}).values() if start is None or d >= start]
                fu = got.get("funding") or {}
                slots = {}
                for k in ("omni", "hl", "lighter"):
                    xs = [r[k + "_funding"] for r in fl if type(r.get(k + "_funding")) in (int, float)
                          and math.isfinite(r[k + "_funding"])]
                    if fu.get(k + "_n") != len(xs):
                        bad.append("%s %s funding %s count differs" % (label, t, k))
                    if len(xs) >= COMPARE_FLOOR:
                        slots[k] = {i for i, r in enumerate(fl) if type(r.get(k + "_funding")) in (int, float)
                                    and math.isfinite(r[k + "_funding"])}
                    x = sum(xs) / len(xs) if len(xs) >= COMPARE_FLOOR else None
                    n += 1
                    actual = fu.get(k)
                    if ((x is None) != (actual is None)
                            or (x is not None and (type(actual) not in (int, float) or not math.isfinite(actual)
                                                   or abs(x - actual) > 2e-6))):
                        bad.append("%s %s funding %s: %r, the store gives %r" % (label, t, k, fu.get(k), x))
                common = len(set.intersection(*slots.values())) if "omni" in slots and len(slots) > 1 else None
                if fu.get("common_n", -1) != common:
                    bad.append("%s %s funding common_n differs from shared slots" % (label, t))
    rep.check("ties", "execution_compare against the sample store (rows, medians, roundings, fees, verdicts, funding means)", bad[:12],
              "%d markets, %d figures recomputed, readings %s, ranges end %s" % (len(want), n, doc.get("readings"), end))


def check_market_cost(rep, docs):
    """market_cost/<TICKER>.json (a market page's cost card) recomputed from the sample store, as execution_compare is,
    one UTC day at a time: one observation per venue and reading; a venue counts when its book is within window_s of
    Omni's quote (the capture's own verdict where Omni quoted); Omni's median over the samples where it quoted two-sided
    and a venue counts; a venue's column carries the median of its samples' own all-in costs (`<venue>`, null on a day whose
    fee cannot be stated) or the book cost alone (`<venue>_book`); n is the most any of them counts. Files: every market
    page with a day on which a venue counts, and the index lists them."""
    bad, n = [], 0
    try:
        cfg = strict_load(os.path.join(ROOT, "pipeline", "config", "venues.json"))
    except (OSError, ValueError) as exc:
        rep.check("ties", "market_cost against the sample store", ["venues.json unreadable: %s" % exc])
        return
    win = cfg.get("match_window_s") or 0
    rates = compare_rates(cfg)
    files = {k[len("market_cost/"):]: d for k, d in docs.items() if k.startswith("market_cost/") and k != "market_cost/index"}
    pages = set((docs.get("market/index") or {}).get("tickers") or [])
    cost, _ = compare_samples(cfg)

    def med(xs):
        xs = sorted(xs)
        return None if not xs else (xs[len(xs) // 2] if len(xs) % 2 else (xs[len(xs) // 2 - 1] + xs[len(xs) // 2]) / 2)

    by = {}
    for (t, size), held in cost.items():
        if t in pages:
            for s in sorted(held):
                o = compare_obs(held[s], win)
                by.setdefault(t, {}).setdefault(size, {}).setdefault(o["day"], []).append(o)
    counted = lambda os_: any(o[v] is not None for o in os_ for v in ("hl", "lighter"))
    want = sorted(t for t, sizes in by.items() if any(counted(os_) for rows in sizes.values() for os_ in rows.values()))
    if sorted(files) != want:
        bad.append("market_cost files for %s, the store gives %s" % (sorted(files)[:6], want[:6]))
    if ((docs.get("market_cost/index") or {}).get("tickers")) != sorted(files):
        bad.append("market_cost/index.json does not list the market_cost files")
    for t in want:
        doc = files.get(t) or {}
        dates = doc.get("dates") or []
        sized = {size: rows for size, rows in by[t].items() if any(counted(os_) for os_ in rows.values())}
        days = sorted({d for rows in sized.values() for d, os_ in rows.items() if counted(os_)})
        if dates != days or sorted(doc.get("cost") or {}) != sorted(sized):
            bad.append("market_cost/%s: dates %s or sizes %s, the store gives %s and %s" % (t, len(dates), sorted(doc.get("cost") or {}), len(days), sorted(sized)))
            continue
        for size, rows in sized.items():
            cols = doc["cost"][size]
            day_fees = {v: {d: compare_fees(rates, t, v, [o[v] for o in os_ if o[v]]) for d, os_ in rows.items()}
                        for v in ("hl", "lighter")}
            for v in ("hl", "lighter"):
                # A fee column takes the place of the book column if any counted day has a verified all-in figure.
                column = v if any(fees is not None for fees in day_fees[v].values()) else v + "_book"
                expected = {column} if any(o[v] is not None for os_ in rows.values() for o in os_) else set()
                published = {v, v + "_book"} & cols.keys()
                if published != expected:
                    bad.append("market_cost/%s %s: %s columns %s, the store gives %s"
                               % (t, size, v, sorted(published), sorted(expected)))
            for i, d in enumerate(days):
                os_ = rows.get(d, [])
                omni = [o["omni"] for o in os_ if o["omni"] is not None]
                exp, cnt = {"omni": med(omni)}, [len(omni)]
                for v in ("hl", "lighter"):
                    vr = [o[v] for o in os_ if o[v] is not None]
                    cnt.append(len(vr))
                    book = med([r[v + "_book_bps"] for r in vr])
                    fees = day_fees[v].get(d)
                    if v in cols:
                        exp[v] = round(med([r[v + "_book_bps"] + 2 * f for r, f in zip(vr, fees)]), 2) if book is not None and fees else None
                    elif v + "_book" in cols:
                        exp[v + "_book"] = book
                    elif book is not None:
                        bad.append("market_cost/%s %s %s: no %s column, the store has a figure" % (t, size, d, v))
                exp["n"] = max(cnt)
                exp.update(zip(("omni_n", "hl_n", "lighter_n"), cnt))
                for k, x in exp.items():
                    n += 1
                    got = cols.get(k, [None] * len(days))[i]
                    if (x is None) != (got is None) or (x is not None and abs(x - got) > 0.011):
                        bad.append("market_cost/%s %s %s %s: %r, the store gives %r" % (t, size, d, k, got, x))
    rep.check("ties", "market_cost against the sample store (daily medians, fees, samples)", bad[:12],
              "%d markets, %d figures recomputed" % (len(want), n))


# ---- the contract's v3.1 additions that tie financials to the on-chain treasury

def period_days(start, end):
    """The UTC days of a report period: start + 1 ... end (reports are cut during their day)."""
    a, b = dt.date.fromisoformat(start), dt.date.fromisoformat(end)
    return [(a + dt.timedelta(days=i)).isoformat() for i in range(1, (b - a).days + 1)]


def check_v31(rep, docs):
    fin, tre, sd = docs.get("financials") or {}, docs.get("treasury") or {}, docs.get("spreads_daily") or {}
    periods = [p for p in fin.get("periods", []) if is_date(p.get("start")) and is_date(p.get("end"))]
    # complete UTC days only: the day of the treasury file's as_of is still in progress
    inflow = {d: v for d, v in zip(tre.get("dates", []), tre.get("inflow", [])) if d != str(tre.get("as_of"))[:10] and num(v)}

    bad, covered = [], 0
    for p in periods:
        days = period_days(p["start"], p["end"])
        want = round(sum(inflow[d] for d in days), 2) if days and all(d in inflow for d in days) else None
        have = p.get("treasury_inflow_onchain")
        covered += want is not None
        if (have is None) != (want is None) or (want is not None and abs(have - want) > 0.011):
            bad.append("%s: treasury_inflow_onchain %r, treasury.json sums to %r over %s to %s" % (p["end"], have, want, days[0] if days else None, days[-1] if days else None))
    rep.check("ties", "financials.treasury_inflow_onchain recomputed from treasury.json", bad, "%d of %d periods covered on-chain" % (covered, len(periods)))

    bad = []
    dates, implied, share = sd.get("dates", []), sd.get("implied", []), sd.get("share", [])
    if sd.get("as_of") != tre.get("as_of"):
        bad.append("spreads_daily.as_of %s differs from treasury.as_of %s" % (sd.get("as_of"), tre.get("as_of")))
    if not dates or dates[0] < SPREADS_START:
        bad.append("the series must start on or after %s (it starts %s)" % (SPREADS_START, dates[0] if dates else None))
    if any((dt.date.fromisoformat(b) - dt.date.fromisoformat(a)).days != 1 for a, b in zip(dates, dates[1:])):
        bad.append("the series skips a day")
    want_dates = sorted(d for d in inflow if d >= SPREADS_START)
    if dates != want_dates:
        bad.append("dates differ from the complete days of treasury.json since %s (%d against %d)" % (SPREADS_START, len(dates), len(want_dates)))
    # the share in force on a day is the treasury share of the report period that contains it; days after the
    # newest report carry its share until the next report covers them. In a period that holds a dated change
    # the days before it carry the previous period's share, the days from it the next period's.
    in_force = {}
    for i, p in enumerate(periods):
        days = period_days(p["start"], p["end"])
        change = next((c for c in SHARE_CHANGES if c in days), None)
        for d in days:
            if change is None:
                in_force[d] = p.get("treasury_share")
            elif 0 < i < len(periods) - 1:
                in_force[d] = periods[i - 1].get("treasury_share") if d < change else periods[i + 1].get("treasury_share")
            else:
                in_force[d] = None
    for i, d in enumerate(dates):
        want_share = in_force.get(d, periods[-1].get("treasury_share") if periods and d > periods[-1]["end"] else None)
        if i >= len(share) or share[i] != want_share or not want_share:
            bad.append("%s: share %r, the share in force is %r" % (d, share[i] if i < len(share) else None, want_share))
        elif d not in inflow or i >= len(implied) or abs(implied[i] - round(inflow[d] / want_share, 2)) > 0.011:
            bad.append("%s: implied %r, treasury inflow over the share gives %r" % (d, implied[i] if i < len(implied) else None,
                                                                                   round(inflow[d] / want_share, 2) if d in inflow else None))
    by_day = dict(zip(dates, implied))
    n, sum_rep, sum_imp, far = 0, 0.0, 0.0, []
    for p in periods:
        days = period_days(p["start"], p["end"])
        if not days or days[0] < SPREADS_START or any(d not in by_day for d in days) or not p.get("spreads_paid"):
            continue
        total = sum(by_day[d] for d in days)
        n += 1
        sum_rep += p["spreads_paid"]
        sum_imp += total
        if abs(total / p["spreads_paid"] - 1) > SPREADS_TOLERANCE:
            far.append("%s to %s: implied %.2f is %+.2f%% from the reported spreads paid %s (tolerance %.0f%%)"
                       % (p["start"], p["end"], total, 100 * (total / p["spreads_paid"] - 1), p["spreads_paid"], 100 * SPREADS_TOLERANCE))
    if not n:
        bad.append("no report period since %s is covered: nothing validates the series" % SPREADS_START)
    elif abs(sum_imp / sum_rep - 1) > SPREADS_TOLERANCE_TOTAL:
        far.append("all covered periods: implied %.2f is %+.2f%% from the reported %.0f (tolerance %.1f%%)"
                   % (sum_imp, 100 * (sum_imp / sum_rep - 1), sum_rep, 100 * SPREADS_TOLERANCE_TOTAL))
    rep.check("ties", "spreads_daily: treasury inflow over the share in force", bad[:40],
              "%d days, %d periods" % (len(dates), n) if n else None)
    # How far the daily figures sit from a report is a warning, never a block (the owner, 4 Dec 2026: "warning"): a
    # report that disagrees must not freeze the site. ci/report_alert.py opens a report-alert issue past 10%.
    rep.check("ties", "spreads_daily: within %.0f%% of reported spreads paid per period and %.1f%% overall"
              % (100 * SPREADS_TOLERANCE, 100 * SPREADS_TOLERANCE_TOTAL), far[:40],
              "%d periods, implied %+.2f%% overall" % (n, 100 * (sum_imp / sum_rep - 1)) if n else None, warn=True)


# ---- intraday: the trailing seven days of half-hourly points must really be seven days

def check_intraday(rep, docs):
    """markets_scope.json scope all.all: the intraday window ends at the data time and is as long as the capture allows.

    The builder reads raw snapshots through VM_SNAPSHOTS and shortens the window without complaint when
    fewer than seven days of them are there. This check is what complains.
    """
    meta = docs.get("meta") or {}
    scope = ((docs.get("markets_scope") or {}).get("scopes") or {}).get("all.all") or {}
    ts = (scope.get("intraday") or {}).get("ts")
    as_of = meta.get("as_of") or meta.get("data_as_of")
    name = "intraday window (markets_scope all.all): ends within %d minutes of the data time, spans the capture" % INTRADAY_MAX_LAG_MIN
    if not isinstance(ts, list) or not ts:
        rep.add("freshness", name, "fail", ["markets_scope.json has no intraday ts for scope all.all"])
        return
    try:
        points = [dt.datetime.strptime(t, "%Y-%m-%dT%H:%MZ") for t in ts]
    except (TypeError, ValueError):
        rep.add("freshness", name, "fail", ["an intraday ts is not a UTC minute like 2026-11-22T07:30Z"])
        return
    bad = []
    if any(a >= b for a, b in zip(points, points[1:])) or len(points) > INTRADAY_DAYS * 48:
        bad.append("ts is not strictly ascending, or holds more than %d points" % (INTRADAY_DAYS * 48))
    first, last = points[0], points[-1]
    span = (last - first).total_seconds() / 86400.0
    if not is_time(as_of):
        bad.append("meta.json has no data time to compare with")
    elif abs((parse_time(as_of) - last).total_seconds()) > INTRADAY_MAX_LAG_MIN * 60:
        bad.append("the window ends %s, the data time is %s (limit %d minutes)" % (ts[-1], as_of, INTRADAY_MAX_LAG_MIN))
    # the raw snapshots the publish job can see, read here from the folders (file names only)
    stamps = set()
    for folder in SNAPSHOT_DIRS:
        for path in glob.glob(os.path.join(folder, "*.json.gz")):
            try:
                stamps.add(dt.datetime.strptime(os.path.basename(path)[:14], "%Y%m%dT%H%MZ"))
            except ValueError:
                pass
    window = sorted(s for s in stamps if last - dt.timedelta(days=INTRADAY_DAYS) < s <= last)
    start = meta.get("continuous_start")
    running = (last - dt.datetime.strptime(start, "%Y-%m-%d")).total_seconds() / 86400.0 if is_date(start) else None
    if running is None:
        bad.append("meta.continuous_start is missing: cannot tell how long capture has run")
    elif running >= INTRADAY_DAYS:
        if span < INTRADAY_MIN_SPAN_DAYS:
            bad.append("capture has run %.1f days but the window spans only %.2f days (%s to %s, %d points); it must span at least %.1f. "
                       "Fewer than seven days of raw snapshots were readable at VM_SNAPSHOTS (%d files in the window)"
                       % (running, span, ts[0], ts[-1], len(ts), INTRADAY_MIN_SPAN_DAYS, len(window)))
    # a repeated API response is left out of the series, so the first few files of the window may be absent
    if window and (first - window[0]).total_seconds() > INTRADAY_MAX_LAG_MIN * 60:
        bad.append("the window starts %s but a raw snapshot from %s is available: the series is shorter than the snapshots allow"
                   % (ts[0], window[0].strftime("%Y-%m-%dT%H:%MZ")))
    if not window:
        bad.append("no raw snapshot of the last %d days is readable at VM_SNAPSHOTS (%s)" % (INTRADAY_DAYS, os.pathsep.join(SNAPSHOT_DIRS)))
    else:
        have = set(points)
        absent = [s for s in window if s not in have]
        if len(absent) > max(2, INTRADAY_MAX_MISSING * len(window)):
            bad.append("%d of the %d raw snapshots in the window are not in the series (first: %s)"
                       % (len(absent), len(window), absent[0].strftime("%Y-%m-%dT%H:%MZ")))
    # every listing's own intraday block ends at the same snapshot
    btc = ((docs.get("market/BTC-PERP") or {}).get("intraday") or {}).get("ts")
    if btc is not None and (not btc or btc[-1] != ts[-1] or btc[0] != ts[0]):
        bad.append("market/BTC-PERP.json intraday runs %s to %s, the scope runs %s to %s"
                   % (btc[0] if btc else None, btc[-1] if btc else None, ts[0], ts[-1]))
    rep.check("freshness", name, bad, "%d points over %.2f days, %s to %s; capture has run %.1f days; %d raw snapshots in the window"
              % (len(ts), span, ts[0], ts[-1], running if running is not None else -1, len(window)))


# ---- research library: research.json read against the configs, independently of the builder

def research_day(value):
    """The UTC day of a config's published_at (a date, or a timestamp with Z or an offset); None when unreadable."""
    if not isinstance(value, str):
        return None
    if is_date(value):
        return value
    try:
        t = dt.datetime.fromisoformat(value[:-1] + "+00:00" if value.endswith("Z") else value)
    except ValueError:
        return None
    if t.tzinfo is not None:
        t = t.astimezone(dt.timezone.utc)
    return t.strftime("%Y-%m-%d")


def check_research(rep, docs):
    """research.json: one entry per config in pipeline/config/research, as the config gives it, newest first."""
    index = docs.get("research") or {}
    bad, want = [], []
    for path in sorted(glob.glob(os.path.join(ROOT, "pipeline", "config", "research", "*.json"))):
        slug = os.path.basename(path)[:-5]
        try:
            cfg = strict_load(path)
        except (OSError, ValueError) as exc:
            bad.append("config %s unreadable: %s" % (slug, exc))
            continue
        extra = sorted(k for k in cfg if k not in RESEARCH_CONFIG_KEYS and not k.startswith("_"))
        if extra:
            bad.append("config %s: unknown keys %s" % (slug, extra))
        if cfg.get("published_at"):
            status, day = "published", research_day(cfg["published_at"])
            if day is None or not str(cfg.get("url") or "").startswith("https://"):
                bad.append("config %s: published, but published_at %r or url %r is not usable" % (slug, cfg.get("published_at"), cfg.get("url")))
        else:
            status, day = "scheduled", cfg.get("scheduled_for")
            if not is_date(day) or cfg.get("url") is not None:
                bad.append("config %s: scheduled, but scheduled_for %r is not a date or url %r is set" % (slug, day, cfg.get("url")))
        want.append({"slug": slug, "title": (cfg.get("title") or "").strip(), "author": (cfg.get("author") or "").strip(),
                     "publisher": (cfg.get("publisher") or "").strip(),
                     "date": day, "url": cfg.get("url"), "status": status})
    want.sort(key=lambda p: (p["date"] or "", p["slug"]), reverse=True)
    got = index.get("pieces") if isinstance(index.get("pieces"), list) else None
    if got is None:
        bad.append("research.json has no pieces list")
    else:
        have = {p.get("slug"): p for p in got if isinstance(p, dict)}
        for w in want:
            g = have.get(w["slug"])
            if g is None:
                bad.append("%s: configured but not listed" % w["slug"])
            elif g != w:
                bad.append("%s: listed as %s, the config gives %s" % (w["slug"], g, w))
        bad += ["%s: listed but not configured" % k for k in have if k not in {w["slug"] for w in want}]
        if [p.get("slug") for p in got if isinstance(p, dict)] != [w["slug"] for w in want if w["slug"] in have]:
            bad.append("pieces are not newest first (by date, then slug)")
    rep.check("ties", "research.json against pipeline/config/research", bad,
              "%d piece(s): %s" % (len(want), "; ".join("%s %s %s" % (w["slug"], w["status"], w["date"]) for w in want) or "none"))


# ---- daily volume: DefiLlama days against the stored export, and DefiLlama against the reported two-week totals

def check_supplied(rep, docs):
    """volume_daily and oi_daily on Variational's days against the daily rows per market Variational supplied,
    re-read here from pipeline/supplied/variational: the sealed file opened with VM_SUPPLIED_KEY or the key file (the
    tag checked first), then its plaintext checked against its note."""
    name = "volume_daily and oi_daily: Variational days against the supplied daily rows per market; none from DefiLlama"
    vol, oi = docs.get("volume_daily") or {}, docs.get("oi_daily") or {}
    vcode = (vol.get("sources") or []).index("variational") if "variational" in (vol.get("sources") or []) else None
    ocode = (oi.get("sources") or []).index("variational") if "variational" in (oi.get("sources") or []) else None
    used = [d for d, s in zip(vol.get("dates", []), vol.get("src", [])) if vcode is not None and s == vcode]
    path, note_path = os.path.join(SUPPLIED, "market_detail.csv.xz.enc"), os.path.join(SUPPLIED, "market_detail.json")
    if not os.path.exists(path):
        rep.add("ties", name, "fail", ["%s is not there (volume_daily uses Variational on %d days)" % (path, len(used))])
        return
    bad = []
    try:
        note = strict_load(note_path)
        seal = _seal()
        try:
            packed = seal.open_file(path)
        except seal.KeyError_ as exc:
            rep.add("ties", name, "fail", ["supplied rows not opened: %s" % exc])
            return
        if hashlib.sha256(packed).hexdigest() != note.get("sha256"):
            bad.append("market_detail.csv.xz.enc does not hold the file its note describes (SHA-256 differs)")
        raw = lzma.decompress(packed)
        if hashlib.sha256(raw).hexdigest() != note.get("csv_sha256"):
            bad.append("the CSV inside market_detail.csv.xz is not the one its note describes")
        use = note["use"]
        sums = {}                                   # day: [volume, long, short] in cents
        fund = {}                                   # day: {store ticker: the row's annual funding percent, "" when blank}
        for r in csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))):
            day = r["date"]
            if not use["from"] <= day <= use["until"] or day in use.get("never", []):
                continue
            tk = r["ticker"] if r["ticker"].endswith("-SWAP") else r["ticker"] + "-PERP"
            fund.setdefault(day, {})[tk] = r["funding_rate_annual_pct"]
            a = sums.setdefault(day, [0, 0, 0, 0])
            a[0] += round(float(r["volume_24h"]) * 100)
            a[1] += round(float(r["long_oi"]) * 100)
            a[2] += round(-float(r["short_oi_negative"]) * 100)
            a[3] += 1
    except (OSError, ValueError, KeyError, lzma.LZMAError) as exc:
        rep.add("ties", name, "fail", ["supplied rows unreadable: %s" % exc])
        return
    own_exact, own_all = set(), set()
    for p in glob.glob(os.path.join(STORE, "days", "*.json")):
        own_all.add(os.path.basename(p)[:10])
        try:
            if not strict_load(p).get("approx"):
                own_exact.add(os.path.basename(p)[:10])
        except (OSError, ValueError):
            pass
    # each row rounded to a cent here (binary floats) and in the builder (decimal, half-even) may differ by a cent
    for label, doc, code, fields in (("volume_daily", vol, vcode, [("total", 0)]), ("oi_daily", oi, ocode, [("long", 1), ("short", 2)])):
        sources = doc.get("sources") or []
        # DefiLlama is never a source of Omni's own volume or open interest (owner, 2 Dec 2026)
        bad += ["%s %s: sourced from DefiLlama" % (label, d) for d, x in zip(doc.get("dates", []), doc.get("src", []))
                if x is not None and x < len(sources) and sources[x] == "defillama"][:5]
        for i, day in enumerate(doc.get("dates", [])):
            s_ = doc["src"][i]
            if s_ is not None and s_ == code:
                if day not in sums:
                    bad.append("%s %s: tagged variational, the supplied rows have no such day" % (label, day))
                    continue
                for key, j in fields:
                    have = doc[key][i]
                    if have is None or abs(round(have * 100) - sums[day][j]) > sums[day][3]:
                        bad.append("%s %s: %s %s, the supplied rows sum to %.2f" % (label, day, key, have, sums[day][j] / 100.0))
                if label == "volume_daily" and doc["group"]["crypto_majors"][i] is None:
                    bad.append("volume_daily %s: a Variational day without its split" % day)
            elif day in sums and day not in own_exact:
                bad.append("%s %s: the supplied rows cover it, the file uses %s" % (label, day, sources[s_] if s_ is not None else None))
    rep.check("ties", name, bad, "%d days from the supplied rows (%s to %s), supplied by %s on %s"
              % (len(used), min(used) if used else "-", max(used) if used else "-", note.get("supplied_by"), note.get("supplied_on")))
    # funding: on a supplied day that is not ours, a perpetual's funding is the row's annual percent / 100 (owner, 2 Dec
    # 2026) and a swap's financing is null; our own days, approximate ones included, keep our own readings
    bad, n = [], 0
    for t, m in market_files(docs).items():
        for i, day in enumerate(m.get("dates", [])):
            if day not in fund or day in own_all:
                continue
            n += 1
            if m.get("type") == "perp":
                pct = fund[day].get(t, "")
                want = None if pct in ("", None) else round(float(pct) / 100.0, 6)
                got = (m.get("funding_ann") or [None] * (i + 1))[i]
                if (got is None) != (want is None) or (got is not None and abs(got - want) > 1.5e-6):
                    bad.append("market/%s %s: funding %s, the supplied row gives %s" % (t, day, got, want))
            elif (m.get("fin_long_ann") or [None] * (i + 1))[i] is not None or (m.get("fin_short_ann") or [None] * (i + 1))[i] is not None:
                bad.append("market/%s %s: swap financing on a supplied day" % (t, day))
    rep.check("ties", "market files: funding on the supplied days against the supplied rows (perpetuals), swap financing null",
              bad[:12], "%d market-days on supplied days not ours" % n)


# ---- the later Markets cards, recomputed here from the files they come from

SCOPE_MEMBERS = {"all.all": GROUPS, "all.perp": GROUPS[:3], "all.swap": ["tradfi_swap"], "crypto.all": GROUPS[:2],
                 "crypto.perp": GROUPS[:2], "tradfi.all": GROUPS[2:], "tradfi.perp": ["tradfi_perp"], "tradfi.swap": ["tradfi_swap"]}


def _day(s, k=0):
    return (dt.date.fromisoformat(s) + dt.timedelta(days=k)).isoformat()


def check_depositors(rep, docs):
    """accounts.json depositors and withdrawers: the store's on-chain aggregates' unique_depositors and
    unique_withdrawers for every day, and none on a day without a deposit (withdrawal)."""
    name = "accounts depositors and withdrawers against the on-chain aggregates"
    try:
        daily = strict_load(os.path.join(ONCHAIN_DATA, "daily.json"))
    except (OSError, ValueError) as exc:
        rep.check("ties", name, ["aggregates unreadable at %s: %s" % (ONCHAIN_DATA, str(exc)[:120])])
        return
    cols = daily.get("columns", [])
    if any(c not in cols for c in ("date", "unique_depositors", "unique_withdrawers")):
        rep.check("ties", name, ["daily.json lacks unique_depositors or unique_withdrawers"])
        return
    by_day = {r[cols.index("date")]: dict(zip(cols, r)) for r in daily["rows"]}
    ac, bad = docs.get("accounts") or {}, []
    for i, day in enumerate(ac.get("dates", [])):
        r = by_day.get(day) or {}
        for key, col, amount in (("depositors", "unique_depositors", "deposits"), ("withdrawers", "unique_withdrawers", "withdrawals")):
            got = (ac.get(key) or [None] * (i + 1))[i]
            if got != r.get(col) or (got or 0) > 0 and not ((ac.get(amount) or [0] * (i + 1))[i] or 0) > 0:
                bad.append("accounts %s %s: %s, the aggregates give %s (%s %s)" % (key, day, got, r.get(col), amount, (ac.get(amount) or [None] * (i + 1))[i]))
    rep.check("ties", name, bad[:12], "%d days" % len(ac.get("dates", [])))


def check_tradfi_basis(rep, docs):
    """tradfi.json volume_7d: the TradFi volume and all volume over the seven calendar days to each date, the two sums
    share_volume_7d divides (the drill-down panel prints them), recomputed from tradfi's volume by instrument and
    volume_daily's total; TradFi is zero before the first TradFi listing."""
    tf, vd = docs.get("tradfi") or {}, docs.get("volume_daily") or {}
    b7, share = tf.get("volume_7d") or {}, tf.get("share_volume_7d") or []
    at, total, ftf = {d: i for i, d in enumerate(tf.get("dates") or [])}, dict(zip(vd.get("dates") or [], vd.get("total") or [])), first_tradfi()
    bad, n = [], 0
    for i, d in enumerate(tf.get("dates") or []):
        got_t, got_a = (b7.get("tradfi") or [None] * (i + 1))[i], (b7.get("all") or [None] * (i + 1))[i]
        if i >= len(share) or share[i] is None:
            if got_t is not None or got_a is not None:
                bad.append("%s: volume_7d %s / %s without a seven-day share" % (d, got_t, got_a))
            continue
        t_c = a_c = 0
        for k in range(7):
            x = (dt.date.fromisoformat(d) - dt.timedelta(days=k)).isoformat()
            a_c += round((total.get(x) or 0) * 100)
            if not (ftf and x < ftf):
                j = at[x]
                t_c += round(tf["volume_inst"]["perp"][j] * 100) + round(tf["volume_inst"]["swap"][j] * 100)
        n += 1
        if not num(got_t) or not num(got_a) or round(got_t * 100) != t_c or round(got_a * 100) != a_c or round(t_c / float(a_c), 4) != share[i]:
            bad.append("%s: volume_7d %s / %s, the daily figures give %s / %s (share %s)" % (d, got_t, got_a, t_c / 100.0, a_c / 100.0, share[i]))
    rep.check("ties", "tradfi volume_7d: the seven-day sums the TradFi share divides, against tradfi and volume_daily", bad[:12], "%d dates" % n)


def check_markets_extra(rep, docs):
    """flow.json and every scope's turnover, against the market files, markets_latest and the scopes' own bands."""
    markets = market_files(docs)
    latest = {r["ticker"]: r for r in (docs.get("markets_latest") or {}).get("rows", [])}
    vol = {}                                   # day: {ticker: cents}
    for t, m in markets.items():
        for d, v in zip(m.get("dates", []), m.get("vol24h", [])):
            vol.setdefault(d, {})[t] = round((v or 0) * 100)
    first = {t: m["dates"][0] for t, m in markets.items() if m.get("dates")}
    last = {t: m["dates"][-1] for t, m in markets.items() if m.get("dates")}

    # flow: first and last day in the market files, removal against the latest table, median of the first 30 days
    bad = []
    mo = ((docs.get("flow") or {}).get("monthly") or {})
    months, end = mo.get("months") or [], max(vol) if vol else None
    launches = mo.get("launch_volume") or {}
    if set(launches) != {t for t, d in first.items() if d[:7] in months}:
        bad.append("launch volume: tickers differ from listings")
    for i, m_ in enumerate(months):
        new = [t for t, d in first.items() if d[:7] == m_]
        gone = [t for t, d in last.items() if d[:7] == m_ and t not in latest]
        if mo["listed"][i] != len(new) or mo["removed"][i] != len(gone):
            bad.append("%s: listed %s, removed %s; the market files give %d and %d" % (m_, mo["listed"][i], mo["removed"][i], len(new), len(gone)))
        # the markets themselves, which the drill-down panel lists: each with its first or last day in the market files
        want_l = sorted([[t, first[t]] for t in new], key=lambda x: (x[1], x[0]))
        want_r = sorted([[t, last[t]] for t in gone], key=lambda x: (x[1], x[0]))
        if (mo.get("listed_markets") or [None] * len(months))[i] != want_l or (mo.get("removed_markets") or [None] * len(months))[i] != want_r:
            bad.append("%s: the markets listed or removed are not the market files' first and last days" % m_)
        vols = []
        for t in new:
            span = [_day(first[t], k) for k in range(30)]
            amounts = []
            for n in (7, 30):
                window = span[:n]
                complete = all(d in vol for d in window)
                if not complete and window[-1] <= end:
                    bad.append("%s: missing calendar day in first %d days" % (t, n))
                amounts.append(sum(vol[d].get(t, 0) for d in window) if complete else None)
            if launches.get(t) != [v / 100 if v is not None else None for v in amounts]:
                bad.append("%s: first 7 or 30 days differ from the market files" % t)
            vols.append(amounts[1])
        want_m = None
        if vols and None not in vols:
            vols.sort()
            k = len(vols) // 2
            want_m = round((vols[k] if len(vols) % 2 else (vols[k - 1] + vols[k]) // 2) / 100.0, 2)
        if mo["first30_median"][i] != want_m and not (want_m is not None and mo["first30_median"][i] is not None and abs(mo["first30_median"][i] - want_m) <= 0.011):
            bad.append("%s: median first 30 days %s, the market files give %s" % (m_, mo["first30_median"][i], want_m))
    if months and months[0] != "2026-05":
        bad.append("months start %s, not 2026-05" % months[0])
    rep.check("ties", "flow: markets listed and removed per month and their first 30 days, against the market files and the latest table", bad,
              "%s: listed %s, removed %s" % (months[-1] if months else None, (mo.get("listed") or [None])[-1], (mo.get("removed") or [None])[-1]))

    # turnover in every scope; `crypto` is the page's one Crypto band: per day the sum of the scope's crypto bands that
    # hold a value (all crypto before the split is known, crypto majors and other crypto after)
    def band_of(bands, band):
        if band != "crypto" or "crypto" in bands:
            return bands.get(band)
        parts = [bands[k] for k in ("all_crypto", "crypto_majors", "other_crypto") if bands.get(k) is not None]
        if not parts:
            return None
        held = [[round(x * 100) for x in vals if x is not None] for vals in zip(*parts)]
        return [sum(h) / 100.0 if h else None for h in held]

    bad = []
    for name, sc in ((docs.get("markets_scope") or {}).get("scopes") or {}).items():
        at = {d: i for i, d in enumerate(sc["dates"])}
        if "breadth" in sc:
            bad.append("%s: a breadth series, which the owner removed" % name)
        turn = sc.get("turnover") or {}
        crypto_bands = [k for k in ("all_crypto", "crypto_majors", "other_crypto") if k in sc["volume"]["bands"]]
        if crypto_bands and ("crypto" not in turn or any(k in turn for k in crypto_bands)):
            bad.append("%s: turnover lines %s, the crypto bands make one line, crypto" % (name, sorted(turn)))
        for band, arr in turn.items():
            vb, ob = band_of(sc["volume"]["bands"], band), band_of(sc["oi"]["bands"], band)
            begun = False                      # from the first day the seven-day average open interest reaches $1M
            for i, d in enumerate(sc["dates"]):
                idx = [at.get(_day(d, -k)) for k in range(7)]
                if vb is None or ob is None or any(j is None or vb[j] is None or ob[j] is None for j in idx):
                    w_ = None
                else:
                    o_ = sum(round(ob[j] * 100) for j in idx)
                    begun = begun or o_ / 7.0 >= 1e8
                    w_ = round(sum(round(vb[j] * 100) for j in idx) / o_, 2) if o_ and begun else None
                if arr[i] != w_ and not (w_ is not None and arr[i] is not None and abs(arr[i] - w_) < 0.0051):
                    bad.append("%s %s: turnover %s %s, the bands give %s" % (name, d, band, arr[i], w_))
    rep.check("ties", "markets_scope turnover against each scope's bands from $1M of open interest", bad[:12],
              "all.all latest %s" % {k: v[-1] for k, v in ((((docs.get("markets_scope") or {}).get("scopes") or {}).get("all.all") or {}).get("turnover") or {}).items()})


# ---- day/<date>.json: one file per UTC day (pipeline/build_days.py), what the drill-down panel reads for a day

DAY_SAMPLE = 20                  # per-market days whose markets are recomputed, besides the latest
DAY_SEGMENTS = (("crypto", ("crypto_majors", "other_crypto")), ("tradfi_perp", ("tradfi_perp",)), ("swap", ("tradfi_swap",)))
DAY_SEGMENT_OF = {"crypto_majors": "crypto", "other_crypto": "crypto", "unclassified": "crypto", "tradfi_perp": "tradfi_perp",
                  "tradfi_swap": "swap"}
DAY_PRICES_FROM = "2026-10-17"    # pipeline/build_days.py PRICES_FROM: our own readings, and a day's open and close, from it
DAY_COMPLETE_FROM = "2026-04-03"  # pipeline/sources/variational.py COMPLETE_FROM: from it every listed market has a row


def day_files(docs):
    return {n[len("day/"):]: d for n, d in docs.items() if n.startswith("day/") and n != "day/index"}


def same_figures(a, b):
    """Equal shape, equal strings, numbers equal to the cent (every figure of a day file is money or a count)."""
    if isinstance(a, dict) and isinstance(b, dict):
        return list(a) == list(b) and all(same_figures(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(same_figures(x, y) for x, y in zip(a, b))
    if num(a) and num(b):
        return round(a * 100) == round(b * 100)
    return a == b and type(a) is type(b)


def day_market_rows(docs):
    """{date: [(ticker, volume, open interest, segment, class, long share, long open interest)]} from the market files'
    daily arrays."""
    rows = {}
    for t, m in market_files(docs).items():
        ls, lo = m.get("long_share") or [], m.get("oi_long") or []
        for i, d in enumerate(m.get("dates") or []):
            rows.setdefault(d, []).append((t, m["vol24h"][i], m["oi"][i], DAY_SEGMENT_OF.get(m.get("group")), m.get("cls"),
                                           ls[i] if i < len(ls) else None, lo[i] if i < len(lo) else None))
    return rows


def day_markets(rows):
    """Every market of a day as the day file writes it: [ticker, segment, class, volume, open interest, long share, long
    open interest], largest volume first (none last), ties by ticker, money in whole dollars."""
    whole = lambda x: None if x is None else int(round(x))
    xs = sorted(rows, key=lambda r: (r[1] is None, -(r[1] or 0), r[0]))
    return [[r[0], r[3], r[4], whole(r[1]), whole(r[2]), r[5], whole(r[6])] for r in xs]


def day_reading_marks(d):
    """{ticker: mark price} at the store's sealed day `d`'s boundary reading (the one that opens the next day), to eight
    significant digits; None when the day is not sealed, its boundary is beyond ten minutes of midnight, or its raw
    reading is not on disk."""
    path = os.path.join(STORE, "days", d + ".json")
    if not os.path.exists(path):
        return None
    day = strict_load(path)
    if day.get("approx") or abs(day.get("offset_minutes") or 0) > 10:
        return None
    name = os.path.basename(day.get("boundary_src") or "")
    for folder in SNAPSHOT_DIRS:
        p = os.path.join(folder, name)
        if name and os.path.exists(p):
            with gzip.open(p, "rt", encoding="utf-8") as fh:
                raw = json.load(fh)
            return {l["ticker"]: (float(format(decimal.Decimal(str(l["mark_price"])), ".8g")) if l.get("mark_price") not in (None, "") else None)
                    for l in raw.get("listings", [])}
    return None


def day_sample(days):
    """The latest of `days` and DAY_SAMPLE others spread evenly over the rest."""
    if not days:
        return []
    rest = days[:-1]
    if len(rest) <= DAY_SAMPLE:
        return days
    pick_ = sorted({rest[round(k * (len(rest) - 1) / (DAY_SAMPLE - 1))] for k in range(DAY_SAMPLE)})
    return pick_ + [days[-1]]


def check_days(rep, docs):
    """day/<date>.json against the files the site already publishes: one file per date of volume_daily, every figure
    recomputed here from volume_daily, oi_daily, spreads_daily, accounts, tvl, treasury, financials, events and
    markets_latest, the largest markets of the latest day and DAY_SAMPLE others from the market files."""
    vol, oi = docs.get("volume_daily") or {}, docs.get("oi_daily") or {}
    days, index = day_files(docs), docs.get("day/index") or {}
    dates = vol.get("dates") or []
    rows = day_market_rows(docs)
    # the folder: one file per date, its index, the latest complete day
    bad = []
    missing, stale = [d for d in dates if d not in days], sorted(set(days) - set(dates))
    if missing:
        bad.append("%d dates of volume_daily have no day file: %s" % (len(missing), ", ".join(missing[-5:])))
    if stale:
        bad.append("%d day files for dates not in volume_daily: %s" % (len(stale), ", ".join(stale[:5])))
    if dates and dates[-1] not in days:
        bad.append("the latest complete day %s has no day file" % dates[-1])
    run = None
    for d in reversed(dates):
        if d not in rows:
            break
        run = d
    want_index = dict({"as_of": vol.get("as_of"), "first": dates[0] if dates else None, "last": dates[-1] if dates else None},
                      **({"markets_from": run} if run else {}))
    if index != want_index:
        bad.append("day/index.json is %s; volume_daily and the market files give %s" % (index, want_index))
    rep.check("ties", "day/<date>: one file per date of volume_daily, its index, the latest complete day", bad,
              "%d files, %s to %s; markets from %s" % (len(days), index.get("first"), index.get("last"), index.get("markets_from")))

    # every figure of every day, recomputed from the daily series
    ftf = first_tradfi()
    sp, ac, tvl, tre = (docs.get(n) or {} for n in ("spreads_daily", "accounts", "tvl", "treasury"))
    at_ = lambda doc: {d: i for i, d in enumerate(doc.get("dates") or [])}
    vi, oi_i, sp_i, ac_i, tv_i, tr_i = at_(vol), at_(oi), at_(sp), at_(ac), at_(tvl), at_(tre)
    latest = {r["ticker"]: r for r in (docs.get("markets_latest") or {}).get("rows", [])}
    listed, removed, events, period = {}, {}, {}, {}
    for t, r in latest.items():
        if r.get("listed"):
            listed.setdefault(r["listed"], []).append(t)
    for t, m in market_files(docs).items():
        if m.get("dates") and t not in latest and m["dates"][-1] >= DAY_COMPLETE_FROM:
            removed.setdefault(m["dates"][-1], []).append(t)
    for e in docs.get("events") or []:
        events.setdefault(e["date"], []).append(e["label"])
    periods = (docs.get("financials") or {}).get("periods", [])
    for p in periods:
        for d in period_days(p["start"], p["end"]):
            period[d] = p["end"]

    def series_block(doc, i, d):
        if i is None or doc["total"][i] is None:
            return None
        total, g, cls = doc["total"][i], doc["group"], doc["cls"]
        b = {"total": total}
        if g["crypto_majors"][i] is not None:
            b["segments"] = {k: round(sum(round(g[x][i] * 100) for x in parts) / 100.0, 2) for k, parts in DAY_SEGMENTS}
        elif ftf and d < ftf:                # every market was crypto before the first TradFi listing (rule 7)
            b["segments"] = {"crypto": total, "tradfi_perp": 0.0, "swap": 0.0}
        if cls["crypto"][i] is not None:
            b["classes"] = {k: cls[k][i] for k in CLASSES}
        return b

    def fields(doc, i, pairs):
        return {k: doc[f][i] for k, f in pairs if i is not None and doc[f][i] is not None}

    bad, sums = [], []
    for d in dates:
        f = days.get(d)
        if not isinstance(f, dict):
            continue
        want = {"date": d}
        for key, doc, i in (("volume", vol, vi.get(d)), ("oi", oi, oi_i.get(d))):
            b = series_block(doc, i, d)
            if b is not None:
                want[key] = b
        j = sp_i.get(d)
        if j is not None and sp["implied"][j] is not None:
            want["revenue"] = {"implied": sp["implied"][j]}
        for key, doc, i, pairs in (("accounts", ac, ac_i.get(d), (("traded", "traded_1d"), ("active", "active_1d"), ("first_funded", "first_funded"))),
                                   ("flows", ac, ac_i.get(d), (("deposits", "deposits"), ("withdrawals", "withdrawals")))):
            if fields(doc, i, pairs):
                want[key] = fields(doc, i, pairs)
        j = tv_i.get(d)
        if j is not None and tvl["total"][j] is not None:
            want["tvl"] = tvl["total"][j]
        if fields(tre, tr_i.get(d), (("balance", "balance"), ("inflow", "inflow"))):
            want["treasury"] = fields(tre, tr_i.get(d), (("balance", "balance"), ("inflow", "inflow")))
        whole = d in rows and d >= DAY_COMPLETE_FROM
        if whole or d in listed:
            want["listed"] = sorted(listed.get(d, []))
        if whole:
            want["removed"] = sorted(removed.get(d, []))
        if d in events:
            want["events"] = events[d]
        if d in period:
            want["period"] = period[d]
        # the markets are tied on a sample below; here only where they must be, and what they sum to on every day
        got = {k: ({kk: vv for kk, vv in v.items() if kk != "market_total"} if k == "volume" and isinstance(v, dict) else v)
               for k, v in f.items() if k != "markets"}
        if not same_figures(got, want):
            diff = sorted(k for k in set(want) | set(got) if not same_figures(got.get(k), want.get(k)))
            bad.append("day/%s: %s differ from the daily series (%s)" % (d, ", ".join(diff), "; ".join("%s %s, want %s" % (k, json.dumps(got.get(k))[:90], json.dumps(want.get(k))[:90]) for k in diff[:2])))
        # the markets: on every day with market rows, and what a market's share is of in the panel, their whole-dollar
        # volume per segment, to the cent
        ms, vb_ = f.get("markets"), (f.get("volume") if isinstance(f.get("volume"), dict) else {})
        if (ms is not None) != (d in rows):
            bad.append("day/%s: markets present %s, the market files have rows %s" % (d, ms is not None, d in rows))
        if isinstance(ms, list) and "volume" in want:
            tot = {k: 0 for k, _ in DAY_SEGMENTS}
            for m in ms:
                if isinstance(m, list) and len(m) in (7, 9) and m[1] in tot and num(m[3]):
                    tot[m[1]] += m[3]
            if not same_figures(vb_.get("market_total"), {k: float(v) for k, v in tot.items()}):
                bad.append("day/%s: volume.market_total %s, its markets sum to %s" % (d, vb_.get("market_total"), tot))
        elif "market_total" in vb_:
            bad.append("day/%s: volume.market_total on a day without markets" % d)
        for key in ("volume", "oi"):
            b = f.get(key) if isinstance(f.get(key), dict) else {}
            for part in ("segments", "classes"):
                if isinstance(b.get(part), dict) and num(b.get("total")) and sum(round(x * 100) for x in b[part].values()) != round(b["total"] * 100):
                    sums.append("day/%s: %s %s sum to %.2f, total %.2f" % (d, key, part, sum(b[part].values()), b["total"]))
    rep.check("identities", "day/<date>: segments and classes sum to the day's total", sums[:12])
    rep.check("ties", "day/<date>: every figure is volume_daily's, oi_daily's, spreads_daily's, accounts', tvl's, treasury's, financials' period, "
              "events', markets_latest's and markets_scope's for the day, its market totals the market files'", bad[:12], "%d day files" % len(days))

    # every market of the latest day and DAY_SAMPLE other days, against the market files (its price, below)
    bad, sample = [], day_sample([d for d in dates if d in rows])
    for d in sample:
        got, want = (days.get(d) or {}).get("markets"), day_markets(rows[d])
        got = [m[:7] if isinstance(m, list) else m for m in got] if isinstance(got, list) else got
        if got != want:
            off = [m for m, w in zip(got or [], want) if m != w] or [len(got or []), len(want)]
            bad.append("day/%s: markets differ from the market files (%s)" % (d, json.dumps(off[:2])[:160]))
    rep.check("ties", "day/<date>: every market of the latest day and %d other days is the market files'" % DAY_SAMPLE, bad[:12],
              "%d days: %s" % (len(sample), ", ".join(sample[:2] + ["..."] + sample[-2:]) if len(sample) > 4 else ", ".join(sample)))

    # each market's open and close: none before DAY_PRICES_FROM; from it on every row, a day's close the next day's open,
    # and Omni's own mark price at the store's boundary readings (the sealed day before's and the day's own), to eight
    # significant digits
    bad = []
    for d in dates:
        ms = (days.get(d) or {}).get("markets")
        if not isinstance(ms, list):
            continue
        if any(isinstance(m, list) and len(m) != (9 if d >= DAY_PRICES_FROM else 7) for m in ms):
            bad.append("day/%s: rows of %s elements; prices %s" % (d, sorted({len(m) for m in ms if isinstance(m, list)}), "from %s only" % DAY_PRICES_FROM if d < DAY_PRICES_FROM else "on every row"))
            continue
        nxt = (dt.date.fromisoformat(d) + dt.timedelta(days=1)).isoformat()
        opens = {m[0]: m[7] for m in ((days.get(nxt) or {}).get("markets") or []) if isinstance(m, list) and len(m) == 9}
        off = [m[0] for m in ms if len(m) == 9 and m[8] is not None and opens.get(m[0]) is not None and opens[m[0]] != m[8]]
        if off:
            bad.append("day/%s: close is not %s's open for %s" % (d, nxt, ", ".join(off[:3])))
    # (every priced day: its two readings cost a few milliseconds each)
    priced = [d for d in dates if d >= DAY_PRICES_FROM and isinstance((days.get(d) or {}).get("markets"), list)]
    for d in priced:
        before = (dt.date.fromisoformat(d) - dt.timedelta(days=1)).isoformat()
        o, c = day_reading_marks(before) or {}, day_reading_marks(d)
        if c is None:
            bad.append("day/%s: the store has no boundary reading within the tolerance to tie its close to" % d)
            continue
        for m in days[d]["markets"]:
            if [m[7], m[8]] != [o.get(m[0]), c.get(m[0])]:
                bad.append("day/%s %s: open %s close %s, the readings give %s and %s" % (d, m[0], m[7], m[8], o.get(m[0]), c.get(m[0])))
                break
    rep.check("ties", "day/<date>: each market's open and close are Omni's mark price at the day's boundary readings, from %s" % DAY_PRICES_FROM, bad[:12],
              "%d priced days, %d tied to the raw readings" % (sum(1 for d in dates if d >= DAY_PRICES_FROM and (days.get(d) or {}).get("markets")), len(priced)))

    # month/<YYYY-MM>: one per calendar month whose every day has markets, up to the last day; each market's volume
    # the sum of its days' (whole dollars, exactly), its segment and class its last day's
    bad, want = [], {}
    for d in sorted(days):
        want.setdefault(d[:7], []).append(d)
    have = {n[len("month/"):]: doc for n, doc in docs.items() if n.startswith("month/")}
    months = {mo: ds for mo, ds in want.items() if len(ds) == calendar.monthrange(int(mo[:4]), int(mo[5:]))[1]
              and ds[-1] <= (index.get("last") or "") and all(isinstance((days[d] or {}).get("markets"), list) for d in ds)}
    for mo, ds in months.items():
        vol, meta = {}, {}
        for d in ds:
            for m in days[d]["markets"]:
                meta[m[0]] = (m[1], m[2])
                vol[m[0]] = (vol.get(m[0]) or 0) + m[3] if m[3] is not None else vol.get(m[0])
        rows = sorted(meta, key=lambda t: (vol[t] is None, -(vol[t] or 0), t))
        # from November 2026 each market's open on the month's first day and close on its last
        priced = ds[0] >= DAY_PRICES_FROM
        opens = {m[0]: m[7] for m in days[ds[0]]["markets"] if len(m) == 9}
        closes = {m[0]: m[8] for m in days[ds[-1]]["markets"] if len(m) == 9}
        doc = have.get(mo)
        if doc != {"month": mo, "days": len(ds), "markets": [[t, meta[t][0], meta[t][1], vol[t]] + ([opens.get(t), closes.get(t)] if priced else []) for t in rows]}:
            bad.append("month/%s: %s; its %d days sum to a different list" % (mo, "missing" if doc is None else "differs", len(ds)))
    bad += ["month/%s: not a whole month of days with markets" % mo for mo in sorted(set(have) - set(months))]
    rep.check("ties", "month/<YYYY-MM>: each market's volume is the sum of its days' in the day files, for every whole month, its price its first day's open and last day's close", bad[:12],
              "%d months" % len(months))


def share_store():
    """The stored CoinGecko copies Market Share is built from: (readings by fetched_at, daily volume cache, config)."""
    readings = {}
    for path in sorted(glob.glob(os.path.join(STORE, "coingecko", "derivatives", "*.json.gz"))):
        try:
            with gzip.open(path, "rt", encoding="utf-8") as fh:
                d = json.load(fh)
            readings[d["fetched_at"]] = {"px": float(d["btc_usd"]["usd"]) if (d.get("btc_usd") or {}).get("usd") else None,
                                         "venues": {e["id"]: e for e in d.get("exchanges") or []}}
        except (OSError, ValueError, KeyError, TypeError):
            continue
    try:
        cache = strict_load(os.path.join(STORE, "coingecko", "venue_volume.json"))
    except (OSError, ValueError):
        cache = {"btc_usd": {"points": {}}, "venues": {}}
    cfg = strict_load(os.path.join(ROOT, "pipeline", "config", "share.json"))
    return readings, cache, cfg


def share_btc(reading, ids, field):
    vals = [(reading["venues"].get(i) or {}).get(field) for i in ids]
    return None if any(v is None or v == "" for v in vals) else sum(float(v) for v in vals)


def share_ratio(a, b):
    return None if a is None or not b else round(a / b, 4)


def share_exchange_oi(readings, venues, oi_at):
    """Recompute each exchange OI observation directly from the stored CoinGecko and Omni copies."""
    ends = {}
    same_day = {}
    for stamp, reading in sorted(readings.items()):
        if not reading["px"]:
            continue
        at = parse_time(stamp)
        if at.hour == 0:
            ends.setdefault((at.date() - dt.timedelta(days=1)).isoformat(), reading)
        else:
            same_day.setdefault(at.date().isoformat(), []).append((at, reading))
    pairs, intraday = {}, {}
    for d, rd in ends.items():
        if d not in oi_at:
            continue
        for v in venues:
            ob = share_btc(rd, v["cg"], "open_interest_btc")
            if ob:
                pairs.setdefault(d, {})[v["key"]] = (oi_at[d], round(ob * rd["px"], 2))
    pending = {d for d in same_day if len(pairs.get(d, {})) < len(venues)}
    if not pending:
        return pairs, intraday

    # The build uses the same nonduplicate captures as the latest market table.
    duplicates = set()
    index = Path(STORE, "platform.jsonl")
    if index.is_file():
        with index.open(encoding="utf-8") as fh:
            for line in fh:
                if line.strip():
                    capture = json.loads(line)
                    if capture.get("dup"):
                        duplicates.add(capture["t"])
    paths = {}
    for folder in SNAPSHOT_DIRS:
        for path in glob.glob(os.path.join(folder, "*.json.gz")):
            try:
                at = dt.datetime.strptime(os.path.basename(path)[:14], "%Y%m%dT%H%MZ")
            except ValueError:
                continue
            if at.date().isoformat() in pending and at.strftime("%Y-%m-%dT%H:%M:%SZ") not in duplicates:
                paths.setdefault(at, path)
    snap_times = sorted(paths)
    for d in sorted(pending):
        best_count = len(pairs.get(d, {}))
        candidate = None
        for at, rd in reversed(same_day[d]):
            i = bisect_right(snap_times, at) - 1
            if i < 0 or snap_times[i].date() != at.date() or at - snap_times[i] > dt.timedelta(minutes=SHARE_PAIR_MIN):
                continue
            levels = {}
            for v in venues:
                ob = share_btc(rd, v["cg"], "open_interest_btc")
                if ob:
                    levels[v["key"]] = round(ob * rd["px"], 2)
            if len(levels) <= best_count:
                continue
            candidate = at, snap_times[i], levels
            best_count = len(levels)
            if best_count == len(venues):
                break
        if candidate is None:
            continue
        at, snapshot, levels = candidate
        with gzip.open(paths[snapshot], "rt", encoding="utf-8") as fh:
            raw = json.load(fh)
        omni_cents = sum(round(decimal.Decimal(str(oi.get(leg) or 0)) * 100)
                         for listing in raw["listings"] for oi in [listing.get("open_interest") or {}]
                         for leg in ("long_open_interest", "short_open_interest"))
        pairs[d] = {key: (omni_cents / 100, level) for key, level in levels.items()}
        intraday[d] = {"at": at.strftime("%Y-%m-%dT%H:%M:%SZ"), "omni_at": snapshot.strftime("%Y-%m-%dT%H:%M:%SZ")}
    return pairs, intraday


def share_daily(cache, ids):
    """{UTC day: USD}: a point stamped 00:00 of day D is day D-1; an id whose first point comes after another id's
    first point counts as zero before it; a null point is no point."""
    series = [{s: v for s, v in ((cache["venues"].get(i) or {}).get("points") or {}).items() if v is not None} for i in ids]
    if not series or not all(series):
        return {}
    starts = [min(s) for s in series]
    px, out = cache["btc_usd"]["points"], {}
    for stamp in sorted(set().union(*series)):
        if stamp not in px:
            continue
        parts = []
        for s, a in zip(series, starts):
            if stamp in s:
                parts.append(float(s[stamp]))
            elif not (stamp < a and a > min(starts)):
                parts = None
                break
        if parts is not None:
            out[(dt.date.fromisoformat(stamp) - dt.timedelta(days=1)).isoformat()] = sum(parts) * float(px[stamp])
    return out


def check_share(rep, docs, now):
    """share.json recomputed from the site's own files, the raw Omni snapshot and the stored CoinGecko copies."""
    name = "share: Omni's figures from the site's own files and snapshot, other venues' from the stored CoinGecko copies"
    s = docs.get("share")
    if not isinstance(s, dict):
        return
    readings, cache, cfg = share_store()
    vol, oi, peers = docs.get("volume_daily") or {}, docs.get("oi_daily") or {}, docs.get("peers_oi") or {}
    bad, soft = [], []
    charted = [v for v in cfg["venues"] if v.get("chart")]
    dates = s.get("dates") or []
    if [v.get("key") for v in s.get("venues") or []] != [v["key"] for v in cfg["venues"]]:
        bad.append("venues %s, config/share.json %s" % ([v.get("key") for v in s.get("venues") or []], [v["key"] for v in cfg["venues"]]))
    codes = [(vol.get("sources") or []).index(x) for x in ("omni", "variational") if x in (vol.get("sources") or [])]
    omni_vol = {d: t for d, t, c in zip(vol.get("dates", []), vol.get("total", []), vol.get("src", [])) if t is not None and c in codes}
    oi_at = {d: t for d, t in zip(oi.get("dates", []), oi.get("total", [])) if t is not None}
    exchange_pairs, intraday = share_exchange_oi(readings, [v for v in charted if v["kind"] == "exchange"], oi_at)
    if s.get("oi_exchange_intraday") != intraday:
        bad.append("intraday exchange OI timestamps differ from the stored pairs")
    lt = s.get("latest")
    for v in charted:
        k = v["key"]
        vd = share_daily(cache, v["cg"])
        got_v, got_o = (s.get("volume_7d") or {}).get(k), (s.get("oi") or {}).get(k)
        if not isinstance(got_v, list) or not isinstance(got_o, list) or len(got_v) != len(dates) or len(got_o) != len(dates):
            bad.append("%s: series missing or not aligned with dates" % k)
            continue
        pv = next((p["values"] for p in peers.get("venues", []) if p.get("name") == v.get("defillama")), None)
        pidx = {d: i for i, d in enumerate(peers.get("dates", []))}
        for i, d in enumerate(dates):
            win = [(dt.date.fromisoformat(d) - dt.timedelta(days=j)).isoformat() for j in range(7)]
            want = share_ratio(sum(omni_vol[w] for w in win), sum(vd[w] for w in win)) \
                if all(w in omni_vol for w in win) and all(w in vd for w in win) else None
            if got_v[i] != want and not (got_v[i] is not None and want is not None and abs(got_v[i] - want) <= 1.0001e-4):
                bad.append("volume_7d.%s %s: %s, recomputed %s" % (k, d, got_v[i], want))
            if v["kind"] == "dex":
                j = pidx.get(d)
                want = share_ratio(peers["variational"][j], pv[j]) if j is not None and pv else None
            else:
                want = share_ratio(*exchange_pairs.get(d, {}).get(k, (None, None)))
            if got_o[i] != want and not (got_o[i] is not None and want is not None and abs(got_o[i] - want) <= 1.0001e-4):
                bad.append("oi.%s %s: %s, recomputed %s" % (k, d, got_o[i], want))
    if lt:
        rows = lt.get("rows") or []
        rd = readings.get(lt.get("at"))
        oat = lt.get("omni_at")
        if not rd or rd["px"] != lt.get("btc_usd"):
            bad.append("latest: no stored reading %s with BTC price %s" % (lt.get("at"), lt.get("btc_usd")))
        if not (is_time(oat) and is_time(lt.get("at")) and dt.timedelta(0) <= parse_time(lt["at"]) - parse_time(oat) <= dt.timedelta(minutes=SHARE_PAIR_MIN)):
            bad.append("latest: reading %s is not within %d minutes after the Omni snapshot %s" % (lt.get("at"), SHARE_PAIR_MIN, oat))
        omni = [r for r in rows if r.get("omni")]
        path = find_snapshot(parse_time(oat).strftime("%Y%m%dT%H%MZ")) if is_time(oat) else None
        raw = None
        if len(omni) != 1:
            bad.append("latest: %d Omni rows" % len(omni))
        elif path is None:
            bad.append("latest: no raw snapshot for %s" % oat)
        else:
            with gzip.open(path, "rt", encoding="utf-8") as fh:
                raw = json.load(fh)
            o_vol = float(raw["total_volume_24h"])
            o_oi = sum(float((l.get("open_interest") or {}).get("long_open_interest") or 0) + float((l.get("open_interest") or {}).get("short_open_interest") or 0)
                       for l in raw["listings"])
            if not close(omni[0]["volume_24h"], o_vol, 1.0) or not close(omni[0]["oi"], o_oi, 1.0):
                bad.append("latest: Omni %s / %s, raw snapshot %s / %.2f" % (omni[0]["volume_24h"], omni[0]["oi"], raw["total_volume_24h"], o_oi))
        by = {v["key"]: v for v in cfg["venues"]}
        if [r.get("volume_24h") for r in rows] != sorted((r.get("volume_24h") or 0 for r in rows), reverse=True):
            bad.append("latest: rows are not ranked by 24h volume")
        for r in rows:
            if r.get("omni") or not rd or len(omni) != 1:
                continue
            v = by.get(r.get("key"))
            vb, ob = (share_btc(rd, v["cg"], "trade_volume_24h_btc"), share_btc(rd, v["cg"], "open_interest_btc")) if v else (None, None)
            if vb is None or ob is None or not close(r["volume_24h"], vb * rd["px"]) or not close(r["oi"], ob * rd["px"]):
                bad.append("latest %s: %s / %s against the stored reading" % (r.get("key"), r.get("volume_24h"), r.get("oi")))
            for f, num_, den in (("vol_pct", omni[0]["volume_24h"], r.get("volume_24h")), ("oi_pct", omni[0]["oi"], r.get("oi"))):
                if r.get(f) is None or abs(r[f] - share_ratio(num_, den)) > 1.0001e-4:
                    bad.append("latest %s: %s %s, recomputed %s" % (r.get("key"), f, r.get(f), share_ratio(num_, den)))
        pct = {r.get("key"): r for r in rows}
        for t_, (key, f) in {"vol_hyperliquid": ("hyperliquid", "vol_pct"), "vol_binance": ("binance", "vol_pct"),
                             "oi_hyperliquid": ("hyperliquid", "oi_pct"), "oi_binance": ("binance", "oi_pct")}.items():
            if (lt.get("tiles") or {}).get(t_) != (pct.get(key) or {}).get(f):
                bad.append("latest: tile %s is %s, the row says %s" % (t_, (lt.get("tiles") or {}).get(t_), (pct.get(key) or {}).get(f)))
        # basis guard: CoinGecko against the venue panel saved at the same reading, and Omni's own entry against the site
        if rd and raw is not None:
            soft += share_basis(rd, raw, oat, cfg)
        if is_time(lt.get("at")) and now - parse_time(lt["at"]) > dt.timedelta(hours=SHARE_READING_MAX_AGE_H):
            soft.append("the latest CoinGecko reading is %s old (%s; limit %d hours): the venues fetch is failing" % (fmt_age(now - parse_time(lt["at"])), lt["at"], SHARE_READING_MAX_AGE_H))
    else:
        soft.append("no CoinGecko reading pairs with an Omni snapshot: the tiles and the table are empty")
    for v in charted:
        for i in v["cg"]:
            f = (cache["venues"].get(i) or {}).get("fetched_at")
            if not is_time(f) or now - parse_time(f) > dt.timedelta(hours=SHARE_VOLUME_MAX_AGE_H):
                soft.append("CoinGecko daily volume for %s fetched %s (limit %d hours)" % (i, f, SHARE_VOLUME_MAX_AGE_H))
    rep.check("ties", name, bad, "%d dates, %d charted venues, latest reading %s" % (len(dates), len(charted), (lt or {}).get("at")))
    if soft:
        rep.check("freshness", "Market Share: CoinGecko copies current, its basis as checked on 30 Nov 2026", soft, warn=True)


def check_participation(rep, docs):
    """Every scope uses the same day and quote history as the selected point."""
    problems = []
    for name, expected in participation.documents(docs.__getitem__).items():
        if docs.get(name) != expected:
            problems.append(name + " differs from its daily market and quote history")
    rep.check("ties", "market participation, movement and paired quotes match their source days", problems)


def check_trader_cohorts(rep, docs):
    from pipeline.reports import trader_cohorts, size_cohorts, payer_migration
    problems = []
    try:
        outputs = trader_cohorts.build(Path(ONCHAIN_DATA), docs["financials"], docs["accounts"]["dates"][-1])
        outputs.update(size_cohorts.build_bundle(Path(ONCHAIN_DATA), docs["financials"], docs["accounts"]["dates"][-1],
                                                outputs[trader_cohorts.WEEKLY], outputs[trader_cohorts.RETENTION]))
        size_cohorts.check_trends(docs[size_cohorts.TRENDS])
        size_cohorts.check_public(docs[size_cohorts.NAME])
        payer_migration.check_public(docs["payer-migration"], docs[size_cohorts.NAME], docs[size_cohorts.TRENDS])
        trader_cohorts.check_public(trader_cohorts.RETENTION, docs[trader_cohorts.RETENTION], require_days=True)
        for name, expected in outputs.items():
            if docs.get(name) != expected:
                problems.append(name + " differs from its private aggregate rebuild")
    except (OSError, KeyError, TypeError, ValueError, IndexError) as exc:
        problems.append(str(exc))
    rep.check("ties", "weekly traders, size and first-trade cohorts match the latest indexed close", problems)


def check_coverage_views(rep, docs):
    """Reconcile published chart inputs against the existing venue, accounts and reward series."""
    volume = docs["share_levels"]["volume_7d"]
    basket = docs["fixed-basket-volume"]
    venues = {v["key"]: v["values"] for v in volume["venues"]}
    bad = []
    if basket["venueNames"] != ["Omni", "Hyperliquid", "Aster", "Lighter"] or [r[0] for r in basket["rows"]] != volume["dates"]:
        bad.append("fixed-basket-volume: unexpected venues or dates")
    for i, (day, omni, total) in enumerate(basket["rows"]):
        parts = [volume["omni"][i]] + [venues[k][i] for k in ("hyperliquid", "aster", "lighter")]
        expected = (None, None)
        if all(v is not None for v in parts):
            amounts = [int(round(decimal.Decimal(str(v)) * 100)) for v in parts]
            if sum(amounts) > 0:
                expected = amounts[0], sum(amounts)
        if (omni, total) != expected:
            bad.append("fixed-basket-volume: incorrect seven-day window on " + day)
    rep.check("ties", "four-venue share uses all four volumes over the same seven UTC days", bad)

    accounts, rewards = docs["accounts"], docs["rewards"]
    flows, pools = docs["flows-daily"], docs["collateral-depth"]
    recipients, months = docs["rewards-daily"], docs["rewards-depth"]
    bad = []
    dates = accounts["dates"]
    if sorted(flows["days"]) != dates or [row["day"] for row in pools["daily"]] != dates:
        bad.append("funding cohorts or collateral differ from the dates of accounts")
    if not (flows["end"] == pools["ledgerThrough"] == recipients["ledgerThrough"] == months["ledgerThrough"] == dates[-1]):
        bad.append("chain views end on different days")
    if pools["ranks"] != [10, 100, 1000]:
        bad.append("collateral ranks differ from the chart contract")
    for i, row in enumerate(pools["daily"]):
        day, balance = row["day"], row["balance"]
        amounts, shares = row["amounts"], row["shares"]
        if day not in flows["days"]:
            continue
        if (balance != accounts["pool_balance"][i] or len(amounts) != 3 or sorted(amounts) != amounts
                or len(shares) != 3 or min(amounts) < 0 or max(amounts) > balance + .011):
            bad.append("collateral balances or ranks fail on " + day)
        if ((balance and any(s is None or abs(s - a / balance) > .000001 for a, s in zip(amounts, shares)))
                or (balance == 0 and shares != [None, None, None])):
            bad.append("collateral shares fail on " + day)
        cohort_amounts = list(flows["days"][day].values())
        for col, field in enumerate(("deposits", "withdrawals")):
            raw = [v[col] for v in cohort_amounts]
            if any(type(v) is not int or v < 0 for v in raw) or abs(sum(raw) / 1e6 - accounts[field][i]) > .005001:
                bad.append("funding cohorts differ from " + field + " on " + day)
    month_closes = [r for r in pools["daily"] if
                    (dt.date.fromisoformat(r["day"]) + dt.timedelta(days=1)).day == 1]
    if month_closes != pools["rows"]:
        bad.append("month-end concentration differs from the daily closing observation")
    if dates and (flows["start"] != dates[0] or flows["checkedDays"] != len(dates)):
        bad.append("funding coverage differs from the verified dates")
    monthly_rows = {}
    paid = dict(zip(rewards["dates"], rewards["referral"]))
    daily = recipients["rows"]
    if not daily or [r["day"] for r in daily] != [d for d in dates if d >= daily[0]["day"]]:
        bad.append("referral history has missing or repeated dates")
    for r in daily:
        day = r["day"]
        if (abs(r["paid"] - paid.get(day, 0)) > .011 or r["distinctWallets"] != r["first"] + r["returning"]
                or not 0 <= r["distinctWallets"] <= r["claims"] or min(r["first"], r["returning"]) < 0):
            bad.append("referral payouts or recipient counts fail on " + day)
        monthly_rows.setdefault(day[:7], []).append(r)
    complete = [m for m, rows in monthly_rows.items() if
                (dt.date.fromisoformat(rows[-1]["day"]) + dt.timedelta(days=1)).day == 1]
    if [r["month"] for r in months["rows"]] != complete:
        bad.append("monthly referral cohorts lack a complete month or include a partial month")
    for r in months["rows"]:
        members = monthly_rows[r["month"]]
        if (r["through"] != members[-1]["day"] or r["first"] != sum(d["first"] for d in members)
                or r["claims"] != sum(d["claims"] for d in members) or r["distinctWallets"] != r["first"] + r["returning"]
                or not max(d["distinctWallets"] for d in members) <= r["distinctWallets"] <= sum(d["distinctWallets"] for d in members)
                or abs(r["paid"] - sum(d["paid"] for d in members)) > .0051 * (len(members) + 1)):
            bad.append("monthly referral counts or payouts fail in " + r["month"])
    rep.check("ties", "daily and monthly chain views reconcile to official closes, gross flows and payouts", bad)


def check_weekly_referrals(rep, docs):
    name = "weekly referral recipients tie to the completed UTC ledger and daily payouts"
    depth, recipients = docs["rewards-depth"], docs["rewards-daily"]
    fields = {"week", "through", "block", "distinctWallets", "first", "returning", "claims", "paid"}
    weeks = depth.get("weeks")
    if not isinstance(weeks, list) or any(not isinstance(row, dict) or set(row) != fields for row in weeks):
        rep.check("ties", name, ["rewards-depth.json requires a weeks array with the weekly aggregate fields"])
        return

    days = [dt.date.fromisoformat(day) for day in docs["accounts"]["dates"]]
    daily = {dt.date.fromisoformat(row["day"]): row for row in recipients["rows"]}
    first_claim = min((day for day, row in daily.items() if row["claims"]), default=None)
    six_days = dt.timedelta(days=6)
    expected = []
    if days and first_claim is not None:
        week = first_claim - dt.timedelta(days=first_claim.weekday())
        if week < days[0]:
            week += dt.timedelta(days=7)
        while week + six_days <= days[-1]:
            expected.append((week, week + six_days))
            week += dt.timedelta(days=7)
    if [(row["week"], row["through"]) for row in weeks] != [(a.isoformat(), b.isoformat()) for a, b in expected]:
        rep.check("ties", name, ["weekly referral coverage differs from the completed Monday–Sunday periods"])
        return

    bad = []
    checked_days = set(days)
    for row, (start, end) in zip(weeks, expected):
        dates = [start + dt.timedelta(days=i) for i in range(7)]
        if any(day not in checked_days or day >= first_claim and day not in daily for day in dates):
            bad.append("weekly referral ledger has a missing day in " + row["week"])
            continue
        members = [daily[day] for day in dates if day in daily]
        total, first, returning, claims, block = (row[key] for key in ("distinctWallets", "first", "returning", "claims", "block"))
        paid = row["paid"]
        if (any(type(n) is not int or n < 0 for n in (total, first, returning, claims, block))
                or first + returning != total or total > claims or block != daily[end]["block"]
                or first != sum(d["first"] for d in members) or claims != sum(d["claims"] for d in members)
                or not max(d["distinctWallets"] for d in members) <= total <= sum(d["distinctWallets"] for d in members)
                or returning > sum(d["returning"] for d in members)
                or not num(paid) or not 0 <= paid < float("inf") or paid != round(paid, 2)
                or abs(paid - sum(d["paid"] for d in members)) > .0051 * (len(members) + 1)):
            bad.append("weekly referral counts, payouts or block fail in " + row["week"])
    try:
        ledger = strict_load(os.path.join(ONCHAIN_DATA, "rewards-depth.json"))
    except (OSError, ValueError):
        bad.append("the on-chain rewards-depth.json is unavailable or unreadable")
    else:
        if not isinstance(ledger, dict) or ledger.get("weeks") != weeks:
            bad.append("published weeks differ from the on-chain rewards-depth.json")
    rep.check("ties", name, bad, "%d completed weeks" % len(weeks))


def check_share_levels(rep, docs):
    """share_levels.json, the figures each Market Share ratio divides: every ratio is share.json's, Omni's figure the
    site's own (volume_daily over seven days, oi_daily or a paired same-day snapshot, peers_oi), the
    venue's recomputed from the stored CoinGecko copies or peers_oi, and the ratio is the one over the other."""
    name = "share_levels: the figures behind each Market Share ratio, from the site's files and the stored CoinGecko copies"
    lv, s = docs.get("share_levels"), docs.get("share")
    if not isinstance(lv, dict) or not isinstance(s, dict):
        return
    readings, cache, cfg = share_store()
    vol, oi, peers = docs.get("volume_daily") or {}, docs.get("oi_daily") or {}, docs.get("peers_oi") or {}
    by = {v["key"]: v for v in cfg["venues"]}
    codes = [(vol.get("sources") or []).index(x) for x in ("omni", "variational") if x in (vol.get("sources") or [])]
    omni_vol = {d: t for d, t, c in zip(vol.get("dates", []), vol.get("total", []), vol.get("src", [])) if t is not None and c in codes}
    oi_at = {d: t for d, t in zip(oi.get("dates", []), oi.get("total", [])) if t is not None}
    exchange_pairs, _ = share_exchange_oi(readings, [v for v in cfg["venues"] if v.get("chart") and v["kind"] == "exchange"], oi_at)
    pidx = {d: i for i, d in enumerate(peers.get("dates", []))}
    bad, n = [], 0
    for blk, of, kinds in (("volume_7d", "volume_7d", ("exchange", "dex")), ("oi_exchange", "oi", ("exchange",)), ("oi_dex", "oi", ("dex",))):
        b = lv.get(blk) or {}
        keys = [v["key"] for v in cfg["venues"] if v.get("chart") and v["kind"] in kinds]
        if b.get("dates") != s.get("dates") or [x.get("key") for x in b.get("venues") or []] != keys:
            bad.append("%s: dates or venues are not share.json's and config/share.json's" % blk)
            continue
        for x in b["venues"]:
            v = by[x["key"]]
            vd = share_daily(cache, v["cg"]) if blk == "volume_7d" else None
            pv = next((p["values"] for p in peers.get("venues", []) if p.get("name") == v.get("defillama")), None)
            for i, d in enumerate(b["dates"]):
                pct, om, val = (s.get(of) or {}).get(x["key"], [None] * (i + 1))[i], b["omni"][i], x["values"][i]
                if x["pct"][i] != pct:
                    bad.append("%s.%s %s: ratio %s, share.json %s" % (blk, x["key"], d, x["pct"][i], pct))
                if pct is None:
                    if val is not None:
                        bad.append("%s.%s %s: a figure without a ratio" % (blk, x["key"], d))
                    continue
                n += 1
                if blk == "volume_7d":
                    win = [(dt.date.fromisoformat(d) - dt.timedelta(days=j)).isoformat() for j in range(7)]
                    want = (round(sum(omni_vol[w] for w in win), 2), round(sum(vd[w] for w in win), 2)) \
                        if all(w in omni_vol for w in win) and all(w in vd for w in win) else (None, None)
                elif blk == "oi_exchange":
                    want = exchange_pairs.get(d, {}).get(x["key"], (None, None))
                else:
                    j = pidx.get(d)
                    want = (peers["variational"][j], pv[j]) if j is not None and pv else (None, None)
                if not (close(om, want[0], 0.011) and close(val, want[1], 0.011)) or share_ratio(om, val) is None \
                        or abs(share_ratio(om, val) - pct) > 1.0001e-4:
                    bad.append("%s.%s %s: %s / %s, recomputed %s / %s (ratio %s)" % (blk, x["key"], d, om, val, want[0], want[1], pct))
    pb = lv.get("peers") or {}
    pom = peers.get("variational") or []
    if pb.get("dates") != peers.get("dates") or pb.get("omni") != pom \
            or [x.get("values") for x in pb.get("venues") or []] != [p.get("values") for p in peers.get("venues") or []] \
            or any(x.get("pct") != [share_ratio(a, b) if a is not None and b else None for a, b in zip(pom, x.get("values") or [])] for x in pb.get("venues") or []):
        bad.append("peers: not peers_oi's figures with Omni's open interest over each venue's")
    rep.check("ties", name, bad[:12], "%d figures recomputed" % n)


def share_basis(rd, raw, oat, cfg):
    """Warnings when CoinGecko's figures stop matching the basis checked on 30 Nov 2026."""
    out = []
    px = rd["px"]
    stamp = parse_time(oat).strftime("%Y%m%dT%H%MZ")
    line = None
    try:
        with gzip.open(os.path.join(STORE, "panel", oat[:10] + ".jsonl.gz"), "rt", encoding="utf-8") as fh:
            for l in fh:
                d = json.loads(l)
                if d.get("snap") == stamp:
                    line = d
    except (OSError, ValueError):
        line = None
    by = {v["key"]: v for v in cfg["venues"]}

    def panel_sum(blocks, oi_f, px_f):
        tot = 0.0
        for b in blocks:
            f = b.get("fields") or []
            if oi_f not in f or px_f not in f:
                continue
            i, j = f.index(oi_f), f.index(px_f)
            tot += sum(float(r[i]) * float(r[j]) for r in (b.get("rows") or {}).values() if r[i] is not None and r[j] is not None)
        return tot
    if line:
        hl = panel_sum((line.get("hl") or {}).values(), "openInterest", "markPx") / 2
        lg = panel_sum([(line.get("lighter") or {}).get("orderBookDetails") or {}], "open_interest", "mark_price")
        for key, base, label in (("hyperliquid", hl, "half of the panel's Hyperliquid (every perp dex)"), ("lighter", lg, "the panel's Lighter")):
            ids = by[key]["cg"][:1]        # the panel reads Lighter's main venue, not Robinhood Chain
            cg = share_btc(rd, ids, "open_interest_btc")
            lo, hi = SHARE_BASIS[key]
            if cg is None or not base or not lo <= cg * px / base <= hi:
                out.append("CoinGecko's %s open interest %s against %s %.0f: outside %.2f to %.2f of it"
                           % (key, "n/a" if cg is None else "%.0f" % (cg * px), label, base, lo, hi))
    o = rd["venues"].get(cfg.get("omni_cg", "variational-omni")) or {}
    o_oi = sum(float((l.get("open_interest") or {}).get("long_open_interest") or 0) + float((l.get("open_interest") or {}).get("short_open_interest") or 0) for l in raw["listings"])
    for f, own, label in (("open_interest_btc", o_oi, "one-sided open interest"), ("trade_volume_24h_btc", float(raw["total_volume_24h"]), "24h volume")):
        if o.get(f) in (None, "") or not own or abs(float(o[f]) * px / own - 1) > SHARE_BASIS["omni"]:
            out.append("CoinGecko's Omni %s %s against the site's own %.0f: more than %d%% apart (never used on the page)"
                       % (label, "n/a" if o.get(f) in (None, "") else "%.0f" % (float(o[f]) * px), own, SHARE_BASIS["omni"] * 100))
    return out


def load_report_alert():
    """ci/report_alert.py: the one definition of the incomplete and overdue report conditions."""
    spec = importlib.util.spec_from_file_location("report_alert", os.path.join(ROOT, "ci", "report_alert.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def check_freshness(rep, docs, now):
    latest = (docs.get("markets_latest") or {}).get("as_of")
    bad = []
    if not is_time(latest):
        bad.append("markets_latest.as_of is missing")
    elif now - parse_time(latest) > dt.timedelta(minutes=MAX_SNAPSHOT_AGE_MIN):
        bad.append("newest snapshot is %s old (as of %s, limit %d minutes)" % (fmt_age(now - parse_time(latest)), latest, MAX_SNAPSHOT_AGE_MIN))
    rep.check("freshness", "newest Omni snapshot under %d minutes old" % MAX_SNAPSHOT_AGE_MIN, bad,
              "as of %s, %s old" % (latest, fmt_age(now - parse_time(latest))) if not bad else None)

    bad, ages = [], []
    for name in ("treasury", "olp_chain", "accounts", "pools_snapshot", "tvl", "rewards", "spreads_daily"):
        as_of = (docs.get(name) or {}).get("as_of")
        if not is_time(as_of):
            bad.append("%s.json has no as_of" % name)
        elif now - parse_time(as_of) > dt.timedelta(hours=MAX_ONCHAIN_AGE_H):
            bad.append("%s.json is %s old (as of %s, limit %d hours)" % (name, fmt_age(now - parse_time(as_of)), as_of, MAX_ONCHAIN_AGE_H))
        else:
            ages.append(now - parse_time(as_of))
    # cohorts hold complete months only: their as_of is the end of the last complete month
    month_start = now.strftime("%Y-%m-01T00:00:00Z")
    for name in ("cohorts", "cohorts_traded"):
        co = (docs.get(name) or {}).get("as_of")
        if not is_time(co) or (co < month_start and now - parse_time(month_start) > dt.timedelta(hours=MAX_ONCHAIN_AGE_H)):
            bad.append("%s.json ends at %s; the month that closed on %s is missing" % (name, co, month_start[:10]))
    rep.check("freshness", "on-chain files under %d hours old" % MAX_ONCHAIN_AGE_H, bad,
              "oldest is %s old" % fmt_age(max(ages)) if ages and not bad else None)

    # the indexer's own reconciliation of its ledger against balanceOf
    snap = None
    try:
        snap = strict_load(os.path.join(ONCHAIN_DATA, "pools_snapshot.json"))
    except (OSError, ValueError):
        pass
    if snap is None:
        rep.add("freshness", "on-chain ledger reconciles with balances", "skip", ["no aggregates at %s" % ONCHAIN_DATA])
    else:
        rec = snap.get("reconciliation") or {}
        bad = []
        share = (rec.get("abs_residual_usd") or 0) / max(1.0, rec.get("ledger_total_usd") or 1.0)
        if rec.get("system_mismatches"):
            bad.append("system addresses do not reconcile: %s" % json.dumps(rec["system_mismatches"])[:200])
        if share > RECONCILE_MAX_SHARE:
            bad.append("unexplained %.2f USD across %s pools is %.4f%% of pool balances (limit %.2f%%)"
                       % (rec.get("abs_residual_usd"), rec.get("pools_mismatched"), share * 100, RECONCILE_MAX_SHARE * 100))
        if not rec:
            bad.append("no reconciliation recorded")
        rep.check("freshness", "on-chain ledger reconciles with balanceOf within %.2f%% of pool balances" % (RECONCILE_MAX_SHARE * 100), bad,
                  "%s of %s pools exact, %.2f USD unexplained" % (rec.get("pools_exact"), rec.get("pools_checked"), rec.get("abs_residual_usd") or 0))

    # reports parsed: the channel was read recently and its newest report is the newest period
    bad = []
    fin = docs.get("financials") or {}
    try:
        reports = strict_load(os.path.join(STORE, "reports.json"))
        posts = strict_load(os.path.join(STORE, "telegram", "posts.json"))["posts"]
        state = strict_load(os.path.join(STORE, "telegram", "state.json"))
    except (OSError, ValueError, KeyError) as exc:
        reports, posts, state = None, None, None
        bad.append("the report store is unreadable (%s)" % str(exc)[:100])
    if reports is not None:
        full = [r for r in reports if r.get("full")]
        newest = (full[-1].get("available_at") or full[-1]["published_at"]) if full else None
        if not newest or fin.get("as_of") != newest:
            bad.append("financials.as_of %s is not the newest full report (%s)" % (fin.get("as_of"), newest))
        else:
            periods = fin.get("periods") or []
            if len(periods) != len(full):
                bad.append("financial period count differs from full reports")
            edits = {"telegram:%s" % post.get("id"): {v.get("seen_at") for v in post.get("revisions", [])}
                     for post in posts if post.get("revisions")}
            for i, (p, r) in enumerate(zip(periods, full)):
                posted = r["published_at"]
                day = r.get("metrics_date") or posted[:10]
                available = r.get("available_at") or posted
                if (r.get("date_issue") or not is_date(day) or day > posted[:10] or p.get("end") != day
                        or not is_time(available) or available < posted
                        or (available not in (posted, r.get("x_published_at")) and available not in edits.get(r.get("id"), ()))
                        or p.get("published_at") != (available if day != available[:10] else None)):
                    bad.append("statement dates do not match the report posted %s" % posted)
                if i and (p.get("start") != periods[i-1]["end"] or p.get("days") not in (13, 14, 15)
                          or not num(p.get("volume")) or not num(r.get("cumulative_volume"))
                          or not num(full[i-1].get("cumulative_volume"))
                          or round(p["volume"] * 100) != round((r["cumulative_volume"] - full[i-1]["cumulative_volume"]) * 100)):
                    bad.append("statement window or volume disagrees with consecutive reports at %s" % day)
            if periods and (fin.get("lifetime_olp_pnl") or {}).get("as_of") != periods[-1]["end"]:
                bad.append("lifetime OLP date differs from the latest statement end")
        newest_report_post = max((p["time"] for p in posts if "Total Volume Traded" in p.get("text", "")), default=None)
        if newest_report_post and newest_report_post > max(r["published_at"] for r in reports):
            bad.append("a report posted %s is in the Telegram store but not in reports.json" % newest_report_post)
        checked = state.get("checked_at")
        if not is_time(checked) or now - parse_time(checked) > dt.timedelta(hours=MAX_TELEGRAM_CHECK_H):
            bad.append("Telegram was last read %s (%s ago, limit %d hours)"
                       % (checked, fmt_age(now - parse_time(checked)) if is_time(checked) else "?", MAX_TELEGRAM_CHECK_H))
    rep.check("freshness", "reports parsed: channel read within %d hours, newest report is the newest period" % MAX_TELEGRAM_CHECK_H, bad,
              "%d reports, newest %s" % (len(reports), reports[-1]["published_at"]) if reports and not bad else None)

    # the newest report post is full and the next one is not overdue (ci/report_alert.py): a warning, never blocking,
    # even when that file cannot be loaded
    name = "operating update: newest report post is full, next one not overdue"
    if reports is None:
        rep.add("freshness", name, "skip", ["the report store is unreadable"])
    else:
        try:
            ra = load_report_alert()
            lines = ra.alerts(reports, now, docs.get("revenue_check"))
            rep.check("freshness", name, lines, None if lines else ra.status_note(reports, now), warn=True)
        except Exception as exc:
            rep.check("freshness", name, ["could not be judged: %s: %s" % (type(exc).__name__, str(exc)[:200])], warn=True)

    # Overview's Gross revenue is the daily figure (the owner, 4 Dec 2026): its sum over the latest closed period against
    # the reported gross revenue (revenue_check.json, ci/report_alert.py). A warning past 5%, never blocking
    try:
        ra = load_report_alert()
        chk = docs.get("revenue_check")
        rows = (chk or {}).get("rows") or []
        lines = ra.reconcile(chk, ra.RECONCILE_WARN) if rows else ["revenue_check.json is missing or has no closed period"]
        last = rows[-1] if rows else None
        rep.check("freshness", "gross revenue, daily: the latest closed period adds up within %d%% of the reported figure" % round(ra.RECONCILE_WARN * 100),
                  lines, None if lines else "%s to %s: %+.2f%% (%d periods)" % (last[0], last[1], last[4] * 100, len(rows)), warn=True)
    except Exception as exc:
        rep.check("freshness", "gross revenue, daily: the latest closed period adds up within 5% of the reported figure",
                  ["could not be judged: %s: %s" % (type(exc).__name__, str(exc)[:200])], warn=True)

    soft = []
    src = (docs.get("meta") or {}).get("sources") or {}
    for key in ("defillama",):
        if is_time(src.get(key)) and now - parse_time(src[key]) > dt.timedelta(days=MAX_EXTERNAL_AGE_D):
            soft.append("%s data is %s old" % (key, fmt_age(now - parse_time(src[key]))))
    tok = (docs.get("token") or {}).get("as_of")
    if is_time(tok) and now - parse_time(tok) > dt.timedelta(hours=6):
        soft.append("token.json (Polymarket) is %s old" % fmt_age(now - parse_time(tok)))
    empty = sorted(k for k, v in src.items() if v is None)
    if empty:
        soft.append("meta.sources has no time for: %s" % ", ".join(empty))
    if soft:
        rep.check("freshness", "external sources current, meta.sources filled", soft, warn=True)


# ---------------------------------------------------------------- F. history

def accepted(accept, name, series, day, now):
    for a in accept:
        if a.get("file") == name and a.get("series") in (series, "*") and a.get("from", "") <= day <= a.get("to", "9999") \
                and (not a.get("expires") or a["expires"] >= now.strftime("%Y-%m-%d")):
            return True
    return False


def compare_series(name, path, prev, new, rule, accept, now):
    """(blocking, restated, accepted) lists for one series of one file."""
    blocking, restated, okd = [], [], []
    p_dates, n_dates = prev.get("dates") or [], new.get("dates") or []
    p_arr, n_arr = pick(prev, path), pick(new, path)
    if not isinstance(p_arr, list):
        return blocking, restated, okd
    if not isinstance(n_arr, list):
        return ["%s %s: the series is gone" % (name, path)], restated, okd
    at = {d: i for i, d in enumerate(n_dates)}
    p_src, n_src = (pick(prev, rule["src"]) if rule.get("src") else None), (pick(new, rule["src"]) if rule.get("src") else None)
    recent_from = len(p_dates) - rule.get("recent", 0)
    reanchor = path in rule.get("reanchor", [])
    last_day = dt.date.fromisoformat(p_dates[-1]) if p_dates else None
    for i, day in enumerate(p_dates):
        was = p_arr[i] if i < len(p_arr) else None
        j = at.get(day)
        if j is None:
            if was is not None:
                (okd if accepted(accept, name, path, day, now) else blocking).append("%s %s %s: the date is gone (was %s)" % (name, path, day, was))
            continue
        now_v = n_arr[j]
        if was is None or was == now_v:
            continue
        if now_v is None:
            (okd if accepted(accept, name, path, day, now) else blocking).append("%s %s %s: %s became null" % (name, path, day, was))
            continue
        diff = abs(now_v - was)
        rel = rule["recent_rel"] if i >= recent_from else rule["rel"]
        # `recent_abs` (optional) replaces `abs` on the provisional dates: a relative tolerance cannot cover a value
        # that stood at zero, so a count that starts the day at zero needs its own allowance
        tol = rule.get("recent_abs", rule["abs"]) if i >= recent_from else rule["abs"]
        if reanchor and (last_day - dt.date.fromisoformat(day)).days <= rule["reanchor_days"]:
            rel = max(rel, rule["reanchor_rel"])
        if diff <= max(tol, rel * abs(was)):
            continue
        text = "%s %s %s: %s -> %s (%+.2f%%)" % (name, path, day, was, now_v, (now_v - was) / abs(was) * 100 if was else 0)
        # compare source names, not codes: a code may name another source after a contract change (volume_daily code 1
        # was coingecko and is defillama since 23 Nov 2026)
        p_name = (prev.get("sources") or [])[p_src[i]] if p_src is not None and i < len(p_src) and p_src[i] is not None else None
        n_name = (new.get("sources") or [])[n_src[j]] if n_src is not None and n_src[j] is not None else None
        if p_src is not None and n_src is not None and i < len(p_src) and p_name != n_name:
            restated.append(text + ", source %s -> %s" % (p_name, n_name))
        elif accepted(accept, name, path, day, now):
            okd.append(text)
        else:
            blocking.append(text)
    return blocking, restated, okd


# A day file's figures are copies of the daily series (check_days ties them), so each is held to its source file's rule
# in HISTORY: the same tolerances, the source's trailing provisional dates, a change of that day's source code reported
# as a restatement, and a waiver for the source file (or for the day file itself) letting it through. Its largest
# markets are held to MARKET_HISTORY where a market is in both lists; who is in the list is not compared.
DAY_HISTORY = {"volume": "volume_daily", "oi": "oi_daily", "revenue": "spreads_daily", "accounts": "accounts",
               "flows": "accounts", "tvl": "tvl", "treasury": "treasury"}


def day_figures(doc):
    """{path: number} of a day file's figures under DAY_HISTORY, its markets, counts and market totals left out."""
    out = {}
    for key in DAY_HISTORY:
        v = doc.get(key)
        if num(v):
            out[key] = v
        elif isinstance(v, dict):
            for k, x in v.items():
                if num(x) and k != "n":
                    out["%s.%s" % (key, k)] = x
                elif isinstance(x, dict) and k != "market_total":
                    out.update({"%s.%s.%s" % (key, k, kk): xx for kk, xx in x.items() if num(xx)})
    return out


def compare_day(name, prev, new, prev_docs, docs, accept, now):
    """(blocking, restated, accepted) for one day file of the previous deployment against this build's."""
    blocking, restated, okd = [], [], []
    day = name[len("day/"):]

    def waived(source, extra=()):
        return any(a.get("file") in (name, source) + tuple(extra) and a.get("from", "") <= day <= a.get("to", "9999")
                   and (not a.get("expires") or a["expires"] >= now.strftime("%Y-%m-%d")) for a in accept)

    def src_name(doc, source):
        d_ = (doc or {}).get(source) or {}
        if "src" not in d_ or day not in (d_.get("dates") or []):
            return None
        code = d_["src"][d_["dates"].index(day)]
        return (d_.get("sources") or [])[code] if code is not None and code < len(d_.get("sources") or []) else None

    p_fig, n_fig = day_figures(prev), day_figures(new)
    for path, was in sorted(p_fig.items()):
        source = DAY_HISTORY[path.split(".")[0]]
        rule = HISTORY[source]
        now_v = n_fig.get(path)
        if now_v is None:
            (okd if waived(source) else blocking).append("%s %s: %s became null" % (name, path, was))
            continue
        if now_v == was:
            continue
        p_dates = (prev_docs.get(source) or {}).get("dates") or []
        recent = day in p_dates[len(p_dates) - rule.get("recent", 0):] if rule.get("recent") else False
        rel = rule["recent_rel"] if recent else rule["rel"]
        tol = rule.get("recent_abs", rule["abs"]) if recent else rule["abs"]
        if abs(now_v - was) <= max(tol, rel * abs(was)):
            continue
        text = "%s %s: %s -> %s (%+.2f%%)" % (name, path, was, now_v, (now_v - was) / abs(was) * 100 if was else 0)
        p_src, n_src = src_name(prev_docs, source), src_name(docs, source)
        if rule.get("src") and p_src is not None and n_src is not None and p_src != n_src:
            restated.append(text + ", source %s -> %s" % (p_src, n_src))
        elif waived(source):
            okd.append(text)
        else:
            blocking.append(text)
    # a market's figure, from a day file of either shape: every market as [ticker, segment, class, volume, open interest,
    # long share, long open interest] (whole dollars), or the 25 largest by volume and by open interest as [ticker,
    # value, segment, class]
    def market_values(doc, key):
        if isinstance(doc.get("markets"), list):
            k = 3 if key == "volume" else 4
            return {m[0]: m[k] for m in doc["markets"] if isinstance(m, list) and len(m) > k}
        return {m[0]: m[1] for m in ((doc.get(key) or {}).get("markets") or [])}
    for key in ("volume", "oi"):
        p_m, n_m = market_values(prev, key), market_values(new, key)
        for t in sorted(set(p_m) & set(n_m)):
            if num(p_m[t]) and num(n_m[t]) and abs(n_m[t] - p_m[t]) > max(MARKET_HISTORY["abs"], 0.5):
                text = "%s %s.markets %s: %s -> %s" % (name, key, t, p_m[t], n_m[t])
                (okd if waived("market/" + t) else blocking).append(text)
    return blocking, restated, okd


# The files check_history compares, each by a rule: one of them that the previous deployment did not serve (ci/live.py
# lists it under `missing`) leaves history unchecked, so it fails rather than being skipped.
COMPARED = sorted(set(HISTORY) | {"financials", "token", "execution_venue", "rewards-depth"})


def check_history(rep, docs, previous, accept, now, first_deploy=False):
    """The deployed files (ci/live.py fetch) against this build's. A previous deployment that cannot be read, or whose
    meta.json is not a v2 build's, fails: the site has been up since 23 Nov 2026. Only a first deployment at the deploy
    target, said by a person (--first-deploy: Publish's first_deploy input, or the standby's rehearsal), passes without
    a comparison; the flag never skips a site that has a build, nor one that cannot be read."""
    if not previous:
        rep.add("history", "history against the previous deployment", "skip", ["no --previous folder given"])
        return
    try:
        status = strict_load(os.path.join(previous, "_status.json"))
    except (OSError, ValueError):
        status = {"state": "error", "errors": ["no readable _status.json in %s: the folder is not what ci/live.py fetch "
                                               "writes; run ci/live.py fetch --out %s first" % (previous, previous)]}
    state = status.get("state") if isinstance(status, dict) else None
    if state in ("none", "invalid"):
        if first_deploy:
            rep.add("history", "history against the previous deployment", "pass",
                    ["first deployment, said by hand (--first-deploy): %s serves no build to compare (%s)"
                     % (status.get("base", "the site"), status.get("why", state))])
        else:
            rep.add("history", "history against the previous deployment", "fail",
                    ["%s, this run's deploy target, serves no Variational Monitor build to compare with (%s). If the site "
                     "should be there, this is an error: check the deployed site and VM_HOST. If it is a first deployment "
                     "there, a person says so: run Publish by hand with first_deploy checked (gh workflow run publish.yml -f "
                     "first_deploy=true), or on the owner's Mac ci/standby.py rehearse --deploy --first-deploy; every other "
                     "check still runs, and the next run compares with that deployment"
                     % (status.get("base", "the site"), status.get("why", state))])
        return
    if state != "ok":
        rep.add("history", "history against the previous deployment", "fail",
                ["the deployed site could not be read: %s" % "; ".join(status.get("errors") or ["unknown"])[:300]
                 if isinstance(status, dict) else "unknown"])
        return
    blocking, restated, okd, compared = [], [], [], 0
    prev_docs = {}
    for path in glob.glob(os.path.join(previous, "**", "*.json"), recursive=True):
        name = os.path.relpath(path, previous)[:-5].replace(os.sep, "/")
        if name.startswith("_"):
            continue
        try:
            prev_docs[name] = strict_load(path)
        except (ValueError, OSError):
            blocking.append("%s.json of the previous deployment is unreadable" % name)
    for name, prev in sorted(prev_docs.items()):
        new = docs.get(name)
        rule = HISTORY.get(name) or (MARKET_HISTORY if name.startswith("market/") and name != "market/index" else None)
        if new is None:
            if name.startswith("market/"):
                restated.append("%s.json was deployed and is no longer built (delisted)" % name)
            elif name in ("thesis", "execution_pairs"):
                restated.append("%s.json was deployed and is replaced in contract v3" % name)
            elif name.startswith("research/"):
                restated.append("%s.json was deployed; the Research Library is a plain list in research.json since 23 Nov 2026" % name)
            else:
                blocking.append("%s.json was deployed and is no longer built" % name)
            continue
        if rule:
            series = expand(prev, rule["series"] + rule.get("reanchor", []))
            for path in series:
                b, r, a = compare_series(name, path, prev, new, rule, accept, now)
                blocking += b
                restated += r
                okd += a
                compared += 1
        if name.startswith("day/") and name != "day/index":
            b, r, a = compare_day(name, prev, new, prev_docs, docs, accept, now)
            blocking += b
            restated += r
            okd += a
            compared += 1
        if name == "peers_oi":
            new_v = {v["name"]: v for v in new.get("venues", [])}
            for v in prev.get("venues", []):
                if v["name"] not in new_v:
                    restated.append("peers_oi: %s left the six largest venues" % v["name"])
                    continue
                b, r, a = compare_series("peers_oi", "values", {"dates": prev["dates"], "values": v["values"]},
                                         {"dates": new["dates"], "values": new_v[v["name"]]["values"]}, HISTORY["peers_oi"], accept, now)
                blocking += [x.replace("values", v["name"]) for x in b]
                okd += a
                compared += 1
        if name == "financials":
            new_p = {p["end"]: p for p in new.get("periods", [])}
            for p in prev.get("periods", []):
                q = new_p.get(p["end"])
                if q is None:
                    blocking.append("financials: the period ending %s is gone" % p["end"])
                    continue
                for key in PERIOD_KEYS:
                    if key == "treasury_inflow_onchain" and (p.get(key) is None or (num(q.get(key)) and abs(q[key] - p[key]) <= 1.0)):
                        continue               # on-chain: a period becomes covered, or a repair moves it by cents
                    if key not in ("notes", "source_url") and key in p and p.get(key) != q.get(key):
                        text = "financials %s %s: %r -> %r" % (p["end"], key, p.get(key), q.get(key))
                        (okd if accepted(accept, "financials", key, p["end"], now) else blocking).append(text)
            compared += 1
        if name == "token":
            new_w = {p["week"]: p for p in new.get("points", [])}
            for p in prev.get("points", []):
                if new_w.get(p["week"]) != p:
                    blocking.append("token points week %s: %r -> %r" % (p["week"], p, new_w.get(p["week"])))
            ph, nh = (prev.get("fdv") or {}).get("history") or {}, (new.get("fdv") or {}).get("history") or {}
            b, r, a = compare_series("token", "median", {"dates": ph.get("dates", []), "median": ph.get("median", [])},
                                     {"dates": nh.get("dates", []), "median": nh.get("median", [])},
                                     {"rel": 0.0, "abs": 0.011, "recent": 1, "recent_rel": 1.0}, accept, now)
            blocking += b
            compared += 2
        if name == "rewards-depth":
            if not isinstance(prev, dict) or not is_date(prev.get("ledgerThrough")) or not isinstance(prev.get("rows"), list):
                blocking.append("rewards-depth.json of the previous deployment is invalid")
            elif "weeks" in prev:       # the established deployment has monthly rows only until its first weekly publish
                old_weeks, new_weeks = prev["weeks"], new.get("weeks")
                if not isinstance(old_weeks, list) or not isinstance(new_weeks, list):
                    blocking.append("rewards-depth.json: weekly history is absent or invalid")
                else:
                    prior = [r for r in new_weeks if r["through"] <= prev["ledgerThrough"]]
                    if len(old_weeks) != len(prior):
                        blocking.append("rewards-depth.json: the number of previously published weeks changed")
                    for was, row in zip(old_weeks, prior):
                        if was != row:
                            text = "rewards-depth.json: previously published week %s changed" % row["week"]
                            (okd if accepted(accept, name, "weeks", row["week"], now) else blocking).append(text)
                    compared += 1
        if name == "execution_venue":
            dates = prev.get("dates", [])
            for key, sizes in (prev.get("by") or {}).items():
                for size, cols in sizes.items():
                    for col in ("omni", "hl_book", "hl_fee", "n"):
                        p = {"dates": dates, "v": cols.get(col, [])}
                        q = {"dates": new.get("dates", []), "v": pick(new, "by.%s.%s.%s" % (key, size, col))}
                        # the newest deployed day is still being sampled, so its medians and counts move freely until the
                        # day ends (23 Nov 2026: XAG 1m n 0 -> 2 held the site at the last build); the sample-store tie
                        # above still checks every figure of that day, and earlier days stay exact
                        b, r, a = compare_series("execution_venue", "v", p, q, {"rel": 0.0, "abs": 0.011, "recent": 1, "recent_rel": 10.0,
                                                                                "recent_abs": float("inf")}, accept, now)
                        blocking += [x.replace(" v ", " %s %s %s " % (key, size, col)) for x in b]
                        compared += 1
    blocking += ["%s.json was not served by the previous deployment (HTTP 404), so its history was not compared; if the "
                 "file is new in this revision, give it a rule in HISTORY in a later push, once a deployment serves it" % name
                 for name in COMPARED if name in (status.get("missing") or []) and name not in prev_docs]
    if not compared:
        blocking.append("no series was compared with the previous deployment (%d files read from %s): a check that "
                        "compares nothing cannot pass; see ci/live.py fetch's line in the log" % (len(prev_docs), previous))
    notes = "%d series compared across %d files deployed %s" % (compared, len(prev_docs), status.get("built_at", ""))
    rep.check("history", "deployed history unchanged beyond tolerance", blocking, notes)
    if restated:
        rep.check("history", "restated by a change of source (allowed by the contract's source order)", restated, warn=True)
    if okd:
        rep.check("history", "changes accepted in qa/accept.json", okd, warn=True)


# ---------------------------------------------------------------- H. copy (warnings)

def check_copy(rep, docs):
    soft, texts = [], []
    texts += [p.get("title", "") for p in (docs.get("research") or {}).get("pieces") or [] if isinstance(p, dict)]
    texts += [p.get("author", "") for p in (docs.get("research") or {}).get("pieces") or [] if isinstance(p, dict)]
    texts += [e.get("label", "") for e in docs.get("events") or [] if isinstance(e, dict)]
    texts += [(docs.get("execution_venue") or {}).get("fee_note", "")] + [v.get("fee_note", "") for v in (docs.get("execution_venue") or {}).get("venues", [])]
    texts += [p.get("notes") or "" for p in (docs.get("financials") or {}).get("periods", [])]
    for t in texts:
        for w in BANNED:
            if re.search(r"\b%s\b" % re.escape(w), str(t), re.I):
                soft.append("banned word %r in data copy: %s" % (w, str(t)[:80]))
    if soft:
        rep.check("copy", "word budgets and banned words in data files", soft, warn=True)
    else:
        rep.add("copy", "word budgets and banned words in data files", "pass", [])


# ---------------------------------------------------------------- G. page

# The page files pipeline/build_pages.py writes beside the data folder, read back here on their own terms: the pages from
# the navigation in site/js/catalog.js, the markets from market/index.json, the 30 with an image of their own from each
# market file's facts.rank (the market builder's ranking, not the page builder's own sort).
SITE_ROOT = os.environ.get("VM_SITE_ROOT") or os.path.dirname(os.path.abspath(SITE_DATA))
PAGE_HEAD = re.compile(r"(?s)  <!--head\b.*?<!--/head-->\n")
OWN_IMAGES = 30


def nav_pages():
    """([(page id, label)] in navigation order, the id of the page that opens markets), from catalog.js."""
    with open(os.path.join(ROOT, "site", "js", "catalog.js"), encoding="utf-8") as fh:
        text = fh.read()
    nav = text[text.index("export const NAV"):text.index("export const ROUTE_ALIAS")]
    # a page's title is its heading where it has one (the $VAR group's Price page is `$VAR`), else its label
    pages = [(pid, heading or label) for pid, label, heading in
             re.findall(r"\bid:\s*'([a-z][a-z0-9/]*)',\s*label:\s*'([^']+)'(?:,\s*heading:\s*'([^']+)')?", nav)]
    m = re.search(r"\bid:\s*'([a-z][a-z0-9/]*)',[^\n]*\bsub:\s*'market'", nav)
    return pages, (m.group(1) if m else None)


def _js_fixed(x, n):
    """JavaScript's toFixed for x >= 0 (the exact binary value, a tie rounded up)."""
    return str(decimal.Decimal(x).quantize(decimal.Decimal(1).scaleb(-n), rounding=decimal.ROUND_HALF_UP))


def page_fmt(value, unit):
    """A figure as site/js/format.js fmt prints it, for the descriptions' tie (an implementation of its own, not the
    builder's): usd, count, pct, date, plain."""
    months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    if unit == "date":
        return "%d %s %s" % (int(value[8:10]), months[int(value[5:7]) - 1], value[:4])
    if unit == "plain":
        return "%d" % value if float(value).is_integer() else str(value)
    a = abs(value)
    group = lambda t: re.sub(r"\B(?=(\d{3})+(?!\d))", ",", t)
    sig3 = lambda x: _js_fixed(x, 0 if x >= 100 else 1 if x >= 10 else 2)
    if unit == "usd":
        if a >= 9999.5:
            units = [(1e12, "T"), (1e9, "B"), (1e6, "M"), (1e3, "K")]
            i = next(k for k, (d, _) in enumerate(units) if a >= d or k == len(units) - 1)
            t = sig3(a / units[i][0]) + units[i][1]
            if float(t[:-1]) >= 1000 and i > 0:
                t = sig3(a / units[i - 1][0]) + units[i - 1][1]
            body = "$" + t
        else:
            body = "$0" if a < 0.005 else "$" + group(_js_fixed(a, 0)) if a >= 100 else "$" + _js_fixed(a, 2)
    elif unit == "count":
        body = group(_js_fixed(a, 0)) if float(a).is_integer() or a >= 100 else re.sub(r"\.?0+$", "", _js_fixed(a, 1))
    elif unit == "pct":
        body = group(_js_fixed(a * 100, 0)) + "%" if a * 100 >= 999.95 else _js_fixed(a * 100, 1) + "%"
    else:
        raise ValueError(unit)
    return body if not re.search(r"[1-9]", body) else ("\u2212" if value < 0 else "") + body


def page_figure(spec, docs, day, ticker=None):
    """The text of one figure of pages.json as of `day`, read here from the data file it names, or None when the file
    does not hold it there (pipeline/build_pages.py figure, recomputed)."""
    doc = docs.get(spec["file"].replace("<TICKER>", ticker or ""))
    walk = lambda d, path: functools.reduce(lambda o, k: o.get(k) if isinstance(o, dict) else None, path.split("."), d)
    if not isinstance(doc, dict):
        return None
    if "col" in spec:
        root = doc.get(spec["root"]) if spec.get("root") else doc
        dates, col = (root or {}).get("dates") or [], walk(root or {}, spec["col"])
        at = {d: v for d, v in zip(dates, col)} if isinstance(col, list) and len(col) == len(dates) else {}
        if at.get(day) is None:
            return None
        if spec.get("days") is None:
            value = at[day]
        else:
            first = dates[0] if spec["days"] == "all" else (dt.date.fromisoformat(day) - dt.timedelta(days=spec["days"] - 1)).isoformat()
            if first < dates[0]:
                return None
            value = 0.0
            for d in dates:
                if first <= d <= day and at[d] is not None:
                    value += at[d]
        if spec.get("scale"):
            value = value * spec["scale"][0] / spec["scale"][1]
        return page_fmt(value, spec["unit"])
    if "list" in spec:
        key = spec.get("date", "end")
        dated = [x for x in doc.get(spec["list"]) or [] if isinstance(x, dict) and str(x.get(key))[:10] <= day]
        return page_fmt(dated[-1][spec["field"]], spec["unit"]) if dated and dated[-1].get(spec["field"]) is not None else None
    value, when = walk(doc, spec["path"]), walk(doc, spec["dated"]) if spec.get("dated") else None
    if value is None or (spec.get("dated") and not (isinstance(when, str) and when[:10] <= day)):
        return None
    if spec.get("of"):
        whole = walk(doc, spec["of"])
        return None if whole is None else "%s of %s" % (page_fmt(value, spec["unit"]), page_fmt(whole, spec["unit"]))
    return page_fmt(value, spec["unit"])


def page_description(entry, plain, docs, day, fields, ticker=None):
    """What a page's description must read: its text with every figure as of `day` when the files hold them all and it
    runs to fewer than 160 characters, else its sentence without figures."""
    if entry and day:
        texts = {k: page_figure(spec, docs, day, ticker) for k, spec in entry["figures"].items()}
        if all(t is not None for t in texts.values()):
            months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
            text = entry["text"].format(day="%d %s %s" % (int(day[8:10]), months[int(day[5:7]) - 1], day[:4]), **dict(fields, **texts))
            if len(text) < 160:
                return text
    return plain


def nav_live_only():
    """The pages that exist only once the $VAR token trades (`liveOnly: true` in their navigation entry)."""
    with open(os.path.join(ROOT, "site", "js", "catalog.js"), encoding="utf-8") as fh:
        text = fh.read()
    nav = text[text.index("export const NAV"):text.index("export const ROUTE_ALIAS")]
    return {pid for pid, rest in re.findall(r"\bid:\s*'([a-z][a-z0-9/]*)'([^}]*)\}", nav) if re.search(r"\bliveOnly:\s*true", rest)}


def check_pages(rep, docs):
    problems = []
    with open(os.path.join(ROOT, "site", "index.html"), encoding="utf-8") as fh:
        template = fh.read()
    shell = PAGE_HEAD.sub("", template, count=1)
    origin = re.search(r'<meta property="og:url" content="(https://[^/"]+)/', template).group(1)
    pages, markets = nav_pages()
    as_of = (docs.get("meta") or {}).get("data_as_of") or ""
    v = re.sub(r"\D", "", (docs.get("meta") or {}).get("built_at") or as_of) or "0"
    tickers = [t for t in (docs.get("market/index") or {}).get("tickers") or [] if re.match(r"^[A-Za-z0-9._-]{1,80}$", t)]
    rank = {t: ((docs.get("market/" + t) or {}).get("facts") or {}).get("rank") for t in tickers}
    own = {t for t, r in rank.items() if isinstance(r, int) and r <= OWN_IMAGES}
    tag = lambda text, pat: (re.search(pat, text) or [None, None])[1]
    # descriptions: a page's own headline figures as of the latest complete UTC day, each tied here to its data file
    cfg = strict_load(os.path.join(ROOT, "pipeline", "config", "pages.json"))
    day = (dt.date.fromisoformat(as_of[:10]) - dt.timedelta(days=1)).isoformat() if re.match(r"^\d{4}-\d\d-\d\d", as_of) else None
    listed = len((docs.get("markets_latest") or {}).get("rows") or [])
    latest_rows = {r.get("ticker"): r for r in (docs.get("markets_latest") or {}).get("rows") or []}
    described = {"n": 0}

    def market_description(t):
        """(the description a market's page must carry, its sentence without figures)"""
        info = latest_rows.get(t)
        if info is None:
            doc = docs.get("market/" + t) or {}
            info = {"name": doc.get("name"), "type": doc.get("type"), "removed": (doc.get("facts") or {}).get("removed")}
        name, swap, removed = (info.get("name") or t).strip(), info.get("type") == "swap", info.get("removed")
        key = ("removed_swap" if swap else "removed") if removed else ("swap" if swap else "perp")
        fields = {"ticker": t, "name": (("the swap on " + name[len("Swap on "):]) if name.startswith("Swap on ") else "the %s swap" % name) if swap else name}
        plain = cfg["market"][key].format(removed=page_fmt(removed, "date") if removed else "", **fields)
        return (plain if removed else page_description((cfg.get("market_described") or {}).get(key), plain, docs, day, fields, t)), plain

    def page(rel, title, image, canonical=True, desc=None, plain=None):
        try:
            with open(os.path.join(SITE_ROOT, rel), encoding="utf-8") as fh:
                text = fh.read()
        except OSError:
            problems.append("%s is missing" % rel)
            return
        heads = PAGE_HEAD.findall(text)
        if len(heads) != 1 or PAGE_HEAD.sub("", text, count=1) != shell:
            problems.append("%s is not site/index.html with one head block of its own" % rel)
            return
        head = heads[0]
        url = ("%s/%s" % (origin, canonical) if isinstance(canonical, str) else "%s/%s" % (origin, rel[:-len("/index.html")])) if canonical else None
        got = {"title": tag(head, r"<title>([^<]*)</title>"), "canonical": tag(head, r'<link rel="canonical" href="([^"]*)"'),
               "og:url": tag(head, r'<meta property="og:url" content="([^"]*)"'),
               "og:image": tag(head, r'<meta property="og:image" content="([^"]*)"'),
               "twitter:image": tag(head, r'<meta name="twitter:image" content="([^"]*)"'),
               "og:title": tag(head, r'<meta property="og:title" content="([^"]*)"')}
        want = {"title": title, "canonical": url, "og:url": url, "og:image": image, "twitter:image": image, "og:title": title}
        bad = ["%s %r, not %r" % (k, got[k], want[k]) for k in want if got[k] != (want[k] and html_escape(want[k]))]
        got_desc = tag(head, r'<meta name="description" content="([^"]+)"')
        if not got_desc:
            bad.append("no description")
        elif desc is not None and got_desc != html_escape(desc):
            bad.append("description %r, the data files give %r" % (html.unescape(got_desc), desc))
        elif desc is not None and desc != plain:
            described["n"] += 1
        if bad:
            problems.append("%s: %s" % (rel, "; ".join(bad)))

    # dormant until launch (build_pages.py): a `liveOnly` page is its group's home, noindex, out of the sitemap and the images
    dormant = (docs.get("var_live") or {}).get("token") is None and not docs.get("var_launch")
    asleep = nav_live_only() if dormant else set()
    labels = dict(pages)
    for i, (pid, label) in enumerate(pages):
        if pid in asleep:
            g = pid.rsplit("/", 1)[0]
            page(pid + "/index.html", "%s, Variational Monitor" % labels.get(g, label), "%s/og/%s.png?v=%s" % (origin, g, v), canonical=g)
            continue
        # once the launch is named a page's launch-state description stands where it has one (build_pages.py `pages_live`)
        plain = ((None if dormant else (cfg.get("pages_live") or {}).get(pid)) or cfg["pages"].get(pid, "")).format(listed=listed)
        entry = (cfg.get("described") or {}).get(pid)
        if entry and entry.get("dormant_only") and not dormant:
            entry = None                  # the $VAR page's points description holds only before the launch
        page(pid + "/index.html", "Variational Monitor" if i == 0 else "%s, Variational Monitor" % label, "%s/og/%s.png?v=%s" % (origin, pid, v),
             desc=page_description(entry, plain, docs, day, {"listed": listed}), plain=plain)
    # no valuation figure on the $VAR page's description
    var_desc = None
    try:
        with open(os.path.join(SITE_ROOT, "token", "var", "index.html"), encoding="utf-8") as fh:
            var_desc = tag(fh.read(), r'<meta name="description" content="([^"]+)"')
    except OSError:
        pass
    if var_desc and re.search(r"FDV|valuation|per point|\u00d7|\$\d", html.unescape(var_desc)):
        problems.append("token/var/index.html: the description carries a valuation figure: %r" % html.unescape(var_desc))
    if markets:
        for t in tickers:
            path = "%s/%s" % (markets, t)
            desc, plain = market_description(t)
            page(path + "/index.html", "%s, Variational Monitor" % t, "%s/og/%s.png?v=%s" % (origin, path if t in own else markets, v),
                 desc=desc, plain=plain)
    page("404.html", "Variational Monitor", origin + "/og.png", canonical=False)
    try:
        with open(os.path.join(SITE_ROOT, "404.html"), encoding="utf-8") as fh:
            if 'content="noindex"' not in fh.read():
                problems.append("404.html is not marked noindex")
    except OSError:
        pass
    paths = [p for p, _ in pages if p not in asleep] + (["%s/%s" % (markets, t) for t in tickers] if markets else [])
    try:
        with open(os.path.join(SITE_ROOT, "sitemap.xml"), encoding="utf-8") as fh:
            locs = re.findall(r"<loc>([^<]*)</loc>", fh.read())
        if sorted(locs) != sorted("%s/%s" % (origin, p) for p in paths):
            problems.append("sitemap.xml lists %d addresses, not the %d page and market paths" % (len(locs), len(paths)))
    except OSError:
        problems.append("sitemap.xml is missing")
    try:
        with open(os.path.join(SITE_ROOT, "robots.txt"), encoding="utf-8") as fh:
            if "Sitemap: %s/sitemap.xml" % origin not in fh.read():
                problems.append("robots.txt does not name the sitemap")
    except OSError:
        problems.append("robots.txt is missing")
    try:
        images = strict_load(os.path.join(SITE_ROOT, "og", "index.json")).get("images") or []
        want = sorted("og/%s.png" % p for p in [p for p, _ in pages if p not in asleep] + ["%s/%s" % (markets, t) for t in own])
        if sorted(x.get("file") for x in images) != want:
            problems.append("og/index.json lists %d images, not one per page and one for each of the %d largest markets"
                            % (len(images), len(own)))
    except (OSError, ValueError) as exc:
        problems.append("og/index.json: %s" % str(exc)[:120])
    rep.check("page", "page files: one per page and market address, the shell with its own head, sitemap, robots, images to draw",
              problems[:40] + (["... and %d more" % (len(problems) - 40)] if len(problems) > 40 else []),
              "%d page and %d market files in %s, %d preview images to draw; %d descriptions carry figures as of %s, each tied to "
              "its data file" % (len(pages), len(tickers), SITE_ROOT, len(pages) - len(asleep) + len(own), described["n"], day))


def html_escape(text):
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;").replace("'", "&#x27;")



def run_render(rep, out, extra_args):
    script = os.path.join(HERE, "render.mjs")
    result = os.path.join(out, "render.json")
    if os.path.exists(result):
        os.remove(result)
    try:
        proc = subprocess.run(["node", script, "--out", result] + extra_args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              universal_newlines=True, timeout=1500)
    except FileNotFoundError:
        rep.add("page", "qa/render.mjs", "fail", ["node is not installed"])
        return
    except subprocess.TimeoutExpired:
        rep.add("page", "qa/render.mjs", "fail", ["timed out after 25 minutes"])
        return
    try:
        doc = strict_load(result)
    except (OSError, ValueError):
        rep.add("page", "qa/render.mjs", "fail", ["no result written (exit %d)" % proc.returncode] + proc.stdout.strip().splitlines()[-8:])
        return
    for c in doc.get("checks", []):
        rep.add("page" if c.get("blocking", True) else "copy", c["name"],
                "pass" if not c.get("problems") else ("fail" if c.get("blocking", True) else "warn"),
                c.get("problems") or ([c["note"]] if c.get("note") else []))


# ---------------------------------------------------------------- main

def main():
    global MAX_SNAPSHOT_AGE_MIN, MAX_ONCHAIN_AGE_H
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--previous", help="folder with the previously deployed data files (ci/live.py fetch)")
    ap.add_argument("--first-deploy", action="store_true",
                    help="said by a person only (Publish's first_deploy input, the standby's rehearsal): the deploy target "
                         "serves no build yet, so history is not compared")
    ap.add_argument("--render", action="store_true", help="also run qa/render.mjs")
    ap.add_argument("--render-args", default="", help="extra arguments for render.mjs, e.g. \"--widths 390\"")
    ap.add_argument("--out", default=os.path.join(HERE, "out"))
    ap.add_argument("--now", help="UTC time for the freshness checks, e.g. 2026-11-22T10:00:00Z")
    ap.add_argument("--skip-builders", action="store_true", help="do not run the builders' --check (testing)")
    ap.add_argument("--max-snapshot-age-minutes", type=int, default=MAX_SNAPSHOT_AGE_MIN, help="freshness limit for the newest Omni snapshot (default %(default)s)")
    ap.add_argument("--max-onchain-age-hours", type=int, default=MAX_ONCHAIN_AGE_H, help="freshness limit for the on-chain files (default %(default)s)")
    ap.add_argument("--build-outcome", help="outcome of pipeline/build.py in this run (CI passes success or failure)")
    ap.add_argument("--build-log", help="its output, quoted in the report when it failed")
    args = ap.parse_args()
    now = parse_time(args.now) if args.now else dt.datetime.utcnow().replace(microsecond=0)
    MAX_SNAPSHOT_AGE_MIN, MAX_ONCHAIN_AGE_H = args.max_snapshot_age_minutes, args.max_onchain_age_hours
    os.makedirs(args.out, exist_ok=True)
    try:
        accept = strict_load(os.path.join(HERE, "accept.json")).get("history", [])
    except (OSError, ValueError):
        accept = []

    rep = Report()
    if args.build_outcome:
        tail = []
        if args.build_outcome != "success" and args.build_log:
            try:
                with open(args.build_log, encoding="utf-8", errors="replace") as fh:
                    tail = [l.rstrip()[:220] for l in fh.read().splitlines() if l.strip()][-15:]
            except OSError:
                tail = ["no build log"]
        rep.check("builders", "pipeline/build.py ran to the end", [] if args.build_outcome == "success" else ["outcome: %s" % args.build_outcome] + tail)
    if not args.skip_builders:
        check_builders(rep)
    docs = load_site(rep)
    guarded = [
        ("schema", lambda: check_schema(rep, docs, now)),
        ("identities", lambda: check_identities(rep, docs)),
        ("ties", lambda: check_ties(rep, docs)),
        ("ties", lambda: check_latest_against_raw(rep, docs)),
        ("ties", lambda: check_sealed_volume(rep, docs)),
        ("ties", lambda: check_v2(rep, docs)),
        ("ties", lambda: check_paying(rep, docs)),
        ("ties", lambda: check_revenue_accounts(rep, docs)),
        ("ties", lambda: check_v3(rep, docs, now)),
        ("ties", lambda: check_v31(rep, docs)),
        ("freshness", lambda: check_intraday(rep, docs)),
        ("ties", lambda: check_research(rep, docs)),
        ("ties", lambda: check_supplied(rep, docs)),
        ("ties", lambda: check_markets_extra(rep, docs)),
        ("ties", lambda: check_tradfi_basis(rep, docs)),
        ("ties", lambda: check_depositors(rep, docs)),
        ("ties", lambda: check_share_levels(rep, docs)),
        ("ties", lambda: check_coverage_views(rep, docs)),
        ("ties", lambda: check_trader_cohorts(rep, docs)),
        ("ties", lambda: check_participation(rep, docs)),
        ("ties", lambda: check_weekly_referrals(rep, docs)),
        ("ties", lambda: check_days(rep, docs)),
        ("ties", lambda: check_share(rep, docs, now)),
        ("ties", lambda: check_funding_map(rep, docs)),
        ("ties", lambda: check_execution_compare(rep, docs)),
        ("ties", lambda: check_market_cost(rep, docs)),
        ("freshness", lambda: check_freshness(rep, docs, now)),
        ("history", lambda: check_history(rep, docs, args.previous, accept, now, first_deploy=args.first_deploy)),
        ("page", lambda: check_pages(rep, docs)),
        ("copy", lambda: check_copy(rep, docs)),
    ]
    for section, fn in guarded:
        try:
            fn()
        except Exception as exc:      # a file too broken to check is a failed check, never a crashed gate
            rep.add(section, "check could not run", "fail", ["%s: %s" % (type(exc).__name__, str(exc)[:200])])
    numbers_fail = rep.count("fail")
    page_ok = None
    if args.render:
        run_render(rep, args.out, args.render_args.split())
        page_ok = rep.count("fail", page=True) == 0
    else:
        rep.add("page", "qa/render.mjs", "skip", ["run with --render"])

    fails, warns = rep.count("fail"), rep.count("warn")
    meta = docs.get("meta") or {}
    head = "VARIATIONAL MONITOR GATE   %s UTC   build %s   data as of %s\nRESULT: %s   numbers %s · page %s   (%d blocking, %d warnings)" % (
        now.strftime("%Y-%m-%d %H:%M"), meta.get("built_at"), meta.get("data_as_of"),
        "PASS" if not fails else "FAIL", "PASS" if not numbers_fail else "FAIL",
        "not run" if page_ok is None else ("PASS" if page_ok else "FAIL"), fails, warns)
    text = rep.render(head)
    print(text)
    with open(os.path.join(args.out, "report.md"), "w", encoding="utf-8") as fh:
        fh.write("```\n" + text + "```\n")
    with open(os.path.join(args.out, "report.json"), "w", encoding="utf-8") as fh:
        json.dump({"checked_at": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "numbers_ok": numbers_fail == 0, "page_ok": page_ok,
                   "blocking": [{"section": s, "name": n, "details": d} for s, n, st, d in rep.rows if st == "fail"],
                   "warnings": [{"section": s, "name": n, "details": d} for s, n, st, d in rep.rows if st == "warn"]}, fh, indent=1)
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
