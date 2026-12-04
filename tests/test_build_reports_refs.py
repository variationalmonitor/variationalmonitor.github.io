"""pipeline/build_reports.py names only what its report modules define: a name removed from a module (spreads.TOLERANCE,
4 Dec 2026) failed the hourly reports build at run time, which no other test reached."""
import os
import re
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Refs(unittest.TestCase):
    def test_every_module_attribute_the_reports_build_reads_exists(self):
        with open(os.path.join(ROOT, "pipeline", "build_reports.py"), encoding="utf-8") as fh:
            text = fh.read()
        m = re.search(r"^from reports import ([^#\n]+)", text, re.M)
        # the code only: comments, docstrings and strings name files (financials.json), not attributes
        code = re.sub(r'"""[\s\S]*?"""', "", text)
        code = re.sub(r"#[^\n]*", "", code)
        code = re.sub(r'"(?:\\.|[^"\\\n])*"' + "|'(?:\\\\.|[^'\\\\\\n])*'", '""', code)
        mods = [x.strip() for x in m.group(1).split(",")]
        # the pipeline's own `reports` package, apart from any other test's modules of the same names (as test_var_treasury)
        own = lambda k: k in ("reports", "sources") or k.startswith(("reports.", "sources."))
        saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
        saved = list(sys.path)
        sys.path[:] = [os.path.join(ROOT, "pipeline")] + [p for p in sys.path if os.path.abspath(p or ".") != os.path.join(ROOT, "tools")]
        try:
            import importlib
            missing = []
            for name in mods:
                mod = importlib.import_module("reports." + name)
                for attr in sorted(set(re.findall(r"\b%s\.([A-Za-z_]\w*)" % re.escape(name), code))):
                    if not hasattr(mod, attr):
                        missing.append("%s.%s" % (name, attr))
        finally:
            sys.path[:] = saved
            for k in [k for k in sys.modules if own(k)]:
                del sys.modules[k]
            sys.modules.update(saved_modules)
        self.assertEqual(missing, [])


if __name__ == "__main__":
    unittest.main()
