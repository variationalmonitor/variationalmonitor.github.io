#!/usr/bin/env python3
"""Point every literal of the site's address at its new domain. Python standard library only. Run it once, at the
switch to Cloudflare, from the repository root:

    python3 hosting/set_address.py example.com

It rewrites the old address in the files below and nowhere else, all or nothing: if any file does not hold the
literals it expects (someone changed it), nothing is written and it says which file. The repository's own name
(github.com/variationalmonitor/variationalmonitor.github.io) is not the site's address and is never touched.

    site/index.html         og:url, og:image and twitter:image: what a link preview shows
    qa/og/card.html         the address printed on the link-preview card (site/og.png)
    ci/live.py              the default address a local gate rehearsal compares against
    watch/wrangler.toml     the address the watch Worker reads (deploy it again from watch/ afterwards)

site/og.png is a picture of qa/og/card.html, so it still shows the old address until it is drawn again, after a build
has written site/data/volume_daily.json (for example the rehearsal in AGENTS.md with VM_SITE_DATA unset):

    (cd qa && npm ci) && node qa/og/make.mjs      # needs Google Chrome; then look at site/og.png and commit it

Afterwards it lists what still names the old address, for a person to read: README.md and AGENTS.md describe the site,
ci/hosting.py keeps it as the GitHub Pages address (VM_HOST unset), the workflows' comments and the tests.
"""
import importlib.util
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OLD_HOST = "variationalmonitor.github.io"
OLD_URL = "https://" + OLD_HOST
# file: (literals with https://, bare host names)
TARGETS = {
    "site/index.html": (3, 0),
    "qa/og/card.html": (0, 1),
    "ci/live.py": (2, 0),
    "watch/wrangler.toml": (1, 0),
}
# the bare host name, not inside a longer name or a path such as github.com/variationalmonitor/<this>
BARE = re.compile(r"(?<![\w./-])" + re.escape(OLD_HOST) + r"(?![\w-])")
URL = re.compile(re.escape(OLD_URL) + r"(?![\w.-])")


def _domain_of():
    spec = importlib.util.spec_from_file_location("hosting_for_address", os.path.join(ROOT, "ci", "hosting.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.domain_of, mod.HostingError


def rewrite(text, domain):
    """(new text, number of URLs, number of bare host names) for one file's text."""
    text, urls = URL.subn("https://" + domain, text)
    text, bare = BARE.subn(domain, text)
    return text, urls, bare


def set_address(domain, root=ROOT, targets=TARGETS):
    """Rewrite every target or none; returns the files written. Raises ValueError naming a file that does not hold
    exactly the literals expected."""
    planned = {}
    for rel, (want_urls, want_bare) in targets.items():
        path = os.path.join(root, rel)
        with open(path, encoding="utf-8") as fh:
            old = fh.read()
        new, urls, bare = rewrite(old, domain)
        if (urls, bare) != (want_urls, want_bare):
            raise ValueError("%s holds %d address(es) and %d bare host name(s), not the %d and %d expected; nothing "
                             "was written" % (rel, urls, bare, want_urls, want_bare))
        planned[path] = new
    for path, new in planned.items():
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(new)
    return sorted(os.path.relpath(p, root) for p in planned)


def leftovers(root=ROOT):
    try:
        out = subprocess.run(["git", "-C", root, "grep", "-n", "-I", "-F", OLD_HOST, "--", ".", ":!public", ":!tools",
                              ":!config"], capture_output=True, text=True, timeout=60)
        return [line for line in out.stdout.splitlines() if line]
    except (OSError, subprocess.SubprocessError):
        return []


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 1:
        print(__doc__)
        return 2
    domain_of, HostingError = _domain_of()
    try:
        domain = domain_of(argv[0])
        written = set_address(domain)
    except (HostingError, ValueError) as exc:
        print("error: %s" % exc)
        return 1
    print("set the address to https://%s in %s" % (domain, ", ".join(written)))
    print("next: draw site/og.png again (node qa/og/make.mjs, see this file's header), then deploy watch/ again")
    rest = leftovers()
    if rest:
        print("still naming %s (read, do not rewrite blindly):" % OLD_HOST)
        for line in rest:
            print("  " + line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
