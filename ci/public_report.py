#!/usr/bin/env python3
"""Print gate outcomes and counts that are safe in public workflow logs, artifacts and issues."""
import json
import sys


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


if __name__ == "__main__":
    report(sys.argv[1])
