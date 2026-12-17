"""The later Markets cards (markets listed and removed, volume to open interest): the builders on small invented
inputs."""
from datetime import date, timedelta
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]


def _pipeline():
    own = lambda k: k in ("sources", "reports", "supplied") or k.startswith(("sources.", "reports.", "supplied."))
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [str(ROOT / "pipeline")] + [p for p in sys.path if Path(p or ".").resolve() != ROOT / "tools"]
    try:
        from market import extra, outputs
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return extra, outputs


extra, outputs = _pipeline()


def day(s, k):
    return (date.fromisoformat(s) + timedelta(days=k)).isoformat()


def row(vol_usd, group="other_crypto", long_usd=0, short_usd=0):
    return {"vol_c": int(vol_usd * 100), "sgroup": group, "long_c": int(long_usd * 100), "short_c": int(short_usd * 100)}


class Flow(unittest.TestCase):
    def test_missing_calendar_day_also_invalidates_monthly_median(self):
        rows = {day("2026-05-01", i): {"rows": {"A-PERP": row(1)}} for i in range(31) if i != 15}
        f = extra.flow_json(rows, {"A-PERP"}, "x")["monthly"]
        self.assertEqual(f["launch_volume"]["A-PERP"], [7.0, None])
        self.assertEqual(f["first30_median"], [None])

    def test_listed_removed_and_the_median_of_the_first_thirty_days(self):
        rows = {}
        for k in range(80):
            d = day("2026-05-01", k)
            r = {"A-PERP": row(10)}
            if d >= "2026-05-10":
                r["B-PERP"] = row(1)
            if "2026-05-20" <= d <= "2026-06-05":
                r["C-PERP"] = row(4)                               # removed on 5 Jun
            if d >= "2026-07-10":
                r["D-PERP"] = row(2)                               # listed in July, fewer than 30 days of rows
            rows[d] = {"rows": r}
        f = extra.flow_json(rows, {"A-PERP", "B-PERP", "D-PERP"}, "x")["monthly"]
        self.assertEqual(f["months"], ["2026-05", "2026-06", "2026-07"])
        self.assertEqual(f["listed"], [3, 0, 1])
        self.assertEqual(f["removed"], [0, 1, 0])
        # May's new markets in their first 30 days: A 300, B 30, C 17 days x 4 = 68; median 68
        self.assertEqual(f["first30_median"], [68.0, None, None])
        self.assertEqual(f["launch_volume"]["A-PERP"], [70.0, 300.0])
        self.assertEqual(f["launch_volume"]["C-PERP"], [28.0, 68.0])
        self.assertEqual(f["launch_volume"]["D-PERP"], [14.0, None])
        # the markets themselves, in the order of their day, for the drill-down panel's two lists
        self.assertEqual(f["listed_markets"], [[["A-PERP", "2026-05-01"], ["B-PERP", "2026-05-10"], ["C-PERP", "2026-05-20"]], [], [["D-PERP", "2026-07-10"]]])
        self.assertEqual(f["removed_markets"], [[], [["C-PERP", "2026-06-05"]], []])
        self.assertEqual([len(x) for x in f["listed_markets"]], f["listed"])


class TradfiBasis(unittest.TestCase):
    def test_the_seven_day_share_keeps_the_two_sums_it_divides(self):
        dates = [day("2026-05-17", k) for k in range(10)]
        tj = {"dates": dates[2:], "volume_inst": {"perp": [10.0] * 8, "swap": [0.0] * 3 + [20.01] * 5}, "share_oi": [0.1] * 8}
        vj = {"dates": dates, "total": [100.0] * 10}
        outputs.add_trailing_shares(tj, vj, start="2026-05-19")
        # the first window, 19 to 25 May: TradFi 7 x 10 + 4 x 20.01, all 7 x 100
        i = tj["dates"].index("2026-05-25")
        self.assertEqual((tj["volume_7d"]["tradfi"][i], tj["volume_7d"]["all"][i]), (150.04, 700.0))
        self.assertEqual(tj["share_volume_7d"][i], round(150.04 / 700.0, 4))
        self.assertEqual((tj["volume_7d"]["tradfi"][0], tj["volume_7d"]["all"][0]), (None, None))      # not seven days yet
        self.assertEqual(len(tj["volume_7d"]["tradfi"]), len(tj["dates"]))


class ScopeSeries(unittest.TestCase):
    def test_turnover_sums_seven_days_per_band(self):
        dates = [day("2026-09-01", k) for k in range(10)]
        block = {"dates": dates,
                 "volume": {"bands": {"tradfi_perp": [1e8] * 10, "swap": [1e7] * 10}},
                 "oi": {"bands": {"tradfi_perp": [5e7] * 10, "swap": [None] + [5e6] * 9}}}
        extra.add_scope_series(block, ["tradfi_perp", "swap"])
        self.assertNotIn("breadth", block)                                               # removed by the owner
        self.assertEqual(sorted(block["turnover"]), ["swap", "tradfi_perp"])
        self.assertEqual(block["turnover"]["tradfi_perp"][6], 2.0)
        self.assertEqual(block["turnover"]["swap"][6], None)                            # a day without open interest
        self.assertEqual(block["turnover"]["swap"][7], 2.0)

    def test_the_crypto_bands_make_one_crypto_line(self):
        # all crypto on the first three days (before the split is known), majors and other after
        dates = [day("2026-01-21", k) for k in range(12)]
        vol = {"all_crypto": [3e7] * 3 + [None] * 9, "crypto_majors": [None] * 3 + [2e7] * 9, "other_crypto": [None] * 3 + [1e7] * 9,
               "tradfi_perp": [None] * 3 + [4e6] * 9}
        oi = {"all_crypto": [1.5e7] * 3 + [None] * 9, "crypto_majors": [None] * 3 + [1e7] * 9, "other_crypto": [None] * 3 + [5e6] * 9,
              "tradfi_perp": [None] * 3 + [2e6] * 9}
        block = {"dates": dates, "volume": {"bands": vol}, "oi": {"bands": oi}}
        extra.add_scope_series(block, ["all_crypto", "crypto_majors", "other_crypto", "tradfi_perp"])
        self.assertEqual(sorted(block["turnover"]), ["crypto", "tradfi_perp"])           # no line per crypto band
        self.assertEqual(extra.crypto_band(vol), [3e7] * 12)
        self.assertIsNone(extra.crypto_band({"tradfi_perp": [1.0]}))
        line = block["turnover"]["crypto"]
        self.assertEqual(line[:6], [None] * 6)
        self.assertEqual(line[6:], [2.0] * 6)                                           # windows across both forms count
        self.assertEqual(block["turnover"]["tradfi_perp"][9:], [2.0] * 3)
        # a day where none of the crypto bands holds a value breaks the window
        vol["all_crypto"][1] = None
        extra.add_scope_series(block, ["all_crypto", "crypto_majors", "other_crypto", "tradfi_perp"])
        self.assertEqual(block["turnover"]["crypto"][6:9], [None] * 2 + [2.0])

    def test_a_turnover_line_begins_once_seven_day_average_open_interest_reaches_a_million(self):
        dates = [day("2026-09-01", k) for k in range(14)]
        # open interest climbs from $0.2M by $0.2M a day; the seven-day average first reaches $1M on the eighth day (0.4..1.6)
        oi = [200000.0 * (k + 1) for k in range(14)]
        block = {"dates": dates, "volume": {"bands": {"tradfi_perp": [5e6] * 14}}, "oi": {"bands": {"tradfi_perp": oi}}}
        extra.add_scope_series(block, ["tradfi_perp"])
        line = block["turnover"]["tradfi_perp"]
        self.assertEqual(line[:7], [None] * 7)
        self.assertEqual(line[7], round(5e6 * 7 / sum(oi[1:8]), 2))
        # once begun, a fall below $1M keeps the line
        block["oi"]["bands"]["tradfi_perp"] = oi[:10] + [1.0] * 4
        extra.add_scope_series(block, ["tradfi_perp"])
        self.assertIsNotNone(block["turnover"]["tradfi_perp"][13])
        # the crypto line follows the same rule
        block = {"dates": dates, "volume": {"bands": {"crypto_majors": [4e6] * 14, "other_crypto": [1e6] * 14}},
                 "oi": {"bands": {"crypto_majors": [x * 0.5 for x in oi], "other_crypto": [x * 0.5 for x in oi]}}}
        extra.add_scope_series(block, ["crypto_majors", "other_crypto"])
        self.assertEqual(block["turnover"]["crypto"][:7], [None] * 7)
        self.assertEqual(block["turnover"]["crypto"][7], round(5e6 * 7 / sum(oi[1:8]), 2))


if __name__ == "__main__":
    unittest.main()
