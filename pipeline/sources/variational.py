"""Daily figures per market supplied by Variational's team: the rows behind its Markets dashboard. Stdlib only.

Variational's team gave the owner CSV copies of the queries behind its dashboards on 1 Dec 2026. One of them, Market
Detail, holds one row per market per UTC day from 24 Jan 2026. The file is not to be shared: it is never published in
clear. `main` holds it sealed, pipeline/supplied/variational/market_detail.csv.xz.enc (pipeline/supplied/seal.py:
the key is VM_SUPPLIED_KEY or the key file, never in the repository), with its provenance in market_detail.json beside
it (who supplied it and when, the original file names and SHA-256, the rows and dates used, no values). Nothing here
calls Variational or anything else. A missing or wrong key, or a file that is not the one the note describes, stops
the build with one line: there is no fallback to DefiLlama, which would restate history.

Reading (checked against our own exact days, 17 Oct to 29 Nov 2026; see the note). A row dated D is one reading of the
public Omni stats API taken about 5 to 15 minutes after 00:00 UTC of D+1: `volume_24h` is that reading's trailing 24
hours, `long_oi` and `short_oi_negative` (stored negative) its open interest, `slippage_median_bps` half the bid-ask
width at $100K, the median over the day. Tickers: a perpetual is bare (`BTC`), a swap keeps `-SWAP`; here they take
the store's names (`BTC-PERP`, `US100-SWAP`).

What is used, and what is not:
  * dates from FROM to UNTIL only. Our own days from 17 Oct 2026 are never restated, and the last date of each export
    (16 and 30 Nov 2026) is an intraday reading, wrong for its day.
  * volume, long and short open interest, and twice the median slippage as the $100K bid-ask (within the two-sided
    range of common.spread_bps, else none). Not used: `volume_cumulative` (a running sum from 24 Jan 2026, not the
    API counter), the funding columns (they match our own reading of the applied rate on 82% of perpetual days only;
    a swap's are blank), the slippage minimum and maximum, and the $1K and $1M sizes, which the file does not have.
  * until COMPLETE_FROM a day lacks rows for markets that were listed (24 Jan 2026 has 322 rows, our 22 Jan snapshot
    lists 491 markets; some markets have no row until 3 Apr 2026). The day totals still tie to DefiLlama's (volume
    median -0.08%, open interest within 1.5%), so the markets without a row hold almost nothing; but a market's first
    row dates its listing only when the row before it would have been there, from the day after COMPLETE_FROM.
"""
import csv
import hashlib
import io
import json
import lzma
import os
from decimal import Decimal

from supplied import seal

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
FOLDER = os.path.join(ROOT, "pipeline", "supplied", "variational")
FILE = "market_detail.csv.xz"          # sealed on disk as FILE + ".enc"
NOTE = "market_detail.json"
FROM = "2026-01-24"
UNTIL = "2026-10-16"
COMPLETE_FROM = "2026-04-03"       # from this day every listed market has a row every day (none missing after 2 Apr 2026)
SOURCE = "variational"             # the source's name in volume_daily.json and oi_daily.json
HEADER = ["date", "ticker", "volume_24h", "volume_cumulative", "long_oi", "short_oi_negative", "gross_oi", "skew_percent",
          "long_short_ratio", "oi_turnover", "funding_rate_annual_pct", "funding_short_rate_annual_pct", "slippage_min_bps",
          "slippage_median_bps", "slippage_max_bps"]
# funding marks the classifier reads (classify.by_rule), in the file's percent
MARKS_PCT = {"floor": Decimal("10.95"), "zero": Decimal("0"), "preipo": Decimal("5.475")}


def store_ticker(t):
    """The store's name for a ticker of the file: `BTC` -> `BTC-PERP`, `US100-SWAP` unchanged."""
    return t if t.endswith("-SWAP") else t + "-PERP"


def _num(s, what, where):
    try:
        return Decimal(s)
    except Exception:
        raise ValueError("market detail: %s %r at %s is not a number" % (what, s, where))


def parse(raw, until=UNTIL, frm=FROM, never=()):
    """{date: {store ticker: row}} from the CSV's bytes, dates frm..until (never: dates left out whatever their range).

    row: {"vol24h", "oi_long", "oi_short"} as decimal strings (oi_short positive), "slip_med" (float or None) and
    "funding_pct" (string, "" when blank; the classifier's marks only). Raises ValueError on anything unexpected.
    """
    reader = csv.reader(io.StringIO(raw.decode("utf-8-sig")))
    head = next(reader, None)
    if head != HEADER:
        raise ValueError("market detail: header %r, expected %r" % (head, HEADER))
    out, seen = {}, set()
    for n, r in enumerate(reader, start=2):
        if not r:
            continue
        if len(r) != len(HEADER):
            raise ValueError("market detail: line %d has %d fields" % (n, len(r)))
        d, t = r[0], r[1]
        if len(d) != 10 or d[4] != "-" or d[7] != "-" or not t or not t.replace("-", "").replace("_", "").replace(".", "").isalnum():
            raise ValueError("market detail: line %d: date %r, ticker %r" % (n, d, t))
        if (d, t) in seen:
            raise ValueError("market detail: %s %s twice" % (d, t))
        seen.add((d, t))
        if d < frm or d > until or d in never:
            continue
        where = "%s %s" % (d, t)
        vol, lg, sh = _num(r[2], "volume_24h", where), _num(r[4], "long_oi", where), _num(r[5], "short_oi_negative", where)
        if vol < 0 or lg < 0 or sh > 0:
            raise ValueError("market detail: %s: volume %s, long %s, short %s (short is stored negative)" % (where, vol, lg, sh))
        slip = float(_num(r[13], "slippage_median_bps", where)) if r[13] != "" else None
        out.setdefault(d, {})[store_ticker(t)] = {"vol24h": r[2], "oi_long": r[4], "oi_short": str(-sh),
                                                  "slip_med": slip, "funding_pct": r[10]}
    return out


def load(folder=FOLDER, until=UNTIL, log=print, key=None):
    """(days, note): the rows used, {date: {store ticker: row}}, and the provenance note. The sealed file is opened with
    `key` or seal.load_key(); it must be the one the note describes (same SHA-256); the note's `never` dates are left
    out. Raises ValueError (seal.KeyError_ for the key) when anything is missing or wrong: the build stops."""
    path, note_path = os.path.join(folder, FILE + ".enc"), os.path.join(folder, NOTE)
    if not os.path.exists(path) or not os.path.exists(note_path):
        raise ValueError("market detail: %s or %s is missing from %s" % (FILE + ".enc", NOTE, folder))
    with open(note_path, encoding="utf-8") as fh:
        note = json.load(fh)
    packed = seal.open_file(path, key)
    if hashlib.sha256(packed).hexdigest() != note["sha256"]:
        raise ValueError("market detail: %s is not the file %s describes (SHA-256 differs)" % (FILE, NOTE))
    raw = lzma.decompress(packed)
    if hashlib.sha256(raw).hexdigest() != note["csv_sha256"]:
        raise ValueError("market detail: the CSV inside %s is not the one %s describes" % (FILE, NOTE))
    use = note["use"]
    days = parse(raw, until=min(until, use["until"]), frm=use["from"], never=set(use.get("never", [])))
    return days, note


def cents(x):
    """A decimal string to integer cents, half-even, as market/common.cents does."""
    from decimal import ROUND_HALF_EVEN
    return int((Decimal(str(x)) * 100).quantize(Decimal(1), rounding=ROUND_HALF_EVEN))


def day_totals(days):
    """{date: (volume cents, long cents, short cents)}: each day's rows summed, as the history uses them."""
    out = {}
    for d, rows in days.items():
        out[d] = (sum(cents(r["vol24h"]) for r in rows.values()), sum(cents(r["oi_long"]) for r in rows.values()),
                  sum(cents(r["oi_short"]) for r in rows.values()))
    return out


def marks(days):
    """{store ticker: [mark]}: the funding marks of classify.by_rule each market printed on a day of the file."""
    out = {}
    for rows in days.values():
        for t, r in rows.items():
            if r["funding_pct"] == "":
                continue
            v = Decimal(r["funding_pct"])
            for k, want in MARKS_PCT.items():
                if v == want:
                    out.setdefault(t, set()).add(k)
    return {t: sorted(v) for t, v in out.items()}


def first_rows(days):
    """{store ticker: the date of its first row} over the rows used."""
    out = {}
    for d in sorted(days):
        for t in days[d]:
            out.setdefault(t, d)
    return out


def listing_evidence(days):
    """{store ticker: {date, evidence, source}} for markets whose first row dates their listing: the first row falls
    after COMPLETE_FROM, so the day before it is complete and the market had no row then. A reading of the Omni API
    like our own snapshots, so the evidence is `snapshot` (listings.py)."""
    return {t: {"date": d, "evidence": "snapshot", "source": "%s, first row %s" % (FILE, d)}
            for t, d in first_rows(days).items() if d > COMPLETE_FROM}


if __name__ == "__main__":
    # python3 -I pipeline/sources/variational.py      summary of the rows used
    days, note = load()
    if not days:
        raise SystemExit("no supplied market detail in %s" % FOLDER)
    tot = day_totals(days)
    print("%d days %s to %s, %d rows, %d markets; volume $%.2fB"
          % (len(days), min(days), max(days), sum(len(v) for v in days.values()), len(first_rows(days)),
             sum(v[0] for v in tot.values()) / 1e11))
