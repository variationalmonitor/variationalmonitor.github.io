#!/usr/bin/env python3
"""Use a repository-scoped GitHub credential for one private archive operation."""
import argparse
import json
import os
import base64
import subprocess
import sys
from pathlib import Path


URL = "https://github.com/variationalmonitor/monitor-archive.git"
REPOSITORY = "variationalmonitor/monitor-archive"
REPOSITORY_ID = 1489400303
BRANCH = "data"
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


def require_private(env, token=None):
    """Confirm the archive's immutable identity and visibility before moving private data."""
    metadata_env = dict(env, GH_PROMPT_DISABLED="1")
    if token is not None:
        metadata_env["GH_TOKEN"] = token
    try:
        result = subprocess.run(["gh", "api", "--hostname", "github.com", "repos/" + REPOSITORY],
                                env=metadata_env, capture_output=True, text=True, timeout=20)
        repo = json.loads(result.stdout) if result.returncode == 0 else None
    except (OSError, ValueError, subprocess.TimeoutExpired):
        repo = None
    if (not isinstance(repo, dict) or repo.get("id") != REPOSITORY_ID or repo.get("private") is not True
            or repo.get("full_name") != REPOSITORY):
        raise ValueError("could not verify the private archive's repository identity and visibility")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("clone", "run"))
    parser.add_argument("store", type=Path)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    secret = os.environ.pop("VM_ARCHIVE_WRITE_TOKEN", "")
    if not secret.strip():
        parser.error("VM_ARCHIVE_WRITE_TOKEN is required for the private archive")
    if args.mode == "run" and not args.command:
        parser.error("run requires a command")
    env = git_env(os.environ, secret.strip())
    try:
        require_private(os.environ, secret.strip())
        if args.mode == "clone":
            return subprocess.call(clone_args(args.store), env=env)
        verify_remote(args.store, env)
        return subprocess.call(args.command, env=env)
    except (OSError, ValueError) as exc:
        print("Archive: %s" % exc, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
