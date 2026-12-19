"""Read a bounded set of Binance USDⓈ-M books beside one comparison reading.

Only the reviewed symbol, quantity-independent fee, timestamp and derived costs
leave the process. No redirects, retry, credentials or fallback to old prices.
"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from decimal import Decimal, localcontext, ROUND_CEILING
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

if __package__:
    from . import cex
else:
    import cex

HOST = "https://fapi.binance.com/fapi/v1/"
METALS = {"XAU", "XAG", "XPT", "XPD"}
LIMIT = 500           # /depth costs 10 weight at 500 levels
WEIGHT = 10
WORKERS = 10
STOP_CODES = {401, 403, 418, 429, 451}
D = Decimal


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class PublicAPI:
    def __init__(self):
        self.stop = threading.Event()
        self.lock = threading.Lock()
        self.until = time.monotonic() + 9
        self.used = self.ceiling = None
        self.status = None

    def get(self, resource, **params):
        remaining = self.until - time.monotonic()
        if self.stop.is_set() or remaining < .25:
            return None
        url = HOST + resource
        if params:
            url += "?" + urllib.parse.urlencode(params)
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
            with opener.open(url, timeout=min(remaining, 3.0)) as response:
                weight = int(response.headers["X-MBX-USED-WEIGHT-1M"])
                with self.lock:
                    self.used = max(weight, self.used or 0)
                    if self.ceiling is not None and self.used >= self.ceiling:
                        self.stop.set()
                limit = 5_000_000 if resource == "exchangeInfo" else 160_000
                data = response.read(limit + 1)
                if len(data) <= limit:
                    return json.loads(data)
        except urllib.error.HTTPError as exc:
            if exc.code in STOP_CODES:
                with self.lock:
                    if self.status != 451:
                        self.status = exc.code
                    self.stop.set()
            exc.close()
        except (OSError, ValueError, TypeError, RecursionError, OverflowError):
            pass
        return None


def positive(value):
    n = D(str(value))
    if not n.is_finite() or not 0 < n <= D("1e30") or n < D("1e-30"):
        raise ValueError("invalid value")
    return n


def available(api):
    info = api.get("exchangeInfo")
    if (not isinstance(info, dict) or not isinstance(info.get("symbols"), list)
            or not isinstance(info.get("rateLimits"), list) or api.used is None or api.used < 1):
        return {}, 0
    limits = [x.get("limit") for x in info["rateLimits"] if isinstance(x, dict) and
              (x.get("rateLimitType"), x.get("interval"), x.get("intervalNum")) == ("REQUEST_WEIGHT", "MINUTE", 1)]
    if len(limits) != 1 or type(limits[0]) is not int:
        return {}, 0
    # Reserve 20% of the rolling budget and space for requests still in flight.
    api.ceiling = int(limits[0] * .80) - WORKERS * WEIGHT
    budget = max(0, min(125, (api.ceiling - api.used) // WEIGHT))
    instruments = {}
    for row in info["symbols"]:
        if isinstance(row, dict) and isinstance(row.get("symbol"), str):
            symbol = row["symbol"]
            instruments[symbol] = row if symbol not in instruments else None
    return instruments, budget


def matches(key, meta):
    """Do not treat coincident tickers across equities, crypto and FX as pairs."""
    identity = cex.instrument(key)
    if identity is None or not isinstance(meta, dict):
        return False
    base, unit, symbol = identity
    crypto = base in cex.CRYPTO
    kind = "COIN" if crypto else "FX" if key in cex.FX else "COMMODITY" if base in METALS else "EQUITY"
    contract = "PERPETUAL" if crypto else "TRADIFI_PERPETUAL"
    fields = ("symbol", "baseAsset", "quoteAsset", "marginAsset", "contractType", "status", "underlyingType")
    return tuple(meta.get(f) for f in fields) == (symbol, base, unit, unit, contract, "TRADING", kind)


def side(levels, bid):
    if (not isinstance(levels, list) or not 1 <= len(levels) <= LIMIT or
            any(not isinstance(pair, list) or len(pair) != 2 for pair in levels)):
        raise ValueError("invalid depth")
    levels = [(positive(p), positive(q)) for p, q in levels]
    if any((p <= q if bid else p >= q) for (p, _), (q, _) in zip(levels, levels[1:])):
        raise ValueError("invalid price order")
    return levels


def sweep(levels, quantity):
    total = D(0)
    for price, qty in levels:
        if qty >= quantity:
            return total + price * quantity
        total += price * qty
        quantity -= qty
    return None


def costs(key, mark, meta, book, now_ms):
    """Sweep the smallest whole lot covering the target at mid, within 1% of that target."""
    at, sent = book["T"], book["E"]
    if (type(at) is not int or type(sent) is not int or not now_ms - 45_000 <= at <= sent <= now_ms
            or not matches(key, meta) or book.get("s", meta["symbol"]) != meta["symbol"]):
        return None
    bids, asks = side(book["bids"], True), side(book["asks"], False)
    with localcontext() as ctx:
        ctx.prec = 40
        mid = (bids[0][0] + asks[0][0]) / 2
        if bids[0][0] >= asks[0][0] or abs(mid / positive(mark) - 1) > D("0.02"):
            return None
        rules = {f["filterType"]: f for f in meta["filters"]}
        lot = rules["MARKET_LOT_SIZE"]
        step, low, high = (positive(lot[k]) for k in ("stepSize", "minQty", "maxQty"))
        minimum = positive(rules["MIN_NOTIONAL"]["notional"]) if "MIN_NOTIONAL" in rules else D(0)
        if high < low or high < step:
            return None
        fee = cex.taker_fee(key)
        instant = datetime.fromtimestamp(at / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        quotes = dict.fromkeys(cex.SIZES)
        for name, usd in cex.SIZES.items():
            lots = (D(usd) / (mid * step)).to_integral_value(rounding=ROUND_CEILING)
            qty = lots * step
            notional = mid * qty
            if qty < low or notional < minimum or not usd <= notional <= D(usd) * D("1.01"):
                continue
            buy, sell = sweep(asks, qty), sweep(bids, qty)
            if buy is None or sell is None or not sell < notional < buy:
                continue
            price = float((buy - sell) / notional * 10000) + 2 * fee
            if 2 * fee < price <= 20000:
                quotes[name] = dict(bps=price, at=instant, fee=fee, feeAssumed=True, split=qty > high,
                                    unit=meta["quoteAsset"], symbol=meta["symbol"], coarse=False)
    return quotes if any(quotes.values()) else None


def roster(listings):
    """Only send the fixed set of reviewed instruments, type and scalar mark to the reader."""
    if not isinstance(listings, list):
        return []
    chosen = {}
    for row in listings:
        if not isinstance(row, dict):
            continue
        key = row.get("ticker")
        if not cex.instrument(key):
            continue
        expected = "swap" if key in cex.FX else "perpetual"
        if row.get("contract_type") != expected:
            continue
        try:
            mark = positive(row.get("mark_price"))
        except (ArithmeticError, ValueError, TypeError):
            continue
        chosen[key] = (dict(ticker=key, mark_price=str(mark), contract_type=expected)
                       if key not in chosen else None)
    return [row for row in chosen.values() if row]


def collect(listings, stamp, api=None):
    api = api or PublicAPI()
    result = {"schema": 1, "boundary": stamp, "Binance": {}}
    try:
        start = datetime.strptime(stamp, "%Y%m%dT%H%MZ").replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return result
    # No egress if even a book aged 45s would be outside this slot.
    delta = time.time_ns() / 1e9 - start.timestamp()
    if start.strftime("%Y%m%dT%H%MZ") != stamp or not 0 <= delta <= 165:
        return result
    listings = roster(listings)
    if not listings:
        return result
    instruments, budget = available(api)
    if not budget:
        return result
    jobs = {}
    for row in listings:
        key = row.get("ticker")
        identity = cex.instrument(key)
        meta = instruments.get(identity[2])
        if matches(key, meta):
            jobs[key] = (row["mark_price"], meta)

    def sample(key):
        mark, meta = jobs[key]
        book = api.get("depth", symbol=meta["symbol"], limit=LIMIT)
        if book:
            try:
                return costs(key, mark, meta, book, time.time_ns() // 1_000_000)
            except (ArithmeticError, KeyError, ValueError, TypeError, AttributeError):
                pass
        return None

    # Omni lists many instruments. Make at most one request per reviewed symbol.
    keys = list(jobs)[:budget]
    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        for key, row in zip(keys, pool.map(sample, keys)):
            if row:
                result["Binance"][key] = row
    # A policy denial on a concurrent request invalidates even earlier successes.
    if getattr(api, "status", None) in STOP_CODES:
        result["Binance"].clear()
    return result


class Reader:
    """Never send the archive, API tokens or workflow variables to the network reader."""
    def __init__(self, raw, stamp):
        if not re.fullmatch(r"[0-9]{8}T[0-9]{4}Z", stamp):
            raise ValueError("unexpected capture stamp")
        self.stamp = stamp
        self.until = time.monotonic() + 10
        self.out = tempfile.TemporaryFile()
        try:
            with tempfile.TemporaryFile() as source:
                listings = roster(json.loads(raw).get("listings"))
                source.write(json.dumps({"listings": listings}, allow_nan=False).encode())
                source.seek(0)
                self.child = subprocess.Popen(
                    [sys.executable, "-E", "-s", str(Path(__file__).resolve()), stamp],
                    stdin=source, stdout=self.out, stderr=subprocess.PIPE, env={"PATH": os.defpath}, close_fds=True)
        except Exception:
            self.out.close()
            raise

    def finish(self, store):
        with self.out:
            try:
                _, errors = self.child.communicate(timeout=max(.01, self.until - time.monotonic()))
            except subprocess.TimeoutExpired:
                self.child.kill()
                self.child.communicate()
                return "timeout"
            if self.child.returncode:
                return "unavailable"
            self.out.seek(0)
            valid = cex.decode_snapshot(self.out.read(cex.MAX_BYTES + 1), self.stamp)
        code = errors.strip()
        if code in {str(c).encode() for c in STOP_CODES}:
            return "HTTP " + code.decode("ascii")
        if not valid:
            return "no quotes"
        folder = Path(store) / "binance"
        folder.mkdir(exist_ok=True)
        if folder.is_symlink():
            return "invalid destination"
        dest = folder / (self.stamp + ".json")
        # One writer per slot. A second run can never replace the original observation.
        f = tempfile.NamedTemporaryFile(mode="w", dir=folder, delete=False)
        tmp = Path(f.name)
        try:
            with f:
                json.dump(dict(valid, schema=1, boundary=self.stamp), f, separators=(",", ":"), allow_nan=False)
            try:
                os.link(tmp, dest)
            except FileExistsError:
                return "duplicate"
        finally:
            tmp.unlink(missing_ok=True)
        return "%d instruments" % len(valid["Binance"])


if __name__ == "__main__":
    api = PublicAPI()
    doc = collect(json.load(sys.stdin)["listings"], sys.argv[1], api)
    if api.status:
        print(api.status, file=sys.stderr)
    print(json.dumps(doc, allow_nan=False, separators=(",", ":")))
