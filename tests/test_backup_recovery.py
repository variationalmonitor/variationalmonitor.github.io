"""The GitHub OIDC and backup requests use separate bearer credentials."""
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import threading
import unittest
import urllib.parse
import urllib.request

from ci import backup_recovery as reader


ENV = {"ACTIONS_ID_TOKEN_REQUEST_URL": "https://test.actions.githubusercontent.com/token?keep=1&audience=old",
       "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "fixture-request-credential"}
KEY = "20261201T1006Z"


def token(expiration):
    payload = base64.urlsafe_b64encode(json.dumps({"exp": expiration}).encode()).decode().rstrip("=")
    return "fixture.%s.signature" % payload


class ScriptedOpener:
    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests = []

    def open(self, request, timeout):
        self.requests.append((request.full_url, request.get_method(), request.get_header("Authorization")))
        response = self.responses.pop(0)
        return io.BytesIO(response if isinstance(response, bytes) else json.dumps(response).encode())


class BackupRecovery(unittest.TestCase):
    def test_empty_page_opaque_cursor_body_and_token_refresh(self):
        first, second = token(2000), token(3000)
        raw = b"\x1f\x8b raw stored bytes"
        opener = ScriptedOpener({"value": first}, {"readings": [], "cursor": "opaque+/="},
                                {"readings": [{"key": KEY}], "cursor": None}, {"value": second}, raw)
        now = [1000]
        client = reader.BackupReader(ENV, opener, clock=lambda: now[0])
        self.assertEqual(client.list(), [{"key": KEY}])
        now[0] = 1980
        self.assertEqual(client.get(KEY), raw)
        oidc, first_page, second_page, refresh, body = opener.requests
        self.assertEqual(oidc, refresh)
        self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(oidc[0]).query),
                         {"keep": ["1"], "audience": [reader.AUDIENCE]})
        self.assertEqual(oidc[1:], ("GET", "Bearer " + ENV["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]))
        self.assertEqual(first_page, (reader.READINGS, "GET", "Bearer " + first))
        self.assertEqual(second_page, (reader.READINGS + "?cursor=opaque%2B%2F%3D", "GET", "Bearer " + first))
        self.assertEqual(body, (reader.READINGS + "/" + KEY, "GET", "Bearer " + second))

    def test_malformed_issuer_url_never_starts_a_request(self):
        for url in ("http://test.actions.githubusercontent.com/token", "https://example.com/token",
                    "https://someone@test.actions.githubusercontent.com/token",
                    "https://test.actions.githubusercontent.com:444/token"):
            with self.subTest(url=url), self.assertRaisesRegex(RuntimeError, "OIDC credentials"):
                reader.BackupReader(dict(ENV, ACTIONS_ID_TOKEN_REQUEST_URL=url), ScriptedOpener())

    def test_bad_object_keys_never_start_a_request(self):
        opener = ScriptedOpener()
        client = reader.BackupReader(ENV, opener)
        for key in ("probe-result", "../another-binding", "20261301T1006Z", KEY + "?namespace=other"):
            with self.subTest(key=key), self.assertRaisesRegex(RuntimeError, "invalid backup reading key"):
                client.get(key)
        self.assertEqual(opener.requests, [])

    def test_repeated_cursor_fails_closed(self):
        page = {"readings": [], "cursor": "repeated"}
        opener = ScriptedOpener({"value": token(2000)}, page, page)
        client = reader.BackupReader(ENV, opener, clock=lambda: 1000)
        with self.assertRaisesRegex(RuntimeError, "invalid page"):
            client.list()
        self.assertEqual(len(opener.requests), 3)

    def test_redirect_is_not_followed_and_error_never_contains_response_body(self):
        requested = []

        class Server(BaseHTTPRequestHandler):
            def do_GET(self):
                requested.append((self.path, self.headers.get("User-Agent")))
                self.send_response(302)
                self.send_header("Location", "/other")
                self.end_headers()
                self.wfile.write(b"private fixture body")

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Server)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        opener = urllib.request.build_opener(reader.NoRedirect)
        url = "http://127.0.0.1:%d/start" % server.server_address[1]
        with self.assertRaisesRegex(RuntimeError, r"^backup reading refused the read \(HTTP 302\)$"):
            reader.read(opener, url, "fixture-bearer", "application/octet-stream", 100, "backup reading")
        self.assertEqual(requested, [("/start", "VariationalMonitor-Recovery/1.0")])
