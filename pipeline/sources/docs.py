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
    try:
        start = next(i for i, line in enumerate(lines) if line.strip() == "# " + heading)
    except StopIteration:
        raise ValueError("docs: section %r not found" % heading)
    out = []
    for line in lines[start + 1:]:
        if line.startswith("# "):
            break
        out.append(line)
    return "\n".join(out)


_ALLOC = re.compile(r"^\*\s+(?P<label>[^\[\\]+?)\s*\\?\[(?P<pct>\d+(?:\.\d+)?)%\\?\]\s*:", re.M)
_CHECK = re.compile(r"^\*\s+\[(?P<mark>[xX ])\]\s+(?P<item>.+?)\s*$", re.M)


def allocation(text: str) -> list[dict]:
    """[{label, pct}] from the `$VAR` page: labels in sentence case, pct as a
    fraction of supply (0.32 for the printed 32%), summing to 1."""
    rows = []
    for m in _ALLOC.finditer(_section(text, "$VAR")):
        label = " ".join(m.group("label").split())
        label = label[:1].upper() + label[1:].lower()
        rows.append({"label": label, "pct": round(float(m.group("pct")) / 100, 4)})
    if not rows or abs(sum(r["pct"] for r in rows) - 1) > 1e-9:
        raise ValueError("docs: $VAR allocation does not sum to 100%%: %s" % rows)
    return rows


_WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6}
_GENESIS = re.compile(r"Genesis Distribution[^\n]*?(?P<pct>\d+)% of these tokens will be unlocked at TGE")
_RESERVE = re.compile(r"Ecosystem Reserve[^\n]*?at the Foundation's discretion")
_TEAM = re.compile(r"Team and Investors[^\n]*?locked for (?P<months>\d+) months after TGE, unlocking over a minimum of "
                   r"(?P<years>\w+) years")


def unlocks(text: str) -> dict:
    """What the `$VAR` page fixes about unlocks, read word for word: the share of the Genesis Distribution unlocked at
    TGE, that the Ecosystem Reserve is at the Foundation's discretion, and the Team and Investors lock (months after
    TGE) and the shortest unlock period (years). Fails when any sentence changes shape."""
    sec = _section(text, "$VAR")
    g, r, t = _GENESIS.search(sec), _RESERVE.search(sec), _TEAM.search(sec)
    if not (g and r and t) or t.group("years").lower() not in _WORDS:
        raise ValueError("docs: the $VAR unlock sentences changed shape")
    return {"genesis_unlocked": round(int(g.group("pct")) / 100, 4), "reserve": "discretionary",
            "team_lock_months": int(t.group("months")), "team_min_years": _WORDS[t.group("years").lower()]}


def roadmap(text: str) -> dict:
    """{'checked', 'total', 'open': [...]} counted over the roadmap checklist."""
    items = [(m.group("mark").lower() == "x", m.group("item")) for m in _CHECK.finditer(_section(text, "Roadmap"))]
    if not items:
        raise ValueError("docs: roadmap checklist not found")
    return {"checked": sum(1 for done, _ in items if done),
            "total": len(items),
            "open": [item for done, item in items if not done]}
