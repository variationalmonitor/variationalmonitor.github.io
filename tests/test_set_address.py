"""The address change (hosting/set_address.py), run against copies of the real files: every literal a reader, the gate
or the watch sees moves to the new domain, the repository's own name does not, and a changed file stops it whole."""
import contextlib
import importlib.util
import io
from pathlib import Path
import shutil
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("set_address_under_test", ROOT / "hosting" / "set_address.py")
sa = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sa)


class SetAddressTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        for rel in sa.TARGETS:
            (self.root / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / rel, self.root / rel)

    def tearDown(self):
        self.tmp.cleanup()

    def read(self, rel):
        return (self.root / rel).read_text()

    def test_the_real_files_move_to_the_new_domain(self):
        written = sa.set_address("example.com", root=str(self.root))
        self.assertEqual(written, sorted(sa.TARGETS))
        for rel in sa.TARGETS:
            self.assertNotIn(sa.OLD_HOST, self.read(rel), rel)
        index = self.read("site/index.html")
        self.assertIn('<meta property="og:url" content="https://example.com/">', index)
        self.assertIn('<meta property="og:image" content="https://example.com/og.png">', index)
        self.assertIn('<meta name="twitter:image" content="https://example.com/og.png">', index)
        self.assertIn('<div class="t url" id="url">example.com</div>', self.read("qa/og/card.html"))
        self.assertIn('BASE = os.environ.get("SITE_URL", "https://example.com")', self.read("ci/live.py"))
        self.assertIn('SITE_URL = "https://example.com"', self.read("watch/wrangler.toml"))

    def test_nothing_else_in_those_files_changes(self):
        before = {rel: self.read(rel) for rel in sa.TARGETS}
        sa.set_address("example.com", root=str(self.root))
        for rel, text in before.items():
            self.assertEqual(self.read(rel), text.replace(sa.OLD_URL, "https://example.com")
                             .replace(sa.OLD_HOST, "example.com"), rel)

    def test_a_file_that_changed_stops_it_and_nothing_is_written(self):
        before = {rel: self.read(rel) for rel in sa.TARGETS}
        (self.root / "qa/og/card.html").write_text(before["qa/og/card.html"] + "<!-- variationalmonitor.github.io -->")
        with self.assertRaises(ValueError) as cm:
            sa.set_address("example.com", root=str(self.root))
        self.assertIn("qa/og/card.html", str(cm.exception))
        self.assertEqual(self.read("site/index.html"), before["site/index.html"])

    def test_the_repository_name_and_longer_names_are_not_the_address(self):
        text = ("git clone https://github.com/variationalmonitor/variationalmonitor.github.io.git\n"
                "REPO = \"variationalmonitor/variationalmonitor.github.io\"\n"
                "https://variationalmonitor.github.io.evil.example/ and xvariationalmonitor.github.io\n")
        self.assertEqual(sa.rewrite(text, "example.com"), (text, 0, 0))
        self.assertEqual(sa.rewrite("see https://variationalmonitor.github.io/#/overview", "example.com"),
                         ("see https://example.com/#/overview", 1, 0))

    def test_a_bad_domain_is_refused_before_anything_is_read(self):
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(sa.main(["https://example.com/"]), 1)
            self.assertEqual(sa.main([]), 2)


if __name__ == "__main__":
    unittest.main()
