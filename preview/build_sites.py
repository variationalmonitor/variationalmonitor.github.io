#!/usr/bin/python3
"""Turn a built preview copy of the site into the $VAR launch rehearsal, in place.

    bash <scratch>/build_preview.sh <worktree> <out>          the site and its data, as the publish job builds them
    /usr/bin/python3 preview/build_sites.py --into <out> [--file preview/var-rehearsal-day1.json]

Copies the rehearsal file (preview/var-rehearsal.json unless --file names another written by preview/rehearsal.py) to
<out>/preview/var-rehearsal.json and adds <meta name="vm-preview" content="var_live=preview/var-rehearsal.json"> to
every page file of the copy (<out>/index.html, each <path>/index.html and 404.html): the switch site/js/data.js reads,
which serves that file in place of data/var_live.json, so the $VAR page draws its launch state from a past launch. Refuses a folder inside the repository, so a preview copy can never sit where the publish job packages from
(it packages site/, which never holds the switch or the file: tests/test_rehearsal_not_shipped.py and the gate).
Serve the folder with any static server and open #/token/var.
"""
import argparse
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
REHEARSAL = HERE / "var-rehearsal.json"
SWITCH = '<meta name="vm-preview" content="var_live=preview/var-rehearsal.json">'
ANCHOR = '<meta name="referrer" content="no-referrer">'


def place(out: Path, rehearsal: Path = REHEARSAL):
    out, rehearsal = out.resolve(), rehearsal.resolve()
    if rehearsal.parent != HERE or not rehearsal.name.startswith("var-rehearsal") or rehearsal.suffix != ".json":
        sys.exit("the rehearsal file must be a preview/var-rehearsal*.json (%s)" % rehearsal)
    if out == ROOT or ROOT in out.parents:
        sys.exit("refusing to write a preview inside the repository (%s)" % out)
    index = out / "index.html"
    if not index.exists() or not (out / "data" / "var_live.json").exists():
        sys.exit("%s is not a built preview (no index.html or data/var_live.json): run build_preview.sh first" % out)
    (out / "preview").mkdir(exist_ok=True)
    shutil.copy2(rehearsal, out / "preview" / REHEARSAL.name)
    pages = [index] + sorted(p for p in out.rglob("*.html") if p != index and "preview" not in p.relative_to(out).parts)
    placed = 0
    for page in pages:
        html = page.read_text(encoding="utf-8")
        if SWITCH in html or ANCHOR not in html:
            continue
        page.write_text(html.replace(ANCHOR, ANCHOR + "\n  " + SWITCH, 1), encoding="utf-8")
        placed += 1
    if SWITCH not in index.read_text(encoding="utf-8"):
        sys.exit("index.html changed shape: no referrer meta to place the switch after")
    print("rehearsal %s placed in %s (%d page files)" % (rehearsal.name, out, placed))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--into", required=True, help="a preview copy built by build_preview.sh (outside the repository)")
    ap.add_argument("--file", default=str(REHEARSAL), help="the rehearsal file to serve (a preview/var-rehearsal*.json)")
    args = ap.parse_args()
    place(Path(args.into), Path(args.file))


if __name__ == "__main__":
    main()
