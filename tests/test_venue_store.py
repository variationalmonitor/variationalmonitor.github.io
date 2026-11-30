"""pipeline/venue_store.py: the venues' day files (one gzip member per reading) and the exact encoding of book
levels, checked by walking decoded books with the same cost function the collector uses."""
import gzip
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from venue_fixtures import *  # noqa: E402,F401,F403

venue_store, hyperliquid = pipeline("venue_store", "sources.hyperliquid")


class VenueStore(unittest.TestCase):
    def test_a_book_comes_back_exactly_and_costs_the_same_to_the_last_bit(self):
        for original in (hl_books()["BTC"]["finest"], hl_books()["SOL"]["nsf5"], lighter_reading()["books"][1],
                         {"time": 5, "levels": [[{"px": "0.1", "sz": "1e-05"}, {"px": "0.09", "sz": "12"}],
                                                [{"px": "0.11", "sz": "3.50"}, {"px": "0.125", "sz": "7"}]]}):
            back = venue_store.decode_book(json.loads(json.dumps(venue_store.encode_book(original))))
            self.assertEqual(back["time"], original["time"])
            for side, was in zip(back["levels"], original["levels"]):
                self.assertEqual([(Dec(l["px"]), Dec(l["sz"])) for l in side], [(Dec(l["px"]), Dec(l["sz"])) for l in was])
            for usd in (1e3, 1e5, 1e6, 3e6):
                self.assertEqual(hyperliquid.round_trip(back, usd), hyperliquid.round_trip(original, usd), usd)

    def test_a_side_is_cut_at_the_level_where_the_notional_reaches_the_depth(self):
        levels = [{"px": "10", "sz": "30"}, {"px": "9", "sz": "50"}, {"px": "8", "sz": "100"}, {"px": "7", "sz": "1"}]
        self.assertEqual(venue_store.cut(levels, 300), levels[:1])
        self.assertEqual(venue_store.cut(levels, 301), levels[:2])
        self.assertEqual(venue_store.cut(levels, 1e9), levels)
        enc = venue_store.encode_book({"time": 1, "levels": [levels, levels[:1]]}, depth_usd=500)
        self.assertEqual((len(enc["bids"][0]), len(enc["asks"][0]), enc["levels"]), (2, 1, [4, 1]))

    def test_a_number_that_is_not_finite_is_refused(self):
        with self.assertRaises(ValueError):
            venue_store.encode_book({"time": 1, "levels": [[{"px": "NaN", "sz": "1"}], [{"px": "2", "sz": "1"}]]})

    def test_lines_are_added_as_whole_gzip_members(self):
        with tempfile.TemporaryDirectory() as store:
            path = venue_store.day_file(store, venue_store.PANEL, STAMP)
            self.assertTrue(path.endswith(os.path.join("panel", "2026-11-24.jsonl.gz")))
            first = venue_store.append_line(path, {"n": 1})
            venue_store.append_line(path, {"n": 2})
            self.assertEqual(venue_store.read_lines(path), [{"n": 1}, {"n": 2}])
            with open(path, "rb") as fh:
                raw = fh.read()
            self.assertEqual(gzip.decompress(raw), b'{"n":1}\n{"n":2}\n')
            self.assertEqual(gzip.decompress(raw[:first]), b'{"n":1}\n')
            self.assertEqual(os.listdir(os.path.dirname(path)), ["2026-11-24.jsonl.gz"])


if __name__ == "__main__":
    unittest.main()
