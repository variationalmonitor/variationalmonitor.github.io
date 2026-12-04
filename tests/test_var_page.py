"""pipeline/reports/var.py: the $VAR page's points total, value per point, FDV against revenue and unlock terms.
No network, no store: posts, token.json, financials and treasury are stubs."""
import copy
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]


def _pipeline():
    """pipeline/reports/var.py and pipeline/sources/docs.py, imported from pipeline/ (tools/ has packages of the same
    names), as test_spreads_share.py does."""
    own = lambda k: k in ("reports", "sources") or k.startswith(("reports.", "sources."))
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [str(ROOT / "pipeline")] + [p for p in sys.path if Path(p or ".").resolve() != ROOT / "tools"]
    try:
        from reports import var
        from sources import docs
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return var, docs


var, docs = _pipeline()

DOCS = """# Points

Something.

# $VAR

**The Variational token ($VAR) will be launched in Q4 2026.**

At TGE, $VAR tokens will be split across the following buckets:

* Genesis Distribution \\[32%]: Tokens airdropped proportionally to points holdings. 100% of these tokens will be unlocked at TGE.
* Ecosystem Reserve \\[18%]: Tokens reserved by the Variational Foundation for ecosystem growth, allocated at the Foundation's discretion.
* Team and Investors \\[50%]: Tokens reserved for investors and for the current and future team members building Variational. Tokens are locked for 12 months after TGE, unlocking over a minimum of three years. Team members are also subject to individual vesting.

We intend to use 100% of revenue directed to the treasury to buy and burn the $VAR token.

# Media Kit
"""

POSTS = [
    {"time": "2025-12-17T19:43:43Z", "text": "3,000,000 points have been retroactively distributed to existing traders"},
    {"time": "2026-01-02T09:37:16Z", "text": "These points will be additive to Week 3's existing 150k distribution."},
    {"time": "2026-01-06T02:17:26Z", "text": "This distribution resulted in 17,849.88 additional points going to users"},
]
WEEKLY = [{"date": "2026-01-23", "week": 6, "accounts": 31238, "points": 150000},
          {"date": "2026-01-30", "week": 7, "accounts": 29454, "points": 150000}]
TOKEN = {
    "as_of": "2026-11-30T08:01:27Z",
    "fdv": {"strikes": [{"label": "$500M", "strike": 500000000, "p": 0.9}, {"label": "$1B", "strike": 1000000000, "p": 0.6},
                        {"label": "$2B", "strike": 2000000000, "p": 0.15}],
            "median": 1200000000.0, "history": {"dates": ["2026-11-27", "2026-11-28"], "median": [1100000000.0, 1200000000.0]}},
    "launch": [], "points": WEEKLY,
    "allocation": [{"label": "Genesis distribution", "pct": 0.32}, {"label": "Ecosystem reserve", "pct": 0.18},
                   {"label": "Team and investors", "pct": 0.5}],
}
FIN = {"as_of": "2026-11-27T20:00:00Z",
       "periods": [{"start": "2026-11-13", "end": "2026-11-27", "spreads_paid": 6000000},
                   {"start": "2026-10-30", "end": "2026-11-13", "spreads_paid": 5000000}][::-1],
       "annualised": {"spreads_paid": 156000000}}
DATES = ["2026-10-%02d" % d for d in range(29, 32)] + ["2026-11-%02d" % d for d in range(1, 29)]
TREASURY = {"as_of": "2026-11-29T00:00:00Z", "dates": DATES, "inflow": [100000.0] * len(DATES)}


class Points(unittest.TestCase):
    def test_announced_total_is_every_post_and_every_week(self):
        p = var.announced(POSTS, WEEKLY)
        self.assertEqual(p["total"], 3000000 + 150000 + 17849.88 + 300000)
        self.assertEqual([r["label"] for r in p["announced"]], ["Retroactive", "Week 3", "Week 3.5"])
        self.assertEqual(p["weekly"], 300000)
        self.assertEqual(p["last_week"], 7)
        self.assertEqual(p["through"], "2026-01-30")
        self.assertEqual(p["unannounced"], [1, 2, 4, 5])        # distributed, never announced with a figure

    def test_a_missing_post_stops_the_build(self):
        with self.assertRaises(ValueError):
            var.announced(POSTS[1:], WEEKLY)
        with self.assertRaises(ValueError):
            var.announced(POSTS, [])


class Arithmetic(unittest.TestCase):
    def test_value_per_point(self):
        self.assertAlmostEqual(var.per_point(1e9, 0.32, 1e7), 32.0)
        self.assertAlmostEqual(var.per_point(1142299388.69, 0.32, 9917849.88), 36.8564, places=4)
        for bad in [(None, 0.32, 1e7), (1e9, None, 1e7), (1e9, 0.32, 0), (1e9, 0.32, None)]:
            self.assertIsNone(var.per_point(*bad))

    def test_trailing_inflow_is_thirty_days_scaled_to_a_year(self):
        self.assertAlmostEqual(var.trailing_inflow(DATES, TREASURY["inflow"], "2026-11-28"), 100000 * 365)
        # a day before the thirtieth on file has no figure, and a later day uses the last day on file
        self.assertIsNone(var.trailing_inflow(DATES, TREASURY["inflow"], "2026-11-26"))
        self.assertAlmostEqual(var.trailing_inflow(DATES, TREASURY["inflow"], "2026-12-05"), 100000 * 365)

    def test_annual_revenue_is_the_latest_period_known_that_day(self):
        self.assertEqual(var.annual_revenue(FIN["periods"], "2026-11-20"), (5000000 * 26, "2026-11-13"))
        self.assertEqual(var.annual_revenue(FIN["periods"], "2026-11-27"), (6000000 * 26, "2026-11-27"))
        self.assertEqual(var.annual_revenue(FIN["periods"], "2026-11-01"), (None, None))


class Build(unittest.TestCase):
    def build(self, **over):
        tok = copy.deepcopy(TOKEN)
        tok.update(over)
        return var.build(tok, FIN, TREASURY, POSTS, DOCS), tok

    def test_figures_and_history(self):
        v, tok = self.build()
        self.assertEqual(var.check(v, tok), [])
        total = 3000000 + 150000 + 17849.88 + 300000
        self.assertAlmostEqual(v["per_point"], round(1.2e9 * 0.32 / total, 4))
        self.assertEqual(v["fdv_revenue"], round(1.2e9 / (6000000 * 26), 2))
        self.assertEqual(v["inflow_fdv"], round(100000 * 365 / 1.2e9, 4))
        h = v["history"]
        self.assertEqual(h["fdv"], tok["fdv"]["history"]["median"])
        self.assertEqual(h["fdv_revenue"], [round(1.1e9 / (6000000 * 26), 2), round(1.2e9 / (6000000 * 26), 2)])
        self.assertEqual(v["calc"]["strikes"][1], {"label": "$1B", "fdv": 1000000000, "p": 0.6})
        self.assertEqual(v["unlock"]["team_lock_months"], 12)
        self.assertEqual(v["unlock"]["team_min_years"], 3)
        self.assertEqual(v["unlock"]["genesis_unlocked"], 1.0)

    def test_no_fdv_means_no_value_per_point(self):
        tok = copy.deepcopy(TOKEN)
        tok["fdv"]["median"] = None
        v = var.build(tok, FIN, TREASURY, POSTS, DOCS)
        self.assertIsNone(v["per_point"])
        self.assertIsNone(v["fdv_revenue"])
        self.assertEqual(var.check(v, tok), [])

    def test_check_catches_a_figure_that_does_not_follow(self):
        v, tok = self.build()
        bad = copy.deepcopy(v)
        bad["per_point"] += 1
        self.assertTrue(var.check(bad, tok))
        bad = copy.deepcopy(v)
        bad["fdv"] = 1
        self.assertTrue(var.check(bad, tok))

    def test_annualised_revenue_must_match_financials(self):
        fin = copy.deepcopy(FIN)
        fin["annualised"]["spreads_paid"] = 1
        with self.assertRaises(ValueError):
            var.build(copy.deepcopy(TOKEN), fin, TREASURY, POSTS, DOCS)

    def test_unlock_sentences_must_keep_their_shape(self):
        with self.assertRaises(ValueError):
            docs.unlocks(DOCS.replace("locked for 12 months after TGE", "locked for a while"))


def live_doc():
    """A small launch state in var_live.json's shape: two days, two burns, two recipients, a few candles."""
    ts = ["2026-04-01T%02d:00Z" % h for h in range(24)] + ["2026-04-02T%02d:00Z" % h for h in range(24)]
    m5 = {"step": 5, "ts": ["2026-04-01T00:00Z", "2026-04-01T00:05Z", "2026-04-01T00:10Z"],
          "o": [0.9, 1.0, 1.0], "h": [1.05, 1.1, 1.3], "l": [0.85, 0.95, 0.9], "c": [1.0, 1.0, 1.2], "v": [10.0, 20.0, 30.0]}
    h1 = {"step": 60, "ts": ["2026-04-01T00:00Z"], "o": [0.9], "h": [1.3], "l": [0.85], "c": [1.2], "v": [60.0]}
    where = lambda held, locked, exchange, pool, elsewhere: {"held": held, "locked": locked, "exchange": exchange, "pool": pool, "elsewhere": elsewhere}
    return {
        "as_of": "2026-04-03T00:00:00Z",
        "token": {"name": "T", "symbol": "T", "chain": "Ethereum", "contract": "0x" + "1" * 40, "distributor": "0x" + "2" * 40,
                  "explorer": "https://etherscan.io", "coingecko_id": "t", "launch_at": "2026-04-01T00:00:00Z", "supply": 1000},
        "market": {"price": 1.2, "change_24h": 0.2, "since_launch": 0.2, "launch_price": 1.0, "first_trade": "2026-04-01T00:00Z",
                   "high": 1.3, "low": 0.9, "volume_24h": 50.0, "at": "2026-04-01T00:15Z", "exchange": "Bybit"},
        "candles": {"m5": m5, "h1": h1},
        "events": [{"ts": "2026-04-01T00:00Z", "label": "Claiming opened", "on": "claimed"}, {"ts": "2026-04-01T00:00Z", "label": "First trade", "on": "price"}],
        "claims_latest": [{"ts": "2026-04-02T23:00:00Z", "tokens": 5.0, "wallet": "0x" + "5" * 40, "tx": "0x" + "c" * 64}],
        "chain": {"block": 100, "decimals": 18, "burn": "0x" + "d" * 40, "exclude": []},
        "genesis": {"tokens": 100.0, "claimed": 80.0, "share": 0.8, "recipients": 2, "held": 50.0, "held_share": 0.625, "median": 40.0},
        "burn": {"tokens": 30.0, "usd": 33.0, "share": 0.03, "last_24h": 20.0, "per_hour": 20 / 24, "per_day": 30 / 7,
                 "transfers": 2, "from": ["0x" + "3" * 40],
                 "list": [{"ts": "2026-04-02T12:00:00Z", "tokens": 20.0, "tx": "0x" + "a" * 64},
                          {"ts": "2026-04-01T12:00:00Z", "tokens": 10.0, "tx": "0x" + "b" * 64}]},
        "did": {"at": "2026-04-03T00:00:00Z", "rows": [
            {"key": "held", "label": "Held by recipient", "tokens": 40.0, "share": 0.5},
            {"key": "locked", "label": "Locked in vesting", "tokens": 10.0, "share": 0.125},
            {"key": "exchange", "label": "Sent to an exchange", "tokens": 10.0, "share": 0.125},
            {"key": "pool", "label": "Into DEX pools", "tokens": 0.0, "share": 0.0},
            {"key": "elsewhere", "label": "Moved elsewhere", "tokens": 20.0, "share": 0.25}]},
        "bands": {"median": 40.0, "rows": [{"label": "Under 100", "recipients": 2, "tokens": 80.0, "share": 0.8}]},
        "top": [{"address": "0x" + "4" * 40, "tokens": 60.0, "held": 40.0, "share": 0.6, "exited": False, "where": where(0.5, 1 / 6, 1 / 6, 0, 1 / 6)},
                {"address": "0x" + "5" * 40, "tokens": 20.0, "held": 10.0, "share": 0.2, "exited": False, "where": where(0.5, 0, 0, 0, 0.5)}],
        "hourly": {"ts": ts, "claimed_share": [0.5] * 24 + [0.8] * 24, "held_share": [0.45] * 24 + [0.5] * 24, "holders": [5] * 24 + [7] * 24},
        "daily": {"dates": ["2026-04-01", "2026-04-02"], "burned": [10.0, 20.0], "burned_usd": [10.0, 23.0]},
        "holders": {"count": 7, "change_24h": 2, "since_launch": 7, "at_launch": 0,
                    "bands": [{"label": "Up to 1", "holders": 2, "tokens": 1.0, "share": 0.001}, {"label": "Over 1", "holders": 5, "tokens": 90.0, "share": 0.09}],
                    "top": [{"address": "0x" + "4" * 40, "balance": 60.0, "share": 0.06, "change_7d": 60.0, "what": None},
                            {"address": "0x" + "2" * 40, "balance": 20.0, "share": 0.02, "change_7d": -5.0, "what": "Airdrop Contract"}]},
    }


class LaunchState(unittest.TestCase):
    def test_before_launch_holds_only_its_time(self):
        live = var.build_live()
        self.assertEqual(sorted(live), ["as_of", "token"])
        self.assertIsNone(live["token"])
        self.assertEqual(var.check_live(live), [])
        self.assertTrue(var.check_live(dict(live, market={"price": 1})))

    def test_a_launch_state_that_ties_passes(self):
        self.assertEqual(var.check_live(live_doc()), [])

    def test_no_valuation_ever(self):
        for where, key in (("market", "market_cap"), ("market", "fdv"), (None, "polymarket")):
            doc = live_doc()
            (doc[where] if where else doc)[key] = 1
            self.assertTrue(any("valuation" in e for e in var.check_live(doc)), key)
        self.assertTrue(var.check_live({"as_of": "2026-04-03T00:00:00Z", "token": None, "fdv": 1}))

    def test_the_ties_catch_a_figure_that_does_not_follow(self):
        cases = [
            ("burn", "tokens", 31.0), ("burn", "usd", 1.0), ("burn", "share", 0.5), ("burn", "last_24h", 5.0),
            ("burn", "per_hour", 1.0), ("burn", "per_day", 1.0), ("genesis", "share", 0.5), ("market", "price", 9.0),
            ("market", "since_launch", 0.5), ("market", "launch_price", 0.5), ("genesis", "held_share", 0.9), ("genesis", "held", 70.0),
            ("bands", "median", 1.0),
        ]
        for block, key, value in cases:
            doc = live_doc()
            doc[block][key] = value
            self.assertTrue(var.check_live(doc), (block, key))
        doc = live_doc()
        doc["hourly"]["claimed_share"][30] = 0.1
        self.assertTrue(var.check_live(doc))
        doc = live_doc()
        doc["burn"]["list"].reverse()
        self.assertTrue(var.check_live(doc))
        doc = live_doc()
        doc["top"][1]["held"] = 25.0
        self.assertTrue(var.check_live(doc))
        doc = live_doc()
        doc["daily"]["burned"].pop()
        self.assertTrue(var.check_live(doc))
        doc = live_doc()
        doc["hourly"]["held_share"][40] = 0.9          # more still held than claimed
        self.assertTrue(var.check_live(doc))
        doc = live_doc()
        doc["candles"]["m5"]["h"][1] = 0.99            # a high below the close
        self.assertTrue(var.check_live(doc))
        doc = live_doc()
        doc["holders"]["count"] = 8                    # not the last hourly count
        self.assertTrue(var.check_live(doc))
        doc = live_doc()
        doc["holders"]["top"].reverse()
        self.assertTrue(var.check_live(doc))
        doc = live_doc()
        doc["events"][0]["on"] = "somewhere"
        self.assertTrue(var.check_live(doc))
        doc = live_doc()
        doc["top"][0]["where"]["held"] = 0.9           # a wallet's split that does not add up to its claim
        self.assertTrue(var.check_live(doc))
        doc = live_doc()
        doc["bands"]["rows"][0]["recipients"] = 3
        self.assertTrue(var.check_live(doc))


if __name__ == "__main__":
    unittest.main()
