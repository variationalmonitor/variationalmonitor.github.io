"""Re-verify every invariant on the written files. Used by `build_market.py --check`.

Reads only `site/data/` (plus the newest raw snapshot and the store for cross-ties) and returns a
list of failures. Money comparisons are done in integer cents.
"""
import os
import re
from datetime import date, datetime, timedelta
from decimal import Decimal

from . import classify, history, intraday, listings, outputs, store
from sources import defillama, variational
from .common import (OUT, CONFIG, STORE, GROUPS, CLASSES, TOP, TRADFI_CLASSES, TRADFI_GROUPS, RANGES, span_of, MAX_SPREAD_BPS,
                     SIZES, SIZE_FIELD, cents, exact, median, read_json, spread_bps)

FILES = ["meta.json", "events.json", "volume_daily.json", "oi_daily.json", "peers_oi.json",
         "markets_latest.json", "markets_listed.json", "market/index.json",
         "swap_pairs.json", "olp_market.json", "tradfi.json", "concentration.json", "spread_majors.json",
         "markets_scope.json", "share.json", "share_levels.json", "funding_map.json"]
TIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
ROW_KEYS = ["ticker", "name", "type", "group", "cls", "vol24h", "oi_long", "oi_short", "oi", "funding_ann",
            "fin_long_ann", "fin_short_ann", "ba1k_bps", "ba100k_bps", "ba1m_bps", "quote_at",
            "turnover", "long_share", "listed", "slip1k_bps", "slip100k_bps", "slip1m_bps", "ls_ratio"]
INTRADAY_KEYS = ["ts", "vol24h", "oi", "oi_long", "oi_short", "ls_ratio", "funding_ann", "fin_long_ann",
                 "fin_short_ann", "slip1k_bps", "slip100k_bps", "slip1m_bps"]
TS = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$")
MARKET_SERIES = ["vol24h", "oi", "oi_long", "oi_short", "funding_ann", "fin_long_ann", "fin_short_ann",
                 "ba1k_bps", "ba100k_bps", "ba1m_bps", "turnover", "long_share",
                 "slip1k_bps", "slip100k_bps", "slip1m_bps", "ls_ratio"]


def slip_ok(slip_, ba_):
    """One-way slippage is half the full bid-ask: same nulls, and equal within the two roundings."""
    return (slip_ is None) == (ba_ is None) and (slip_ is None or abs(slip_ - ba_ / 2.0) <= 0.0101)


def ratio_ok(got, num, den):
    """A written 4-decimal ratio against its parts: null exactly when the denominator is zero."""
    if den <= 0:
        return got is None
    return got is not None and abs(got - num / float(den)) <= 6e-5


def ratios_ok(got, vol, long_, short):
    """turnover, long_share and ls_ratio (got: the three written) against the source figures they are divided from, at
    the source's precision (audit B43): the builder's own functions, so null where it is null, then four decimals."""
    want = (outputs.turnover(vol, long_, short), outputs.long_share(long_, short), outputs.ls_ratio(long_, short))
    return all((g is None) == (w is None) and (w is None or abs(g - w) <= 6e-5) for g, w in zip(got, want)), want


def has_history(f):
    """A market file holds at least one daily date, or at least one intraday point: a listing on its first
    UTC day has no sealed day yet."""
    it = f.get("intraday")
    return len(f["dates"]) > 0 or (isinstance(it, dict) and isinstance(it.get("ts"), list) and len(it["ts"]) > 0)


def c(x):
    """Cents of a written figure. A null where a figure is required counts as 0 here; the null
    itself is reported by the field's own check."""
    return 0 if x is None else int(round(x * 100))


def scope_files(files, members):
    """Use the same accounting groups for listed counts, concentration and intraday OI.

    An unresolved listing keeps its public label, but its volume still enters the
    aggregate under other_crypto. Include removed listings on their historical dates.
    """
    return [f for f in files if f["dates"] and classify.sum_group(f["group"]) in members]


def check_market_close(k, volume, scopes, raw_days, classifier, first_tf):
    """Independently reconstruct closing-volume evidence from sealed days, without the builder's allocation."""
    expected = {}
    at = {d: i for i, d in enumerate(volume["dates"])}
    for ds, raw in raw_days.items():
        if not first_tf or ds < first_tf or ds not in at:
            continue
        p, listings = raw.get("platform") or {}, raw.get("listings")
        end = (date.fromisoformat(ds) + timedelta(days=1)).isoformat() + "T00:00:00Z"
        if (raw.get("date") != ds or raw.get("approx") is not False or raw.get("boundary") != end
                or raw.get("offset_minutes") != 0 or p.get("vol_method") != "cumulative_diff"
                or not isinstance(listings, dict) or not listings or type(p.get("markets")) is not int
                or p["markets"] != len(listings)):
            continue
        try:
            amounts = [p["volume_24h_close"], p["volume_utc_day"]] + [row["vol24h"] for row in listings.values()]
            if any(type(x) not in (str, int, float) for x in amounts):
                continue
            values = [Decimal(str(x)) for x in amounts]
            if any(not x.is_finite() or x < 0 for x in values):
                continue
            close, total, *listing_volumes = values
            weights = sum(cents(x) for x in listing_volumes)
            # The existing split was dropped, for a shortfall rather than an overcount.
            if not weights or cents(total) * 100 <= weights * (100 + history.SPLIT_TOLERANCE_PCT):
                continue
            summed = sum(listing_volumes)
            if cents(summed) != cents(close) or summed >= total:
                continue
            parts = {"crypto": Decimal(0), "tradfi_perp": Decimal(0), "swap": Decimal(0)}
            for (ticker, row), amount in zip(listings.items(), listing_volumes):
                typ = row["type"]
                group = classifier.get(ticker, typ, row.get("name"))[0]
                if typ not in ("perp", "swap") or (typ == "swap") != (group == "tradfi_swap"):
                    raise ValueError("invalid product type")
                label = "swap" if group == "tradfi_swap" else "tradfi_perp" if group == "tradfi_perp" else "crypto"
                parts[label] += amount
            rounded = {name: cents(amount) for name, amount in parts.items()}
            if (not 0 < sum(rounded.values()) == cents(close) < cents(total)
                    or cents(total) - cents(close) != cents(total - close)):
                continue
        except (KeyError, TypeError, ValueError, ArithmeticError, AssertionError):
            continue
        i = at[ds]
        k.ok(volume["src"][i] == 0 and c(volume["total"][i]) == cents(total) and volume["approx"][i] is False,
             "volume_daily %s: market_close lacks its exact UTC total" % ds)
        k.ok(all(series[i] is None for label in ("group", "cls", "top", "split") for series in volume[label].values()),
             "volume_daily %s: market_close has an official split" % ds)
        expected[ds] = {name: value / 100 for name, value in rounded.items()}

    got = volume.get("market_close")
    if k.ok(isinstance(got, dict), "volume_daily: market_close missing or not an object"):
        k.ok(set(got) == set(expected), "volume_daily: market_close dates differ from verified rejected splits")
        for ds, parts in got.items():
            valid = (isinstance(parts, dict) and set(parts) == {"crypto", "tradfi_perp", "swap"}
                     and all(type(x) in (int, float) and Decimal(str(x)).is_finite() and x >= 0 for x in parts.values()))
            k.ok(valid and parts == expected.get(ds), "volume_daily %s: market_close differs from original market values" % ds)
    if k.ok(isinstance(scopes, dict) and isinstance(scopes.get("all.all"), dict), "markets_scope: all.all missing"):
        k.ok(scopes["all.all"].get("market_close") == got, "markets_scope all.all: market_close differs from volume_daily")
        k.ok(all("market_close" not in block for name, block in scopes.items() if name != "all.all"),
             "markets_scope: market_close present outside all.all")


class Checker:
    def __init__(self):
        self.fail = []
        self.n = 0

    def ok(self, cond, msg):
        self.n += 1
        if not cond:
            self.fail.append(msg)
        return cond

    def dates(self, name, dates, contiguous=False):
        self.ok(all(DATE.match(d) for d in dates), "%s: bad date format" % name)
        self.ok(all(a < b for a, b in zip(dates, dates[1:])), "%s: dates not strictly increasing" % name)
        if contiguous and dates:
            n = (date.fromisoformat(dates[-1]) - date.fromisoformat(dates[0])).days + 1
            self.ok(n == len(dates), "%s: dates not contiguous (%d of %d)" % (name, len(dates), n))

    def same_len(self, name, n, arrays):
        for k, a in arrays.items():
            self.ok(isinstance(a, list) and len(a) == n, "%s: %s has length %s, dates %d"
                    % (name, k, len(a) if isinstance(a, list) else "n/a", n))

    def as_of(self, name, d):
        self.ok(isinstance(d.get("as_of"), str) and TIME.match(d["as_of"]), "%s: as_of missing or malformed" % name)
        self.ok("fixture" not in d, "%s: fixture file still in place" % name)

    def split(self, name, d, keysets):
        """Each split is all-null or complete on a date, and when present sums exactly to total."""
        for label, keys in keysets:
            part = d[label]
            self.ok(sorted(part) == sorted(keys), "%s: %s keys %s" % (name, label, sorted(part)))
            for i, ds in enumerate(d["dates"]):
                vals = [part[k][i] for k in keys]
                nn = [v for v in vals if v is not None]
                if not nn:
                    continue
                if not self.ok(len(nn) == len(keys), "%s %s: %s partly null" % (name, ds, label)):
                    continue
                self.ok(d["total"][i] is not None and sum(c(v) for v in vals) == c(d["total"][i]),
                        "%s %s: %s sums to %.2f, total %s" % (name, ds, label, sum(vals), d["total"][i]))


def check_share_levels(k, lv, s, vol, peers, exchange_pairs):
    """share_levels.json: each ratio is share.json's, Omni's figure is the site's own (volume_daily over seven days,
    oi_daily or a paired same-day snapshot, peers_oi), the venue's the stored CoinGecko copy's or peers_oi's, and the ratio
    is Omni's figure over the venue's."""
    from . import share as share_mod
    from sources import coingecko
    k.as_of("share_levels", lv)
    cfg = share_mod.config()
    by = {x["key"]: x for x in cfg["venues"]}
    cache = coingecko.load_volumes(STORE)
    omni_vol = {d: t for d, t, x in zip(vol["dates"], vol["total"], vol["src"]) if t is not None and x in share_mod.OMNI_SRC_DAILY}
    for name, of, kinds in (("volume_7d", "volume_7d", ("exchange", "dex")), ("oi_exchange", "oi", ("exchange",)), ("oi_dex", "oi", ("dex",))):
        b = lv.get(name) or {}
        want_keys = [x["key"] for x in cfg["venues"] if x.get("chart") and x["kind"] in kinds]
        if not k.ok(b.get("dates") == s["dates"] and [x["key"] for x in b.get("venues") or []] == want_keys,
                    "share_levels %s: dates or venues differ from share.json and config/share.json" % name):
            continue
        for x in b["venues"]:
            vd = coingecko.venue_daily_usd(cache, by[x["key"]]["cg"]) if name == "volume_7d" else None
            for i, d in enumerate(b["dates"]):
                pct, om, val = s[of][x["key"]][i], b["omni"][i], x["values"][i]
                k.ok(x["pct"][i] == pct, "share_levels %s.%s %s: pct %s, share.json %s" % (name, x["key"], d, x["pct"][i], pct))
                if pct is None:
                    k.ok(val is None, "share_levels %s.%s %s: a figure without a ratio" % (name, x["key"], d))
                    continue
                if name == "volume_7d":
                    win = [(date.fromisoformat(d) - timedelta(days=j)).isoformat() for j in range(7)]
                    want_o, want_v = share_mod.usd(sum(omni_vol[w] for w in win)), share_mod.usd(sum(vd[w] for w in win))
                    k.ok(om == want_o and val == want_v, "share_levels volume_7d.%s %s: %s / %s, recomputed %s / %s" % (x["key"], d, om, val, want_o, want_v))
                elif name == "oi_exchange":
                    want_o, want_v = exchange_pairs[x["key"]].get(d, (None, None))
                    k.ok(om == want_o and val == want_v,
                         "share_levels oi_exchange.%s %s: %s / %s, recomputed %s / %s" % (x["key"], d, om, val, want_o, want_v))
                else:
                    j = peers["dates"].index(d) if d in peers["dates"] else None
                    pv = next((pp["values"] for pp in peers["venues"] if pp["name"] == by[x["key"]].get("defillama")), None)
                    k.ok(j is not None and om == peers["variational"][j] and pv and val == pv[j],
                         "share_levels oi_dex.%s %s: %s / %s against peers_oi" % (x["key"], d, om, val))
                k.ok(om is not None and val and share_mod.ratio(om, val) == pct, "share_levels %s.%s %s: %s / %s is not %s" % (name, x["key"], d, om, val, pct))
    pb = lv.get("peers") or {}
    k.ok(pb.get("dates") == peers["dates"] and pb.get("omni") == peers["variational"]
         and [x["values"] for x in pb.get("venues") or []] == [pp["values"] for pp in peers["venues"]]
         and all(x["pct"] == [share_mod.ratio(a, b) if a is not None and b else None for a, b in zip(peers["variational"], x["values"])] for x in pb.get("venues") or []),
         "share_levels peers: not peers_oi's figures and Omni's share of each")


def check_share(k, s, vol, oi, peers):
    """Check share.json against stored inputs and return the recomputed exchange OI pairs."""
    from . import share as share_mod
    from sources import coingecko
    k.as_of("share", s)
    cfg = share_mod.config()
    charted = [x for x in cfg["venues"] if x.get("chart")]
    keys = [x["key"] for x in charted]
    n = len(s["dates"])
    k.dates("share", s["dates"], contiguous=True)
    k.ok(n > 0, "share: no dates")
    k.ok(sorted(s["volume_7d"]) == sorted(keys) and sorted(s["oi"]) == sorted(keys),
         "share: series %s / %s, the config charts %s" % (sorted(s["volume_7d"]), sorted(s["oi"]), keys))
    k.same_len("share", n, dict({"volume_7d." + x: a for x, a in s["volume_7d"].items()}, **{"oi." + x: a for x, a in s["oi"].items()}))
    k.ok([x["key"] for x in s["venues"]] == [x["key"] for x in cfg["venues"]], "share: venues differ from config/share.json")
    readings = coingecko.load_readings(STORE)
    cache = coingecko.load_volumes(STORE)
    omni_vol = {d: t for d, t, x in zip(vol["dates"], vol["total"], vol["src"]) if t is not None and x in share_mod.OMNI_SRC_DAILY}
    oi_at = {d: total for d, total in zip(oi["dates"], oi["total"]) if total is not None}
    refs = store.list_refs()
    platform = store.load_platform()
    live_refs = [r for r in refs if not platform.get(r.key, {}).get("dup")]
    exchange_pairs, intraday = share_mod.exchange_oi_pairs(
        [x for x in charted if x["kind"] == "exchange"], readings, live_refs, oi_at, share_mod.day_end_readings(readings))
    k.ok(s.get("oi_exchange_intraday") == intraday, "share: intraday exchange OI timestamps differ from the stored pairs")
    lt = s["latest"]
    for x in charted:
        want = share_mod.volume_7d(omni_vol, coingecko.venue_daily_usd(cache, x["cg"]), s["dates"])
        for d, got in zip(s["dates"], s["volume_7d"][x["key"]]):
            k.ok(got == want.get(d), "share volume_7d.%s %s: %s, recomputed %s" % (x["key"], d, got, want.get(d)))
        for d, got in zip(s["dates"], s["oi"][x["key"]]):
            if x["kind"] == "dex":
                pv = next((pp["values"] for pp in peers["venues"] if pp["name"] == x.get("defillama")), None)
                i = peers["dates"].index(d) if d in peers["dates"] else None
                w = share_mod.ratio(peers["variational"][i], pv[i]) if i is not None and pv and pv[i] else None
            else:
                w = share_mod.ratio(*exchange_pairs[x["key"]].get(d, (None, None)))
            k.ok(got == w, "share oi.%s %s: %s, recomputed %s" % (x["key"], d, got, w))
    if lt is None:
        return exchange_pairs
    rows = lt["rows"]
    k.ok(sum(1 for r in rows if r["omni"]) == 1, "share latest: Omni's row is not there exactly once")
    k.ok([r["volume_24h"] for r in rows] == sorted((r["volume_24h"] for r in rows), reverse=True), "share latest: rows not ranked by volume")
    at, oat = datetime.strptime(lt["at"], "%Y-%m-%dT%H:%M:%SZ"), datetime.strptime(lt["omni_at"], "%Y-%m-%dT%H:%M:%SZ")
    k.ok(timedelta(0) <= at - oat <= timedelta(minutes=share_mod.PAIR_MIN), "share latest: reading %s, snapshot %s" % (lt["at"], lt["omni_at"]))
    ref = next((r for r in refs if r.key == lt["omni_at"]), None)
    om = next(r for r in rows if r["omni"])
    if k.ok(ref is not None, "share latest: no snapshot %s" % lt["omni_at"]):
        k.ok(s.get("week_ago") == share_mod.weekly_change(cfg, readings, live_refs, lt, ref),
             "share: seven-day tile changes differ from the paired readings")
        ov, oo = share_mod.omni_at(ref)
        k.ok(c(om["volume_24h"]) == c(ov) and c(om["oi"]) == c(oo), "share latest: Omni %s / %s, snapshot %s / %s" % (om["volume_24h"], om["oi"], ov, oo))
    rd = next((r for r in readings if share_mod.iso(r["fetched_at"]) == lt["at"]), None)
    if k.ok(rd is not None and rd["btc_usd"] == lt["btc_usd"], "share latest: no stored reading %s with its BTC price" % lt["at"]):
        by = {x["key"]: x for x in cfg["venues"]}
        for r in rows:
            if r["omni"]:
                continue
            x = by[r["key"]]
            vb, ob = coingecko.venue_btc(rd, x["cg"], "trade_volume_24h_btc"), coingecko.venue_btc(rd, x["cg"], "open_interest_btc")
            k.ok(vb is not None and ob is not None and r["volume_24h"] == share_mod.usd(vb * rd["btc_usd"]) and r["oi"] == share_mod.usd(ob * rd["btc_usd"]),
                 "share latest %s: %s / %s does not tie to the stored reading" % (r["key"], r["volume_24h"], r["oi"]))
            k.ok(r["vol_pct"] == share_mod.ratio(om["volume_24h"], r["volume_24h"]) and r["oi_pct"] == share_mod.ratio(om["oi"], r["oi"]),
                 "share latest %s: ratios %s / %s" % (r["key"], r["vol_pct"], r["oi_pct"]))
    pct = {r["key"]: r for r in rows}
    for t_, (key, f) in {"vol_hyperliquid": ("hyperliquid", "vol_pct"), "vol_binance": ("binance", "vol_pct"),
                         "oi_hyperliquid": ("hyperliquid", "oi_pct"), "oi_binance": ("binance", "oi_pct")}.items():
        k.ok(lt["tiles"].get(t_) == (pct.get(key) or {}).get(f), "share latest: tile %s" % t_)
    return exchange_pairs


def run(k=None):
    """Run every check. Failures accumulate on the Checker; an unexpected shape is a failure too."""
    k = k or Checker()
    try:
        _run(k)
    except Exception as e:   # a file so malformed that a check cannot even be evaluated
        k.ok(False, "check aborted: %s: %s" % (type(e).__name__, e))
    return k


def _run(k):
    first_tf = classify.first_tradfi()          # before it every market was crypto (classify.first_tradfi)
    data = {}
    for f in FILES:
        p = os.path.join(OUT, f)
        if not k.ok(os.path.exists(p), "%s: missing" % f):
            continue
        try:
            data[f] = read_json(p)
        except ValueError as e:
            k.ok(False, "%s: invalid JSON (%s)" % (f, e))
    if k.fail:
        return k

    # ---- volume_daily
    v = data["volume_daily.json"]
    k.as_of("volume_daily", v)
    k.ok(v["sources"] == history.VOLUME_SOURCES, "volume_daily: sources")
    n = len(v["dates"])
    k.dates("volume_daily", v["dates"], contiguous=True)
    k.same_len("volume_daily", n, dict({"total": v["total"], "src": v["src"], "approx": v["approx"]},
               **{"group." + g: v["group"][g] for g in v["group"]}, **{"cls." + x: v["cls"][x] for x in v["cls"]}))
    k.ok(all(isinstance(x, (int, float)) and x > 0 for x in v["total"]), "volume_daily: total has null or non-positive values")
    k.ok(all(s in range(len(v["sources"])) for s in v["src"]), "volume_daily: src index out of range")
    k.ok(all(isinstance(a, bool) for a in v["approx"]), "volume_daily: approx not boolean")
    k.split("volume_daily", v, [("group", GROUPS), ("cls", CLASSES)] + ([("top", TOP)] if "top" in v else []))
    if k.ok(isinstance(v.get("top"), dict) and sorted(v["top"]) == sorted(TOP), "volume_daily: top missing or wrong keys"):
        k.same_len("volume_daily", len(v["dates"]), {"top." + x: v["top"][x] for x in TOP})
        for i, ds in enumerate(v["dates"]):
            g_ = [v["group"][x][i] for x in GROUPS]
            t_ = [v["top"][x][i] for x in TOP]
            if g_[0] is None:        # same null rule as `group`
                k.ok(all(x is None for x in t_), "volume_daily %s: top present without a group split" % ds)
            else:
                k.ok(all(x is not None for x in t_) and c(t_[0]) == c(g_[0]) and c(t_[1]) == c(g_[1])
                     and c(t_[2]) == c(g_[2]) + c(g_[3]), "volume_daily %s: top does not match the groups" % ds)
    # split: crypto (majors + other crypto) and TradFi (perpetuals + swaps), summing to total, null where the groups are
    sp = v.get("split")
    if k.ok(isinstance(sp, dict) and list(sp) == ["crypto", "tradfi"], "volume_daily: split missing or keys not [crypto, tradfi]"):
        k.same_len("volume_daily", n, {"split.crypto": sp["crypto"], "split.tradfi": sp["tradfi"]})
        for i, ds in enumerate(v["dates"]):
            cr, tf_ = sp["crypto"][i], sp["tradfi"][i]
            if v["group"]["crypto_majors"][i] is None:
                if first_tf and ds < first_tf:
                    # every market was crypto: crypto is the day's total and TradFi zero, whatever the total's source
                    k.ok(cr is not None and tf_ == 0 and c(cr) == c(v["total"][i]),
                         "volume_daily %s: before the first TradFi listing (%s) crypto %s is not the total %s" % (ds, first_tf, cr, v["total"][i]))
                else:
                    k.ok(cr is None and tf_ is None, "volume_daily %s: split present without a group split" % ds)
                continue
            if first_tf and ds < first_tf:
                k.ok(tf_ == 0, "volume_daily %s: TradFi %s before the first TradFi listing (%s)" % (ds, tf_, first_tf))
            k.ok(cr is not None and tf_ is not None and c(cr) + c(tf_) == c(v["total"][i]),
                 "volume_daily %s: split crypto %s + tradfi %s != total %s" % (ds, cr, tf_, v["total"][i]))
            k.ok(cr is not None and c(cr) == c(v["group"]["crypto_majors"][i]) + c(v["group"]["other_crypto"][i])
                 and tf_ is not None and c(tf_) == c(v["group"]["tradfi_perp"][i]) + c(v["group"]["tradfi_swap"][i]),
                 "volume_daily %s: split does not match the groups" % ds)
    # Variational's days are the sum of its supplied rows for the day, to the cent; and every supplied day used is one
    supplied = variational.load()[0]
    team_tot = variational.day_totals(supplied)
    own_days = {ds: store.load_day(ds) for ds in store.sealed_days()}
    own_exact = {ds for ds, raw in own_days.items() if not raw["approx"]}
    own_all = set(own_days)
    close_classifier = classify.Classifier(store.load_seen(), variational.marks(supplied))
    check_market_close(k, v, data["markets_scope.json"]["scopes"], own_days, close_classifier, first_tf)
    TEAM = history.TEAM
    # DefiLlama is never a source of Omni's own volume (code 1 is reserved); a reported average only before the first
    # day the supplied rows or our own exact days reach
    first_daily = min(set(team_tot) | own_exact) if (team_tot or own_exact) else "9999-12-31"
    for i, ds in enumerate(v["dates"]):
        k.ok(v["src"][i] != 1, "volume_daily %s: a DefiLlama day" % ds)
        if v["src"][i] == 2:
            k.ok(ds < first_daily, "volume_daily %s: a reported average after the first daily figure (%s)" % (ds, first_daily))
    for i, ds in enumerate(v["dates"]):
        if v["src"][i] == TEAM:
            k.ok(ds in team_tot and c(v["total"][i]) == team_tot[ds][0],
                 "volume_daily %s: variational total %s, the supplied rows sum to %s" % (ds, v["total"][i], team_tot.get(ds, [None])[0]))
            k.ok(v["group"]["crypto_majors"][i] is not None and not v["approx"][i], "volume_daily %s: a supplied day without its split" % ds)
        elif ds in team_tot:
            k.ok(v["src"][i] == 0 and ds in own_exact, "volume_daily %s: the supplied rows cover it, the file uses %s" % (ds, v["sources"][v["src"][i]]))
    for i, ds in enumerate(v["dates"]):
        has = v["group"]["crypto_majors"][i] is not None
        k.ok(has == (v["cls"]["crypto"][i] is not None), "volume_daily %s: group and cls split differ in presence" % ds)
        k.ok(not v["approx"][i] or has, "volume_daily %s: approx without a split" % ds)
        k.ok(not has or all(v["group"][g][i] >= 0 for g in GROUPS), "volume_daily %s: negative split value" % ds)

    # ---- volume_daily.cumulative: non-decreasing, and fixed by the counter anchors
    cumv = v.get("cumulative")
    anch = v.get("anchors")
    if k.ok(isinstance(cumv, list) and len(cumv) == n and isinstance(anch, list) and anch,
            "volume_daily: cumulative or anchors missing"):
        k.ok(all(x is not None for x in cumv), "volume_daily: null in cumulative")
        k.ok(all(a <= b for a, b in zip(cumv, cumv[1:])), "volume_daily: cumulative decreases")
        A = [(datetime.strptime(a["t"], "%Y-%m-%dT%H:%M:%SZ"), c(a["value"]), a["src"]) for a in anch]
        k.ok(all(a[0] < b[0] and a[1] <= b[1] for a, b in zip(A, A[1:])), "volume_daily: anchors out of order or falling")
        k.ok(all(a[2] in ("report", "omni") for a in A), "volume_daily: anchor source")
        # every anchor is a reading that exists in the store, to the cent
        plat = {t_: cents(r_["cumulative_volume"]) for t_, r_ in store.load_platform().items()}
        reps = {r_["t"].strftime("%Y-%m-%dT%H:%M:%SZ"): cents(r_["cum"]) for r_ in history.load_reports()[0] if r_["cum"] is not None}
        for a, (t_, val, src_) in zip(anch, A):
            k.ok((plat if src_ == "omni" else reps).get(a["t"]) == val, "volume_daily: anchor %s %s is not a stored reading" % (src_, a["t"]))
        D = [date.fromisoformat(x) for x in v["dates"]]
        T = dict(zip(D, [c(x) for x in v["total"]]))

        def weight(a, b):          # seconds inside [a, b) x the day's total; outside the series, the nearest date's
            w, d_ = 0, a.date()
            while d_ <= b.date():
                lo = max(a, datetime(d_.year, d_.month, d_.day))
                hi = min(b, datetime(d_.year, d_.month, d_.day) + timedelta(days=1))
                if hi > lo:
                    w += int((hi - lo).total_seconds()) * T[min(max(d_, D[0]), D[-1])]
                d_ += timedelta(days=1)
            return w

        for i, d_ in enumerate(D):
            m_ = datetime(d_.year, d_.month, d_.day) + timedelta(days=1)
            left = [a for a in A if a[0] <= m_]
            right = [a for a in A if a[0] > m_]
            if not k.ok(left, "volume_daily %s: no anchor before the date" % d_):
                continue
            lf = left[-1]
            if lf[0] == m_:
                want = lf[1]                       # an anchor read exactly at midnight is the value
            elif not right:
                want = lf[1] + weight(lf[0], m_) / 86400.0
            else:
                rt = right[0]
                want = lf[1] + (rt[1] - lf[1]) * weight(lf[0], m_) / float(weight(lf[0], rt[0]))
            k.ok(abs(c(cumv[i]) - want) <= 100, "volume_daily %s: cumulative %.2f, anchors give %.2f" % (d_, cumv[i], want / 100.0))
        # an intraday anchor must sit between the day-end values either side of it
        at = dict(zip(D, [c(x) for x in cumv]))
        for t_, val, src_ in A:
            d_ = t_.date()
            if t_ == datetime(d_.year, d_.month, d_.day):
                d_ -= timedelta(days=1)
                if d_ in at:
                    k.ok(abs(at[d_] - val) <= 100, "volume_daily: midnight anchor %s is not the day-end value" % t_)
                continue
            lo, hi = at.get(d_ - timedelta(days=1)), at.get(d_)
            k.ok((lo is None or lo <= val + 100) and (hi is None or val <= hi + 100),
                 "volume_daily: anchor %s (%s) lies outside the day-end values around it" % (t_, src_))

    # ---- oi_daily
    o = data["oi_daily.json"]
    k.as_of("oi_daily", o)
    k.ok(o["sources"] == history.OI_SOURCES, "oi_daily: sources")
    n = len(o["dates"])
    k.dates("oi_daily", o["dates"], contiguous=True)
    k.same_len("oi_daily", n, dict({"total": o["total"], "src": o["src"], "long": o["long"], "short": o["short"],
               "approx": o["approx"]}, **{"group." + g: o["group"][g] for g in o["group"]},
               **{"cls." + x: o["cls"][x] for x in o["cls"]}))
    k.split("oi_daily", o, [("group", GROUPS), ("cls", CLASSES)] + ([("top", TOP)] if "top" in o else []))
    if k.ok(isinstance(o.get("top"), dict) and sorted(o["top"]) == sorted(TOP), "oi_daily: top missing or wrong keys"):
        k.same_len("oi_daily", len(o["dates"]), {"top." + x: o["top"][x] for x in TOP})
        for i, ds in enumerate(o["dates"]):
            g_ = [o["group"][x][i] for x in GROUPS]
            t_ = [o["top"][x][i] for x in TOP]
            if g_[0] is None:        # same null rule as `group`
                k.ok(all(x is None for x in t_), "oi_daily %s: top present without a group split" % ds)
            else:
                k.ok(all(x is not None for x in t_) and c(t_[0]) == c(g_[0]) and c(t_[1]) == c(g_[1])
                     and c(t_[2]) == c(g_[2]) + c(g_[3]), "oi_daily %s: top does not match the groups" % ds)
    for i, ds in enumerate(o["dates"]):
        t, s = o["total"][i], o["src"][i]
        k.ok((t is None) == (s is None), "oi_daily %s: total and src disagree on null" % ds)
        k.ok(t is None or t > 0, "oi_daily %s: non-positive total" % ds)
        k.ok(s is None or s in range(len(o["sources"])), "oi_daily %s: src index out of range" % ds)
        lg, sh = o["long"][i], o["short"][i]
        k.ok((lg is None) == (sh is None), "oi_daily %s: long and short disagree on null" % ds)
        if lg is not None:
            k.ok(t is not None and c(lg) + c(sh) == c(t), "oi_daily %s: long + short != total" % ds)
            k.ok(s in (0, TEAM), "oi_daily %s: long/short on a day that is neither an Omni nor a Variational day" % ds)
            k.ok(lg >= 0 and sh >= 0, "oi_daily %s: negative long or short" % ds)
        k.ok((s in (0, TEAM)) == (o["group"]["crypto_majors"][i] is not None), "oi_daily %s: split presence != Omni or Variational day" % ds)
        k.ok(s != 1, "oi_daily %s: a DefiLlama day" % ds)
        if s == TEAM:
            k.ok(ds in team_tot and lg is not None and (c(lg), c(sh)) == team_tot[ds][1:],
                 "oi_daily %s: variational long %s and short %s, the supplied rows sum to %s" % (ds, lg, sh, team_tot.get(ds, [None])[1:]))
        elif ds in team_tot:
            k.ok(s == 0 and ds in own_exact, "oi_daily %s: the supplied rows cover it, the file uses %s" % (ds, o["sources"][s] if s is not None else None))
    k.ok(o["total"][-1] is not None, "oi_daily: last date is null")
    if k.ok(isinstance(o.get("dual"), list) and len(o["dual"]) == n, "oi_daily: dual missing or wrong length"):
        for ds, t, s_, dl_ in zip(o["dates"], o["total"], o["src"], o["dual"]):
            if t is None:
                k.ok(dl_ is None, "oi_daily %s: dual without a total" % ds)
            elif s_ == 2:        # reported dual-sided figure; the one-sided total is half of it, rounded to a cent
                k.ok(dl_ is not None and abs(c(dl_) - 2 * c(t)) <= 1, "oi_daily %s: dual %s is not the reported figure" % (ds, dl_))
            else:
                k.ok(dl_ is not None and c(dl_) == 2 * c(t), "oi_daily %s: dual %s is not twice the total" % (ds, dl_))

    # ---- peers_oi
    p = data["peers_oi.json"]
    k.as_of("peers_oi", p)
    n = len(p["dates"])
    k.dates("peers_oi", p["dates"], contiguous=True)
    k.ok(bool(p["dates"]) and p["dates"][0] >= defillama.PEERS_FROM,
         "peers_oi: starts %s, before %s when Hyperliquid's figure first holds its HIP-3 dexs"
         % (p["dates"][0] if p["dates"] else None, defillama.PEERS_FROM))
    k.ok(len(p["venues"]) == 6, "peers_oi: %d venues, expected 6" % len(p["venues"]))
    k.same_len("peers_oi", n, dict({"variational": p["variational"]}, **{v_["name"]: v_["values"] for v_ in p["venues"]}))
    k.ok(len({v_["name"] for v_ in p["venues"]}) == len(p["venues"]), "peers_oi: duplicate venue names")
    k.ok(not any("ariational" in v_["name"] for v_ in p["venues"]), "peers_oi: Variational among the peers")
    oi_at = dict(zip(o["dates"], o["total"]))
    for ds, x in zip(p["dates"], p["variational"]):
        k.ok(x is not None and oi_at.get(ds) is not None and c(x) == c(oi_at[ds]),
             "peers_oi %s: variational %s does not tie to oi_daily %s" % (ds, x, oi_at.get(ds)))
    for v_ in p["venues"]:
        k.ok(all(x is None or x >= 0 for x in v_["values"]), "peers_oi: negative value for %s" % v_["name"])
        k.ok(v_["values"][-1] is not None, "peers_oi: %s has no latest value" % v_["name"])

    # ---- share (Market Share): Omni's figures from the site's own files and snapshots, the other venues' from the store
    exchange_pairs = check_share(k, data["share.json"], v, o, p)
    check_share_levels(k, data["share_levels.json"], data["share.json"], v, p, exchange_pairs)

    # ---- markets_latest
    olp_dates = data["olp_market.json"]["dates"]      # our own snapshot days
    m = data["markets_latest.json"]
    k.as_of("markets_latest", m)
    rows = m["rows"]
    k.ok(len(rows) > 0, "markets_latest: no rows")
    cfg_all = read_json(os.path.join(CONFIG, "classification.json"))["listings"]
    first_day = min(olp_dates) if olp_dates else None
    listed_cfg = {}
    for t_, e_ in cfg_all.items():
        l_ = e_.get("listed")
        known = l_ and not (l_["evidence"] == "snapshot" and (first_day is None or l_["date"] <= first_day))
        listed_cfg[t_] = l_["date"] if known else None
    unfiled = {r["ticker"] for r in rows} - set(cfg_all)
    if unfiled:
        # a listing not in the file yet is dated from the store by the rule --classify stores
        seen_ = store.load_seen()
        clf_ = classify.Classifier(seen_)
        dated_ = listings.listing_dates(clf_, history.load_days(clf_), seen_, variational.listing_evidence(variational.load()[0]))[1]
        for t_ in unfiled:
            listed_cfg[t_] = listings.listed_date(dated_.get(t_), first_day)
    k.ok(all(e_["cls"] in CLASSES for e_ in cfg_all.values()), "classification: a class outside %s" % CLASSES)
    k.ok(all((e_["cls"] in TRADFI_CLASSES) == (e_["group"] in TRADFI_GROUPS) for e_ in cfg_all.values()),
         "classification: TradFi group without a TradFi class, or the reverse")
    k.ok(len({r["ticker"] for r in rows}) == len(rows), "markets_latest: duplicate tickers")
    for r in rows:
        t = r["ticker"]
        k.ok(list(r) == ROW_KEYS, "markets_latest %s: keys %s" % (t, list(r)))
        k.ok(r["type"] in ("perp", "swap") and t.endswith("-PERP" if r["type"] == "perp" else "-SWAP"),
             "markets_latest %s: type %s" % (t, r["type"]))
        k.ok(r["group"] in GROUPS + ["unclassified"] and r["cls"] in CLASSES, "markets_latest %s: group or cls" % t)
        k.ok((r["group"] == "tradfi_swap") == (r["type"] == "swap"), "markets_latest %s: swap not in tradfi_swap" % t)
        k.ok((r["cls"] == "crypto") == (r["group"] in ("crypto_majors", "other_crypto", "unclassified")),
             "markets_latest %s: class %s in group %s" % (t, r["cls"], r["group"]))
        k.ok(r["listed"] is None or DATE.match(r["listed"]), "markets_latest %s: listed %s" % (t, r["listed"]))
        k.ok(r["listed"] == listed_cfg.get(t), "markets_latest %s: listed %s, classification gives %s" % (t, r["listed"], listed_cfg.get(t)))
        k.ok(all(r[x] is not None and r[x] >= 0 for x in ("vol24h", "oi_long", "oi_short")),
             "markets_latest %s: volume or OI null or negative" % t)
        if r["type"] == "perp":
            k.ok(r["fin_long_ann"] is None and r["fin_short_ann"] is None, "markets_latest %s: financing on a perpetual" % t)
        else:
            k.ok(r["funding_ann"] is None, "markets_latest %s: funding on a swap" % t)
            k.ok((r["fin_long_ann"] is None) == (r["fin_short_ann"] is None), "markets_latest %s: one-sided financing" % t)
        for x in ("ba1k_bps", "ba100k_bps", "ba1m_bps"):
            k.ok(r[x] is None or 0 <= r[x] <= MAX_SPREAD_BPS + 0.01, "markets_latest %s: %s outside the two-sided range" % (t, x))
        k.ok(r["quote_at"] is None or TIME.match(r["quote_at"]), "markets_latest %s: quote_at" % t)
        oi_c = c(r["oi_long"]) + c(r["oi_short"])
        k.ok(r["oi"] is not None and c(r["oi"]) == oi_c, "markets_latest %s: oi is not long plus short" % t)
        k.ok(r["long_share"] is None or 0 <= r["long_share"] <= 1, "markets_latest %s: long_share %s" % (t, r["long_share"]))
        k.ok(all(r[x] is None for x in ("ba1k_bps", "ba100k_bps", "ba1m_bps")) or r["quote_at"] is not None,
             "markets_latest %s: bid-ask without quote time" % t)
        k.ok(all(slip_ok(r["slip%s_bps" % x], r["ba%s_bps" % x]) for x in SIZES), "markets_latest %s: slip is not half the bid-ask" % t)
    # tie to the raw snapshot the table was built from (turnover, long_share and ls_ratio from its own figures below)
    refs = {r.key: r for r in store.list_refs()}
    if k.ok(m["as_of"] in refs, "markets_latest: snapshot %s no longer on disk" % m["as_of"]):
        snap = refs[m["as_of"]].load()
        plat = snap["platform"]
        k.ok(len(rows) == len(snap["listings"]), "markets_latest: %d rows, snapshot has %d listings" % (len(rows), len(snap["listings"])))
        k.ok(abs(sum(c(r["vol24h"]) for r in rows) - cents(plat["volume_24h"])) <= len(rows),
             "markets_latest: listing volumes do not sum to the API's total_volume_24h")
        k.ok(abs(2 * sum(c(r["oi_long"]) + c(r["oi_short"]) for r in rows) - cents(plat["dual_sided_oi"])) <= 2 * len(rows),
             "markets_latest: twice the listings' OI does not equal the API's dual-sided open interest")
        raw = {l["ticker"]: l for l in snap["listings"]}
        # ranked by the snapshot's 24-hour volume at its precision, ties by ticker (the page's facts follow this order)
        want_order = sorted(raw, key=lambda t_: (-Decimal(str(raw[t_]["vol24h"] or 0)), t_))
        k.ok([r["ticker"] for r in rows] == want_order, "markets_latest: rows are not ranked by the snapshot's 24-hour volume")
        for r in rows:
            l_ = raw[r["ticker"]]
            ok_, want = ratios_ok((r["turnover"], r["long_share"], r["ls_ratio"]), exact(l_["vol24h"]), exact(l_["oi_long"]),
                                  exact(l_["oi_short"]))
            k.ok(ok_, "markets_latest %s: turnover, long_share, ls_ratio %s, the snapshot's own figures give %s"
                 % (r["ticker"], (r["turnover"], r["long_share"], r["ls_ratio"]), want))
            quotes = raw[r["ticker"]].get("quotes") or {}
            for size in SIZES:
                want = spread_bps(quotes.get(SIZE_FIELD[size]))
                want = None if want is None else round(want, 2)
                k.ok(r["ba%s_bps" % size] == want, "markets_latest %s: %s bid-ask %s, snapshot gives %s"
                     % (r["ticker"], size, r["ba%s_bps" % size], want))
                half = spread_bps(quotes.get(SIZE_FIELD[size]))
                half = None if half is None else round(half / 2.0, 2)
                k.ok(r["slip%s_bps" % size] == half, "markets_latest %s: %s slip %s, snapshot gives %s"
                     % (r["ticker"], size, r["slip%s_bps" % size], half))
            f = raw[r["ticker"]].get("funding")
            if r["type"] == "swap" and r["fin_long_ann"] is not None:
                ratio = float(f["last"]["annualized_long_rate"]) / r["fin_long_ann"] if r["fin_long_ann"] else None
                k.ok(ratio is None or abs(ratio - round(ratio)) < 1e-3 and 1 <= round(ratio) <= 5,
                     "markets_latest %s: financing multiple %s is not a whole number" % (r["ticker"], ratio))

    # ---- markets_listed
    ml = data["markets_listed.json"]
    k.as_of("markets_listed", ml)
    k.ok(ml["sources"] == ["report", "omni"], "markets_listed: sources")
    n = len(ml["dates"])
    k.dates("markets_listed", ml["dates"])
    k.same_len("markets_listed", n, {x: ml[x] for x in ("total", "src", "perp", "swap")})
    for i, ds in enumerate(ml["dates"]):
        k.ok(isinstance(ml["total"][i], int) and ml["total"][i] > 0, "markets_listed %s: total" % ds)
        k.ok((ml["perp"][i] is None) == (ml["swap"][i] is None), "markets_listed %s: perp and swap disagree on null" % ds)
        if ml["perp"][i] is not None:
            k.ok(ml["perp"][i] + ml["swap"][i] == ml["total"][i], "markets_listed %s: perp + swap != total" % ds)
    k.ok(all(a <= b for a, b in zip(ml["src"], ml["src"][1:])), "markets_listed: report dates after Omni dates")

    # ---- market files
    idx = data["market/index.json"]
    k.ok("fixture" not in idx, "market/index: fixture file still in place")
    tick = idx["tickers"]
    k.ok(len(set(tick)) == len(tick), "market/index: duplicate tickers")
    on_disk = sorted(f[:-5] for f in os.listdir(os.path.join(OUT, "market")) if f.endswith(".json") and f != "index.json")
    k.ok(on_disk == sorted(tick), "market/: files on disk differ from index (%d vs %d)" % (len(on_disk), len(tick)))
    per_day, vols, tf_listed = {}, {}, {}
    funding_inputs = {}
    leaders = set(data["funding_map.json"]["tickers"])
    perp_series, perp_group = {}, {}  # ticker: (dates, vol24h, funding_ann) and group, for funding_map
    # Tie rule. A finished day's volume, open interest and rates are its boundary snapshot (the one
    # nearest the day's end, normally stamped 00:00 of the next day): they must equal the intraday
    # point at that time. Its slippage is the median over the day's snapshots.
    recent = {}
    for ds in store.sealed_days()[-9:]:
        raw_ = store.load_day(ds)
        end_ = datetime.strptime(ds, "%Y-%m-%d") + timedelta(days=1)
        recent[ds] = {"bts": datetime.strptime(raw_["boundary"], "%Y-%m-%dT%H:%M:%SZ").strftime("%Y-%m-%dT%H:%MZ"),
                      "samples": raw_["samples"], "lo": end_ - timedelta(days=1) + timedelta(minutes=10),
                      "hi": end_ + timedelta(minutes=10)}
    intra_ts, intra_group, intra_at = [], {}, {}
    # the source figures each ratio is divided from (audit B43): a day's own listing or supplied row, a point's snapshot
    own_days = {}

    def day_source(ds, t):
        if ds not in own_days:
            own_days[ds] = store.load_day(ds) if ds in own_all else None
        own = own_days[ds]
        if own is not None and not own["approx"]:
            return own["listings"].get(t)
        if t in supplied.get(ds, {}):
            return supplied[ds][t]
        return own["listings"].get(t) if own is not None else None

    points = {}
    for ref_ in store.list_refs():
        points.setdefault(intraday.stamp(ref_.t), ref_)
    loaded = {}

    def point_source(x, t):
        if x not in loaded:
            ref_ = points.get(x)
            loaded[x] = {l_["ticker"]: {"oi_long": l_["oi_long"], "oi_short": l_["oi_short"]}
                         for l_ in ref_.load()["listings"]} if ref_ is not None else None
            if ref_ is not None:
                ref_.drop()
        return (loaded[x] or {}).get(t)

    def intraday_ratio(l_):
        lg_x, sh_x = exact(l_.get("oi_long")) or 0.0, exact(l_.get("oi_short")) or 0.0
        return round(lg_x / sh_x, 4) if sh_x else None

    latest_row = {r["ticker"]: r for r in rows}
    latest_stamp = m["as_of"][:16] + "Z"
    # what places a market on its page (facts), recomputed here from the latest table and config/pairs.json
    # a tie at the cent keeps the table's order, the API's own volume then ticker (tied to the snapshot above)
    ranked = [r["ticker"] for r in sorted(rows, key=lambda r: -c(r["vol24h"]))]
    vol_total = sum(c(r["vol24h"]) for r in rows)
    twin_of = {}
    for p_ in read_json(os.path.join(CONFIG, "pairs.json"))["pairs"]:
        twin_of[p_["perp"]], twin_of[p_["swap"]] = p_["swap"], p_["perp"]
    for t in tick:
        p_ = os.path.join(OUT, "market", t + ".json")
        if not os.path.exists(p_):
            continue
        f = read_json(p_)
        k.ok("fixture" not in f and f["ticker"] == t, "market/%s: ticker or fixture" % t)
        if t in leaders or f.get("type") == "swap":
            funding_inputs[t] = f
        if f.get("type") == "perp" and f.get("dates"):
            perp_series[t] = (f["dates"], f["vol24h"], f["funding_ann"])
            perp_group[t] = f.get("group")
        want_listed = latest_row[t]["listed"] if t in latest_row else None
        k.ok(f.get("listed", "absent") == want_listed, "market/%s: listed %s, markets_latest gives %s" % (t, f.get("listed", "absent"), want_listed))
        if t in latest_row:
            k.ok((f["group"], f["cls"]) == (latest_row[t]["group"], latest_row[t]["cls"]),
                 "market/%s: group or class differs from markets_latest" % t)
            i_ = ranked.index(t)
            want_fx = {"rank": i_ + 1, "of": len(ranked), "share": round(c(latest_row[t]["vol24h"]) / float(vol_total), 6) if vol_total else None,
                       "prev": ranked[i_ - 1] if i_ else None, "next": ranked[i_ + 1] if i_ + 1 < len(ranked) else None, "removed": None}
        else:
            ts_last = ((f.get("intraday") or {}).get("ts") or [None])[-1]
            want_fx = {"rank": None, "of": None, "share": None, "prev": None, "next": None,
                       "removed": f["dates"][-1] if f.get("dates") else ts_last[:10] if ts_last else None}
        want_fx["twin"] = twin_of.get(t) if twin_of.get(t) in tick else None
        k.ok(f.get("facts") == want_fx, "market/%s: facts %s, the latest table and pairs.json give %s" % (t, f.get("facts"), want_fx))
        k.ok(f["type"] in ("perp", "swap") and f["group"] in GROUPS + ["unclassified"] and f["cls"] in CLASSES,
             "market/%s: type, group or cls" % t)
        n = len(f["dates"])
        k.ok(has_history(f), "market/%s: empty" % t)
        k.dates("market/" + t, f["dates"])
        k.same_len("market/" + t, n, dict({s: f[s] for s in MARKET_SERIES}, approx=f["approx"]))
        for i, ds in enumerate(f["dates"]):
            k.ok(all(f[x][i] is not None and f[x][i] >= 0 for x in ("vol24h", "oi_long", "oi_short")),
                 "market/%s %s: volume or OI null or negative" % (t, ds))
            if f["type"] == "perp":
                k.ok(f["fin_long_ann"][i] is None and f["fin_short_ann"][i] is None, "market/%s %s: financing on a perpetual" % (t, ds))
            else:
                k.ok(f["funding_ann"][i] is None, "market/%s %s: funding on a swap" % (t, ds))
            # a supplied day that is not ours: a perpetual's funding is the row's annual percent / 100, a swap's financing null
            if ds in supplied and ds not in own_all:
                srow = supplied[ds].get(t)
                if f["type"] == "perp":
                    want_f = None if not srow or srow["funding_pct"] == "" else round(float(Decimal(srow["funding_pct"]) / 100), 6)
                    k.ok(f["funding_ann"][i] == want_f, "market/%s %s: funding %s, the supplied row gives %s" % (t, ds, f["funding_ann"][i], want_f))
                else:
                    k.ok(f["fin_long_ann"][i] is None and f["fin_short_ann"][i] is None, "market/%s %s: swap financing on a supplied day" % (t, ds))
            k.ok(all(f[x][i] is None or 0 <= f[x][i] <= MAX_SPREAD_BPS + 0.01 for x in ("ba1k_bps", "ba100k_bps", "ba1m_bps")),
                 "market/%s %s: bid-ask outside the two-sided range" % (t, ds))
            k.ok(f["oi"][i] is not None and c(f["oi"][i]) == c(f["oi_long"][i]) + c(f["oi_short"][i]),
                 "market/%s %s: oi is not long plus short" % (t, ds))
            oi_c = c(f["oi_long"][i]) + c(f["oi_short"][i])
            k.ok(ratio_ok(f["turnover"][i], c(f["vol24h"][i]), oi_c), "market/%s %s: turnover %s" % (t, ds, f["turnover"][i]))
            # long share and the long/short ratio against the day's source figures at their precision: our own exact
            # day's listing, else the supplied row (history.team_days' rule), else our own approximate day's listing
            src_ = day_source(ds, t)
            if k.ok(src_ is not None, "market/%s %s: no source row for the day" % (t, ds)):
                long_x, short_x = exact(src_.get("oi_long"), 0), exact(src_.get("oi_short"), 0)
                want = (outputs.long_share(long_x, short_x), outputs.ls_ratio(long_x, short_x))
                got = (f["long_share"][i], f["ls_ratio"][i])
                k.ok(all((g is None) == (w is None) and (w is None or abs(g - w) <= 6e-5) for g, w in zip(got, want)),
                     "market/%s %s: long_share, ls_ratio %s, the day's own figures give %s" % (t, ds, got, want))
            k.ok(f["long_share"][i] is None or 0 <= f["long_share"][i] <= 1, "market/%s %s: long_share %s" % (t, ds, f["long_share"][i]))
            k.ok(all(slip_ok(f["slip%s_bps" % x][i], f["ba%s_bps" % x][i]) for x in SIZES),
                 "market/%s %s: slip is not half the bid-ask" % (t, ds))
            vols.setdefault(ds, []).append(c(f["vol24h"][i]))
            if f["group"] in TRADFI_GROUPS:
                tf_listed.setdefault(ds, {x: 0 for x in TRADFI_CLASSES})[f["cls"]] += 1
            a = per_day.setdefault(ds, [0, 0, 0])
            a[0] += c(f["oi_long"][i])
            a[1] += c(f["oi_short"][i])
            a[2] += 1
        # intraday: one point per snapshot over the trailing seven days
        it = f.get("intraday")
        if not k.ok(isinstance(it, dict) and list(it) == INTRADAY_KEYS, "market/%s: intraday keys" % t):
            continue
        ts_ = it["ts"]
        k.same_len("market/%s intraday" % t, len(ts_), {x: it[x] for x in INTRADAY_KEYS})
        k.ok(len(ts_) <= 336 and all(TS.match(x) for x in ts_) and all(a < b for a, b in zip(ts_, ts_[1:])),
             "market/%s: intraday ts malformed, unordered or more than 336" % t)
        if len(ts_) > len(intra_ts):
            intra_ts = ts_
        pos = {x: j for j, x in enumerate(ts_)}
        intra_at[t] = (pos, it)
        gkey = classify.sum_group(f["group"])
        for j, x in enumerate(ts_):
            lg_, sh_ = it["oi_long"][j], it["oi_short"][j]
            if not k.ok(lg_ is not None and sh_ is not None and it["oi"][j] is not None and c(it["oi"][j]) == c(lg_) + c(sh_),
                        "market/%s %s: intraday oi is not long plus short" % (t, x)):
                continue
            src_ = point_source(x, t)
            if k.ok(src_ is not None, "market/%s %s: no snapshot for the intraday point" % (t, x)):
                want = intraday_ratio(src_)
                k.ok((it["ls_ratio"][j] is None) == (want is None) and (want is None or abs(it["ls_ratio"][j] - want) <= 6e-5),
                     "market/%s %s: intraday ls_ratio %s, the snapshot's own figures give %s" % (t, x, it["ls_ratio"][j], want))
            k.ok(all(it[y][j] is None or 0 <= it[y][j] <= MAX_SPREAD_BPS / 2 + 0.01 for y in ("slip1k_bps", "slip100k_bps", "slip1m_bps")),
                 "market/%s %s: intraday slip outside the two-sided range" % (t, x))
            k.ok(it["fin_long_ann"][j] is None and it["fin_short_ann"][j] is None if f["type"] == "perp" else it["funding_ann"][j] is None,
                 "market/%s %s: intraday rate of the wrong instrument" % (t, x))
            a_ = intra_group.setdefault(x, {}).setdefault(gkey, [0, 0])
            a_[0] += c(lg_)
            a_[1] += c(sh_)
        # daily figure = the intraday point at the day's boundary snapshot
        for i, ds in enumerate(f["dates"]):
            rc = recent.get(ds)
            if not rc or rc["bts"] not in pos:
                continue
            j = pos[rc["bts"]]
            for y in ("vol24h", "oi", "oi_long", "oi_short", "ls_ratio", "funding_ann", "fin_long_ann", "fin_short_ann"):
                k.ok(f[y][i] == it[y][j], "market/%s %s: daily %s %s differs from the intraday point at %s (%s)"
                     % (t, ds, y, f[y][i], rc["bts"], it[y][j]))
            sample = [jj for jj, x in enumerate(ts_) if x == rc["bts"] or rc["lo"] < datetime.strptime(x, "%Y-%m-%dT%H:%MZ") <= rc["hi"]]
            if len(sample) == rc["samples"]:        # every snapshot of the day is still in the window
                for y in ("slip1k_bps", "slip100k_bps", "slip1m_bps"):
                    med = median([it[y][jj] for jj in sample if it[y][jj] is not None])
                    k.ok((f[y][i] is None) == (med is None) and (med is None or abs(f[y][i] - med) <= 0.0101),
                         "market/%s %s: daily %s %s, median of the day's intraday points %s" % (t, ds, y, f[y][i], med))
        # the latest table is the newest intraday point
        lr = latest_row.get(t)
        if lr and ts_ and ts_[-1] == latest_stamp:
            for y in INTRADAY_KEYS[1:]:
                k.ok(lr[y] == it[y][-1], "markets_latest %s: %s %s differs from the newest intraday point %s" % (t, y, lr[y], it[y][-1]))
    # cross-ties: per-market files against oi_daily, olp_market and markets_listed on Omni days
    olp = data["olp_market.json"]
    net_at = dict(zip(olp["dates"], olp["net_long"]["total"]))
    listed_at = {d: t for d, t, s in zip(ml["dates"], ml["total"], ml["src"]) if s == 1}
    for i, ds in enumerate(o["dates"]):
        if o["src"][i] not in (0, TEAM):
            continue
        a = per_day.get(ds)
        if not k.ok(a is not None, "oi_daily %s: Omni or Variational day with no per-market files" % ds):
            continue
        k.ok(a[0] == c(o["long"][i]) and a[1] == c(o["short"][i]), "oi_daily %s: long/short do not tie to market files" % ds)
        if o["src"][i] == 0 or ds in net_at:        # olp_market and markets_listed hold our own snapshot days
            k.ok(ds in net_at and c(net_at[ds]) == a[0] - a[1], "olp_market %s: net long does not tie to oi_daily" % ds)
            k.ok(listed_at.get(ds) == a[2], "markets_listed %s: %s listed, %d market files" % (ds, listed_at.get(ds), a[2]))

    # ---- swap_pairs
    e = data["swap_pairs.json"]
    k.as_of("swap_pairs", e)
    keys = [x["key"] for x in e["pairs"]]
    k.ok(len(keys) == len(set(keys)) and len(keys) > 0, "swap_pairs: pair keys")
    cfg_pairs = read_json(os.path.join(CONFIG, "pairs.json"))["pairs"]
    k.ok([(x["key"], x["perp"], x["swap"]) for x in e["pairs"]] == [(x["key"], x["perp"], x["swap"]) for x in cfg_pairs],
         "swap_pairs: pairs differ from config/pairs.json")
    for x in e["pairs"]:
        pc, sc = cfg_all.get(x["perp"], {}), cfg_all.get(x["swap"], {})
        k.ok(pc.get("group") == "tradfi_perp" and sc.get("group") == "tradfi_swap",
             "swap_pairs %s: legs are not a TradFi perpetual and a swap" % x["key"])
    n = len(e["dates"])
    k.dates("swap_pairs", e["dates"])
    for leg in ("perp", "swap"):
        k.ok(sorted(e[leg]) == ["ba100k", "carry"] and all(sorted(e[leg][f_]) == sorted(keys) for f_ in e[leg]),
             "swap_pairs: %s series keys" % leg)
        k.same_len("swap_pairs." + leg, n, dict({"ba." + x: e[leg]["ba100k"][x] for x in keys},
                   **{"carry." + x: e[leg]["carry"][x] for x in keys}))
    k.same_len("swap_pairs", n, {"approx": e["approx"]})
    for x in e["pairs"]:
        key = x["key"]
        try:
            pf = read_json(os.path.join(OUT, "market", x["perp"] + ".json"))
            sf = read_json(os.path.join(OUT, "market", x["swap"] + ".json"))
        except (OSError, ValueError):
            k.ok(False, "swap_pairs %s: leg file missing" % key)
            continue
        fa = dict(zip(pf["dates"], pf["funding_ann"]))
        sa = dict(zip(sf["dates"], sf["fin_long_ann"]))
        for i, ds in enumerate(e["dates"]):
            pb, sb = e["perp"]["ba100k"][key][i], e["swap"]["ba100k"][key][i]
            k.ok((pb is None) == (sb is None), "swap_pairs %s %s: one bid-ask leg without the other" % (key, ds))
            k.ok(all(y is None or 0 <= y <= MAX_SPREAD_BPS + 0.01 for y in (pb, sb)), "swap_pairs %s %s: bid-ask range" % (key, ds))
            # carry on one actual/365 basis: the perpetual as given, the swap's API rate (x 360) restated
            want_p = fa.get(ds)
            want_s = None if sa.get(ds) is None else sa[ds] * 365.0 / 360.0
            for got, want, leg in ((e["perp"]["carry"][key][i], want_p, "perpetual"), (e["swap"]["carry"][key][i], want_s, "swap")):
                k.ok((got is None) == (want is None) and (got is None or abs(got - want) <= 2e-6),
                     "swap_pairs %s %s: %s carry %s, market file gives %s" % (key, ds, leg, got, want))
    labels = [r_[0] for r_ in RANGES]
    if k.ok(list(e.get("range", {})) == labels, "swap_pairs: range keys %s" % list(e.get("range", {}))) and e["dates"]:
        last = date.fromisoformat(e["dates"][-1])
        for label, span_ in RANGES:
            span_ = span_of(span_, last)
            idx = [i for i, ds in enumerate(e["dates"]) if span_ is None or (last - date.fromisoformat(ds)).days < span_]
            for key in keys:
                got = e["range"][label].get(key) or {}
                ba = [(e["perp"]["ba100k"][key][i], e["swap"]["ba100k"][key][i]) for i in idx if e["perp"]["ba100k"][key][i] is not None]
                ca = [(e["perp"]["carry"][key][i], e["swap"]["carry"][key][i]) for i in idx
                      if e["perp"]["carry"][key][i] is not None and e["swap"]["carry"][key][i] is not None]
                want = {"perp_ba100k": median([y[0] for y in ba]), "swap_ba100k": median([y[1] for y in ba]),
                        "perp_carry": median([y[0] for y in ca]), "swap_carry": median([y[1] for y in ca])}
                k.ok(got.get("n") == len(ba), "swap_pairs range %s %s: n %s, dates give %d" % (label, key, got.get("n"), len(ba)))
                for f_, w_ in want.items():
                    g_ = got.get(f_)
                    k.ok((g_ is None) == (w_ is None) and (g_ is None or abs(g_ - w_) <= 0.0051),
                         "swap_pairs range %s %s: %s %s, dates give %s" % (label, key, f_, g_, w_))
    k.ok(not os.path.exists(os.path.join(OUT, "execution_pairs.json")), "execution_pairs.json still present (replaced by swap_pairs.json)")

    # ---- olp_market
    k.as_of("olp_market", olp)
    n = len(olp["dates"])
    k.dates("olp_market", olp["dates"])
    k.same_len("olp_market", n, dict({"total": olp["net_long"]["total"], "matched_share": olp["matched_share"],
               "approx": olp["approx"]}, **{g: olp["net_long"]["group"][g] for g in olp["net_long"]["group"]}))
    k.ok(sorted(olp["net_long"]["group"]) == sorted(GROUPS), "olp_market: group keys")
    k.ok("sources" not in olp, "olp_market: sources present")
    own_dates = []
    for i, ds in enumerate(olp["dates"]):
        own_dates.append(ds)
        k.ok(sum(c(olp["net_long"]["group"][g][i]) for g in GROUPS) == c(olp["net_long"]["total"][i]),
             "olp_market %s: groups do not sum to total" % ds)
        ms = olp["matched_share"][i]
        k.ok(ms is not None and 0 <= ms <= 1, "olp_market %s: matched_share %s" % (ds, ms))
    # the snapshot-daily files share their dates
    k.ok(own_dates == e["dates"], "olp_market and swap_pairs dates differ")

    # ---- tradfi
    tf = data["tradfi.json"]
    k.as_of("tradfi", tf)
    n = len(tf["dates"])
    k.dates("tradfi", tf["dates"])
    k.ok(sorted(tf["volume_cls"]) == sorted(TRADFI_CLASSES) and sorted(tf["oi_cls"]) == sorted(TRADFI_CLASSES), "tradfi: class keys")
    k.same_len("tradfi", n, dict({"share_volume": tf["share_volume"], "share_oi": tf["share_oi"], "approx": tf["approx"]},
               **{"v." + x: tf["volume_cls"][x] for x in tf["volume_cls"]}, **{"o." + x: tf["oi_cls"][x] for x in tf["oi_cls"]}))
    for inst_key in ("volume_inst", "oi_inst"):
        if k.ok(sorted(tf.get(inst_key, {})) == ["perp", "swap"], "tradfi: %s keys" % inst_key):
            k.same_len("tradfi." + inst_key, n, tf[inst_key])
    k.ok("sources" not in tf, "tradfi: sources present")
    for label, cls_key, share_key, src in (("volume", "volume_cls", "share_volume", v), ("oi", "oi_cls", "share_oi", o)):
        at = {ds: i for i, ds in enumerate(src["dates"])}
        split_dates = {ds for ds, g in zip(src["dates"], src["group"]["tradfi_perp"]) if g is not None}
        # split days before the first TradFi listing hold only zeros and may be left out; every later one is there
        missing = split_dates - set(tf["dates"])
        k.ok(all(first_tf and d_ < first_tf and c(src["group"]["tradfi_perp"][at[d_]]) + c(src["group"]["tradfi_swap"][at[d_]]) == 0
                 for d_ in missing), "tradfi: %s split dates missing from the file: %s" % (label, sorted(missing)[-3:]))
        for i, ds in enumerate(tf["dates"]):
            vals = [tf[cls_key][x][i] for x in TRADFI_CLASSES]
            share = tf[share_key][i]
            if ds not in split_dates:
                inst = tf.get("oi_inst" if label == "oi" else "volume_inst") or {}
                k.ok(share is None and all(x is None for x in vals)
                     and inst.get("perp", [None] * n)[i] is None and inst.get("swap", [None] * n)[i] is None,
                     "tradfi %s: %s present without a split" % (ds, label))
                continue
            j = at[ds]
            part = c(src["group"]["tradfi_perp"][j]) + c(src["group"]["tradfi_swap"][j])
            if not k.ok(all(x is not None and x >= 0 for x in vals), "tradfi %s: %s class null or negative" % (ds, label)):
                continue
            k.ok(sum(c(x) for x in vals) == part, "tradfi %s: %s classes sum to %.2f, TradFi groups are %.2f"
                 % (ds, label, sum(vals), part / 100.0))
            inst = tf.get(label + "_inst") or tf.get("oi_inst" if label == "oi" else "volume_inst") or {}
            ip, isw = inst.get("perp", [None] * n)[i], inst.get("swap", [None] * n)[i]
            k.ok(ip is not None and isw is not None and c(ip) == c(src["group"]["tradfi_perp"][j])
                 and c(isw) == c(src["group"]["tradfi_swap"][j]) and c(ip) + c(isw) == part,
                 "tradfi %s: %s by instrument does not sum to the TradFi total" % (ds, label))
            k.ok(share is not None and 0 <= share <= 1 and ratio_ok(share, part, c(src["total"][j])),
                 "tradfi %s: share of %s %s" % (ds, label, share))
    # seven-day shares: recomputed from the daily figures, null unless all seven calendar days have one; a day before the
    # first TradFi listing counts with TradFi at zero (volume_daily's total, a share of zero where oi_daily has a total)
    if k.ok(isinstance(tf.get("share_volume_7d"), list) and isinstance(tf.get("share_oi_7d"), list)
            and len(tf["share_volume_7d"]) == n == len(tf["share_oi_7d"]), "tradfi: seven-day shares missing or wrong length"):
        tf_at = {ds: i for i, ds in enumerate(tf["dates"])}
        v_total = dict(zip(v["dates"], v["total"]))
        o_total = dict(zip(o["dates"], o["total"]))
        before = lambda x: bool(first_tf) and x < first_tf
        for i, ds in enumerate(tf["dates"]):
            d0 = date.fromisoformat(ds)
            win = [(d0 - timedelta(days=x)).isoformat() for x in range(7)]
            js = [tf_at.get(x) for x in win]
            full = not before(ds) and all(j is not None or before(x) for x, j in zip(win, js))
            num = den = 0
            okv = oko = full
            sh = []
            if full:
                for x, j in zip(win, js):
                    if before(x):
                        okv = okv and v_total.get(x) is not None
                        den += c(v_total.get(x))
                        oko = oko and o_total.get(x) is not None
                        sh.append(0.0)
                        continue
                    if tf["volume_inst"]["perp"][j] is None or v_total.get(x) is None:
                        okv = False
                    else:
                        num += c(tf["volume_inst"]["perp"][j]) + c(tf["volume_inst"]["swap"][j])
                        den += c(v_total[x])
                    if tf["share_oi"][j] is None:
                        oko = False
                    else:
                        sh.append(tf["share_oi"][j])
            got_v, got_o = tf["share_volume_7d"][i], tf["share_oi_7d"][i]
            k.ok((got_v is None) == (not okv) and (got_v is None or (0 <= got_v <= 1 and ratio_ok(got_v, num, den))),
                 "tradfi %s: share_volume_7d %s" % (ds, got_v))
            # the two sums the share divides, which the drill-down panel prints
            b7 = tf.get("volume_7d") or {}
            bt, ba = (b7.get("tradfi") or [None] * n)[i], (b7.get("all") or [None] * n)[i]
            k.ok((bt is None and ba is None) if got_v is None else (bt is not None and ba is not None and c(bt) == num and c(ba) == den),
                 "tradfi %s: volume_7d %s / %s, the daily figures give %s / %s" % (ds, bt, ba, num / 100.0, den / 100.0))
            k.ok((got_o is None) == (not oko) and (got_o is None or (0 <= got_o <= 1 and abs(got_o - sum(sh) / 7.0) <= 6e-5)),
                 "tradfi %s: share_oi_7d %s" % (ds, got_o))
    ls = tf["listed"]
    m_ = len(ls["dates"])
    k.dates("tradfi.listed", ls["dates"])
    k.same_len("tradfi.listed", m_, dict({"src": ls["src"]}, **{x: ls[x] for x in TRADFI_CLASSES}))
    k.ok(all(x in ("announcement", "omni") for x in ls["src"]), "tradfi.listed: src values")
    first_omni = ls["src"].index("omni") if "omni" in ls["src"] else m_
    k.ok(all(x == "announcement" for x in ls["src"][:first_omni]) and all(x == "omni" for x in ls["src"][first_omni:]),
         "tradfi.listed: announcement dates after the first snapshot date")
    for x in TRADFI_CLASSES:
        col = ls[x]
        k.ok(all(isinstance(y, int) and y >= 0 for y in col), "tradfi.listed: %s not a count" % x)
        k.ok(all(a <= b for a, b in zip(col[:first_omni], col[1:first_omni])), "tradfi.listed: %s falls in the announcement-built part" % x)
    evd = ls.get("evidence") or {}
    if k.ok(sorted(evd) == ["announcement", "report", "snapshot"], "tradfi.listed: evidence keys"):
        k.same_len("tradfi.listed.evidence", m_, evd)
        for i in range(m_):
            k.ok(sum(evd[x][i] for x in evd) == sum(ls[x][i] for x in TRADFI_CLASSES),
                 "tradfi.listed %s: evidence mix does not sum to the class counts" % ls["dates"][i])
            k.ok(i >= first_omni or evd["snapshot"][i] == 0, "tradfi.listed %s: snapshot evidence before the first snapshot" % ls["dates"][i])
    cfg_l = read_json(os.path.join(CONFIG, "classification.json"))["listings"]
    for t_, e_ in cfg_l.items():
        if e_["group"] in TRADFI_GROUPS:
            l_ = e_.get("listed") or {}
            k.ok(l_.get("evidence") in ("announcement", "report", "snapshot") and DATE.match(str(l_.get("date", "")))
                 and l_.get("source"), "classification %s: listing evidence missing" % t_)
    for i in range(first_omni, m_):
        want = tf_listed.get(ls["dates"][i], {x: 0 for x in TRADFI_CLASSES})
        k.ok(all(ls[x][i] == want[x] for x in TRADFI_CLASSES), "tradfi.listed %s: counts do not match the market files" % ls["dates"][i])

    # ---- concentration
    cc = data["concentration.json"]
    k.as_of("concentration", cc)
    k.dates("concentration", cc["dates"])
    k.same_len("concentration", len(cc["dates"]), {"top10_share": cc["top10_share"], "approx": cc["approx"]})
    for ds, share in zip(cc["dates"], cc["top10_share"]):
        vs = sorted(vols.get(ds, []), reverse=True)
        k.ok(ratio_ok(share, sum(vs[:10]), sum(vs)) and (share is None or 0 < share <= 1),
             "concentration %s: top10_share %s, market files give %s" % (ds, share, sum(vs[:10]) / float(sum(vs)) if sum(vs) else None))
    k.ok(cc["dates"] == olp_dates, "concentration: dates differ from the other snapshot-daily files")

    # ---- spread_majors
    sm = data["spread_majors.json"]
    k.as_of("spread_majors", sm)
    k.ok(sm["sources"] == ["omni"], "spread_majors: sources")
    k.ok(sorted(sm["ba100k_bps"]) == ["BTC", "ETH", "HYPE", "SOL"], "spread_majors: tickers")
    k.dates("spread_majors", sm["dates"])
    k.same_len("spread_majors", len(sm["dates"]), dict({"src": sm["src"], "approx": sm["approx"]},
               **{x: sm["ba100k_bps"][x] for x in sm["ba100k_bps"]}))
    for x in sm["ba100k_bps"]:
        try:
            mf = read_json(os.path.join(OUT, "market", x + "-PERP.json"))
            own = dict(zip(mf["dates"], mf["ba100k_bps"]))
        except (OSError, ValueError):
            own = {}
        for i, ds in enumerate(sm["dates"]):
            val = sm["ba100k_bps"][x][i]
            k.ok(val is None or 0 < val <= MAX_SPREAD_BPS + 0.01, "spread_majors %s %s: %s outside the two-sided range" % (x, ds, val))
            # our own dates repeat the market file's daily median
            k.ok(sm["src"][i] == 0 and val == own.get(ds), "spread_majors %s %s: %s, market file gives %s" % (x, ds, val, own.get(ds)))
    k.ok(sm["dates"] == olp_dates, "spread_majors: own dates differ from the snapshot days")

    # ---- markets_scope
    ms_ = data["markets_scope.json"]
    k.as_of("markets_scope", ms_)
    k.ok(ms_["sources"] == ["own"], "markets_scope: sources %s" % ms_["sources"])
    want_scopes = ["all.all", "all.perp", "all.swap", "crypto.all", "crypto.perp", "tradfi.all", "tradfi.perp", "tradfi.swap"]
    sc = ms_["scopes"]
    # each scope on its own (markets_scope/<scope>.json): the same block, as_of, sources and notes, and no other file
    sdir = os.path.join(OUT, "markets_scope")
    own = sorted(f[:-5] for f in os.listdir(sdir) if f.endswith(".json")) if os.path.isdir(sdir) else []
    k.ok(own == sorted(sc), "markets_scope/: files %s, the scopes are %s" % (own, sorted(sc)))
    for name in own:
        one = read_json(os.path.join(sdir, name + ".json"))
        k.ok(one == {"as_of": ms_["as_of"], "sources": ms_["sources"], "notes": ms_["notes"], "scope": sc.get(name)},
             "markets_scope/%s.json differs from its scope in markets_scope.json" % name)
    if k.ok(list(sc) == want_scopes, "markets_scope: scopes %s" % list(sc)):
        k.ok(sc["crypto.all"] == sc["crypto.perp"], "markets_scope: crypto.all and crypto.perp differ")
        k.ok(sc["all.swap"] == sc["tradfi.swap"], "markets_scope: all.swap and tradfi.swap differ")
        group_bands = {"all.all": ["all_crypto", "crypto_majors", "other_crypto", "tradfi_perp", "swap"],
                       "all.perp": ["all_crypto", "crypto_majors", "other_crypto", "tradfi_perp"],
                       "crypto.all": ["all_crypto", "crypto_majors", "other_crypto"],
                       "crypto.perp": ["all_crypto", "crypto_majors", "other_crypto"],
                       "tradfi.all": ["tradfi_perp", "swap"]}
        members = {"all.all": GROUPS, "all.perp": GROUPS[:3], "all.swap": ["tradfi_swap"], "crypto.all": GROUPS[:2],
                   "crypto.perp": GROUPS[:2], "tradfi.all": GROUPS[2:], "tradfi.perp": ["tradfi_perp"], "tradfi.swap": ["tradfi_swap"]}
        mfiles = {}
        for t_ in tick:
            try:
                mfiles[t_] = read_json(os.path.join(OUT, "market", t_ + ".json"))
            except (OSError, ValueError):
                pass
        at = {}
        for name in want_scopes:
            s_ = sc[name]
            nd = len(s_["dates"])
            k.dates("markets_scope." + name, s_["dates"])
            bands = group_bands.get(name) or [x for x in TRADFI_CLASSES if any(
                e_["group"] in members[name] and e_["cls"] == x for e_ in cfg_all.values())]
            k.ok(list(s_["volume"]["bands"]) == bands and list(s_["oi"]["bands"]) == bands, "markets_scope %s: band keys" % name)
            series = dict({"src": s_["src"], "approx": s_["approx"], "v.total": s_["volume"]["total"], "o.total": s_["oi"]["total"],
                           "long": s_["long"], "short": s_["short"], "listed": s_["listed"], "top10": s_["top10_share"],
                           "ls_ratio": s_.get("ls_ratio")},
                          **{"v." + b_: s_["volume"]["bands"][b_] for b_ in s_["volume"]["bands"]},
                          **{"o." + b_: s_["oi"]["bands"][b_] for b_ in s_["oi"]["bands"]})
            # funding and quoted slippage per listing left the Markets page (2 Dec 2026): the scope carries neither
            k.ok(not any(x in s_ for x in ("funding", "slippage", "slippage_1k", "slippage_1m")),
                 "markets_scope %s: funding or slippage series, which no card reads" % name)
            k.same_len("markets_scope." + name, nd, series)
            k.ok(all(x in range(len(ms_["sources"])) for x in s_["src"]), "markets_scope %s: src index" % name)
            for i, ds in enumerate(s_["dates"]):
                for part in ("volume", "oi"):
                    tot = s_[part]["total"][i]
                    vals = [s_[part]["bands"][b_][i] for b_ in bands if b_ != "all_crypto"]
                    k.ok(tot is None or tot >= 0, "markets_scope %s %s: negative %s" % (name, ds, part))
                    ac = s_[part]["bands"]["all_crypto"][i] if "all_crypto" in bands else None
                    if ac is not None:
                        # before the first TradFi listing, with no split of crypto: the whole total, the other bands null
                        k.ok(first_tf and ds < first_tf and tot is not None and c(ac) == c(tot) and all(x is None for x in vals),
                             "markets_scope %s %s: %s all_crypto %s on a day it does not hold the whole total" % (name, ds, part, ac))
                    elif any(x is not None for x in vals):
                        k.ok(tot is not None and all(x is not None and x >= 0 for x in vals) and sum(c(x) for x in vals) == c(tot),
                             "markets_scope %s %s: %s bands do not sum to the total" % (name, ds, part))
                lg, sh, ot = s_["long"][i], s_["short"][i], s_["oi"]["total"][i]
                k.ok((lg is None) == (sh is None) and (lg is None or (ot is not None and c(lg) + c(sh) == c(ot))),
                     "markets_scope %s %s: long + short != open interest" % (name, ds))
                lsr = s_["ls_ratio"][i]
                k.ok(lsr is None if (lg is None or sh is None or c(sh) == 0) else ratio_ok(lsr, c(lg), c(sh)),
                     "markets_scope %s %s: ls_ratio %s is not long over short" % (name, ds, lsr))
                t10 = s_["top10_share"][i]
                k.ok(t10 is None or 0 < t10 <= 1, "markets_scope %s %s: top10_share %s" % (name, ds, t10))
                # zero is a true count: a snapshot from before a scope's first listing (TradFi on 22 Jan 2026) lists none
                k.ok(s_["listed"][i] is None or (isinstance(s_["listed"][i], int) and s_["listed"][i] >= 0), "markets_scope %s %s: listed" % (name, ds))
                k.ok(s_["volume"]["total"][i] is not None or ot is not None or s_["listed"][i] is not None,
                     "markets_scope %s %s: empty date" % (name, ds))
            at[name] = {ds: i for i, ds in enumerate(s_["dates"])}
            si_ = s_.get("intraday")
            want_keys = ["ts", "oi", "long", "short", "ls_ratio"]
            if k.ok(isinstance(si_, dict) and list(si_) == want_keys, "markets_scope %s: intraday keys" % name):
                nts = len(si_["ts"])
                k.ok(si_["ts"] == intra_ts, "markets_scope %s: intraday ts differ from the market files" % name)
                arrays = {"oi": si_["oi"], "long": si_["long"], "short": si_["short"], "ls_ratio": si_["ls_ratio"]}
                k.same_len("markets_scope.%s intraday" % name, nts, arrays)
                for j, x in enumerate(si_["ts"]):
                    lg_, sh_ = si_["long"][j], si_["short"][j]
                    want_ = [sum(intra_group.get(x, {}).get(g_, [0, 0])[z] for g_ in members[name]) for z in (0, 1)]
                    k.ok(lg_ is not None and sh_ is not None and [c(lg_), c(sh_)] == want_,
                         "markets_scope %s %s: intraday long/short differ from the market files' sum" % (name, x))
                    k.ok(si_["oi"][j] is not None and c(si_["oi"][j]) == c(lg_) + c(sh_), "markets_scope %s %s: intraday oi is not long plus short" % (name, x))
                    k.ok(ratio_ok(si_["ls_ratio"][j], c(lg_), c(sh_)), "markets_scope %s %s: intraday ls_ratio" % (name, x))
                # daily figure = the intraday point at the day's boundary snapshot, on our own days
                ipos = {x: j for j, x in enumerate(si_["ts"])}
                for ds, rc in recent.items():
                    i = at[name].get(ds)
                    if i is None or s_["src"][i] != 0 or rc["bts"] not in ipos or s_["long"][i] is None:
                        continue
                    j = ipos[rc["bts"]]
                    k.ok(s_["oi"]["total"][i] == si_["oi"][j] and s_["long"][i] == si_["long"][j] and s_["short"][i] == si_["short"][j]
                         and s_["ls_ratio"][i] == si_["ls_ratio"][j],
                         "markets_scope %s %s: daily open interest, long, short or ratio differs from the intraday point at %s" % (name, ds, rc["bts"]))
            # our snapshot days: listings and concentration repeat the market files
            # a scope starts on the first day one of its markets has a row, or (with no rows) the first day it has volume,
            # open interest or listings; a snapshot day may be absent only before that day, holding none of its markets
            files_in = scope_files(mfiles.values(), members[name])
            first_row = min((f_["dates"][0] for f_ in files_in), default=None)
            if s_["dates"]:
                d0 = s_["dates"][0]
                k.ok(first_row is None or d0 <= first_row, "markets_scope %s: starts %s, after its first market's row %s" % (name, d0, first_row))
                k.ok(any(d0 in f_["dates"] for f_ in files_in) or bool(s_["volume"]["total"][0] or s_["oi"]["total"][0] or s_["listed"][0]),
                     "markets_scope %s: its first day %s holds none of its markets" % (name, d0))
            for ds in olp_dates:
                i = at[name].get(ds)
                if i is None:
                    k.ok(bool(s_["dates"]) and ds < s_["dates"][0] and not any(ds in f_["dates"] for f_ in files_in),
                         "markets_scope %s: snapshot day %s missing" % (name, ds))
                    continue
                inscope = [f_ for f_ in files_in if ds in f_["dates"]]
                k.ok(s_["listed"][i] == len(inscope), "markets_scope %s %s: listed %s, market files %d" % (name, ds, s_["listed"][i], len(inscope)))
                vs = sorted((c(f_["vol24h"][f_["dates"].index(ds)]) for f_ in inscope), reverse=True)
                k.ok(ratio_ok(s_["top10_share"][i], sum(vs[:10]), sum(vs)), "markets_scope %s %s: top10_share %s" % (name, ds, s_["top10_share"][i]))
            # a TradFi scope's listings before the first snapshot never fall
            pre = [x for ds, x in zip(s_["dates"], s_["listed"]) if olp_dates and ds < olp_dates[0] and x is not None]
            k.ok(all(a <= b for a, b in zip(pre, pre[1:])), "markets_scope %s: listed falls before the first snapshot" % name)
            k.ok(name.startswith("tradfi") or name == "all.swap" or not pre, "markets_scope %s: listed before the first snapshot" % name)
            k.ok(all(x == 0 for x in s_["src"]), "markets_scope %s: a date not from this site's own sources" % name)

        def val(name, part, ds):
            i = at[name].get(ds)
            return None if i is None else c(sc[name][part]["total"][i]) if sc[name][part]["total"][i] is not None else None

        aa = sc["all.all"]
        for part, src in (("volume", v), ("oi", o)):
            ref = {ds: x for ds, x in zip(src["dates"], src["total"]) if x is not None}
            k.ok(set(ref) <= set(aa["dates"]), "markets_scope all.all: %s dates missing" % part)
            for ds, x in ref.items():
                k.ok(val("all.all", part, ds) == c(x), "markets_scope all.all %s: %s total differs from %s_daily" % (ds, part, part))
            for ds in aa["dates"]:
                a_, pp, ss = val("all.all", part, ds), val("all.perp", part, ds), val("all.swap", part, ds)
                cr, tfa, tp_, ts_ = val("crypto.all", part, ds), val("tradfi.all", part, ds), val("tradfi.perp", part, ds), val("tradfi.swap", part, ds)
                k.ok(pp is None or a_ is None or pp + (ss or 0) == a_, "markets_scope %s: all.perp + all.swap != all.all (%s)" % (ds, part))
                k.ok(cr is None or tfa is None or a_ is None or cr + tfa == a_, "markets_scope %s: crypto + tradfi != all (%s)" % (ds, part))
                k.ok(tfa is None or tp_ is None or tp_ + (ts_ or 0) == tfa, "markets_scope %s: tradfi.perp + tradfi.swap != tradfi.all (%s)" % (ds, part))
                k.ok((tfa is None) == (tp_ is None), "markets_scope %s: tradfi.all without tradfi.perp (%s)" % (ds, part))
        for ds, lg, sh in zip(o["dates"], o["long"], o["short"]):
            i = at["all.all"].get(ds)
            k.ok(i is None or (aa["long"][i] == lg and aa["short"][i] == sh), "markets_scope all.all %s: long/short differ from oi_daily" % ds)
        tfj = {ds: i for i, ds in enumerate(tf["dates"])}
        for ds, i in tfj.items():
            for part, inst in (("volume", "volume_inst"), ("oi", "oi_inst")):
                if tf[inst]["perp"][i] is None:
                    continue
                if val("tradfi.perp", part, ds) is None and first_tf and ds < first_tf:
                    # our own day before the first TradFi listing: tradfi.json keeps its zeros, the TradFi scopes start later
                    k.ok(c(tf[inst]["perp"][i]) == 0 and c(tf[inst]["swap"][i]) == 0,
                         "markets_scope %s: TradFi %s before the first TradFi listing is not zero in tradfi.json" % (ds, part))
                    continue
                k.ok(val("tradfi.perp", part, ds) == c(tf[inst]["perp"][i]) and (val("tradfi.swap", part, ds) or 0) == c(tf[inst]["swap"][i]),
                     "markets_scope %s: TradFi %s by instrument differs from tradfi.json" % (ds, part))
        cc_at = dict(zip(data["concentration.json"]["dates"], data["concentration.json"]["top10_share"]))
        for ds, x in cc_at.items():
            k.ok(aa["top10_share"][at["all.all"][ds]] == x, "markets_scope all.all %s: top10_share differs from concentration.json" % ds)

    # ---- events
    ev = data["events.json"]
    k.ok(isinstance(ev, list) and 0 < len(ev) <= 5, "events: must be a list of at most five")
    cited = {(e_["date"], e_["label"]): e_ for e_ in read_json(os.path.join(CONFIG, "events.json"))["events"]}
    if isinstance(ev, list):
        for x in ev:
            k.ok(sorted(x) == ["date", "label"] and DATE.match(x["date"]) and len(x["label"].split()) <= 3,
                 "events: bad entry %s" % x)
            src_ = cited.get((x.get("date"), x.get("label")), {})
            k.ok(src_.get("verified") == "direct" and str(src_.get("source", "")).startswith("https://"),
                 "events: %s has no directly dated source in config/events.json" % x.get("label"))

    # ---- funding_map (Execution's funding heatmap): the most traded perpetuals over the last 30 days, end-of-day funding
    fm = data["funding_map.json"]
    k.as_of("funding_map", fm)
    last_ = max((d_[0][-1] for d_ in perp_series.values()), default=None)
    if last_ is not None:
        win_ = fm.get("window_days")
        since_ = (date.fromisoformat(last_) - timedelta(days=(win_ or 30) - 1)).isoformat()
        vol_ = {t: round(sum(v or 0 for d, v in zip(ds_, vs_) if since_ <= d <= last_), 2) for t, (ds_, vs_, _) in perp_series.items()}
        ord_ = sorted((t for t in vol_ if vol_[t] > 0), key=lambda t: (-vol_[t], t))
        grp_ = {"all": None, "crypto": ("crypto_majors", "other_crypto", "unclassified"), "tradfi_perp": ("tradfi_perp",)}
        want_ = {g: [t for t in ord_ if m_ is None or perp_group.get(t) in m_][:15] for g, m_ in grp_.items()}
        k.ok(win_ == 30 and fm.get("groups") == want_, "funding_map: groups %s, the market files' 30-day leaders %s" % (fm.get("groups"), want_))
        k.ok(fm["tickers"] == [t for t in ord_ if any(t in v for v in want_.values())], "funding_map: tickers are not the groups' union by volume")
        k.ok(fm["vol_window"] == {t: vol_[t] for t in fm["tickers"] if t in vol_}, "funding_map: vol_window does not tie to the market files")
        k.dates("funding_map", fm["dates"], contiguous=True)
        k.ok(not fm["dates"] or fm["dates"][-1] == last_, "funding_map: last date %s, the market files end %s" % (fm["dates"][-1] if fm["dates"] else None, last_))
        for t in fm["tickers"]:
            got_ = fm["rate"].get(t) or []
            have_ = dict(zip(perp_series[t][0], perp_series[t][2])) if t in perp_series else {}
            k.ok(len(got_) == len(fm["dates"]) and all(v == have_.get(d) for d, v in zip(fm["dates"], got_)),
                 "funding_map %s: rates differ from market/%s.json" % (t, t))
        firsts_ = [d for t in fm["tickers"] if t in perp_series for d, v in zip(perp_series[t][0], perp_series[t][2])
                   if v is not None and d >= "2026-01-24"]
        k.ok(not firsts_ or fm["dates"][0] == min(firsts_), "funding_map: first date is not the first rate")

    # Re-read only the heatmap's columns from the written files, never from the raw store.
    latest_ = data["markets_latest.json"]
    through_ = datetime.strptime(latest_["as_of"], "%Y-%m-%dT%H:%M:%SZ")
    k.ok(fm.get("avg7d_as_of") == latest_["as_of"], "funding_map: trailing funding ends at a different snapshot")
    for field in ("avg7d", "avg7d_count"):
        k.ok(set(fm.get(field) or {}) == leaders, "funding_map: wrong %s markets" % field)
    for ticker in leaders:
        mean, count = outputs._funding_week(funding_inputs.get(ticker, {}), through_)
        k.ok((fm.get("avg7d") or {}).get(ticker) == mean and (fm.get("avg7d_count") or {}).get(ticker) == count,
             "funding_map %s: 7-day mean or observation count differs from intraday" % ticker)
    end_ = max([last_ or ""] + [f["dates"][-1] for f in funding_inputs.values() if f.get("dates")])
    k.ok(fm.get("swaps") == outputs._swap_financing(funding_inputs, latest_, end_),
         "funding_map: active swaps, daily financing or order differs from market files")

    # ---- meta
    me = data["meta.json"]
    k.ok("fixture" not in me, "meta: fixture file still in place")
    base_keys = ["built_at", "code", "data_as_of", "publication_date", "article_url", "split_start",
                 "continuous_start", "stale_after_minutes", "sources"]
    k.ok(list(me) == base_keys, "meta: keys %s" % list(me))
    k.ok(me.get("code") == outputs.code_stamp(), "meta: code is the stamp of the page's code (%s)" % me.get("code"))
    for name, d_ in (("olp_market", olp), ("tradfi", tf)):
        k.ok("sources" not in d_ and "src" not in d_, "%s: source tags present" % name)
    k.ok(sorted(me["sources"]) == sorted(["omni", "onchain", "onchain_block", "reports",
                                           "defillama", "polymarket", "hyperliquid", "telegram"]), "meta: source keys")
    for x in ("omni", "defillama"):
        k.ok(isinstance(me["sources"][x], str) and TIME.match(me["sources"][x]), "meta: sources.%s" % x)
    k.ok(me["data_as_of"] == me["sources"]["omni"] == m["as_of"], "meta: data_as_of does not match markets_latest")
    first_split = next((d for d, g in zip(v["dates"], v["group"]["crypto_majors"]) if g is not None), None)
    k.ok(me["split_start"] == first_split, "meta: split_start %s, first split %s" % (me["split_start"], first_split))
    k.ok(me["publication_date"] == "2026-11-24" and me["stale_after_minutes"] == 120, "meta: constants")

    # ---- daily files hold finished UTC days only
    today = me["built_at"][:10]
    for name, d in (("volume_daily", v), ("oi_daily", o), ("olp_market", data["olp_market.json"]), ("markets_listed", ml)):
        k.ok(d["dates"][-1] < today, "%s: last date %s is not a finished UTC day" % (name, d["dates"][-1]))
    return k
