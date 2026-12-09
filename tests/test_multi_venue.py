import copy
from contextlib import redirect_stderr
from datetime import datetime, timezone
from decimal import Decimal
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from multi_venue import COINS, VENUES, costs, main, normalize_side, validate, validate_public


class MultiVenueTest(unittest.TestCase):
    def setUp(self):
        self.dataset=json.loads((Path(__file__).resolve().parents[1]/"public/data/multi-venue.json").read_text())
        self.time=datetime(2026,11,21,15,12,8,tzinfo=timezone.utc)
        self.quote={"updated_at":"2026-11-21T15:12:08Z","size_1k":{"bid":"99","ask":"101"}}
        self.book=("BTC",self.time,[["99","20"]],[["101","20"]],Decimal(1))

    def synthetic_dataset(self):
        rows, _ = costs("hyperliquid", "BTC", self.quote, self.book, self.time)
        coverage = []
        for venue in VENUES:
            for market in COINS:
                sizes = int(venue == "hyperliquid" and market == "BTC")
                coverage.append({"venue": venue, "market": market,
                    "status": "ok" if sizes else "not_sampled", "qualifying_sizes": sizes})
        return {"schema_version": 1, "venues": VENUES, "attempted_at": self.quote["updated_at"],
                "coverage": coverage, "rows": rows}

    def test_depth_math_and_stale_or_inadequate_books(self):
        rows,status=costs("hyperliquid","BTC",self.quote,self.book,self.time)
        self.assertEqual(status,"ok")
        self.assertEqual(len(rows),1)
        self.assertEqual((rows[0]["omni_bps"],rows[0]["book_bps"],rows[0]["fee_bps"],rows[0]["total_bps"]),(200,200,9,209))
        old=dict(self.quote,updated_at="2026-11-21T15:11:01Z")
        self.assertEqual(costs("hyperliquid","BTC",old,self.book,self.time),([],"stale_source"))
        thin=("BTC",self.time,[["99","1"]],[["101","20"]],Decimal(1))
        self.assertEqual(costs("hyperliquid","BTC",self.quote,thin,self.time),([],"insufficient_depth"))

    def test_duplicate_levels_or_wrong_side_are_invalid(self):
        for levels in ([["101","1"],["101","2"]],[["101","1"],["100","2"]]):
            with self.assertRaises(ValueError):
                normalize_side(levels,Decimal(1),False)

    def test_stored_fee_derivation_and_embargo(self):
        private = self.synthetic_dataset()
        validate(private)
        wrong=copy.deepcopy(private)
        row=wrong["rows"][0]
        row["fee_bps"]=0
        row["total_bps"]=row["book_bps"]
        with self.assertRaisesRegex(ValueError,"pricing inputs"):
            validate(wrong)
        wrong=copy.deepcopy(private)
        wrong["rows"][0].update(venue="okx",symbol="BTC-USDT-SWAP",currency="USDT")
        with self.assertRaisesRegex(ValueError,"Unknown venue"):
            validate(wrong)

    def test_public_archive_rejects_raw_inputs(self):
        validate_public(self.dataset)
        wrong = copy.deepcopy(self.dataset)
        wrong["rows"][0]["pricing_inputs"] = self.synthetic_dataset()["rows"][0]["pricing_inputs"]
        with self.assertRaisesRegex(ValueError, "Unexpected execution observation fields"):
            validate_public(wrong)

    def test_refresh_writes_only_derived_values(self):
        private = self.synthetic_dataset()
        expected = dict(private["rows"][0])
        expected.pop("pricing_inputs")
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            market_input = directory / "markets.json"
            market_input.write_text('{"latest":{"markets":[]}}')
            with patch("multi_venue.collect", return_value=(private["rows"], private["coverage"])):
                main(["refresh", "--data", str(directory), "--market-input", str(market_input)])
            saved = json.loads((directory / "multi-venue.json").read_text())
            validate_public(saved)
            self.assertEqual(saved["rows"], [expected])

    def test_refresh_rejects_raw_paths_in_the_public_checkout(self):
        fixtures = Path(__file__).resolve().parent / "fixtures"
        with tempfile.TemporaryDirectory() as temp:
            private = Path(temp) / "markets.json"
            with patch("multi_venue.collect") as collect, redirect_stderr(io.StringIO()):
                for args in (["--market-input", str(fixtures / "markets.json")],
                             ["--market-input", str(private), "--evidence-dir", str(fixtures)]):
                    with self.subTest(args=args), self.assertRaises(SystemExit) as error:
                        main(["refresh", *args])
                    self.assertEqual(error.exception.code, 2)
                collect.assert_not_called()
