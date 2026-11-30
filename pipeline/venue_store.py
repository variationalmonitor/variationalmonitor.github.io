"""Daily files of the other venues' readings on the data branch, and the exact encoding of their book levels.
Python standard library only.

    <store>/books/YYYY-MM-DD.jsonl.gz    the venue books of every reading (pipeline/capture_hl.py)
    <store>/panel/YYYY-MM-DD.jsonl.gz    each venue's per-market panel at every reading (pipeline/capture_panel.py)

A day file is one gzip member per reading, each one JSON line, in the UTC day of the snapshot's stamp;
`gzip.open(path, "rt")` reads the members in order as plain JSON lines. A line is added by writing the old file plus
the new member to a temporary file and renaming it over the old one, so a file on disk is always whole.

Book levels (books/)
  A book is {"time": ms, "pe": p, "se": s, "bids": side, "asks": side}, a side [price steps, sizes], both lists
  of integers. Prices are in units of 10^-p: the first step is the best price, and each next price is the one
  before plus the next step (bid steps are negative). Sizes are in units of 10^-s. It is exact: `decode_book`
  gives back every level's price and size as the same decimal values
  (a trailing zero may differ: "0.1" can come back as "0.10"), so a later walk of the book costs the same to the
  last bit. Levels are best first, as the venue sent them.
"""
import gzip
import json
import os
from decimal import Decimal

BOOKS = "books"
PANEL = "panel"


def day_file(store, folder, snap):
    """The day file of a snapshot stamp ("20261130T0430Z")."""
    return os.path.join(store, folder, "%s-%s-%s.jsonl.gz" % (snap[:4], snap[4:6], snap[6:8]))


def append_line(path, doc):
    """Add one JSON line to a day file as its own gzip member; the file is replaced whole, never left half-written.
    Returns the bytes this line added."""
    member = gzip.compress((json.dumps(doc, separators=(",", ":")) + "\n").encode("utf-8"), compresslevel=9, mtime=0)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    old = b""
    if os.path.exists(path):
        with open(path, "rb") as handle:
            old = handle.read()
    tmp = path + ".tmp"
    with open(tmp, "wb") as handle:
        handle.write(old + member)
    os.replace(tmp, path)
    return len(member)


def read_lines(path):
    """Every line of a day file, parsed; [] when there is none."""
    if not os.path.exists(path):
        return []
    with gzip.open(path, "rt", encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def _decimals(text):
    exponent = Decimal(text).as_tuple().exponent
    if not isinstance(exponent, int):
        raise ValueError("not a finite number: %r" % (text,))
    return max(0, -exponent)


def _ints(texts, scale):
    out = []
    for text in texts:
        value = Decimal(text).scaleb(scale)
        if value != value.to_integral_value():
            raise ValueError("%r is not exact at %d decimals" % (text, scale))
        out.append(int(value))
    return out


def _side(levels, pe, se):
    prices = _ints([level["px"] for level in levels], pe)
    return [prices[:1] + [b - a for a, b in zip(prices, prices[1:])], _ints([level["sz"] for level in levels], se)]


def cut(levels, depth_usd):
    """The best levels of one side up to and including the one where the notional (price x size) summed from the
    best reaches depth_usd: what an order of that size would take, and nothing past it."""
    kept, total = [], 0.0
    for level in levels:
        kept.append(level)
        total += float(level["px"]) * float(level["sz"])
        if total >= depth_usd:
            break
    return kept


def encode_book(book, depth_usd=None):
    """One book ({"time", "levels": [bids, asks]}, levels {"px", "sz", ...} best first) in the exact form above.
    With depth_usd each side is cut there (cut) and "levels" gives how many levels each side had before the cut."""
    bids, asks = book["levels"]
    if depth_usd is not None:
        shown = [len(bids), len(asks)]
        bids, asks = cut(bids, depth_usd), cut(asks, depth_usd)
    every = bids + asks
    pe = max([_decimals(level["px"]) for level in every] or [0])
    se = max([_decimals(level["sz"]) for level in every] or [0])
    out = {"time": int(book["time"]), "pe": pe, "se": se,
           "bids": _side(bids, pe, se), "asks": _side(asks, pe, se)}
    if depth_usd is not None:
        out["levels"] = shown
    return out


def _decode_side(side, pe, se):
    levels, price = [], 0
    for step, size in zip(side[0], side[1]):
        price += step
        levels.append({"px": format(Decimal(price).scaleb(-pe), "f"), "sz": format(Decimal(size).scaleb(-se), "f")})
    return levels


def decode_book(enc):
    """The book back in the shape pipeline/sources/hyperliquid.py walks: {"time", "levels": [bids, asks]}."""
    return {"time": enc["time"], "levels": [_decode_side(enc["bids"], enc["pe"], enc["se"]),
                                            _decode_side(enc["asks"], enc["pe"], enc["se"])]}
