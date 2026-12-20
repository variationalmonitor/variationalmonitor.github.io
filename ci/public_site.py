#!/usr/bin/env python3
"""Refuse private archive paths and symlinks before publishing generated assets."""
import json
import os
import re
import sys
from pathlib import Path

import confidential

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pipeline.reports import execution_depth, financials, trader_cohorts, size_cohorts, payer_migration


PRIVATE_PATHS = frozenset({
    "store", "snapshots", "snapshots_seed", "capture", "exec", "books", "panel", "compare", "binance", "days", "onchain",
    "coingecko", "defillama", "docs", "polymarket", "telegram", "wayback", "reports.json", "housekeeping.json",
    "platform.jsonl", "listings_seen.json",
})
PRIVATE_EXTENSIONS = frozenset({".gz", ".bin", ".db", ".sqlite", ".sqlite3", ".jsonl", ".enc", ".key"})
DATA_FILES = frozenset("""
    payer-migration.json participation-all.all.json participation-all.perp.json participation-crypto.perp.json
    participation-tradfi.all.json participation-tradfi.swap.json participation-tradfi.perp.json
    accounts.json weekly-trader-retention.json first-trade-retention.json first-trade-revenue.json size-cohorts.json retention-trends.json cohorts.json cohorts_traded.json collateral-depth.json concentration.json events.json
    execution_compare.json execution_venue.json financials.json fixed-basket-volume.json flow.json flows-daily.json
    funding_map.json index.html markets_latest.json markets_listed.json markets_scope.json meta.json oi_daily.json
    olp_chain.json olp_market.json omni-points-history.csv peers_oi.json pools_snapshot.json research.json
    revenue_accounts.json revenue_check.json rewards-daily.json rewards-depth.json rewards.json share.json
    share_levels.json spread_majors.json spreads_daily.json swap_pairs.json token.json tradfi.json treasury.json tvl.json
    var.json var_launch.json var_live.json var_trading.json var_treasury.json venues.json volume_daily.json
""".split())
DEPTH_DIRS = execution_depth.FOLDERS
DATA_PARTITIONS = {
    **{key: re.compile(r"(?:summary|history)\.json") for key in DEPTH_DIRS},
    "day": re.compile(r"(?:index|\d{4}-\d{2}-\d{2})\.json"),
    "month": re.compile(r"(?:index|\d{4}-\d{2})\.json"),
    "market": re.compile(r"(?:index|[A-Za-z0-9_.-]+-(?:PERP|SWAP))\.json"),
    "market_cost": re.compile(r"(?:index|[A-Za-z0-9_.-]+-(?:PERP|SWAP))\.json"),
    "markets_scope": re.compile(r"(?:all|crypto|tradfi)\.(?:all|perp|swap)\.json"),
}


def unique_fields(pairs):
    document = dict(pairs)
    if len(document) != len(pairs):
        raise ValueError("duplicate public cohort field")
    return document


def public_data(path):
    parts = path.parts[1:]
    if len(parts) == 1:
        return parts[0] in DATA_FILES
    return len(parts) == 2 and parts[0] in DATA_PARTITIONS and DATA_PARTITIONS[parts[0]].fullmatch(parts[1])


def verify(site):
    root = Path(site)
    if root.is_symlink() or not root.is_dir():
        raise ValueError("public package must be a real directory")
    for name in ("index.html", "data/meta.json"):
        if not (root / name).is_file():
            raise ValueError("public package is missing " + name)
    rels = []
    cohorts = {}
    depth = {}
    for directory, folders, files in os.walk(root):
        base = Path(directory)
        for name in folders + files:
            path = base / name
            if (path.is_symlink() or name.startswith(".") or name.casefold() in PRIVATE_PATHS
                    or path.suffix.casefold() in PRIVATE_EXTENSIONS):
                raise ValueError("public package contains a private or unsupported path")
        for name in files:
            relative = (base / name).relative_to(root)
            if relative.parts[0] == "data" and not public_data(relative):
                raise ValueError("public package contains an unrecognized data output")
            if relative.parts[0] != "data" and relative.suffix in {".json", ".csv"} and relative != Path("og/index.json"):
                raise ValueError("public package contains data outside the designated output paths")
            if relative.parent.name in DEPTH_DIRS or relative == Path("data/financials.json"):
                try:
                    doc = json.loads((base / name).read_text(), object_pairs_hook=unique_fields)
                    if relative.stem == "financials":
                        if "attribution" not in doc or financials.check(doc):
                            raise ValueError("invalid financial statement")
                    else:
                        depth[relative.parent.name + "/" + relative.stem] = doc
                except (KeyError, ValueError, TypeError, OverflowError, IndexError, AttributeError) as exc:
                    raise ValueError("invalid public " + relative.stem + " payload") from exc
            if relative.parent == Path("data") and relative.stem in (*trader_cohorts.FILES, size_cohorts.NAME, size_cohorts.TRENDS, "payer-migration"):
                try:
                    doc = json.loads((base / name).read_text(), object_pairs_hook=unique_fields)
                    cohorts[relative.stem] = doc
                    if relative.stem == size_cohorts.NAME:
                        size_cohorts.check_public(doc)
                    elif relative.stem == size_cohorts.TRENDS:
                        size_cohorts.check_trends(doc)
                    elif relative.stem != "payer-migration":
                        trader_cohorts.check_public(relative.stem, doc)
                except (KeyError, ValueError, TypeError, OverflowError) as exc:
                    raise ValueError("invalid public trader cohort payload") from exc
            rels.append(str(relative))
    if depth or "data/execution_compare.json" in rels:
        try:
            execution_depth.check_documents(depth)
        except (KeyError, IndexError, ValueError, TypeError, OverflowError, AttributeError) as exc:
            raise ValueError("invalid public execution history") from exc
    if "payer-migration" in cohorts:
        try:
            payer_migration.check_public(cohorts["payer-migration"], cohorts[size_cohorts.NAME], cohorts[size_cohorts.TRENDS])
        except (KeyError, IndexError, ValueError, TypeError, OverflowError) as exc:
            raise ValueError("invalid public migration aggregate") from exc
    if confidential.screen(site, rels):
        raise ValueError("public package contains a confidential input")


if __name__ == "__main__":
    try:
        verify(sys.argv[1])
    except (OSError, ValueError) as exc:
        sys.exit(str(exc))
