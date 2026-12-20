"""Separate, exact market-close evidence for a refused daily volume split."""
from copy import deepcopy
from datetime import datetime, timedelta
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))
from market import check, classify, history, outputs, scope  # noqa: E402
from market.common import cents  # noqa: E402

DAY = "2026-12-13"
BOUNDARY = datetime(2026, 12, 14)
START = "2026-05-19"
EXPECTED = {DAY: {"crypto": 200.01, "tradfi_perp": 30.01, "swap": 20.0}}
CONFIG = classify.Classifier({})


def fixture():
    volumes = {"BTC-PERP": "100.005", "ETH-PERP": "100.005", "NVDA-PERP": "30.006",
               "US500-SWAP": "20.004", "ZERO-PERP": "0"}
    listings, rows = {}, {}
    for ticker, volume in volumes.items():
        typ = "swap" if ticker.endswith("-SWAP") else "perp"
        group, cls = CONFIG.get(ticker, typ, ticker)[:2]
        raw = {"type": typ, "name": ticker, "vol24h": volume, "oi_long": "1", "oi_short": "1"}
        listings[ticker] = raw
        rows[ticker] = dict(raw, group=group, cls=cls, sgroup=classify.sum_group(group),
                            vol_c=cents(volume), long_c=100, short_c=100)
    raw = {"date": DAY, "boundary": "2026-12-14T00:00:00Z", "approx": False, "offset_minutes": 0,
           "platform": {"markets": 5, "vol_method": "cumulative_diff", "volume_24h_close": "250.020",
                        "volume_utc_day": "260.000"}, "listings": listings}
    return {"rows": rows, "raw": raw, "approx": False, "boundary": BOUNDARY}


def build(day, first_tf=START):
    reports = [{"t": BOUNDARY-timedelta(days=1, hours=12), "cum": 0},
               {"t": BOUNDARY+timedelta(days=1, hours=12), "cum": 1000}]
    with patch.object(history, "first_tradfi", return_value=first_tf):
        v, _, notes = history.build_volume(reports, {DAY: day}, {}, log=lambda *a: None)
    return outputs.volume_json(v, first_tf), notes


def validate(doc, sc, day, first_tf=START):
    k = check.Checker()
    check.check_market_close(k, doc, sc, {DAY: day["raw"]}, CONFIG, first_tf)
    return k.fail


class MarketClose(unittest.TestCase):
    def test_inclusive_threshold_and_cent_exact_gap(self):
        for total, amount, close, dropped, show in [
            ("99.00", "100", "100", False, False),
            ("100.99", "100", "100", False, False),
            ("101.00", "100", "100", False, False),
            ("101.01", "100", "100", True, True),
            ("120", "33.334", "100.002", True, False),
            ("120.006", "100.004", "100.004", True, False),
        ]:
            with self.subTest(total=total):
                day = fixture()
                tickers = {"BTC-PERP", "NVDA-PERP", "US500-SWAP"} if amount == "33.334" else {"BTC-PERP"}
                for ticker, row in day["rows"].items():
                    value = amount if ticker in tickers else "0"
                    day["raw"]["listings"][ticker]["vol24h"] = value
                    row.update(vol24h=value, vol_c=cents(value))
                day["raw"]["platform"].update(volume_utc_day=total, volume_24h_close=close)
                doc, notes = build(day)
                self.assertEqual(bool(notes["split_dropped"]), dropped)
                self.assertEqual(bool(doc["market_close"]), show)
                self.assertEqual(validate(doc, {"all.all": {"market_close": doc["market_close"]}}, day), [])

    def test_round_original_group_totals_and_preserve_existing_split_and_total(self):
        day = fixture()
        doc, notes = build(day)
        self.assertEqual(doc["market_close"], EXPECTED)
        self.assertEqual(doc["dates"], [DAY])
        self.assertEqual(doc["total"], [260.0])
        self.assertEqual(doc["approx"], [False])
        self.assertEqual(doc["src"], [0])
        for field in ("group", "cls", "top", "split"):
            self.assertTrue(all(series == [None] for series in doc[field].values()))
        self.assertEqual(len(notes["split_dropped"]), 1)
        self.assertEqual(notes["split_dropped"][0][0], DAY)
        self.assertEqual(notes["split_days"], [])
        with patch.object(scope, "listing_dates", return_value=({}, {}, {})):
            scopes = scope.build(doc, {"dates": []}, {"dates": []}, {}, {DAY: day}, CONFIG, {}, None,
                                 first_tradfi=START)["scopes"]
        self.assertEqual(scopes["all.all"]["market_close"], EXPECTED)
        self.assertEqual(scopes["all.all"]["volume"]["total"], [260.0])
        self.assertTrue(all(series == [None] for series in scopes["all.all"]["volume"]["bands"].values()))
        self.assertTrue(all("market_close" not in s for n, s in scopes.items() if n != "all.all"))
        self.assertEqual(validate(doc, scopes, day), [])

    def test_unverified_or_nonexact_snapshots_leave_empty_evidence(self):
        cases = [
            lambda d: d["raw"].update(approx=True),
            lambda d: d["raw"].update(boundary="2026-12-13T23:59:00Z", offset_minutes=-1),
            lambda d: d["raw"].update(date="2026-12-12"),
            lambda d: d["raw"]["platform"].update(vol_method="trailing24h_at_close"),
            lambda d: d["raw"]["platform"].update(markets=4),
            lambda d: d["raw"]["platform"].pop("markets"),
            lambda d: d["raw"]["listings"].pop("ZERO-PERP"),
            lambda d: d["raw"]["listings"]["ZERO-PERP"].pop("vol24h"),
            lambda d: d["raw"]["listings"]["ZERO-PERP"].update(vol24h=None),
            lambda d: d["raw"]["listings"]["ZERO-PERP"].update(vol24h="NaN"),
            lambda d: d["raw"]["listings"]["ZERO-PERP"].update(vol24h="Infinity"),
            lambda d: d["raw"]["listings"]["ZERO-PERP"].update(vol24h="-0.001"),
            lambda d: d["raw"]["listings"]["ZERO-PERP"].update(vol24h=False),
            lambda d: d["raw"]["platform"].update(volume_24h_close="250.03"),
            lambda d: d["raw"]["platform"].update(volume_24h_close=None),
            lambda d: d["raw"]["platform"].update(volume_utc_day="230.000"),
        ]
        for i, corrupt in enumerate(cases):
            with self.subTest(case=i):
                day = fixture()
                corrupt(day)
                doc, _ = build(day)
                self.assertEqual(doc["market_close"], {})
                self.assertEqual(validate(doc, {"all.all": {"market_close": {}}}, day), [])
        day = fixture()
        doc, _ = build(day, first_tf="2026-12-14")
        self.assertEqual(doc["market_close"], {})
        self.assertEqual(doc["split"], {"crypto": [260.0], "tradfi": [0.0]})
        self.assertEqual(validate(doc, {"all.all": {"market_close": {}}}, day, "2026-12-14"), [])

    def test_existing_accepted_split_and_zero_display_residual_never_get_evidence(self):
        day = fixture()
        day["raw"]["platform"].update(volume_utc_day="251.000")
        doc, notes = build(day)
        self.assertEqual(doc["market_close"], {})
        self.assertEqual(notes["split_dropped"], [])
        self.assertIsNotNone(doc["group"]["crypto_majors"][0])
        self.assertAlmostEqual(sum(series[0] for series in doc["group"].values()), 251.0)
        day = fixture()
        values = {"BTC-PERP": "0.004", "ETH-PERP": "0.004", "NVDA-PERP": "0.006",
                  "US500-SWAP": "0", "ZERO-PERP": "0"}
        for ticker, value in values.items():
            day["raw"]["listings"][ticker]["vol24h"] = value
            day["rows"][ticker].update(vol24h=value, vol_c=cents(value))
        day["raw"]["platform"].update(volume_utc_day="0.02", volume_24h_close="0.014")
        doc, notes = build(day)
        self.assertEqual(len(notes["split_dropped"]), 1)
        self.assertEqual(doc["market_close"], {})
        self.assertEqual(validate(doc, {"all.all": {"market_close": {}}}, day), [])

    def test_independent_check_rejects_missing_tampered_or_misplaced_evidence(self):
        day = fixture()
        doc, _ = build(day)
        sc = {"all.all": {"market_close": EXPECTED}}
        for mutate in (lambda d: d.pop("market_close"), lambda d: d.update(market_close={}),
                       lambda d: d["market_close"][DAY].update(crypto=200.00),
                       lambda d: d["market_close"][DAY].update(other=0),
                       lambda d: d["market_close"].update({"2026-12-12": EXPECTED[DAY]}),
                       lambda d: d["group"]["crypto_majors"].__setitem__(0, 100)):
            broken = deepcopy(doc)
            mutate(broken)
            self.assertTrue(validate(broken, sc, day))
        self.assertTrue(validate(doc, {"all.all": {"market_close": {} }}, day))
        self.assertTrue(validate(doc, dict(sc, **{"crypto.all": {"market_close": EXPECTED}}), day))


if __name__ == "__main__":
    unittest.main()
