"""Market Share (30 Nov 2026): the CoinGecko readings and daily volume (pipeline/sources/coingecko.py), the day stamp of
CoinGecko's volume charts, and the ratios in share.json (pipeline/market/share.py). No network: urlopen is a stub fed
with responses recorded on 30 Nov 2026 (tests/fixtures/coingecko/)."""
import gzip
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
import urllib.error
from datetime import datetime, timedelta
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
FIX = ROOT / "tests" / "fixtures" / "coingecko"


def _modules():
    """pipeline/sources/coingecko.py and pipeline/market/share.py, imported as test_relay_backfill.py does."""
    own = lambda k: k in ("sources", "market") or k.startswith(("sources.", "market."))
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [str(ROOT / "pipeline")] + [p for p in sys.path if Path(p or ".").resolve() != ROOT / "tools"]
    try:
        from sources import coingecko
        from market import share
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return coingecko, share


coingecko, share = _modules()


def fixture(name):
    with open(FIX / name, encoding="utf-8") as fh:
        return json.load(fh)


class FixedBasketTests(unittest.TestCase):
    def test_same_four_venues_on_each_day_and_missing_peer_recovers(self):
        levels = {"as_of": "2026-12-07", "volume_7d": {
            "dates": ["2026-12-05", "2026-12-06", "2026-12-07"],
            "omni": [0, 1.01, 1.01], "venues": [
                {"key": "unrelated", "values": [99, 99, 99]},
                {"key": "lighter", "values": [20, None, 2.22]},
                {"key": "aster", "values": [3, 3, 3]},
                {"key": "hyperliquid", "values": [4, 4, 4]}]}}
        rows = share.fixed_basket_volume(levels)["rows"]
        self.assertEqual(rows, [["2026-12-05", 0, 2700], ["2026-12-06", None, None], ["2026-12-07", 101, 1023]])


class FakeResponse:
    def __init__(self, doc):
        self.body = json.dumps(doc).encode()

    def read(self, limit=None):
        return self.body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class Seq(list):
    """Successive answers to one URL, one per call."""


class Net:
    """urlopen stub: answers by URL from a table of documents, exceptions or Seq of them, and records every call."""

    def __init__(self, table):
        self.table, self.calls, self.timeouts = table, [], []

    def __call__(self, req, timeout=None):
        url = req.full_url
        self.calls.append(url)
        self.timeouts.append(timeout)
        for key, answers in self.table.items():
            if key in url:
                a = answers.pop(0) if isinstance(answers, Seq) else answers
                if isinstance(a, Exception):
                    raise a
                return FakeResponse(a)
        raise urllib.error.URLError("no stub for %s" % url)


def http_error(code, retry_after=None):
    hdrs = {"Retry-After": str(retry_after)} if retry_after is not None else {}
    return urllib.error.HTTPError("https://api.coingecko.com/x", code, "err", hdrs, io.BytesIO(b""))


class Patched:
    """Network, sleep and clock stubbed together; sleeps advance the clock."""

    def __init__(self, table):
        self.net, self.slept, self.t = Net(table), [], 1000.0

    def __enter__(self):
        def sleep(s):
            self.slept.append(s)
            self.t += s
        self.ps = [mock.patch.object(coingecko.urllib.request, "urlopen", self.net),
                   mock.patch.object(coingecko, "_sleep", sleep), mock.patch.object(coingecko, "_clock", lambda: self.t)]
        for p in self.ps:
            p.start()
        return self

    def __exit__(self, *exc):
        for p in self.ps:
            p.stop()
        return False


NOW = datetime(2026, 11, 30, 13, 5)


class Readings(unittest.TestCase):
    def test_one_reading_keeps_every_venue_as_returned_without_the_descriptive_text(self):
        with tempfile.TemporaryDirectory() as store, Patched({"derivatives/exchanges": fixture("derivatives_exchanges.json"),
                                                              "simple/price": fixture("simple_price.json")}) as p:
            path = coingecko.take_reading(store, now=NOW, log=lambda *a: None)
            self.assertTrue(path.endswith(".json.gz"))
            with gzip.open(path, "rt", encoding="utf-8") as fh:
                doc = json.load(fh)
            raw = fixture("derivatives_exchanges.json")
            self.assertEqual(len(doc["exchanges"]), len(raw))
            for got, want in zip(doc["exchanges"], raw):
                self.assertEqual(got, {k: v for k, v in want.items() if k not in coingecko.DROP_FIELDS})
            self.assertEqual(doc["btc_usd"]["usd"], fixture("simple_price.json")["bitcoin"]["usd"])
            self.assertEqual(len(p.net.calls), 2)
            # the next publish within 20 minutes takes no reading and calls nothing
            self.assertIsNone(coingecko.take_reading(store, now=datetime.utcnow() + timedelta(minutes=5), log=lambda *a: None))
            self.assertEqual(len(p.net.calls), 2)
            rd = coingecko.load_readings(store)
            self.assertEqual(len(rd), 1)
            self.assertAlmostEqual(coingecko.venue_btc(rd[0], ["lighter", "robinhood-chain-lighter-futures"], "open_interest_btc"),
                                   sum(e["open_interest_btc"] for e in raw if e["id"] in ("lighter", "robinhood-chain-lighter-futures")))
            # a venue counts only when every one of its ids is in the reading
            self.assertIsNone(coingecko.venue_btc(rd[0], ["lighter", "no-such-id"], "open_interest_btc"))

    def test_a_429_backs_off_as_told_and_then_reads(self):
        with tempfile.TemporaryDirectory() as store, Patched({"derivatives/exchanges": Seq([http_error(429, 7), fixture("derivatives_exchanges.json")]),
                                                              "simple/price": Seq([http_error(503), fixture("simple_price.json")])}) as p:
            self.assertIsNotNone(coingecko.take_reading(store, now=NOW, log=lambda *a: None))
            self.assertEqual(p.slept[0], 7)                      # Retry-After
            self.assertIn(coingecko.BACKOFF_S[0], p.slept[1:])   # no Retry-After: the first backoff step

    def test_a_failed_fetch_keeps_the_last_reading_and_never_raises(self):
        with tempfile.TemporaryDirectory() as store:
            with Patched({"derivatives/exchanges": fixture("derivatives_exchanges.json"), "simple/price": fixture("simple_price.json")}):
                first = coingecko.take_reading(store, now=NOW, log=lambda *a: None)
            with Patched({"derivatives/exchanges": http_error(429)}) as p:
                logs = []
                self.assertIsNone(coingecko.take_reading(store, now=datetime.utcnow() + timedelta(hours=2), log=logs.append))
                self.assertEqual(coingecko.reading_files(store), [first])
                self.assertTrue(any("failed" in l for l in logs))
                self.assertLessEqual(sum(p.slept), coingecko.BUDGET_S)
            # a 404 is not retried
            with Patched({"derivatives/exchanges": http_error(404)}) as p:
                self.assertIsNone(coingecko.take_reading(store, now=datetime.utcnow() + timedelta(hours=3), log=lambda *a: None))
                self.assertEqual(p.slept, [])

    def test_a_reading_without_a_btc_price_is_kept_but_not_used(self):
        with tempfile.TemporaryDirectory() as store, Patched({"derivatives/exchanges": fixture("derivatives_exchanges.json"),
                                                              "simple/price": http_error(400)}):
            coingecko.take_reading(store, now=NOW, log=lambda *a: None)
            rd = coingecko.load_readings(store)
            self.assertEqual(len(rd), 1)
            self.assertIsNone(rd[0]["btc_usd"])
            self.assertEqual(share.pair(rd, [FakeRef(rd[0]["fetched_at"] - timedelta(minutes=5))]), (None, None))


class DailyVolume(unittest.TestCase):
    @staticmethod
    def midnight_series(values):
        midnight = NOW.replace(hour=0, minute=0)
        epoch = datetime(1970, 1, 1)
        return [[(midnight + timedelta(days=offset) - epoch) // timedelta(milliseconds=1), amount]
                for offset, amount in values.items()]

    def test_once_per_utc_day_without_the_partial_oldest_point_and_without_nulls(self):
        rh = fixture("volume_chart_robinhood-chain-lighter-futures.json")
        with tempfile.TemporaryDirectory() as store, Patched({"robinhood-chain-lighter-futures/volume_chart": rh,
                                                              "market_chart": fixture("market_chart_bitcoin.json")}) as p:
            cache = coingecko.refresh_volumes(store, ["robinhood-chain-lighter-futures"], now=NOW, log=lambda *a: None)
            pts = cache["venues"]["robinhood-chain-lighter-futures"]["points"]
            stamps = {datetime.utcfromtimestamp(ms / 1000).strftime("%Y-%m-%d"): v for ms, v in rh}
            self.assertNotIn(min(stamps), pts)                                     # the oldest point is a part of a day
            self.assertEqual(len(pts), sum(1 for s, v in stamps.items() if v is not None and s != min(stamps)))
            self.assertTrue(all(v is not None for v in pts.values()))
            calls = len(p.net.calls)
            coingecko.refresh_volumes(store, ["robinhood-chain-lighter-futures"], now=NOW + timedelta(hours=5), log=lambda *a: None)
            self.assertEqual(len(p.net.calls), calls)                              # already fetched this UTC day

    def test_a_failed_id_keeps_its_copy_and_a_settled_stamp_keeps_its_first_value(self):
        with tempfile.TemporaryDirectory() as store:
            first = [[ms, v] for ms, v in fixture("volume_chart_variational-omni.json")]
            with Patched({"/volume_chart": first, "market_chart": fixture("market_chart_bitcoin.json")}):
                coingecko.refresh_volumes(store, ["variational-omni"], now=NOW, log=lambda *a: None)
            kept = dict(coingecko.load_volumes(store)["venues"]["variational-omni"]["points"])
            changed = [[ms, str(float(v) * 1.5)] for ms, v in first]
            with Patched({"/volume_chart": changed, "market_chart": fixture("market_chart_bitcoin.json")}):
                cache = coingecko.refresh_volumes(store, ["variational-omni"], now=NOW + timedelta(days=1), log=lambda *a: None)
            pts = cache["venues"]["variational-omni"]["points"]
            old = min(kept)
            self.assertEqual(pts[old], kept[old])
            self.assertTrue(any(r["stamp"] == old for r in cache["revisions"]))
            with Patched({"/volume_chart": http_error(500), "market_chart": http_error(500)}):
                again = coingecko.refresh_volumes(store, ["variational-omni"], now=NOW + timedelta(days=2), log=lambda *a: None)
            self.assertEqual(again["venues"]["variational-omni"]["points"], pts)

    def test_intraday_retry_fills_only_the_expected_point_of_an_incomplete_feed(self):
        btc = {"prices": self.midnight_series({-6: 10, -5: 20, -1: 30, 0: 40})}
        first = self.midnight_series({-6: 1, -5: 2, -1: 3, 0: None})
        stale = self.midnight_series({-6: 1, -5: 8, -2: 8, -1: 8, 0: -1})
        complete = self.midnight_series({-6: 1, -5: 9, -2: 9, -1: 9, 0: "4"})
        zero = self.midnight_series({-6: 1, -1: 3, 0: "0"})
        with tempfile.TemporaryDirectory() as store, Patched({"/market_chart": btc,
                "/binance_futures/volume_chart": Seq([first, stale, complete]), "/okex_swap/volume_chart": zero}) as p:
            ids = ["binance_futures", "okex_swap"]
            read = lambda offset: coingecko.refresh_volumes(store, ids, now=NOW + offset, log=lambda *a: None)
            initial = read(timedelta(0))
            self.assertEqual(len(p.net.calls), 3)
            read(timedelta(minutes=59, seconds=59))
            self.assertEqual(len(p.net.calls), 3)
            retry = read(timedelta(hours=1))
            self.assertEqual(p.net.calls[3:], [coingecko.VOLUME_URL % "binance_futures"])
            self.assertEqual(retry["venues"]["binance_futures"],
                             dict(initial["venues"]["binance_futures"], close_retry_at="2026-11-30T14:05:00Z"))
            self.assertEqual(retry["revisions"], initial["revisions"])
            read(timedelta(hours=1, minutes=59, seconds=59))
            self.assertEqual(len(p.net.calls), 4)
            caught_up = read(timedelta(hours=2))
            self.assertEqual(p.net.calls[3:], [coingecko.VOLUME_URL % "binance_futures"] * 2)
            self.assertEqual(caught_up["venues"]["binance_futures"]["points"],
                             {**initial["venues"]["binance_futures"]["points"], "2026-11-30": "4"})
            self.assertEqual(caught_up["revisions"], initial["revisions"])
            self.assertEqual(coingecko.venue_daily_usd(caught_up, ["binance_futures"])["2026-11-29"], 160)
            self.assertEqual(coingecko.venue_daily_usd(caught_up, ["okex_swap"])["2026-11-29"], 0)
            read(timedelta(hours=3))
            self.assertEqual(len(p.net.calls), 5)

    def test_btc_retry_uses_real_receipt_time_and_rejects_an_invalid_close(self):
        btc = Seq([{"prices": self.midnight_series({-6: 10, -1: 20, 0: 0})},
                   {"prices": self.midnight_series({-6: 10, -1: 99, 0: 40})}])
        venue = self.midnight_series({-6: 1, -1: 3, 0: 4})
        with tempfile.TemporaryDirectory() as store, Patched({"/market_chart": btc, "/volume_chart": venue}) as p:
            received = NOW + timedelta(seconds=12)
            with mock.patch.object(coingecko, "_utcnow", side_effect=[NOW, received, received + timedelta(seconds=4)]):
                initial = coingecko.refresh_volumes(store, ["binance_futures"], log=lambda *a: None)
            self.assertEqual(initial["btc_usd"]["fetched_at"], "2026-11-30T13:05:12Z")
            self.assertNotIn("2026-11-30", initial["btc_usd"]["points"])
            with mock.patch.object(coingecko, "_utcnow", return_value=NOW + timedelta(hours=1)):
                coingecko.refresh_volumes(store, ["binance_futures"], log=lambda *a: None)
            self.assertEqual(len(p.net.calls), 2)
            with mock.patch.object(coingecko, "_utcnow", return_value=received + timedelta(hours=1)):
                recovered = coingecko.refresh_volumes(store, ["binance_futures"], log=lambda *a: None)
            self.assertEqual(p.net.calls[2:], [coingecko.BTC_URL])
            self.assertEqual(recovered["btc_usd"]["points"], {"2026-11-29": 20, "2026-11-30": 40})
            self.assertEqual(coingecko.venue_daily_usd(recovered, ["binance_futures"])["2026-11-29"], 160)

    def test_rate_limited_intraday_retry_keeps_success_and_throttles_later_publishes(self):
        btc = {"prices": self.midnight_series({-6: 10, -1: 20, 0: 40})}
        incomplete = self.midnight_series({-6: 1, -1: 3})
        recovered = self.midnight_series({-6: 1, -1: 99, 0: 4})
        venue = Seq([incomplete, *[http_error(429, 1) for _ in range(len(coingecko.BACKOFF_S) + 1)], recovered])
        with tempfile.TemporaryDirectory() as store, Patched({"/market_chart": btc, "/volume_chart": venue}) as p:
            read = lambda elapsed: coingecko.refresh_volumes(store, ["binance_futures"], now=NOW + elapsed, log=lambda *a: None)
            initial = read(timedelta(0))
            failed = read(timedelta(hours=1))
            prior_feed = initial["venues"]["binance_futures"]
            self.assertEqual(failed["venues"]["binance_futures"], dict(prior_feed, close_retry_at="2026-11-30T14:05:00Z"))
            self.assertEqual(coingecko.load_volumes(store), failed)
            self.assertEqual(initial["revisions"], failed["revisions"])
            calls = len(p.net.calls)
            for minutes in (61, 65, 119):
                self.assertEqual(read(timedelta(minutes=minutes)), failed)
                self.assertEqual(len(p.net.calls), calls)
            final = read(timedelta(hours=2))
            self.assertEqual(p.net.calls[calls:], [coingecko.VOLUME_URL % "binance_futures"])
            self.assertEqual(final["venues"]["binance_futures"]["points"], {"2026-11-29": 3, "2026-11-30": 4})
            self.assertNotIn("close_retry_at", final["venues"]["binance_futures"])

    def test_daily_volume_requests_share_the_existing_deadline(self):
        btc = {"prices": self.midnight_series({-1: 20, 0: 40})}
        with tempfile.TemporaryDirectory() as store, Patched({"/market_chart": btc}) as p:
            read = lambda deadline: coingecko.refresh_volumes(store, ["binance_futures"], now=NOW,
                                                             deadline=deadline, log=lambda *a: None)
            self.assertEqual(read(p.t)["btc_usd"]["points"], {})
            self.assertEqual(p.net.calls, [])
            cached = read(p.t + coingecko.CALL_GAP_S)
            self.assertEqual(p.net.calls, [coingecko.BTC_URL])
            self.assertEqual(p.slept, [])
            self.assertEqual(cached["btc_usd"]["points"], {"2026-11-30": 40})
            self.assertEqual(cached["venues"], {})

    def test_retry_after_at_deadline_cannot_start_another_http_request(self):
        with tempfile.TemporaryDirectory() as store, Patched({"/market_chart": http_error(429, 7)}) as p:
            coingecko.refresh_volumes(store, [], now=NOW, deadline=p.t + 7, log=lambda *a: None)
            self.assertEqual(p.net.calls, [coingecko.BTC_URL])
            self.assertEqual(p.net.timeouts, [7])
            self.assertEqual(p.slept, [])

    def test_numeric_retry_after_is_honored_within_the_shared_budget(self):
        with tempfile.TemporaryDirectory() as store, Patched({"/market_chart": http_error(429, 120)}) as p:
            coingecko.refresh_volumes(store, [], now=NOW, log=lambda *a: None)
            self.assertEqual(p.net.calls, [coingecko.BTC_URL] * 2)
            self.assertEqual(p.slept, [120])

    def test_invalid_provider_epoch_cannot_discard_other_successful_closes(self):
        btc = Seq([{"prices": self.midnight_series({-6: 10, -1: 20})},
                   {"prices": self.midnight_series({-6: 10, -1: 20, 0: 40})}])
        incomplete = self.midnight_series({-6: 1, -1: 3})
        venue = Seq([incomplete, self.midnight_series({-6: 1, -1: 3, 0: 4})])
        with tempfile.TemporaryDirectory() as store, Patched({"/market_chart": btc, "/aster/volume_chart":
                Seq([incomplete, [[10 ** 30, 7]]]), "/binance_futures/volume_chart": venue}):
            ids = ["aster", "binance_futures"]
            first = coingecko.refresh_volumes(store, ids, now=NOW, log=lambda *a: None)
            retry = coingecko.refresh_volumes(store, ids, now=NOW + timedelta(hours=1), log=lambda *a: None)
            self.assertEqual(coingecko.load_volumes(store), retry)
            self.assertEqual(retry["btc_usd"]["points"]["2026-11-30"], 40)
            self.assertEqual(retry["venues"]["aster"], dict(first["venues"]["aster"], close_retry_at="2026-11-30T14:05:00Z"))
            self.assertEqual(coingecko.venue_daily_usd(retry, ["binance_futures"])["2026-11-29"], 160)

    def test_intraday_response_crossing_midnight_preserves_the_next_full_refresh(self):
        btc = Seq([{"prices": self.midnight_series({-6: 10, -1: 20, 0: 40})},
                   {"prices": self.midnight_series({-6: 10, -1: 20, 0: 41, 1: 50})}])
        venue = Seq([self.midnight_series({-6: 1, -1: 3}), self.midnight_series({-6: 1, -1: 99, 0: 4, 1: 7}),
                     self.midnight_series({-6: 1, -1: 3, 0: 5, 1: 8})])
        with tempfile.TemporaryDirectory() as store, Patched({"/market_chart": btc, "/volume_chart": venue}) as p:
            ids = ["binance_futures"]
            coingecko.refresh_volumes(store, ids, now=NOW.replace(hour=22), log=lambda *a: None)
            start = NOW.replace(hour=23, minute=59, second=59)
            with mock.patch.object(coingecko, "_utcnow", side_effect=[start, start + timedelta(seconds=5)]):
                late = coingecko.refresh_volumes(store, ids, log=lambda *a: None)["venues"][ids[0]]
            self.assertEqual(late["fetched_at"], "2026-11-30T22:05:00Z")
            self.assertEqual(late["points"], {"2026-11-29": 3, "2026-11-30": 4})
            daily = coingecko.refresh_volumes(store, ids, now=start + timedelta(seconds=10), log=lambda *a: None)
            self.assertEqual(p.net.calls[-2:], [coingecko.BTC_URL, coingecko.VOLUME_URL % ids[0]])
            self.assertEqual(daily["btc_usd"]["points"]["2026-11-30"], 41)
            self.assertEqual(daily["venues"][ids[0]]["points"], {"2026-11-29": 3, "2026-11-30": 5, "2026-12-01": 8})


class DayStamp(unittest.TestCase):
    def test_a_point_stamped_day_d_is_utc_day_d_minus_1_against_omnis_sealed_days(self):
        """The recorded Omni volume chart against the site's Omni-sourced days (the finding of 30 Nov 2026)."""
        vol = fixture("volume_daily_site.json")
        own = {d: t for d, t, s in zip(vol["dates"], vol["total"], vol["src"]) if s == 0 and t}
        px = coingecko._midnight_points(fixture("market_chart_bitcoin.json")["prices"])
        cg = {s: float(v) * px[s] for s, v in coingecko._midnight_points(fixture("volume_chart_variational-omni.json")).items() if s in px}

        def errors(shift):
            out = []
            for s, usd in cg.items():
                d = (datetime.strptime(s, "%Y-%m-%d") + timedelta(days=shift)).strftime("%Y-%m-%d")
                if d in own:
                    out.append(abs(usd / own[d] - 1))
            return sorted(out)
        prev, same = errors(-1), errors(0)
        self.assertGreater(len(prev), 40)
        self.assertLess(prev[len(prev) // 2], 0.01)
        self.assertGreater(sum(1 for e in prev if e < 0.01) / len(prev), 0.9)
        self.assertGreater(same[len(same) // 2], 0.1)
        self.assertEqual(coingecko.day_of_stamp("2026-11-30"), "2026-11-29")
        self.assertEqual(coingecko.day_of_stamp("2026-03-01"), "2026-02-28")

    def test_a_venue_day_adds_its_ids_and_a_later_id_counts_zero_before_it_starts(self):
        cache = {"btc_usd": {"points": {"2026-11-27": 100.0, "2026-11-28": 100.0, "2026-11-29": 100.0, "2026-11-30": 200.0}},
                 "venues": {"a": {"points": {"2026-11-27": "1", "2026-11-28": "2", "2026-11-29": "3", "2026-11-30": "4"}},
                            "b": {"points": {"2026-11-29": "10", "2026-11-30": None}}}}
        self.assertEqual(coingecko.venue_daily_usd(cache, ["a", "b"]),
                         {"2026-11-26": 100.0, "2026-11-27": 200.0, "2026-11-28": 1300.0})   # 30 Nov: b's point is null
        cache["venues"]["c"] = {"points": {"2026-11-27": "5", "2026-11-29": "5"}}
        self.assertNotIn("2026-11-27", coingecko.venue_daily_usd(cache, ["a", "c"]))         # a gap inside c's span


class FakeRef:
    def __init__(self, t, vol="2000000000.004", longs=("300000000.00", "10.005"), shorts=("200000000.00", "0.004")):
        self.t, self.key = t, t.strftime("%Y-%m-%dT%H:%M:%SZ")
        self.snap = {"platform": {"volume_24h": vol},
                     "listings": [{"oi_long": l, "oi_short": s} for l, s in zip(longs, shorts)]}

    def load(self):
        return self.snap

    def drop(self):
        pass


def reading(t, px, venues):
    return {"fetched_at": t, "btc_usd": px, "venues": {i: {"id": i, "open_interest_btc": o, "trade_volume_24h_btc": v} for i, (o, v) in venues.items()}}


CFG = {"venues": [
    {"key": "binance", "name": "Binance", "kind": "exchange", "cg": ["binance_futures"], "chart": True},
    {"key": "hyperliquid", "name": "Hyperliquid", "kind": "dex", "cg": ["hyperliquid"], "defillama": "Hyperliquid", "chart": True},
    {"key": "gmx", "name": "GMX", "kind": "dex", "cg": ["gmx-a", "gmx-b"], "defillama": "GMX", "chart": False},
]}


class Ratios(unittest.TestCase):
    def test_weekly_change_pairs_the_same_slot_before_rounding(self):
        t = datetime(2026, 12, 17, 10)
        old = t - timedelta(days=7)
        refs = [FakeRef(old, vol="100"), FakeRef(t, vol="120")]
        prev = reading(old + timedelta(minutes=1), 10, {"binance_futures": (50, 30)})
        now = reading(t + timedelta(minutes=2), 20, {"binance_futures": (25, 15)})
        current, _ = share.latest_block(CFG, now, refs[-1])
        week = share.weekly_change(CFG, [prev, now], refs, current, refs[-1])
        self.assertEqual(week["omni_at"], share.iso(old))
        self.assertAlmostEqual(week["delta"]["vol_binance"], 20 / 300, places=9)
        self.assertEqual(week["delta"]["oi_binance"], 0)
        self.assertIsNone(week["delta"]["vol_hyperliquid"])
        self.assertIsNone(share.weekly_change(CFG, [now], refs, current, refs[-1]))
        # A half-hour release can fall between hourly readings a week ago.
        earlier = FakeRef(old - timedelta(minutes=30))
        self.assertEqual(share.weekly_change(CFG, [prev], [earlier], current, refs[-1])["omni_at"], earlier.key)
        self.assertIsNone(share.weekly_change(CFG, [prev], [FakeRef(old - timedelta(minutes=90))], current, refs[-1]))

    def test_weekly_comparison_prefers_exact_slot_and_bounds_both_clocks(self):
        t = datetime(2026, 12, 17, 10, 30)
        old = t - timedelta(days=7)
        def at(minutes):
            return reading(old + timedelta(minutes=minutes), 10, {"binance_futures": (50, 30)})
        refs = [FakeRef(old + timedelta(minutes=m)) for m in [-90, -30, 0, 30, 60]]
        current, _ = share.latest_block(CFG, at(7 * 1440 + 9), FakeRef(t))
        def compare(minutes):
            return share.weekly_change(CFG, [at(m) for m in minutes], refs, current, FakeRef(t))
        self.assertEqual(compare([-29, 30])["omni_at"], refs[3].key)
        self.assertEqual(compare([-29, 1, 30])["omni_at"], refs[2].key)
        self.assertIsNone(compare([-55]))
        self.assertIsNone(compare([70]))


    def test_seven_day_ratio_needs_seven_known_days_of_both(self):
        days = ["2026-11-%02d" % d for d in range(1, 11)]
        omni = {d: 10.0 for d in days}
        venue = {d: 40.0 for d in days}
        venue["2026-11-08"] = 120.0
        r = share.volume_7d(omni, venue, days)
        self.assertNotIn("2026-11-06", r)
        self.assertEqual(r["2026-11-07"], 0.25)
        self.assertEqual(r["2026-11-08"], round(70 / 360.0, 4))
        del omni["2026-11-05"]                      # a two-week average day is not a daily figure
        self.assertNotIn("2026-11-10", share.volume_7d(omni, venue, days))
        self.assertIsNone(share.ratio(1.0, 0))
        self.assertEqual(share.ratio(1.0, 3.0), 0.3333)
        self.assertEqual(share.ratio(5.0, 2.0), 2.5)   # a venue smaller than Omni

    def test_latest_pairs_the_reading_with_the_snapshot_of_its_half_hour_and_ranks_the_venues(self):
        t = datetime(2026, 11, 30, 13, 4, 30)
        rd = reading(t, 50000.0, {"binance_futures": (500000.0, 1000000.0), "hyperliquid": (100000.0, 160000.0), "gmx-a": (100.0, 50.0)})
        refs = [FakeRef(datetime(2026, 11, 30, 12, 0)), FakeRef(datetime(2026, 11, 30, 13, 0))]
        got, ref = share.pair([rd], refs)
        self.assertIs(ref, refs[1])
        latest, missing = share.latest_block(CFG, got, ref)
        self.assertEqual(missing, ["GMX"])                                 # gmx-b is not in the reading
        rows = latest["rows"]
        self.assertEqual([r["key"] for r in rows], ["binance", "hyperliquid", "omni"])
        omni = rows[2]
        # long plus short of every listing, each in cents half-even (10.005 -> 10.00), as oi_daily adds them
        self.assertEqual((omni["volume_24h"], omni["oi"]), (2000000000.0, 500000010.0))
        self.assertTrue(omni["omni"])
        self.assertEqual(rows[0]["volume_24h"], 5e10)
        self.assertEqual(rows[0]["vol_pct"], 0.04)
        self.assertEqual(rows[1]["oi_pct"], round(500000010.0 / 5e9, 4))
        self.assertEqual(latest["tiles"], {"vol_hyperliquid": rows[1]["vol_pct"], "vol_binance": 0.04,
                                           "oi_hyperliquid": rows[1]["oi_pct"], "oi_binance": rows[0]["oi_pct"]})
        # no snapshot within 40 minutes before the reading: the reading is not used
        self.assertEqual(share.pair([rd], [FakeRef(datetime(2026, 11, 30, 12, 0))]), (None, None))

    def test_a_day_ends_with_the_first_priced_reading_in_the_hour_after_midnight(self):
        rs = [reading(datetime(2026, 11, 30, 23, 5), 1.0, {}), reading(datetime(2026, 12, 1, 0, 4), None, {}),
              reading(datetime(2026, 12, 1, 0, 9), 1.0, {}), reading(datetime(2026, 12, 1, 0, 40), 1.0, {}),
              reading(datetime(2026, 12, 2, 1, 5), 1.0, {})]
        ends = share.day_end_readings(rs)
        self.assertEqual(list(ends), ["2026-11-30"])
        self.assertIs(ends["2026-11-30"], rs[2])

    def test_a_fuller_same_day_pair_takes_precedence_over_partial_readings(self):
        d = "2026-11-30"
        venues = [{"key": key, "cg": [key]} for key in ("binance", "okx", "bybit")]
        refs = [FakeRef(datetime(2026, 11, 30, hour)) for hour in (20, 21)]
        full = reading(datetime(2026, 11, 30, 20, 5), 100, {"binance": (10, 1), "okx": (8, 1), "bybit": (6, 1)})
        partial = reading(datetime(2026, 11, 30, 21, 5), 100, {"binance": (9, 1)})
        close = reading(datetime(2026, 12, 1, 0, 5), 100, {"binance": (7, 1)})
        closes = {d: close}
        oi_at = {d: 100.0}

        pairs, intraday = share.exchange_oi_pairs(venues, [full, partial, close], refs, oi_at, closes)
        self.assertEqual({key: pairs[key][d] for key in pairs}, {
            "binance": (500000010.0, 1000.0), "okx": (500000010.0, 800.0), "bybit": (500000010.0, 600.0),
        })
        self.assertEqual(intraday, {d: {"at": "2026-11-30T20:05:00Z", "omni_at": "2026-11-30T20:00:00Z"}})

        pairs, intraday = share.exchange_oi_pairs(venues, [partial, close], refs, oi_at, closes)
        self.assertEqual(pairs, {"binance": {d: (100.0, 700.0)}, "okx": {}, "bybit": {}})
        self.assertEqual(intraday, {})


class Build(unittest.TestCase):
    def test_share_json_from_a_store(self):
        with tempfile.TemporaryDirectory() as store, mock.patch.object(share, "config", lambda: CFG):
            folder = Path(store) / "coingecko" / "derivatives"
            folder.mkdir(parents=True)
            def put(t, px, venues):
                doc = {"fetched_at": t.strftime("%Y-%m-%dT%H:%M:%SZ"), "btc_usd": {"usd": px},
                       "exchanges": [{"id": i, "open_interest_btc": o, "trade_volume_24h_btc": str(v)} for i, (o, v) in venues.items()]}
                with gzip.open(folder / (t.strftime("%Y%m%dT%H%MZ") + ".json.gz"), "wt") as fh:
                    json.dump(doc, fh)
            ex = {"binance_futures": (500000.0, 1000000.0), "hyperliquid": (100000.0, 160000.0), "gmx-a": (1.0, 1.0), "gmx-b": (1.0, 1.0)}
            put(datetime(2026, 11, 30, 0, 6), 40000.0, ex)       # closes 29 Nov
            put(datetime(2026, 11, 30, 13, 5), 50000.0, ex)      # the latest
            pts = {"2026-11-%02d" % d: "1000" for d in range(20, 31)}
            cache = {"btc_usd": {"fetched_at": "2026-11-30T13:05:00Z", "points": {s: 100.0 for s in pts}},
                     "venues": {"binance_futures": {"fetched_at": "2026-11-30T13:05:00Z", "points": pts},
                                "hyperliquid": {"fetched_at": "2026-11-30T13:05:00Z", "points": dict(pts)}}, "revisions": []}
            (Path(store) / "coingecko" / "venue_volume.json").write_text(json.dumps(cache))
            days = ["2026-11-%02d" % d for d in range(20, 30)]
            volume = {"dates": days, "total": [50000.0] * 10, "src": [1, 1, 0, 0, 0, 0, 0, 0, 0, 0]}
            volume["src"][1] = 2                                   # a two-week average on 21 Nov
            oi = {"dates": days, "total": [1e8] * 10}
            peers = {"as_of": "2026-11-30T00:00:00Z", "dates": days[-3:], "variational": [1e8, 1e8, 1e8],
                     "venues": [{"name": "Hyperliquid", "values": [4e9, None, 5e9]}]}
            refs = [FakeRef(datetime(2026, 11, 30, 0, 0)), FakeRef(datetime(2026, 11, 30, 13, 0))]
            out, notes = share.build(volume, oi, peers, refs, store, log=lambda *a: None)
            self.assertEqual(out["as_of"], "2026-11-30T13:05:00Z")
            self.assertEqual(out["latest"]["omni_at"], "2026-11-30T13:00:00Z")
            self.assertEqual([v["key"] for v in out["venues"]], ["binance", "hyperliquid", "gmx"])
            self.assertEqual(sorted(out["volume_7d"]), ["binance", "hyperliquid"])         # charted venues only
            at = dict(zip(out["dates"], out["volume_7d"]["binance"]))
            self.assertEqual(at["2026-11-29"], 0.5)      # 23 to 29 Nov: 7 x 50,000 over 7 x 1,000 BTC at $100
            self.assertIsNone(at.get("2026-11-27"))      # its window holds the two-week average of 21 Nov
            # 29 Nov's end: oi_daily over Binance at the 00:06 reading; 30 Nov until it ends: the latest reading
            o = dict(zip(out["dates"], out["oi"]["binance"]))
            self.assertEqual(o["2026-11-29"], round(1e8 / (500000.0 * 40000.0), 4))
            self.assertEqual(o["2026-11-30"], out["latest"]["rows"][0]["oi_pct"])
            h = dict(zip(out["dates"], out["oi"]["hyperliquid"]))
            self.assertEqual((h["2026-11-27"], h["2026-11-28"], h["2026-11-29"]), (0.025, None, 0.02))
            self.assertEqual(out["dates"], sorted(out["dates"]))
            self.assertEqual(len(out["dates"]), (datetime(2026, 11, 30) - datetime.strptime(out["dates"][0], "%Y-%m-%d")).days + 1)
            self.assertEqual(notes["day_ends"], ["2026-11-29"])

            # share_levels.json: the figures behind each ratio, null where the ratio is
            lv = notes["levels"]
            self.assertEqual(sorted(lv), ["as_of", "oi_dex", "oi_exchange", "peers", "volume_7d"])
            vb = lv["volume_7d"]
            self.assertEqual((vb["dates"], [v["key"] for v in vb["venues"]]), (out["dates"], ["binance", "hyperliquid"]))
            i = vb["dates"].index("2026-11-29")
            self.assertEqual((vb["omni"][i], vb["venues"][0]["values"][i], vb["venues"][0]["pct"][i]), (350000.0, 700000.0, 0.5))
            self.assertIsNone(vb["venues"][0]["values"][vb["dates"].index("2026-11-27")])
            ex = lv["oi_exchange"]
            self.assertEqual([v["key"] for v in ex["venues"]], ["binance"])
            j = ex["dates"].index("2026-11-29")
            self.assertEqual((ex["omni"][j], ex["venues"][0]["values"][j]), (1e8, 500000.0 * 40000.0))
            # the current day until it ends: Omni's open interest from the latest snapshot against the latest reading's
            k = ex["dates"].index("2026-11-30")
            om = next(r for r in out["latest"]["rows"] if r["omni"])
            bn = next(r for r in out["latest"]["rows"] if r["key"] == "binance")
            self.assertEqual((ex["omni"][k], ex["venues"][0]["values"][k]), (om["oi"], bn["oi"]))
            dx = lv["oi_dex"]
            m = dx["dates"].index("2026-11-27")
            self.assertEqual((dx["omni"][m], dx["venues"][0]["values"][m], dx["venues"][0]["pct"][m]), (1e8, 4e9, 0.025))
            pb = lv["peers"]
            self.assertEqual((pb["dates"], pb["omni"]), (days[-3:], [1e8] * 3))
            self.assertEqual(pb["venues"][0], {"key": "hyperliquid", "name": "Hyperliquid", "values": [4e9, None, 5e9], "pct": [0.025, None, 0.02]})

            # The next publish has no midnight reading. Keep 30 Nov's observed pair and leave 1 Dec unfilled.
            oi["dates"] = days + ["2026-11-30"]
            oi["total"].append(2e8)
            venues = {"binance_futures": (500000.0, 1000000.0), "hyperliquid": (100000.0, 160000.0)}
            put(datetime(2026, 11, 30, 14, 5), 60000.0, venues)  # the nearest earlier Omni snapshot is 65 minutes old
            put(datetime(2026, 12, 1, 2, 5), 60000.0, venues)
            put(datetime(2026, 12, 2, 2, 5), 60000.0, venues)
            refs.append(FakeRef(datetime(2026, 12, 2, 2, 0), longs=("200000000.00", "20.00")))
            rollover, notes = share.build(volume, oi, peers, refs, store, log=lambda *a: None)
            self.assertEqual(rollover["as_of"], "2026-12-02T02:05:00Z")
            self.assertEqual(rollover["oi_exchange_intraday"], {
                "2026-11-30": {"at": "2026-11-30T13:05:00Z", "omni_at": "2026-11-30T13:00:00Z"},
                "2026-12-02": {"at": "2026-12-02T02:05:00Z", "omni_at": "2026-12-02T02:00:00Z"},
            })
            i = rollover["dates"].index("2026-11-30")
            self.assertEqual(rollover["oi"]["binance"][i:i + 2], [bn["oi_pct"], None])
            exchange_levels = notes["levels"]["oi_exchange"]
            self.assertEqual((exchange_levels["omni"][i], exchange_levels["venues"][0]["values"][i]), (om["oi"], bn["oi"]))

            # A genuine midnight reading takes precedence over the retained intraday pair.
            put(datetime(2026, 12, 1, 0, 6), 40000.0, venues)
            closed, _ = share.build(volume, oi, peers, refs, store, log=lambda *a: None)
            self.assertNotIn("2026-11-30", closed["oi_exchange_intraday"])
            self.assertEqual(closed["oi"]["binance"][i], 0.01)


if __name__ == "__main__":
    unittest.main()
