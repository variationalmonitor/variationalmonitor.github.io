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
        from market import extra
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return extra


extra = _pipeline()


def day(s, k):
    return (date.fromisoformat(s) + timedelta(days=k)).isoformat()


def row(vol_usd, group="other_crypto", long_usd=0, short_usd=0):
    return {"vol_c": int(vol_usd * 100), "sgroup": group, "long_c": int(long_usd * 100), "short_c": int(short_usd * 100)}


class Flow(unittest.TestCase):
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


class ScopeSeries(unittest.TestCase):
    def test_turnover_sums_seven_days_and_skips_the_fill_in_band(self):
        dates = [day("2026-09-01", k) for k in range(10)]
        block = {"dates": dates,
                 "volume": {"bands": {"all_crypto": [None] * 10, "crypto_majors": [1e8] * 10, "other_crypto": [1e7] * 10}},
                 "oi": {"bands": {"all_crypto": [None] * 10, "crypto_majors": [5e7] * 10, "other_crypto": [None] + [5e6] * 9}}}
        extra.add_scope_series(block, ["all_crypto", "crypto_majors", "other_crypto"])
        self.assertNotIn("breadth", block)                                               # removed by the owner
        self.assertEqual(sorted(block["turnover"]), ["crypto_majors", "other_crypto"])   # no line for the fill-in band
        self.assertEqual(block["turnover"]["crypto_majors"][6], 2.0)
        self.assertEqual(block["turnover"]["other_crypto"][6], None)                    # a day without open interest
        self.assertEqual(block["turnover"]["other_crypto"][7], 2.0)

    def test_a_turnover_line_begins_once_seven_day_average_open_interest_reaches_a_million(self):
        dates = [day("2026-09-01", k) for k in range(14)]
        # open interest climbs from $0.2M by $0.2M a day; the seven-day average first reaches $1M on the eighth day (0.4..1.6)
        oi = [200000.0 * (k + 1) for k in range(14)]
        block = {"dates": dates, "volume": {"bands": {"crypto_majors": [5e6] * 14}}, "oi": {"bands": {"crypto_majors": oi}}}
        extra.add_scope_series(block, ["crypto_majors"])
        line = block["turnover"]["crypto_majors"]
        self.assertEqual(line[:7], [None] * 7)
        self.assertEqual(line[7], round(5e6 * 7 / sum(oi[1:8]), 2))
        # once begun, a fall below $1M keeps the line
        block["oi"]["bands"]["crypto_majors"] = oi[:10] + [1.0] * 4
        extra.add_scope_series(block, ["crypto_majors"])
        self.assertIsNotNone(block["turnover"]["crypto_majors"][13])


if __name__ == "__main__":
    unittest.main()
