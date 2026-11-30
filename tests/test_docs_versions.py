"""pipeline/sources/docs.py keeps every distinct copy of Variational's docs, with when it was first seen, and never
fails a fetch for it. No network: urlopen is a stub."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def _docs():
    """pipeline/sources/docs.py, imported as test_relay_backfill.py does (tools/ on sys.path would shadow `sources`)."""
    own = lambda k: k == "sources" or k.startswith("sources.")
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [str(ROOT / "pipeline")] + [p for p in sys.path if Path(p or ".").resolve() != ROOT / "tools"]
    try:
        from sources import docs
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return docs


docs = _docs()


class FakeResponse:
    def __init__(self, body):
        self.body = body

    def read(self, limit=None):
        return self.body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def docs_body(version):
    return ("# $VAR\n* Community \\[100%%\\]: all\n# Roadmap\n* [x] Launch\n* [ ] %s\n" % version).encode()


class DocsVersions(unittest.TestCase):
    def fetch(self, store, body):
        with mock.patch.object(docs, "urlopen", lambda req, timeout: FakeResponse(body)):
            return docs.fetch(Path(store))

    def test_every_distinct_copy_is_kept_once_with_when_it_was_first_seen(self):
        with tempfile.TemporaryDirectory() as store:
            self.assertTrue(self.fetch(store, docs_body("v1")))
            self.assertTrue(self.fetch(store, docs_body("v1")))
            self.assertTrue(self.fetch(store, docs_body("v2")))
            self.assertTrue(self.fetch(store, docs_body("v1")))         # back to an old copy: already kept
            rows = docs.versions(Path(store))
            self.assertEqual([r["source"] for r in rows], ["fetch", "fetch"])
            self.assertEqual([docs.load_version(Path(store), r["sha256"]) for r in rows],
                             [docs_body("v1"), docs_body("v2")])
            self.assertEqual([r["bytes"] for r in rows], [len(docs_body("v1")), len(docs_body("v2"))])
            self.assertRegex(rows[0]["first_seen"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
            names = sorted(os.listdir(os.path.join(store, "docs", "versions")))
            self.assertEqual(names, sorted(r["sha256"] + ".txt.gz" for r in rows))
            text, meta = docs.load(Path(store))
            self.assertEqual(text.encode(), docs_body("v1"))

    def test_the_copy_already_in_the_store_is_kept_first_with_its_own_fetch_time(self):
        with tempfile.TemporaryDirectory() as store:
            folder = os.path.join(store, "docs")
            os.makedirs(folder)
            with open(os.path.join(folder, "llms-full.txt"), "wb") as fh:
                fh.write(docs_body("old"))
            with open(os.path.join(folder, "meta.json"), "w") as fh:
                json.dump({"fetched_at": "2026-11-29T19:00:50Z", "url": docs.URL, "sha256": "x"}, fh)
            self.assertTrue(self.fetch(store, docs_body("new")))
            rows = docs.versions(Path(store))
        self.assertEqual([(r["source"], r["first_seen"]) for r in rows][0], ("store", "2026-11-29T19:00:50Z"))
        self.assertEqual(rows[1]["source"], "fetch")

    def test_keeping_a_version_never_fails_the_fetch(self):
        with tempfile.TemporaryDirectory() as store:
            os.makedirs(os.path.join(store, "docs"))
            open(os.path.join(store, "docs", "versions"), "w").close()     # a file where the folder should be
            self.assertTrue(self.fetch(store, docs_body("v1")))
            text, _ = docs.load(Path(store))
        self.assertEqual(text.encode(), docs_body("v1"))

    def test_a_refused_copy_is_neither_stored_nor_kept(self):
        with tempfile.TemporaryDirectory() as store:
            self.assertFalse(self.fetch(store, b"<html>challenge</html>"))
            self.assertEqual(docs.versions(Path(store)), [])


if __name__ == "__main__":
    unittest.main()
