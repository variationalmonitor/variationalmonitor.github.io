"""Variational docs (docs.variational.io/llms-full.txt): $VAR allocation and roadmap.

Store: `<store>/docs/llms-full.txt` (the file as served) and `<store>/docs/meta.json`
({fetched_at, url, sha256}). Parsing reads only the `# $VAR` and `# Roadmap`
sections and fails loudly if their shape changes; nothing is inferred.

Every distinct copy is also kept (since 30 Nov 2026), because llms-full.txt is
overwritten and the data branch's history is squashed weekly:
`<store>/docs/versions/<sha256>.txt.gz` (the bytes as served, gzipped) and one line
per copy in `<store>/docs/versions.jsonl`: {sha256, first_seen, bytes, source}.
`first_seen` is the fetch that first brought it; `source` is "fetch", or "store" for
the copy already in the store when keeping began, whose first_seen is that copy's
fetched_at (it was seen no later than that). Keeping a version never fails a fetch.
"""
from __future__ import annotations

import gzip
import hashlib
import html
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

URL = "https://docs.variational.io/llms-full.txt"
ROADMAP_PAGE = "https://docs.variational.io/getting-started/roadmap"
USER_AGENT = "Mozilla/5.0"


def _dir(store: Path) -> Path:
    return store / "docs"


def fetch(store: Path, timeout: int = 60) -> bool:
    """Download llms-full.txt into the store. False leaves the old copy."""
    try:
        req = Request(URL, headers={"User-Agent": USER_AGENT})
        with urlopen(req, timeout=timeout) as resp:
            body = resp.read(5_000_000)
        text = body.decode("utf-8")
    except (HTTPError, URLError, TimeoutError, OSError, ValueError):
        return False
    if "# Roadmap" not in text or "# $VAR" not in text:
        return False
    d = _dir(store)
    d.mkdir(parents=True, exist_ok=True)
    fetched_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:                                    # the copy about to be overwritten, if it was never kept
        held, held_meta = (d / "llms-full.txt").read_bytes(), json.loads((d / "meta.json").read_text(encoding="utf-8"))
        keep_version(store, held, held_meta["fetched_at"], "store")
    except Exception:
        pass
    tmp = d / "llms-full.txt.tmp"
    tmp.write_bytes(body)
    os.replace(tmp, d / "llms-full.txt")
    meta = {"fetched_at": fetched_at, "url": URL, "sha256": hashlib.sha256(body).hexdigest()}
    (d / "meta.json").write_text(json.dumps(meta, separators=(",", ":")), encoding="utf-8")
    try:
        keep_version(store, body, fetched_at, "fetch")
    except Exception:
        pass
    return True


def versions(store: Path) -> list[dict]:
    """The kept copies, oldest first: [{sha256, first_seen, bytes, source}]."""
    try:
        lines = (_dir(store) / "versions.jsonl").read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return []
    return [json.loads(line) for line in lines if line.strip()]


def keep_version(store: Path, body: bytes, seen_at: str, source: str) -> bool:
    """Keep `body` as docs/versions/<sha256>.txt.gz with one line in versions.jsonl, unless that copy is already
    kept. True when it was added."""
    sha = hashlib.sha256(body).hexdigest()
    if any(v.get("sha256") == sha for v in versions(store)):
        return False
    folder = _dir(store) / "versions"
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / (sha + ".txt.gz")
    tmp = folder / (sha + ".txt.gz.tmp")
    tmp.write_bytes(gzip.compress(body, compresslevel=9, mtime=0))
    os.replace(tmp, path)
    row = {"sha256": sha, "first_seen": seen_at, "bytes": len(body), "source": source}
    with open(_dir(store) / "versions.jsonl", "a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, separators=(",", ":")) + "\n")
    return True


def load_version(store: Path, sha256: str) -> bytes:
    """The bytes of one kept copy."""
    return gzip.decompress((_dir(store) / "versions" / (sha256 + ".txt.gz")).read_bytes())


def load(store: Path):
    """(text, meta) from the store, or (None, None)."""
    d = _dir(store)
    try:
        text = (d / "llms-full.txt").read_text(encoding="utf-8")
        meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return None, None
    return text, meta


def _section(text: str, heading: str) -> str:
    """Lines of the page that starts with `# <heading>`, up to the next page."""
    lines = text.split("\n")
    starts = [i for i, line in enumerate(lines) if line.strip() == "# " + heading]
    if not starts:
        raise ValueError("docs: section %r not found" % heading)
    if heading == "$VAR" and len(starts) != 1:
        raise ValueError("docs: ambiguous $VAR sections")
    start = starts[0]
    out = []
    for line in lines[start + 1:]:
        if line.startswith("# "):
            break
        out.append(line)
    return "\n".join(out)


_ALLOC = re.compile(r"^[*-][ \t]+(?P<label>[^\[\\\r\n]+?)[ \t]*\\?\[(?P<pct>\d{1,3}(?:\.\d{1,2})?)%\\?\][ \t]*:", re.M)
_CHECK = re.compile(r"^\*\s+\[(?P<mark>[xX ])\]\s+(?P<item>.+?)\s*$", re.M)


def allocation(text: str) -> list[dict]:
    """[{label, pct}] from the `$VAR` page: labels in sentence case, pct as a
    fraction of supply (0.32 for the printed 32%), summing to 1."""
    rows = []
    for m in _ALLOC.finditer(_section(text, "$VAR")):
        label = " ".join(m.group("label").split())
        label = label[:1].upper() + label[1:].lower()
        rows.append({"label": label, "pct": round(float(m.group("pct")) / 100, 4)})
    if len({r["label"] for r in rows}) != len(rows):
        raise ValueError("docs: duplicate $VAR allocation")
    if not rows or any(r["pct"] <= 0 for r in rows) or abs(sum(r["pct"] for r in rows) - 1) > 1e-9:
        raise ValueError("docs: $VAR allocation does not sum to 100%%: %s" % rows)
    return rows


# Fingerprint the entire reviewed $VAR section in llms-full.txt. Changes to
# the preamble or a paragraph after the bullets can override one of the terms.
# Refresh only after checking the named allocations, timing and exceptions
# against the official terms, and updating the corresponding chart.
_COMBINED_TERMS = "2eb6af15bd3d5303da296f1704bc915f9051bdd3d2d89a78c3b035e8e08dcd55"
_SPLIT_TERMS = "4d7b4978ab6d4f7b101f57f18a35e49522bfca5d88440d19b7be1dda9970ee35"
# 30 Dec: the Omni buyback paragraph and the link to the original X post
# changed. The supply, allocations, launch date and each unlock are identical.
_SPLIT_BUYBACK_TERMS = "5113738085d23d5b44915c3bfc1e3c4f95224a1bcb551fc753484b60a0edd2e5"


class UnknownUnlockTerms(ValueError):
    """Allocation is valid, but a release schedule cannot be read with confidence."""


def unlocks(text: str) -> dict:
    """Return only the schedule verified for this edition of the terms."""
    allocation(text)  # malformed amounts and duplicate labels remain hard errors
    block = " ".join(html.unescape(_section(text, "$VAR")).split())
    version = hashlib.sha256(block.encode("utf-8")).hexdigest()
    if version == _COMBINED_TERMS:
        return {"genesis_unlocked": 1.0, "reserve": "discretionary",
                "team_lock_months": 12, "team_min_years": 3}
    if version in (_SPLIT_TERMS, _SPLIT_BUYBACK_TERMS):
        return {"genesis_unlocked": 1.0, "reserve": "first_year_grants_excluding_liquidity_loans",
                "grant_min_months": 12, "team_lock_months": 12, "team_monthly_tranches": 24,
                "investor_lock_months": 12, "investor_daily_thirds_by_year": [2, 1]}
    raise UnknownUnlockTerms("docs: unrecognised $VAR unlock schedule")


def roadmap(text: str) -> dict:
    """{'checked', 'total', 'open': [...]} counted over the roadmap checklist."""
    items = [(m.group("mark").lower() == "x", m.group("item")) for m in _CHECK.finditer(_section(text, "Roadmap"))]
    if not items:
        raise ValueError("docs: roadmap checklist not found")
    return {"checked": sum(1 for done, _ in items if done),
            "total": len(items),
            "open": [item for done, item in items if not done]}
