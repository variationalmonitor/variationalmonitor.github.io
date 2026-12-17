"""share.json: Omni against the large exchanges and the perp DEXs (the Market Share page).

Every figure is Omni's divided by the named venue's, never a share of a total market.

Omni's figures are always the site's own: volume_daily.json, oi_daily.json, peers_oi.json and, for the latest hourly
reading, the Omni API snapshot of the same half hour (the snapshot markets_latest.json is built from at that hour).
The other venues' come from CoinGecko (sources/coingecko.py; the owner's decision of 30 Nov 2026) and, for the perp
DEXs' open interest history, from DefiLlama through peers_oi.json.

  latest      the newest CoinGecko reading that has a BTC price and an Omni snapshot at most PAIR_MIN minutes before
              it: every venue's trailing 24-hour volume and open interest in USD (BTC figures times the reading's BTC
              price), Omni's from that snapshot (the API's 24-hour volume; open interest one-sided, long plus short),
              and Omni's as a fraction of each; `tiles` repeats the four the page leads with.
  volume_7d   per charted venue and UTC day: Omni's volume over the seven days to that day divided by the venue's
              over the same days. Omni's days must be daily figures (Omni API or DefiLlama, not a two-week average)
              and the venue's must all be known.
  oi          per charted venue and UTC day. Exchanges: Omni's one-sided open interest at the end of the day
              (oi_daily) divided by the venue's from the reading taken in the first hour of the next day. When an
              intraday observation covers more exchanges, use that pair instead. Intraday readings are from after
              the midnight window, paired with a same-day Omni snapshot. `oi_exchange_intraday` names both timestamps.
              Perp DEXs: peers_oi's Omni over peers_oi's venue.

Ratios are written to four decimals; a venue smaller than Omni gives a ratio above 1.

share_levels.json, built here beside it for the drill-down panel and four-venue views: the figures each ratio divides,
per UTC day, in USD, with the ratio itself.
  volume_7d    dates (share.json's), omni (Omni's volume over the seven days to the day), venues [{key, name, values
               (the venue's over the same days), pct (share.json's volume_7d ratio)}] for every charted venue
  oi_exchange  dates, omni (one-sided open interest from oi_daily or the paired same-day snapshot), venues
               [{key, name, values (the CoinGecko reading's open interest in USD), pct (share.json's oi ratio)}]
  oi_dex       the same for the perp DEXs from peers_oi (Omni's and the venue's, DefiLlama)
  peers        dates (peers_oi's), omni (peers_oi's Omni), venues [{key, name, values, pct}] for every venue of
               peers_oi, pct Omni's open interest over the venue's
Each figure is null where its ratio is.
"""
import json
import os
from bisect import bisect_right
from datetime import datetime, timedelta

from .common import CONFIG, STORE, cents
from sources import coingecko

PAIR_MIN = 40                   # a reading pairs with the newest Omni snapshot at most this many minutes before it
DAY_END_WINDOW_MIN = 60         # the reading for a day's end is taken in this many minutes after 00:00 UTC
OMNI_SRC_DAILY = (0, 3)         # volume_daily src codes that are daily figures: omni, variational
KIND_LABEL = {"exchange": "Exchange", "dex": "DEX"}


def config():
    with open(os.path.join(CONFIG, "share.json"), encoding="utf-8") as fh:
        return json.load(fh)


def ratio(num, den):
    return None if num is None or not den else round(num / den, 4)


def usd(x):
    return None if x is None else round(x, 2)


def iso(t):
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def day(t):
    return t.strftime("%Y-%m-%d")


def chart_ids(cfg):
    return sorted({i for v in cfg["venues"] if v.get("chart") for i in v["cg"]})


def fetch(store=STORE, offline=False, log=print):
    """The publish job reads current venues and refreshes daily volume, retrying missing closes."""
    if offline:
        return
    cfg = config()
    deadline = coingecko._clock() + coingecko.BUDGET_S
    # an outside source never stops the build: whatever goes wrong here leaves the store's last copies in place
    try:
        coingecko.take_reading(store, deadline=deadline, log=log)
    except Exception as e:      # noqa: BLE001
        log("  coingecko venues reading not taken (%s: %s)" % (type(e).__name__, e))
    try:
        coingecko.refresh_volumes(store, chart_ids(cfg), deadline=deadline, log=log)
    except Exception as e:      # noqa: BLE001
        log("  coingecko daily volume not refreshed (%s: %s)" % (type(e).__name__, e))


def omni_at(ref):
    """Omni's trailing 24-hour volume and one-sided open interest in one raw snapshot, in USD to the cent."""
    snap = ref.load()
    vol = cents(snap["platform"]["volume_24h"])
    oi = sum((cents(l["oi_long"]) or 0) + (cents(l["oi_short"]) or 0) for l in snap["listings"])
    return vol / 100.0, oi / 100.0


def pair(readings, refs):
    """The newest reading with a BTC price and an Omni snapshot at most PAIR_MIN minutes before it: (reading, ref)."""
    for rd in reversed(readings):
        if not rd["btc_usd"]:
            continue
        ref = None
        for r in reversed(refs):
            if r.t <= rd["fetched_at"]:
                ref = r
                break
        if ref is not None and rd["fetched_at"] - ref.t <= timedelta(minutes=PAIR_MIN):
            return rd, ref
    return None, None


def latest_block(cfg, reading, ref):
    o_vol, o_oi = omni_at(ref)
    px = reading["btc_usd"]
    rows = [{"key": "omni", "name": "Omni", "kind": KIND_LABEL["dex"], "omni": True,
             "volume_24h": usd(o_vol), "oi": usd(o_oi), "vol_pct": None, "oi_pct": None}]
    missing = []
    for v in cfg["venues"]:
        vb = coingecko.venue_btc(reading, v["cg"], "trade_volume_24h_btc")
        ob = coingecko.venue_btc(reading, v["cg"], "open_interest_btc")
        if vb is None or ob is None:
            missing.append(v["name"])
            continue
        vu, ou = usd(vb * px), usd(ob * px)
        rows.append({"key": v["key"], "name": v["name"], "kind": KIND_LABEL[v["kind"]], "omni": False,
                     "volume_24h": vu, "oi": ou, "vol_pct": ratio(usd(o_vol), vu), "oi_pct": ratio(usd(o_oi), ou)})
    rows.sort(key=lambda r: (-(r["volume_24h"] or 0), r["name"]))
    by = {r["key"]: r for r in rows}
    tiles = {"vol_hyperliquid": (by.get("hyperliquid") or {}).get("vol_pct"),
             "vol_binance": (by.get("binance") or {}).get("vol_pct"),
             "oi_hyperliquid": (by.get("hyperliquid") or {}).get("oi_pct"),
             "oi_binance": (by.get("binance") or {}).get("oi_pct")}
    return {"at": iso(reading["fetched_at"]), "omni_at": iso(ref.t), "btc_usd": px, "rows": rows, "tiles": tiles}, missing


def weekly_change(cfg, readings, refs, current, ref):
    """Prefer an exact weekly match, then the nearest complete pair within an hour."""
    target = ref.t - timedelta(days=7)
    wanted = datetime.strptime(current["at"], "%Y-%m-%dT%H:%M:%SZ") - timedelta(days=7)
    window = timedelta(hours=1)
    candidates = []
    for rd in readings:
        if abs(rd["fetched_at"] - wanted) > window:
            continue
        reading, prior_ref = pair([rd], refs)
        if reading and abs(prior_ref.t - target) <= window:
            candidates.append((reading, prior_ref))
    def distance(item):
        rd, snap = item
        return abs(snap.t - target), abs(rd["fetched_at"] - wanted), snap.t
    if candidates:
        reading, prior_ref = min(candidates, key=distance)
        prior, _ = latest_block(cfg, reading, prior_ref)
        now, then = ({row["key"]: row for row in block["rows"]} for block in (current, prior))
        changes = {}
        for key in current["tiles"]:
            metric, venue = key.split("_", 1)
            field = "volume_24h" if metric == "vol" else "oi"
            # Subtract before rounding. Missing observations never count as zero.
            def level(rows):
                denominator = rows.get(venue, {}).get(field)
                return rows["omni"][field] / denominator if denominator else None
            a, b = level(now), level(then)
            changes[key] = round(a - b, 10) if a is not None and b is not None else None
        return {"at": prior["at"], "omni_at": prior["omni_at"], "delta": changes}
    return None


def window_sums(omni_days, venue_days, days):
    """{day: (Omni's sum, the venue's sum)} over the seven days to each day; every day of both must be known."""
    out = {}
    for d in days:
        win = [day(datetime.strptime(d, "%Y-%m-%d") - timedelta(days=k)) for k in range(7)]
        if all(w in omni_days for w in win) and all(w in venue_days for w in win):
            out[d] = (sum(omni_days[w] for w in win), sum(venue_days[w] for w in win))
    return out


def volume_7d(omni_days, venue_days, days):
    """{day: ratio} over the seven days to each day; every day of both must be known."""
    return {d: ratio(o, v) for d, (o, v) in window_sums(omni_days, venue_days, days).items()}


def day_end_readings(readings):
    """{UTC day: reading} for the reading that closes each day: the first with a BTC price in the hour after 00:00."""
    out = {}
    for rd in readings:
        if not rd["btc_usd"]:
            continue
        t = rd["fetched_at"]
        boundary = t.replace(hour=0, minute=0, second=0)
        if t - boundary < timedelta(minutes=DAY_END_WINDOW_MIN):
            d = day(boundary - timedelta(days=1))
            out.setdefault(d, rd)
    return out


def exchange_oi_pairs(venues, readings, refs, oi_at, ends):
    """Use the widest exchange coverage, preferring the close on a tie, then the latest same-day pair."""
    pairs = {v["key"]: {} for v in venues}
    intraday = {}

    def venue_levels(rd):
        levels = {}
        for v in venues:
            amount = coingecko.venue_btc(rd, v["cg"], "open_interest_btc")
            if amount:
                levels[v["key"]] = usd(amount * rd["btc_usd"])
        return levels

    coverage = {}
    for d in ends.keys() & oi_at.keys():
        levels = venue_levels(ends[d])
        coverage[d] = len(levels)
        for key, level in levels.items():
            pairs[key][d] = (oi_at[d], level)

    selected = {}
    ref_times = [ref.t for ref in refs]
    for rd in reversed(readings):
        at = rd["fetched_at"]
        d = day(at)
        seen = coverage.get(d, 0)
        if seen == len(venues) or at.hour == 0 or not rd["btc_usd"]:
            continue
        i = bisect_right(ref_times, at) - 1
        if i < 0 or day(ref_times[i]) != d or at - ref_times[i] > timedelta(minutes=PAIR_MIN):
            continue
        levels = venue_levels(rd)
        if len(levels) <= seen:
            continue
        coverage[d] = len(levels)
        selected[d] = (at, refs[i], levels)

    for d, (at, ref, levels) in selected.items():
        _, omni = omni_at(ref)
        ref.drop()
        for values in pairs.values():
            values.pop(d, None)
        for key, level in levels.items():
            pairs[key][d] = (omni, level)
        intraday[d] = {"at": iso(at), "omni_at": iso(ref.t)}
    return pairs, intraday


def build(volume, oi, peers, refs, store=STORE, log=print):
    cfg = config()
    venues = cfg["venues"]
    charted = [v for v in venues if v.get("chart")]
    readings = coingecko.load_readings(store)
    cache = coingecko.load_volumes(store)

    reading, ref = pair(readings, refs)
    latest, missing = (latest_block(cfg, reading, ref) if reading else (None, []))

    # Omni's daily volume, daily figures only
    omni_vol = {d: t for d, t, s in zip(volume["dates"], volume["total"], volume["src"]) if t is not None and s in OMNI_SRC_DAILY}
    oi_at = {d: t for d, t in zip(oi["dates"], oi["total"]) if t is not None}
    peer_at = {v["name"]: dict(zip(peers["dates"], v["values"])) for v in peers["venues"]}
    peer_omni = dict(zip(peers["dates"], peers["variational"]))
    ends = day_end_readings(readings)
    exchange_pairs, intraday = exchange_oi_pairs(
        [v for v in charted if v["kind"] == "exchange"], readings, refs, oi_at, ends)

    series_v, series_o = {}, {}
    # the figures behind each ratio, for share_levels.json: {key: {day: (Omni's, the venue's)}}
    pairs_v, pairs_o = {}, {}
    cal = set()
    for v in charted:
        vd = coingecko.venue_daily_usd(cache, v["cg"])
        pairs_v[v["key"]] = window_sums(omni_vol, vd, sorted(set(omni_vol) & set(vd)))
        series_v[v["key"]] = {d: ratio(a, b) for d, (a, b) in pairs_v[v["key"]].items()}
        if v["kind"] == "exchange":
            po = exchange_pairs[v["key"]]
        else:
            pv = peer_at.get(v.get("defillama"), {})
            po = {d: (peer_omni.get(d), x) for d, x in pv.items() if x and peer_omni.get(d) is not None}
        o = {d: ratio(a, b) for d, (a, b) in po.items()}
        series_o[v["key"]] = o
        pairs_o[v["key"]] = po
        cal |= set(series_v[v["key"]]) | set(o)

    dates = []
    if cal:
        a, z = datetime.strptime(min(cal), "%Y-%m-%d"), datetime.strptime(max(cal), "%Y-%m-%d")
        dates = [day(a + timedelta(days=k)) for k in range((z - a).days + 1)]
    as_of = latest["at"] if latest else (iso(max(r["fetched_at"] for r in readings)) if readings else peers["as_of"])
    vol_fetched = [(cache["venues"].get(i) or {}).get("fetched_at") for i in chart_ids(cfg)]
    out = {
        "as_of": as_of,
        "sources": {"coingecko": latest["at"] if latest else None, "omni": latest["omni_at"] if latest else None,
                    "coingecko_volume": min(vol_fetched) if all(vol_fetched) else None, "defillama": peers["as_of"]},
        "venues": [{"key": v["key"], "name": v["name"], "kind": KIND_LABEL[v["kind"]], "chart": bool(v.get("chart"))} for v in venues],
        "latest": latest,
        "week_ago": weekly_change(cfg, readings, refs, latest, ref) if latest else None,
        "dates": dates,
        "volume_7d": {v["key"]: [series_v[v["key"]].get(d) for d in dates] for v in charted},
        "oi": {v["key"]: [series_o[v["key"]].get(d) for d in dates] for v in charted},
        "oi_exchange_intraday": intraday,
    }
    notes = {"readings": len(readings), "day_ends": sorted(ends), "missing": missing,
             "reading": iso(reading["fetched_at"]) if reading else None, "snapshot": iso(ref.t) if ref else None}
    notes["levels"] = levels_json(as_of, dates, charted, pairs_v, series_v, pairs_o, series_o, peers)
    return out, notes


def fixed_basket_volume(levels):
    """Seven-day USD volume in cents, only where Omni and all three peers have the same window."""
    peers = ("hyperliquid", "aster", "lighter")
    volume = levels["volume_7d"]
    by_venue = {v["key"]: v["values"] for v in volume["venues"]}
    rows = []
    for i, day_stamp in enumerate(volume["dates"]):
        values = [volume["omni"][i]] + [by_venue[venue][i] for venue in peers]
        if any(value is None for value in values):
            rows.append([day_stamp, None, None])
            continue
        amounts = [cents(value) for value in values]
        if min(amounts) < 0:
            raise ValueError("negative four-venue volume on " + day_stamp)
        total = sum(amounts)
        rows.append([day_stamp, amounts[0] if total else None, total or None])
    return {"as_of": levels["as_of"], "venueNames": ["Omni", "Hyperliquid", "Aster", "Lighter"], "rows": rows}


def levels_json(as_of, dates, charted, pairs_v, series_v, pairs_o, series_o, peers):
    """share_levels.json (see the module's note) from the pairs build() divided."""
    def block(venues, pairs, series):
        omni = {}
        for v in venues:
            for d, (a, _) in pairs[v["key"]].items():
                if series[v["key"]].get(d) is not None and a is not None:
                    omni.setdefault(d, usd(a))
        return {"dates": dates, "omni": [omni.get(d) for d in dates],
                "venues": [{"key": v["key"], "name": v["name"],
                            "values": [usd(pairs[v["key"]][d][1]) if series[v["key"]].get(d) is not None and d in pairs[v["key"]] else None for d in dates],
                            "pct": [series[v["key"]].get(d) for d in dates]} for v in venues]}
    exch = [v for v in charted if v["kind"] == "exchange"]
    dex = [v for v in charted if v["kind"] != "exchange"]
    pom = peers["variational"]
    return {
        "as_of": as_of,
        "volume_7d": block(charted, pairs_v, series_v),
        "oi_exchange": block(exch, pairs_o, series_o),
        "oi_dex": block(dex, pairs_o, series_o),
        "peers": {"dates": peers["dates"], "omni": pom,
                  "venues": [{"key": str(p["name"]).lower(), "name": p["name"], "values": p["values"],
                              "pct": [ratio(a, b) if a is not None and b else None for a, b in zip(pom, p["values"])]} for p in peers["venues"]]},
    }
