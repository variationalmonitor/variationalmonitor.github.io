"""Variational's supplied daily rows per market: the sealed format, the reader, the history they extend, listing dates
and the gate's tie.

The fixture (tests/fixtures/variational/market_detail.csv) is synthetic: invented tickers and values in the file's
shape, no row of the team's file, which is never in the repository in clear. Each run seals it with a key made here, never the real one.
"""
import hashlib
from datetime import datetime
import json
import lzma
import os
from pathlib import Path
import shutil
import sys
import tempfile
import importlib.util
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
CLEAR = ROOT / "tests" / "fixtures" / "variational" / "market_detail.csv"


def _pipeline():
    """The pipeline's `market` package and sources/variational.py, imported as test_listing_dates.py does (the
    pipeline's `sources` is a namespace package that tools/ on sys.path would shadow)."""
    own = lambda k: k == "sources" or k.startswith("sources.")
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [str(ROOT / "pipeline")] + [p for p in sys.path if Path(p or ".").resolve() != ROOT / "tools"]
    try:
        from market import classify, history, listings
        from sources import variational
        from supplied import seal
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return classify, history, listings, variational, seal


classify, history, listings, variational, seal = _pipeline()

SPEC = importlib.util.spec_from_file_location("gate_under_test", ROOT / "qa" / "gate.py")
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)


class Classifier:
    """Majors, crypto, a TradFi swap and anything else as other crypto: what history needs from the classifier."""
    def get(self, ticker, typ, name):
        if ticker == "MAJ-PERP":
            return ("crypto_majors", "crypto", "major")
        if typ == "swap":
            return ("tradfi_swap", "commodity", "swap")
        return ("other_crypto", "crypto", "funding_floor")


KEY = os.urandom(32)
_TMP = tempfile.TemporaryDirectory()
FIXTURE = Path(_TMP.name)


def setUpModule():
    """The fixture as the repository holds the real file: compressed, sealed with KEY, with a note beside it."""
    raw = CLEAR.read_bytes()
    packed = lzma.compress(raw)
    (FIXTURE / "market_detail.csv.xz.enc").write_bytes(seal.seal(packed, KEY))
    note = {"supplied_by": "Variational's team", "supplied_on": "2026-12-01", "sha256": hashlib.sha256(packed).hexdigest(),
            "csv_sha256": hashlib.sha256(raw).hexdigest(),
            "use": {"from": "2026-01-24", "until": "2026-10-16", "never": ["2026-11-16", "2026-11-30"], "complete_from": "2026-04-03"}}
    (FIXTURE / "market_detail.json").write_text(json.dumps(note))


def tearDownModule():
    _TMP.cleanup()


def load():
    return variational.load(str(FIXTURE), key=KEY)


class Sealed(unittest.TestCase):
    def test_round_trip_and_the_tag_is_checked_first(self):
        blob = seal.seal(b"rows", KEY)
        self.assertTrue(blob.startswith(seal.MAGIC))
        self.assertEqual(len(blob), len(seal.MAGIC) + 16 + 4 + 32)
        self.assertEqual(seal.unseal(blob, KEY), b"rows")
        self.assertNotIn(b"rows", blob)
        with self.assertRaises(seal.KeyError_):
            seal.unseal(blob, os.urandom(32))                  # a wrong key
        bad = bytearray(blob)
        bad[len(seal.MAGIC) + 16] ^= 1
        with self.assertRaises(seal.KeyError_):
            seal.unseal(bytes(bad), KEY)                       # a changed file
        self.assertNotEqual(seal.seal(b"rows", KEY), blob)     # a fresh nonce each time

    def test_the_key_from_the_environment_else_the_key_file_and_a_message_naming_the_variable(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "cfg", "supplied.key")
            env = {"VM_SUPPLIED_KEY_FILE": path}
            with patch.dict(os.environ, env, clear=False):
                os.environ.pop("VM_SUPPLIED_KEY", None)
                with self.assertRaises(seal.KeyError_) as ctx:
                    seal.load_key()
                self.assertIn("VM_SUPPLIED_KEY", str(ctx.exception))
                self.assertTrue(seal.make_key_file(path))
                self.assertFalse(seal.make_key_file(path))     # never overwritten
                self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
                from_file = seal.load_key()
                self.assertEqual(len(from_file), 32)
                with patch.dict(os.environ, {"VM_SUPPLIED_KEY": KEY.hex()}):
                    self.assertEqual(seal.load_key(), KEY)     # the environment first
                with patch.dict(os.environ, {"VM_SUPPLIED_KEY": "zz"}):
                    with self.assertRaises(seal.KeyError_) as ctx:
                        seal.load_key()
                    self.assertNotIn("zz", str(ctx.exception).replace("VM_SUPPLIED_KEY", ""))

    def test_the_standby_never_logs_a_hex_key(self):
        spec = importlib.util.spec_from_file_location("standby_under_test", ROOT / "ci" / "standby.py")
        sb = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sb)
        self.assertNotIn(KEY.hex(), sb.hide("key %s here" % KEY.hex()))


class Reader(unittest.TestCase):
    def test_only_the_days_in_use_with_store_names_and_shorts_positive(self):
        days, note = load()
        self.assertEqual(note["supplied_by"], "Variational's team")
        # 17 Oct is ours, 16 Nov is an intraday reading: neither is read
        self.assertEqual(sorted(days), ["2026-01-24", "2026-04-02", "2026-04-03", "2026-04-04", "2026-07-09", "2026-07-19",
                                        "2026-09-10", "2026-09-11", "2026-09-12", "2026-10-16"])
        self.assertEqual(sorted(days["2026-09-11"]), ["CMD-SWAP", "MAJ-PERP", "NEWB-PERP"])
        maj = days["2026-10-16"]["MAJ-PERP"]
        self.assertEqual((maj["vol24h"], maj["oi_long"], maj["oi_short"]), ("450000000.375", "110000000.5", "70000000.25"))
        self.assertIsNone(days["2026-09-12"]["CMD-SWAP"]["slip_med"])

    def test_a_file_that_is_not_the_one_its_note_describes_stops_the_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            for f in ("market_detail.csv.xz.enc", "market_detail.json"):
                shutil.copy(FIXTURE / f, os.path.join(tmp, f))
            with self.assertRaises(seal.KeyError_):            # the wrong key
                variational.load(tmp, key=os.urandom(32))
            with open(os.path.join(tmp, "market_detail.json")) as fh:
                note = json.load(fh)
            note["sha256"] = "0" * 64
            with open(os.path.join(tmp, "market_detail.json"), "w") as fh:
                json.dump(note, fh)
            with self.assertRaises(ValueError):
                variational.load(tmp, key=KEY)
            with self.assertRaises(ValueError):                # no file: the build stops, no fallback
                variational.load(os.path.join(tmp, "absent"), key=KEY)

    def test_unexpected_rows_are_refused(self):
        raw = CLEAR.read_bytes()
        head, rest = raw.split(b"\n", 1)
        with self.assertRaises(ValueError):
            variational.parse(head.replace(b"volume_24h", b"volume") + b"\n" + rest)
        first = rest.split(b"\n", 1)[0]
        with self.assertRaises(ValueError):                    # the same market twice on a day
            variational.parse(head + b"\n" + first + b"\n" + first + b"\n")
        with self.assertRaises(ValueError):                    # a short stored positive
            variational.parse(head + b"\n" + first.replace(b",-4000.25", b",4000.25") + b"\n")

    def test_marks_first_rows_and_listing_evidence(self):
        days, _ = load()
        marks = variational.marks(days)
        self.assertEqual(marks["FLR-PERP"], ["floor"])
        self.assertNotIn("ODD-PERP", marks)                    # 123.46%: no mark
        ev = variational.listing_evidence(days)
        # a first row on the day the rows became complete, or before it, dates nothing
        self.assertNotIn("LATE-PERP", ev)
        self.assertNotIn("MAJ-PERP", ev)
        self.assertEqual(ev["NEWB-PERP"], {"date": "2026-09-10", "evidence": "snapshot",
                                           "source": "market_detail.csv.xz, first row 2026-09-10"})
        self.assertEqual(ev["CMD-SWAP"]["date"], "2026-09-11")


class Days(unittest.TestCase):
    def own_approx(self):
        """A sealed approximate day of ours on 11 Sep, with its own bid-ask and funding."""
        row = {"name": "Major", "type": "perp", "group": "crypto_majors", "cls": "crypto", "sgroup": "crypto_majors",
               "vol24h": "1", "oi_long": "1", "oi_short": "1", "vol_c": 100, "long_c": 100, "short_c": 100,
               "funding_ann": 0.05, "fin_long_ann": None, "fin_short_ann": None,
               "ba": {"1k": [1.0, 1.0, 1.0, 1], "100k": [2.0, 2.0, 2.0, 1], "1m": [9.0, 9.0, 9.0, 1]}}
        gone = dict(row, name="Gone")
        return {"rows": {"MAJ-PERP": row, "GONE-PERP": gone}, "approx": True, "boundary": datetime(2026, 9, 12, 5, 0),
                "raw": {"boundary": "2026-09-12T05:00:00Z", "platform": {"vol_method": None}}}

    def test_supplied_days_merge_an_approximate_day_and_never_an_exact_one(self):
        supplied, _ = load()
        exact = dict(self.own_approx(), approx=False)
        team, notes = history.team_days(supplied, {"2026-09-11": self.own_approx(), "2026-10-16": exact}, Classifier())
        self.assertNotIn("2026-10-16", team)                  # our exact day stays
        merged = team["2026-09-11"]
        self.assertTrue(merged["merged"] and not merged["approx"])
        maj = merged["rows"]["MAJ-PERP"]
        self.assertEqual((maj["vol_c"], maj["long_c"], maj["short_c"]), (30000000025, 7500000050, 7000000025))
        self.assertEqual((maj["funding_ann"], maj["ba"]["1m"][0], maj["name"]), (0.05, 9.0, "Major"))   # ours kept
        self.assertEqual(notes["dropped"], {"2026-09-11": ["GONE-PERP"]})
        # a supplied day of its own: twice the median slippage as the $100K bid-ask, and a perpetual's funding as the
        # row's annual percent / 100; no other size, no swap financing
        newb = team["2026-09-10"]["rows"]["NEWB-PERP"]
        self.assertAlmostEqual(newb["ba"]["100k"][0], 241.0, places=6)
        self.assertEqual((newb["funding_ann"], newb["fin_long_ann"], newb["name"]), (0.255, None, None))
        self.assertEqual(sorted(newb["ba"]), ["100k"])
        self.assertAlmostEqual(team["2026-09-11"]["rows"]["NEWB-PERP"]["funding_ann"], -3.005, places=9)
        cmd = team["2026-09-11"]["rows"]["CMD-SWAP"]
        self.assertEqual((cmd["funding_ann"], cmd["fin_long_ann"], cmd["fin_short_ann"]), (None, None, None))
        # placeholder quotes: a median beyond a third of the mid gives no bid-ask
        self.assertEqual(team["2026-01-24"]["rows"]["PLC-PERP"]["ba"], {})
        self.assertEqual(team["2026-09-12"]["rows"]["CMD-SWAP"]["ba"], {})

    def test_volume_and_open_interest_take_the_supplied_rows_whole(self):
        supplied, _ = load()
        own = {"2026-09-11": self.own_approx()}
        team, _ = history.team_days(supplied, own, Classifier())
        reports = [{"t": datetime(2026, 1, 20, 12), "cum": 0, "oi": None, "markets": None, "tokens": None, "url": None},
                   {"t": datetime(2026, 10, 30, 12), "cum": 10 ** 11, "oi": None, "markets": None, "tokens": None, "url": None}]
        # the two reports cover every day from 21 Jan to 30 Oct 2026 with an average; the supplied days win where they exist
        vol, _, notes = history.build_volume(reports, own, {}, log=lambda *a: None, team=team)
        at = {d: i for i, d in enumerate(vol["dates"])}
        T = history.TEAM
        self.assertEqual(history.VOLUME_SOURCES[T], "variational")
        for d in team:
            i = at[d]
            rows = team[d]["rows"]
            self.assertEqual((vol["src"][i], vol["total"][i]), (T, sum(r["vol_c"] for r in rows.values())))
            self.assertEqual(sum(vol["group"][g][i] for g in vol["group"]), vol["total"][i])
            self.assertFalse(vol["approx"][i])
        self.assertEqual(vol["src"][at["2026-04-05"]], 2)      # a reported average outside the supplied days, unsplit
        self.assertIsNone(vol["group"]["crypto_majors"][at["2026-04-05"]])
        self.assertNotIn(1, vol["src"])                        # DefiLlama is never a source of Omni's own volume
        self.assertEqual(notes["team_days"], sorted(team))
        oi, _ = history.build_oi(reports, own, team=team)
        oat = {d: i for i, d in enumerate(oi["dates"])}
        i = oat["2026-09-11"]
        rows = team["2026-09-11"]["rows"]
        self.assertEqual((oi["src"][i], oi["long"][i], oi["short"][i]),
                         (T, sum(r["long_c"] for r in rows.values()), sum(r["short_c"] for r in rows.values())))
        self.assertEqual((oi["dual"][i], oi["approx"][i]), (2 * oi["total"][i], False))
        self.assertEqual(oi["group"]["tradfi_swap"][i], rows["CMD-SWAP"]["long_c"] + rows["CMD-SWAP"]["short_c"])
        self.assertIsNone(oi["src"][oat["2026-04-05"]])         # no reported figure that day, and no DefiLlama

    def test_an_approximate_day_the_rows_miss_keeps_its_own_trailing_day_ahead_of_a_report(self):
        # 22 Jan 2026: our own approximate snapshot, before the supplied rows begin, inside a report period
        supplied, _ = load()
        day = dict(self.own_approx(), boundary=datetime(2026, 1, 22, 23, 15),
                   raw={"boundary": "2026-01-22T23:15:00Z", "platform": {"vol_method": None}})
        own = {"2026-01-22": day}
        team, _ = history.team_days(supplied, own, Classifier())
        self.assertNotIn("2026-01-22", team)
        reports = [{"t": datetime(2026, 1, 20, 12), "cum": 0, "oi": None, "markets": None, "tokens": None, "url": None},
                   {"t": datetime(2026, 2, 3, 12), "cum": 10 ** 11, "oi": None, "markets": None, "tokens": None, "url": None}]
        vol, _, _ = history.build_volume(reports, own, {}, log=lambda *a: None, team=team)
        at = {d: i for i, d in enumerate(vol["dates"])}
        i = at["2026-01-22"]
        self.assertEqual((vol["src"][i], vol["total"][i], vol["approx"][i]), (0, 200, True))   # its rows' 24 hours, not the average
        self.assertEqual(vol["src"][at["2026-01-23"]], 2)


class Classified(unittest.TestCase):
    def test_a_market_our_snapshots_never_saw_is_classified_from_its_supplied_funding(self):
        seen = {"BTC-PERP": {"name": "Bitcoin", "type": "perp", "first": "2026-01-22T23:15:00Z", "marks": []}}
        with patch.object(classify, "PATH", os.path.join(tempfile.gettempdir(), "no-such-classification.json")):
            c = classify.Classifier(seen, {"FLR-PERP": ["floor"], "BTC-PERP": ["zero"]})
        self.assertEqual(c.get("FLR-PERP", "perp", None)[:2], ("other_crypto", "crypto"))
        self.assertEqual(c.get("ODD-PERP", "perp", None)[:2], ("unclassified", "crypto"))
        self.assertEqual(c.get("BTC-PERP", "perp", "Bitcoin")[:2], ("crypto_majors", "crypto"))
        self.assertEqual(c.unclassified, {"ODD-PERP"})


class ListingDates(unittest.TestCase):
    def evidence(self, posts, seen_first, team_date):
        listing = {"NEWB-PERP": {"group": "tradfi_perp", "cls": "equity", "name": "Newb Holdings, Inc."}}
        seen = {"NEWB-PERP": {"name": "Newb Holdings, Inc.", "type": "perp", "first": seen_first, "marks": ["zero"]}}
        team_ev = {"NEWB-PERP": {"date": team_date, "evidence": "snapshot", "source": "market_detail.csv.xz, first row %s" % team_date}}
        text = "Newb `$NEWB` perps are now live with zero fees.\n\nhttps://omni.variational.io/perpetual/NEWB"
        with patch.object(listings, "load_posts", return_value=([{"id": i, "time": t, "text": text} for i, t in posts], None)), \
                patch.object(listings.store, "load_platform", return_value={}):
            return listings.evidence(listing, {}, seen, team_ev)[0]["NEWB-PERP"]

    def test_the_first_supplied_row_or_a_post_just_before_it(self):
        self.assertEqual(self.evidence([], "2026-09-13T05:38:00Z", "2026-09-10")["date"], "2026-09-10")
        # a post the day before the first row is its announcement
        self.assertEqual(self.evidence([(7, "2026-09-09T20:00:00Z")], "2026-09-13T05:38:00Z", "2026-09-10")["evidence"], "announcement")
        # a post long before it is about something else
        self.assertEqual(self.evidence([(7, "2026-06-01T20:00:00Z")], "2026-09-13T05:38:00Z", "2026-09-10")["date"], "2026-09-10")
        # a snapshot of ours that listed it before the row: the row dates nothing
        self.assertEqual(self.evidence([], "2026-09-08T05:38:00Z", "2026-09-10"),
                         {"date": "2026-09-08", "evidence": "snapshot", "source": "snapshot 2026-09-08T05:38:00Z"})


class GateTie(unittest.TestCase):
    def docs(self, team_days):
        T = 3
        dates = ["2026-04-01"] + team_days
        vol = {"sources": gate.VOLUME_SOURCES, "dates": dates, "src": [2] + [T] * len(team_days),
               "total": [5.0] + [None] * len(team_days), "group": {"crypto_majors": [None] + [1.0] * len(team_days)}}
        oi = {"sources": gate.OI_SOURCES, "dates": dates, "src": [2] + [T] * len(team_days),
              "long": [None] * len(dates), "short": [None] * len(dates)}
        supplied, _ = load()
        for j, d in enumerate(team_days, start=1):
            rows = supplied[d].values()
            vol["total"][j] = round(sum(float(r["vol24h"]) for r in rows), 2)
            oi["long"][j] = round(sum(float(r["oi_long"]) for r in rows), 2)
            oi["short"][j] = round(sum(float(r["oi_short"]) for r in rows), 2)
        return {"volume_daily": vol, "oi_daily": oi}

    def run_tie(self, docs):
        rep = gate.Report()
        with tempfile.TemporaryDirectory() as store, patch.object(gate, "SUPPLIED", str(FIXTURE)), patch.object(gate, "STORE", store), \
                patch.dict(os.environ, {"VM_SUPPLIED_KEY": KEY.hex()}):
            gate.check_supplied(rep, docs)
        self.rows = rep.rows
        return next(r for r in rep.rows if r[1].startswith("volume_daily and oi_daily"))

    def test_funding_on_supplied_days_ties_to_the_rows(self):
        every = sorted(load()[0])
        docs = self.docs(every)
        docs["market/NEWB-PERP"] = {"type": "perp", "dates": ["2026-09-10", "2026-09-11"], "funding_ann": [0.255, -3.005]}
        docs["market/CMD-SWAP"] = {"type": "swap", "dates": ["2026-09-11"], "funding_ann": [None], "fin_long_ann": [None], "fin_short_ann": [None]}
        self.run_tie(docs)
        row = next(r for r in self.rows if r[1].startswith("market files: funding"))
        self.assertEqual(row[2], "pass")
        docs["market/NEWB-PERP"]["funding_ann"][1] = None             # left out
        docs["market/CMD-SWAP"]["fin_long_ann"][0] = 0.05             # a swap rate on a supplied day
        self.run_tie(docs)
        row = next(r for r in self.rows if r[1].startswith("market files: funding"))
        self.assertEqual(row[2], "fail")
        self.assertTrue(any("NEWB-PERP 2026-09-11: funding None" in d for d in row[3]))
        self.assertTrue(any("CMD-SWAP 2026-09-11: swap financing" in d for d in row[3]))

    def test_supplied_days_tie_and_a_day_tagged_otherwise_fails(self):
        every = sorted(load()[0])
        self.assertEqual(self.run_tie(self.docs(every))[2], "pass")
        docs = self.docs(every)
        docs["volume_daily"]["total"][3] += 1.0                # a dollar off on one day
        docs["oi_daily"]["src"][2] = 2                         # a supplied day left to a report
        _, _, status, details = self.run_tie(docs)
        self.assertEqual(status, "fail")
        self.assertTrue(any("volume_daily %s: total" % every[2] in d for d in details))
        self.assertTrue(any("oi_daily %s: the supplied rows cover it, the file uses report_half" % every[1] in d for d in details))
        docs = self.docs(every)
        docs["volume_daily"]["src"][0] = 1                     # a day from DefiLlama: never, for Omni's own volume
        self.assertTrue(any("sourced from DefiLlama" in d for d in self.run_tie(docs)[3]))


if __name__ == "__main__":
    unittest.main()
