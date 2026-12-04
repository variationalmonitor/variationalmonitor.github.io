#!/usr/bin/python3
"""The agreement fixture: two recorded bases of the rehearsal and every transfer between them, for
tests/var-agree.test.mjs, which applies the transfers to the first base in the browser's own code and compares its figures
with the second base, to the token.

    /usr/bin/python3 preview/agree_fixture.py --base-a <base> --recipients-a <file> --replay <a to b> --base-b <base>

Each input is written by preview/rehearsal.py (--as-of A with --recipients; --as-of A --replay-until B; --as-of B).
Writes tests/fixtures/var_agree.json.gz: base A, its recipients file, the replay's minutes (transfers only; its tier two
and the venue's candles are left out) and of base B the figures the browser keeps.
"""
import argparse
import gzip
import json
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "tests" / "fixtures" / "var_agree.json.gz"
KEEP_B = ["as_of", "genesis", "did", "bands", "top", "burn"]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for k in ("--base-a", "--recipients-a", "--replay", "--base-b"):
        ap.add_argument(k, required=True)
    a = ap.parse_args()
    load = lambda p: json.loads(Path(p).read_text(encoding="utf-8"))
    replay = load(a.replay)
    replay.pop("tier2", None)
    f = replay["fields"]
    # each minute's own time and transfers; the venues' candles left out (whatever fields follow the transfers)
    keep = lambda m: [m[i] if k in ("minute", "transfers") else None for i, k in enumerate(f)]
    replay["minutes"] = [keep(m) for m in replay["minutes"]]
    base_b = load(a.base_b)
    doc = {"base_a": load(a.base_a), "recipients_a": load(a.recipients_a), "replay": replay, "base_b": {k: base_b[k] for k in KEEP_B}}
    OUT.write_bytes(gzip.compress(json.dumps(doc, separators=(",", ":")).encode(), 9))
    print("wrote %s (%.0f KB): %d minutes, %d transfers" % (OUT, OUT.stat().st_size / 1e3, len(replay["minutes"]),
                                                             sum(len(m[f.index("transfers")] or []) for m in replay["minutes"])))


if __name__ == "__main__":
    main()
