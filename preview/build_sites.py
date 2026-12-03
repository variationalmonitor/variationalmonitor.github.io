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
import json
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
REHEARSAL = HERE / "var-rehearsal.json"
SWITCH = '<meta name="vm-preview" content="var_live=preview/var-rehearsal.json">'
REPLAY = '<meta name="vm-replay" content="preview/var-replay.json">'
WALLETS = '<meta name="vm-wallets" content="preview/var-wallets/">'
ANCHOR = '<meta name="referrer" content="no-referrer">'


def place(out: Path, rehearsal: Path = REHEARSAL, replay: Path = None, steps: Path = None, wallets: Path = None):
    """The rehearsal file and the switch; optionally a replay of the launch with the base files it reads on the way
    (served at preview/var-replay.json and preview/steps/, named by <meta name="vm-replay">) and the wallet lookup files
    (preview/var-wallets/, named by <meta name="vm-wallets">). Each comes from preview/rehearsal.py."""
    out, rehearsal = out.resolve(), rehearsal.resolve()
    try:
        is_rehearsal = bool(json.loads(rehearsal.read_text(encoding="utf-8")).get("rehearsal"))
    except (OSError, ValueError, AttributeError):
        is_rehearsal = False
    if not is_rehearsal:
        sys.exit("the rehearsal file must be one preview/rehearsal.py wrote, carrying \"rehearsal\" (%s)" % rehearsal)
    if out == ROOT or ROOT in out.parents:
        sys.exit("refusing to write a preview inside the repository (%s)" % out)
    index = out / "index.html"
    if not index.exists() or not (out / "data" / "var_live.json").exists():
        sys.exit("%s is not a built preview (no index.html or data/var_live.json): run build_preview.sh first" % out)
    (out / "preview").mkdir(exist_ok=True)
    shutil.copy2(rehearsal, out / "preview" / REHEARSAL.name)
    tags = [SWITCH]
    for name, src, tag in (("steps", steps, None), ("var-wallets", wallets, WALLETS)):
        if src:
            dest = out / "preview" / name
            if dest.exists():
                shutil.rmtree(dest)
            shutil.copytree(src, dest)
            if tag:
                tags.append(tag)
    if replay:
        shutil.copy2(replay, out / "preview" / "var-replay.json")
        tags.append(REPLAY)
    pages = [index] + sorted(p for p in out.rglob("*.html") if p != index and "preview" not in p.relative_to(out).parts)
    placed = 0
    for page in pages:
        html = page.read_text(encoding="utf-8")
        if ANCHOR not in html:
            continue
        html = "\n".join(l for l in html.split("\n") if 'name="vm-preview"' not in l and 'name="vm-replay"' not in l and 'name="vm-wallets"' not in l)
        page.write_text(html.replace(ANCHOR, ANCHOR + "".join("\n  " + t for t in tags), 1), encoding="utf-8")
        placed += 1
    if SWITCH not in index.read_text(encoding="utf-8"):
        sys.exit("index.html changed shape: no referrer meta to place the switch after")
    print("rehearsal %s placed in %s (%d page files)" % (rehearsal.name, out, placed))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--into", required=True, help="a preview copy built by build_preview.sh (outside the repository)")
    ap.add_argument("--file", default=str(REHEARSAL), help="the rehearsal file to serve (a preview/var-rehearsal*.json)")
    ap.add_argument("--replay", help="a replay written by preview/rehearsal.py --replay-until, played on the page")
    ap.add_argument("--steps", help="the folder of base files the replay reads again on the way")
    ap.add_argument("--wallets", help="the folder of wallet lookup files written by preview/rehearsal.py --wallets")
    args = ap.parse_args()
    opt = lambda v: Path(v) if v else None
    place(Path(args.into), Path(args.file), opt(args.replay), opt(args.steps), opt(args.wallets))


if __name__ == "__main__":
    main()
