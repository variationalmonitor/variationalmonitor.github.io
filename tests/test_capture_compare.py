"""pipeline/capture_compare.py (the comparison read, VM_COMPARE) and ci/capture.py once end to end with it.

No network: every venue call is a stub (Lighter's websocket a fake socket class, its REST calls functions), the Omni
readings are built from the stored test document, and the panel's answers are pipeline/capture_panel.py's own, from
test_venue_panel's stubs. The end-to-end cases check that with VM_COMPARE off, shadow or on, with the read failing,
raising or overrunning, and with a stale first Omni reading that the refresh replaces, the files the collector wrote
before (snapshots/, exec/, capture/) are byte for byte the same, that no Omni request is added, and that only `on`
writes compare/."""
import contextlib
import datetime
import functools
import gzip
import json
import os
import socket
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from venue_fixtures import *  # noqa: E402,F401,F403
import test_venue_panel as tvp  # noqa: E402

(capture_compare, compare_build) = pipeline("capture_compare", "compare")
capture = tvp.capture
lighter_src = capture_compare.lighter


def omni_quoted_at(when):
    """The test reading with every quote's updated_at set to `when`."""
    doc = omni_doc()
    for listing in doc["listings"]:
        if listing.get("quotes"):
            listing["quotes"]["updated_at"] = when
    return json.dumps(doc).encode()


STALE_RAW = omni_quoted_at("2026-11-24T09:59:01.000000000Z")     # 60 s before the reading
FRESH_RAW = omni_quoted_at("2026-11-24T10:00:10.000000000Z")     # the refresh's copy, fetched at NOW + 10


def stub_books(jobs, timeout=2.5):
    """fetch_books: a deep book for every coin asked, at the known mids (10 for any other)."""
    out = {}
    for coin, agg in jobs:
        mid = MIDS.get(coin, 10.0)
        out[(coin, agg)] = dict(book(mid, mid * 1e-5, 2e6 / mid, 20, NOW * 1000 - 100, 4, 4), coin=coin)
    return out


def lt_book(market_id, src):
    mid = MIDS.get({m["lighter"]["id"]: m["hl"] for m in CONFIG["markets"]}.get(market_id), 50.0)
    return dict(book(mid, mid * 2e-5, 3e6 / mid, 200, NOW * 1000 - 100, 4, 5), src=src)


def lt_result(books=None, stats=None, **kw):
    out = {"books": books or {}, "stats": stats or {}, "next": {}, "next_at": None, "ws": "ok", "ws_error": None,
           "rest": {"books": 0, "funding": 0}, "got": 0, "funding_ok": False, "left_out": 0}
    out.update(kw)
    return out


def stub_lighter(ids, timeout):
    """lighter_read when the websocket answers: every book and every market's stats."""
    return lt_result({i: lt_book(i, "ws") for i in ids},
                     {i: {"funding_rate": "0.0012", "current_funding_rate": "0.0010", "_ts": NOW * 1000} for i in ids})


class RefusedSocket:
    """Lighter's websocket as GitHub's runners met it: the handshake answered with HTTP 400."""
    paths = []

    def __init__(self, host, path, deadline):
        RefusedSocket.paths.append(path)
        raise OSError("websocket refused: HTTP/1.1 400 Bad Request")


def answering_socket(deliver=None):
    """A socket class that answers like Lighter: connected, a snapshot per order_book subscription (the first `deliver`
    only), one market_stats answer, then nothing until the deadline."""
    class Socket:
        made = []

        def __init__(self, host, path, deadline):
            self.path, self.queue, self.books = path, [json.dumps({"type": "connected"})], 0
            Socket.made.append(self)

        def send(self, text, opcode=1):
            msg = json.loads(text)
            channel = msg.get("channel", "")
            if channel.startswith("order_book/") and (deliver is None or self.books < deliver):
                self.books += 1
                mid = int(channel.split("/")[1])
                levels = lt_book(mid, "ws")["levels"]
                self.queue.append(json.dumps({"type": "subscribed/order_book", "channel": "order_book:%d" % mid,
                                              "timestamp": NOW * 1000 - 100, "order_book": {
                                                  "bids": [{"price": l["px"], "size": l["sz"]} for l in levels[0]],
                                                  "asks": [{"price": l["px"], "size": l["sz"]} for l in levels[1]]}}))
            elif channel == "market_stats":
                self.queue.append(json.dumps({"type": "subscribed/market_stats", "channel": "market_stats",
                                              "timestamp": NOW * 1000, "market_stats": {
                                                  str(i): {"market_id": i, "funding_rate": "0.0012", "current_funding_rate": "0.0010"}
                                                  for i in msg["market_ids"]}}))

        def message(self):
            if self.queue:
                return self.queue.pop(0).encode()
            raise socket.timeout("deadline passed")

        def close(self):
            pass
    return Socket


class Rest:
    """Lighter's REST stubs: orderBookOrders per market and funding-rates for all, counting the requests."""

    def __init__(self, delay=0.0, rate=0.00008):
        self.books, self.funding, self.delay, self.rate, self.lock = [], 0, delay, rate, threading.Lock()

    def rest_book(self, market_id, timeout):
        with self.lock:
            self.books.append(market_id)
        time.sleep(self.delay)
        return lt_book(market_id, "rest")

    def rest_funding(self, timeout):
        with self.lock:
            self.funding += 1
        return {m["lighter"]["id"]: {"symbol": m["lighter"]["symbol"], "rate": self.rate} for m in CONFIG["markets"]}, NOW + 2.0

    def read(self, socket_cls=RefusedSocket):
        return functools.partial(capture_compare.lighter_read, socket_cls=socket_cls, rest_book=self.rest_book,
                                 rest_funding=self.rest_funding)


class FakePanel:
    """The panel's answers as capture_panel.Panel holds them."""

    def __init__(self, docs):
        self.lock = threading.Lock()
        self.results = {k: (time.time(), v, None) for k, v in docs.items()}
        self.threads = [(k, None) for k in docs]


def panel_docs(details=None):
    return {"hl:": tvp.HL_ANSWERS[""], "hl:xyz": tvp.HL_ANSWERS["xyz"], "hl:para": tvp.HL_ANSWERS["para"],
            "lighter:orderBookDetails": details or tvp.LIGHTER_DETAILS}


def config_details():
    """Lighter's /orderBookDetails listing every market venues.json maps, active, as the identity check wants it."""
    return {"code": 200, "order_book_details": [
        {"symbol": m["lighter"]["symbol"], "market_id": m["lighter"]["id"], "market_type": "perp", "status": "active",
         "taker_fee": "0.0000", "mark_price": "1"} for m in CONFIG["markets"]]}


class Plan(unittest.TestCase):
    def test_mode_is_off_unless_exactly_shadow_or_on(self):
        for value, want in ((None, "off"), ("", "off"), ("off", "off"), ("Shadow", "off"), ("shadow", "shadow"), (" on ", "on")):
            env = {} if value is None else {"VM_COMPARE": value}
            self.assertEqual(capture_compare.mode(env), want, value)

    def test_markets_groups_pairs_and_the_cap(self):
        listings = {l["ticker"]: l for l in json.loads(OMNI_RAW)["listings"]}
        listings["BTC-PERP"]["mark_price"] = "10.25"          # agrees with the stub's main-dex mark
        listings["ETH-PERP"]["mark_price"] = "99"             # does not: no symbol pair, but ETH is a reviewed pair
        listings["ATOM-PERP"]["mark_price"] = "14.30"         # ATOM's stub mark is 14.25: within 2%
        listings["UKOIL-SWAP"] = {"ticker": "UKOIL-SWAP", "volume_24h": "9", "contract_type": "swap"}
        cls = {"ATOM-PERP": {"group": "other_crypto"}, "1000PEPE-PERP": {"group": "other_crypto"}, "TSLA-PERP": {"group": "tradfi_perp"},
               "BTC-PERP": {"group": "crypto_majors"}, "UKOIL-SWAP": {"group": "tradfi_swap"}}
        extra = [{"omni": "UKOIL-SWAP", "hl": "xyz:BRENTOIL", "hl_dex": "xyz", "taker_fee_bps": 0.9, "lighter": None}]
        hl_pairs = [{"omni": "TSLA-PERP", "hl": ["xyz:TSLA", "para:TSLA"]}]
        docs = {"": tvp.HL_ANSWERS[""], "xyz": tvp.HL_ANSWERS["xyz"], "para": tvp.HL_ANSWERS["para"]}
        docs["para"][1][0]["dayNtlVlm"] = "99999"             # para's TSLA trades more: it is the one priced
        markets, _ = capture_compare.plan(listings, cls, CONFIG, extra, hl_pairs, docs, tvp.LIGHTER_DETAILS)
        by = {m["key"]: m for m in markets}
        self.assertEqual(by["UKOIL-SWAP"]["pair"], "compare_pairs.json")
        self.assertIsNone(by["UKOIL-SWAP"]["hl"])             # xyz:BRENTOIL is not live in the stub
        self.assertEqual((by["TSLA-PERP"]["hl"], by["TSLA-PERP"]["group"]), ("para:TSLA", "tradfi_perp"))
        self.assertEqual(by["ETH-PERP"]["pair"], "venues.json")
        self.assertEqual(by["ATOM-PERP"]["hl"], "ATOM")
        self.assertEqual(by["1000PEPE-PERP"]["hl"], "kPEPE")  # k is a thousand units
        self.assertNotIn("LIGHTER-PERP", by)                  # inactive on Lighter, absent on Hyperliquid
        with mock.patch.object(capture_compare, "CAP", 2):
            markets, _ = capture_compare.plan(listings, cls, CONFIG, extra, hl_pairs, docs, tvp.LIGHTER_DETAILS)
        groups = [m["group"] for m in markets]
        self.assertTrue(all(groups.count(g) <= 2 for g in set(groups)))

    def test_tradfi_lighter_pairs_require_the_reviewed_contract_and_price(self):
        listings = {
            "TSLA-PERP": {"mark_price": "100", "volume_24h": "900"},
            "US500-PERP": {"mark_price": "500", "volume_24h": "800"},
            "SPCX-PERP": {"mark_price": "100", "volume_24h": "700"},
            "XAG-PERP": {"mark_price": "100", "volume_24h": "600"},
            "XAU-PERP": {"mark_price": "100", "volume_24h": "500"},
        }
        cls = {t: {"group": "tradfi_perp"} for t in listings}
        pairs = capture_compare._json(os.path.join(capture_compare.CONFIG, "lighter_pairs.json"), {})["pairs"]
        active = {"status": "active", "market_type": "perp"}
        details = {"order_book_details": [
            dict(active, market_id=112, symbol="TSLA", mark_price="100.1"),
            dict(active, market_id=180, symbol="US500", mark_price="500"),  # index with an identical displayed mark
            dict(active, market_id=128, symbol="SPY", mark_price="500.1"),
            dict(active, market_id=194, symbol="SPCX", mark_price="100"),
            dict(active, market_id=93, symbol="XAG", mark_price="102.01"),
            dict(active, market_id=999, symbol="XAU", mark_price="100"),   # ticker alone cannot replace a reviewed ID
        ]}
        hl = {"para": tvp.HL_ANSWERS["para"]}
        hl_pairs = [{"omni": "TSLA-PERP", "hl": ["para:TSLA"]}]
        markets, _ = capture_compare.plan(listings, cls, CONFIG, [], hl_pairs, hl, details, lighter_pairs=pairs)
        by = {m["key"]: m for m in markets}
        self.assertEqual(set(by), {"TSLA-PERP", "US500-PERP"})
        self.assertEqual((by["TSLA-PERP"]["hl"], by["TSLA-PERP"]["lighter"]["id"]), ("para:TSLA", 112))
        self.assertIsNone(by["US500-PERP"]["hl"])
        self.assertEqual(by["US500-PERP"]["lighter"], {"id": 128, "symbol": "SPY", "taker_fee_bps": 0.0})
        listings["US500-PERP"]["volume_24h"] = "1000"
        with mock.patch.object(capture_compare, "CAP", 1):
            markets, _ = capture_compare.plan(listings, cls, CONFIG, [], hl_pairs, hl, details, lighter_pairs=pairs)
        self.assertEqual([(m["key"], m["hl"], (m["lighter"] or {}).get("id")) for m in markets],
                         [("US500-PERP", None, 128), ("TSLA-PERP", "para:TSLA", None)])
        for rejected in (dict(active, market_type="spot"), dict(active, status="inactive"), dict(active, mark_price="NaN")):
            row = details["order_book_details"][0]
            replaced = dict(details, order_book_details=[dict(row, **rejected), *details["order_book_details"][1:]])
            markets, _ = capture_compare.plan(listings, cls, CONFIG, [], hl_pairs, hl, replaced, lighter_pairs=pairs)
            self.assertIsNone(next(m for m in markets if m["key"] == "TSLA-PERP")["lighter"])

    def test_lighter_keeps_existing_rest_priority_and_deduplicates_shared_books(self):
        ids = capture_compare.lighter_ids([
            {"group": group, "lighter": {"id": mid}}
            for group, mid in [("tradfi_perp", 1), ("swap", 2), ("crypto", 3), ("tradfi_perp", 2), ("crypto", 4)]
        ])
        self.assertEqual(ids, [2, 3, 4, 1])


class LighterRead(unittest.TestCase):
    """lighter_read: the websocket first, on the read-only path; REST for what it did not deliver, within the cap."""

    def test_lighter_funding_rejects_invalid_values_and_keeps_zero(self):
        values = [True, False, float("nan"), float("inf"), "NaN", "-Infinity", None, "0"]
        for v in values[:-1]:
            self.assertIsNone(capture_compare.annual(v, 100))
        self.assertEqual(capture_compare.annual(values[-1], 100), 0.0)
        rates = {"funding_rates": [dict(exchange="lighter", market_id=i, symbol="X", rate=v)
                                   for i, v in enumerate(values)]}
        with mock.patch.object(lighter_src, "_get", return_value=(rates, {"Date": "Tue, 15 Dec 2026 13:00:00 GMT"})):
            self.assertEqual(lighter_src.funding_rates()[0], {7: {"symbol": "X", "rate": 0.0}})

    def test_a_refused_websocket_is_the_expected_path_rest_reads_the_largest_markets_up_to_the_cap(self):
        rest, RefusedSocket.paths[:] = Rest(), []
        ids = list(range(100, 130))                           # 30 markets, largest first
        out = rest.read()(ids, 5.0)
        self.assertEqual(RefusedSocket.paths, ["/stream?readonly=true"])
        self.assertEqual((out["ws"], out["ws_error"]), ("refused", "OSError: websocket refused: HTTP/1.1 400 Bad Request"))
        self.assertEqual(sorted(rest.books), ids[:capture_compare.LT_REST_CAP])    # the cap, the largest first
        self.assertEqual(rest.funding, 1)                     # one funding-rates request for every market
        self.assertEqual(out["rest"], {"books": 20, "funding": 1})
        self.assertEqual((out["got"], out["left_out"], len(out["books"])), (20, 10, 20))
        self.assertTrue(all(b["src"] == "rest" for b in out["books"].values()))
        self.assertTrue(out["funding_ok"] and out["next_at"] == NOW + 2.0 and not out["stats"])

    def test_a_websocket_that_answers_needs_no_rest(self):
        rest, sock = Rest(), answering_socket()
        out = rest.read(sock)([1, 0, 2], 5.0)
        self.assertEqual(sock.made[0].path, "/stream?readonly=true")
        self.assertEqual((out["ws"], sorted(out["books"]), sorted(out["stats"])), ("ok", [0, 1, 2], [0, 1, 2]))
        self.assertEqual((rest.books, rest.funding, out["rest"]), ([], 0, {"books": 0, "funding": 0}))
        self.assertTrue(all(b["src"] == "ws" for b in out["books"].values()))

    def test_a_short_websocket_is_topped_up_over_rest(self):
        rest = Rest()
        with mock.patch.object(capture_compare, "LT_WS_WAIT_S", 0.3):
            out = rest.read(answering_socket(deliver=2))([1, 0, 2, 24], 5.0)
        self.assertEqual(out["ws"], "ok")
        self.assertEqual(sorted(rest.books), [2, 24])         # the two the socket did not deliver
        self.assertEqual(rest.funding, 0)                     # its market_stats came
        self.assertEqual(({k: b["src"] for k, b in out["books"].items()}), {1: "ws", 0: "ws", 2: "rest", 24: "rest"})

    def test_rest_stops_sending_at_the_deadline(self):
        rest = Rest(delay=0.4)
        started = time.time()
        out = rest.read()(list(range(30)), 1.0)
        self.assertLess(time.time() - started, 1.3)
        self.assertLess(len(rest.books), 20)                  # what had not started by the deadline was never sent
        self.assertEqual(out["rest"]["books"], len(rest.books))
        self.assertEqual(out["left_out"], 30 - len(rest.books))
        self.assertEqual(out["got"], len(out["books"]))

    def test_nothing_to_read_sends_nothing(self):
        rest = Rest()
        out = rest.read()([], 5.0)
        self.assertEqual((out["ws"], rest.books, rest.funding), (None, [], 0))


class Read(unittest.TestCase):
    def run_reader(self, run_mode, hl=None, lt=stub_lighter, budget_s=8.0, panel=None, raw=OMNI_RAW, release=None,
                   fetched_at=None):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        hl = hl or types.SimpleNamespace(fetch_books=stub_books, round_trip=capture_hl.hl.round_trip)
        reader = capture_compare.Reader(tmp.name, raw, STAMP, panel or FakePanel(panel_docs()), run_mode,
                                        hl=hl, lt_read=lt, budget_s=budget_s, fetched_at=fetched_at).start()
        if release is not None:
            reader.release(*release)
        started = time.time()
        text = reader.finish()
        return tmp.name, text, time.time() - started

    def lines(self, store):
        with gzip.open(capture_compare.day_file(store, STAMP), "rt") as fh:
            return [json.loads(l) for l in fh]

    def test_shadow_reads_and_writes_nothing(self):
        store, text, _ = self.run_reader("shadow")
        self.assertFalse(os.path.exists(os.path.join(store, "compare")))
        self.assertRegex(text, r"^compare \(shadow\): \d+ markets .*hyperliquid \d+ requests, weight \d+ of 300, 0 refused")
        self.assertIn("lighter websocket 9 books, 9 funding of 9 markets; REST 0 requests", text)
        self.assertIn("would write", text)

    def test_on_appends_samples_and_funding_that_compare_py_reads(self):
        store, text, _ = self.run_reader("on")
        path = capture_compare.day_file(store, STAMP)
        self.assertTrue(path.endswith("compare/%s.jsonl.gz" % DAY))
        lines = self.lines(store)
        cost = [l for l in lines if l.get("kind") != "funding"]
        funding = [l for l in lines if l.get("kind") == "funding"]
        self.assertTrue(cost and funding)
        self.assertEqual({l["size"] for l in cost}, {"1k", "100k", "1m"})
        self.assertTrue(all(l["src"] == "compare" and l["snap"] == STAMP and l.get("pair") for l in cost))
        btc = next(l for l in funding if l["key"] == "BTC-PERP")
        self.assertAlmostEqual(btc["hl_funding"], 0.1095)     # 0.0000125 an hour, annualised
        self.assertAlmostEqual(btc["lighter_funding"], 0.10512)       # 0.0012% an hour, the last payment
        self.assertAlmostEqual(btc["lighter_funding_next"], 0.0876)   # 0.0010% an hour, the estimate
        self.assertIn("wrote", text)
        rows, _, _, counts = compare_build.read(store, CONFIG, wider=True)
        self.assertEqual(counts["compare"], 1)
        # a second reading on the same day is one more member of the same file
        reader = capture_compare.Reader(store, OMNI_RAW, "20261124T1030Z", FakePanel(panel_docs()), "on",
                                        hl=types.SimpleNamespace(fetch_books=stub_books, round_trip=capture_hl.hl.round_trip),
                                        lt_read=stub_lighter).start()
        reader.finish()
        with gzip.open(path, "rt") as fh:
            snaps = {json.loads(l)["snap"] for l in fh}
        self.assertEqual(snaps, {STAMP, "20261124T1030Z"})

    def test_a_refused_websocket_reads_lighter_over_rest_and_says_so(self):
        rest = Rest()
        with mock.patch.object(capture_compare, "LT_REST_CAP", 6):
            store, text, _ = self.run_reader("on", lt=rest.read(), panel=FakePanel(panel_docs(config_details())))
        self.assertIn("lighter websocket refused (OSError: websocket refused: HTTP/1.1 400 Bad Request); REST 7 requests "
                      "(6 books, 1 funding-rates), 0 failed; 6 books of 9 markets read, 3 left out (cap 6); funding last 0, "
                      "next 9; 8 requests, at most 33 of Lighter's 60 a minute with the tick's own", text)
        lines = self.lines(store)
        cost = [l for l in lines if l.get("kind") != "funding" and l.get("lighter")]
        read = {l["lighter"] for l in cost if l.get("lighter_src") == "rest"}
        self.assertEqual(len(read), 6)
        self.assertTrue(all(l["lighter_status"] == "ok" and (l["lighter_matched"] or l["omni_bps"] is None)
                            for l in cost if l.get("lighter_src")))
        self.assertTrue(all(l["lighter_status"] == "fetch_failed" for l in cost if not l.get("lighter_src")))
        funding = [l for l in lines if l.get("kind") == "funding" and l.get("lighter")]
        self.assertTrue(funding and all(l["lighter_funding"] is None for l in funding))        # no last payment over REST
        self.assertTrue(all(abs(l["lighter_funding_next"] - 0.00008 * 3 * 365) < 1e-9 for l in funding))
        self.assertTrue(all(l["lighter_at"] == "2026-11-24T10:00:03.000Z" for l in funding))

    def test_the_books_meet_the_refresh_s_copy_not_the_stale_reading(self):
        store, stale_text, _ = self.run_reader("on", raw=STALE_RAW, fetched_at=float(NOW))
        self.assertIn("matched hl 0 lighter 0 of", stale_text)
        self.assertIn("against the tick's Omni reading (60.0s stale)", stale_text)
        store, text, _ = self.run_reader("on", raw=STALE_RAW, fetched_at=float(NOW), release=(FRESH_RAW, NOW + 10.0),
                                         panel=FakePanel(panel_docs(config_details())))
        self.assertIn("against the refresh's Omni copy (1.0s stale)", text)
        quoted = [l for l in self.lines(store) if l.get("kind") != "funding" and l["omni_bps"] is not None]
        self.assertTrue(quoted and all(l["omni_at"] == "2026-11-24T10:00:10.000Z" and l["matched"] for l in quoted))
        self.assertTrue(all(l["lighter_matched"] for l in quoted if l.get("lighter")))
        self.assertIn("matched hl %d lighter %d of" % (len(quoted), sum(1 for l in quoted if l.get("lighter"))), text)

    def test_the_read_waits_for_its_copy_and_the_first_hand_over_counts(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        asked = []

        def counting(jobs, timeout=2.5):
            asked.extend(jobs)
            return stub_books(jobs)
        reader = capture_compare.Reader(tmp.name, STALE_RAW, STAMP, FakePanel(panel_docs()), "on",
                                        hl=types.SimpleNamespace(fetch_books=counting, round_trip=capture_hl.hl.round_trip),
                                        lt_read=stub_lighter).start()
        time.sleep(0.3)
        self.assertEqual(asked, [])                           # no venue is read before the hand-over
        reader.release(FRESH_RAW, NOW + 10.0)
        reader.release()                                      # too late: the refresh's copy stays
        self.assertIn("against the refresh's Omni copy", reader.finish())

    def test_the_weight_cap_holds(self):
        asked = []

        def counting(jobs, timeout=2.5):
            asked.extend(jobs)
            return stub_books(jobs)
        with mock.patch.object(capture_compare, "HL_WEIGHT_CAP", 10):
            _, text, _ = self.run_reader("shadow", hl=types.SimpleNamespace(fetch_books=counting, round_trip=capture_hl.hl.round_trip))
        self.assertLessEqual(2 * len(asked), 10)
        self.assertIn("weight 10 of 10", text)

    def test_a_failure_is_caught_and_nothing_is_written(self):
        def boom(jobs, timeout=2.5):
            raise RuntimeError("socket closed")
        store, text, _ = self.run_reader("on", hl=types.SimpleNamespace(fetch_books=boom, round_trip=capture_hl.hl.round_trip))
        self.assertTrue(text.startswith("compare (on): failed, nothing kept: RuntimeError: socket closed"), text)
        self.assertFalse(os.path.exists(os.path.join(store, "compare")))

    def test_an_overrun_is_dropped_at_the_budget(self):
        def slow(jobs, timeout=2.5):
            time.sleep(1.5)
            return stub_books(jobs)
        store, text, took = self.run_reader("on", hl=types.SimpleNamespace(fetch_books=slow, round_trip=capture_hl.hl.round_trip),
                                            budget_s=0.4)
        self.assertLess(took, 1.2)
        self.assertTrue(text.startswith("compare (on): not done within 0 s, dropped"), text)
        time.sleep(1.4)                                       # the thread ends later and still writes nothing
        self.assertFalse(os.path.exists(os.path.join(store, "compare")))

    def test_a_slow_lighter_keeps_the_hyperliquid_samples(self):
        def slow(ids, timeout):
            time.sleep(1.5)
            return stub_lighter(ids, timeout)
        store, text, took = self.run_reader("on", lt=slow, budget_s=1.0, panel=FakePanel(panel_docs(config_details())))
        self.assertLess(took, 1.4)
        self.assertIn("lighter 9 markets: not done by the budget, nothing kept from it", text)
        cost = [l for l in self.lines(store) if l.get("kind") != "funding"]
        self.assertTrue(any(l["hl_book_bps"] is not None for l in cost))
        self.assertTrue(all(l["lighter_status"] == "fetch_failed" for l in cost if l.get("lighter")))

    def test_without_the_panel_s_answers_only_the_reviewed_pairs_are_read_and_no_hyperliquid_book(self):
        _, text, _ = self.run_reader("shadow", panel=FakePanel({}))
        self.assertIn("compare (shadow): 9 markets", text)
        self.assertIn("hyperliquid 0 requests, weight 0 of 300", text)


def deep_book(usd, mid=100.0, coin=None):
    """A finest book whose thinner side holds about `usd` (60 units of `size` at about `mid`)."""
    return dict(book(mid, 0.01, usd / 60.0 / mid, 20, NOW * 1000 - 100, 2, 4), coin=coin)


def quoted_listing(ticker, *sizes, mid=100.0):
    """An Omni listing quoted at `sizes` ("1k", "100k", "1m") only; no sizes leaves `quotes` without a size."""
    quotes = {"updated_at": "2026-11-24T10:00:01.000000000Z"}
    for size in sizes:
        quotes["size_" + size] = {"bid": "%.4f" % (mid * 0.9998), "ask": "%.4f" % (mid * 1.0002)}
    return {"ticker": ticker, "contract_type": "perpetual", "volume_24h": "1", "mark_price": str(mid), "quotes": quotes}


def market(key, coin):
    return {"key": key, "omni": key, "hl": coin, "hl_dex": None, "taker_fee_bps": 4.5, "lighter": None, "pair": "symbol",
            "group": "crypto"}


class CoarseNeed(unittest.TestCase):
    """The coarse view is asked only where the finest book cannot fill the largest size Omni quotes for the market."""

    round_trip = staticmethod(capture_hl.hl.round_trip)

    def test_the_need_follows_the_largest_size_omni_quotes(self):
        self.assertEqual(capture_compare.largest_quoted(quoted_listing("A-PERP", "1k", "100k")), 100000)
        self.assertEqual(capture_compare.largest_quoted(quoted_listing("A-PERP", "1k", "100k", "1m")), 1000000)
        self.assertEqual(capture_compare.largest_quoted(quoted_listing("A-PERP")), 0)
        markets = [market("MID-PERP", "MID"), market("BIG-PERP", "MID2"), market("THIN-PERP", "THIN"),
                   market("DEEP-PERP", "DEEP"), market("TINY-PERP", "THIN2"), market("GONE-PERP", "FAILED")]
        quotes = {"MID-PERP": quoted_listing("MID-PERP", "1k", "100k"),          # $1M not quoted: the finest fills $100K
                  "BIG-PERP": quoted_listing("BIG-PERP", "1k", "100k", "1m"),    # the finest cannot fill $1M
                  "THIN-PERP": quoted_listing("THIN-PERP", "1k", "100k"),        # the finest cannot fill $100K
                  "DEEP-PERP": quoted_listing("DEEP-PERP", "1k", "100k", "1m"),  # the finest fills $1M
                  "TINY-PERP": quoted_listing("TINY-PERP", "1k"),                # the finest fills $1K
                  "GONE-PERP": quoted_listing("GONE-PERP", "1k", "100k", "1m")}  # its finest book failed
        finest = {"MID": deep_book(3e5), "MID2": deep_book(3e5), "THIN": deep_book(3e4), "DEEP": deep_book(1.2e7),
                  "THIN2": deep_book(3e4), "FAILED": None}
        self.assertIsNone(self.round_trip(finest["MID"], 1000000))             # the old rule (cannot fill $1M) took it
        self.assertEqual(capture_compare.coarse_needs(markets, quotes, finest, self.round_trip),
                         [("MID2", 1000000), ("THIN", 100000)])

    def test_a_market_omni_quotes_at_no_size_needs_none(self):
        markets = [market("A-PERP", "A"), market("B-PERP", "B"), market("C-PERP", "C"), market("D-PERP", "D")]
        quotes = {"A-PERP": quoted_listing("A-PERP"),                            # quotes without a size
                  "B-PERP": dict(quoted_listing("B-PERP"), quotes=None),         # closed
                  "C-PERP": dict(quoted_listing("C-PERP", "1k", "100k", "1m"), quotes={"updated_at": "bad",
                                                                                     "size_1k": {"bid": "1", "ask": "1.1"}})}
        finest = {k: deep_book(10.0) for k in "ABCD"}                            # D is not in the copy at all
        self.assertEqual(capture_compare.coarse_needs(markets, quotes, finest, self.round_trip), [])

    def test_a_shared_coin_takes_the_largest_need_of_its_markets(self):
        markets = [market("X-SWAP", "X"), market("Y-PERP", "Y"), market("X-PERP", "X")]
        finest = {"X": deep_book(3e5), "Y": deep_book(3e5)}
        quotes = {"X-SWAP": quoted_listing("X-SWAP", "1k", "100k"), "Y-PERP": quoted_listing("Y-PERP", "1k", "100k", "1m"),
                  "X-PERP": quoted_listing("X-PERP", "1k", "100k", "1m")}
        # X keeps the place of X-SWAP, its largest market, ahead of Y; X-PERP's $1M is X's need
        self.assertEqual(capture_compare.coarse_needs(markets, quotes, finest, self.round_trip), [("X", 1000000), ("Y", 1000000)])
        quotes["X-PERP"] = quoted_listing("X-PERP", "1k")
        self.assertEqual(capture_compare.coarse_needs(markets, quotes, finest, self.round_trip), [("Y", 1000000)])

    def run_planned(self, markets, depth, quotes, cap=None, budget_s=8.0, finest_delay=0.0, stamp=STAMP):
        """Reader._run on `markets` as plan's answer, books from `depth` {coin: dollars on the thinner side of the
        finest view; the coarse view always fills $1M}. Returns (jobs asked, log text, samples)."""
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        asked = []

        def books(jobs, timeout=2.5):
            asked.extend(jobs)
            if jobs and jobs[0][1] == "finest":
                time.sleep(finest_delay)
            return {(c, agg): deep_book(depth[c] if agg == "finest" else 1.2e7, coin=c) for c, agg in jobs}
        raw = json.dumps({"listings": list(quotes.values())}).encode()
        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.object(capture_compare, "plan", return_value=(markets, {})))
            if cap is not None:
                stack.enter_context(mock.patch.object(capture_compare, "HL_WEIGHT_CAP", cap))
            reader = capture_compare.Reader(tmp.name, raw, stamp, FakePanel(panel_docs()), "on",
                                            hl=types.SimpleNamespace(fetch_books=books, round_trip=self.round_trip),
                                            lt_read=stub_lighter, budget_s=budget_s).start()
            text = reader.finish()
        with gzip.open(capture_compare.day_file(tmp.name, stamp), "rt") as fh:
            samples = [json.loads(l) for l in fh if '"kind":"funding"' not in l]
        return asked, text, samples

    def test_a_shared_coin_is_asked_once_a_view_and_both_markets_get_its_coarse_cost(self):
        markets = [market("X-SWAP", "X"), market("Y-PERP", "Y"), market("X-PERP", "X")]
        quotes = {"X-SWAP": quoted_listing("X-SWAP", "1k", "100k"), "Y-PERP": quoted_listing("Y-PERP", "1k", "100k"),
                  "X-PERP": quoted_listing("X-PERP", "1k", "100k", "1m")}
        asked, text, samples = self.run_planned(markets, {"X": 3e5, "Y": 3e5}, quotes)
        self.assertEqual(asked, [("X", "finest"), ("Y", "finest"), ("X", "nsf4")])
        self.assertIn("hyperliquid 3 requests, weight 6 of 300, 0 refused or failed, 1 coarse (0 more needed, cut by the cap), "
                      "0 over the cap", text)
        at_1m = {s["key"]: s for s in samples if s["size"] == "1m"}
        self.assertEqual((at_1m["X-SWAP"]["hl_agg"], at_1m["X-PERP"]["hl_agg"]), ("nsf4", "nsf4"))
        self.assertEqual(at_1m["Y-PERP"]["hl_status"], "insufficient_depth")   # Y is not quoted at $1M: no coarse book
        both = sum(1 for s in samples if s["omni_bps"] is not None and s["hl_book_bps"] is not None)
        self.assertEqual(both, 7)                                              # 3 at $1K, 3 at $100K, X-PERP at $1M
        self.assertIn("matched hl %d lighter 0 of 9 samples (both costs hl %d lighter 0), against" % (
            sum(1 for s in samples if s["matched"]), both), text)

    def test_the_cap_serves_the_1m_need_every_reading_and_rotates_the_rest_by_the_stamp(self):
        keys = ["A", "B", "C", "D", "E", "F"]
        markets = [market(k + "-PERP", k) for k in keys]
        quotes = {k + "-PERP": quoted_listing(k + "-PERP", "1k", "100k") for k in keys}
        quotes["B-PERP"] = quoted_listing("B-PERP", "1k")                      # B's finest fills $1K: it needs none
        quotes["D-PERP"] = quoted_listing("D-PERP", "1k", "100k", "1m")        # D's need is $1M
        depth = {k: 3e4 for k in keys}                                         # every finest book fills $1K, not $100K
        served = []
        for stamp in ("20261124T2300Z", "20261124T2331Z", "20261125T0000Z", "20261125T0030Z"):   # four half-hours
            asked, text, _ = self.run_planned(markets, depth, quotes, cap=16, stamp=stamp)       # room for 2 coarse
            coarse = [c for c, agg in asked if agg == "nsf4"]
            self.assertEqual(len(coarse), 2)
            self.assertIn("D", coarse)                                         # the $1M need, in every reading
            served += [c for c in coarse if c != "D"]
            self.assertIn("8 requests, weight 16 of 16, 0 refused or failed, 2 coarse (3 more needed, cut by the cap, "
                          "rotated), 0 over the cap", text)
        self.assertEqual(sorted(served), ["A", "C", "E", "F"])                 # each of the four once in four readings

    def test_coarse_books_left_for_time_are_counted_apart_from_the_cap(self):
        keys = ["A", "B", "C"]
        markets = [market(k + "-PERP", k) for k in keys]
        quotes = {k + "-PERP": quoted_listing(k + "-PERP", "1k", "100k") for k in keys}
        asked, text, _ = self.run_planned(markets, {k: 3e4 for k in keys}, quotes, cap=10, budget_s=1.0, finest_delay=0.6)
        self.assertEqual([agg for _, agg in asked], ["finest"] * 3)          # half the budget gone: no coarse request
        self.assertIn("3 requests, weight 6 of 10, 0 refused or failed, 0 coarse (1 more needed, cut by the cap, rotated; "
                      "2 needed, not asked: out of time), 0 over the cap", text)


def stamps(first, count):
    """`count` consecutive half-hour stamps from `first` ("20261124T2200Z")."""
    start = datetime.datetime.strptime(first, "%Y%m%dT%H%MZ")
    return [(start + datetime.timedelta(minutes=30 * i)).strftime("%Y%m%dT%H%MZ") for i in range(count)]


class CoarseRotation(unittest.TestCase):
    """coarse_pick: everything when it fits; past the cap the $1M needs first and the rest in turns by the stamp."""

    NEEDED = [("M1", 1000000), ("A", 100000), ("B", 100000), ("M2", 1000000), ("C", 100000), ("D", 1000),
              ("E", 100000), ("F", 100000), ("G", 100000)]

    def test_the_half_hour_index_runs_on_across_days_and_a_late_stamp_keeps_its_half_hour(self):
        hh = capture_compare.half_hour
        self.assertEqual(hh("20261202T1431Z"), hh("20261202T1430Z"))
        self.assertEqual(hh("20261202T1430Z"), hh("20261202T1400Z") + 1)
        self.assertEqual(hh("20261203T0000Z"), hh("20261202T2330Z") + 1)
        self.assertEqual(hh("20261202T1430Z"), 1796221800 // 1800)             # 2026-12-02 14:30 UTC
        self.assertEqual(hh("not a stamp"), 0)

    def test_when_the_needed_coins_fit_nothing_changes(self):
        coins = [c for c, _ in self.NEEDED]
        for room in (9, 10, 75):
            for stamp in stamps("20261124T2200Z", 5):
                self.assertEqual(capture_compare.coarse_pick(self.NEEDED, room, stamp), (coins, False))
        self.assertEqual(capture_compare.coarse_pick([], 0, STAMP), ([], False))

    def test_over_consecutive_readings_every_rotated_coin_is_served_the_same_number_of_times_within_one(self):
        rotated = ["A", "B", "C", "D", "E", "F", "G"]                           # 7 coins, 5 - 2 = 3 slots
        for count in (7, 20, 61):                                              # runs that cross midnight
            served = {c: 0 for c in rotated}
            for stamp in stamps("20261124T2200Z", count):
                picked, turned = capture_compare.coarse_pick(self.NEEDED, 5, stamp)
                self.assertTrue(turned)
                self.assertEqual(len(picked), 5)
                self.assertEqual([c for c in picked if c in ("M1", "M2")], ["M1", "M2"])     # every reading
                self.assertEqual(picked, [c for c, _ in self.NEEDED if c in picked])          # rank order kept
                for c in picked:
                    if c in served:
                        served[c] += 1
            self.assertLessEqual(max(served.values()) - min(served.values()), 1, (count, served))
            self.assertEqual(sum(served.values()), 3 * count)
            if count == 7:
                self.assertEqual(set(served.values()), {3})                    # one full turn: exactly 3 each

    def test_more_1m_needs_than_room_serves_the_largest_and_rotates_nothing(self):
        self.assertEqual(capture_compare.coarse_pick(self.NEEDED, 1, STAMP), (["M1"], False))
        self.assertEqual(capture_compare.coarse_pick(self.NEEDED, 2, STAMP), (["M1", "M2"], False))
        self.assertEqual(capture_compare.coarse_pick(self.NEEDED, 0, STAMP), ([], False))


class RefreshHandsOver(unittest.TestCase):
    """ci/capture.py refresh: the fresh copy goes to on_fresh before the sampler, and nothing else changes."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = tmp.name
        rows = [{"snap": STAMP, "src": "live", "key": "K%d" % i, "omni_bps": 1.0, "matched": False} for i in range(18)]
        path = capture_hl.day_path(self.store, STAMP)
        os.makedirs(os.path.dirname(path))
        with open(path, "w") as fh:
            fh.write("".join(json.dumps(r) + "\n" for r in rows))

    def refresh(self, answer, on_fresh="absent", events=None):
        events, clock = [] if events is None else events, tvp.FakeClock(NOW)

        def fetch(url, budget_s=0, timeout=None):
            events.append("fetch")
            return answer, {"attempts": 1, "waited_s": 0.0}

        def run(cmd, **kw):
            events.append("sampler")
            return types.SimpleNamespace(returncode=0, stdout="")
        kw = {} if on_fresh == "absent" else {"on_fresh": on_fresh}
        with mock.patch.object(capture.subprocess, "run", run):
            text = capture.refresh(self.store, "http://127.0.0.1:9/unused", STALE_RAW, float(NOW), STAMP, fetch=fetch,
                                   clock=clock, sleep=clock.sleep, **kw)
        return text, events

    def test_the_fresh_copy_is_handed_over_before_the_sampler_and_the_text_is_the_same(self):
        plain, plain_events = self.refresh(FRESH_RAW)
        got, events = [], []

        def hand(body, at):
            got.append((body, at))
            events.append("hand")
        text, _ = self.refresh(FRESH_RAW, on_fresh=hand, events=events)
        self.assertEqual(text, plain)
        self.assertTrue(plain.startswith("refresh: first reading 60.0s stale, matched 0/18; 1 polls, staleness 1.0s"), plain)
        self.assertEqual(got, [(FRESH_RAW, NOW + 10.0)])
        self.assertEqual(plain_events, ["fetch", "sampler"])
        self.assertEqual(events, ["fetch", "hand", "sampler"])  # before the sampler, and no request added

    def test_a_raising_hook_changes_nothing_and_no_fresh_copy_hands_nothing_over(self):
        plain, _ = self.refresh(FRESH_RAW)

        def boom(body, at):
            raise RuntimeError("hook")
        self.assertEqual(self.refresh(FRESH_RAW, on_fresh=boom)[0], plain)
        got = []
        text, _ = self.refresh(STALE_RAW, on_fresh=lambda body, at: got.append(at))
        self.assertIn("no fresh copy", text)
        self.assertEqual(got, [])


class OnceWithCompare(unittest.TestCase):
    """ci/capture.py once with VM_COMPARE off, shadow and on, against the collector without the read."""

    def run_once(self, store, value, fetch=stub_books, lt=stub_lighter, **kw):
        env = {k: v for k, v in os.environ.items() if k != "VM_COMPARE"}
        if value is not None:
            env["VM_COMPARE"] = value
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(capture_compare.hyperliquid, "fetch_books", fetch), \
                mock.patch.object(capture_compare, "lighter_read", lt):
            return tvp.OnceEndToEnd.run_once(self, store, **kw)

    def test_off_shadow_and_on_leave_the_reading_byte_for_byte(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        at = lambda name: os.path.join(tmp.name, name)
        rc, out_old = self.run_once(at("old"), None, new=False)
        before = tvp.old_files(at("old"))
        for value in (None, "off", "shadow", "on"):
            rc, out = self.run_once(at(str(value)), value)
            self.assertEqual(rc, 0, out)
            self.assertEqual(tvp.old_files(at(str(value))), before, value)
            written = os.path.exists(os.path.join(at(str(value)), "compare"))
            self.assertEqual(written, value == "on", value)
            self.assertEqual("venues: compare (" in out, value in ("shadow", "on"), (value, out))
        self.assertIn("venues: compare (on):", out)
        self.assertIn("against the tick's Omni reading (0.0s stale)", out)       # no refresh: the reading itself

    def test_a_raising_or_overrunning_read_changes_nothing_and_the_exit_code_stays(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        at = lambda name: os.path.join(tmp.name, name)
        self.run_once(at("old"), None, new=False)
        before = tvp.old_files(at("old"))

        def boom(jobs, timeout=2.5):
            raise RuntimeError("refused")

        def slow(jobs, timeout=2.5):
            time.sleep(1.0)
            return stub_books(jobs)
        rc, out = self.run_once(at("boom"), "on", fetch=boom)
        self.assertEqual(rc, 0)
        self.assertEqual(tvp.old_files(at("boom")), before)
        self.assertIn("compare (on): failed, nothing kept: RuntimeError: refused", out)
        with mock.patch.object(capture_compare, "BUDGET_S", 0.3):
            rc, out = self.run_once(at("slow"), "on", fetch=slow)
        self.assertEqual(rc, 0)
        self.assertEqual(tvp.old_files(at("slow")), before)
        self.assertIn("not done within", out)
        with mock.patch.object(capture_compare, "start", side_effect=RuntimeError("cannot start")):
            rc, out = self.run_once(at("nostart"), "shadow")
        self.assertEqual(rc, 0)
        self.assertEqual(tvp.old_files(at("nostart")), before)
        self.assertIn("compare read not started: RuntimeError: cannot start", out)

    def test_a_refused_lighter_websocket_changes_nothing_either(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        at = lambda name: os.path.join(tmp.name, name)
        self.run_once(at("old"), None, new=False)
        rc, out = self.run_once(at("on"), "on", lt=Rest().read())
        self.assertEqual(rc, 0)
        self.assertEqual(tvp.old_files(at("on")), tvp.old_files(at("old")))
        self.assertIn("lighter websocket refused (OSError: websocket refused: HTTP/1.1 400 Bad Request)", out)


class OnceWithRefresh(unittest.TestCase):
    """The tick's reading is a stale copy (60 s), the nine do not match, the refresh polls once and gets a fresh copy:
    the comparison read pairs with that copy, adds no Omni request, and changes none of the collector's files."""

    def run_once(self, store, value, new=True):
        polls, real = [], capture.refresh

        def fetch(url, budget_s=0, timeout=None):
            polls.append(timeout)
            return FRESH_RAW, {"attempts": 1, "waited_s": 0.0}

        def refresh(store_, url, raw, fetched_at, stamp, **kw):
            clock = tvp.FakeClock(fetched_at)
            return real(store_, url, raw, fetched_at, stamp, fetch=fetch, clock=clock, sleep=clock.sleep, **kw)
        env = {k: v for k, v in os.environ.items() if k != "VM_COMPARE"}
        if value is not None:
            env["VM_COMPARE"] = value
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(capture_compare.hyperliquid, "fetch_books", stub_books), \
                mock.patch.object(capture_compare, "lighter_read", stub_lighter):
            rc, out = tvp.OnceEndToEnd.run_once(self, store, new=new, omni=STALE_RAW,
                                                extra=[mock.patch.object(capture, "refresh", refresh)])
        return rc, out, polls

    def test_the_read_pairs_with_the_refresh_s_copy_and_the_collector_s_files_stay_byte_for_byte(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        at = lambda name: os.path.join(tmp.name, name)
        rc, out, polls = self.run_once(at("old"), None, new=False)
        self.assertEqual((rc, len(polls)), (0, 1), out)
        before = tvp.old_files(at("old"))
        entry = json.loads(before["capture/%s.log" % DAY])
        self.assertTrue(entry["refresh"].startswith("refresh: first reading 60.0s stale, matched 0/18; 1 polls, staleness 1.0s; "
                                                    "matched after 18/18"), entry)
        for value in (None, "off", "shadow", "on"):
            rc, out, polls = self.run_once(at(str(value)), value)
            self.assertEqual(rc, 0, out)
            self.assertEqual(len(polls), 1, value)            # no Omni request added
            self.assertEqual(tvp.old_files(at(str(value))), before, value)
        self.assertIn("against the refresh's Omni copy (1.0s stale)", out)
        with gzip.open(capture_compare.day_file(at("on"), STAMP), "rt") as fh:
            lines = [json.loads(l) for l in fh]
        quoted = [l for l in lines if l.get("kind") != "funding" and l["omni_bps"] is not None]
        self.assertTrue(quoted and all(l["omni_at"] == "2026-11-24T10:00:10.000Z" and l["matched"] for l in quoted))
        self.assertIn("matched hl %d " % len(quoted), out)


if __name__ == "__main__":
    unittest.main()
