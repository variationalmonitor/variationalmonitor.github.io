#!/usr/bin/env python3
"""Use a repository-scoped GitHub credential for one private archive operation."""
import argparse
import base64
import hashlib
import tempfile
from email.utils import parsedate_to_datetime
import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path


URL = "https://github.com/variationalmonitor/monitor-archive.git"
REPOSITORY = "variationalmonitor/monitor-archive"
REPOSITORY_ID = 1489400303
BRANCH = "data"
METADATA_BUDGET_S = 30
METADATA_TIMEOUT_S = 8
METADATA_ATTEMPTS = 3
CLONE_ATTEMPTS = 3
CLONE_RETRY_BUDGET_S = 30
TICK_CLONE_TIMEOUT_S = 90
TICK_CHECKOUT_BUDGET_S = 150  # the timer dispatches Tick about three minutes before the boundary
TRANSIENT_HTTP = {408, 500, 502, 503, 504}
HTTP_STATUS = re.compile(r"HTTP/[0-9.]+ ([1-5][0-9]{2})(?:[ \t].*)?")
TRANSIENT_TRANSPORT = re.compile(
    r"context deadline exceeded|i/o timeout|TLS handshake timeout|connection (?:reset by peer|refused|timed out)|"
    r"temporary failure in name resolution|server misbehaving|http2: (?:client connection lost|server sent GOAWAY)|"
    r"unexpected EOF|: EOF\s*$", re.IGNORECASE,
)
# Only the Git connection diagnostics for the fixed archive URL are retryable. An
# additional line (e.g. an authentication, permission or certificate failure) blocks a retry.
CLONE_TRANSPORT = re.compile(
    r"fatal: unable to access '" + re.escape(URL) + r"/?': (?:"
    r"Failed to connect to github\.com port 443(?: after [0-9]+ ms)?: "
    r"(?:Could not connect to server|Couldn't connect to server|Connection refused|Connection timed out|Timeout was reached)|"
    r"Could not resolve host: github\.com|(?:Recv|Send) failure: Connection reset by peer)"
)


def git_env(env, token=None):
    """Disable prompts, scope authentication to the archive, and avoid persisting it in git config."""
    settings = [(f"credential.{URL}.helper", ""),
                (f"http.{URL}.followRedirects", "false")]
    if token is None:
        # The standby uses the Mac owner's existing gh login through Git's credential helper.
        settings.append((f"credential.{URL}.helper", "!gh auth git-credential"))
    else:
        auth = base64.b64encode(("x-access-token:" + token).encode()).decode("ascii")
        settings.append((f"http.{URL}.extraHeader", "AUTHORIZATION: basic " + auth))
    env = dict(env, GIT_TERMINAL_PROMPT="0", GIT_CONFIG_COUNT=str(len(settings)))
    for i, (key, value) in enumerate(settings):
        env["GIT_CONFIG_KEY_%d" % i] = key
        env["GIT_CONFIG_VALUE_%d" % i] = value
    return env


def clone_args(path):
    return ["git", "clone", "--quiet", "--depth", "1", "--single-branch", "--branch", BRANCH, URL, str(path)]


def verify_remote(path, env=None):
    """Refuse stale public clones and any checkout with a separate push destination."""
    for options in (["--all"], ["--push", "--all"]):
        proc = subprocess.run(["git", "-C", str(path), "remote", "get-url", *options, "origin"],
                              env=env, capture_output=True, text=True)
        if proc.returncode or proc.stdout.splitlines() != [URL]:
            raise ValueError("the store's origin must point only to the private archive for fetch and push")


def metadata_response(stdout):
    """Split gh api --include output without exposing headers or body to diagnostics."""
    header_block, _, body = stdout.replace("\r\n", "\n").partition("\n\n")
    first, *lines = header_block.split("\n")
    status = HTTP_STATUS.fullmatch(first)
    headers = {}
    for line in lines:
        key, _, value = line.partition(":")
        if key.lower() in {"retry-after", "x-ratelimit-remaining", "x-ratelimit-reset"}:
            headers[key.lower()] = value.strip()
    return int(status[1]) if status else None, headers, body


def retry_hint(headers):
    """Wait for both GitHub limits when supplied. Missing or invalid limits get no early retry."""
    delays = []
    now = time.time()
    retry_after = headers.get("retry-after", "")
    if re.fullmatch(r"[0-9]{1,20}", retry_after):
        delays.append(int(retry_after))
    elif "retry-after" in headers:
        try:
            date = parsedate_to_datetime(retry_after)
            if date.tzinfo is None:
                return None
            delays.append(date.timestamp() - now)
        except (TypeError, ValueError, OverflowError, OSError):
            return None
    if headers.get("x-ratelimit-remaining") == "0":
        reset = headers.get("x-ratelimit-reset", "")
        if not re.fullmatch(r"[0-9]{1,20}", reset):
            return None
        delays.append(int(reset) - now + 1)
    return max(0, *delays) if delays else None


def check_metadata(env, timeout):
    """Return the safe failure reason and minimum retry delay, or (None, None) on success."""
    try:
        result = subprocess.run(["gh", "api", "--include", "--hostname", "github.com", "repos/" + REPOSITORY],
                                env=env, capture_output=True, text=True, encoding="utf-8", errors="replace",
                                timeout=timeout)
    except subprocess.TimeoutExpired:
        return "timed out", 0
    except OSError:
        return "GitHub CLI unavailable", None

    status, headers, body = metadata_response(result.stdout)
    if status is None:
        if TRANSIENT_TRANSPORT.search(result.stderr):
            return "transport error", 0
        return "GitHub CLI returned no HTTP status", None
    if status == 200 and result.returncode == 0:
        try:
            repo = json.loads(body)
        except (ValueError, RecursionError):
            return "HTTP 200 invalid metadata", None
        if (not isinstance(repo, dict) or type(repo.get("id")) is not int or repo["id"] != REPOSITORY_ID
                or repo.get("full_name") != REPOSITORY or repo.get("private") is not True
                or repo.get("visibility") != "private"):
            return "HTTP 200 identity or visibility mismatch", None
        return None, None

    reason = "HTTP %d" % status
    if status == 403 and "resource not accessible by" in body.lower():
        return reason, None
    rate_limited = status == 429 or (status == 403 and ("retry-after" in headers
                   or headers.get("x-ratelimit-remaining") == "0" or "rate limit" in body.lower()))
    if rate_limited or status in TRANSIENT_HTTP:
        delay = retry_hint(headers)
        # GitHub asks for at least a minute without a usable rate-limit hint, outside this capture budget.
        if delay is None:
            delay = 60 if rate_limited or "retry-after" in headers or headers.get("x-ratelimit-remaining") == "0" else 0
        return reason + (" rate limited" if rate_limited else ""), delay
    return reason, None


def require_private(env, token=None, *, deadline=None):
    """Confirm the archive's immutable identity and visibility before moving private data."""
    metadata_env = dict(env, GH_PROMPT_DISABLED="1")
    if token is not None:
        metadata_env["GH_TOKEN"] = token
    metadata_deadline = time.monotonic() + METADATA_BUDGET_S
    deadline = metadata_deadline if deadline is None else min(deadline, metadata_deadline)
    reason, attempts = "lookup budget elapsed", 0
    for attempt in range(1, METADATA_ATTEMPTS + 1):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        attempts = attempt
        reason, delay = check_metadata(metadata_env, min(METADATA_TIMEOUT_S, remaining))
        if reason is None:
            return
        if delay is None or attempt == METADATA_ATTEMPTS:
            break
        delay = max(delay, 2 ** (attempt - 1))
        if delay >= deadline - time.monotonic():
            break
        time.sleep(delay)
    raise ValueError("could not verify the private archive's repository identity and visibility "
                     "(repository metadata: %s after %d attempt%s)" % (reason, attempts, "" if attempts == 1 else "s"))


def install_clone(checkout, store):
    """Reserve the destination exclusively; replace only the empty directory we created."""
    try:
        store.mkdir(mode=0o700)
    except FileExistsError:
        raise ValueError("private archive clone destination already exists") from None
    reserved = store.lstat()
    try:
        os.replace(checkout, store)
    except OSError:
        try:
            current = store.lstat()
            if (current.st_dev, current.st_ino) == (reserved.st_dev, reserved.st_ino):
                store.rmdir()
        except OSError:
            pass
        raise ValueError("could not install the verified private archive clone") from None


def tick_clone(checkout, git, timeout):
    """A stalled clone must not occupy Tick's single runner through the following boundary."""
    cmd = clone_args(checkout)
    with subprocess.Popen(cmd, env=git, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          text=True, encoding="utf-8", errors="replace", start_new_session=True) as proc:
        try:
            out, error = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            # Git's HTTPS and pack helpers can outlive git itself and keep writing into the checkout.
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
            raise
        return subprocess.CompletedProcess(cmd, proc.returncode, out, error)


def clone_private(store, env, token):
    """Retry early connection failures and Tick transfer timeouts in fresh, reverified checkouts."""
    store = Path(store)
    if os.path.lexists(store):
        raise ValueError("private archive clone destination already exists")
    git = dict(git_env(env, token), LC_ALL="C")
    tick = env.get("GITHUB_ACTIONS") == "true" and env.get("GITHUB_WORKFLOW") == "Tick"
    deadline = time.monotonic() + TICK_CHECKOUT_BUDGET_S if tick else None
    attempts = 0
    status, transient, reason = 1, False, "non-retryable failure"
    for attempt in range(1, CLONE_ATTEMPTS + 1):
        require_private(env, token, deadline=deadline)
        if deadline is None:
            # Non-Tick clones retain the early retry window and allow long successful transfers.
            deadline = time.monotonic() + CLONE_RETRY_BUDGET_S
        elif time.monotonic() >= deadline:
            break
        try:
            store.parent.mkdir(parents=True, exist_ok=True)
            # A failed transfer is confined to this private temporary directory, never the final store.
            with tempfile.TemporaryDirectory(prefix=".archive-clone-", dir=store.parent) as folder:
                checkout = Path(folder) / "checkout"
                attempts = attempt
                if tick:
                    result = tick_clone(checkout, git, min(TICK_CLONE_TIMEOUT_S, deadline - time.monotonic()))
                else:
                    result = subprocess.run(clone_args(checkout), env=git, capture_output=True,
                                            text=True, encoding="utf-8", errors="replace")
                status = result.returncode
                if status == 0:
                    verify_remote(checkout, git)
                    checkout.chmod(0o700)
                    install_clone(checkout, store)
                    return 0
                transient = (status == 128 and not result.stdout.strip() and
                             CLONE_TRANSPORT.fullmatch(result.stderr.strip()) is not None)
                reason = "connection failure" if transient else "non-retryable failure"
        except subprocess.TimeoutExpired:
            status, transient, reason = 124, True, "transfer timeout"
        except OSError:
            raise ValueError("could not prepare or run the private archive clone") from None
        delay = 2 ** (attempt - 1)
        if not transient or attempt == CLONE_ATTEMPTS or delay >= deadline - time.monotonic():
            break
        print("Archive: clone %s on attempt %d; retrying" % (reason, attempt), file=sys.stderr)
        time.sleep(delay)
    print("Archive: clone failed (exit %d, %s after %d attempt%s)" %
          (status, reason, attempts,
           "" if attempts == 1 else "s"), file=sys.stderr)
    return status


FIRST_TRADE_ASSET = "first-trade-seed.json.gz"
FIRST_TRADE_RELEASE = "first-trade-bootstrap-2026-12-10"


def prepare_first_trade_seed(store, env, token=None):
    """Recover the initial trader checkpoint from a fixed asset in the verified private archive."""
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pipeline" / "onchain"))
    from first_trade import SEED_SHA256
    prepare_seed(store, env, token, FIRST_TRADE_ASSET, FIRST_TRADE_RELEASE, SEED_SHA256)


def prepare_cohort_seeds(store, env, token=None):
    prepare_first_trade_seed(store, env, token)
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from pipeline.reports import size_cohorts
    prepare_seed(store, env, token, size_cohorts.SEED, "size-bootstrap-2026-12-14", size_cohorts.DIGEST)


def prepare_seed(store, env, token, asset, release, digest):
    dest = Path(store) / "onchain" / "seed" / asset
    if dest.resolve() != Path(store).resolve() / "onchain" / "seed" / asset:
        raise ValueError("invalid seed destination")
    def check(path):
        if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError("unexpected cohort seed digest")
    if dest.is_file():
        check(dest)
        return
    verify_remote(store, git_env(env, token))
    require_private(env, token)
    dest.parent.mkdir(mode=0o700, exist_ok=True, parents=True)
    auth = dict(env, GH_PROMPT_DISABLED="1")
    if token:
        auth["GH_TOKEN"] = token
    with tempfile.TemporaryDirectory(dir=dest.parent) as folder:
        subprocess.run(["gh", "release", "download", release,
                        "--repo", "github.com/" + REPOSITORY, "--pattern", asset, "--dir", folder],
                       env=auth, check=True, timeout=90, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        source = Path(folder) / asset
        check(source)
        source.chmod(0o600)
        os.replace(source, dest)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("clone", "run", "standby-seed"))
    parser.add_argument("store", type=Path)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    secret = os.environ.pop("VM_ARCHIVE_WRITE_TOKEN", "")
    if args.mode == "standby-seed":
        prepare_cohort_seeds(args.store, os.environ)
        return 0
    if not secret.strip():
        parser.error("VM_ARCHIVE_WRITE_TOKEN is required for the private archive")
    if args.mode == "run" and not args.command:
        parser.error("run requires a command")
    try:
        if args.mode == "clone":
            if args.command not in ([], ["--with-first-trade-seed"]):
                parser.error("unexpected clone arguments")
            status = clone_private(args.store, os.environ, secret.strip())
            if status == 0 and args.command:
                prepare_cohort_seeds(args.store, os.environ, secret.strip())
            return status
        env = git_env(os.environ, secret.strip())
        require_private(os.environ, secret.strip())
        verify_remote(args.store, env)
        return subprocess.call(args.command, env=env)
    except (OSError, ValueError) as exc:
        print("Archive: %s" % exc, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
