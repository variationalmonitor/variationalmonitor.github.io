"""Only fixtures. A Binance failure cannot change the other venues or their clock."""
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch, Mock
from urllib.error import HTTPError

from ci import capture
from pipeline import cex, capture_binance as B

STAMP = "20261219T0000Z"
MS = 1797638400000
SYMBOL = dict(symbol="BTCUSDT", baseAsset="BTC", quoteAsset="USDT", marginAsset="USDT",
              contractType="PERPETUAL", status="TRADING", underlyingType="COIN",
              filters=[dict(filterType="MARKET_LOT_SIZE", stepSize="0.01", minQty="0.1", maxQty="2000"),
                       dict(filterType="MIN_NOTIONAL", notional="100")])
LIST = [dict(ticker="BTC-PERP", contract_type="perpetual", mark_price="100")]
BOOK = dict(T=MS, E=MS, bids=[["99", "500"], ["98", "10000"]], asks=[["101", "500"], ["102", "10000"]])


class Books:
    def __init__(self, used=1, book=BOOK, symbol=SYMBOL):
        self.calls = []
        self.used, self.book, self.symbol = used, book, symbol

    def get(self, resource, **params):
        self.calls.append((resource, params))
        if resource == "exchangeInfo":
            return dict(rateLimits=[dict(rateLimitType="REQUEST_WEIGHT", interval="MINUTE",
                                         intervalNum=1, limit=2400)], symbols=[self.symbol])
        return self.book


def sample(api=None, listings=LIST, now=MS):
    with patch.object(B.time, "time_ns", return_value=now * 1000000):
        return B.collect(listings, STAMP, api or Books())


class BinanceTest(unittest.TestCase):
    def test_sweep_per_side_and_quantity_limit(self):
        api = Books()
        data = sample(api, LIST)
        row = data["Binance"]["BTC-PERP"]
        # $100k = 1000 units. 500 x 99/101, then 500 x 98/102, plus 10 bps.
        self.assertEqual([row[s]["bps"] for s in cex.SIZES], [210, 310, 400])
        self.assertFalse(row["100k"]["split"])
        self.assertTrue(row["1m"]["split"])
        self.assertEqual(api.calls, [("exchangeInfo", {}), ("depth", {"symbol": "BTCUSDT", "limit": 500})])
        self.assertEqual(cex.decode_snapshot(json.dumps(data), STAMP)["Binance"], data["Binance"])
        self.assertEqual(set(row["100k"]), cex.CELL)
        self.assertNotIn("bids", json.dumps(data))

    def test_whole_lots_at_the_effective_notional_only(self):
        lot = dict(filterType="MARKET_LOT_SIZE", stepSize="1", minQty="1", maxQty="2000")
        meta = dict(SYMBOL, filters=[lot])
        book = dict(BOOK, bids=[["599", "1"], ["500", "2000"]], asks=[["601", "1"], ["700", "2000"]])
        data = B.costs("BTC-PERP", "600", meta, book, MS)
        self.assertIsNone(data["1k"])  # Two lots would overstate a $1,000 target by 20%.
        self.assertAlmostEqual(data["100k"]["bps"], (2 + 166 * 200) / (167 * 600) * 10000 + 10)
        book["bids"][1][1] = "165.9"
        self.assertIsNone(B.costs("BTC-PERP", "600", meta, book, MS))

    def test_partial_policy_denial_discards_successful_quotes(self):
        class Blocked(Books):
            def get(self, resource, **params):
                if resource == "depth":
                    self.status = 451
                return super().get(resource, **params)
        self.assertEqual(sample(Blocked())["Binance"], {})
        with tempfile.TemporaryDirectory() as store, patch.object(B.subprocess, "Popen") as launch:
            launch.return_value.returncode = 0
            launch.return_value.communicate.return_value = (None, b"451\n")
            reader = B.Reader(b"{}", STAMP)
            reader.out.write(json.dumps(sample()).encode())
            self.assertEqual(reader.finish(store), "HTTP 451")
            self.assertFalse(list(Path(store).iterdir()))

    def test_symlinks_and_pipes_are_never_accepted(self):
        with tempfile.TemporaryDirectory() as store, tempfile.TemporaryDirectory() as other:
            folder = Path(store) / "binance"
            path = Path(other) / (STAMP + ".json")
            path.write_text(json.dumps(sample()))
            self.assertTrue(cex.decode_snapshot(path.read_bytes(), STAMP))
            folder.symlink_to(other, target_is_directory=True)
            self.assertFalse(cex.read_snapshot(store, STAMP))
            folder.unlink()
            folder.mkdir()
            link = folder / path.name
            link.symlink_to(path)
            self.assertFalse(cex.read_snapshot(store, STAMP))
            link.unlink()
            os.mkfifo(link)
            self.assertFalse(cex.read_snapshot(store, STAMP))

    def test_raw_directory_cannot_be_bundled_at_any_depth(self):
        from ci import public_site
        with tempfile.TemporaryDirectory() as site:
            root = Path(site)
            (root / "data").mkdir()
            (root / "data/meta.json").write_text("{}")
            (root / "index.html").write_text("")
            public_site.verify(root)
            folder = root / "assets" / "Binance"
            folder.mkdir(parents=True)
            (folder / "aggregate.txt").write_text("{}")
            with self.assertRaisesRegex(ValueError, "private"):
                public_site.verify(root)

    def test_usdc_fx_and_tradfi_rates(self):
        for name, base, unit, kind in [("EURUSD-SWAP", "EURUSD", "USDC", "FX"),
                                       ("GBPUSD-SWAP", "GBPUSD", "USDC", "FX"),
                                       ("US500-PERP", "SPY", "USDT", "EQUITY"),
                                       ("XAU-PERP", "XAU", "USDT", "COMMODITY")]:
            with self.subTest(name=name):
                meta = dict(SYMBOL, baseAsset=base, symbol=base+unit, quoteAsset=unit, marginAsset=unit,
                            contractType="TRADIFI_PERPETUAL", underlyingType=kind)
                venue = Books(symbol=meta)
                listings = [dict(LIST[0], ticker=name, contract_type="swap" if name.endswith("SWAP") else "perpetual")]
                row = sample(venue, listings)["Binance"][name]
                self.assertEqual((row["100k"]["bps"], row["100k"]["unit"]), (308, unit))
                self.assertEqual(row["100k"]["symbol"], base+unit)

    def test_thin_book_minimum_and_missing_side(self):
        row = sample(Books(book=dict(BOOK, bids=[["99","1000"]])))["Binance"]["BTC-PERP"]
        self.assertIsNone(row["1m"])
        self.assertEqual(row["100k"]["bps"], 260)
        meta = dict(SYMBOL, filters=[SYMBOL["filters"][0], dict(filterType="MIN_NOTIONAL", notional="2000")])
        self.assertIsNone(sample(Books(symbol=meta))["Binance"]["BTC-PERP"]["1k"])
        for bids in [[], [["100","1"],["101","2"]], [["1","0"]], [["NaN","1"]], [["111","2"]], ["11"]]:
            self.assertFalse(sample(Books(book=dict(BOOK,bids=bids)))["Binance"])

    def test_wrong_contract_price_time_or_budget(self):
        for api in (Books(used=2300), Books(used=None), Books(symbol=dict(SYMBOL,status="PRE_TRADING")),
                    Books(symbol=dict(SYMBOL,underlyingType="EQUITY")), Books(symbol=dict(SYMBOL,quoteAsset="USDC"))):
            self.assertFalse(sample(api)["Binance"])
            self.assertEqual(len(api.calls), 1)
        for book in (dict(BOOK,T=MS-45001), dict(BOOK,T=MS+1,E=MS+1), dict(BOOK,E=MS-1),
                     dict(BOOK,s="DOGEUSDT"), dict(BOOK,T=True), dict(BOOK,asks=[["125","1"]])):
            self.assertFalse(sample(Books(book=book))["Binance"])
        self.assertFalse(sample(listings=[dict(LIST[0],mark_price="119")])["Binance"])

    def test_expired_or_invalid_slot_does_not_use_network(self):
        for stamp in ("20261218T0000Z", "20261319T0000Z", "20261219T0030Z", "bad"):
            api = Books()
            with patch.object(B.time, "time_ns", return_value=MS * 1_000_000):
                self.assertEqual(B.collect(LIST, stamp, api)["Binance"], {})
            self.assertFalse(api.calls)

    def test_denial_stops_requests_no_redirect(self):
        for code in B.STOP_CODES:
            api = B.PublicAPI()
            with patch.object(B.urllib.request, "build_opener") as make:
                make.return_value.open.side_effect = HTTPError(B.HOST, code, "", {}, io.BytesIO())
                for _ in range(2):
                    self.assertIsNone(api.get("exchangeInfo"))
                self.assertEqual(make.return_value.open.call_count, 1)
                self.assertEqual(api.status, code)
        self.assertIsNone(B.NoRedirect().redirect_request(None, None, 302, "", {}, "https://invalid.invalid"))

    def test_malformed_unrelated_symbols_and_private_fields(self):
        class Sparse(Books):
            def get(self, resource, **params):
                result = super().get(resource, **params)
                if resource == "exchangeInfo":
                    result["symbols"].extend([None, {}, {"symbol": []}])
                return result
        listings = [None, 0, dict(LIST[0], unknown="must not leave the parent"), {"ticker":[]}]
        self.assertEqual(B.roster(listings), LIST)
        self.assertIn("BTC-PERP", sample(Sparse(), listings)["Binance"])
        with patch.object(B.subprocess, "Popen") as launch:
            received = []
            def child(*args, **kwargs):
                received.append(json.load(kwargs["stdin"]))
                return Mock()
            launch.side_effect = child
            raw = json.dumps(dict(irrelevant="private", listings=listings)).encode()
            reader = B.Reader(raw, STAMP)
            reader.out.close()
            self.assertEqual(received, [dict(listings=LIST)])
        self.assertFalse(sample(listings=LIST+LIST)["Binance"])

    def test_private_child_atomic_write_no_replacement(self):
        body = json.dumps(sample()).encode()
        with tempfile.TemporaryDirectory() as store, patch.dict(os.environ, {"VM_ARCHIVE_WRITE_TOKEN":"secret"}), \
                patch.object(B.subprocess, "Popen") as launch:
            launch.return_value.returncode = 0
            launch.return_value.communicate.return_value = (None, b"")
            for status in ("1 instruments", "duplicate"):
                reader = B.Reader(b"{}", STAMP)
                self.assertEqual(launch.call_args.kwargs["env"], {"PATH":os.defpath})
                reader.out.write(body)
                self.assertEqual(reader.finish(store), status)
            self.assertTrue(cex.read_snapshot(store, STAMP))
            self.assertFalse(cex.read_snapshot(store, "20261219T0030Z"))
            self.assertEqual(len(list((Path(store)/"binance").iterdir())), 1)

    def test_timeout_and_http_451_leave_no_cache(self):
        with tempfile.TemporaryDirectory() as store, patch.object(B.subprocess, "Popen") as launch:
            child = launch.return_value
            child.communicate.side_effect = [subprocess.TimeoutExpired("child", 1), (None, b"")]
            self.assertEqual(B.Reader(b"{}", STAMP).finish(store), "timeout")
            child.kill.assert_called_once()
            child.communicate.side_effect = None
            child.communicate.return_value = (None, b"451\n")
            child.returncode = 0
            self.assertEqual(B.Reader(b"{}", STAMP).finish(store), "HTTP 451")
            self.assertFalse(list(Path(store).iterdir()))

    def test_reader_status_uses_only_known_values(self):
        for result, expected in [("118 instruments", "saved"), ("HTTP 451", "HTTP 451"),
                                 ("timeout", "timeout"), ("no quotes", "no quotes"),
                                 ("private response text", "unavailable")]:
            reader = Mock()
            reader.finish.return_value = result
            self.assertEqual(capture.finish_binance(reader, "unused"), expected)

    def test_tick_one_comparison_copy_only_and_optional_outage(self):
        for mode, fresh, real, enabled in [("on", True, True, True), ("on", False, True, True),
                                            ("off", False, True, False), ("shadow", True, True, False),
                                            ("on", True, False, False)]:
            def refresh(*args, **kwargs):
                if fresh:
                    kwargs["on_fresh"](b"new", 10)
            with tempfile.TemporaryDirectory() as store, patch.dict(os.environ, {"VM_COMPARE":mode}), \
                    patch.object(capture, "fetch_stats", return_value=(b"original", {})) as fetch, \
                    patch.object(capture, "start_panel"), patch.object(capture, "finish_panel"), \
                    patch.object(capture, "log"), patch.object(capture, "start_compare") as peers, \
                    patch.object(capture, "start_binance") as start, patch.object(capture, "refresh", refresh), \
                    patch.object(capture.subprocess, "run",return_value=Mock(stdout="",returncode=0)):
                start.return_value.finish.side_effect = OSError("offline")
                self.assertTrue(capture.tick(store, url=capture.STATS_URL if real else "test", push=False))
                entry = json.loads(next((Path(store)/"capture").glob("*.log")).read_text())
                self.assertEqual(entry.get("binance"), "unavailable" if enabled else None)
                self.assertEqual(start.call_count, int(enabled))
                if enabled:
                    self.assertEqual(start.call_args.args[0], b"new" if fresh else b"original")
                fetch.assert_called_once()
                peers.return_value.finish.assert_called_once()
                self.assertEqual(len(list((Path(store)/"snapshots").glob("*.json.gz"))), 1)
