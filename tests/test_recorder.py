"""ci/recorder.py: readings the recorder holds, brought into a store folder as the collector writes them.

A local HTTP server stands in for the recorder's route (index.json and the bodies); the stats responses are built
here, never fetched. Checked: which readings are written and which are left alone (the collector's boundary rule),
the bytes against what ci/capture.py tick() writes for the same response, the capture log line, rejected and failed
bodies, the pipeline reading the restored file and sealing a day with it, and the commit through ci/datastore.py."""
import calendar
import contextlib
import gzip
import http.server
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from datetime import datetime
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def _load(name, path):
    saved = list(sys.path)
    try:
        spec = importlib.util.spec_from_file_location(name, path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    finally:
        sys.path[:] = saved


rec = _load("recorder_under_test", ROOT / "ci" / "recorder.py")
capture = rec.capture


def _pipeline_store():
    """The pipeline's market store, imported as tests/test_relay_backfill.py does."""
    own = lambda k: k == "sources" or k.startswith("sources.")
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [str(ROOT / "pipeline")] + [p for p in sys.path if Path(p or ".").resolve() != ROOT / "tools"]
    try:
        from market import store
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return store


store = _pipeline_store()


def stats(cum="1000", n=60):
    """A stats response that passes the collector's validate() (at least 50 listings)."""
    listings = [{"ticker": "T%02d-PERP" % i, "name": "T%02d" % i, "contract_type": "perpetual", "volume_24h": "10",
                 "open_interest": {"long_open_interest": "6", "short_open_interest": "4"},
                 "funding": {"last": {"annualized_rate": "0.1095"}}} for i in range(n)]
    return json.dumps({"cumulative_volume": cum, "total_volume_24h": "10", "open_interest": "20", "tvl": "1",
                       "num_markets": n, "listings": listings}).encode()


def meta(key, boundary, body, ended=None):
    t = datetime.strptime(key, "%Y%m%dT%H%MZ")
    return {"key": key, "boundary": boundary, "started": t.strftime("%Y-%m-%dT%H:%M:01.100Z"),
            "ended": ended or t.strftime("%Y-%m-%dT%H:%M:02.300Z"), "status": 200, "bytes": len(body),
            "encoding": None, "checked": "x:404", "expires": "2026-12-31T00:00:00.000Z"}


class Route:
    """The recorder's route on a local server: {path: (status, bytes)}; anything else 404."""

    def __init__(self):
        self.files, self.asked = {}, []
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                path = self.path.split("?")[0]
                owner.asked.append(path)
                status, body = owner.files.get(path, (404, b"Not found"))
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def hold(self, readings):
        """readings: [(metadata, body)]; serves index.json and every body."""
        self.files["/recorder/index.json"] = (200, json.dumps({"format": 1, "readings": [m for m, _ in readings]}).encode())
        for m, body in readings:
            if body is not None:
                self.files["/recorder/" + m["key"]] = (200, body)

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def put(folder, rel, data):
    path = os.path.join(folder, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(data)


def once(fetch):
    return lambda url: fetch(url, tries=1)


class Restore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = os.path.join(self.tmp.name, "store")
        os.makedirs(self.store)
        self.route = Route()
        self.out = io.StringIO()

    def tearDown(self):
        self.route.close()
        self.tmp.cleanup()

    def restore(self, **kw):
        with contextlib.redirect_stdout(self.out):
            return rec.restore(self.store, self.route.url, fetcher=once(rec.store_copy.fetch),
                               now=datetime(2026, 12, 3, 9, 0, 0), **kw)

    def snapshots(self):
        return sorted(os.listdir(os.path.join(self.store, "snapshots")))

    def test_only_boundaries_the_store_lacks_are_written_under_the_recorder_s_true_minute(self):
        a, b, c = stats("1000"), stats("1010"), stats("1020")
        put(self.store, "snapshots/20261201T1030Z.json.gz", b"collector")      # 10:30 taken on time
        put(self.store, "snapshots/20261201T1101Z.json.gz", b"collector")      # 11:00 taken a minute late
        self.route.hold([(meta("20261201T1004Z", "2026-12-01T10:00:00.000Z", a), a),
                         (meta("20261201T1034Z", "2026-12-01T10:30:00.000Z", b), b),
                         (meta("20261201T1104Z", "2026-12-01T11:00:00.000Z", c), c)])
        result = self.restore()
        self.assertEqual((result["written"], result["kept"], result["rejected"], result["failed"]),
                         (["20261201T1004Z"], 2, [], []))
        self.assertEqual(self.snapshots(), ["20261201T1004Z.json.gz", "20261201T1030Z.json.gz", "20261201T1101Z.json.gz"])
        with gzip.open(os.path.join(self.store, "snapshots", "20261201T1004Z.json.gz"), "rb") as fh:
            self.assertEqual(fh.read(), a)
        # bodies are fetched only for what is written; the store's own snapshots are untouched
        self.assertEqual(self.route.asked, ["/recorder/index.json", "/recorder/20261201T1004Z"])
        with open(os.path.join(self.store, "snapshots", "20261201T1030Z.json.gz"), "rb") as fh:
            self.assertEqual(fh.read(), b"collector")
        log = self.out.getvalue()
        self.assertIn("20261201T1034Z: left alone, the store has 20261201T1030Z for this boundary", log)
        self.assertIn("20261201T1104Z: left alone, the store has 20261201T1101Z for this boundary", log)
        # one capture log line, the collector's shape, marked as the recorder's and timed when the response ended
        with open(os.path.join(self.store, "capture", "2026-12-01.log")) as fh:
            lines = [json.loads(line) for line in fh]
        self.assertEqual(len(lines), 1)
        line = lines[0]
        self.assertEqual((line["t"], line["stamp"], line["ok"], line["source"], line["listings"], line["markets"]),
                         ("2026-12-01T10:04:02Z", "20261201T1004Z", True, "recorder", 60, 60))
        self.assertEqual((line["boundary"], line["fetch_started"], line["restored_at"]),
                         ("2026-12-01T10:00:00.000Z", "2026-12-01T10:04:01.100Z", "2026-12-03T09:00:00Z"))
        self.assertEqual(line["bytes"], os.path.getsize(os.path.join(self.store, "snapshots", "20261201T1004Z.json.gz")))
        # a second run finds every boundary held and writes nothing
        again = self.restore()
        self.assertEqual((again["written"], again["kept"]), ([], 3))

    def test_two_readings_for_one_boundary_write_one_snapshot(self):
        a, b = stats("1000"), stats("1001")
        self.route.hold([(meta("20261201T1004Z", "2026-12-01T10:00:00.000Z", a), a),
                         (meta("20261201T1005Z", "2026-12-01T10:00:00.000Z", b), b)])
        result = self.restore()
        self.assertEqual((result["written"], result["kept"]), (["20261201T1004Z"], 1))
        self.assertEqual(self.snapshots(), ["20261201T1004Z.json.gz"])

    def test_the_file_is_byte_for_byte_what_the_collector_s_tick_writes_for_the_same_response(self):
        body = stats("2000")
        self.route.hold([(meta("20261201T1004Z", "2026-12-01T10:00:00.000Z", body), body)])
        self.route.files["/stats"] = (200, body)      # the same response, served to the collector's curl
        self.restore()
        collector = os.path.join(self.tmp.name, "collector")
        with mock.patch.object(capture, "utcnow", return_value=datetime(2026, 12, 1, 10, 4, 2)), \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertTrue(capture.tick(collector, url=self.route.url + "/stats", push=False, skip_hl=True))
        name = "snapshots/20261201T1004Z.json.gz"
        with open(os.path.join(collector, name), "rb") as fh, open(os.path.join(self.store, name), "rb") as mine:
            self.assertEqual(mine.read(), fh.read())

    def test_a_body_the_collector_would_drop_is_reported_and_not_written(self):
        bad = b'{"listings": []}'
        self.route.hold([(meta("20261201T1004Z", "2026-12-01T10:00:00.000Z", bad), bad)])
        result = self.restore()
        self.assertEqual((result["written"], len(result["rejected"]), result["failed"]), ([], 1, []))
        self.assertIn("listings missing or fewer than 50", result["rejected"][0])
        self.assertFalse(os.path.exists(os.path.join(self.store, "snapshots")))
        self.assertIn("::warning title=Recorder::20261201T1004Z not restored", self.out.getvalue())

    def test_a_body_that_cannot_be_had_or_is_cut_short_fails_and_the_others_still_go_in(self):
        a, b = stats("1000"), stats("1010")
        cut = meta("20261201T1034Z", "2026-12-01T10:30:00.000Z", b)
        self.route.hold([(meta("20261201T0934Z", "2026-12-01T09:30:00.000Z", a), None),     # listed, not served
                         (cut, b[:-10]),
                         (meta("20261201T1104Z", "2026-12-01T11:00:00.000Z", a), a)])
        result = self.restore()
        self.assertEqual(result["written"], ["20261201T1104Z"])
        self.assertEqual(len(result["failed"]), 2)
        self.assertIn("20261201T0934Z: ", result["failed"][0])
        self.assertIn("HTTP 404", result["failed"][0])
        self.assertIn("the list says %d" % len(b), result["failed"][1])
        self.assertEqual(self.snapshots(), ["20261201T1104Z.json.gz"])

    def test_a_gzip_body_the_runtime_did_not_decode_is_decoded_as_curl_would(self):
        body = stats("3000")
        packed = gzip.compress(body)
        self.route.hold([(meta("20261201T1004Z", "2026-12-01T10:00:00.000Z", packed), packed)])
        self.assertEqual(self.restore()["written"], ["20261201T1004Z"])
        with gzip.open(os.path.join(self.store, "snapshots", "20261201T1004Z.json.gz"), "rb") as fh:
            self.assertEqual(fh.read(), body)

    def test_dry_run_writes_nothing(self):
        a = stats()
        self.route.hold([(meta("20261201T1004Z", "2026-12-01T10:00:00.000Z", a), a)])
        self.assertEqual(self.restore(dry_run=True)["written"], ["20261201T1004Z"])
        self.assertEqual(os.listdir(self.store), [])

    def test_no_list_raises(self):
        with self.assertRaises(RuntimeError):
            self.restore()
        self.route.files["/recorder/index.json"] = (200, b'{"readings": "nope"}')
        with self.assertRaisesRegex(RuntimeError, "not the recorder's list"):
            self.restore()


class Plan(unittest.TestCase):
    def test_what_is_left_alone(self):
        b = "2026-12-01T10:00:00.000Z"
        self.assertEqual(rec.plan({"key": "20261201T1004Z", "boundary": b}, []), (calendar.timegm((2026, 12, 1, 10, 0, 0)), None))
        self.assertEqual(rec.plan({"key": "../x", "boundary": b}, [])[1], "not a reading's key")
        self.assertEqual(rec.plan({"key": "20261201T1004Z", "boundary": "2026-12-01T10:04:00Z"}, [])[1],
                         "no :00 or :30 boundary in its metadata")
        self.assertEqual(rec.plan({"key": "20261201T1004Z"}, [])[1], "no :00 or :30 boundary in its metadata")
        self.assertEqual(rec.plan({"key": "20261201T1034Z", "boundary": b}, [])[1], "taken outside its boundary's half hour")
        self.assertEqual(rec.plan({"key": "20261201T0959Z", "boundary": b}, [])[1], "taken outside its boundary's half hour")
        self.assertEqual(rec.plan({"key": "20261201T1004Z", "boundary": b}, ["20261201T1029Z.json.gz"])[1],
                         "the store has 20261201T1029Z for this boundary")


class Pipeline(unittest.TestCase):
    """The restored file as the market builder reads it, and the day it closes when the 00:00 reading was lost."""

    def refs(self, folder):
        with mock.patch.object(store, "SNAPSHOT_DIRS", [folder]), mock.patch.object(store, "LEGACY_FILES", []):
            return store.list_refs()

    def seal(self, days, refs):
        rows = {r.key: {"t": r.key, "cumulative_volume": r.load()["platform"]["cumulative_volume"], "volume_24h": "10",
                        "dual_sided_oi": "20", "dup": False} for r in refs}

        class Classifier:
            def get(self, ticker, typ, name):
                return ("crypto_majors", "crypto", None)
        with mock.patch.object(store, "DAYS_DIR", days), mock.patch.object(store, "load_platform", return_value=rows):
            return store.seal(refs, Classifier(), {}, [], log=lambda *_: None)

    def test_a_late_midnight_reading_seals_its_day_exactly_at_its_true_minute(self):
        with tempfile.TemporaryDirectory() as tmp:
            st, days = os.path.join(tmp, "store"), os.path.join(tmp, "days")
            snaps = os.path.join(st, "snapshots")
            for stamp, cum in (("20261130T0000Z", "1000"), ("20261130T2330Z", "1090"), ("20261201T0030Z", "1110")):
                rec.write_snapshot(st, stamp, stats(cum))
            # the 00:00 reading of 1 Dec was lost by the collector: the day closes approximately, at 00:30
            self.assertIn("2026-11-30", self.seal(days, self.refs(snaps)))
            with open(os.path.join(days, "2026-11-30.json")) as fh:
                day = json.load(fh)
            self.assertEqual((day["approx"], day["boundary"], day["platform"]["vol_method"]),
                             (True, "2026-12-01T00:30:00Z", None))
            # the recorder took it at 00:04; restored, the day is sealed again, exact, from that minute
            body = stats("1100")
            route = Route()
            try:
                route.hold([(meta("20261201T0004Z", "2026-12-01T00:00:00.000Z", body), body)])
                with contextlib.redirect_stdout(io.StringIO()):
                    rec.restore(st, route.url, fetcher=once(rec.store_copy.fetch))
            finally:
                route.close()
            refs = self.refs(snaps)
            late = [r for r in refs if r.key == "2026-12-01T00:04:00Z"]
            self.assertEqual(len(late), 1)
            self.assertEqual(late[0].load()["platform"]["cumulative_volume"], "1100")
            self.assertIn("2026-11-30", self.seal(days, refs))
            with open(os.path.join(days, "2026-11-30.json")) as fh:
                day = json.load(fh)
            self.assertEqual((day["approx"], day["boundary"], day["offset_minutes"]), (False, "2026-12-01T00:04:00Z", 4.0))
            self.assertEqual((day["platform"]["vol_method"], day["platform"]["volume_utc_day"]), ("cumulative_diff", "100"))


class Commit(unittest.TestCase):
    """restore --commit: what was written reaches the data branch through ci/datastore.py commit_push."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        empty = os.path.join(self.tmp.name, "gitconfig")
        open(empty, "w").close()
        env = mock.patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": empty, "GIT_CONFIG_NOSYSTEM": "1",
                                           "GIT_TERMINAL_PROMPT": "0"})
        env.start()
        self.addCleanup(env.stop)
        self.addCleanup(self.tmp.cleanup)
        self.remote = os.path.join(self.tmp.name, "remote.git")
        subprocess.run(["git", "init", "-q", "--bare", "-b", "data", self.remote], check=True)
        seed = os.path.join(self.tmp.name, "seed")
        subprocess.run(["git", "init", "-q", "-b", "data", seed], check=True)
        put(seed, "snapshots/20261201T0930Z.json.gz", gzip.compress(b"0930"))
        put(seed, "capture/2026-12-01.log", b'{"t":"2026-12-01T09:30:01Z"}\n')
        for cmd in (["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "seed"],
                    ["push", "-q", "file://" + self.remote, "data"]):
            subprocess.run(["git", "-C", seed] + cmd, check=True)
        self.store = os.path.join(self.tmp.name, "store")
        subprocess.run(["git", "clone", "-q", "--depth", "1", "--branch", "data", "file://" + self.remote, self.store],
                       check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.route = Route()
        self.addCleanup(self.route.close)

    def remote_file(self, rel):
        return subprocess.run(["git", "-C", self.remote, "show", "data:" + rel], check=True, stdout=subprocess.PIPE).stdout

    def main(self, *args):
        out = io.StringIO()
        with mock.patch.object(sys, "argv", ["recorder.py"] + list(args)), contextlib.redirect_stdout(out):
            return rec.main(), out.getvalue()

    def test_restore_commit_pushes_the_snapshot_and_its_log_line(self):
        body = stats("1000")
        self.route.hold([(meta("20261201T1004Z", "2026-12-01T10:00:00.000Z", body), body),
                         (meta("20261201T0934Z", "2026-12-01T09:30:00.000Z", body), body)])
        code, out = self.main("restore", "--store", self.store, "--url", self.route.url, "--commit")
        self.assertEqual(code, 0, out)
        self.assertIn("written 1, left alone 1, rejected 0, failed 0", out)
        self.assertEqual(gzip.decompress(self.remote_file("snapshots/20261201T1004Z.json.gz")), body)
        log = self.remote_file("capture/2026-12-01.log").decode().splitlines()
        self.assertEqual(log[0], '{"t":"2026-12-01T09:30:01Z"}')
        self.assertEqual(json.loads(log[1])["source"], "recorder")
        message = subprocess.run(["git", "-C", self.remote, "log", "-1", "--format=%s", "data"], check=True,
                                 stdout=subprocess.PIPE, universal_newlines=True).stdout.strip()
        self.assertEqual(message, "restore 1 recorded reading: 20261201T1004Z")
        # nothing new: no commit
        code, out = self.main("restore", "--store", self.store, "--url", self.route.url, "--commit")
        self.assertEqual(code, 0, out)
        self.assertIn("written 0, left alone 2", out)

    def test_list_marks_what_the_store_lacks(self):
        body = stats()
        self.route.hold([(meta("20261201T1004Z", "2026-12-01T10:00:00.000Z", body), body),
                         (meta("20261201T0934Z", "2026-12-01T09:30:00.000Z", body), body)])
        code, out = self.main("list", "--url", self.route.url, "--store", self.store)
        self.assertEqual(code, 0)
        self.assertIn("20261201T0934Z  boundary 2026-12-01T09:30:00.000Z", out)
        self.assertIn("left alone: the store has 20261201T0930Z for this boundary", out)
        self.assertIn("20261201T1004Z  boundary 2026-12-01T10:00:00.000Z", out)
        self.assertIn("MISSING from the store", out)
        self.assertIn("2 readings held", out)

    def test_a_list_that_cannot_be_had_exits_1(self):
        with mock.patch.object(rec.store_copy.time, "sleep"):
            code, out = self.main("restore", "--store", self.store, "--url", self.route.url, "--commit")
        self.assertEqual(code, 1)
        self.assertIn("FAILED: ", out)


if __name__ == "__main__":
    unittest.main()
