"""meta.json's `code`: a stamp of the page's own code, so an open page can tell a build with other code from one with
only new data (site/js/app.js `refresh` reloads on the first, replaces data in place on the second)."""
import os
import re
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "pipeline"))
from market import outputs  # noqa: E402


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as fh:
        fh.write(text)


class CodeStamp(unittest.TestCase):
    def site(self):
        d = tempfile.mkdtemp()
        write(os.path.join(d, "index.html"), "<html></html>")
        write(os.path.join(d, "js", "app.js"), "export const a = 1;")
        write(os.path.join(d, "js", "deep", "b.js"), "export const b = 2;")
        write(os.path.join(d, "css", "base.css"), "body{}")
        write(os.path.join(d, "data", "meta.json"), "{}")
        return d

    def test_it_is_twelve_hex_characters_and_the_same_for_the_same_code(self):
        d = self.site()
        stamp = outputs.code_stamp(d)
        self.assertRegex(stamp, r"^[0-9a-f]{12}$")
        self.assertEqual(stamp, outputs.code_stamp(d))

    def test_it_changes_when_a_code_file_changes_is_added_or_is_renamed(self):
        d = self.site()
        first = outputs.code_stamp(d)
        write(os.path.join(d, "js", "deep", "b.js"), "export const b = 3;")
        second = outputs.code_stamp(d)
        self.assertNotEqual(first, second)
        write(os.path.join(d, "css", "new.css"), "")
        third = outputs.code_stamp(d)
        self.assertNotEqual(second, third)
        os.rename(os.path.join(d, "css", "new.css"), os.path.join(d, "css", "other.css"))
        self.assertNotEqual(third, outputs.code_stamp(d))

    def test_data_files_do_not_change_it(self):
        d = self.site()
        first = outputs.code_stamp(d)
        write(os.path.join(d, "data", "meta.json"), '{"built_at": "later"}')
        write(os.path.join(d, "data", "volume_daily.json"), "{}")
        self.assertEqual(first, outputs.code_stamp(d))

    def test_the_real_site_has_a_stamp_and_the_page_reloads_on_a_different_one(self):
        self.assertRegex(outputs.code_stamp(), r"^[0-9a-f]{12}$")
        with open(os.path.join(ROOT, "site", "js", "app.js")) as fh:
            app = fh.read()
        self.assertTrue(re.search(r"meta\.code\s*!==\s*app\.meta\.code\)\s*\{\s*location\.reload\(\)", app),
                        "refresh() no longer reloads the page when the build's code stamp differs")


if __name__ == "__main__":
    unittest.main()
