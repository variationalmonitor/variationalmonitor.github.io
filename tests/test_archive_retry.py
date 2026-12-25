"""The archive guard retries only temporary metadata or clone connection failures."""
import contextlib
from email.utils import formatdate
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from ci import archive


PRIVATE = {"id": archive.REPOSITORY_ID, "full_name": archive.REPOSITORY, "private": True, "visibility": "private"}
CANARY = "do-not-print-response-or-token"
TICK_ENV = {"GITHUB_ACTIONS": "true", "GITHUB_WORKFLOW": "Tick"}
CONNECT_ERROR = ("fatal: unable to access '%s/': Failed to connect to github.com port 443 after 20 ms: "
                 "Could not connect to server" % archive.URL)


def reply(status, body="", headers=None):
    extra = ["%s: %s" % (key, value) for key, value in (headers or {}).items()]
    lines = ["HTTP/2.0 %d" % status, *extra, "", body]
    return subprocess.CompletedProcess([], int(status >= 400), "\r\n".join(lines), CANARY)


def git_reply(status, error="", stdout=""):
    return subprocess.CompletedProcess([], status, stdout, error)


class ArchiveRetry(unittest.TestCase):
    def setUp(self):
        self.elapsed = 0
        self.waits = []
        self.start = 1796900000
        for name, method in (("monotonic", lambda: self.elapsed), ("time", lambda: self.start + self.elapsed),
                             ("sleep", self.sleep)):
            clock = patch.object(archive.time, name, side_effect=method)
            clock.start()
            self.addCleanup(clock.stop)

    def sleep(self, seconds):
        self.waits.append(seconds)
        self.elapsed += seconds

    def test_transport_timeout_and_gateway_recover_with_fresh_private_metadata(self):
        responses = [subprocess.TimeoutExpired(["gh"], 8, output=CANARY), reply(502, CANARY),
                     reply(200, json.dumps(PRIVATE))]
        with patch.object(archive.subprocess, "run", side_effect=responses) as run:
            archive.require_private({}, CANARY)
        self.assertEqual(self.waits, [1, 2])
        for call in run.call_args_list:
            self.assertEqual(call.args[0], ["gh", "api", "--include", "--hostname", "github.com", "repos/" + archive.REPOSITORY])
            self.assertEqual(call.kwargs["env"], {"GH_PROMPT_DISABLED": "1", "GH_TOKEN": CANARY})
            self.assertEqual(call.kwargs["timeout"], 8)

    def test_known_connection_error_retries_then_uses_the_mac_login(self):
        error = subprocess.CompletedProcess([], 1, "", 'Get "endpoint": read: connection reset by peer')
        with patch.object(archive.subprocess, "run", side_effect=[error, reply(200, json.dumps(PRIVATE))]) as run:
            archive.require_private({})
        self.assertEqual(self.waits, [1])
        self.assertEqual(run.call_args.kwargs["env"], {"GH_PROMPT_DISABLED": "1"})

    def test_safe_terminal_failures_do_not_sleep_or_retry(self):
        denied = '{"message":"Resource not accessible by personal access token"}'
        failures = [reply(401, CANARY), reply(403, denied, {"Retry-After": "2"}), reply(403, CANARY),
                    reply(404, CANARY), reply(200, CANARY), FileNotFoundError(CANARY),
                    subprocess.CompletedProcess([], 4, "", CANARY)]
        for failure in failures:
            with self.subTest(failure=type(failure).__name__):
                with patch.object(archive.subprocess, "run", side_effect=[failure]) as run:
                    with self.assertRaisesRegex(ValueError, r"repository metadata: .* after 1 attempt\)") as error:
                        archive.require_private({}, CANARY)
                self.assertNotIn(CANARY, str(error.exception))
                run.assert_called_once()
        self.assertEqual(self.waits, [])

    def test_rate_limit_waits_for_longer_of_retry_after_and_primary_reset(self):
        headers = {"rEtRy-AfTeR": "2", "X-Ratelimit-Remaining": "0", "X-Ratelimit-Reset": str(self.start + 6)}
        with patch.object(archive.subprocess, "run", side_effect=[reply(403, CANARY, headers),
                                                                 reply(200, json.dumps(PRIVATE))]):
            archive.require_private({})
        self.assertEqual(self.waits, [7])

    def test_retry_after_http_date_works_for_server_unavailability(self):
        headers = {"Retry-After": formatdate(self.start + 5, usegmt=True)}
        with patch.object(archive.subprocess, "run", side_effect=[reply(503, "", headers),
                                                                 reply(200, json.dumps(PRIVATE))]):
            archive.require_private({})
        self.assertEqual(self.waits, [5])

    def test_rate_limit_fails_closed_when_hint_is_missing_unusable_or_beyond_budget(self):
        responses = [reply(429), reply(429, CANARY, {"Retry-After": "bad"}), reply(429, "", {"Retry-After": "30"}),
                     reply(403, '{"message":"secondary rate limit"}'),
                     reply(403, "", {"X-Ratelimit-Remaining": "0", "X-Ratelimit-Reset": str(self.start + 600)}),
                     reply(403, "", {"Retry-After": "2", "X-Ratelimit-Remaining": "0"}),
                     reply(429, "", {"Retry-After": "bad", "X-Ratelimit-Remaining": "0",
                                    "X-Ratelimit-Reset": str(self.start + 2)})]
        for response in responses:
            with self.subTest(response=response.returncode):
                with patch.object(archive.subprocess, "run", return_value=response) as run:
                    with self.assertRaisesRegex(ValueError, r"HTTP (403|429) rate limited after 1 attempt"):
                        archive.require_private({})
                run.assert_called_once()
        self.assertEqual(self.waits, [])

    def test_outer_budget_shortens_the_next_cli_subprocess_timeout(self):
        def slow_response(*args, timeout, **kwargs):
            self.elapsed += timeout
            return reply(503, "", {"Retry-After": "20"})

        with patch.object(archive.subprocess, "run", side_effect=slow_response) as run:
            with self.assertRaisesRegex(ValueError, "HTTP 503 after 2 attempts"):
                archive.require_private({})
        self.assertEqual(self.waits, [20])
        self.assertEqual([call.kwargs["timeout"] for call in run.call_args_list], [8, 2])
        self.assertEqual(self.elapsed, archive.METADATA_BUDGET_S)

    def test_exhausted_metadata_never_starts_git_or_the_requested_command(self):
        for mode, args in (("clone", []), ("run", ["python3", "never-run.py"])):
            with self.subTest(mode=mode), patch.object(sys, "argv", ["archive.py", mode, ".store", *args]), \
                    patch.dict(os.environ, VM_ARCHIVE_WRITE_TOKEN=CANARY), \
                    patch.object(archive.subprocess, "run", return_value=reply(503, CANARY)) as run, \
                    patch.object(archive.subprocess, "call") as called, \
                    patch.object(archive, "verify_remote") as remote, contextlib.redirect_stderr(io.StringIO()) as stderr:
                self.assertEqual(archive.main(), 1)
                self.assertEqual(run.call_count, archive.METADATA_ATTEMPTS)
                called.assert_not_called()
                remote.assert_not_called()
                self.assertIn("repository metadata: HTTP 503 after 3 attempts", stderr.getvalue())
                self.assertNotIn(CANARY, stderr.getvalue())

    def clone_script(self, store, results, metadata=None, remote=archive.URL):
        """Simulate the external commands with real disposable directories, without any Git or network calls."""
        replies = iter(results)
        verifications = iter(metadata) if metadata is not None else None
        operations, checkouts = [], []

        def run(cmd, **kwargs):
            if cmd[0] == "gh":
                operations.append("metadata")
                self.assertEqual(kwargs["env"]["GH_TOKEN"], CANARY)
                return next(verifications) if verifications is not None else reply(200, json.dumps(PRIVATE))
            if cmd[:2] == ["git", "clone"]:
                operations.append("clone")
                path = Path(cmd[-1])
                self.assertEqual(cmd, archive.clone_args(path))
                self.assertFalse(os.path.lexists(store))
                self.assertEqual(path.parent.parent, store.parent)
                self.assertEqual(path.parent.stat().st_mode & 0o777, 0o700)
                self.assertTrue(all(not old.exists() for old in checkouts))
                self.assertNotIn("VM_ARCHIVE_WRITE_TOKEN", kwargs["env"])
                self.assertEqual(kwargs["env"]["GIT_CONFIG_KEY_2"], "http." + archive.URL + ".extraHeader")
                self.assertEqual(kwargs["env"]["GIT_CONFIG_VALUE_1"], "false")
                self.assertEqual(kwargs["env"]["GIT_TERMINAL_PROMPT"], "0")
                checkouts.append(path)
                path.mkdir()
                (path / "marker").write_text(str(len(checkouts)))
                result = next(replies)
                return result() if callable(result) else result
            if cmd[:2] == ["git", "-C"]:
                operations.append("remote")
                self.assertEqual(Path(cmd[2]), checkouts[-1])
                return git_reply(0, stdout=remote + "\n")
            self.fail("unexpected external command")

        return run, operations, checkouts

    def tick_process(self, stub):
        """Return a fake Git process. A scripted None represents a transfer that never finishes."""
        processes, limits = [], []

        def launch(cmd, **kwargs):
            self.assertIs(kwargs["start_new_session"], True)
            self.assertEqual((kwargs["stdout"], kwargs["stderr"]), (subprocess.PIPE, subprocess.PIPE))
            result = stub(cmd, **kwargs)
            proc = Mock(pid=9000 + len(processes))
            processes.append(proc)
            proc.__enter__ = Mock(return_value=proc)
            proc.__exit__ = Mock(return_value=False)

            def communicate(timeout):
                limits.append(timeout)
                if result is None:
                    self.elapsed += timeout
                    raise subprocess.TimeoutExpired(cmd, timeout, output=CANARY, stderr=CANARY)
                proc.returncode = result.returncode
                return result.stdout, result.stderr

            proc.communicate.side_effect = communicate
            return proc

        return launch, processes, limits

    def test_tick_stalled_clone_kills_helpers_then_recovers_in_a_new_verified_checkout(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Path(directory) / ".store"
            stub, operations, checkouts = self.clone_script(store, [None, git_reply(0)])
            launch, processes, limits = self.tick_process(stub)
            with patch.object(archive.subprocess, "run", side_effect=stub), \
                    patch.object(archive.subprocess, "Popen", side_effect=launch), patch.object(archive.os, "killpg") as kill, \
                    contextlib.redirect_stderr(io.StringIO()) as stderr:
                self.assertEqual(archive.clone_private(store, TICK_ENV, CANARY), 0)
            self.assertEqual(operations, ["metadata", "clone", "metadata", "clone", "remote", "remote"])
            self.assertEqual(limits, [90, 59])
            self.assertEqual(self.waits, [1])
            kill.assert_called_once_with(processes[0].pid, archive.signal.SIGKILL)
            processes[0].wait.assert_called_once()
            self.assertEqual((store / "marker").read_text(), "2")
            self.assertTrue(all(not path.parent.exists() for path in checkouts))
            self.assertIn("transfer timeout on attempt 1; retrying", stderr.getvalue())
            self.assertNotIn(CANARY, stderr.getvalue())
            self.assertNotIn(archive.URL, stderr.getvalue())

    def test_tick_repeated_timeouts_stop_before_the_dispatch_lead_expires(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Path(directory) / ".store"
            stub, operations, checkouts = self.clone_script(store, [None] * 3)
            launch, processes, limits = self.tick_process(stub)
            with patch.object(archive.subprocess, "run", side_effect=stub), \
                    patch.object(archive.subprocess, "Popen", side_effect=launch), \
                    patch.object(archive.os, "killpg", side_effect=ProcessLookupError) as kill, \
                    contextlib.redirect_stderr(io.StringIO()) as stderr:
                self.assertEqual(archive.clone_private(store, TICK_ENV, CANARY), 124)
            self.assertEqual(operations, ["metadata", "clone"] * 2)
            self.assertEqual(limits, [90, 59])
            self.assertEqual(self.elapsed, archive.TICK_CHECKOUT_BUDGET_S)
            self.assertLess(self.elapsed, 180)
            self.assertEqual(kill.call_count, 2)
            self.assertTrue(all(p.wait.call_count == 1 for p in processes))
            self.assertFalse(store.exists())
            self.assertTrue(all(not p.parent.exists() for p in checkouts))
            self.assertIn("transfer timeout after 2 attempts", stderr.getvalue())
            self.assertNotIn(CANARY, stderr.getvalue())

    def test_tick_rechecks_visibility_after_timeout_and_stops_on_access_denial(self):
        cases = [([None], [reply(200, json.dumps(PRIVATE)), reply(200, json.dumps(dict(PRIVATE, private=False)))]),
                 ([git_reply(128, "fatal: Authentication failed " + CANARY)], None)]
        for replies, metadata in cases:
            with self.subTest(retry=bool(metadata)), tempfile.TemporaryDirectory() as directory:
                store = Path(directory) / ".store"
                stub, operations, checkouts = self.clone_script(store, replies, metadata)
                launch, _, _ = self.tick_process(stub)
                with patch.object(archive.subprocess, "run", side_effect=stub), \
                        patch.object(archive.subprocess, "Popen", side_effect=launch), patch.object(archive.os, "killpg"), \
                        contextlib.redirect_stderr(io.StringIO()) as stderr:
                    if metadata:
                        with self.assertRaisesRegex(ValueError, "identity or visibility mismatch"):
                            archive.clone_private(store, TICK_ENV, CANARY)
                    else:
                        self.assertEqual(archive.clone_private(store, TICK_ENV, CANARY), 128)
                self.assertEqual(operations, ["metadata", "clone", "metadata"] if metadata else ["metadata", "clone"])
                self.assertFalse(store.exists())
                self.assertTrue(all(not p.parent.exists() for p in checkouts))
                self.assertNotIn(CANARY, stderr.getvalue())

    def test_only_actions_tick_limits_clone_transfers(self):
        for env in ({"GITHUB_ACTIONS": "true", "GITHUB_WORKFLOW": "Publish"}, {"GITHUB_WORKFLOW": "Tick"}, {}):
            with self.subTest(env=env), tempfile.TemporaryDirectory() as directory:
                store = Path(directory) / ".store"
                stub, operations, _ = self.clone_script(store, [git_reply(0)])
                with patch.object(archive.subprocess, "run", side_effect=stub) as run, \
                        patch.object(archive.subprocess, "Popen") as popen:
                    self.assertEqual(archive.clone_private(store, env, CANARY), 0)
                self.assertEqual(operations, ["metadata", "clone", "remote", "remote"])
                self.assertNotIn("timeout", run.call_args_list[1].kwargs)
                popen.assert_not_called()

    def test_clone_connection_recovers_from_partial_checkout_then_seeds_once(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Path(directory) / ".store"
            stub, operations, checkouts = self.clone_script(store, [git_reply(128, CONNECT_ERROR), git_reply(0)])
            with patch.object(sys, "argv", ["archive.py", "clone", str(store), "--with-first-trade-seed"]), \
                    patch.dict(os.environ, VM_ARCHIVE_WRITE_TOKEN=CANARY), \
                    patch.object(archive.subprocess, "run", side_effect=stub), \
                    patch.object(archive, "prepare_cohort_seeds") as seeds, contextlib.redirect_stderr(io.StringIO()) as stderr:
                self.assertEqual(archive.main(), 0)
            self.assertEqual(operations, ["metadata", "clone", "metadata", "clone", "remote", "remote"])
            self.assertEqual(self.waits, [1])
            self.assertEqual((store / "marker").read_text(), "2")
            self.assertTrue(all(not p.parent.exists() for p in checkouts))
            seeds.assert_called_once()
            self.assertEqual(seeds.call_args.args[0], store)
            self.assertNotIn(CANARY, stderr.getvalue())
            self.assertNotIn(archive.URL, stderr.getvalue())

    def test_persistent_clone_connection_failure_is_bounded_and_leaves_no_checkout(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Path(directory) / ".store"
            stub, operations, checkouts = self.clone_script(store, [git_reply(128, CONNECT_ERROR)] * 3)
            with patch.object(archive.subprocess, "run", side_effect=stub), contextlib.redirect_stderr(io.StringIO()) as stderr:
                self.assertEqual(archive.clone_private(store, {}, CANARY), 128)
            self.assertEqual(operations, ["metadata", "clone"] * 3)
            self.assertEqual(self.waits, [1, 2])
            self.assertFalse(store.exists())
            self.assertTrue(all(not p.parent.exists() for p in checkouts))
            self.assertIn("connection failure after 3 attempts", stderr.getvalue())
            self.assertNotIn(archive.URL, stderr.getvalue())

    def test_clone_auth_permission_certificate_and_ambiguous_failures_do_not_retry(self):
        url = "fatal: unable to access '%s/': " % archive.URL
        errors = [url + "The requested URL returned error: 403", "fatal: Authentication failed for " + CANARY,
                  "fatal: Permission denied", url + "SSL certificate problem: unable to get local issuer certificate",
                  CONNECT_ERROR + "\nfatal: authentication failed", CONNECT_ERROR.replace(archive.URL, "https://other.example"),
                  "fatal: repository not found " + CANARY, CONNECT_ERROR + " " + CANARY]
        for error in errors:
            with self.subTest(error=error), tempfile.TemporaryDirectory() as directory:
                store = Path(directory) / ".store"
                stub, operations, checkouts = self.clone_script(store, [git_reply(128, error)])
                with patch.object(archive.subprocess, "run", side_effect=stub), contextlib.redirect_stderr(io.StringIO()) as stderr:
                    self.assertEqual(archive.clone_private(store, {}, CANARY), 128)
                self.assertEqual(operations, ["metadata", "clone"])
                self.assertFalse(store.exists())
                self.assertTrue(all(not p.parent.exists() for p in checkouts))
                self.assertIn("non-retryable failure after 1 attempt", stderr.getvalue())
                self.assertNotIn(CANARY, stderr.getvalue())
                self.assertNotIn(archive.URL, stderr.getvalue())
        self.assertEqual(self.waits, [])

    def test_recheck_identity_before_second_clone_and_verify_remote_before_install(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Path(directory) / ".store"
            metadata = [reply(200, json.dumps(PRIVATE)), reply(200, json.dumps(dict(PRIVATE, private=False)))]
            stub, operations, checkouts = self.clone_script(store, [git_reply(128, CONNECT_ERROR)], metadata)
            with patch.object(archive.subprocess, "run", side_effect=stub), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaisesRegex(ValueError, "identity or visibility mismatch"):
                    archive.clone_private(store, {}, CANARY)
            self.assertEqual(operations, ["metadata", "clone", "metadata"])
            self.assertFalse(store.exists())
            self.assertTrue(all(not p.parent.exists() for p in checkouts))
            stub, operations, checkouts = self.clone_script(store, [git_reply(0)], remote="https://different.example/" + CANARY)
            with patch.object(archive.subprocess, "run", side_effect=stub):
                with self.assertRaisesRegex(ValueError, "origin must point only") as error:
                    archive.clone_private(store, {}, CANARY)
            self.assertNotIn(CANARY, str(error.exception))
            self.assertEqual(operations, ["metadata", "clone", "remote"])
            self.assertFalse(store.exists())
            self.assertTrue(all(not p.parent.exists() for p in checkouts))

    def test_preexisting_or_concurrently_created_destination_is_never_removed(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory)
            store = parent / ".store"
            store.mkdir()
            (store / "keep").write_text("existing")
            dangling = parent / "dangling"
            dangling.symlink_to(parent / "missing")
            with patch.object(archive.subprocess, "run") as run:
                for path in (store, dangling):
                    with self.assertRaisesRegex(ValueError, "destination already exists"):
                        archive.clone_private(path, {}, CANARY)
                run.assert_not_called()
            self.assertEqual((store / "keep").read_text(), "existing")
            self.assertTrue(dangling.is_symlink())
            store = parent / "new"

            def race():
                store.mkdir()
                (store / "keep").write_text("concurrent")
                return git_reply(0)

            stub, operations, checkouts = self.clone_script(store, [race])
            with patch.object(archive.subprocess, "run", side_effect=stub):
                with self.assertRaisesRegex(ValueError, "destination already exists"):
                    archive.clone_private(store, {}, CANARY)
            self.assertEqual((store / "keep").read_text(), "concurrent")
            self.assertTrue(all(not p.parent.exists() for p in checkouts))

    def test_retry_window_does_not_cap_a_successful_long_clone(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Path(directory) / ".store"

            def slow_failure():
                self.elapsed += archive.CLONE_RETRY_BUDGET_S
                return git_reply(128, CONNECT_ERROR)

            stub, operations, _ = self.clone_script(store, [slow_failure])
            with patch.object(archive.subprocess, "run", side_effect=stub), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(archive.clone_private(store, {}, CANARY), 128)
            self.assertEqual(operations, ["metadata", "clone"])
            self.assertFalse(store.exists())

            def slow_success():
                self.elapsed += archive.CLONE_RETRY_BUDGET_S + 10
                return git_reply(0)

            stub, operations, _ = self.clone_script(store, [slow_success])
            with patch.object(archive.subprocess, "run", side_effect=stub):
                self.assertEqual(archive.clone_private(store, {}, CANARY), 0)
            self.assertEqual(operations, ["metadata", "clone", "remote", "remote"])
            self.assertEqual(self.waits, [])
