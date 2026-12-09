"""ci/recorder.py: readings the recorder holds, brought into a store folder as the collector writes them.

The KV namespace is stood in for three ways: an in-memory source (the restore's logic), a local HTTP server that
answers like Cloudflare's API (path a, with a token), and a stubbed wrangler (path b). The stats responses are built
here, never fetched. Checked: which readings are written and which are left alone (the collector's boundary rule), the
bytes against what ci/capture.py tick() writes for the same response, the capture log line, rejected and failed
bodies, the pipeline reading the restored file and sealing a day with it, the commit through ci/datastore.py, the
choice of path, a token without KV permission, and that the account id is never printed."""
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
import calendar

ROOT = Path(__file__).resolve().parents[1]
ACCOUNT = "a1b2c3d4e5f60718293a4b5c6d7e8f90"        # a made-up account id: it must never be printed
NAMESPACE = "0123456789abcdef0123456789abcdef"     # a made-up namespace id
TOKEN = "test-token"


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
    """The metadata the Worker writes with a reading."""
    t = datetime.strptime(key, "%Y%m%dT%H%MZ")
    return {"boundary": boundary, "started": t.strftime("%Y-%m-%dT%H:%M:01.100Z"),
            "ended": ended or t.strftime("%Y-%m-%dT%H:%M:02.300Z"), "status": 200, "bytes": len(body),
            "encoding": None, "checked": "x:404"}


class MemoryKV:
    """The namespace as restore sees it: list() and get(key)."""
    via = "memory"

    def __init__(self, entries=()):
        self.values, self.metadata, self.asked = {}, {}, []
        for key, md, body in entries:
            self.metadata[key] = md
            if body is not None:
                self.values[key] = body

    def list(self):
        return [rec.reading(k, 1798000000, self.metadata[k]) for k in sorted(self.metadata)]

    def get(self, key):
        self.asked.append(key)
        if key not in self.values:
            raise RuntimeError("value %s is not there" % key)
        return self.values[key]


def put(folder, rel, data):
    path = os.path.join(folder, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(data)


class Restore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = os.path.join(self.tmp.name, "store")
        os.makedirs(self.store)
        self.out = io.StringIO()

    def tearDown(self):
        self.tmp.cleanup()

    def restore(self, kv, **kw):
        with contextlib.redirect_stdout(self.out):
            return rec.restore(self.store, kv, now=datetime(2026, 12, 3, 9, 0, 0), **kw)

    def snapshots(self):
        return sorted(os.listdir(os.path.join(self.store, "snapshots")))

    def test_only_boundaries_the_store_lacks_are_written_under_the_recorder_s_true_minute(self):
        a, b, c = stats("1000"), stats("1010"), stats("1020")
        put(self.store, "snapshots/20261201T1030Z.json.gz", b"collector")      # 10:30 taken on time
        put(self.store, "snapshots/20261201T1101Z.json.gz", b"collector")      # 11:00 taken a minute late
        kv = MemoryKV([("20261201T1006Z", meta("20261201T1006Z", "2026-12-01T10:00:00.000Z", a), a),
                       ("20261201T1036Z", meta("20261201T1036Z", "2026-12-01T10:30:00.000Z", b), b),
                       ("20261201T1106Z", meta("20261201T1106Z", "2026-12-01T11:00:00.000Z", c), c),
                       ("probe-result", None, b'{"status": 200}')])
        result = self.restore(kv)
        self.assertEqual((result["written"], result["kept"], result["rejected"], result["failed"]),
                         (["20261201T1006Z"], 2, [], []))
        self.assertEqual(self.snapshots(), ["20261201T1006Z.json.gz", "20261201T1030Z.json.gz", "20261201T1101Z.json.gz"])
        with gzip.open(os.path.join(self.store, "snapshots", "20261201T1006Z.json.gz"), "rb") as fh:
            self.assertEqual(fh.read(), a)
        # bodies are read only for what is written; the probe's key is not a reading; the store's own files stay
        self.assertEqual(kv.asked, ["20261201T1006Z"])
        with open(os.path.join(self.store, "snapshots", "20261201T1030Z.json.gz"), "rb") as fh:
            self.assertEqual(fh.read(), b"collector")
        log = self.out.getvalue()
        self.assertIn("20261201T1036Z: left alone, the store has 20261201T1030Z for this boundary", log)
        self.assertIn("20261201T1106Z: left alone, the store has 20261201T1101Z for this boundary", log)
        # one capture log line, the collector's shape, marked as the recorder's and timed when the response ended
        with open(os.path.join(self.store, "capture", "2026-12-01.log")) as fh:
            lines = [json.loads(line) for line in fh]
        self.assertEqual(len(lines), 1)
        line = lines[0]
        self.assertEqual((line["t"], line["stamp"], line["ok"], line["source"], line["listings"], line["markets"]),
                         ("2026-12-01T10:06:02Z", "20261201T1006Z", True, "recorder", 60, 60))
        self.assertEqual((line["boundary"], line["fetch_started"], line["restored_at"]),
                         ("2026-12-01T10:00:00.000Z", "2026-12-01T10:06:01.100Z", "2026-12-03T09:00:00Z"))
        self.assertEqual(line["bytes"], os.path.getsize(os.path.join(self.store, "snapshots", "20261201T1006Z.json.gz")))
        # a second run finds every boundary held and writes nothing
        again = self.restore(kv)
        self.assertEqual((again["written"], again["kept"]), ([], 3))

    def test_two_readings_for_one_boundary_write_one_snapshot(self):
        a, b = stats("1000"), stats("1001")
        kv = MemoryKV([("20261201T1006Z", meta("20261201T1006Z", "2026-12-01T10:00:00.000Z", a), a),
                       ("20261201T1007Z", meta("20261201T1007Z", "2026-12-01T10:00:00.000Z", b), b)])
        result = self.restore(kv)
        self.assertEqual((result["written"], result["kept"]), (["20261201T1006Z"], 1))
        self.assertEqual(self.snapshots(), ["20261201T1006Z.json.gz"])

    def test_the_file_is_byte_for_byte_what_the_collector_s_tick_writes_for_the_same_response(self):
        body = stats("2000")
        self.restore(MemoryKV([("20261201T1006Z", meta("20261201T1006Z", "2026-12-01T10:00:00.000Z", body), body)]))

        class Stats(http.server.BaseHTTPRequestHandler):      # the same response, served to the collector's curl
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass
        httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Stats)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        collector = os.path.join(self.tmp.name, "collector")
        try:
            with mock.patch.object(capture, "utcnow", return_value=datetime(2026, 12, 1, 10, 6, 2)), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertTrue(capture.tick(collector, url="http://127.0.0.1:%d/stats" % httpd.server_address[1],
                                             push=False, skip_hl=True))
        finally:
            httpd.shutdown()
            httpd.server_close()
        name = "snapshots/20261201T1006Z.json.gz"
        with open(os.path.join(collector, name), "rb") as fh, open(os.path.join(self.store, name), "rb") as mine:
            self.assertEqual(mine.read(), fh.read())

    def test_a_body_the_collector_would_drop_is_reported_and_not_written(self):
        bad = b'{"listings": []}'
        result = self.restore(MemoryKV([("20261201T1006Z", meta("20261201T1006Z", "2026-12-01T10:00:00.000Z", bad), bad)]))
        self.assertEqual((result["written"], len(result["rejected"]), result["failed"]), ([], 1, []))
        self.assertIn("listings missing or fewer than 50", result["rejected"][0])
        self.assertFalse(os.path.exists(os.path.join(self.store, "snapshots")))
        self.assertIn("::warning title=Recorder::20261201T1006Z not restored", self.out.getvalue())

    def test_a_body_that_cannot_be_had_or_is_cut_short_fails_and_the_others_still_go_in(self):
        a, b = stats("1000"), stats("1010")
        kv = MemoryKV([("20261201T0936Z", meta("20261201T0936Z", "2026-12-01T09:30:00.000Z", a), None),  # listed, no value
                       ("20261201T1036Z", meta("20261201T1036Z", "2026-12-01T10:30:00.000Z", b), b[:-10]),
                       ("20261201T1106Z", meta("20261201T1106Z", "2026-12-01T11:00:00.000Z", a), a)])
        result = self.restore(kv)
        self.assertEqual(result["written"], ["20261201T1106Z"])
        self.assertEqual(len(result["failed"]), 2)
        self.assertIn("20261201T0936Z: value 20261201T0936Z is not there", result["failed"][0])
        self.assertIn("the list says %d" % len(b), result["failed"][1])
        self.assertEqual(self.snapshots(), ["20261201T1106Z.json.gz"])

    def test_a_gzip_body_the_runtime_did_not_decode_is_decoded_as_curl_would(self):
        body = stats("3000")
        packed = gzip.compress(body)
        kv = MemoryKV([("20261201T1006Z", meta("20261201T1006Z", "2026-12-01T10:00:00.000Z", packed), packed)])
        self.assertEqual(self.restore(kv)["written"], ["20261201T1006Z"])
        with gzip.open(os.path.join(self.store, "snapshots", "20261201T1006Z.json.gz"), "rb") as fh:
            self.assertEqual(fh.read(), body)

    def test_dry_run_validates_only_the_needed_body_without_writing(self):
        body = gzip.compress(stats())
        boundary = "2026-12-01T10:00:00.000Z"
        put(self.store, "snapshots/20261201T0930Z.json.gz", b"collector")
        kv = MemoryKV([("20261201T0936Z", meta("20261201T0936Z", "2026-12-01T09:30:00.000Z", body), None),
                       ("20261201T1006Z", meta("20261201T1006Z", boundary, body), body),
                       ("20261201T1007Z", meta("20261201T1007Z", boundary, body), None)])
        result = self.restore(kv, dry_run=True, verify_sample=True)
        self.assertEqual((result["written"], result["kept"], result["sampled"]), (["20261201T1006Z"], 2, 0))
        self.assertEqual(kv.asked, ["20261201T1006Z"])
        self.assertEqual(os.listdir(self.store), ["snapshots"])
        self.assertEqual(self.snapshots(), ["20261201T0930Z.json.gz"])

    def test_matching_archive_dry_run_samples_one_retained_body(self):
        body = stats()
        put(self.store, "snapshots/20261201T1000Z.json.gz", b"collector")
        key = "20261201T1006Z"
        kv = MemoryKV([(key, meta(key, "2026-12-01T10:00:00.000Z", body), body)])
        result = self.restore(kv, dry_run=True, verify_sample=True)
        self.assertEqual((result["written"], result["kept"], result["sampled"]), ([], 1, 1))
        self.assertEqual(kv.asked, [key])
        self.assertEqual(self.snapshots(), ["20261201T1000Z.json.gz"])


class Plan(unittest.TestCase):
    def test_what_is_left_alone(self):
        b = "2026-12-01T10:00:00.000Z"
        self.assertEqual(rec.plan({"key": "20261201T1006Z", "boundary": b}, []), (calendar.timegm((2026, 12, 1, 10, 0, 0)), None))
        self.assertEqual(rec.plan({"key": "../x", "boundary": b}, [])[1], "not a reading's key")
        self.assertEqual(rec.plan({"key": "20261201T1006Z", "boundary": "2026-12-01T10:06:00Z"}, [])[1],
                         "no :00 or :30 boundary in its metadata")
        self.assertEqual(rec.plan({"key": "20261201T1006Z"}, [])[1], "no :00 or :30 boundary in its metadata")
        self.assertEqual(rec.plan({"key": "20261201T1036Z", "boundary": b}, [])[1], "taken outside its boundary's half hour")
        self.assertEqual(rec.plan({"key": "20261201T0959Z", "boundary": b}, [])[1], "taken outside its boundary's half hour")
        self.assertEqual(rec.plan({"key": "20261201T1006Z", "boundary": b}, ["20261201T1029Z.json.gz"])[1],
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
            # the recorder took it at 00:06; restored, the day is sealed again, exact, from that minute
            body = stats("1100")
            with contextlib.redirect_stdout(io.StringIO()):
                rec.restore(st, MemoryKV([("20261201T0006Z", meta("20261201T0006Z", "2026-12-01T00:00:00.000Z", body), body)]))
            refs = self.refs(snaps)
            late = [r for r in refs if r.key == "2026-12-01T00:06:00Z"]
            self.assertEqual(len(late), 1)
            self.assertEqual(late[0].load()["platform"]["cumulative_volume"], "1100")
            self.assertIn("2026-11-30", self.seal(days, refs))
            with open(os.path.join(days, "2026-11-30.json")) as fh:
                day = json.load(fh)
            self.assertEqual((day["approx"], day["boundary"], day["offset_minutes"]), (False, "2026-12-01T00:06:00Z", 6.0))
            self.assertEqual((day["platform"]["vol_method"], day["platform"]["volume_utc_day"]), ("cumulative_diff", "100"))


# ---- path (a): Cloudflare's API

class FakeCloudflare:
    """Answers like the KV endpoints of Cloudflare's API: keys (pages of two, with a cursor) and values."""

    def __init__(self, entries, refuse=None, empty_first=False):
        self.entries, self.refuse, self.asked, self.empty_first = dict(entries), refuse, [], empty_first
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                owner.asked.append((self.path, self.headers.get("Authorization")))
                prefix = "/client/v4/accounts/%s/storage/kv/namespaces/%s" % (ACCOUNT, NAMESPACE)
                if owner.refuse:
                    status, errors = owner.refuse
                    return self.answer(status, json.dumps({"success": False, "errors": errors}).encode())
                if self.headers.get("Authorization") != "Bearer " + TOKEN or not self.path.startswith(prefix):
                    return self.answer(404, b'{"success": false, "errors": [{"code": 10013, "message": "not found"}]}')
                rest = self.path[len(prefix):]
                if rest.startswith("/keys?"):
                    query = dict(p.split("=", 1) for p in rest.split("?", 1)[1].split("&"))
                    names = sorted(owner.entries)
                    if owner.empty_first and "cursor" not in query:      # an empty page with more to come
                        return self.answer(200, json.dumps({"success": True, "result": [],
                                                            "result_info": {"count": 0, "cursor": "0"}}).encode())
                    start = int(query.get("cursor") or 0)
                    page = names[start:start + 2]
                    more = start + 2 < len(names)
                    doc = {"success": True, "errors": [], "result": [
                        {"name": n, "expiration": 1798000000, **({"metadata": owner.entries[n][0]} if owner.entries[n][0] else {})}
                        for n in page], "result_info": {"count": len(page), "cursor": str(start + 2) if more else ""}}
                    return self.answer(200, json.dumps(doc).encode())
                if rest.startswith("/values/"):
                    key = rest[len("/values/"):]
                    if key in owner.entries:
                        return self.answer(200, owner.entries[key][1])
                return self.answer(404, b'{"success": false, "errors": [{"code": 10009, "message": "key not found"}]}')

            def answer(self, status, body):
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = "http://127.0.0.1:%d/client/v4" % self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def kv(self):
        return rec.RestKV(TOKEN, ACCOUNT, NAMESPACE, base=self.base, tries=1)

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class RestPath(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = os.path.join(self.tmp.name, "store")
        os.makedirs(self.store)

    def serve(self, entries, refuse=None, empty_first=False):
        cf = FakeCloudflare(entries, refuse, empty_first)
        self.addCleanup(cf.close)
        return cf

    def test_lists_every_page_reads_values_and_restores(self):
        a, b = stats("1000"), stats("1010")
        entries = {"20261201T0936Z": (meta("20261201T0936Z", "2026-12-01T09:30:00.000Z", a), a),
                   "20261201T1006Z": (meta("20261201T1006Z", "2026-12-01T10:00:00.000Z", b), b),
                   "probe": (None, b"1"), "probe-result": (None, b'{"status": 200}')}
        cf = self.serve(entries)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            result = rec.restore(self.store, cf.kv())
        self.assertEqual(result["written"], ["20261201T0936Z", "20261201T1006Z"])
        self.assertIn("read through Cloudflare's API", out.getvalue())
        paths = [p for p, _ in cf.asked]
        self.assertEqual(sum(1 for p in paths if "/keys?" in p), 2, "two pages of keys")
        self.assertTrue(all(auth == "Bearer " + TOKEN for _, auth in cf.asked))
        self.assertNotIn(ACCOUNT, out.getvalue())

    def test_an_empty_page_with_a_cursor_is_not_the_end(self):
        a = stats()
        cf = self.serve({"20261201T1006Z": (meta("20261201T1006Z", "2026-12-01T10:00:00.000Z", a), a)}, empty_first=True)
        self.assertEqual([r["key"] for r in cf.kv().list()], ["20261201T1006Z"])

    def test_a_token_without_kv_permission_fails_with_one_plain_line(self):
        for refuse in ((403, [{"code": 10000, "message": "Authentication error"}]),
                       (400, [{"code": 10000, "message": "Authentication error"}])):
            cf = self.serve({}, refuse=refuse)
            with self.assertRaises(RuntimeError) as ctx:
                cf.kv().list()
            self.assertEqual(str(ctx.exception), rec.NO_PERMISSION)
            self.assertIn('"Workers KV Storage: Read"', str(ctx.exception))

    def test_other_refusals_say_what_happened_and_never_the_account_id(self):
        cf = self.serve({}, refuse=(401, [{"code": 1000, "message": "Invalid API Token"}]))
        with self.assertRaisesRegex(RuntimeError, r"refused CLOUDFLARE_API_TOKEN \(HTTP 401\)"):
            cf.kv().list()
        cf = self.serve({})
        bad = rec.RestKV(TOKEN, ACCOUNT, "f" * 32, base=cf.base, tries=1)
        with self.assertRaises(RuntimeError) as ctx:
            bad.list()
        self.assertIn("HTTP 404 for the key list: check the namespace id", str(ctx.exception))
        cf = self.serve({}, refuse=(503, [{"code": 1, "message": "busy"}]))
        with self.assertRaises(RuntimeError) as ctx:
            rec.RestKV(TOKEN, ACCOUNT, NAMESPACE, base=cf.base, tries=2, sleep=lambda s: None).list()
        self.assertIn("could not be read for the key list: HTTP 503", str(ctx.exception))
        unreachable = rec.RestKV(TOKEN, ACCOUNT, NAMESPACE, base="http://127.0.0.1:9/client/v4", tries=1)
        with self.assertRaises(RuntimeError) as ctx:
            unreachable.list()
        self.assertNotIn(ACCOUNT, str(ctx.exception))
        self.assertNotIn("127.0.0.1:9/client", str(ctx.exception))


# ---- path (b): wrangler

class FakeRun:
    """Stands in for subprocess.run of wrangler: {("list",): (code, stdout, stderr), ("get", key): ...}."""

    def __init__(self, answers):
        self.answers, self.cmds = answers, []

    def __call__(self, cmd, **kw):
        self.cmds.append(cmd)
        what = ("list",) if cmd[3] == "list" else ("get", cmd[4])
        code, out, err = self.answers.get(what, (1, b"", b"X [ERROR] not found"))
        return subprocess.CompletedProcess(cmd, code, out, err)


class WranglerPath(unittest.TestCase):
    def test_list_and_get_through_wrangler_remote(self):
        body = stats()
        listed = [{"name": "20261201T1006Z", "expiration": 1798000000,
                   "metadata": meta("20261201T1006Z", "2026-12-01T10:00:00.000Z", body)}, {"name": "probe-result"}]
        run = FakeRun({("list",): (0, json.dumps(listed).encode(), b""), ("get", "20261201T1006Z"): (0, body, b"")})
        kv = rec.WranglerKV(NAMESPACE, run=run)
        readings, others = rec.read_index(kv)
        self.assertEqual([r["key"] for r in readings], ["20261201T1006Z"])
        self.assertEqual(readings[0]["expires"], "2026-12-23T04:26:40Z")
        self.assertEqual(others, ["probe-result"])
        self.assertEqual(kv.get("20261201T1006Z"), body)
        self.assertEqual(run.cmds[0], ["wrangler", "kv", "key", "list", "--namespace-id", NAMESPACE, "--remote"])
        self.assertEqual(run.cmds[1], ["wrangler", "kv", "key", "get", "20261201T1006Z", "--namespace-id", NAMESPACE,
                                       "--remote"])

    def test_a_local_store_is_read_with_local_and_persist_to(self):
        run = FakeRun({("list",): (0, b"[]", b"")})
        rec.WranglerKV(NAMESPACE, local="/tmp/state", run=run).list()
        self.assertEqual(run.cmds[0][-3:], ["--local", "--persist-to", "/tmp/state"])

    def test_a_wrangler_failure_is_passed_on_with_ids_and_e_mail_addresses_hidden(self):
        err = ("X [ERROR] More than one account available: Owner (%s) owner@example.com\n" % ACCOUNT).encode()
        kv = rec.WranglerKV(NAMESPACE, run=FakeRun({("list",): (1, b"", err)}))
        with self.assertRaises(RuntimeError) as ctx:
            kv.list()
        text = str(ctx.exception)
        self.assertIn("wrangler failed for the key list", text)
        self.assertNotIn(ACCOUNT, text)
        self.assertNotIn("owner@example.com", text)
        self.assertIn("[id hidden]", text)
        missing = rec.WranglerKV(NAMESPACE, wrangler=os.path.join(tempfile.gettempdir(), "no-such-wrangler"))
        with self.assertRaisesRegex(RuntimeError, "wrangler could not be run for the key list"):
            missing.list()


class ChoosePath(unittest.TestCase):
    def config(self, ident):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = os.path.join(tmp.name, "wrangler.toml")
        with open(path, "w") as fh:
            fh.write('name = "x"\n\n[vars]\nREPO = "o/r"\n\n[[kv_namespaces]]\nbinding = "RECORDS"\nid = "%s"\n\n'
                     '[observability]\nenabled = true\n' % ident)
        return path

    def test_the_api_with_both_secrets_else_wrangler(self):
        cfg = self.config(NAMESPACE)
        both = {"CLOUDFLARE_API_TOKEN": TOKEN, "CLOUDFLARE_ACCOUNT_ID": ACCOUNT}
        self.assertIsInstance(rec.source(both, cfg), rec.RestKV)
        self.assertIsInstance(rec.source({"CLOUDFLARE_API_TOKEN": TOKEN}, cfg), rec.WranglerKV)
        self.assertIsInstance(rec.source({}, cfg), rec.WranglerKV)
        self.assertIsInstance(rec.source(both, cfg, local="/tmp/state"), rec.WranglerKV)
        self.assertEqual(rec.source({}, cfg).namespace, NAMESPACE)

    def test_explicit_github_path_has_no_alternate_credentials(self):
        env = {"CLOUDFLARE_API_TOKEN": TOKEN, "CLOUDFLARE_ACCOUNT_ID": ACCOUNT}
        with self.assertRaisesRegex(RuntimeError, "OIDC credentials are unavailable"):
            rec.source(env, backup_reader=True)

    def test_the_namespace_id_comes_from_wrangler_toml_and_the_placeholder_is_refused(self):
        with self.assertRaisesRegex(RuntimeError, "has no KV namespace id yet"):
            rec.namespace_id(self.config("put-the-namespace-id-here"))
        # as committed since the recorder was deployed (1 Dec 2026): a real namespace id, never the placeholder
        self.assertRegex(rec.namespace_id(str(ROOT / "recorder" / "wrangler.toml")), r"^[0-9a-f]{32}$")
        self.assertEqual(rec.namespace_id(self.config(NAMESPACE)), NAMESPACE)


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
        body = stats("1000")
        self.kv = MemoryKV([("20261201T1006Z", meta("20261201T1006Z", "2026-12-01T10:00:00.000Z", body), body),
                            ("20261201T0936Z", meta("20261201T0936Z", "2026-12-01T09:30:00.000Z", body), body)])
        self.body = body

    def remote_file(self, rel):
        return subprocess.run(["git", "-C", self.remote, "show", "data:" + rel], check=True, stdout=subprocess.PIPE).stdout

    def main(self, *args, kv=None):
        out = io.StringIO()
        with mock.patch.object(sys, "argv", ["recorder.py"] + list(args)), contextlib.redirect_stdout(out), \
                mock.patch.object(rec, "source", return_value=kv or self.kv):
            return rec.main(), out.getvalue()

    def test_restore_commit_pushes_the_snapshot_and_its_log_line(self):
        code, out = self.main("restore", "--store", self.store, "--commit")
        self.assertEqual(code, 0, out)
        self.assertIn("written 1, left alone 1, rejected 0, failed 0", out)
        self.assertEqual(gzip.decompress(self.remote_file("snapshots/20261201T1006Z.json.gz")), self.body)
        log = self.remote_file("capture/2026-12-01.log").decode().splitlines()
        self.assertEqual(log[0], '{"t":"2026-12-01T09:30:01Z"}')
        self.assertEqual(json.loads(log[1])["source"], "recorder")
        message = subprocess.run(["git", "-C", self.remote, "log", "-1", "--format=%s", "data"], check=True,
                                 stdout=subprocess.PIPE, universal_newlines=True).stdout.strip()
        self.assertEqual(message, "restore 1 recorded reading: 20261201T1006Z")
        # nothing new: no commit
        code, out = self.main("restore", "--store", self.store, "--commit")
        self.assertEqual(code, 0, out)
        self.assertIn("written 0, left alone 2", out)

    def test_dry_run_rejects_invalid_bodies_and_never_calls_commit(self):
        key = "20261201T1006Z"
        boundary = "2026-12-01T10:00:00.000Z"
        opts = ("restore", "--store", self.store, "--backup-reader", "--commit", "--dry-run")
        with mock.patch.object(rec, "commit") as commit:
            for body in (b"{}", b"\x1f\x8b", None):
                with self.subTest(body=body):
                    kv = MemoryKV([(key, meta(key, boundary, body or b""), body)])
                    code, out = self.main(*opts, kv=kv)
                    self.assertEqual(code, 1, out)
                    self.assertEqual(kv.asked, [key])
                    self.assertIn("would write 0", out)
            code, out = self.main(*opts)
            self.assertEqual(code, 0, out)
            self.assertIn("would write 1, left alone 1, rejected 0, failed 0, sampled 0", out)
            commit.assert_not_called()
        status = subprocess.check_output(["git", "-C", self.store, "status", "--porcelain"], text=True)
        self.assertEqual(status, "")

    def test_list_marks_what_the_store_lacks(self):
        code, out = self.main("list", "--store", self.store)
        self.assertEqual(code, 0)
        self.assertIn("20261201T0936Z  boundary 2026-12-01T09:30:00.000Z", out)
        self.assertIn("left alone: the store has 20261201T0930Z for this boundary", out)
        self.assertIn("20261201T1006Z  boundary 2026-12-01T10:00:00.000Z", out)
        self.assertIn("MISSING from the store", out)
        self.assertIn("2 readings held (read through memory)", out)

    def test_a_list_that_cannot_be_had_exits_1_with_the_plain_line(self):
        class Refused:
            via = "Cloudflare's API"

            def list(self):
                raise RuntimeError(rec.NO_PERMISSION)
        code, out = self.main("restore", "--store", self.store, "--commit", kv=Refused())
        self.assertEqual(code, 1)
        self.assertEqual(out.strip(), "FAILED: " + rec.NO_PERMISSION)

    def test_a_wrangler_toml_with_the_placeholder_stops_restore_before_anything_is_asked(self):
        # a config that still carries the placeholder (the committed one has had the real id since 1 Dec 2026):
        # the restore stops on it, so nothing is asked of Cloudflare
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        config = os.path.join(tmp.name, "wrangler.toml")
        with open(config, "w") as fh:
            fh.write('name = "x"\n\n[[kv_namespaces]]\nbinding = "RECORDS"\nid = "put-the-namespace-id-here"\n')
        out = io.StringIO()
        with mock.patch.object(sys, "argv", ["recorder.py", "restore", "--store", self.store, "--config", config]), \
                contextlib.redirect_stdout(out), mock.patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": TOKEN,
                                                                             "CLOUDFLARE_ACCOUNT_ID": ACCOUNT}):
            self.assertEqual(rec.main(), 1)
        self.assertRegex(out.getvalue(), r"^FAILED: \S*wrangler\.toml has no KV namespace id yet")
        self.assertNotIn(ACCOUNT, out.getvalue())


if __name__ == "__main__":
    unittest.main()
