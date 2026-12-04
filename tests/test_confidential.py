"""A clear team file or a key file never reaches the store's commit (ci/datastore.py commit-push) or the site's /store/
copy (ci/store_copy.py pack), by name or by content (audit S04, AGENTS.md rule 4). Everything here is a harmless stand-in
this test makes: an invented provenance note naming invented files, invented bytes, and a "key" of repeated hex. The real
team files, their note's values and the real key are never opened."""
import contextlib
import gzip
import hashlib
import importlib.util
import io
import json
import lzma
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def _load(name, path):
    saved = list(sys.path)
    try:
        sys.path.insert(0, str(ROOT / "ci"))
        spec = importlib.util.spec_from_file_location(name, path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    finally:
        sys.path[:] = saved


conf = _load("confidential_under_test", ROOT / "ci" / "confidential.py")
sc = _load("store_copy_conf", ROOT / "ci" / "store_copy.py")
ds = _load("datastore_conf", ROOT / "ci" / "datastore.py")

CLEAR = b"stand_date,stand_ticker,stand_volume,stand_long,stand_short\n2026-01-01,AAA,1,2,3\n"   # the stand-in "export"
PACKED = lzma.compress(CLEAR)
COLUMNS = ["stand_date", "stand_ticker", "stand_volume", "stand_long", "stand_short"]
KEY = "ab" * 32 + "\n"                                                                         # the stand-in "key"


def stand_in_notes(folder):
    """A provenance note shaped like pipeline/supplied/<source>/*.json, every value invented."""
    note = {"file": "stand_in_export.csv.xz", "sha256": hashlib.sha256(PACKED).hexdigest(),
            "csv_sha256": hashlib.sha256(CLEAR).hexdigest(), "columns": COLUMNS,
            "explainer": [{"file": "stand_in_readme.md", "sha256": hashlib.sha256(b"stand-in readme").hexdigest()}],
            "parts": [{"export": "x", "zip": "stand_in_part_1.zip", "zip_sha256": hashlib.sha256(b"stand-in zip").hexdigest(),
                       "member": "stand_in_part_1.csv", "rows": 1}]}
    path = Path(folder) / "standin"
    path.mkdir(parents=True)
    (path / "stand_in_export.json").write_text(json.dumps(note))
    return folder


def write(root, rel, data):
    p = Path(root) / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data if isinstance(data, bytes) else data.encode())


# every way a clear file or the key could sit in a store folder, and why it is refused
BAD = {
    "stand_in_export.csv.xz": PACKED,                       # the note's own name
    "imports/stand_in_part_1.zip": b"anything",             # an exported zip's name
    "imports/STAND_IN_README.md": b"x",                     # an explainer's name, any case
    "days/2026-01-01.json": CLEAR,                          # an innocent name, the export's bytes
    "cache/blob.bin": PACKED,                               # the packed export's bytes
    "tmp/renamed.csv": b"\xef\xbb\xbf" + CLEAR.replace(b"\n2026", b"\n2027"),   # changed rows, the export's header
    "tmp/renamed.csv.gz": gzip.compress(CLEAR + b"2026-01-02,BBB,1,2,3\n"),      # compressed, the export's header
    "keys/supplied.key": KEY,                               # the key file's name
    "keys/other.key": "nothing",                            # any key file's name
    "notes/k.txt": KEY,                                     # a key's content: 64 hex characters and nothing else
    "supplied/variational/anything.json": "{}",             # a path under a supplied/ folder
}
GOOD = {"reports.json": '{"reports": []}', "days/2026-11-29.json": '{"day": "2026-11-29"}',
        "snapshots/20261129T0000Z.json.gz": gzip.compress(b'{"listings": []}'), "telegram/posts.jsonl": '{"id": 1}\n',
        "docs/versions.jsonl": '{"sha256": "%s"}\n' % ("cd" * 32), "capture/2026-11-29.log": "ok\n"}


class Screen(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.notes = stand_in_notes(os.path.join(self.tmp.name, "notes"))
        self.store = os.path.join(self.tmp.name, "store")
        for rel, data in list(BAD.items()) + list(GOOD.items()):
            write(self.store, rel, data)

    def test_every_clear_file_or_key_is_named_and_nothing_else(self):
        found = conf.screen(self.store, sorted(list(BAD) + list(GOOD)), notes=self.notes)
        self.assertEqual(sorted(found), sorted(BAD))
        self.assertTrue(all(found.values()))

    def test_the_real_notes_load_without_printing_anything(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            names, digests, columns = conf.fingerprints()
        self.assertEqual(out.getvalue(), "")
        self.assertTrue(names and digests and columns, "pipeline/supplied/*/*.json gives the guard its fingerprints")

    def test_pack_leaves_them_out_of_the_public_copy_and_its_manifest(self):
        site = os.path.join(self.tmp.name, "site")
        write(site, "index.html", "<!doctype html>")
        out = io.StringIO()
        with contextlib.redirect_stdout(out), mock.patch.object(sc.confidential, "NOTES", self.notes):
            manifest = sc.pack(self.store, site)
        copied = {f["path"] for f in manifest["files"]}
        self.assertEqual(copied, set(GOOD))
        self.assertFalse(any(p for p in BAD if os.path.exists(os.path.join(site, "store", p))))
        self.assertFalse(any(s["path"] in BAD for s in manifest["skipped"]), "the public manifest names none of them")
        self.assertEqual(out.getvalue().count("never copied"), len(BAD))


class Commit(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.notes = stand_in_notes(os.path.join(self.tmp.name, "notes"))
        self.store = os.path.join(self.tmp.name, "store")
        os.makedirs(self.store)
        git = lambda *a: subprocess.run(["git", "-C", self.store] + list(a), check=True, capture_output=True)
        git("init", "-q", "-b", "data")
        write(self.store, "reports.json", "{}")
        git("add", "-A")
        git(*ds.BOT, "commit", "-q", "-m", "seed")
        self.git = git

    def test_commit_push_commits_the_rest_and_refuses_them(self):
        for rel, data in list(BAD.items()) + list(GOOD.items()):
            write(self.store, rel, data)
        refused, out = [], io.StringIO()
        with contextlib.redirect_stdout(out), mock.patch.object(ds.confidential, "NOTES", self.notes):
            ds.commit_push(self.store, "publish test", push=False, refused=refused)
        tree = subprocess.run(["git", "-C", self.store, "ls-tree", "-r", "--name-only", "HEAD"], capture_output=True,
                              text=True, check=True).stdout.split()
        self.assertEqual(sorted(tree), sorted(set(GOOD) | {"reports.json"}))
        self.assertEqual(sorted(refused), sorted(BAD))
        self.assertEqual(out.getvalue().count("::error title=Store commit::"), len(BAD))
        self.assertNotIn("ab" * 32, out.getvalue(), "a refused file's content is never printed")

    def test_the_command_exits_1_when_it_refused_something(self):
        write(self.store, "keys/supplied.key", KEY)
        write(self.store, "days/2026-11-29.json", "{}")
        with contextlib.redirect_stdout(io.StringIO()), mock.patch.object(ds.confidential, "NOTES", self.notes), \
                mock.patch("sys.argv", ["datastore.py", "commit-push", "--dir", self.store, "-m", "x", "--no-push"]):
            self.assertEqual(ds.main(), 1)
        tree = subprocess.run(["git", "-C", self.store, "ls-tree", "-r", "--name-only", "HEAD"], capture_output=True,
                              text=True, check=True).stdout.split()
        self.assertIn("days/2026-11-29.json", tree)
        self.assertNotIn("keys/supplied.key", tree)


if __name__ == "__main__":
    unittest.main()
