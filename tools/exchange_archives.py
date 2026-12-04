"""Binance's and OKX's own address archives (proof of reserves) into pipeline/config/exchange_addresses.json's bulk lists.

Each exchange publishes its addresses as a zip of CSV files on its own server, refreshed about monthly. This reads the two
archives as text (zipfile, nothing extracted; run it with `python3 -I`), keeps the EVM addresses on the chains the relay
reads (relay/chain.js CHAINS), and writes them as `lists` beside the per-address entries, which stay as they are:

  {"chain", "network" (the exchange's own name for it), "as_published" (the label the exchange gives the addresses),
   "kind", "source" (the archive's address on the exchange's server), "file" (the CSV inside it), "snapshot" (its date),
   "sha256_16" (the archive's first 16 hex), "addresses" (sorted, lower case)}

one list per chain and label. Binance: `PR<date>_HotCold.csv`, its hot and cold wallets (columns coin, network, address,
balance, Height, Third party custodian name); an address with a custodian name is filed under that label. Its
`_Deposit.csv` (customer deposit addresses, about 900 MB) is not read: rule (b) finds those from their forwarding. OKX:
`okx_por_<YYYYMMDDHH>_V1.csv`, every address row signed with a message (columns coin, Type, Network, Snapshot Height,
address, amount, message, ...); an address is filed under the message it signs ("I am an OKX address", "I am an Okcoin
address").

  python3 -I tools/exchange_archives.py --binance <zip> --binance-url <https://...> \
      --okx <zip> --okx-url <https://...> [--config pipeline/config/exchange_addresses.json]

Either exchange alone is fine; the other's lists are left as they are. The file's note is prose and is not touched.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import re
import sys
import zipfile
from collections import defaultdict
from datetime import datetime
from pathlib import Path

ADDR = re.compile(r"^0x[0-9a-fA-F]{40}$")
# each exchange's network names for the chains the relay reads (relay/chain.js CHAINS). Binance's "HYPE" network
# carries HYPE only, at addresses that are Binance's on HyperEVM as on HyperCore (one key, one address).
NETWORKS = {
    "Binance": {"ETH": "ethereum", "ARBITRUM": "arbitrum", "BASE": "base", "OPTIMISM": "optimism", "BSC": "bsc", "HYPE": "hyperevm"},
    "OKX": {"ETH": "ethereum", "ARBITRUM": "arbitrum", "BASE": "base", "OPTIMISM": "optimism", "BSC": "bsc"},
}
CHAIN_ORDER = ["ethereum", "arbitrum", "base", "optimism", "bsc", "hyperevm"]
HOTCOLD = "hot and cold wallets"


def sha16(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()[:16]


def rows(zf: zipfile.ZipFile, name: str):
    return csv.reader(io.TextIOWrapper(zf.open(name), encoding="utf-8-sig", newline=""))


def binance(path: Path, url: str) -> list[dict]:
    zf = zipfile.ZipFile(path)
    name = next(n for n in zf.namelist() if n.endswith("_HotCold.csv") and not n.startswith("__MACOSX"))
    file = name.rsplit("/", 1)[-1]
    m = re.match(r"PR(\d{2})([A-Z]{3})(\d{2})_", file)
    snapshot = datetime.strptime("".join(m.groups()), "%d%b%y").strftime("%Y-%m-%d")
    it = rows(zf, name)
    head = [c.strip() for c in next(it)]
    col = {k: head.index(k) for k in ("network", "address", "Third party custodian name")}
    labels = defaultdict(set)                             # (chain, network, address) -> custodian names on its rows
    for r in it:
        if len(r) < len(head):
            continue
        net, a = r[col["network"]].strip(), r[col["address"]].strip()
        chain = NETWORKS["Binance"].get(net)
        if not chain or not ADDR.match(a):
            continue
        c = r[col["Third party custodian name"]].strip()
        labels[(chain, net, a.lower())] |= {c} if c else set()
    return lists("Binance", labels, lambda names: f"{HOTCOLD}; third party custodian name: {', '.join(sorted(names))}" if names else HOTCOLD,
                 url, file, snapshot, sha16(path))


def okx(path: Path, url: str) -> list[dict]:
    zf = zipfile.ZipFile(path)
    name = next(n for n in zf.namelist() if n.endswith(".csv") and not n.startswith("__MACOSX"))
    file = name.rsplit("/", 1)[-1]
    snapshot = datetime.strptime(re.search(r"_(\d{10})_", file).group(1), "%Y%m%d%H").strftime("%Y-%m-%d")
    labels, col = defaultdict(set), None
    for r in rows(zf, name):
        cells = [c.strip() for c in r]
        if "address" in cells and "Network" in cells and "message" in cells:   # the address table's header (a coin table comes first)
            col = {k: cells.index(k) for k in ("Network", "address", "message")}
            continue
        if col is None or len(cells) <= max(col.values()):
            continue
        net, a = cells[col["Network"]], cells[col["address"]]
        chain = NETWORKS["OKX"].get(net)
        if chain and ADDR.match(a):
            labels[(chain, net, a.lower())].add(cells[col["message"]])
    return lists("OKX", labels, lambda msgs: " / ".join(sorted(msgs)), url, file, snapshot, sha16(path))


def lists(exchange: str, labels: dict, label_of, url: str, file: str, snapshot: str, sha: str) -> list[dict]:
    if not url.startswith("https://"):
        raise SystemExit(f"{exchange}: the archive's address on the exchange's own server is needed (https://...)")
    group = defaultdict(list)
    for (chain, net, a), names in labels.items():
        group[(chain, net, label_of(names))].append(a)
    out = [{"chain": chain, "network": net, "as_published": label, "kind": "unspecified", "source": url, "file": file,
            "snapshot": snapshot, "sha256_16": sha, "addresses": sorted(set(addrs))}
           for (chain, net, label), addrs in group.items()]
    return sorted(out, key=lambda x: (CHAIN_ORDER.index(x["chain"]), -len(x["addresses"]), x["as_published"]))


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--binance", type=Path)
    p.add_argument("--binance-url")
    p.add_argument("--okx", type=Path)
    p.add_argument("--okx-url")
    p.add_argument("--config", type=Path, default=Path(__file__).resolve().parents[1] / "pipeline" / "config" / "exchange_addresses.json")
    a = p.parse_args(argv)
    doc = json.loads(a.config.read_text(encoding="utf-8"))
    for ex, path, url, read in (("Binance", a.binance, a.binance_url, binance), ("OKX", a.okx, a.okx_url, okx)):
        if path is None:
            continue
        got = read(path, url or "")
        entry = doc["exchanges"].setdefault(ex, {"addresses": []})
        entry["lists"] = got
        print(f"{ex}: " + ", ".join(f"{x['chain']} {len(x['addresses'])} ({x['as_published']})" for x in got), file=sys.stderr)
    a.config.write_text(json.dumps(doc, indent=1, ensure_ascii=True), encoding="utf-8")


if __name__ == "__main__":
    main()
