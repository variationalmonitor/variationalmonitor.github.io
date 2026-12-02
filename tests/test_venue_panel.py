"""pipeline/capture_panel.py, and ci/capture.py once end to end with the venue capture.

No network: every venue call is a stub and the Omni reading is a stored document. The end-to-end cases run
ci/capture.py once with pipeline/capture_hl.py in-process and check that the files the collector wrote before this
capture existed (snapshots/, exec/, capture/) are byte for byte the same with it, without it, and with every venue
call failing, timing out, raising or answering nonsense."""
import argparse
import contextlib
import datetime as dt
import io
import json
import os
import sys
import tempfile
import time
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from venue_fixtures import *  # noqa: E402,F401,F403

capture_hl, capture_panel, venue_store = pipeline("capture_hl", "capture_panel", "venue_store")
capture = load_module("capture_venue_test", ROOT / "ci" / "capture.py")


def mac(names, delisted=()):
    """A metaAndAssetCtxs answer for `names`."""
    universe = [dict({"name": n, "szDecimals": 2, "maxLeverage": 10}, **({"isDelisted": True} if n in delisted else {}))
                for n in names]
    ctxs = [{"funding": "0.0000125", "openInterest": "%d.5" % (100 + i), "markPx": "%d.25" % (10 + i),
             "dayNtlVlm": "1234.5", "oraclePx": "1.0"} for i, _ in enumerate(names)]
    return [{"universe": universe, "marginTables": []}, ctxs]


HL_ANSWERS = {"": mac(["BTC", "ETH", "SOL", "HYPE", "ATOM", "kPEPE", "OBSCURE", "OLD"], delisted=("OLD",)),
              "xyz": mac(["xyz:SP500", "xyz:XYZ100", "xyz:GOLD", "xyz:SILVER", "xyz:CL", "xyz:TSLA", "xyz:NOTOMNI"]),
              "flx": mac(["flx:OBSCURE"]),
              "para": mac(["para:TSLA"])}
LIGHTER_DETAILS = {"code": 200, "order_book_details": [
    {"symbol": s, "market_id": i, "market_type": "perp", "status": st, "open_interest": oi, "mark_price": "1.5",
     "daily_quote_token_volume": 9.5}
    for i, (s, st, oi) in enumerate([("BTC", "active", 12.5), ("WTI", "active", 3), ("XAU", "active", 1),
                                     ("LIGHTER", "inactive", 7), ("ATOM", "inactive", 0), ("NOTOMNI", "active", 4)])]}


class FakeHL:
    """Stub of sources.hyperliquid's panel calls; `answers` per dex, `dexes` from perpDexs."""

    def __init__(self, answers=None, dexes=("xyz", "flx", "para"), slow=(), boom=()):
        self.answers = HL_ANSWERS if answers is None else answers
        self.dexes, self.slow, self.boom = dexes, slow, boom
        self.asked = []

    def perp_dexs(self, timeout):
        if "perpDexs" in self.slow:
            time.sleep(3)
        return None if self.dexes is None else list(self.dexes)

    def meta_and_asset_ctxs(self, dex, timeout):
        self.asked.append(dex)
        if dex in self.slow:
            time.sleep(3)
        if dex in self.boom:
            raise RuntimeError("socket closed")
        return self.answers.get(dex)


DEFAULT = object()


class FakeLighter:
    def __init__(self, answer=DEFAULT, slow=False):
        self.answer = LIGHTER_DETAILS if answer is DEFAULT else answer
        self.slow = slow

    def order_book_details(self, timeout):
        if self.slow:
            time.sleep(3)
        return self.answer


class PanelReading(unittest.TestCase):
    def read(self, hl=None, lt=None, budget_s=1.0):
        with tempfile.TemporaryDirectory() as store:
            symbols = capture_panel.omni_symbols(OMNI_RAW)
            started = time.time()
            panel = capture_panel.Panel(store, STAMP, symbols, CONFIG, hl=hl or FakeHL(), lt=lt or FakeLighter(),
                                        budget_s=budget_s).start()
            text = panel.finish()
            took = time.time() - started
            lines = venue_store.read_lines(venue_store.day_file(store, venue_store.PANEL, STAMP))
        self.assertEqual(len(lines), 1)
        return lines[0], text, took

    def test_a_normal_reading_keeps_the_markets_omni_lists_in_each_venue_s_own_fields(self):
        line, text, _ = self.read()
        self.assertEqual(line["failed"], {})
        self.assertEqual(sorted(line["hl"]), ["", "para", "xyz"])      # flx keeps nothing and is left out
        main = line["hl"][""]
        self.assertEqual(main["fields"], ["openInterest", "markPx", "dayNtlVlm"])
        self.assertEqual(sorted(main["rows"]), ["ATOM", "BTC", "ETH", "HYPE", "SOL", "kPEPE"])  # not OBSCURE, not OLD
        self.assertEqual(main["rows"]["BTC"], ["100.5", "10.25", "1234.5"])
        self.assertEqual(sorted(line["hl"]["xyz"]["rows"]),
                         ["xyz:CL", "xyz:GOLD", "xyz:SILVER", "xyz:SP500", "xyz:TSLA", "xyz:XYZ100"])
        self.assertEqual(list(line["hl"]["para"]["rows"]), ["para:TSLA"])
        details = line["lighter"]["orderBookDetails"]
        self.assertEqual(details["fields"], ["open_interest", "mark_price"])
        # BTC listed by Omni; WTI and XAU mapped in venues.json; LIGHTER inactive but holding open interest
        self.assertEqual(details["rows"], {"BTC": [12.5, "1.5"], "WTI": [3, "1.5"], "XAU": [1, "1.5"],
                                           "LIGHTER": [7, "1.5"]})
        for part in list(line["hl"].values()) + [details]:
            self.assertRegex(part["at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertEqual(line["snap"], STAMP)
        self.assertIn("3 hl dexes, 17 rows", text)

    def test_each_venue_failing_leaves_the_others(self):
        line, text, _ = self.read(hl=FakeHL(answers={"": None, "xyz": HL_ANSWERS["xyz"]}, dexes=None),
                                  lt=FakeLighter(answer=None))
        self.assertEqual(line["failed"], {"hl:": "no answer", "hl/perpDexs": "no answer",
                                          "lighter:orderBookDetails": "no answer"})
        self.assertEqual(list(line["hl"]), ["xyz"])
        self.assertEqual(line["lighter"], {})
        self.assertIn("hl: no answer", text)
        line, _, _ = self.read(hl=FakeHL(boom=("xyz",)))
        self.assertEqual(line["failed"], {"hl:xyz": "RuntimeError: socket closed"})
        self.assertIn("", line["hl"])

    def test_a_source_that_overruns_is_a_timeout_and_the_panel_ends_at_its_budget(self):
        line, _, took = self.read(hl=FakeHL(slow=("xyz", "perpDexs")), lt=FakeLighter(slow=True), budget_s=0.5)
        self.assertLess(took, 1.5)
        self.assertEqual(line["failed"], {"hl:xyz": "timeout", "hl/perpDexs": "timeout",
                                          "lighter:orderBookDetails": "timeout"})
        self.assertEqual(list(line["hl"]), [""])

    def test_a_malformed_answer_is_named_and_nothing_raises(self):
        answers = {"": {"universe": []}, "xyz": [{"universe": [{"name": "xyz:GOLD"}]}, []], "para": ["x", "y"]}
        line, _, _ = self.read(hl=FakeHL(answers=answers, dexes=("para", 7, None)),
                               lt=FakeLighter(answer={"order_book_details": "nope"}))
        self.assertEqual(sorted(line["failed"]), ["hl:", "hl:para", "hl:xyz", "lighter:orderBookDetails"])
        for text in line["failed"].values():
            self.assertTrue(text.startswith("unexpected answer: ValueError"), text)
        self.assertEqual((line["hl"], line["lighter"]), ({}, {}))

    def test_the_omni_symbols_come_from_the_snapshot(self):
        self.assertEqual(capture_panel.omni_symbols(OMNI_RAW),
                         {"US500", "US100", "XAU", "XAG", "USOIL", "BTC", "ETH", "SOL", "HYPE", "ATOM", "1000PEPE",
                          "TSLA", "LIGHTER"})
        self.assertEqual([capture_panel.hl_symbol(n) for n in ("kPEPE", "xyz:TSLA", "kaito", "BTC")],
                         ["1000PEPE", "TSLA", "kaito", "BTC"])


# ---------------------------------------------------------------- ci/capture.py once, end to end

def old_files(store):
    """Every file the collector wrote before this capture existed, with its bytes."""
    out = {}
    for folder in ("snapshots", "exec", "capture"):
        for root, _, files in os.walk(os.path.join(store, folder)):
            for name in files:
                path = os.path.join(root, name)
                with open(path, "rb") as fh:
                    out[os.path.relpath(path, store)] = fh.read()
    return out


class FakeClock:
    def __init__(self, now):
        self.now = float(now)

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class OnceEndToEnd(unittest.TestCase):
    """ci/capture.py once with the real tick and capture_hl (in-process); Omni and the venues are stubs."""

    def run_once(self, store, new=True, hl=None, lt=None, books=None, lighter_books=None, omni=None, extra=()):
        """`omni` the tick's Omni reading (OMNI_RAW); `extra` more patches, entered after these."""
        clock = FakeClock(NOW - 60.0)
        fixed = types.SimpleNamespace(time=lambda: float(NOW), sleep=lambda s: None, strftime=time.strftime,
                                      gmtime=time.gmtime)
        hl, lt = hl or FakeHL(), lt or FakeLighter()

        def fake_run(cmd, **kw):
            assert cmd[1].endswith("capture_hl.py"), cmd
            out = io.StringIO()
            argv = ["capture_hl.py"] + list(cmd[2:]) + ["--store", kw["env"]["VM_STORE"]]
            with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                rc = capture_hl.main()
            return types.SimpleNamespace(returncode=rc, stdout=out.getvalue())

        patches = [
            mock.patch.object(capture, "fetch_stats", lambda url, budget_s: (omni or OMNI_RAW, {"attempts": 1, "waited_s": 0.0})),
            mock.patch.object(capture, "utcnow", lambda: dt.datetime(2026, 11, 24, 10, 0, 1)),
            mock.patch.object(capture, "time", fixed),
            mock.patch.object(capture.subprocess, "run", fake_run),
            mock.patch.object(capture_hl, "time", fixed),
            mock.patch.object(capture_hl, "fetch_live", lambda config: (books or hl_books(), hl_universes())),
            mock.patch.object(capture_hl, "fetch_lighter", lambda config: lighter_reading() if lighter_books is None
                              else lighter_books),
            mock.patch.object(capture_panel.hyperliquid, "perp_dexs", hl.perp_dexs),     # the very modules the panel calls
            mock.patch.object(capture_panel.hyperliquid, "meta_and_asset_ctxs", hl.meta_and_asset_ctxs),
            mock.patch.object(capture_panel.lighter, "order_book_details", lt.order_book_details),
            mock.patch.object(capture_panel, "BUDGET_S", 0.5),
            mock.patch.dict(os.environ, {k: v for k, v in os.environ.items() if k != "VM_PUBLISH"}, clear=True),
        ]
        if not new:         # the collector as it was: no panel, no books
            patches += [mock.patch.object(capture, "start_panel", lambda *a: None),
                        mock.patch.object(capture, "finish_panel", lambda *a: None),
                        mock.patch.object(capture_hl, "keep_books", lambda *a, **k: 0)]
        patches += list(extra)
        args = argparse.Namespace(store=store, url="http://127.0.0.1:9/unused", no_push=True, skip_hl=False,
                                  period_s=1800, max_wait_s=600.0, late_s=1200.0, shadow=False, no_probe=True,
                                  dry_run_dispatch=True)
        out = io.StringIO()
        with contextlib.ExitStack() as stack, contextlib.redirect_stdout(out):
            for patch in patches:
                stack.enter_context(patch)
            rc = capture.once(args, clock=clock, sleep=clock.sleep)
        return rc, out.getvalue()

    def stores(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        return lambda name: os.path.join(tmp.name, name)

    def test_the_files_written_before_are_byte_identical_with_and_without_the_new_capture(self):
        at = self.stores()
        rc_old, out_old = self.run_once(at("old"), new=False)
        rc_new, out_new = self.run_once(at("new"))
        self.assertEqual((rc_old, rc_new), (0, 0), out_new)
        before = old_files(at("old"))
        self.assertEqual(sorted(before), ["capture/%s.log" % DAY, "exec/%s.jsonl" % DAY,
                                          "snapshots/%s.json.gz" % STAMP])
        self.assertEqual(old_files(at("new")), before)
        exec_rows = [json.loads(l) for l in before["exec/%s.jsonl" % DAY].decode().splitlines()]
        self.assertEqual(len(exec_rows), 18)
        self.assertTrue(all(row["hl_status"] == "ok" and row["lighter_status"] == "ok" for row in exec_rows))
        log_line = json.loads(before["capture/%s.log" % DAY])
        self.assertTrue(log_line["hl"].startswith(STAMP + " samples=18"), log_line)
        self.assertFalse(os.path.exists(os.path.join(at("old"), "panel")))
        self.assertFalse(os.path.exists(os.path.join(at("old"), "books")))
        panel = venue_store.read_lines(venue_store.day_file(at("new"), venue_store.PANEL, STAMP))
        books = venue_store.read_lines(venue_store.day_file(at("new"), venue_store.BOOKS, STAMP))
        self.assertEqual([(l["snap"], l["failed"]) for l in panel], [(STAMP, {})])
        self.assertEqual([(l["snap"], l["src"]) for l in books], [(STAMP, "live")])
        self.assertEqual(len(books[0]["lighter"]), 9)
        self.assertIn("venues: panel: 3 hl dexes, 17 rows", out_new)
        self.assertIn("books: live", out_new)

    def test_failing_timing_out_and_malformed_venues_change_none_of_those_files(self):
        at = self.stores()
        self.run_once(at("old"), new=False)
        before = old_files(at("old"))
        cases = {
            "failing": dict(hl=FakeHL(answers={}, dexes=None), lt=FakeLighter(answer=None)),
            "timing out": dict(hl=FakeHL(slow=("", "xyz", "perpDexs")), lt=FakeLighter(slow=True)),
            "malformed": dict(hl=FakeHL(answers={"": "x", "xyz": [1, 2]}, dexes="xyz"),
                              lt=FakeLighter(answer={"order_book_details": 5})),
            "raising": dict(hl=FakeHL(boom=("", "xyz"))),
        }
        for name, kw in cases.items():
            rc, out = self.run_once(at(name), **kw)
            self.assertEqual(rc, 0, (name, out))
            self.assertEqual(old_files(at(name)), before, name)
            line = venue_store.read_lines(venue_store.day_file(at(name), venue_store.PANEL, STAMP))[0]
            self.assertTrue(line["failed"], name)
            self.assertIn("failed:", out)

    def test_a_panel_that_cannot_start_or_a_books_write_that_fails_changes_none_of_them(self):
        at = self.stores()
        self.run_once(at("old"), new=False)
        before = old_files(at("old"))
        with mock.patch.object(capture_panel, "start", side_effect=RuntimeError("no panel")), \
                mock.patch.object(venue_store, "append_line", side_effect=OSError("disk full")):
            rc, out = self.run_once(at("broken"))
        self.assertEqual(rc, 0)
        self.assertEqual(old_files(at("broken")), before)
        self.assertIn("venues: panel not started: RuntimeError: no panel", out)
        self.assertIn("books: NONE kept", out)

    def test_venue_books_that_fail_as_a_whole_still_leave_the_reading_as_it_was(self):
        at = self.stores()
        empty = {m["hl"]: {"finest": None} for m in CONFIG["markets"]}
        self.run_once(at("old"), new=False, books=empty, lighter_books={"books": {}, "markets": None})
        before = old_files(at("old"))
        rc, _ = self.run_once(at("new"), books=empty, lighter_books={"books": {}, "markets": None})
        self.assertEqual(rc, 0)
        self.assertEqual(old_files(at("new")), before)
        line = venue_store.read_lines(venue_store.day_file(at("new"), venue_store.BOOKS, STAMP))[0]
        self.assertEqual((line["hl"]["BTC"], line["lighter"]), ({"finest": None}, {}))


if __name__ == "__main__":
    unittest.main()
