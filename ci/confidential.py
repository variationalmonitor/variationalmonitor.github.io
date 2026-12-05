#!/usr/bin/env python3
"""What never leaves in the store's commit (ci/datastore.py commit-push) or the site's /store/ copy (ci/store_copy.py
pack): a clear file Variational's team gave the owner, and a key file (AGENTS.md rule 4; audit S04, 5 Dec 2026). Python
standard library only. It reads the provenance notes beside the sealed files (pipeline/supplied/<source>/*.json, which
are committed in clear and hold no value from the files) for their fingerprints, never the sealed files or the key.

By name, any case: a file named as a note records an original (`file`, its CSV without .xz, the explainers, the exported
zips and their members); a key file (*.key, which covers supplied.key); a path with a folder named `supplied`.
By content: a file whose SHA-256 a note records (the packed export, the CSV, an explainer, a zip); a file that is a
32-byte key written in hex and nothing else; a file (gzip, xz or plain) whose first line is a header carrying the
note's columns.

A refused file is named with its reason, never its content. The callers commit or copy everything else.
"""
import gzip
import hashlib
import json
import lzma
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
NOTES = os.path.join(os.path.dirname(HERE), "pipeline", "supplied")
KEY_TEXT = re.compile(rb"^\s*[0-9a-fA-F]{64}\s*$")
HEAD_BYTES = 4096
MIN_COLUMNS = 4          # a first line carrying this many of a note's columns (or all of them, if fewer) is its header


def fingerprints(notes=None):
    """(names, digests, columns) from every note under `notes` (default pipeline/supplied): lower-case file names,
    SHA-256 hex digests, and one list of column names per note."""
    names, digests, columns = set(), set(), []
    folder = notes or NOTES
    try:
        sources = sorted(os.listdir(folder))
    except OSError:
        return names, digests, columns
    for source in sources:
        path = os.path.join(folder, source)
        if not os.path.isdir(path):
            continue
        for name in sorted(os.listdir(path)):
            if not name.endswith(".json"):
                continue
            try:
                with open(os.path.join(path, name), encoding="utf-8") as fh:
                    note = json.load(fh)
            except (OSError, ValueError):
                continue
            if not isinstance(note, dict):
                continue
            files = [note.get("file")] + [x.get("file") for x in note.get("explainer") or [] if isinstance(x, dict)]
            files += [x.get(k) for x in note.get("parts") or [] if isinstance(x, dict) for k in ("zip", "member")]
            for f in files:
                if isinstance(f, str) and f:
                    names.add(os.path.basename(f).lower())
                    if f.lower().endswith(".xz"):
                        names.add(os.path.basename(f[:-3]).lower())
            hashes = [note.get("sha256"), note.get("csv_sha256")]
            hashes += [x.get("sha256") for x in note.get("explainer") or [] if isinstance(x, dict)]
            hashes += [x.get("zip_sha256") for x in note.get("parts") or [] if isinstance(x, dict)]
            digests.update(h.lower() for h in hashes if isinstance(h, str) and re.fullmatch(r"[0-9a-fA-F]{64}", h))
            cols = [c for c in note.get("columns") or [] if isinstance(c, str) and c]
            if cols:
                columns.append(cols)
    return names, digests, columns


def _head(path):
    """The first bytes of a file, opened through gzip or xz when it is one; b"" when it cannot be read."""
    try:
        with open(path, "rb") as fh:
            raw = fh.read(HEAD_BYTES)
        if raw.startswith(b"\x1f\x8b"):
            with gzip.open(path, "rb") as fh:
                return fh.read(HEAD_BYTES)
        if raw.startswith(b"\xfd7zXZ\x00"):
            with lzma.open(path, "rb") as fh:
                return fh.read(HEAD_BYTES)
        return raw
    except (OSError, EOFError, lzma.LZMAError):
        return b""


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _header_of(head, columns):
    line = head.split(b"\n", 1)[0].decode("utf-8", "replace").lstrip("﻿")
    fields = {f.strip().strip('"').strip().lower() for f in line.split(",")}
    return any(len(fields & {c.lower() for c in cols}) >= min(MIN_COLUMNS, len(cols)) for cols in columns)


def problem(root, rel, prints, digest=None):
    """Why the store file root/rel must not leave, or None. `prints` is fingerprints(); `digest` its SHA-256 when the
    caller has it already."""
    names, digests, columns = prints
    parts = rel.replace(os.sep, "/").split("/")
    base = parts[-1].lower()
    if base in names:
        return "named as an original file of the team's (a provenance note in pipeline/supplied)"
    if base.endswith(".key"):
        return "a key file's name"
    if any(p.lower() == "supplied" for p in parts[:-1]):
        return "under a folder named supplied"
    path = os.path.join(root, rel)
    try:
        size = os.path.getsize(path)
    except OSError:
        return None
    if size <= 256:
        try:
            with open(path, "rb") as fh:
                if KEY_TEXT.match(fh.read()):
                    return "its content is a 32-byte key written in hex"
        except OSError:
            pass
    if digests and (digest or _sha256(path)).lower() in digests:
        return "its content is a file of the team's (its SHA-256 is in a provenance note)"
    if columns and _header_of(_head(path), columns):
        return "its first line is the header of the team's export"
    return None


def screen(root, rels, notes=None, digests=None):
    """{rel: reason} for every path of rels (relative to root) that must not leave. `digests`: {rel: sha256} the
    caller has already computed."""
    prints = fingerprints(notes)
    out = {}
    for rel in rels:
        why = problem(root, rel, prints, (digests or {}).get(rel))
        if why:
            out[rel] = why
    return out
