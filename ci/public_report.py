#!/usr/bin/env python3
"""Print gate outcomes and counts that are safe in public workflow logs, artifacts and issues."""
import json
import sys


# Only count known verdicts. Neither the check names nor their free-form
# diagnostics are safe to echo from job scratch into a public issue.
PAGE_FAILURES = {
    "residency: no headline figure on two charts or tiles of the same page (rendered)": "Duplicate figures",
    "page: single-report amounts agree with the reported statement": "Statement mismatch",
    "page: no empty card where data exists": "Empty cards",
    "page: no chart without a point": "Empty charts",
    "page: no horizontal page scroll": "Page overflow",
    "page: no layout shift over the budget on any route, at a phone and a desktop width": "Layout shift",
    "page: no console error, page error or failed request": "Browser errors",
    "page: no card control offers two options that draw the same figures": "Repeated control options",
    "qa/render.mjs": "Browser runner",
}


def report(path):
    try:
        with open(path) as source:
            doc = json.load(source)
        if not isinstance(doc, dict):
            raise ValueError("invalid gate result")
    except (OSError, ValueError):
        print("Gate did not produce a result.")
        return
    for field, label in (("numbers_ok", "Numbers"), ("page_ok", "Rendered page")):
        state = doc.get(field)
        print("- %s — %s" % (label, "passed" if state is True else "failed" if state is False else "unavailable"))
    for field, label in (("blocking", "Blocking checks"), ("warnings", "Warnings")):
        rows = doc.get(field)
        if isinstance(rows, list):
            print("- %s — %d" % (label, len(rows)))
    warnings = doc.get("warnings")
    if isinstance(warnings, list) and any(isinstance(w, dict) and w.get("section") == "identities"
                                          and w.get("name") == "VAR unlock schedule" for w in warnings):
        print("- VAR terms need review. Unverified dates and amounts withheld.")
    if isinstance(doc.get("blocking"), list):
        counts = {}
        for row in doc["blocking"]:
            if not isinstance(row, dict) or row.get("section") != "page":
                continue
            name = row.get("name")
            label = PAGE_FAILURES.get(name, "Other page checks") if isinstance(name, str) else "Other page checks"
            counts[label] = counts.get(label, 0) + 1
        for label, count in sorted(counts.items()):
            print("- %s — %d" % (label, count))


if __name__ == "__main__":
    report(sys.argv[1])
