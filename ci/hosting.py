#!/usr/bin/env python3
"""Where the site is served. Python standard library only.

    ci/hosting.py route                 read VM_HOST and VM_DOMAIN; write pages, cloudflare, domain and site_url to
                                        $GITHUB_OUTPUT (publish.yml picks the deploy jobs and the gate's SITE_URL)
    ci/hosting.py forward --out DIR     write the forwarder (forward/index.html pointed at the new address) to DIR as
                                        index.html and 404.html (forward.yml deploys it to GitHub Pages): an old
                                        address's path, query and #/ route go on unchanged, and the new address turns
                                        a #/ route into its path (site/js/route.js)

VM_HOST     unset or empty   GitHub Pages only
            both             GitHub Pages and Cloudflare
            cloudflare       Cloudflare only
VM_DOMAIN   the site's own domain on Cloudflare, a bare host name such as example.com; required with both or cloudflare,
            and with VM_HOST unset read only as a place the last build may be (a malformed one is then ignored)

SITE_URL, the address whose deployed files the gate compares history with (ci/live.py), is where the last build is,
not only where this run deploys (review of 5 Dec 2026): the gate fails on an address that serves no build (audit B10),
and after forward.yml the Pages address serves only the forwarder. So `route` reads the candidates in order (the
addresses this run deploys to first: unset and both Pages then https://<VM_DOMAIN>, cloudflare the reverse) and takes
the first that serves a v2 build (ci/live.py's state ok). None does: the first one that cannot be read (state error;
it may hold the build, and the gate fails on it until it answers), else the first candidate, with a warning that a
first deployment is passed only by hand (`ci/standby.py rehearse --deploy --first-deploy` on the owner's Mac, which
gates with qa/gate.py --first-deploy and deploys to Cloudflare); until then the gate holds every deploy and says so.

Any other VM_HOST, or a missing or malformed VM_DOMAIN with both or cloudflare, exits 1: nothing is guessed. `forward`
needs a build at https://<VM_DOMAIN> itself (state ok), so the old address never forwards to an empty site.
"""
import argparse
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import live  # noqa: E402  (ci/live.py: reads a deployed site)

PAGES_URL = "https://variationalmonitor.github.io"
MODES = ("", "both", "cloudflare")
TEMPLATE = os.path.join(ROOT, "forward", "index.html")
PLACEHOLDER = "__SITE_URL__"
DOMAIN_RE = re.compile(r"^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$")


class HostingError(Exception):
    pass


def domain_of(raw):
    """The bare host name in VM_DOMAIN, lower case, or HostingError."""
    domain = (raw or "").strip().lower()
    if not domain:
        raise HostingError("VM_DOMAIN is not set")
    if "://" in domain or "/" in domain or ":" in domain:
        raise HostingError("VM_DOMAIN must be a bare host name such as example.com, not %r" % raw)
    if not DOMAIN_RE.match(domain) or domain.endswith(".github.io") or domain.endswith(".workers.dev"):
        raise HostingError("VM_DOMAIN %r is not a usable domain" % raw)
    return domain


def live_state(site_url, read=None):
    """ci/live.py's state for site_url: ok (a v2 build), none (no build there), invalid (an answer that is not a v2
    build's meta.json) or error (could not be read)."""
    if read is None:
        def read(url):
            live.BASE = url
            return live.live_meta()[0]
    return read(site_url)


FIRST_DEPLOY = ("a first deployment is passed only by hand: on the owner's Mac, /usr/bin/python3 "
                "~/variational-monitor-standby/code/ci/standby.py rehearse --deploy --first-deploy (it gates with "
                "qa/gate.py --first-deploy and deploys to Cloudflare); until a build is there the gate holds every deploy")


def site_url(candidates, read=None, notes=None):
    """The first candidate address that serves a v2 build; else the first that cannot be read (it may hold one); else
    the first, with a note of what the operator does."""
    states = []
    for url in candidates:              # read in order, and no further than the first that serves a build
        states.append((url, live_state(url, read)))
        if states[-1][1] == "ok":
            return url
    for url, state in states:
        if state == "error":
            return url
    if notes is not None:
        notes.append("no address serves a Variational Monitor build (%s): the gate has no deployed history to compare with; %s"
                     % ("; ".join("%s %s" % pair for pair in states), FIRST_DEPLOY))
    return candidates[0]


def route(env, read=None, notes=None):
    """{"pages", "cloudflare", "domain", "site_url"} from the repository variables, or HostingError. `notes` receives
    what the operator should know (printed as a warning by main)."""
    mode = (env.get("VM_HOST") or "").strip().lower()
    if mode not in MODES:
        raise HostingError("VM_HOST is %r; it must be unset, both or cloudflare" % env.get("VM_HOST"))
    if mode == "":
        try:
            extra = ["https://" + domain_of(env.get("VM_DOMAIN"))] if (env.get("VM_DOMAIN") or "").strip() else []
        except HostingError:
            extra = []      # with VM_HOST unset a malformed VM_DOMAIN changes nothing, as before
        return {"pages": "1", "cloudflare": "0", "domain": "", "site_url": site_url([PAGES_URL] + extra, read, notes)}
    domain = domain_of(env.get("VM_DOMAIN"))
    own = "https://" + domain
    if mode == "both":
        return {"pages": "1", "cloudflare": "1", "domain": domain, "site_url": site_url([PAGES_URL, own], read, notes)}
    return {"pages": "0", "cloudflare": "1", "domain": domain, "site_url": site_url([own, PAGES_URL], read, notes)}


def forwarder(site_url, template=TEMPLATE):
    """The forwarder page with the new address filled in."""
    with open(template) as fh:
        html = fh.read()
    if PLACEHOLDER not in html:
        raise HostingError("%s has no %s placeholder" % (template, PLACEHOLDER))
    return html.replace(PLACEHOLDER, site_url)


def forward(env, out, read=None, template=TEMPLATE):
    mode = (env.get("VM_HOST") or "").strip().lower()
    if mode != "cloudflare":
        raise HostingError("VM_HOST is %r: forward the old address only after it is cloudflare, or the next hourly "
                           "publish deploys the site over the forwarder" % env.get("VM_HOST"))
    target = "https://" + route(env, read)["domain"]
    if live_state(target, read) != "ok":
        raise HostingError("%s does not serve a build that can be read; not forwarding to it" % target)
    html = forwarder(target, template)
    os.makedirs(out, exist_ok=True)
    for name in ("index.html", "404.html"):
        with open(os.path.join(out, name), "w") as fh:
            fh.write(html)
    return target


def write_outputs(values):
    target = os.environ.get("GITHUB_OUTPUT")
    lines = "".join("%s=%s\n" % (k, values[k]) for k in sorted(values))
    if target:
        with open(target, "a") as fh:
            fh.write(lines)
    sys.stdout.write(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("route")
    p = sub.add_parser("forward")
    p.add_argument("--out", required=True)
    args = parser.parse_args()
    try:
        if args.cmd == "route":
            notes = []
            values = route(os.environ, notes=notes)
            for note in notes:
                print("::warning title=Hosting::%s" % note)
            write_outputs(values)
        else:
            print("forwarder written to %s, pointing at %s" % (args.out, forward(os.environ, args.out)))
    except HostingError as exc:
        print("::error::%s" % exc)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
