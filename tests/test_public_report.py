import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

from ci.public_report import report


class PublicReportTests(unittest.TestCase):
    def render(self, value):
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(io.StringIO()) as output:
            path = Path(folder) / 'report.json'
            path.write_text(json.dumps(value))
            report(path)
            return output.getvalue()

    def test_only_fixed_failure_labels_and_counts_leave_the_job(self):
        private = 'https://private.invalid/\n::error:: secret'
        duplicate = 'residency: no headline figure on two charts or tiles of the same page (rendered)'
        rows = [{'section': 'page', 'name': duplicate, 'details': [private]},
                {'section': 'page', 'name': duplicate + private}, {'section': 'page', 'name': [private]},
                {'section': 'history', 'name': duplicate, 'details': [private]}, None, private]
        self.assertEqual(self.render(dict(numbers_ok=False, page_ok=False, blocking=rows, warnings=[private])),
                         '- Numbers — failed\n- Rendered page — failed\n- Blocking checks — 6\n- Warnings — 1\n'
                         '- Duplicate figures — 1\n- Other page checks — 2\n')

    def test_var_review_names_only_the_fixed_warning(self):
        warning = dict(section="identities", name="VAR unlock schedule", details=["private text"])
        out = self.render(dict(warnings=[warning, dict(warning, name="private text")]))
        self.assertEqual(out.count("VAR terms need review"), 1)
        self.assertNotIn("private text", out)

    def test_success_and_malformed_verdict_are_safe(self):
        self.assertEqual(self.render(dict(numbers_ok=True, page_ok=True, blocking=[], warnings=[])),
                         '- Numbers — passed\n- Rendered page — passed\n- Blocking checks — 0\n- Warnings — 0\n')
        self.assertEqual(self.render([{'name': 'secret'}]), 'Gate did not produce a result.\n')
