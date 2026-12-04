"""The $VAR launch rehearsal (preview/) can never ship: nothing of it is in site/ or in a built data folder, the publish
job packages site/ only, the preview switch exists only in a preview copy, and the rehearsal file keeps the launch
state's contract (no valuation in it). Set VM_SITE_DATA to also check a built data folder (the gate checks every build
the same way)."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "site"
PREVIEW = ROOT / "preview"
REHEARSAL = PREVIEW / "var-rehearsal.json"
REHEARSALS = sorted(PREVIEW.glob("var-rehearsal*.json"))      # 14 April, and day one (six hours after the first trade)


def _var():
    """pipeline/reports/var.py, imported from pipeline/ (tools/ has packages of the same names), as test_var_page.py does."""
    own = lambda k: k in ("reports", "sources") or k.startswith(("reports.", "sources."))
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [str(ROOT / "pipeline")] + [p for p in sys.path if Path(p or ".").resolve() != ROOT / "tools"]
    try:
        from reports import var
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return var


def rehearsal_markers():
    """Strings that only the rehearsal carries: its token's and its distributor's addresses."""
    marks = set()
    src = (PREVIEW / "rehearsal.py").read_text(encoding="utf-8")
    marks |= {m.lower() for m in re.findall(r'^(?:TOKEN|DISTRIBUTOR) = "(0x[0-9a-fA-F]{40})"', src, re.M)}
    for f in REHEARSALS:
        doc = json.loads(f.read_text(encoding="utf-8"))
        marks |= {doc["token"]["contract"].lower(), doc["token"]["distributor"].lower()}
    return marks


def files_under(folder):
    return [p for p in Path(folder).rglob("*") if p.is_file()]


class NotShipped(unittest.TestCase):
    def folders(self):
        out = [SITE]
        if os.environ.get("VM_SITE_DATA"):
            out.append(Path(os.environ["VM_SITE_DATA"]))
        return out

    def test_no_preview_files_in_the_site(self):
        for folder in self.folders():
            for p in files_under(folder):
                rel = p.relative_to(folder)
                self.assertNotIn("preview", rel.parts, p)
                self.assertFalse(p.name.startswith("var-rehearsal"), p)

    def test_no_rehearsal_data_in_any_site_file(self):
        marks = rehearsal_markers()
        self.assertEqual(len(marks), 2)
        for folder in self.folders():
            for p in files_under(folder):
                if p.suffix not in (".json", ".html", ".js", ".css"):
                    continue
                text = p.read_text(encoding="utf-8", errors="replace")
                low = text.lower()
                for m in marks:
                    self.assertNotIn(m, low, "%s carries %s" % (p, m))
                if p.suffix == ".json":
                    doc = json.loads(text)
                    self.assertFalse(isinstance(doc, dict) and "rehearsal" in doc, p)

    def test_the_switch_is_only_in_preview_copies(self):
        html = (SITE / "index.html").read_text(encoding="utf-8")
        for name in ("vm-preview", "vm-replay", "vm-recipients", "vm-wallets"):
            self.assertNotIn('name="%s"' % name, html)
        # the replay and the wallet files are honoured only beside the var_live switch, and only under preview/
        data_js = (SITE / "js" / "data.js").read_text(encoding="utf-8")
        self.assertIn("return PREVIEW.var_live && re.test(v) ? inStart(v) : null;", data_js)
        self.assertIn("metaPath('vm-replay', /^preview\\/[a-z0-9-]+\\.json$/)", data_js)
        self.assertIn("metaPath('vm-wallets', /^preview\\/[a-z0-9-]+\\/$/)", data_js)
        self.assertIn("metaPath('vm-recipients', /^preview\\/[a-z0-9-]+\\.json$/)", data_js)
        # a second start reads from preview/<start>/ only, and only beside the switch
        self.assertIn("path.replace(/^preview\\//, `preview/${START}/`)", data_js)
        self.assertIn("export const previewStart = () => (PREVIEW.var_live ? START : null);", data_js)
        # the page honours the switch for var_live only, and only for a file under preview/
        data_js = (SITE / "js" / "data.js").read_text(encoding="utf-8")
        self.assertIn("name === 'var_live'", data_js)
        self.assertIn("/^preview\\/[a-z0-9-]+\\.json$/", data_js)

    def test_the_publish_job_packages_site_only(self):
        wf = (ROOT / ".github" / "workflows" / "publish.yml").read_text(encoding="utf-8")
        paths = re.findall(r"upload-pages-artifact@\S+[^\n]*\n\s+with:\n\s+path: (\S+)", wf)
        self.assertEqual(paths, ["site"])
        # the workflow draws link-preview images; it never names the rehearsal's folder, file or placer
        self.assertNotRegex(wf, r"preview/|var-rehearsal|var-replay|var-wallets|build_sites")
        self.assertFalse((SITE / "preview").exists())


class RehearsalFile(unittest.TestCase):
    def test_shape_is_the_launch_contract_with_no_valuation(self):
        var = _var()
        self.assertEqual([f.name for f in REHEARSALS], ["var-rehearsal-day1.json", "var-rehearsal.json"])
        for f in REHEARSALS:
            doc = json.loads(f.read_text(encoding="utf-8"))
            self.assertTrue(doc.get("rehearsal"), f)
            self.assertIsNotNone(doc.get("token"), f)
            self.assertEqual(var.check_live(doc), [], f)
            text = json.dumps(doc).lower()
            for word in ("market_cap", "fdv", "polymarket"):
                self.assertNotIn(word, text, f)

    def test_day_one_is_six_hours_after_the_first_trade(self):
        day1 = json.loads((PREVIEW / "var-rehearsal-day1.json").read_text(encoding="utf-8"))
        self.assertEqual(day1["market"]["first_trade"], "2026-03-31T12:30Z")
        self.assertEqual(day1["as_of"], "2026-03-31T18:30:00Z")
        self.assertIsNone(day1["market"]["change_24h"])           # the tile reads Since launch in the first day
        self.assertEqual(day1["burn"]["list"], [])                 # the first burn was on 3 Apr: the burn card is not drawn
        self.assertEqual(day1["burn"]["last_24h"], 0)              # and the buyback tile reads 0
        self.assertNotIn("peers", day1)                            # the perp DEX card left the live state (4 Dec 2026)
        self.assertGreater(day1["holders"]["count"], 0)

    def test_build_sites_refuses_the_repository(self):
        proc = subprocess.run([sys.executable, str(PREVIEW / "build_sites.py"), "--into", str(SITE)],
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("refusing", proc.stdout)
        self.assertNotIn('name="vm-preview"', (SITE / "index.html").read_text(encoding="utf-8"))

    def test_build_sites_places_the_file_and_the_switch_in_every_page_file(self):
        with tempfile.TemporaryDirectory() as out:
            out = Path(out)
            (out / "data").mkdir()
            (out / "data" / "var_live.json").write_text('{"as_of":"2026-12-03T00:00:00Z","token":null}')
            html = (SITE / "index.html").read_text(encoding="utf-8")
            (out / "index.html").write_text(html, encoding="utf-8")
            (out / "token" / "var").mkdir(parents=True)
            (out / "token" / "var" / "index.html").write_text(html, encoding="utf-8")
            day1 = PREVIEW / "var-rehearsal-day1.json"
            for _ in range(2):      # placing twice leaves one switch
                subprocess.run([sys.executable, str(PREVIEW / "build_sites.py"), "--into", str(out), "--file", str(day1)], check=True,
                               stdout=subprocess.PIPE)
            for page in (out / "index.html", out / "token" / "var" / "index.html"):
                self.assertEqual(page.read_text().count('<meta name="vm-preview" content="var_live=preview/var-rehearsal.json">'), 1, page)
            self.assertEqual((out / "preview" / "var-rehearsal.json").read_bytes(), day1.read_bytes())
            # a replay, the recipients file and the lookup files go under preview/ with their own switches; a second
            # start under preview/<start>/, the page files' switches as they were
            with tempfile.TemporaryDirectory() as extra:
                extra = Path(extra)
                (extra / "wallets").mkdir()
                (extra / "wallets" / "e7.json").write_text('{"rows":{}}')
                (extra / "replay.json").write_text('{"replay":"x","minutes":[]}')
                (extra / "recipients.json").write_text('{"rows":{}}')
                common = ["--file", str(day1), "--replay", str(extra / "replay.json"), "--recipients", str(extra / "recipients.json"), "--wallets", str(extra / "wallets")]
                subprocess.run([sys.executable, str(PREVIEW / "build_sites.py"), "--into", str(out)] + common, check=True, stdout=subprocess.PIPE)
                subprocess.run([sys.executable, str(PREVIEW / "build_sites.py"), "--into", str(out), "--start", "burns"] + common, check=True, stdout=subprocess.PIPE)
            page = (out / "token" / "var" / "index.html").read_text()
            for tag in ('<meta name="vm-replay" content="preview/var-replay.json">', '<meta name="vm-recipients" content="preview/var-recipients.json">',
                        '<meta name="vm-wallets" content="preview/var-wallets/">'):
                self.assertEqual(page.count(tag), 1, tag)
            for f in ("preview/var-replay.json", "preview/var-recipients.json", "preview/var-wallets/e7.json", "preview/burns/var-rehearsal.json",
                      "preview/burns/var-replay.json", "preview/burns/var-recipients.json", "preview/burns/var-wallets/e7.json"):
                self.assertTrue((out / f).exists(), f)
            proc = subprocess.run([sys.executable, str(PREVIEW / "build_sites.py"), "--into", str(out), "--file", str(SITE / "index.html")],
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
            self.assertNotEqual(proc.returncode, 0)


if __name__ == "__main__":
    unittest.main()
