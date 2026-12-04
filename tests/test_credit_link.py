"""The credit in the foot links to the owner's X profile, the one he named (4 Dec 2026: x.com/ponyo_fp)."""
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]


class CreditLink(unittest.TestCase):
    def test_the_credit_links_to_the_profile_the_owner_named(self):
        html = (ROOT / "site" / "index.html").read_text()
        links = re.findall(r'<span class="by">by <a href="([^"]+)"[^>]*>Ponyo</a></span>', html)
        self.assertEqual(links, ["https://x.com/ponyo_fp"])
        self.assertNotIn("x.com/pfrfrfr", html)


if __name__ == "__main__":
    unittest.main()
