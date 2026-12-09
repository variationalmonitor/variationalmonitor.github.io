"""Read-only client for the Recorder's GitHub-authenticated backup service."""
import base64
import datetime as dt
from http.client import HTTPException
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request


AUDIENCE = "https://varmonitor.xyz/internal/backup-recovery"
READINGS = AUDIENCE + "/v1/readings"
MAX_READING_BYTES = 32 * 1024 * 1024
KEY = re.compile(r"20[0-9]{6}T[0-9]{4}Z")
CURSOR = re.compile(r"[!-~]{1,4096}")
JWT = re.compile(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def read(opener, url, bearer, accept, limit, purpose):
    request = urllib.request.Request(url, headers={"Authorization": "Bearer " + bearer, "Accept": accept,
                                                    "Cache-Control": "no-store",
                                                    "User-Agent": "VariationalMonitor-Recovery/1.0"})
    try:
        with opener.open(request, timeout=20) as response:
            body = response.read(limit + 1)
    except urllib.error.HTTPError as exc:
        exc.close()
        raise RuntimeError("%s refused the read (HTTP %d)" % (purpose, exc.code)) from None
    except (OSError, ValueError, HTTPException):
        raise RuntimeError("%s could not be read" % purpose) from None
    if len(body) > limit:
        raise RuntimeError("%s response exceeded its size limit" % purpose)
    return body


def oidc_request(env):
    address = env.get("ACTIONS_ID_TOKEN_REQUEST_URL", "")
    credential = env.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "")
    try:
        url = urllib.parse.urlsplit(address)
        if (url.scheme != "https" or not (url.hostname or "").endswith(".actions.githubusercontent.com")
                or url.username is not None or url.port not in (None, 443) or url.fragment
                or not credential or any(c.isspace() for c in credential)):
            raise ValueError
    except ValueError:
        raise RuntimeError("GitHub Actions OIDC credentials are unavailable or invalid") from None
    params = [(key, value) for key, value in urllib.parse.parse_qsl(url.query, keep_blank_values=True)
              if key != "audience"]
    params.append(("audience", AUDIENCE))
    return urllib.parse.urlunsplit(url._replace(query=urllib.parse.urlencode(params))), credential


def reading_key(key):
    if not isinstance(key, str) or not KEY.fullmatch(key):
        return False
    try:
        dt.datetime.strptime(key, "%Y%m%dT%H%MZ")
    except ValueError:
        return False
    return True


class BackupReader:
    via = "the GitHub-authenticated backup service"

    def __init__(self, env=None, opener=None, clock=time.time):
        self.oidc_url, self.oidc_credential = oidc_request(os.environ if env is None else env)
        self.opener = opener or urllib.request.build_opener(NoRedirect)
        self.clock = clock
        self.token = ""
        self.refresh_at = 0

    def bearer(self):
        if self.clock() < self.refresh_at:
            return self.token
        raw = read(self.opener, self.oidc_url, self.oidc_credential, "application/json", 16384, "GitHub Actions OIDC")
        try:
            token = json.loads(raw)["value"]
            if not isinstance(token, str) or len(token) > 8192 or not JWT.fullmatch(token):
                raise ValueError
            payload = token.split(".")[1]
            expiration = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))["exp"]
            if type(expiration) is not int or expiration <= self.clock() + 30:
                raise ValueError
        except (ValueError, TypeError, KeyError):
            raise RuntimeError("GitHub Actions OIDC returned an invalid or expiring token") from None
        # The Worker verifies the signature and claims. Here exp only schedules a refresh.
        self.token, self.refresh_at = token, expiration - 30
        return token

    def list(self):
        out, cursor, seen = [], None, set()
        for _ in range(1000):
            query = "?" + urllib.parse.urlencode({"cursor": cursor}) if cursor is not None else ""
            raw = read(self.opener, READINGS + query, self.bearer(), "application/json", 1048576, "backup index")
            try:
                page = json.loads(raw)
                readings, cursor = page["readings"], page["cursor"]
                if not isinstance(readings, list) or any(not isinstance(item, dict) or not reading_key(item.get("key"))
                                                        for item in readings):
                    raise ValueError
                if cursor is not None and (not isinstance(cursor, str) or not CURSOR.fullmatch(cursor) or cursor in seen):
                    raise ValueError
            except (ValueError, TypeError, KeyError):
                raise RuntimeError("backup index returned an invalid page") from None
            out.extend(readings)
            if cursor is None:
                return out
            seen.add(cursor)
        raise RuntimeError("backup index exceeded its page limit")

    def get(self, key):
        if not reading_key(key):
            raise RuntimeError("invalid backup reading key")
        return read(self.opener, READINGS + "/" + key, self.bearer(), "application/octet-stream", MAX_READING_BYTES,
                    "backup reading")
