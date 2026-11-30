"""The Markets page reads one scope per file and a market page its listing date from its own file: the gate ties both
to the files they are cut from (markets_scope.json, markets_latest.json)."""
import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("gate", ROOT / "qa" / "gate.py")
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)

WHOLE = {"as_of": "2026-11-30T10:00:00Z", "sources": ["own"], "notes": {"a": "b"},
         "scopes": {"all.all": {"dates": ["2026-11-29"], "listed": [10]}, "crypto.all": {"dates": ["2026-11-29"], "listed": [4]}}}


def part(key, **over):
    return dict({"as_of": WHOLE["as_of"], "sources": WHOLE["sources"], "notes": WHOLE["notes"], "scope": WHOLE["scopes"][key]}, **over)


def market(ticker, **over):
    m = {k: [] for k in gate.MARKET_KEYS}       # no dates: only the file-level ties apply
    m.update(ticker=ticker, **over)
    return m


class Ties(unittest.TestCase):
    def problems(self, docs, name):
        rep = gate.Report()
        gate.check_ties(rep, docs)
        row = [r for r in rep.rows if r[1] == name]
        self.assertEqual(len(row), 1)
        return row[0][3] if row[0][2] == "fail" else []

    def scope_problems(self, parts):
        docs = dict({"markets_scope": WHOLE}, **{"markets_scope/" + k: v for k, v in parts.items()})
        return self.problems(docs, "markets_scope/<scope> files are the scopes of markets_scope.json")

    def test_every_scope_file_is_its_scope(self):
        self.assertEqual(self.scope_problems({"all.all": part("all.all"), "crypto.all": part("crypto.all")}), [])

    def test_a_missing_changed_or_stale_scope_file_fails(self):
        self.assertEqual(len(self.scope_problems({"all.all": part("all.all")})), 1)
        self.assertEqual(self.scope_problems({"all.all": part("all.all"), "crypto.all": part("crypto.all", as_of="2026-11-30T09:00:00Z")}),
                         ["markets_scope/crypto.all.json is not that scope of markets_scope.json"])
        changed = part("crypto.all", scope={"dates": ["2026-11-29"], "listed": [5]})
        self.assertEqual(self.scope_problems({"all.all": part("all.all"), "crypto.all": changed}),
                         ["markets_scope/crypto.all.json is not that scope of markets_scope.json"])

    def listed_problems(self, files):
        docs = {"market/index": {"tickers": sorted(files)}, "markets_latest": {"rows": [{"ticker": "NEW-PERP", "listed": "2026-11-24"}]}}
        docs.update({"market/" + t: m for t, m in files.items()})
        return self.problems(docs, "market/<TICKER> files match the index and the latest table")

    def test_a_market_file_carries_the_latest_tables_listing_date(self):
        self.assertEqual(self.listed_problems({"NEW-PERP": market("NEW-PERP", listed="2026-11-24"), "OLD-PERP": market("OLD-PERP", listed=None)}), [])
        wrong = self.listed_problems({"NEW-PERP": market("NEW-PERP", listed="2026-11-23"), "OLD-PERP": market("OLD-PERP", listed=None)})
        self.assertEqual(wrong, ["market files whose listed date is not the latest table's: NEW-PERP"])
        absent = {k: v for k, v in market("NEW-PERP").items() if k != "listed"}
        self.assertEqual(self.listed_problems({"NEW-PERP": absent}), ["market files whose listed date is not the latest table's: NEW-PERP"])


if __name__ == "__main__":
    unittest.main()
