"""The $VAR page's optional files never hold the site (audit B31): the step that writes var_live.json (and var_launch.json,
var_treasury.json) writes strict JSON that passes its own check, else the file's empty state with a warning. A relay
figure that is NaN (Python's json reads it; it is not JSON) used to pass the check, then made the write raise outside its
guard: var_live.json was not written, the rest of the reports build stopped, and the gate held every page. The gate's own
checks stay as they are: tests/test_rehearsal_not_shipped.py keeps the rehearsal check blocking. No network: the relay's
answer is a stub."""
import contextlib
import copy
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def _build_reports():
    own = lambda k: k in ("reports", "sources", "supplied", "build_reports") or k.startswith(("reports.", "sources.", "supplied."))
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [str(ROOT / "pipeline")] + [p for p in sys.path if Path(p or ".").resolve() != ROOT / "tools"]
    try:
        import build_reports
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return build_reports


br = _build_reports()
var = br.var
STATE = json.load(open(ROOT / "tests" / "fixtures" / "relay_state.json"))


def nan_state():
    """The recorded relay state with one ledger figure NaN, as json.loads gives it."""
    return json.loads(json.dumps(STATE).replace('"lg": {', '"lg": {"x": NaN, ', 1))


def strict(path):
    def refuse(token):
        raise ValueError(token)
    with open(path, encoding="utf-8") as fh:
        return json.load(fh, parse_constant=refuse)


class Optional(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.site, self.store = Path(self.tmp.name) / "site", Path(self.tmp.name) / "store"
        self.site.mkdir()
        self.store.mkdir()
        self.now = br.utc_now()
        patches = [mock.patch.object(br, "SITE_DATA", self.site), mock.patch.object(br, "STORE", self.store)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def live(self, state, offline=False):
        out = io.StringIO()
        with mock.patch.object(var, "read_relay_state", return_value=state), contextlib.redirect_stdout(out):
            doc = br.write_var_live(offline, self.now)
        return doc, out.getvalue()

    def test_a_nan_figure_from_the_relay_writes_the_pre_launch_file_and_warns(self):
        self.assertEqual(var.check_live(var.fallback_from_state(nan_state())), [], "the contract check alone lets it through")
        doc, said = self.live(nan_state())
        self.assertEqual(strict(self.site / "var_live.json"), {"as_of": var.iso_z(self.now), "token": None})
        self.assertEqual(doc["token"], None)
        self.assertIn("::warning", said)
        self.assertFalse((self.store / "var" / "live_fallback.json").exists(), "a figure that is not JSON is never saved")

    def test_a_saved_fallback_that_is_not_json_is_not_used(self):
        saved = self.store / "var" / "live_fallback.json"
        saved.parent.mkdir(parents=True)
        fb = var.fallback_from_state(nan_state())
        saved.write_text(json.dumps(fb), encoding="utf-8")         # NaN written as Python writes it
        self.live(None)
        self.assertEqual(strict(self.site / "var_live.json")["token"], None)

    def test_the_relay_s_good_figures_are_written_and_saved(self):
        doc, said = self.live(copy.deepcopy(STATE))
        self.assertEqual(strict(self.site / "var_live.json"), doc)
        self.assertEqual(doc["token"]["contract"], STATE["launch"]["token"])
        self.assertEqual(strict(self.store / "var" / "live_fallback.json"), doc)
        self.assertNotIn("::warning", said)

    def test_a_malformed_file_left_by_an_earlier_build_is_replaced(self):
        (self.site / "var_live.json").write_text('{"as_of": "x", "tok', encoding="utf-8")
        self.live(None, offline=True)
        self.assertEqual(strict(self.site / "var_live.json")["token"], None)

    def test_each_optional_file_falls_back_to_its_empty_state(self):
        for name, doc, empty, check in (("var_launch", {"at": float("nan")}, {}, var.check_launch),
                                        ("var_launch", {"at": "soon"}, {}, var.check_launch),
                                        ("var_treasury", {"treasury": {"x": float("inf")}}, {}, lambda d: []),
                                        ("var_live", {"as_of": "2026-12-05T10:00Z", "token": None, "x": object()},
                                         {"as_of": "2026-12-05T10:00Z", "token": None}, var.check_live)):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                written = br.write_optional(name, doc, empty, check)
            self.assertEqual((written, strict(self.site / (name + ".json"))), (empty, empty), name)
            self.assertIn("::warning title=%s::" % name, out.getvalue())


if __name__ == "__main__":
    unittest.main()
