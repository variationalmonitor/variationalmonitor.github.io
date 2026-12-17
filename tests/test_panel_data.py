"""The data the drill-down panel reads beyond the day files (spec 22): flow.json's markets per month, tradfi.json's
seven-day sums and share_levels.json, each held by the gate to the files it comes from. Small invented inputs, no
network; the stored CoinGecko copies are stood in for."""
import copy
import gzip
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("gate", ROOT / "qa" / "gate.py")
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)


def rows(fn, docs):
    rep = gate.Report()
    fn(rep, docs)
    return {name: (st, det) for _, name, st, det in rep.rows}


def market(dates, vol):
    return {"dates": dates, "vol24h": vol, "oi": [1.0] * len(dates)}


class FlowMarkets(unittest.TestCase):
    def docs(self):
        files = {"market/A-PERP": market(["2026-05-03", "2026-05-04"], [1.0, 1.0]),
                 "market/B-PERP": market(["2026-05-04"], [2.0]),
                 "market/index": {"tickers": ["A-PERP", "B-PERP"]}}
        flow = {"monthly": {"months": ["2026-05"], "listed": [2], "removed": [1], "first30_median": [None],
                            "launch_volume": {"A-PERP": [None, None], "B-PERP": [None, None]},
                            "listed_markets": [[["A-PERP", "2026-05-03"], ["B-PERP", "2026-05-04"]]],
                            "removed_markets": [[["B-PERP", "2026-05-04"]]]}}
        return dict(files, flow=flow, markets_latest={"rows": [{"ticker": "A-PERP"}]})

    def test_the_months_markets_are_the_market_files_first_and_last_days(self):
        name = "flow: markets listed and removed per month and their first 30 days, against the market files and the latest table"
        self.assertEqual(rows(gate.check_markets_extra, self.docs())[name][0], "pass")
        docs = self.docs()
        docs["flow"]["monthly"]["launch_volume"]["A-PERP"][0] = 2
        self.assertEqual(rows(gate.check_markets_extra, docs)[name][0], "fail")
        docs = self.docs()
        docs["flow"]["monthly"]["removed_markets"] = [[["B-PERP", "2026-05-03"]]]
        st, det = rows(gate.check_markets_extra, docs)[name]
        self.assertEqual(st, "fail")
        self.assertIn("2026-05: the markets listed or removed are not the market files' first and last days", det)


class TradfiBasis(unittest.TestCase):
    def docs(self):
        dates = ["2026-05-%02d" % d for d in range(17, 27)]
        tf_dates = dates[2:]
        return {"volume_daily": {"dates": dates, "total": [100.0] * 10},
                "tradfi": {"dates": tf_dates, "volume_inst": {"perp": [10.0] * 8, "swap": [0.0] * 8},
                           "share_volume_7d": [None] * 6 + [0.1, 0.1],
                           "volume_7d": {"tradfi": [None] * 6 + [70.0, 70.0], "all": [None] * 6 + [700.0, 700.0]}}}

    def test_the_two_sums_tie_to_the_daily_figures_and_divide_to_the_share(self):
        name = "tradfi volume_7d: the seven-day sums the TradFi share divides, against tradfi and volume_daily"
        with mock.patch.object(gate, "first_tradfi", return_value="2026-05-19"):
            self.assertEqual(rows(gate.check_tradfi_basis, self.docs())[name], ("pass", ["2 dates"]))
            docs = self.docs()
            docs["tradfi"]["volume_7d"]["all"][7] = 700.01
            docs["tradfi"]["volume_7d"]["tradfi"][2] = 1.0           # a sum without a share
            st, det = rows(gate.check_tradfi_basis, docs)[name]
        self.assertEqual(st, "fail")
        self.assertEqual(len(det), 2)


class ShareLevels(unittest.TestCase):
    CFG = {"venues": [{"key": "binance", "name": "Binance", "kind": "exchange", "cg": ["bf"], "chart": True},
                      {"key": "hyperliquid", "name": "Hyperliquid", "kind": "dex", "cg": ["hl"], "defillama": "Hyperliquid", "chart": True}]}

    def docs(self):
        days = ["2026-11-%02d" % d for d in range(20, 30)]
        share = {"dates": days[6:], "latest": None,
                 "volume_7d": {"binance": [0.5] * 4, "hyperliquid": [0.25] * 4},
                 "oi": {"binance": [None, None, None, 0.0025], "hyperliquid": [None, None, 0.02, None]}}
        levels = {"as_of": "x",
                  "volume_7d": {"dates": days[6:], "omni": [350.0] * 4, "venues": [
                      {"key": "binance", "name": "Binance", "values": [700.0] * 4, "pct": [0.5] * 4},
                      {"key": "hyperliquid", "name": "Hyperliquid", "values": [1400.0] * 4, "pct": [0.25] * 4}]},
                  "oi_exchange": {"dates": days[6:], "omni": [None, None, None, 100.0], "venues": [
                      {"key": "binance", "name": "Binance", "values": [None, None, None, 40000.0], "pct": [None, None, None, 0.0025]}]},
                  "oi_dex": {"dates": days[6:], "omni": [None, None, 100.0, None], "venues": [
                      {"key": "hyperliquid", "name": "Hyperliquid", "values": [None, None, 5000.0, None], "pct": [None, None, 0.02, None]}]},
                  "peers": {"dates": days[-2:], "omni": [100.0, 100.0], "venues": [
                      {"key": "hyperliquid", "name": "Hyperliquid", "values": [5000.0, None], "pct": [0.02, None]}]}}
        return {"share": share, "share_levels": levels,
                "volume_daily": {"dates": days, "total": [50.0] * 10, "src": [0] * 10, "sources": ["omni"]},
                "oi_daily": {"dates": days, "total": [100.0] * 10},
                "peers_oi": {"dates": days[-2:], "variational": [100.0, 100.0], "venues": [{"name": "Hyperliquid", "values": [5000.0, None]}]}}

    def store(self):
        pts = {"2026-11-%02d" % d: v for d, v in ((d, None) for d in range(20, 30))}
        cache = {d: 100.0 for d in pts}
        # a day-end reading for 29 Nov: Binance's open interest is 0.4 BTC at $100,000
        readings = {"2026-11-30T00:05:00Z": {"px": 100000.0, "venues": {"bf": {"open_interest_btc": 0.4}}}}
        return readings, cache, self.CFG

    def check(self, docs):
        daily = {"bf": {d: 100.0 for d in ("2026-11-%02d" % k for k in range(20, 30))}, "hl": {d: 200.0 for d in ("2026-11-%02d" % k for k in range(20, 30))}}
        with mock.patch.object(gate, "share_store", return_value=self.store()), \
                mock.patch.object(gate, "share_daily", side_effect=lambda cache, ids: daily[ids[0]]):
            return rows(gate.check_share_levels, docs)

    def test_each_figure_is_the_sites_or_the_stored_copys_and_divides_to_the_ratio(self):
        name = "share_levels: the figures behind each Market Share ratio, from the site's files and the stored CoinGecko copies"
        st, det = self.check(self.docs())[name]
        self.assertEqual((st, det), ("pass", ["10 figures recomputed"]))
        for edit in (lambda d: d["share_levels"]["volume_7d"]["venues"][0]["values"].__setitem__(0, 701.0),
                     lambda d: d["share_levels"]["oi_exchange"]["omni"].__setitem__(3, 101.0),
                     lambda d: d["share_levels"]["oi_dex"]["venues"][0]["pct"].__setitem__(2, 0.021),
                     lambda d: d["share_levels"]["peers"]["venues"][0]["pct"].__setitem__(0, 0.03)):
            docs = copy.deepcopy(self.docs())
            edit(docs)
            self.assertEqual(self.check(docs)[name][0], "fail")

    def test_intraday_source_pairs_with_the_latest_nonduplicate_capture(self):
        venues = self.CFG["venues"][:1]
        at = "2026-11-30T20:34:59Z"
        readings = {at: {"px": 100.0, "venues": {"bf": {"open_interest_btc": 4.0}}}}
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            for minute, oi in (("00", "120.005"), ("30", "140")):
                with gzip.open(folder / ("20261130T20" + minute + "Z.json.gz"), "wt") as fh:
                    json.dump({"listings": [{"open_interest": {"long_open_interest": oi}}]}, fh)
            (folder / "platform.jsonl").write_text('{"t":"2026-11-30T20:30:00Z","dup":true}\n')
            with mock.patch.object(gate, "STORE", temp), mock.patch.object(gate, "SNAPSHOT_DIRS", [temp]):
                pairs, sources = gate.share_exchange_oi(readings, venues, {})
        self.assertEqual(pairs, {"2026-11-30": {"binance": (120.0, 400.0)}})
        self.assertEqual(sources, {"2026-11-30": {"at": at, "omni_at": "2026-11-30T20:00:00Z"}})

    def test_a_partial_close_keeps_a_fuller_intraday_basket_when_observed(self):
        d = "2026-11-30"
        venues = [{"key": key, "cg": [key]} for key in ("binance", "okx", "bybit")]
        at = d + "T20:05:00Z"
        readings = {
            at: {"px": 100.0, "venues": {v["key"]: {"open_interest_btc": n} for v, n in zip(venues, (4, 2, 1))}},
            "2026-12-01T00:05:00Z": {"px": 100.0, "venues": {"binance": {"open_interest_btc": 3}}},
        }
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp, "20261130T2000Z.json.gz")
            with gzip.open(path, "wt") as fh:
                json.dump({"listings": [{"open_interest": {"long_open_interest": 120.0}}]}, fh)
            with mock.patch.object(gate, "STORE", temp), mock.patch.object(gate, "SNAPSHOT_DIRS", [temp]):
                pairs, sources = gate.share_exchange_oi(readings, venues, {d: 140.0})
                self.assertEqual(pairs, {d: {"binance": (120.0, 400.0), "okx": (120.0, 200.0), "bybit": (120.0, 100.0)}})
                self.assertEqual(sources, {d: {"at": at, "omni_at": d + "T20:00:00Z"}})
                del readings[at]
                pairs, sources = gate.share_exchange_oi(readings, venues, {d: 140.0})
                self.assertEqual(pairs, {d: {"binance": (140.0, 300.0)}})
                self.assertEqual(sources, {})


if __name__ == "__main__":
    unittest.main()
