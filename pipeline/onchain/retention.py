"""Daily retention of confirmed Genesis recipients who previously paid an Omni spread."""
from __future__ import annotations

import calendar
import gzip
import json
import os
import re
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict
from pathlib import Path

DAY = 86_400
SIX = 6 * 3600
WEEK = 7 * DAY
FILE = "var_trading.json"
PRIVATE_FILE = "retention-private.json.gz"
SEALED_FILE = PRIVATE_FILE + ".enc"
CACHE_TOOL = Path(__file__).resolve().parents[2] / "ci" / "retention-cache.mjs"
URL = "https://varmonitor.xyz/live/genesis-payouts.json"
ADDRESS = re.compile(r"0x[0-9a-f]{40}")
CHAIN = re.compile(r"[a-z][a-z0-9]+")
HISTORY = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[0-9a-f]{40}\.[1-9][0-9]*(?:\.[0-9a-f]{40})*")
CLAIM_LIMIT = 1_000_000


def read_checkpoint(path):
    try:
        with gzip.open(path, "rt") as fh:
            return json.load(fh)
    except (OSError, ValueError, EOFError):
        return None


def write_checkpoint(path, data):
    tmp = path + ".tmp"
    with open(tmp, "wb", opener=lambda name, flags: os.open(name, flags, 0o600)) as raw:
        with gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=6) as fh:
            fh.write(json.dumps(data, separators=(",", ":")).encode())
    os.replace(tmp, path)


def cache_bytes(mode, path, key):
    if key is None or not os.path.isfile(path):
        return None
    try:
        proc = subprocess.run(["node", str(CACHE_TOOL), mode, path], input=key,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20)
        return proc.stdout if proc.returncode == 0 else None
    except (OSError, subprocess.SubprocessError):
        return None


def cached_checkpoint(path, key):
    body = cache_bytes("decrypt", path, key)
    try:
        return json.loads(gzip.decompress(body)) if body is not None else None
    except (ValueError, OSError, EOFError):
        return None


def copy_private(path, body):
    tmp = path + ".tmp"
    with open(tmp, "wb", opener=lambda name, flags: os.open(name, flags, 0o600)) as fh:
        fh.write(body)
    os.replace(tmp, path)


def publisher_access(token):
    try:
        data = read_page({"cache": "retention-v1"}, time.monotonic() + 10, token=token)
        key = data.get("key") if isinstance(data, dict) else None
        history = data.get("payout_history") if isinstance(data, dict) else None
        if isinstance(key, str) and re.fullmatch(r"[a-f0-9]{64}", key) and isinstance(history, str) and HISTORY.fullmatch(history):
            return bytes.fromhex(key), history
        return None
    except (OSError, ValueError, TypeError):
        return None


def midnight(day):
    return calendar.timegm(time.strptime(day, "%Y-%m-%d"))


def cutoff(now):
    return (int(now) - SIX) // DAY * DAY + SIX


def iso(seconds):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(seconds))


def identity(facts):
    if not isinstance(facts, dict):
        return None
    chain, token, distributor = (facts.get(k) for k in ("chain", "token", "distributor"))
    floor, lists, history = (facts.get(k) for k in ("from_block", "lists", "payout_history"))
    exclude = lists.get("exclude") if isinstance(lists, dict) else None
    if (not isinstance(chain, str) or not CHAIN.fullmatch(chain)
            or any(not isinstance(a, str) or not ADDRESS.fullmatch(a) for a in (token, distributor))
            or type(floor) is not int or floor <= 0 or not isinstance(exclude, list)
            or not isinstance(history, str) or not HISTORY.fullmatch(history)
            or any(not isinstance(a, str) or not ADDRESS.fullmatch(a) for a in exclude)):
        return None
    excluded = sorted(set(exclude))
    expected = ".".join([history.split(".")[0], distributor[2:], str(floor), *(a[2:] for a in excluded)])
    if history != expected:
        return None
    return json.dumps([chain, token, distributor, floor, excluded, history], separators=(",", ":"))


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


HTTPS = urllib.request.build_opener(NoRedirect)


def publisher_token():
    """Request only the relay-audience token with the runner's short-lived identity capability."""
    service = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL")
    access = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN")
    if not service or not access:
        return None
    url = urllib.parse.urlsplit(service)
    if url.scheme != "https" or url.username is not None or not (url.hostname or "").endswith(".actions.githubusercontent.com"):
        return None
    params = urllib.parse.parse_qsl(url.query, keep_blank_values=True)
    params.append(("audience", URL))
    target = urllib.parse.urlunsplit(url._replace(query=urllib.parse.urlencode(params)))
    req = urllib.request.Request(target, headers={"Authorization": "Bearer " + access, "Accept": "application/json"})
    try:
        with HTTPS.open(req, timeout=8) as response:
            token = json.loads(response.read(16384)).get("value")
        return token if isinstance(token, str) and 0 < len(token) <= 8192 and token.count(".") == 2 else None
    except (OSError, ValueError, TypeError, AttributeError):
        return None


def read_page(params, deadline, token=None):
    if not token:
        return None
    while time.monotonic() < deadline:
        req = urllib.request.Request(URL + "?" + urllib.parse.urlencode(params),
                                     headers={"User-Agent": "variationalmonitor-publish/1.0", "Cache-Control": "no-cache",
                                              "Authorization": "Bearer " + token})
        try:
            with HTTPS.open(req, timeout=max(1, min(8, deadline - time.monotonic()))) as resp:
                raw = resp.read(512_001)
            if len(raw) > 512_000:
                raise ValueError("payout page exceeds size limit")
            return json.loads(raw)
        except urllib.error.HTTPError as exc:
            if exc.code in (404, 503):
                return None
            if exc.code != 429:
                raise
            wait = min(10, max(1, int(exc.headers.get("Retry-After", "1"))))
            if time.monotonic() + wait >= deadline:
                break
            time.sleep(wait)
    raise ValueError("payout feed exceeded its time budget")


def read_payouts(since, until, previous, *, token=None, page_reader=None, budget=75):
    """A finite paginated read. A missing, incoherent or interrupted page establishes no new coverage."""
    deadline = time.monotonic() + budget
    if page_reader is None:
        def page_reader(params, deadline):
            return read_page(params, deadline, token)
    query = {"since": since, "until": until}
    fields = ("key", "token", "proof", "first_at", "since", "until")
    head, rows, prior = None, [], (since, 0, 0)
    for _ in range(1000):
        page = page_reader(query.copy(), deadline)
        if page is None:
            return None
        if not isinstance(page, dict) or any(k not in page for k in (*fields, "rows", "next")):
            raise ValueError("payout page is missing its coverage envelope")
        current = {k: page[k] for k in fields}
        if head is None:
            head = current
            chain, address, distributor, origin, exclude, history = json.loads(head["key"])
            key = identity({"chain": chain, "token": address, "distributor": distributor,
                            "from_block": origin, "lists": {"exclude": exclude}, "payout_history": history})
            first = head["first_at"]
            if (not key or key != head["key"] or head["token"] != {"chain": chain, "address": address, "payout_history": history}
                    or not isinstance(head["proof"], str) or not head["proof"]
                    or head["since"] != since or head["until"] != until
                    or (first is not None and (type(first) is not int or first <= 0))):
                raise ValueError("payout identity or coverage is invalid")
            if first is None or (first <= since and not checkpoint_matches(previous, head, since)):
                return head | {"rows": [], "gap": first is not None}
        elif current != head:
            raise ValueError("payout identity or proof changed while paging")
        batch = page["rows"]
        if not isinstance(batch, list):
            raise ValueError("invalid payout rows")
        for row in batch:
            if (not isinstance(row, list) or len(row) != 4 or any(type(v) is not int for v in row[:3])
                    or not isinstance(row[3], str) or not ADDRESS.fullmatch(row[3])
                    or not since < row[0] <= until or row[1] < origin or row[2] < 0
                    or row[0] < prior[0] or tuple(row[1:3]) <= prior[1:]):
                raise ValueError("payout ordering or address is invalid")
            prior = tuple(row[:3])
        rows.extend(batch)
        if len(rows) > CLAIM_LIMIT:
            raise ValueError("payout feed exceeded its row budget")
        if page["next"] is None:
            if since < first <= until and (not rows or rows[0][0] != first):
                raise ValueError("payout feed did not include its first payout")
            return head | {"rows": rows, "gap": False}
        if not batch or page["next"] != ":".join(map(str, prior)):
            raise ValueError("payout continuation is invalid")
        query.update(after=page["next"], proof=head["proof"])
    raise ValueError("payout feed exceeded its page budget")


def checkpoint_matches(previous, head, since):
    return (isinstance(previous, dict) and previous.get("key") == head["key"]
            and previous.get("first_at") == head["first_at"] and previous.get("through") == since)


def block_after(clock, lo, hi, seconds):
    """First Arbitrum block whose timestamp is strictly after the UTC cutoff."""
    while lo < hi:
        mid = (lo + hi) // 2
        if clock.ts(mid) <= seconds:
            lo = mid + 1
        else:
            hi = mid
    return lo


class Retention:
    def __init__(self, payouts, previous, clock, covered_ts):
        self.feed = payouts
        self.same_chain = payouts["token"]["chain"] == "arbitrum"
        self.clock = clock
        self.covered_ts = covered_ts
        self.claims = defaultdict(list)
        for stamp, block, index, owner in payouts["rows"]:
            self.claims[stamp // DAY * DAY].append((stamp, (block, index), owner))
        self.state = (previous if checkpoint_matches(previous, payouts, payouts["since"]) else
                      {"key": payouts["key"], "first_at": payouts["first_at"], "through": payouts["since"],
                       "wallets": {}, "daily": []})

    def segment(self, owners, prior, spreads, claims, block_after_cutoff, reading, early):
        wallets = self.state["wallets"]
        first_claim = {}
        for stamp, position, owner in claims:
            if owner not in wallets:
                first_claim.setdefault(owner, (stamp, position))
        first, last = {}, {}
        for block, index, pool in spreads:
            if (block < block_after_cutoff) != early:
                continue
            owner = owners[pool]
            if owner in first_claim or (owner in wallets and wallets[owner] is not None):
                first.setdefault(owner, (block, index))
                last[owner] = (block, index)
        if not self.same_chain:
            self.clock.fetch(position[0] for owner in first_claim for position in (first.get(owner), last.get(owner))
                             if position is not None)
        for owner, (stamp, position) in first_claim.items():
            prior_spread = first.get(owner)
            matched = owner in prior or (prior_spread is not None and
                      (prior_spread < position if self.same_chain else self.clock.ts(prior_spread[0]) < stamp))
            after = last.get(owner)
            returned = after is not None and (after > position if self.same_chain else self.clock.ts(after[0]) > stamp)
            wallets[owner] = (reading if returned else 0) if matched else None
        for owner in last.keys() - first_claim.keys():
            wallets[owner] = reading

    def day(self, db, st, idx_of, midnight_utc, lo, hi, spreads):
        end = min(self.covered_ts - 1, self.feed["until"], midnight_utc + DAY - 1)
        if end < midnight_utc or self.state["through"] >= end:
            return
        if self.state["through"] != midnight_utc - 1:
            raise ValueError("retention has a gap before %s" % iso(midnight_utc))
        at = midnight_utc + SIX
        if self.feed["first_at"] > end:
            self.state["through"] = end
            return
        if self.feed["first_at"] < midnight_utc and not self.state["wallets"]:
            raise ValueError("retention has no checkpoint after its first payout")
        # st.last_paid is still the preceding day's pool activity. Map by the factory's recorded user.
        owners = {idx_of[pid]: "0x" + raw.hex()
                  for pid, raw in db.execute("SELECT p.id, a.a FROM pools p JOIN addr a ON a.id = p.user WHERE p.block <= ?", (hi,))}
        claims = self.claims.get(midnight_utc, ())
        new_owners = {owner for _, _, owner in claims if owner not in self.state["wallets"]}
        prior = {owner for pool, owner in owners.items() if owner in new_owners and st.last_paid[pool] >= 0}
        if not self.state["daily"] and self.feed["first_at"] != at:
            stamp, position, owner = claims[0]
            first_spread = next(((b, i) for b, i, p in spreads if owners[p] == owner), None)
            eligible = owner in prior or (first_spread is not None and
                       (first_spread < position if self.same_chain else self.clock.ts(first_spread[0]) < stamp))
            # The first payout itself starts the window. A strictly later spread cannot already exist at this event.
            self.state["daily"].append({"at": iso(stamp), "metric": {"traded": 0, "eligible": int(eligible)}})
        if end >= at:
            after_at = block_after(self.clock, lo, hi + 1, at)
            early_claims = [item for item in claims if item[0] <= at]
            self.segment(owners, prior, spreads, early_claims, after_at, at, True)
            if self.feed["first_at"] <= at:
                activity = self.state["wallets"].values()
                metric = {"traded": sum(last is not None and last > at - WEEK for last in activity),
                          "eligible": sum(last is not None for last in activity)}
                self.state["daily"].append({"at": iso(at), "metric": metric})
            # Trades before the reading are also proof of prior activity for a first payout after it.
            after_claims = [item for item in claims if at < item[0] <= end]
            prior.update(owners[p] for b, _, p in spreads if b < after_at and owners[p] in new_owners)
            if end > at:
                after_end = block_after(self.clock, after_at, hi + 1, end)
                late_spreads = [(b, i, p) for b, i, p in spreads if after_at <= b < after_end]
                self.segment(owners, prior, late_spreads, after_claims, after_at, at + DAY, False)
        else:
            after_end = block_after(self.clock, lo, hi + 1, end)
            self.segment(owners, prior, spreads, [item for item in claims if item[0] <= end], after_end, at, True)
        self.state["through"] = end

    def result(self):
        daily = self.state["daily"]
        if not daily:
            return None
        return {"key": self.feed["key"], "public": {"as_of": daily[-1]["at"], "token": self.feed["token"],
                                                     "trading": {"daily": daily}}}


def validate_public(doc):
    """Validate the exact payload published by the reports builder."""
    if not isinstance(doc, dict) or set(doc) != {"as_of", "token", "trading"}:
        return False
    trade, token = doc["trading"], doc["token"]
    if not isinstance(trade, dict) or set(trade) != {"daily"} or not isinstance(trade["daily"], list):
        return False
    days = trade["daily"]
    if not days:
        return doc["as_of"] is None and token is None
    if (not isinstance(token, dict) or set(token) != {"address", "chain", "payout_history"}
            or not isinstance(token["address"], str) or not ADDRESS.fullmatch(token["address"])
            or not isinstance(token["chain"], str) or not CHAIN.fullmatch(token["chain"])
            or not isinstance(token["payout_history"], str) or not HISTORY.fullmatch(token["payout_history"])):
        return False
    previous, eligible = None, 0
    for row in days:
        if not isinstance(row, dict) or set(row) != {"at", "metric"}:
            return False
        try:
            at = calendar.timegm(time.strptime(row["at"], "%Y-%m-%dT%H:%M:%SZ"))
            if row["at"] != iso(at) or (previous is not None and at != cutoff(previous) + DAY):
                return False
        except (TypeError, ValueError, OverflowError):
            return False
        metric = row["metric"]
        if not isinstance(metric, dict) or set(metric) != {"traded", "eligible"}:
            return False
        count, cohort = metric["traded"], metric["eligible"]
        if type(count) is not int or type(cohort) is not int or not 0 <= count <= cohort or cohort < eligible:
            return False
        if previous is None and at != cutoff(at) and (count != 0 or cohort > 1):
            return False
        previous, eligible = at, cohort
    return doc["as_of"] == days[-1]["at"]
