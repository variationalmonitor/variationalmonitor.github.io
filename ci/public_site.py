#!/usr/bin/env python3
"""Refuse private archive paths and symlinks before publishing generated assets."""
import os
import re
import sys
from pathlib import Path

import confidential


PRIVATE_PATHS = frozenset({
    "store", "snapshots", "snapshots_seed", "capture", "exec", "books", "panel", "compare", "days", "onchain",
    "coingecko", "defillama", "docs", "polymarket", "telegram", "wayback", "reports.json", "housekeeping.json",
    "platform.jsonl", "listings_seen.json",
})
PRIVATE_EXTENSIONS = frozenset({".gz", ".bin", ".db", ".sqlite", ".sqlite3", ".jsonl", ".enc", ".key"})
DATA_FILES = frozenset("""
    accounts.json cohorts.json cohorts_traded.json collateral-depth.json concentration.json events.json
    execution_compare.json execution_venue.json financials.json fixed-basket-volume.json flow.json flows-daily.json
    funding_map.json index.html markets_latest.json markets_listed.json markets_scope.json meta.json oi_daily.json
    olp_chain.json olp_market.json omni-points-history.csv peers_oi.json pools_snapshot.json research.json
    revenue_accounts.json revenue_check.json rewards-daily.json rewards-depth.json rewards.json share.json
    share_levels.json spread_majors.json spreads_daily.json swap_pairs.json token.json tradfi.json treasury.json tvl.json
    var.json var_launch.json var_live.json var_trading.json var_treasury.json venues.json volume_daily.json
""".split())
DATA_PARTITIONS = {
    "day": re.compile(r"(?:index|\d{4}-\d{2}-\d{2})\.json"),
    "month": re.compile(r"(?:index|\d{4}-\d{2})\.json"),
    "market": re.compile(r"(?:index|[A-Za-z0-9_.-]+-(?:PERP|SWAP))\.json"),
    "market_cost": re.compile(r"(?:index|[A-Za-z0-9_.-]+-(?:PERP|SWAP))\.json"),
    "markets_scope": re.compile(r"(?:all|crypto|tradfi)\.(?:all|perp|swap)\.json"),
}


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
            rels.append(str(relative))
    if confidential.screen(site, rels):
        raise ValueError("public package contains a confidential input")


if __name__ == "__main__":
    try:
        verify(sys.argv[1])
    except (OSError, ValueError) as exc:
        sys.exit(str(exc))
