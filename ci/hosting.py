#!/usr/bin/env python3
"""Where the site is served. Python standard library only.

    ci/hosting.py route                 read VM_HOST and VM_DOMAIN; write pages, cloudflare, domain and site_url to
                                        $GITHUB_OUTPUT (publish.yml picks the deploy jobs and the gate's SITE_URL)
    ci/hosting.py forward --out DIR     write the forwarder (forward/index.html pointed at the new address) to DIR as
                                        index.html and 404.html (forward.yml deploys it to GitHub Pages): an old
                                        address's path, query and #/ route go on unchanged, and the new address turns
                                        a #/ route into its path (site/js/route.js)

VM_HOST     unset or empty   GitHub Pages only, SITE_URL https://variationalmonitor.github.io
            both             GitHub Pages and Cloudflare; SITE_URL unchanged
            cloudflare       Cloudflare only; SITE_URL https://<VM_DOMAIN>
VM_DOMAIN   the site's own domain on Cloudflare, a bare host name such as example.com; read only with both or cloudflare

SITE_URL is the one address whose deployed files the gate compares history with: the run's own deploy target (Pages
for unset and both, the domain for cloudflare), never another address, since an older copy elsewhere is not the
previous deployment (second review of 5 Dec 2026). Any other VM_HOST, or a missing or malformed VM_DOMAIN when it is
read, exits 1: nothing is guessed. With cloudflare the domain must serve a v2 build (ci/live.py's state ok): an address
that cannot be read (state error) is left to the gate, which holds the deploy; no build there (none or invalid) is a
first deployment, which a person starts: Publish run by hand with `first_deploy` checked (EVENT workflow_dispatch and
FIRST_DEPLOY true reach this step through its env), else `route` exits 1 and the run stops before the build. With unset
or both the gate meets the same case and says the same. `forward` needs a build at the domain (state ok), so the old
address never forwards to an empty site.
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


FIRST_DEPLOY = ("if it is a first deployment there, run Publish by hand with first_deploy checked (gh workflow run "
                "publish.yml -f first_deploy=true): every check runs but the comparison with the previous deployment, and "
                "the next run compares with this one; on the owner's Mac, ci/standby.py rehearse --deploy --first-deploy")


def first_deploy(env):
    """True only on a run a person started with first_deploy checked (the dispatch's boolean, through the step's env)."""
    return env.get("EVENT") == "workflow_dispatch" and env.get("FIRST_DEPLOY") == "true"


def route(env, read=None):
    """{"pages", "cloudflare", "domain", "site_url"} from the repository variables, or HostingError."""
    mode = (env.get("VM_HOST") or "").strip().lower()
    if mode not in MODES:
        raise HostingError("VM_HOST is %r; it must be unset, both or cloudflare" % env.get("VM_HOST"))
    if mode == "":
        return {"pages": "1", "cloudflare": "0", "domain": "", "site_url": PAGES_URL}
    domain = domain_of(env.get("VM_DOMAIN"))
    if mode == "both":
        return {"pages": "1", "cloudflare": "1", "domain": domain, "site_url": PAGES_URL}
    site_url = "https://" + domain
    state = live_state(site_url, read)
    if state in ("none", "invalid") and not first_deploy(env):
        raise HostingError("VM_HOST is cloudflare but %s serves no Variational Monitor build (%s); %s"
                           % (site_url, state, FIRST_DEPLOY))
    return {"pages": "0", "cloudflare": "1", "domain": domain, "site_url": site_url}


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
            write_outputs(route(os.environ))
        else:
            print("forwarder written to %s, pointing at %s" % (args.out, forward(os.environ, args.out)))
    except HostingError as exc:
        print("::error::%s" % exc)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
