"""The archive guard retries only temporary metadata failures within its capture budget."""
import contextlib
from email.utils import formatdate
import io
import json
import os
import subprocess
import sys
import unittest
from unittest.mock import patch

from ci import archive


PRIVATE = {"id": archive.REPOSITORY_ID, "full_name": archive.REPOSITORY, "private": True, "visibility": "private"}
CANARY = "do-not-print-response-or-token"


def reply(status, body="", headers=None):
    extra = ["%s: %s" % (key, value) for key, value in (headers or {}).items()]
    lines = ["HTTP/2.0 %d" % status, *extra, "", body]
    return subprocess.CompletedProcess([], int(status >= 400), "\r\n".join(lines), CANARY)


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
