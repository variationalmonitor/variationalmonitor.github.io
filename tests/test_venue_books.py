"""pipeline/capture_hl.py keep_books: the venue books each reading walked, kept so any size can be priced again;
a failed venue or a malformed book is kept as null and never raises; and a live run writes the same samples and
prints the same summary, last, with the books kept, without them, and when keeping them fails. No network."""
import contextlib
import gzip
import io
import os
import sys
import tempfile
import time
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from venue_fixtures import *  # noqa: E402,F401,F403

venue_store, hyperliquid = pipeline("venue_store", "sources.hyperliquid")


class KeepBooks(unittest.TestCase):
    def keep(self, books, extra):
        with tempfile.TemporaryDirectory() as store:
            added = capture_hl.keep_books(store, STAMP, "live", NOW, books, extra)
            lines = venue_store.read_lines(venue_store.day_file(store, venue_store.BOOKS, STAMP))
        self.assertEqual(len(lines), 1)
        self.assertGreater(added, 0)
        return lines[0]

    def test_a_normal_reading_keeps_every_hyperliquid_book_whole_and_lighter_to_the_depth(self):
        books, reading = hl_books(), lighter_reading()
        line = self.keep(books, {"lighter": reading})
        self.assertEqual((line["snap"], line["src"], line["t"], line["depth_usd"]),
                         (STAMP, "live", "2026-11-24T10:00:01.000Z", capture_hl.BOOK_DEPTH_USD))
        self.assertEqual(sorted(line["hl"]), sorted(books))
        self.assertEqual(sorted(line["hl"]["SOL"]), ["finest", "nsf5"])
        for coin, by_agg in books.items():
            for agg, original in by_agg.items():
                back = venue_store.decode_book(line["hl"][coin][agg])
                self.assertEqual(len(back["levels"][0]), 20)
                for usd in (1e5, 1e6):
                    self.assertEqual(hyperliquid.round_trip(back, usd), hyperliquid.round_trip(original, usd))
        for market, original in reading["books"].items():
            kept = line["lighter"][str(market)]
            self.assertEqual((kept["src"], kept["levels"]), ("ws", [400, 400]))
            back = venue_store.decode_book(kept)
            self.assertLess(len(back["levels"][0]), 400)
            for side in back["levels"]:
                total = sum(float(l["px"]) * float(l["sz"]) for l in side)
                self.assertGreaterEqual(total, capture_hl.BOOK_DEPTH_USD)
                self.assertLess(total - float(side[-1]["px"]) * float(side[-1]["sz"]), capture_hl.BOOK_DEPTH_USD)
            for usd in (1e5, 1e6, 2e6):     # every size up to the depth prices as on the whole book
                self.assertEqual(hyperliquid.round_trip(back, usd), hyperliquid.round_trip(original, usd), (market, usd))

    def test_a_failed_venue_or_a_malformed_book_is_kept_as_null(self):
        books = hl_books()
        books["BTC"]["finest"] = None                   # the fetch failed
        books["ETH"]["finest"] = {"time": 1, "levels": "garbage"}
        line = self.keep(books, {"lighter": None})
        self.assertIsNone(line["hl"]["BTC"]["finest"])
        self.assertIsNone(line["hl"]["ETH"]["finest"])
        self.assertIsNotNone(line["hl"]["SOL"]["finest"])
        self.assertIsNone(line["lighter"])
        reading = lighter_reading()
        reading["books"][1] = {"time": 1, "src": "ws", "levels": [[{"px": "x", "sz": "1"}], []]}
        line = self.keep(hl_books(), {"lighter": reading})
        self.assertIsNone(line["lighter"]["1"])
        self.assertIsNotNone(line["lighter"]["0"])



class SamplesUnchanged(unittest.TestCase):
    """capture_hl.py live, in-process, venues stubbed and the clock fixed."""

    def run_live(self, keep=True, fail=False):
        with tempfile.TemporaryDirectory() as store:
            snap = os.path.join(store, "snapshots", STAMP + ".json.gz")
            os.makedirs(os.path.dirname(snap))
            with open(snap, "wb") as fh:
                fh.write(gzip.compress(OMNI_RAW, mtime=0))
            fixed = types.SimpleNamespace(time=lambda: float(NOW), strftime=time.strftime, gmtime=time.gmtime)
            patches = [mock.patch.object(capture_hl, "time", fixed),
                       mock.patch.object(capture_hl, "fetch_live", lambda config: (hl_books(), hl_universes())),
                       mock.patch.object(capture_hl, "fetch_lighter", lambda config: lighter_reading()),
                       mock.patch.object(sys, "argv", ["capture_hl.py", snap, "--store", store])]
            if not keep:
                patches.append(mock.patch.object(capture_hl, "keep_books", lambda *a, **k: 0))
            if fail:
                patches.append(mock.patch.object(capture_hl.venue_store, "append_line", side_effect=OSError("disk full")))
            out = io.StringIO()
            with contextlib.ExitStack() as stack, contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                for patch in patches:
                    stack.enter_context(patch)
                rc = capture_hl.main()
            with open(os.path.join(store, "exec", DAY + ".jsonl"), "rb") as fh:
                samples = fh.read()
            books = venue_store.read_lines(venue_store.day_file(store, venue_store.BOOKS, STAMP))
        return rc, out.getvalue().splitlines(), samples, books

    def test_the_samples_and_the_summary_do_not_change(self):
        rc, lines, samples, books = self.run_live()
        rc0, lines0, samples0, books0 = self.run_live(keep=False)
        self.assertEqual((rc, lines, samples), (rc0, lines0, samples0))
        self.assertEqual((len(lines), books0, len(books)), (1, [], 1))
        self.assertTrue(lines[0].startswith(STAMP + " samples=18 "), lines)
        self.assertEqual(len(samples.splitlines()), 18)

    def test_a_failed_write_of_the_books_is_one_line_before_the_same_summary(self):
        rc, lines, samples, books = self.run_live(fail=True)
        rc0, lines0, samples0, _ = self.run_live(keep=False)
        self.assertEqual((rc, lines[-1], samples), (rc0, lines0[-1], samples0))
        self.assertEqual(lines[:-1], ["books not kept for %s: OSError: disk full" % STAMP])
        self.assertEqual(books, [])


class LighterWebsocketPath(unittest.TestCase):
    def test_the_nine_pairs_connect_on_the_read_only_path_and_a_refusal_leaves_them_to_rest(self):
        lighter, paths = capture_hl.lighter, []

        class Refused:
            def __init__(self, host, path, deadline):
                paths.append(path)
                raise OSError("websocket refused: HTTP/1.1 400 Bad Request")
        with mock.patch.object(lighter, "_Socket", Refused):
            self.assertEqual(lighter.ws_books([1, 0], timeout=1.0), {})     # fetch_lighter then asks REST
        self.assertEqual(paths, ["/stream?readonly=true"])


if __name__ == "__main__":
    unittest.main()
