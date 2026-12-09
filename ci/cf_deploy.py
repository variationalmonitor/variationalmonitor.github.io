#!/usr/bin/env python3
"""Deploy the site to Cloudflare (the assets-only Worker in hosting/wrangler.toml). Python standard library only.

    ci/cf_deploy.py --site DIR --domain D [--message M] [--dry-run] [--login]

DIR is the public site package. The deployment refuses archived inputs.

Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (repository secrets) and the pinned wrangler from
`npm ci --prefix hosting`. wrangler's output passes through a filter that hides e-mail addresses (on an
authentication error it may print the token owner's, and this repository's logs are public); Actions masks the secrets.
--login deploys with wrangler's own login on the machine instead of a token (ci/standby.py on the owner's Mac): it needs
CLOUDFLARE_ACCOUNT_ID and refuses to run while CLOUDFLARE_API_TOKEN is set, so the two ways never mix.
"""
import argparse
import os
import re
import signal
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import public_site  # noqa: E402

CONFIG = os.path.join(ROOT, "hosting", "wrangler.toml")
WRANGLER = os.path.join(ROOT, "hosting", "node_modules", ".bin", "wrangler")
SITE_TIMEOUT_S = 8 * 60
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}")


def log(msg):
    print(msg, flush=True)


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


def deploy(args):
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
    try:
        public_site.verify(site)
    except (OSError, ValueError) as exc:
        error(str(exc))
        return 1
    return 0 if wrangler(args, site, domain, args.message, SITE_TIMEOUT_S, dry, "site") else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--site", required=True, help="the unpacked folder packaged for GitHub Pages")
    parser.add_argument("--domain", required=True)
    parser.add_argument("--message", default="")
    parser.add_argument("--dry-run", action="store_true", help="wrangler --dry-run; no secrets")
    parser.add_argument("--login", action="store_true",
                        help="wrangler's own login instead of CLOUDFLARE_API_TOKEN (the standby on the owner's Mac)")
    parser.add_argument("--wrangler", default=WRANGLER)
    parser.add_argument("--config", default=CONFIG)
    args = parser.parse_args()
    return deploy(args)


if __name__ == "__main__":
    sys.exit(main())
