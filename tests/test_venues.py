"""Omni against Hyperliquid (pipeline/build_venues.py) and the pairs it reads (pipeline/config/hl_pairs.json).

    /usr/bin/python3 -m unittest tests.test_venues
"""
import gzip
import json
import os
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "pipeline"))
import build_venues as V  # noqa: E402


def gz(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with gzip.open(path, "wt") as fh:
        fh.write(text)


def listing(t, vol, px):
    return {"ticker": t, "name": t, "mark_price": str(px), "volume_24h": str(vol), "open_interest": {"long_open_interest": "6", "short_open_interest": "4"}}


def panel(snap, main, xyz, io):
    part = lambda rows: {"at": "x", "fields": ["openInterest", "markPx", "dayNtlVlm"], "rows": {k: ["4", str(px), str(v)] for k, (v, px) in rows.items()}}
    return {"snap": snap, "t": "x", "hl": {"": part(main), "xyz": part(xyz), "io": part(io)}, "lighter": {}, "failed": {}}


class Build(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = self.tmp.name
        self.store, self.out = os.path.join(d, "store"), os.path.join(d, "out")
        os.makedirs(self.out)
        readings = [
            ("20261201T0000Z", {"A": (1000, 10.0), "C": (50, 2.0)}, {"xyz:B": (300, 5.0)}, {"io:B": (100, 5.01)},
             [listing("A-PERP", 100, 10.01), listing("B-PERP", 500, 5.0), listing("C-PERP", 10, 2.0), listing("D-PERP", 7, 1)]),
            ("20261201T0030Z", {"A": (2000, 10.0), "C": (50, 2.0)}, {"xyz:B": (300, 5.0)}, {},
             [listing("A-PERP", 3000, 10.0), listing("B-PERP", 500, 5.0), listing("C-PERP", 10, 1.0)]),
        ]
        lines = []
        for snap, main, xyz, io, lst in readings:
            gz(os.path.join(self.store, "snapshots", snap + ".json.gz"), json.dumps({"listings": lst}))
            lines.append(json.dumps(panel(snap, main, xyz, io)))
        gz(os.path.join(self.store, "panel", "2026-12-01.jsonl.gz"), "\n".join(lines) + "\n")
        self.pairs = os.path.join(d, "pairs.json")
        with open(self.pairs, "w") as fh:
            json.dump({"price_tolerance": 0.02, "pairs": [{"omni": "A-PERP", "hl": ["A"]}, {"omni": "B-PERP", "hl": ["xyz:B", "io:B"]},
                                                          {"omni": "C-PERP", "hl": ["C"]}, {"omni": "D-PERP", "hl": ["D"]}], "left_out": []}, fh)
        self.saved = (V.PAIRS, V.OUT, V.SNAPSHOT_DIRS, V.STORE)
        V.PAIRS, V.OUT, V.SNAPSHOT_DIRS, V.STORE = self.pairs, self.out, [os.path.join(self.store, "snapshots")], self.store

    def tearDown(self):
        V.PAIRS, V.OUT, V.SNAPSHOT_DIRS, V.STORE = self.saved
        self.tmp.cleanup()

    def test_the_latest_reading_and_the_daily_one(self):
        doc, why = V.build(self.store)
        self.assertIsNone(why)
        self.assertEqual(doc["as_of"], "2026-12-01T00:30:00Z")
        # B is read only where both its markets are; C's prices disagree at the latest reading; D is not on Hyperliquid
        self.assertEqual([(r["ticker"], r["omni_vol"], r["hl_vol"], r["ratio"]) for r in doc["rows"]], [("A-PERP", 3000.0, 2000.0, 1.5)])
        self.assertEqual((doc["won"], doc["of"]), (1, 1))
        # one-sided on both: Omni's long plus short (10) against Hyperliquid's openInterest x markPx halved (4 x 10 / 2)
        self.assertEqual((doc["rows"][0]["omni_oi"], doc["rows"][0]["hl_oi"], doc["rows"][0]["oi_ratio"]), (10.0, 20.0, 0.5))
        self.assertEqual(doc["lead"], {"ticker": "A-PERP", "label": "A", "ratio": 1.5})
        self.assertEqual(doc["share"], 1.5)
        self.assertEqual(doc["top_oi"], [{"label": "A", "ratio": 0.5}])
        self.assertNotIn("dates", doc)                                       # the daily part has its own calendar
        self.assertEqual(doc["history"]["dates"], ["2026-12-01"])
        self.assertEqual((doc["history"]["won"], doc["history"]["of"]), ([1], [3]))  # B: 500 > 400; A: 100 < 1000; C: 10 < 50
        self.assertEqual(doc["top"], [{"label": "A", "ratio": 1.5}])
        self.assertEqual((doc["history"]["tickers"], doc["history"]["series"]), (["A-PERP"], {"A-PERP": [0.1]}))

    def test_check_uses_source_precision_for_small_volume_and_open_interest(self):
        stamp = "20261201T0100Z"
        line = panel(stamp, {"A": (270.283524, 10)}, {}, {})
        line["hl"][""]["rows"]["A"][0] = "0.0004"
        gz(os.path.join(self.store, "panel", "extra.jsonl.gz"), json.dumps(line))
        gz(os.path.join(self.store, "snapshots", stamp + ".json.gz"),
           json.dumps({"listings": [listing("A-PERP", 48570.914, 10)]}))
        doc, _ = V.build(self.store)
        row = doc["rows"][0]
        self.assertEqual((row["hl_vol"], row["ratio"]), (270.28, 179.703569))
        self.assertEqual((row["hl_oi"], row["oi_ratio"]), (0.0, 5000.0))
        V.write(doc)
        self.assertEqual(V.check(), 0)
        row["ratio"] = round(row["omni_vol"] / row["hl_vol"], 6)
        V.write(doc)
        self.assertEqual(V.check(), 1)

    def test_check_rebuilds_and_compares(self):
        doc, _ = V.build(self.store)
        V.write(doc)
        self.assertEqual(V.check(), 0)
        doc["won"] = 0
        V.write(doc)
        self.assertEqual(V.check(), 1)


class Pairs(unittest.TestCase):
    def test_every_pair_carries_its_evidence_and_no_market_is_used_twice(self):
        with open(os.path.join(ROOT, "pipeline", "config", "hl_pairs.json")) as fh:
            cfg = json.load(fh)
        seen, omni = set(), set()
        for p in cfg["pairs"]:
            self.assertTrue(p["hl"] and p["evidence"], p["omni"])
            self.assertNotIn(p["omni"], omni)
            omni.add(p["omni"])
            for name in p["hl"]:
                self.assertNotIn(name, seen, name)
                seen.add(name)
                if ":" not in name:   # the main dex carries crypto only, paired by symbol and price
                    self.assertIn("price", p["evidence"])
            for m in p["evidence"].get("markets", []):
                self.assertTrue(m["url"].startswith("https://docs."), m)
        for l in cfg["left_out"]:
            self.assertTrue(l["reason"])
            self.assertFalse(any(p["omni"] == l["omni"] and l["hl"] in p["hl"] for p in cfg["pairs"]), l)


if __name__ == "__main__":
    unittest.main()
