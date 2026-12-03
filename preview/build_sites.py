#!/usr/bin/python3
"""Turn a built preview copy of the site into the $VAR launch rehearsal, in place.

    bash <scratch>/build_preview.sh <worktree> <out>          the site and its data, as the publish job builds them
    /usr/bin/python3 preview/build_sites.py --into <out> [--file <rehearsal>] [--replay <file>] [--recipients <file>]
                                            [--wallets <folder>] [--start <name>]

Copies the rehearsal file (preview/var-rehearsal.json unless --file names another written by preview/rehearsal.py) to
<out>/preview/var-rehearsal.json and adds <meta name="vm-preview" content="var_live=preview/var-rehearsal.json"> to
every page file of the copy (<out>/index.html, each <path>/index.html and 404.html): the switch site/js/data.js reads,
which serves that file in place of data/var_live.json, so the $VAR page draws its launch state from a past launch.
Optionally also a replay of the launch (preview/var-replay.json, <meta name="vm-replay">), the recipients file the
browser applies transfers with (preview/var-recipients.json, <meta name="vm-recipients">) and the wallet lookup files
(preview/var-wallets/, <meta name="vm-wallets">), each written by preview/rehearsal.py. With --start <name> the same
files go under preview/<name>/ instead, a second start of the rehearsal that `?start=<name>` in the address reads; the
page files' switches are left as the first placing set them.

Refuses a folder inside the repository, so a preview copy can never sit where the publish job packages from (it
packages site/, which never holds the switch or the files: tests/test_rehearsal_not_shipped.py and the gate). Serve the
folder with any static server and open /token/var.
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
RECIPIENTS = '<meta name="vm-recipients" content="preview/var-recipients.json">'
WALLETS = '<meta name="vm-wallets" content="preview/var-wallets/">'
ANCHOR = '<meta name="referrer" content="no-referrer">'


def place(out: Path, rehearsal: Path = REHEARSAL, replay: Path = None, recipients: Path = None, wallets: Path = None,
          start: str = None):
    out, rehearsal = out.resolve(), rehearsal.resolve()
    try:
        is_rehearsal = bool(json.loads(rehearsal.read_text(encoding="utf-8")).get("rehearsal"))
    except (OSError, ValueError, AttributeError):
        is_rehearsal = False
    if not is_rehearsal:
        sys.exit("the rehearsal file must be one preview/rehearsal.py wrote, carrying \"rehearsal\" (%s)" % rehearsal)
    if out == ROOT or ROOT in out.parents:
        sys.exit("refusing to write a preview inside the repository (%s)" % out)
    if start is not None and (not start.isalnum() or not start.islower() or len(start) > 12):
        sys.exit("a second start is named by up to twelve lowercase letters or digits (%r)" % start)
    index = out / "index.html"
    if not index.exists() or not (out / "data" / "var_live.json").exists():
        sys.exit("%s is not a built preview (no index.html or data/var_live.json): run build_preview.sh first" % out)
    dest = out / "preview" / start if start else out / "preview"
    dest.mkdir(parents=True, exist_ok=True)
    shutil.copy2(rehearsal, dest / REHEARSAL.name)
    tags = [SWITCH]
    for src, name, tag in ((replay, "var-replay.json", REPLAY), (recipients, "var-recipients.json", RECIPIENTS)):
        if src:
            shutil.copy2(src, dest / name)
            tags.append(tag)
    if wallets:
        if (dest / "var-wallets").exists():
            shutil.rmtree(dest / "var-wallets")
        shutil.copytree(wallets, dest / "var-wallets")
        tags.append(WALLETS)
    if start:
        print("second start %s placed in %s" % (start, dest))
        return
    pages = [index] + sorted(p for p in out.rglob("*.html") if p != index and "preview" not in p.relative_to(out).parts)
    placed = 0
    for page in pages:
        html = page.read_text(encoding="utf-8")
        if ANCHOR not in html:
            continue
        html = "\n".join(l for l in html.split("\n") if not any('name="%s"' % n in l for n in ("vm-preview", "vm-replay", "vm-recipients", "vm-wallets")))
        page.write_text(html.replace(ANCHOR, ANCHOR + "".join("\n  " + t for t in tags), 1), encoding="utf-8")
        placed += 1
    if SWITCH not in index.read_text(encoding="utf-8"):
        sys.exit("index.html changed shape: no referrer meta to place the switch after")
    print("rehearsal %s placed in %s (%d page files)" % (rehearsal.name, out, placed))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--into", required=True, help="a preview copy built by build_preview.sh (outside the repository)")
    ap.add_argument("--file", default=str(REHEARSAL), help="the rehearsal file to serve (one preview/rehearsal.py wrote)")
    ap.add_argument("--replay", help="a replay written by preview/rehearsal.py --replay-until, played on the page")
    ap.add_argument("--recipients", help="the recipients file written by preview/rehearsal.py --recipients, beside the base")
    ap.add_argument("--wallets", help="the folder of wallet lookup files written by preview/rehearsal.py --wallets")
    ap.add_argument("--start", help="place these files as a second start of the rehearsal, read with ?start=<name>")
    args = ap.parse_args()
    opt = lambda v: Path(v) if v else None
    place(Path(args.into), Path(args.file), opt(args.replay), opt(args.recipients), opt(args.wallets), args.start)


if __name__ == "__main__":
    main()
