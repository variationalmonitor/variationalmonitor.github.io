"""Read a single, optional Binance cost aggregate. No network and no fallback across slots.

Private schema 1, binance/YYYYMMDDTHHMMZ.json: {schema, boundary, Binance}. Binance
maps an Omni ticker to {1k, 100k, 1m}, each null or exactly the fields in CELL.
Costs already include the two assumed taker fees and are in native quote units.
"""
import json
import os
import stat
import re
from datetime import datetime, timezone
from pathlib import Path

SIZES = {"1k": 1_000, "100k": 100_000, "1m": 1_000_000}
# Reviewed instruments only. Identical tickers alone cannot establish equivalence.
CRYPTO = frozenset("""
1000FLOKI 1000PEPE AAVE ADA AERO ALGO ARB AVAX BCH BNB BTC CASHCAT CC DOGE DOT DRV EIGEN ENA ETC
ETH ETHFI FARTCOIN FIL HYPE INIT LINK LTC MNT MON NEAR NOT ONDO PONS QNT RIVER RUNE SOL STRK SUI
TAO TIA TRUMP TRX UNI USELESS VIRTUAL VVV WLD WLFI XMR XPL XRP ZEC ZRO
""".split())
TRADFI_PERP = frozenset("""
AAPL AMD AMZN ANT ARM ASML AVGO BABA BBX BE BMNR BOT CBRS CIEN COIN CRCL CRWD CRWV DELL DKNG
DRAM EBAY EWT EWY GLW GME GOOGL HOOD IBM INTC IONQ IREN IWM LITE LLY META MRNA MRVL MSFT MSTR MU
NBIS NFLX NOW NVDA ORCL PLTR QQQ RIVN RKLB SNDK SOFI SOXL STRC TER TSLA TSM TTWO US500 WEN XAG
XAU XBI XLE XPD XPT ZM
""".split())
FX = {"EURUSD-SWAP", "GBPUSD-SWAP"}
MAX_BYTES = 750_000
CELL = {"at", "symbol", "unit", "bps", "fee", "feeAssumed", "split", "coarse"}


def taker_fee(ticker):
    """Regular taker tier per side in basis points, no token discounts or account-specific terms.
    TradFi schedule: binance.com/en/support/announcement/detail/e3424d3a781841eb8b507bc694c0ca3a
    """
    if not isinstance(ticker, str):
        return None
    if ticker in FX:
        return 4.0
    if ticker.endswith("-PERP"):
        if ticker[:-5] in TRADFI_PERP:
            return 4.0
        if ticker[:-5] in CRYPTO:
            return 5.0
    return None


def agrees(ticker, group):
    """Keep a recycled symbol or changed classification out of a different asset class."""
    if taker_fee(ticker) is None:
        return False
    if ticker in FX:
        return group == "tradfi_swap"
    if ticker[:-5] in CRYPTO:
        return group in ("crypto_majors", "other_crypto")
    return group == "tradfi_perp"


def instrument(ticker):
    """Expected contract identity. The sampler must separately check listing type, status and price."""
    if taker_fee(ticker) is None:
        return None
    base = "SPY" if ticker == "US500-PERP" else ticker.split("-")[0]
    unit = "USDC" if ticker in FX else "USDT"
    return base, unit, base + unit


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate aggregate field")
    return obj


def _valid(cell, identity, boundary, fee):
    if not isinstance(cell, dict) or cell.keys() != CELL:
        return False
    price, at = cell["bps"], cell["at"]
    if ((cell["unit"], cell["symbol"]) != identity[1:] or cell["fee"] != fee
            or cell["feeAssumed"] is not True or cell["coarse"] is not False or type(cell["split"]) is not bool
            or type(price) not in (float, int) or not 2 * fee < price <= 20000
            or not isinstance(at, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", at)):
        return False
    try:
        delta = datetime.fromisoformat(at[:-1] + "+00:00") - boundary
    except ValueError:
        return False
    return -90 <= delta.total_seconds() <= 120


def decode_snapshot(content, stamp):
    """Fail closed on a bad envelope. Isolate an invalid quote to its own market and size."""
    if (not isinstance(content, (bytes, str)) or len(content) > MAX_BYTES or
            not isinstance(stamp, str) or not re.fullmatch(r"[0-9]{8}T[0-9]{4}Z", stamp)):
        return {}
    try:
        doc = json.loads(content, object_pairs_hook=_unique)
        boundary = datetime.strptime(stamp, "%Y%m%dT%H%MZ").replace(tzinfo=timezone.utc)
    except (TypeError, ValueError, RecursionError):
        return {}
    if (not isinstance(doc, dict) or doc.keys() != {"schema", "boundary", "Binance"}
            or type(doc["schema"]) is not int or doc["schema"] != 1 or doc["boundary"] != stamp
            or not isinstance(doc["Binance"], dict) or len(doc["Binance"]) > 250):
        return {}
    valid = {}
    for ticker, row in doc["Binance"].items():
        identity = instrument(ticker)
        if not identity or not isinstance(row, dict) or row.keys() != SIZES.keys():
            continue
        cells = {size: c if _valid(c, identity, boundary, taker_fee(ticker)) else None for size, c in row.items()}
        if any(cells.values()):
            valid[ticker] = cells
    return {"Binance": valid} if valid else {}


def read_snapshot(store, stamp):
    if not store or not isinstance(stamp, str) or not re.fullmatch(r"[0-9]{8}T[0-9]{4}Z", stamp):
        return {}
    # Open relative to the checked directory. Never follow a link, even on a
    # concurrent rename, or block the publisher on a FIFO in the archive.
    try:
        folder = os.open(Path(store) / "binance", os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY)
        try:
            fd = os.open(stamp + ".json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
                    return {}
                return decode_snapshot(os.read(fd, MAX_BYTES + 1), stamp)
            finally:
                os.close(fd)
        finally:
            os.close(folder)
    except OSError:
        return {}
