"""Offline fixtures for the optional Binance column. No exchange requests or private data."""
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from tests.test_execution_compare import CONFIG, C, gate, write
from tests.test_execution_snapshot import sample

cex = C.cex
START = datetime(2026, 12, 19, tzinfo=timezone.utc)


def iso(t):
    return t.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def key(t):
    return t.strftime("%Y%m%dT%H%MZ")


def point(t, ticker="BTC-PERP", **changes):
    _, unit, symbol = cex.instrument(ticker)
    return dict({"symbol": symbol, "at": iso(t), "fee": cex.taker_fee(ticker), "bps": 11.25, "unit": unit,
                 "coarse": False, "split": False, "feeAssumed": True}, **changes)


def quotes(cell):
    return {"1k": cell, "100k": cell, "1m": None}


def packet(t, records):
    return {"schema": 1, "boundary": key(t), "Binance": records}


class Binance(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = tmp.name
        self.folder = Path(self.store, "binance")
        self.folder.mkdir()
        self.market = {"as_of": iso(START), "rows": [
            {"ticker": "BTC-PERP", "name": "Bitcoin", "type": "perp", "vol24h": 500.0, "group": "crypto_majors"}]}
        env = patch.dict(os.environ, {"VM_COMPARE_PUBLISH": "on"})
        env.start()
        self.addCleanup(env.stop)

    def save(self, t, records):
        path = self.folder / (key(t) + ".json")
        path.write_text(json.dumps(packet(t, records)))
        return path

    def build(self):
        return C.build(CONFIG, self.store, self.market)

    def check_gate(self, doc):
        with patch.object(gate, "STORE", self.store):
            rep = gate.Report()
            gate.check_execution_compare(rep, {"execution_compare": doc, "markets_latest": self.market})
            return rep.rows[-1]

    def slot(self, n, offset=5, missing_fee=False, **changes):
        t = START + timedelta(minutes=n*30)
        self.market["as_of"] = iso(t)
        row = sample(snap=key(t), omni_at=iso(t), omni_bps=1.5, hl_at=iso(t), lighter_at=iso(t),
                     hl_fee_side_bps=None if missing_fee else 4.5)
        write(self.store, "compare", t.date().isoformat(), [row])
        return self.save(t, {"BTC-PERP": quotes(point(t + timedelta(seconds=offset), **changes))})

    def test_instruments_units_and_regular_taker_rates(self):
        self.assertEqual(cex.instrument("US500-PERP"), ("SPY", "USDT", "SPYUSDT"))
        self.assertEqual(cex.instrument("EURUSD-SWAP"), ("EURUSD", "USDC", "EURUSDUSDC"))
        self.assertEqual(cex.taker_fee("GBPUSD-SWAP"), 4)
        self.assertEqual(cex.taker_fee("NVDA-PERP"), 4)
        self.assertEqual(cex.taker_fee("1000PEPE-PERP"), 5)
        for ticker in ["UNKNOWN-PERP", "SKHY-PERP", "US500-SWAP", "EURUSD-PERP", "BTC-SWAP", None]:
            self.assertIsNone(cex.instrument(ticker))
            self.assertIsNone(cex.taker_fee(ticker))

    def test_reject_bad_envelopes_and_isolate_invalid_cells(self):
        stamp = key(START)
        good = point(START)
        data = packet(START, {"BTC-PERP": quotes(good)})
        decode = lambda obj: cex.decode_snapshot(json.dumps(obj), stamp)
        self.assertEqual(decode(data)["Binance"]["BTC-PERP"]["100k"], good)
        for bad in [dict(data, schema=True), dict(data, schema=2), dict(data, boundary="wrong"),
                    dict(data, unknown={}), dict(data, Binance=[]), {}, []]:
            self.assertEqual(decode(bad), {})
        for field, wrong in [("fee", 4), ("symbol", "ETHUSDT"), ("at", iso(START - timedelta(minutes=30))),
                             ("at", True), ("at", []), ("at", "2026-13-19T00:00:00.000Z"), ("bps", float("nan")),
                             ("bps", True), ("bps", 10**500), ("unit", "USD"), ("coarse", True),
                             ("feeAssumed", False), ("split", 1), ("raw", "untrusted")]:
            doc = packet(START, {"BTC-PERP": dict(quotes(good), **{"100k": dict(good, **{field: wrong})})})
            self.assertEqual(decode(doc)["Binance"]["BTC-PERP"], {"1k": good, "100k": None, "1m": None})
        self.assertEqual(cex.decode_snapshot(b"{", stamp), {})
        self.assertEqual(cex.decode_snapshot(b"x" * (cex.MAX_BYTES + 1), stamp), {})
        self.assertEqual(cex.read_snapshot(self.store, "../path"), {})

    def test_optional_column_and_new_markets_vanish_and_return(self):
        self.market["rows"] += [
            {"ticker": "NFLX-PERP", "group": "tradfi_perp", "cls": "equity", "ba100k_bps": 3, "quote_at": iso(START)},
            {"ticker": "EURUSD-SWAP", "group": "tradfi_swap", "cls": "index"}]
        for i in (0, 1, 2):
            t = START + timedelta(minutes=i*30)
            self.market["as_of"] = iso(t)
            if i != 1:
                self.save(t, {"NFLX-PERP": quotes(point(t, "NFLX-PERP", split=True)),
                              "EURUSD-SWAP": quotes(point(t, "EURUSD-SWAP"))})
            doc = self.build()
            view = doc["snapshot"]
            self.assertEqual(view["venues"], ["Omni", "Hyperliquid", "Lighter"] + ([] if i == 1 else ["Binance"]))
            if i == 1:
                self.assertFalse(view["rows"])
            else:
                self.assertTrue(view["rows"][0]["100k"][3]["split"])
                self.assertEqual(view["rows"][1]["100k"][3]["unit"], "USDC")
                self.assertEqual(len(view["rows"][0]["1m"]), 4)
                if not i:
                    self.assertEqual(view["rows"][0]["100k"][0]["bps"], 3)
            self.assertFalse(any(v["key"] == "binance" for v in doc["venues"]))

    def test_wider_switch_suppresses_binance_snapshot_and_history(self):
        for n in range(8):
            self.slot(n)
        shared = C.read(self.store, CONFIG)
        with patch.dict(os.environ, {"VM_COMPARE_PUBLISH": "off"}), \
             patch.object(cex, "read_snapshot", side_effect=AssertionError("disabled source read")):
            doc = C.build(CONFIG, self.store, self.market, samples=shared)
            self.assertEqual(doc["snapshot"]["venues"], ["Omni", "Hyperliquid", "Lighter"])
            self.assertNotIn("binance", doc["range"]["All"]["BTC-PERP"]["100k"])
            self.assertNotIn("Binance", json.dumps(self.build()))
            self.assertEqual(self.check_gate(self.build())[2], "pass")
        enabled = self.build()
        self.assertIn("Binance", enabled["snapshot"]["venues"])
        self.assertEqual(enabled["range"]["All"]["BTC-PERP"]["100k"]["binance_n"], 8)

    def test_history_floor_overlap_timing_and_legacy_independence(self):
        for i in range(7):
            self.slot(i)
        self.slot(7, split=True)
        self.slot(8, offset=46)
        thin = self.build()
        cost = thin["range"]["All"]["BTC-PERP"]["100k"]
        self.assertEqual((cost["binance_n"], cost["binance_split_n"]), (7, 1))
        self.assertIsNone(cost["binance_all"])
        self.assertFalse(thin["snapshot"]["rows"][0]["100k"][3]["matched"])
        self.slot(9)
        doc = self.build()
        self.assertEqual(doc["venues"][-1]["key"], "binance")
        self.assertEqual(doc["markets"][0]["binance"], "BTCUSDT")
        cost = doc["range"]["All"]["BTC-PERP"]["100k"]
        self.assertEqual([cost[k] for k in ("binance_n", "binance_common_n", "binance", "binance_all", "binance_fee")],
                         [8, 8, 1.25, 11.25, 10])
        self.assertTrue(cost["cheapest"])
        self.assertFalse(cost["cheapest_binance"])
        self.assertTrue(cost["cheapest_fee_binance"])
        self.assertNotIn("binance", doc["range"]["All"]["BTC-PERP"]["funding"])
        self.assertEqual(C.check(CONFIG, self.store, doc, self.market), [])
        verdict = self.check_gate(doc)
        self.assertEqual(verdict[2], "pass", verdict)
        with patch.object(cex, "read_snapshot", return_value={}):
            original = self.build()
        for label, old in original["range"].items():
            for size, base in old["BTC-PERP"].items():
                new = doc["range"][label]["BTC-PERP"][size]
                self.assertEqual({k: v for k, v in new.items() if "binance" not in k}, base)
        cost["binance_all"] += 1
        self.assertTrue(C.check(CONFIG, self.store, doc, self.market))
        self.assertNotEqual(self.check_gate(doc)[2], "pass")

    def test_unknown_peer_fee_never_becomes_a_fee_inclusive_verdict(self):
        for i in range(8):
            self.slot(i, missing_fee=True)
        cell = self.build()["range"]["All"]["BTC-PERP"]["100k"]
        self.assertEqual(cell["binance_n"], 8)
        self.assertIsNone(cell["cheapest_fee_binance"])

    def test_ticker_with_wrong_category_cannot_acquire_a_binance_quote(self):
        self.market["rows"][0].update(group="tradfi_perp", cls="equity")
        for n in range(8):
            self.slot(n)
        doc = self.build()
        self.assertEqual(doc["snapshot"]["venues"], ["Omni", "Hyperliquid", "Lighter"])
        self.assertNotIn("binance", doc["range"]["All"]["BTC-PERP"]["100k"])
        self.assertIn("unreviewed Lighter TradFi", self.check_gate(doc)[3][0])
