import unittest
from pipeline.market.participation import rotation, summarize


def market(name, value, small=2, large=3):
    return dict(symbol=name, v=value, oi=value, seg='crypto', net=-3, small=small, large=large)


class Participation(unittest.TestCase):
    def test_matched_quotes_and_concentration(self):
        p = summarize([market('A', 100), market('B', 100, 40, None)])
        self.assertEqual(p['vEffective'], 2)
        self.assertEqual(p['small'], 2)
        self.assertEqual(p['quotedOI'], 100)
        self.assertEqual(p['paired'], 1)
        self.assertEqual(p['short'], 6)
        self.assertIsNone(summarize([market('A', None)]))
        self.assertIsNone(summarize([market('A', 0)])['vEffective'])

    def test_rotation(self):
        a = [market('A', 42), market('B', 13), market('D', 7)]
        b = [market('A', 40), market('C', 30), market('D', 9)]
        r = rotation(a, b, 'oi')
        self.assertEqual([r[k] for k in ('prior','up','down','lost','added','both')], [62,2,-2,-13,30,2])
        self.assertIsNone(r['leaders'])

    def test_daily_advance_checks_quotes_and_all_scopes(self):
        from datetime import date, timedelta
        from pipeline.market.participation import documents, SCOPES

        keys = [(date(2026, 1, 24) + timedelta(days=i)).isoformat() for i in range(9)]
        symbol = "TEST-PERP"
        data = {
            "day/index": {"markets_from": keys[0], "last": keys[-2], "as_of": keys[-1]+"T00:00:00Z"},
            "market/index": {"tickers": [symbol]},
            "market/"+symbol: {"ticker": symbol, "dates": keys, "ba100k_bps": [2]*9, "ba1m_bps": [4]*8+[None]},
        }
        for i, key in enumerate(keys):
            data["day/"+key] = {"date": key, "markets": [[symbol, "crypto", "crypto", 10+i, 60, .75, 45]]}
        initial = documents(data.__getitem__)
        data["day/index"].update(last=keys[-1], as_of="2026-02-02T00:00:00Z")
        latest = documents(data.__getitem__)
        self.assertEqual(set(latest), {"participation-"+scope for scope in SCOPES})
        for k, doc in latest.items():
            self.assertEqual(doc["as_of"], data["day/index"]["as_of"])
            self.assertEqual({d:r for d,r in doc["days"].items() if d<keys[-1]}, initial[k]["days"])
        last = latest["participation-all.all"]["days"][keys[-1]]
        self.assertEqual((last["v7"]["up"],last["paired"],last["small"],last["large"]), (7,0,None,None))
        self.assertFalse(latest["participation-tradfi.swap"]["days"])
        data["market/"+symbol]["ba100k_bps"].pop()
        with self.assertRaisesRegex(ValueError,"quote series"):
            documents(data.__getitem__)
        data["market/index"]["tickers"] = ["../other-PERP"]
        with self.assertRaisesRegex(ValueError,"quote symbol"):
            documents(data.__getitem__)
