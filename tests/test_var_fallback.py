"""The hourly fallback (spec 48): var_live.json once the token trades is the relay's current figures as the publish job
saves them. From a recorded relay state (tests/fixtures/relay_state.json, the local relay on EDGE); no test calls the
relay."""
import copy
import json
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _var():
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
STATE = json.load(open(os.path.join(ROOT, "tests", "fixtures", "relay_state.json")))


class Fallback(unittest.TestCase):
    def test_the_relay_figures_and_their_time_with_the_token(self):
        fb = var.fallback_from_state(STATE)
        self.assertEqual(fb["as_of"], STATE["lg"]["ts"])
        self.assertEqual(fb["token"]["contract"], STATE["launch"]["token"])
        for k in ("lg", "lgl", "lgs", "tk", "market", "launch"):
            self.assertEqual(fb["fallback"][k], STATE.get(k), k)
        self.assertEqual(var.check_live(fb), [])

    def test_the_first_trade_is_kept_where_the_relay_sends_it(self):
        # relay5's `first` (audit B06) goes into the file as sent; a relay4 state has none and the file then names none, so
        # the page reads a relay4-era file as it always has
        self.assertNotIn("first", var.fallback_from_state(STATE)["fallback"], "relay4: no first")
        s = copy.deepcopy(STATE)
        s["first"] = {"trade": "2026-03-31T12:30Z", "launch_price": 0.7143, "launch_price_at": "2026-03-31T12:35:00Z"}
        fb = var.fallback_from_state(s)
        self.assertEqual(fb["fallback"]["first"], s["first"])
        self.assertEqual(var.check_live(fb), [])
        s["first"] = None
        self.assertIn("first", var.fallback_from_state(s)["fallback"], "relay5 before the first trade: null, kept as null")
        self.assertIsNone(var.fallback_from_state(s)["fallback"]["first"])

    def test_ordered_hourly_state_retains_its_epoch_and_exact_revision(self):
        for value in (0, 9, 2**53 - 1):
            fb = var.fallback_from_state({**STATE, "epoch": "market-a", "ver": value})
            self.assertEqual((fb["fallback"]["epoch"], fb["fallback"]["ver"]), ("market-a", value))
            self.assertEqual(var.check_live(fb), [])
        for value in (True, -1, 1.5, 2**53, "9", None):
            fb = var.fallback_from_state({**STATE, "epoch": "market-a", "ver": value})
            self.assertNotIn("ver", fb["fallback"])
            fb["fallback"]["ver"] = value
            self.assertTrue(var.check_live(fb))
        fb = var.fallback_from_state({**STATE, "epoch": None, "ver": 9})
        self.assertNotIn("ver", fb["fallback"])
        self.assertEqual(var.check_live(fb), [])
        fb["fallback"]["ver"] = 9
        self.assertTrue(var.check_live(fb))

    def test_nothing_without_a_token_or_ledger_figures(self):
        s = copy.deepcopy(STATE)
        s["launch"]["token"] = None
        self.assertIsNone(var.fallback_from_state(s), "the relay names no token: nothing saved")
        s = copy.deepcopy(STATE)
        s["lg"] = None
        self.assertIsNone(var.fallback_from_state(s), "the ledger has given nothing yet")
        self.assertIsNone(var.fallback_from_state(None), "the relay did not answer")

    def test_the_check_refuses_a_fallback_with_no_token_figures_or_a_valuation(self):
        fb = var.fallback_from_state(STATE)
        bad = copy.deepcopy(fb); bad["fallback"]["lg"] = None
        self.assertTrue(var.check_live(bad))
        bad = copy.deepcopy(fb); bad["fallback"]["fdv"] = 1
        self.assertTrue(var.check_live(bad))

    def test_the_relay_is_read_with_a_short_timeout_and_never_raises(self):
        self.assertIsNone(var.read_relay_state("http://127.0.0.1:9/none", timeout=1))


if __name__ == "__main__":
    unittest.main()
