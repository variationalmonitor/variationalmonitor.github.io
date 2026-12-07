"""The $VAR page's optional files never hold the site (audit B31): the step that writes var_live.json (and var_launch.json,
var_treasury.json) writes strict JSON that passes its own check, else the file's empty state with a warning. A relay
figure that is NaN (Python's json reads it; it is not JSON) used to pass the check, then made the write raise outside its
guard: var_live.json was not written, the rest of the reports build stopped, and the gate held every page. The gate's own
checks stay as they are: tests/test_rehearsal_not_shipped.py keeps the rehearsal check blocking. No network: the relay's
answer is a stub."""
import contextlib
import copy
import datetime as dt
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


def armed_state():
    state = copy.deepcopy(STATE)
    state["launch"]["public_armed"] = True
    return state


def nan_state():
    """The recorded relay state with one ledger figure NaN, as json.loads gives it."""
    return json.loads(json.dumps(armed_state()).replace('"lg": {', '"lg": {"x": NaN, ', 1))


def trading_state():
    state = armed_state()
    state["first"] = {"trade": "2026-03-31T12:30Z", "launch_price": 5, "launch_price_at": "2026-03-31T12:35:00Z"}
    return state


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
        self.now = dt.datetime.fromtimestamp(STATE["at"] / 1000, tz=dt.timezone.utc)
        arm = mock.patch.object(var, "read_public_arm", return_value=True)
        self.authority = arm.start()
        self.addCleanup(arm.stop)
        patches = [mock.patch.object(br, "SITE_DATA", self.site), mock.patch.object(br, "STORE", self.store),
                   mock.patch.object(br, "utc_now", return_value=self.now)]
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
        doc, said = self.live(armed_state())
        self.assertEqual(strict(self.site / "var_live.json"), doc)
        self.assertEqual(doc["token"]["contract"], STATE["launch"]["token"])
        self.assertEqual(strict(self.store / "var" / "live_fallback.json"), doc)
        self.assertNotIn("::warning", said)

    def test_authorization_uses_the_clock_after_the_relay_answers(self):
        build_started = self.now - dt.timedelta(minutes=3)
        state = armed_state()
        with mock.patch.object(var, "read_relay_state", return_value=state), contextlib.redirect_stdout(io.StringIO()):
            live, _, armed = br.write_var_live(False, build_started, with_authority=True)
        self.assertTrue(armed)
        self.assertEqual(live["token"]["contract"], state["launch"]["token"])

    def test_current_hold_overrides_a_marked_snapshot_and_its_saved_copy(self):
        state = trading_state()
        published, _ = self.live(state)
        self.assertIsNotNone(published["token"])
        self.authority.return_value = False
        with mock.patch.object(var, "read_relay_state", return_value=state), contextlib.redirect_stdout(io.StringIO()):
            current, opening, armed = br.write_var_live(False, self.now, with_authority=True)
        self.assertFalse(armed)
        self.assertIsNone(current["token"])
        self.assertIsNone(opening)
        self.assertIsNone(strict(self.site / "var_live.json")["token"])
        self.assertIsNone(self.live(None, offline=True)[0]["token"])

    def test_a_saved_armed_snapshot_cannot_authorize_publication(self):
        state = trading_state()
        launch, src = state["launch"], state["src"]
        invalid = {
            "absent marker": STATE,
            "held": dict(state, launch=dict(launch, public_armed=False)),
            "text marker": dict(state, launch=dict(launch, public_armed="true")),
            "private rehearsal": dict(state, src=dict(src, role="rehearsal")),
            "old snapshot": dict(state, at=state["at"] - 120000),
            "future snapshot": dict(state, at=state["at"] + 120000),
            "outage": None,
        }
        for label, response in invalid.items():
            with self.subTest(label=label):
                good, _ = self.live(state)
                self.assertEqual(good["fallback"]["first"], state["first"])
                self.assertIsNone(self.live(response)[0]["token"])
                self.assertIsNone(strict(self.site / "var_live.json")["token"])
                self.assertIsNone(self.live(None, offline=True)[0]["token"])

    def test_epoch_reset_no_token_then_repeated_outage_stays_dormant(self):
        state = trading_state()
        first, _ = self.live(state)
        self.assertEqual(first["fallback"]["first"]["launch_price"], 5)
        self.assertEqual(first["fallback"]["epoch"], state["epoch"])
        reset = dict(state, epoch="next-epoch", first=None, lg=None)
        self.assertIsNone(self.live(reset)[0]["token"])
        self.assertIsNone(self.live(dict(reset, launch=dict(reset["launch"], token=None)))[0]["token"])
        for offline in (False, False, True):
            self.assertIsNone(self.live(None, offline)[0]["token"])
            self.assertIsNone(strict(self.site / "var_live.json")["token"])

    def test_each_authoritative_retraction_invalidates_the_store_without_waiting_for_another_snapshot(self):
        for change in ("epoch", "chain", "token", "distributor", "no token", "no ledger"):
            with self.subTest(change=change):
                state = trading_state()
                self.live(state)
                if change == "epoch":
                    state["epoch"] = "new-epoch"
                elif change == "no token":
                    state["launch"]["token"] = None
                elif change == "no ledger":
                    state["lg"] = None
                else:
                    state["launch"][change] = "base" if change == "chain" else "0x" + "a" * 40
                if change not in ("no token", "no ledger"):
                    del state["lg"]       # even without a new ledger, the changed identity is authoritative
                self.assertIsNone(self.live(state)[0]["token"])
                self.assertIsNone(self.live(None, offline=True)[0]["token"])

    def test_same_epoch_opening_correction_is_saved_but_an_outage_cannot_publish_it(self):
        state = trading_state()
        self.live(state)
        state["first"] = None
        corrected, _ = self.live(state)
        self.assertIsNone(corrected["fallback"]["first"])
        self.assertEqual(corrected["fallback"]["lg"], state["lg"])
        self.assertIsNone(self.live(None)[0]["token"])
        self.assertIsNone(self.live(None, offline=True)[0]["token"])

    def test_malformed_response_preserves_known_figures_but_cannot_undo_a_reported_correction(self):
        state = trading_state()
        good, _ = self.live(state)
        self.assertIsNone(self.live({"error": "busy"})[0]["token"])
        self.assertIsNone(self.live({"t": "snap", "epoch": state["epoch"]})[0]["token"])
        self.live(state)  # restore a usable cache for the independently authorized malformed-ledger case
        state["lg"] = dict(state["lg"], bad=float("nan"))
        self.assertEqual(self.live(state)[0], good, "same token and epoch through a temporary source error")
        state["first"] = None
        self.assertIsNone(self.live(state)[0]["token"])
        self.assertIsNone(self.live(None)[0]["token"])

    def test_unbound_cache_waits_for_a_fresh_public_snapshot(self):
        state = trading_state()
        good, _ = self.live(state)
        saved = self.store / "var" / "live_fallback.json"
        old = copy.deepcopy(good)
        del old["fallback"]["epoch"]
        saved.write_text(json.dumps(old), encoding="utf-8")
        self.assertIsNone(self.live(None, offline=True)[0]["token"])
        self.assertEqual(self.live(state)[0], good)
        self.assertIsNone(self.live(None)[0]["token"])
        legacy, _ = self.live(armed_state())
        self.assertNotIn("first", legacy["fallback"], "relay4 keeps its original first-trade semantics")
        self.assertIsNone(self.live(None, offline=True)[0]["token"])

    def test_hourly_relay_and_treasury_publish_the_exact_opening_or_an_unknown_total(self):
        vt = br.var_treasury
        source = trading_state()
        t = int(br.parse_time(source["first"]["trade"]).timestamp())
        path = self.store / "var" / "treasury_state.json"
        st = vt.empty_state(t - 3 * 86400)
        br.write_json(path, dict(vt.apply(st, [], 100, t - 60), head_hash=f"0x{100:064x}"))

        def build_at(head, stamp, rows, source):
            with mock.patch.object(var, "read_relay_state", return_value=source), contextlib.redirect_stdout(io.StringIO()):
                _, launch_at = br.write_var_live(False, self.now, with_opening=True)
            end = vt.Header(head, f"0x{head:064x}", stamp)
            with mock.patch.object(vt, "advisory_header", return_value=end), \
                 mock.patch.object(vt, "inflows", return_value=(rows, end)):
                return vt.build(self.store, None, False, now=stamp, launch_at=launch_at)["treasury"]

        paid = build_at(101, t + 60, [(101, 0, t, 20, "a")], dict(source, lg=None))
        self.assertEqual((paid["since"], paid["since_launch"]), (vt.stamp(t), 20), "opening available before the ledger")
        for day in range(1, 32):          # the reader advances through the quiet blocks, past the 30-day hourly retention
            build_at(101 + day * 4 * 86400, t + day * 86400, [], source)
        head = 101 + 32 * 4 * 86400
        paid = build_at(head, t + 32 * 86400, [(head, 0, t + 32 * 86400, 7, "b")], source)
        self.assertEqual((paid["since"], paid["since_launch"]), (vt.stamp(t), 27))
        with contextlib.redirect_stdout(io.StringIO()):
            fallback, opening = br.write_var_live(True, self.now, with_opening=True)
        self.assertIsNone(fallback["token"])
        self.assertIsNone(opening)
        source["first"] = dict(source["first"], trade=vt.stamp(t - 4 * 86400))
        changed = build_at(head, t + 32 * 86400, [], source)
        self.assertEqual((changed["since"], changed["since_launch"]), (vt.stamp(t - 4 * 86400), None))
        self.assertEqual((changed["today"], changed["inflow_24h"], changed["latest"]), (7, 7, paid["latest"]))
        with mock.patch.object(vt, "advisory_header", side_effect=OSError("offline")):
            with self.assertRaises(OSError):
                vt.build(self.store, None, False, launch_at=br.treasury_opening({}, dict(source, first=None)))
        recovered = vt.build(self.store, None, True)["treasury"]
        self.assertNotIn("since", recovered)
        self.assertEqual(recovered["inflow_24h"], 7)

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
