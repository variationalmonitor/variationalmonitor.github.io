"""The later Markets cards (young markets, weekend volume, listed and removed, breadth, volume to open interest) and the
revenue segments: the builders on small invented inputs, and the gate's refit of the segments by its own method."""
from datetime import date, timedelta
import importlib.util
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
        from reports import segments
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return extra, segments


extra, segments = _pipeline()
SPEC = importlib.util.spec_from_file_location("gate_extra_under_test", ROOT / "qa" / "gate.py")
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)


def day(s, k):
    return (date.fromisoformat(s) + timedelta(days=k)).isoformat()


def row(vol_usd, group="other_crypto", long_usd=0, short_usd=0):
    return {"vol_c": int(vol_usd * 100), "sgroup": group, "long_c": int(long_usd * 100), "short_c": int(short_usd * 100)}


class Young(unittest.TestCase):
    def test_a_market_is_young_for_ninety_days_from_its_listing_date(self):
        # OLD trades 300 a day throughout; NEW is listed on 1 Jul 2026 and trades 100 a day
        rows = {}
        for k in range(150):
            d = day("2026-06-01", k)
            r = {"OLD-PERP": row(300)}
            if d >= "2026-07-01":
                r["NEW-PERP"] = row(100)
            rows[d] = {"rows": r}
        listed = extra.listing_dates(rows, {"OLD-PERP": {"listed": {"date": "2026-01-22"}}}, {})
        self.assertEqual(listed, {"OLD-PERP": "2026-01-22", "NEW-PERP": "2026-07-01"})
        y = extra.young_json(rows, listed, "x")
        self.assertEqual((y["start"], y["dates"][0]), ("2026-07-02", "2026-07-08"))     # 3 Apr + 90 days, then seven days
        at = dict(zip(y["dates"], y["share_7d"]))
        self.assertEqual(at["2026-08-01"], 0.25)                                          # 100 of 400
        self.assertEqual(at[day("2026-07-01", 96)], 0.0)                                  # past 90 days for all seven
        self.assertEqual(at[day("2026-07-01", 92)], round(100 * 4 / ((100 + 300) * 7), 4))   # 4 of the 7 days young

    def test_a_first_row_corrects_a_late_stored_date(self):
        rows = {"2026-03-03": {"rows": {"BONK-PERP": row(1)}}}
        self.assertEqual(extra.listing_dates(rows, {"BONK-PERP": {"listed": {"date": "2026-09-12"}}}, {}), {"BONK-PERP": "2026-03-03"})


class Weekend(unittest.TestCase):
    def test_four_complete_weeks_per_point_and_tradfi_once_all_four_follow_its_first_listing(self):
        dates = [day("2026-05-13", k) for k in range(47)]          # Wed 13 May to Sun 28 Jun
        n = len(dates)
        we = lambda d: date.fromisoformat(d).weekday() >= 5
        vj = {"dates": dates, "sources": ["omni", "defillama", "report_avg", "variational"], "src": [3] * n,
              "split": {"crypto": [80.0 if we(d) else 100.0 for d in dates]},
              "group": {"tradfi_perp": [5.0 if we(d) else 10.0 for d in dates]}}
        w = extra.weekend_json(vj, "2026-05-19", "x")["periods"]
        # complete weeks from Mon 18 May: the first point is the week of 8 Jun, over 18 May to 14 Jun
        self.assertEqual([(p["from"], p["start"], p["end"]) for p in w],
                         [("2026-05-18", "2026-06-08", "2026-06-14"), ("2026-05-25", "2026-06-15", "2026-06-21"),
                          ("2026-06-01", "2026-06-22", "2026-06-28")])
        self.assertEqual(w[0]["crypto"], 0.8)
        self.assertIsNone(w[0]["tradfi_perp"])                      # its four weeks begin before 19 May
        self.assertEqual(w[1]["tradfi_perp"], 0.5)
        # one heavy weekend moves the four points that include it by a quarter of its weight, not one point by all of it
        vj["split"]["crypto"][dates.index("2026-06-06")] = 160.0     # a Saturday: weekend total 8 x 80 + 80 extra
        w = extra.weekend_json(vj, "2026-05-19", "x")["periods"]
        self.assertEqual([p["crypto"] for p in w], [0.9, 0.9, 0.9])
        vj["src"][dates.index("2026-06-03")] = 2                     # a reported average: not a daily figure
        self.assertEqual([p["start"] for p in extra.weekend_json(vj, "2026-05-19", "x")["periods"]], [])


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
    def test_breadth_counts_markets_over_a_million_and_turnover_sums_seven_days(self):
        dates = [day("2026-09-01", k) for k in range(10)]
        rows = {d: {"rows": {"A-PERP": row(2e6, "crypto_majors"), "B-PERP": row(5e5, "crypto_majors"),
                             "C-PERP": row(3e6 if d >= "2026-09-05" else 1, "other_crypto")}} for d in dates}
        block = {"dates": dates,
                 "volume": {"bands": {"all_crypto": [None] * 10, "crypto_majors": [1e8] * 10, "other_crypto": [1e7] * 10}},
                 "oi": {"bands": {"all_crypto": [None] * 10, "crypto_majors": [5e7] * 10, "other_crypto": [None] + [5e6] * 9}}}
        extra.add_scope_series(block, rows, ("crypto_majors", "other_crypto"), ["all_crypto", "crypto_majors", "other_crypto"])
        self.assertEqual(block["breadth"][:6], [None] * 6)
        self.assertEqual(block["breadth"][6], round((1 * 4 + 2 * 3) / 7.0, 1))
        self.assertEqual(sorted(block["turnover"]), ["crypto_majors", "other_crypto"])   # no line for the fill-in band
        self.assertEqual(block["turnover"]["crypto_majors"][6], 2.0)
        self.assertEqual(block["turnover"]["other_crypto"][6], None)                    # a day without open interest
        self.assertEqual(block["turnover"]["other_crypto"][7], 2.0)

    def test_a_turnover_line_begins_once_seven_day_average_open_interest_reaches_a_million(self):
        dates = [day("2026-09-01", k) for k in range(14)]
        rows = {d: {"rows": {}} for d in dates}
        # open interest climbs from $0.2M by $0.2M a day; the seven-day average first reaches $1M on the eighth day (0.4..1.6)
        oi = [200000.0 * (k + 1) for k in range(14)]
        block = {"dates": dates, "volume": {"bands": {"crypto_majors": [5e6] * 14}}, "oi": {"bands": {"crypto_majors": oi}}}
        extra.add_scope_series(block, rows, ("crypto_majors",), ["crypto_majors"])
        line = block["turnover"]["crypto_majors"]
        self.assertEqual(line[:7], [None] * 7)
        self.assertEqual(line[7], round(5e6 * 7 / sum(oi[1:8]), 2))
        # once begun, a fall below $1M keeps the line
        block["oi"]["bands"]["crypto_majors"] = oi[:10] + [1.0] * 4
        extra.add_scope_series(block, rows, ("crypto_majors",), ["crypto_majors"])
        self.assertIsNotNone(block["turnover"]["crypto_majors"][13])


class Segments(unittest.TestCase):
    def series(self, n=90, noise=0.0):
        dates = [day("2026-09-01", k) for k in range(n)]
        maj = [100.0 + 10 * (k % 7) for k in range(n)]
        swp = [200.0 + 30 * ((k * 3) % 5) for k in range(n)]
        oth = [20.0 + 5 * ((k * 2) % 9) for k in range(n)]
        rev = [2e-4 * a + 0.0 * b + 9e-4 * c + noise * ((k % 3) - 1) for k, (a, b, c) in enumerate(zip(maj, swp, oth))]
        spreads = {"as_of": "x", "dates": dates, "implied": rev}
        volume = {"dates": dates, "group": {"crypto_majors": maj, "tradfi_swap": swp, "other_crypto": [c * 0.5 for c in oth],
                                            "tradfi_perp": [c * 0.5 for c in oth]}}
        return spreads, volume

    def test_rates_shares_and_publication(self):
        sp, vd = self.series()
        out = segments.build(sp, vd)
        self.assertTrue(out["published"])
        self.assertEqual(out["window"], {"from": "2026-09-01", "to": "2026-11-29"})
        rates = [s["rate_bps"] for s in out["segments"]]
        self.assertAlmostEqual(rates[0], 2.0, places=2)
        self.assertAlmostEqual(rates[1], 0.0, places=2)
        self.assertAlmostEqual(rates[2], 9.0, places=2)
        self.assertAlmostEqual(sum(s["volume_share"] for s in out["segments"]), 1.0, places=3)
        self.assertGreater(out["r2"], 0.99)
        short = segments.build(*self.series(n=60))
        self.assertFalse(short["published"])
        self.assertIn("fewer than 80", short["reason"])
        self.assertIsNone(short["segments"][0]["volume_share"])

    def test_no_negative_rate_and_the_gate_refits_to_the_same(self):
        sp, vd = self.series(noise=0.002)
        sp["implied"] = [r - 1.5e-4 * b for r, b in zip(sp["implied"], vd["group"]["tradfi_swap"])]   # OLS would go negative
        days = sp["dates"]
        xs = [vd["group"]["crypto_majors"], vd["group"]["tradfi_swap"], [a + b for a, b in zip(vd["group"]["other_crypto"], vd["group"]["tradfi_perp"])]]
        b, ssr = segments.nnls(xs, sp["implied"])
        self.assertTrue(all(v >= 0 for v in b))
        self.assertEqual(b[1], 0.0)
        g, gssr = gate._nnls_cd(xs, sp["implied"])
        for u, v in zip(b, g):
            self.assertAlmostEqual(u * 1e4, v * 1e4, places=3)
        self.assertEqual(len(days), 90)


if __name__ == "__main__":
    unittest.main()
