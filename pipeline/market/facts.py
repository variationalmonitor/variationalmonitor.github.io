"""What places a market, for its own page: `facts` in market/<TICKER>.json. Python standard library only.

  rank, of     its place by trailing 24-hour volume in the latest table (markets_latest.json), largest first; markets
               that print the same cent keep the table's order, which is the API's own volume (outputs.latest_json,
               audit B43), then ticker; `of` is the number of rows in that table
  share        its 24-hour volume over the table's total (Omni's own 24-hour volume), six decimals (a small market
               is not a zero)
  prev, next   the tickers ranked one above and one below it, null at either end
  removed      for a market not in the latest table: the last day it appears in the daily market data (flow.json's
               rule), or the day of its last half-hourly point when it never had a daily row; rank, of, share, prev
               and next are null then
  twin         the other instrument on the same underlying (config/pairs.json, the pairs swap_pairs.json carries),
               when that instrument has a market file of its own
"""


def _cents(v):
    return int(round((v or 0) * 100))


def order(rows):
    """The latest table's tickers by 24-hour volume, largest first; a tie at the cent keeps the table's own order (the
    API's volume at its precision, then ticker: outputs.latest_json writes the rows so)."""
    return [r["ticker"] for r in sorted(rows, key=lambda r: -_cents(r.get("vol24h")))]


def last_day(f):
    if f.get("dates"):
        return f["dates"][-1]
    ts = (f.get("intraday") or {}).get("ts") or []
    return ts[-1][:10] if ts else None


def facts(files, rows, pairs):
    """{ticker: facts} for every market file, from the latest table's rows and the reviewed pairs."""
    ranked = order(rows)
    at = {tk: i for i, tk in enumerate(ranked)}
    vol = {r["ticker"]: _cents(r.get("vol24h")) for r in rows}
    total = sum(vol.values())
    twin = {}
    for p in pairs:
        twin[p["perp"]], twin[p["swap"]] = p["swap"], p["perp"]
    out = {}
    for tk, f in files.items():
        i = at.get(tk)
        if i is None:
            fx = {"rank": None, "of": None, "share": None, "prev": None, "next": None, "removed": last_day(f)}
        else:
            fx = {"rank": i + 1, "of": len(ranked), "share": round(vol[tk] / float(total), 6) if total else None,
                  "prev": ranked[i - 1] if i else None, "next": ranked[i + 1] if i + 1 < len(ranked) else None, "removed": None}
        fx["twin"] = twin.get(tk) if twin.get(tk) in files else None
        out[tk] = fx
    return out
