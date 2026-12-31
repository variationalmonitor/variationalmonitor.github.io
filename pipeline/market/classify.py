"""Listing classification: `group` and `cls` for every Omni listing.

`pipeline/config/classification.json` is the record. A listing that is not in the file is
classified by the rules below at build time and reported, so the file can be extended:

  1. a swap is `tradfi_swap`
  2. BTC, ETH, SOL and HYPE perpetuals are `crypto_majors`
  3. a perpetual whose annualised funding has ever printed the crypto floor 0.1095 is `other_crypto`
  4. one that has printed exactly 0 is `tradfi_perp` (TradFi perpetuals carry a 0% interest rate)
  5. one that has printed 0.05475 is a pre-IPO perpetual: `tradfi_perp`, class `pre_ipo`
  6. if both 3 and 4 occur, keep the classification at the most recent sealed
     close for the same instrument when one of those rules reproduces it
  7. anything else is `unclassified`

Tokenised gold (PAXG, XAUT) is crypto: it is a token and it funds at the crypto floor.
The class of a TradFi listing comes from its name (`name_class`): equity, etf, index, commodity or
fx, plus pre_ipo from rule 5. A name that does not resolve is reported and counted under the usual
class of its instrument until reviewed. In sums, `unclassified` counts inside `other_crypto` and
`crypto`.
"""
import os
import re

from . import store
from .common import CONFIG, GROUPS, CLASSES, read_json

PATH = os.path.join(CONFIG, "classification.json")
MAJORS = {"BTC-PERP", "ETH-PERP", "SOL-PERP", "HYPE-PERP"}

_FUND = re.compile(r"\bETF\b|\bTrust\b|\bFund\b|ProShares|Direxion|iShares|SPDR|Invesco|Roundhill|"
                   r"KraneShares|Sprott|Grayscale|VanEck|Vanguard", re.I)
_CORP = re.compile(r"\b(Inc|Incorporated|Corp|Corporation|Company|Co|Ltd|Limited|plc|PBC|Oyj|"
                   r"Holdings?|Group)\b|N\.V\.|S\.p\.A\.|A/S|Common Stock|Depositary")
_COMMODITY = re.compile(r"\b(Gold|Silver|Copper|Platinum|Palladium|Oil|Crude|Gas|Gasoline|Cocoa|"
                        r"Coffee|Sugar|Wheat|Corn|Soybeans?|Cotton)\b", re.I)
_INDEX = re.compile(r"\bIndex\b|\bUS ?(\d+K?|MidCap|Non-Financial)\b", re.I)
_FX = re.compile(r"\b[A-Z]{3}/[A-Z]{3}\b")


def name_class(name):
    """TradFi asset class from a listing name, or None when the name does not resolve.

    A fund, trust or leveraged product is `etf`; a company share (common stock, ADR, preferred)
    is `equity`. Pre-IPO perpetuals are recognised by their fixed funding rate, not by name.
    """
    n = (name or "").replace("Swap on ", "")
    if _FUND.search(n):
        return "etf"
    if _CORP.search(n):
        return "equity"
    if _FX.search(n):
        return "fx"
    if _INDEX.search(n):
        return "index"
    if _COMMODITY.search(n):
        return "commodity"
    return None


# Where a TradFi listing is not in the file and its name does not resolve, it is counted under the
# most common class of its instrument and reported by the build until someone reviews it.
FALLBACK_CLASS = {"perp": "equity", "swap": "index"}


def by_rule(ticker, typ, name, marks):
    """(group, cls, basis) from the rules alone."""
    if typ == "swap":
        return "tradfi_swap", name_class(name) or FALLBACK_CLASS["swap"], "swap"
    if ticker in MAJORS:
        return "crypto_majors", "crypto", "major"
    floor, zero, preipo = ("floor" in marks), ("zero" in marks), ("preipo" in marks)
    if floor and not zero and not preipo:
        return "other_crypto", "crypto", "funding_floor"
    if zero and not floor and not preipo:
        return "tradfi_perp", name_class(name) or FALLBACK_CLASS["perp"], "funding_zero"
    if preipo and not floor and not zero:
        return "tradfi_perp", "pre_ipo", "pre_ipo_rate"
    return "unclassified", "crypto", "unresolved"


def entry_by_rule(ticker, s, settled=None):
    """The entry `build_market.py --classify` adds for a seen listing (`s`, from listings_seen.json) missing from the file."""
    group, cls, basis = settled or by_rule(ticker, s["type"], s["name"], s["marks"])
    return {"group": group, "cls": cls, "name": s["name"], "basis": basis}


def _settled_perps(seen, ambiguous):
    """A variable funding rate can briefly equal another product's marker.

    Only consult an exact close for this specific ambiguity on an unreviewed
    perpetual. Require a matching ticker, instrument type, name and class.
    """
    pending = {tk for tk in ambiguous if seen[tk].get("type") == "perp"
               and seen[tk].get("name") and seen[tk].get("first") and seen[tk].get("last")}
    resolved = {}
    if not pending:
        return resolved
    for ds in reversed(store.sealed_days()):
        day = store.load_day(ds)
        for tk in list(pending):
            # A removed market may have its last reading before the latest close.
            # Never look through a gap inside its observed lifetime for a match.
            if day["boundary"] > seen[tk]["last"]:
                continue
            pending.remove(tk)
            if day["boundary"] < seen[tk]["first"] or day.get("approx") is not False:
                continue
            row, name = day["listings"].get(tk), seen[tk]["name"]
            if not row or row.get("type") != "perp" or row.get("name") != name:
                continue
            for mark in ("zero", "floor"):
                choice = by_rule(tk, "perp", name, [mark])
                if choice[:2] == (row.get("group"), row.get("cls")):
                    resolved[tk] = choice
                    break
        if not pending:
            break
    return resolved


class Classifier:
    def __init__(self, seen, extra_marks=None):
        """`extra_marks`: {ticker: [mark]} for listings our snapshots never saw, from Variational's supplied daily rows
        (variational.marks): a market that has since closed is classified by the same rules from its funding prints."""
        cfg = read_json(PATH) if os.path.exists(PATH) else {"listings": {}, "swap_financing": {}}
        self.listings = cfg.get("listings", {})
        self.fin_cfg = cfg.get("swap_financing", {})
        self.seen = seen
        self.ambiguous = {tk for tk, s in seen.items() if tk not in self.listings
                          and set(s.get("marks", ())) == {"zero", "floor"}}
        self.settled = _settled_perps(seen, self.ambiguous)
        self.extra_marks = extra_marks or {}
        self.not_in_file = {}
        self.unclassified = set()
        self.class_unresolved = set()

    def get(self, ticker, typ, name):
        e = self.listings.get(ticker)
        if e:
            group, cls, basis = e["group"], e["cls"], e.get("basis")
        else:
            marks = self.seen[ticker].get("marks", []) if ticker in self.seen else self.extra_marks.get(ticker, [])
            if ticker in self.settled:
                if typ != "perp" or name != self.seen[ticker]["name"]:
                    raise ValueError("conflicting market identities for %s, review classification" % ticker)
                group, cls, basis = self.settled[ticker]
            else:
                group, cls, basis = by_rule(ticker, typ, name, marks)
            self.not_in_file[ticker] = (group, cls, basis)
            if group in ("tradfi_perp", "tradfi_swap") and basis != "pre_ipo_rate" and name_class(name) is None:
                self.class_unresolved.add(ticker)
        if group == "unclassified":
            self.unclassified.add(ticker)
        assert group in GROUPS or group == "unclassified", (ticker, group)
        assert cls in CLASSES, (ticker, cls)
        return group, cls, basis

    def every_listing(self):
        """The file's entries plus, for every seen listing missing from it, the entry --classify would add."""
        out = dict(self.listings)
        for tk in sorted(self.seen):
            if tk not in out:
                out[tk] = entry_by_rule(tk, self.seen[tk], self.settled.get(tk))
        return out

    def at_close(self, ticker, row, exact):
        """One public market file has one asset class across its entire history.

        If the latest instrument cannot be matched, do not let an unresolved
        fallback reassign previously classified volume from an exact close.
        """
        result = self.get(ticker, row["type"], row["name"])
        if (exact and ticker in self.ambiguous and row.get("group") in GROUPS
                and (row["group"], row["cls"]) != result[:2]):
            raise ValueError("conflicting historical classification for %s, review classification" % ticker)
        return result


def first_tradfi(cfg=None):
    """The first day a TradFi market was listed: the earliest `listed` date of a TradFi entry in classification.json
    (19 May 2026). Before it every market was crypto, so a day's crypto figure is its total and TradFi is zero, even
    where no per-market rows exist. One place for the builder, the gate and the TradFi share.

    Evidence (2 Dec 2026): Variational's posts call the RWA release upcoming on 6 and 17 Feb 2026 and put RWA markets
    on testnet on 15 May 2026; on 9 Jun 2026 MU is "the 21st RWA listing over the past 20 days" (events.json, "First
    RWA perpetuals"). The supplied daily rows count 2 TradFi markets until 18 May 2026 and 6 on 19 May, when TradFi
    volume goes from $16.9K to $15.5M; the two before it are ZETA (ZetaChain) and QNT (Quant), crypto tokens labelled
    as equities there and crypto here. Our own 22 Jan 2026 snapshot lists 491 perpetuals, all crypto.
    """
    if cfg is None:
        cfg = read_json(PATH) if os.path.exists(PATH) else {"listings": {}}
    dates = [e["listed"]["date"] for e in cfg.get("listings", {}).values()
             if e.get("group") in ("tradfi_perp", "tradfi_swap") and (e.get("listed") or {}).get("date")]
    return min(dates) if dates else None


def sum_group(group):
    """The key a listing's figures are summed under."""
    return "other_crypto" if group == "unclassified" else group
