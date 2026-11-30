"""The store's copy on the Cloudflare site (ci/store_copy.py): pack within Cloudflare's limits (skip and list, never
fail on a big or numerous store), and restore a store folder from a site address, served here by a local HTTP server."""
import contextlib
import functools
import hashlib
import http.server
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("store_copy_under_test", ROOT / "ci" / "store_copy.py")
sc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sc)


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data if isinstance(data, bytes) else data.encode())


def make_store(root):
    write(root / "reports.json", '{"reports": []}')
    write(root / "days" / "2026-11-29.json", '{"day": "2026-11-29"}')
    write(root / "snapshots" / "20261129T0000Z.json.gz", b"\x1f\x8b raw 1")
    write(root / "snapshots" / "20261129T0030Z.json.gz", b"\x1f\x8b raw 2")
    write(root / "onchain" / "state" / "registry.bin.gz", os.urandom(2048))
    write(root / ".gitignore", "*.tmp\n")
    write(root / ".git" / "HEAD", "ref: refs/heads/data\n")
    return root


def make_site(root, n=3):
    write(root / "index.html", "<!doctype html>")
    write(root / "data" / "meta.json", "{}")
    for i in range(n - 2):
        write(root / "js" / ("m%d.js" % i), "export {}")
    return root


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


class Serve:
    """A local HTTP server for a folder, as the site would serve it."""

    def __init__(self, folder):
        handler = functools.partial(Quiet, directory=str(folder))
        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.url = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class PackTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.store = make_store(self.root / "store-checkout")
        self.site = make_site(self.root / "site")

    def tearDown(self):
        self.tmp.cleanup()

    def test_every_store_file_but_git_is_copied_under_store_with_its_hash(self):
        m = sc.pack(str(self.store), str(self.site))
        paths = [f["path"] for f in m["files"]]
        self.assertEqual(paths, sorted(paths))
        self.assertEqual(set(paths), {"reports.json", "days/2026-11-29.json", "snapshots/20261129T0000Z.json.gz",
                                      "snapshots/20261129T0030Z.json.gz", "onchain/state/registry.bin.gz",
                                      ".gitignore"})
        for f in m["files"]:
            body = (self.site / "store" / f["path"]).read_bytes()
            self.assertEqual(body, (self.store / f["path"]).read_bytes())
            self.assertEqual(f["sha256"], hashlib.sha256(body).hexdigest())
            self.assertEqual(f["size"], len(body))
        self.assertFalse((self.site / "store" / ".git").exists())
        on_disk = json.loads((self.site / "store" / "manifest.json").read_text())
        self.assertEqual(on_disk, m)
        self.assertEqual((m["format"], m["file_count"], m["skipped"]), (1, 6, []))

    def test_a_file_over_the_size_limit_is_skipped_listed_and_warned(self):
        write(self.store / "big.bin", b"x" * 4097)
        with contextlib.redirect_stdout(io.StringIO()) as out:
            m = sc.pack(str(self.store), str(self.site), max_bytes=4096)
        self.assertNotIn("big.bin", [f["path"] for f in m["files"]])
        self.assertEqual(m["skipped"], [{"path": "big.bin", "size": 4097, "reason": "larger than 4096 bytes"}])
        self.assertFalse((self.site / "store" / "big.bin").exists())
        self.assertIn("::warning", out.getvalue())

    def test_over_the_file_count_raw_snapshots_go_first_oldest_first(self):
        # the site has 3 files, the manifest is 1: 3 + 1 + 4 = 8 leaves room for 4 of the 6 store files
        m = sc.pack(str(self.store), str(self.site), max_files=8)
        self.assertEqual(m["file_count"], 4)
        self.assertEqual([s["path"] for s in m["skipped"]],
                         ["snapshots/20261129T0000Z.json.gz", "snapshots/20261129T0030Z.json.gz"])
        total = sum(1 for p in self.site.rglob("*") if p.is_file())
        self.assertEqual(total, 8)

    def test_no_room_at_all_still_writes_a_manifest_that_lists_everything(self):
        m = sc.pack(str(self.store), str(self.site), max_files=4)
        self.assertEqual(m["file_count"], 0)
        self.assertEqual(len(m["skipped"]), 6)

    def test_refuses_to_overwrite_a_store_path_in_the_site_or_a_store_manifest(self):
        write(self.site / "store" / "x", "site's own")
        with self.assertRaises(RuntimeError):
            sc.pack(str(self.store), str(self.site))
        (self.site / "store" / "x").unlink()
        (self.site / "store").rmdir()
        write(self.store / "manifest.json", "{}")
        with self.assertRaises(RuntimeError):
            sc.pack(str(self.store), str(self.site))

    def test_changed_bytes_counts_only_new_or_changed_files(self):
        m = sc.pack(str(self.store), str(self.site))
        self.assertIsNone(sc.changed_bytes(m, None))
        self.assertIsNone(sc.changed_bytes(m, {"files": "nope"}))
        self.assertEqual(sc.changed_bytes(m, m), 0)
        live = json.loads(json.dumps(m))
        live["files"] = [f for f in live["files"] if f["path"] != "reports.json"]
        live["files"][0]["sha256"] = "0" * 64
        expect = sum(f["size"] for f in m["files"] if f["path"] in ("reports.json", live["files"][0]["path"]))
        self.assertEqual(sc.changed_bytes(m, live), expect)


class RestoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.store = make_store(self.root / "store-checkout")
        self.site = make_site(self.root / "site")
        sc.pack(str(self.store), str(self.site))
        self.server = Serve(self.site)

    def tearDown(self):
        self.server.close()
        self.tmp.cleanup()

    def test_restores_the_store_byte_for_byte_from_the_site_address(self):
        out = self.root / "restored"
        restored, kept, failed, m = sc.restore(self.server.url, str(out))
        self.assertEqual((restored, kept, failed), (6, 0, []))
        for f in m["files"]:
            self.assertEqual((out / f["path"]).read_bytes(), (self.store / f["path"]).read_bytes())
        self.assertFalse((out / "manifest.json").exists())
        # a second run keeps what matches and fetches only a file that changed on disk
        (out / "reports.json").write_text("tampered")
        restored, kept, failed, _ = sc.restore(self.server.url, str(out))
        self.assertEqual((restored, kept, failed), (1, 5, []))
        self.assertEqual((out / "reports.json").read_bytes(), (self.store / "reports.json").read_bytes())

    def test_a_file_that_does_not_match_its_manifest_entry_fails_and_is_not_written(self):
        (self.site / "store" / "reports.json").write_text('{"reports": ["changed"]}')
        out = self.root / "restored"
        restored, kept, failed, _ = sc.restore(self.server.url, str(out))
        self.assertEqual(restored, 5)
        self.assertEqual(len(failed), 1)
        self.assertIn("reports.json", failed[0])
        self.assertFalse((out / "reports.json").exists())

    def test_paths_that_leave_the_folder_are_refused(self):
        mpath = self.site / "store" / "manifest.json"
        m = json.loads(mpath.read_text())
        m["files"] += [{"path": p, "size": 1, "sha256": "0" * 64}
                       for p in ("../escape", "/etc/passwd", "a/../../b", "a\\b", "")]
        mpath.write_text(json.dumps(m))
        out = self.root / "restored"
        restored, kept, failed, _ = sc.restore(self.server.url, str(out))
        self.assertEqual(restored, 6)
        self.assertEqual(len(failed), 5)
        self.assertFalse((self.root / "escape").exists())

    def test_no_manifest_raises(self):
        empty = Serve(self.root / "store-checkout" / "days")
        try:
            with self.assertRaises(RuntimeError):
                sc.restore(empty.url, str(self.root / "restored"), fetcher=lambda u: sc.fetch(u, tries=1))
        finally:
            empty.close()


if __name__ == "__main__":
    unittest.main()
