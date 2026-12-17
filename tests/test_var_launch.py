"""The launch file the $VAR page switches itself on from (spec 33): pipeline/config/var_launch.json, written by the build
as data/var_launch.json (reports/var.py build_launch, check_launch). Empty until the launch is announced."""
import json
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _var():
    """pipeline/reports/var.py, imported from pipeline/ (tools/ has packages of the same names), as test_var_page.py does."""
    own = lambda k: k in ("reports", "sources") or k.startswith(("reports.", "sources."))
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [os.path.join(ROOT, "pipeline")] + [p for p in sys.path if os.path.abspath(p or ".") != os.path.join(ROOT, "tools")]
    try:
        from reports import var as mod
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return mod


var = _var()

TOKEN = "0x" + "a" * 40


class LaunchFile(unittest.TestCase):
    def test_the_config_is_empty_until_the_launch_is_announced(self):
        with open(os.path.join(ROOT, "pipeline", "config", "var_launch.json")) as fh:
            cfg = json.load(fh)
        self.assertEqual(var.build_launch(cfg), {})
        self.assertEqual(var.check_launch({}), [])

    def test_the_time_and_venue_first_then_the_token(self):
        first = var.build_launch({"at": "2026-12-10T12:00Z", "venues": [{"venue": "bybit", "symbol": "VARUSDT"}]})
        self.assertEqual(var.check_launch(first), [])
        later = var.build_launch(dict(first, chain={"name": "Ethereum", "explorer": "https://etherscan.io", "rpc": ["https://x.example"]},
                                      token=TOKEN.upper().replace("0X", "0x"), distributor="0x" + "d" * 40, from_block=123,
                                      from_time="2026-12-10T11:00Z"))
        self.assertEqual(later["token"], TOKEN, "addresses are written lowercase")
        self.assertEqual(var.check_launch(later), [])

    def test_launch_times_require_a_real_calendar_date(self):
        venues = [{"venue": "bybit", "symbol": "VARUSDT"}]
        for key in ("at", "from_time"):
            for bad in ("2026-13-17T09:00Z", "2026-02-29T09:00Z", "2026-12-17T24:00Z", False):
                self.assertTrue(var.check_launch(var.build_launch({"venues": venues, key: bad})))
            self.assertEqual(var.check_launch(var.build_launch({"venues": venues, key: "2028-02-29T09:00Z"})), [])

    def test_what_the_page_could_not_read_is_refused(self):
        ok = {"at": "2026-12-10T12:00Z", "venues": [{"venue": "bybit", "symbol": "VARUSDT"}]}
        for bad, why in [
            (dict(ok, at="10 Dec"), "at"),
            (dict(ok, venues=[{"venue": "nowhere", "symbol": "VARUSDT"}]), "venues"),
            (dict(ok, token=TOKEN), "token and chain"),
            (dict(ok, token="0x12", chain={"name": "Ethereum", "rpc": []}), "token"),
            (dict(ok, fdv=1), "valuation"),
            (dict(ok, countdown=True), "unknown"),
        ]:
            self.assertTrue(var.check_launch(bad), why)

    def test_the_launch_file_takes_what_the_relay_follows(self):
        # the same facts the page and the relay are fed (tests/launch-facts.test.mjs): the check passes wherever the relay
        # follows a venue, a Hyperliquid-only listing (`@107`) and a launch without a time among them, and fails where it
        # follows none
        with open(os.path.join(ROOT, "tests", "fixtures", "launch_facts.json")) as fh:
            fx = json.load(fh)
        self.assertEqual(sorted(var.LAUNCH_VENUES), sorted(fx["venues"]))
        for c in fx["cases"]:
            doc = var.build_launch(c["facts"])
            # the venues the file keeps are those the relay follows (entry 13: an adapter's name, a symbol of SYMBOL's shape)
            self.assertEqual([[v["venue"], v["symbol"]] for v in doc["venues"]], c["follows"], c["name"])
            venue_errors = [e for e in var.check_launch(doc) if "`venues`" in e or "`at`" in e]
            if c["follows"]:
                self.assertEqual(venue_errors, [], c["name"])
                self.assertEqual("at" in doc, bool(c["facts"].get("at")), c["name"])
            else:
                self.assertTrue(venue_errors, c["name"])


if __name__ == "__main__":
    unittest.main()
