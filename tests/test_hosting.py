"""Where the site is deployed (ci/hosting.py): VM_HOST unset keeps today's GitHub Pages deploy and SITE_URL, both adds
Cloudflare, cloudflare moves SITE_URL and needs a build at the new address; anything else stops the run. The forwarder
is only written once VM_HOST is cloudflare."""
import contextlib
import importlib.util
import io
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("hosting_under_test", ROOT / "ci" / "hosting.py")
hosting = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hosting)

BUILT = lambda url: "ok"          # noqa: E731  the new address serves a build
EMPTY = lambda url: "none"        # noqa: E731  it answers, but with no build (404 on meta.json)


class RouteTests(unittest.TestCase):
    def test_unset_is_todays_behaviour_whatever_vm_domain_says(self):
        for env in ({}, {"VM_HOST": ""}, {"VM_HOST": "  "}, {"VM_DOMAIN": "not a domain"}):
            self.assertEqual(hosting.route(env, read=EMPTY),
                             {"pages": "1", "cloudflare": "0", "domain": "", "site_url": "https://variationalmonitor.github.io"})

    def test_both_deploys_to_both_and_keeps_site_url(self):
        r = hosting.route({"VM_HOST": "both", "VM_DOMAIN": "Example.com"}, read=EMPTY)
        self.assertEqual(r, {"pages": "1", "cloudflare": "1", "domain": "example.com",
                             "site_url": "https://variationalmonitor.github.io"})

    def test_cloudflare_moves_site_url_once_the_new_address_serves_a_build(self):
        seen = []
        r = hosting.route({"VM_HOST": "cloudflare", "VM_DOMAIN": "example.com"}, read=lambda u: seen.append(u) or "ok")
        self.assertEqual(r, {"pages": "0", "cloudflare": "1", "domain": "example.com", "site_url": "https://example.com"})
        self.assertEqual(seen, ["https://example.com"])

    def test_cloudflare_with_no_build_anywhere_keeps_its_address_and_says_so(self):
        # no longer a refusal: the gate fails on an address with no build (audit B10), so it never skips its comparison
        notes = []
        r = hosting.route({"VM_HOST": "cloudflare", "VM_DOMAIN": "example.com"}, read=EMPTY, notes=notes)
        self.assertEqual((r["site_url"], len(notes)), ("https://example.com", 1))

    def test_cloudflare_with_the_address_unreadable_is_left_to_the_gate_as_today(self):
        r = hosting.route({"VM_HOST": "cloudflare", "VM_DOMAIN": "example.com"}, read=lambda u: "error")
        self.assertEqual(r["site_url"], "https://example.com")

    def test_github_expressions_compare_case_insensitively_so_does_this(self):
        self.assertEqual(hosting.route({"VM_HOST": "Cloudflare", "VM_DOMAIN": "example.com"}, read=BUILT)["pages"], "0")
        self.assertEqual(hosting.route({"VM_HOST": "BOTH", "VM_DOMAIN": "example.com"}, read=BUILT)["pages"], "1")

    def test_any_other_value_stops_the_run(self):
        for env in ({"VM_HOST": "cf", "VM_DOMAIN": "example.com"},
                    {"VM_HOST": "pages"},
                    {"VM_HOST": "both"},
                    {"VM_HOST": "both", "VM_DOMAIN": "https://example.com"},
                    {"VM_HOST": "both", "VM_DOMAIN": "example.com/"},
                    {"VM_HOST": "both", "VM_DOMAIN": "example"},
                    {"VM_HOST": "both", "VM_DOMAIN": "example.com:8443"},
                    {"VM_HOST": "both", "VM_DOMAIN": "variationalmonitor.github.io"},
                    {"VM_HOST": "both", "VM_DOMAIN": "x.y.workers.dev"},
                    {"VM_HOST": "cloudflare", "VM_DOMAIN": ""}):
            with self.assertRaises(hosting.HostingError, msg=str(env)):
                hosting.route(env, read=BUILT)

    def test_subdomains_and_long_tlds_are_fine(self):
        for d in ("vm.example.co.uk", "variational-monitor.xyz", "a1.example.technology"):
            self.assertEqual(hosting.route({"VM_HOST": "both", "VM_DOMAIN": d}, read=BUILT)["domain"], d)

    def test_live_state_uses_live_py_against_the_given_address(self):
        with mock.patch.object(hosting.live, "live_meta", return_value=("ok", {})) as lm, \
                mock.patch.object(hosting.live, "BASE", hosting.live.BASE):
            self.assertEqual(hosting.live_state("https://example.com"), "ok")
            self.assertEqual(hosting.live.BASE, "https://example.com")
            lm.assert_called_once()

    def test_main_writes_the_outputs_and_exits_1_with_an_error_line(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "out")
            with mock.patch.dict(os.environ, {"GITHUB_OUTPUT": out, "VM_HOST": "both", "VM_DOMAIN": "example.com"}), \
                    mock.patch("sys.argv", ["hosting.py", "route"]), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(hosting.main(), 0)
            with open(out) as fh:
                self.assertEqual(fh.read(), "cloudflare=1\ndomain=example.com\npages=1\n"
                                            "site_url=https://variationalmonitor.github.io\n")
            buf = io.StringIO()
            with mock.patch.dict(os.environ, {"GITHUB_OUTPUT": out, "VM_HOST": "nope"}), \
                    mock.patch("sys.argv", ["hosting.py", "route"]), contextlib.redirect_stdout(buf):
                self.assertEqual(hosting.main(), 1)
            self.assertTrue(buf.getvalue().startswith("::error::VM_HOST is 'nope'"))


class ForwardTests(unittest.TestCase):
    def test_writes_index_and_404_pointing_at_the_new_address(self):
        with tempfile.TemporaryDirectory() as tmp:
            url = hosting.forward({"VM_HOST": "cloudflare", "VM_DOMAIN": "example.com"}, tmp, read=BUILT)
            self.assertEqual(url, "https://example.com")
            index = Path(tmp, "index.html").read_text()
            self.assertEqual(index, Path(tmp, "404.html").read_text())
            self.assertNotIn(hosting.PLACEHOLDER, index)
            self.assertIn('location.replace("https://example.com" + location.pathname + location.search + location.hash)',
                          index)
            self.assertIn('<link rel="canonical" href="https://example.com/">', index)

    def test_refuses_before_the_switch_or_without_a_build_at_the_new_address(self):
        with tempfile.TemporaryDirectory() as tmp:
            for env, read in (({"VM_HOST": "both", "VM_DOMAIN": "example.com"}, BUILT),
                              ({}, BUILT),
                              ({"VM_HOST": "cloudflare", "VM_DOMAIN": "example.com"}, EMPTY),
                              ({"VM_HOST": "cloudflare", "VM_DOMAIN": "example.com"}, lambda u: "error")):
                with self.assertRaises(hosting.HostingError):
                    hosting.forward(env, tmp, read=read)
            self.assertEqual(os.listdir(tmp), [])

    def test_the_template_carries_the_placeholder(self):
        self.assertIn(hosting.PLACEHOLDER, (ROOT / "forward" / "index.html").read_text())


if __name__ == "__main__":
    unittest.main()


# ---- review of 5 Dec 2026: the gate's history check fails on an address with no build (audit B10), so SITE_URL is the
# address that serves the last build, whichever it is, and a first deployment has a way through by hand
PAGES = "https://variationalmonitor.github.io"


def serving(**states):
    """read(url) from {pages: state, domain: state}; anything else none."""
    return lambda url: states.get("pages" if url == PAGES else "domain", "none")


class SiteUrlFollowsTheBuild(unittest.TestCase):
    def test_both_after_the_forwarder_reads_the_domain_that_serves_the_build(self):
        r = hosting.route({"VM_HOST": "both", "VM_DOMAIN": "example.com"}, read=serving(pages="none", domain="ok"))
        self.assertEqual((r["pages"], r["cloudflare"], r["site_url"]), ("1", "1", "https://example.com"))

    def test_unset_falls_back_to_the_domain_when_pages_serves_only_the_forwarder(self):
        r = hosting.route({"VM_DOMAIN": "example.com"}, read=serving(pages="none", domain="ok"))
        self.assertEqual((r["pages"], r["cloudflare"], r["site_url"]), ("1", "0", "https://example.com"))
        r = hosting.route({"VM_DOMAIN": "example.com"}, read=serving(pages="ok", domain="ok"))
        self.assertEqual(r["site_url"], PAGES, "the address deployed to comes first")

    def test_cloudflare_on_a_new_domain_reads_pages_while_pages_serves_the_build(self):
        r = hosting.route({"VM_HOST": "cloudflare", "VM_DOMAIN": "new.example"}, read=serving(pages="ok", domain="none"))
        self.assertEqual((r["pages"], r["cloudflare"], r["site_url"]), ("0", "1", PAGES))

    def test_an_invalid_answer_is_no_build_and_an_unreadable_one_is_left_to_the_gate(self):
        r = hosting.route({"VM_HOST": "both", "VM_DOMAIN": "example.com"}, read=serving(pages="invalid", domain="ok"))
        self.assertEqual(r["site_url"], "https://example.com")
        r = hosting.route({"VM_HOST": "both", "VM_DOMAIN": "example.com"}, read=serving(pages="error", domain="none"))
        self.assertEqual(r["site_url"], PAGES, "an address that cannot be read may hold the build: the gate says so")

    def test_no_address_with_a_build_keeps_the_deploy_target_and_says_what_to_do(self):
        notes = []
        r = hosting.route({"VM_HOST": "both", "VM_DOMAIN": "new.example"}, read=serving(), notes=notes)
        self.assertEqual(r["site_url"], PAGES)
        self.assertEqual(len(notes), 1)
        self.assertIn("first deployment", notes[0])
        self.assertIn("ci/standby.py rehearse --deploy --first-deploy", notes[0])
        self.assertNotIn("set VM_HOST to both", notes[0])

    def test_main_prints_the_note_as_a_warning_and_exits_0(self):
        with tempfile.TemporaryDirectory() as tmp:
            out, buf = os.path.join(tmp, "out"), io.StringIO()
            with mock.patch.dict(os.environ, {"GITHUB_OUTPUT": out, "VM_HOST": "cloudflare", "VM_DOMAIN": "new.example"}), \
                    mock.patch.object(hosting.live, "live_meta", return_value=("none", None)), \
                    mock.patch("sys.argv", ["hosting.py", "route"]), contextlib.redirect_stdout(buf):
                self.assertEqual(hosting.main(), 0)
            self.assertIn("::warning title=Hosting::", buf.getvalue())

    def test_the_forwarder_points_at_the_domain_only_when_the_domain_serves_the_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(hosting.HostingError):
                hosting.forward({"VM_HOST": "cloudflare", "VM_DOMAIN": "new.example"}, tmp, read=serving(pages="ok", domain="none"))
            url = hosting.forward({"VM_HOST": "cloudflare", "VM_DOMAIN": "new.example"}, tmp, read=serving(pages="none", domain="ok"))
            self.assertEqual(url, "https://new.example")
