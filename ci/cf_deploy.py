#!/usr/bin/env python3
"""Deploy the site to Cloudflare (the assets-only Worker in hosting/wrangler.toml). Python standard library only.

    ci/cf_deploy.py --site DIR --domain D [--store STORE] [--message M] [--dry-run] [--login]

DIR is the folder packaged for GitHub Pages, unpacked. With --store (a checkout of the data branch) the store's files
are added under DIR/store/ with a manifest (ci/store_copy.py), so the Cloudflare copy alone can rebuild the site.

The store copy is never the reason the site's deploy fails or is late:
  - packing it is best effort: any error, or Cloudflare's file limits, means a warning and fewer or no store files;
  - when the store's new or changed bytes against the live manifest (D/store/manifest.json) pass 20 MB, or that
    manifest cannot be read (the first copy), the site is deployed alone first and the store follows in a second
    deploy;
  - when a deploy with the store fails, the site is deployed again without it.
Exit status: 1 when the site itself could not be deployed (the run turns red), else 0; store problems are warnings.

Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (repository secrets) and the pinned wrangler from
`npm ci --prefix hosting`. wrangler's output passes through a filter that hides e-mail addresses (on an
authentication error it may print the token owner's, and this repository's logs are public); Actions masks the secrets.
--login deploys with wrangler's own login on the machine instead of a token (ci/standby.py on the owner's Mac): it needs
CLOUDFLARE_ACCOUNT_ID and refuses to run while CLOUDFLARE_API_TOKEN is set, so the two ways never mix.
"""
import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import store_copy  # noqa: E402

CONFIG = os.path.join(ROOT, "hosting", "wrangler.toml")
WRANGLER = os.path.join(ROOT, "hosting", "node_modules", ".bin", "wrangler")
INLINE_LIMIT = 20 * 1000 * 1000      # store bytes to upload above which the site goes first
SITE_TIMEOUT_S = 8 * 60
WITH_STORE_TIMEOUT_S = 4 * 60        # a deploy that carries the store; on timeout the site is deployed alone
STORE_TIMEOUT_S = 15 * 60            # the store's own deploy, after the site is live
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}")


def log(msg):
    print(msg, flush=True)


def warn(msg):
    print("::warning title=Cloudflare deploy::%s" % msg, flush=True)


def error(msg):
    print("::error title=Cloudflare deploy::%s" % msg, flush=True)


def redact(line):
    return EMAIL.sub("[e-mail hidden]", line)


def wrangler(args, folder, domain, message, timeout, dry_run, label):
    """Run one wrangler deploy of folder; True on success. Output is streamed through redact()."""
    cmd = [args.wrangler, "deploy", "--config", args.config, "--assets", folder, "--domain", domain]
    if message:
        cmd += ["--message", message]
    if dry_run:
        cmd.append("--dry-run")
    env = dict(os.environ, WRANGLER_SEND_METRICS="false", CI="true")
    log("::group::wrangler deploy (%s)" % label)
    start = time.time()
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                env=env, text=True, errors="replace", start_new_session=True)
    except OSError as exc:
        log("::endgroup::")
        error("could not start wrangler (%s): run npm ci --prefix hosting first" % exc)
        return False
    # a silent hang is killed too, with every process wrangler started (they would hold its output open)
    watchdog = threading.Timer(timeout, kill_group, [proc])
    watchdog.start()
    try:
        for line in proc.stdout:
            sys.stdout.write(redact(line))
        proc.wait()
    finally:
        watchdog.cancel()
    sys.stdout.flush()
    log("::endgroup::")
    took = time.time() - start
    if proc.returncode == 0:
        log("deploy (%s) done in %.0f s" % (label, took))
        return True
    log("deploy (%s) failed after %.0f s (%s)" % (label, took, "timed out" if took >= timeout else
                                                    "exit %s" % proc.returncode))
    return False


def kill_group(proc):
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except OSError:
        proc.kill()


def live_manifest(domain, timeout=15):
    url = "https://%s/%s/%s?t=%d" % (domain, store_copy.FOLDER, store_copy.MANIFEST, int(time.time()))
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "variational-monitor-deploy", "Cache-Control": "no-cache"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, OSError, ValueError):
        return None


def pack_store(store, site):
    """The manifest when the store was copied into site/store/, else None (warned, and site/store/ removed)."""
    try:
        return store_copy.pack(store, site)
    except Exception as exc:  # noqa: BLE001  (the store copy must never stop the site's deploy)
        warn("the store copy was left out of this deploy: %s" % exc)
        drop_store(site)
        return None


def drop_store(site):
    target = os.path.join(site, store_copy.FOLDER)
    if os.path.isdir(target) and not os.path.islink(target):
        shutil.rmtree(target, ignore_errors=True)


def deploy(args, fetch_live=live_manifest):
    site, domain, dry = args.site, args.domain, args.dry_run
    if not dry:
        login = getattr(args, "login", False)
        if login and os.environ.get("CLOUDFLARE_API_TOKEN"):
            error("--login deploys with wrangler's own login; CLOUDFLARE_API_TOKEN must not be set")
            return 1
        for name in ("CLOUDFLARE_ACCOUNT_ID",) if login else ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"):
            if not os.environ.get(name):
                error("%s is not set (%s)" % (name, "from `wrangler whoami`" if login else "a repository secret"))
                return 1
    if not domain:
        error("no domain: set the repository variable VM_DOMAIN")
        return 1
    for rel in ("index.html", os.path.join("data", "meta.json")):
        if not os.path.isfile(os.path.join(site, rel)):
            error("%s has no %s: not a built site" % (site, rel))
            return 1
    if os.path.lexists(os.path.join(site, store_copy.FOLDER)):
        warn("the site already has a %s/ path; deploying it without the store copy" % store_copy.FOLDER)
        args.store = None

    manifest = pack_store(args.store, site) if args.store else None
    if manifest is None:
        return 0 if wrangler(args, site, domain, args.message, SITE_TIMEOUT_S, dry, "site") else 1

    pending = None if dry else store_copy.changed_bytes(manifest, fetch_live(domain))
    if pending is not None and pending <= INLINE_LIMIT:
        log("store copy: %.1f MB new or changed since the live copy; deploying it with the site" % (pending / 1e6))
        if wrangler(args, site, domain, args.message, WITH_STORE_TIMEOUT_S, dry, "site and store"):
            return 0
        warn("the deploy with the store copy failed; deploying the site without it")
        drop_store(site)
        return 0 if wrangler(args, site, domain, args.message, SITE_TIMEOUT_S, dry, "site") else 1

    why = "no live copy could be read" if pending is None else "%.1f MB to upload" % (pending / 1e6)
    log("store copy: %s; the site goes first, the store in a second deploy" % why)
    held = site.rstrip("/") + ".store-held"
    shutil.rmtree(held, ignore_errors=True)
    shutil.move(os.path.join(site, store_copy.FOLDER), held)
    if not wrangler(args, site, domain, args.message, SITE_TIMEOUT_S, dry, "site"):
        return 1
    shutil.move(held, os.path.join(site, store_copy.FOLDER))
    message = (args.message + ", store copy") if args.message else "store copy"
    if not wrangler(args, site, domain, message, STORE_TIMEOUT_S, dry, "site and store"):
        warn("the site is deployed but its store copy is not; the next deploy tries again")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--site", required=True, help="the unpacked folder packaged for GitHub Pages")
    parser.add_argument("--domain", required=True)
    parser.add_argument("--store", default="", help="a checkout of the data branch; empty: no store copy")
    parser.add_argument("--message", default="")
    parser.add_argument("--dry-run", action="store_true", help="wrangler --dry-run; no secrets, no live manifest")
    parser.add_argument("--login", action="store_true",
                        help="wrangler's own login instead of CLOUDFLARE_API_TOKEN (the standby on the owner's Mac)")
    parser.add_argument("--wrangler", default=WRANGLER)
    parser.add_argument("--config", default=CONFIG)
    args = parser.parse_args()
    if args.store and not os.path.isdir(args.store):
        warn("no store checkout at %s; deploying the site without the store copy" % args.store)
        args.store = ""
    return deploy(args)


if __name__ == "__main__":
    sys.exit(main())
