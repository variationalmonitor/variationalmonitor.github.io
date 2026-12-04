"""tools/exchange_archives.py on two small archives shaped like Binance's and OKX's own (no download, nothing extracted)."""
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import exchange_archives as ea

A = lambda n: "0x" + format(n, "040x")


class ExchangeArchivesTests(unittest.TestCase):
    def test_lists_per_chain_and_label_beside_the_per_address_entries(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            with zipfile.ZipFile(d / "b.zip", "w") as z:
                z.writestr("wallet_address_20261111/PR12NOV26_HotCold.csv",
                           "﻿coin,network,address,balance,Height,Third party custodian name\n"
                           f"USDT,ETH,{A(1).upper().replace('0X', '0x')},1,1,\n"
                           f"USDC,ETH,{A(1)},1,1,\n"
                           f"USDT,ETH,{A(2)},1,1,Ceffu\n"
                           f"BNB,BSC,{A(3)},1,1,\n"
                           f"AVAX,AVAXC,{A(4)},1,1,\n"                       # a chain the relay does not read
                           "BTC,BTC,bc1qexample,1,1,\n")
                z.writestr("wallet_address_20261111/PR12NOV26_Deposit.csv", "never read\n")
                z.writestr("__MACOSX/wallet_address_20261111/._PR12NOV26_HotCold.csv", "resource fork")
            with zipfile.ZipFile(d / "o.zip", "w") as z:
                z.writestr("okx_por_2026110100_V1.csv",
                           "coin,amount\nUSDC,1\n\n"
                           "coin,Type,Network,Snapshot Height,address,amount,message,signature1,signature2,redeem script/ public key,EOA1,EOA2\n"
                           f"USDC,Non Staking,ETH,1,{A(5)},1,I am an OKX address,s,s,,,\n"
                           f"USDT,Non Staking,ETH,1,{A(6)},1,I am an Okcoin address,s,s,,,\n"
                           f"USDC,Non Staking,ARBITRUM,1,{A(5)},1,I am an OKX address,s,s,,,\n"
                           "BTC,Non Staking,BTC,1,1BoatSLRHtKNngkdXEeobR76b53LETtpyT,1,I am an OKX address,s,s,,,\n")
            cfg = d / "exchange_addresses.json"
            keep = {"chain": "ethereum", "address": A(9), "kind": "unspecified", "source": "https://x.example/por.csv", "as_published": "x"}
            cfg.write_text(json.dumps({"note": "n", "read": "2026-12-04", "exchanges": {"OKX": {"addresses": []}, "Bybit": {"addresses": [keep]}}}))
            ea.main(["--binance", str(d / "b.zip"), "--binance-url", "https://public.bnbstatic.com/p.zip",
                     "--okx", str(d / "o.zip"), "--okx-url", "https://static.okx.com/p.zip", "--config", str(cfg)])
            doc = json.loads(cfg.read_text())
            self.assertEqual(doc["exchanges"]["Bybit"]["addresses"], [keep])
            self.assertEqual(doc["note"], "n")
            b = [(l["chain"], l["as_published"], l["addresses"], l["snapshot"], l["file"]) for l in doc["exchanges"]["Binance"]["lists"]]
            self.assertEqual(b, [("ethereum", "hot and cold wallets", [A(1)], "2026-11-12", "PR12NOV26_HotCold.csv"),
                                 ("ethereum", "hot and cold wallets; third party custodian name: Ceffu", [A(2)], "2026-11-12", "PR12NOV26_HotCold.csv"),
                                 ("bsc", "hot and cold wallets", [A(3)], "2026-11-12", "PR12NOV26_HotCold.csv")])
            o = [(l["chain"], l["as_published"], l["addresses"], l["snapshot"]) for l in doc["exchanges"]["OKX"]["lists"]]
            self.assertEqual(o, [("ethereum", "I am an OKX address", [A(5)], "2026-11-01"), ("ethereum", "I am an Okcoin address", [A(6)], "2026-11-01"),
                                 ("arbitrum", "I am an OKX address", [A(5)], "2026-11-01")])
            self.assertEqual(doc["exchanges"]["OKX"]["addresses"], [])
            self.assertTrue(all(len(l["sha256_16"]) == 16 for e in doc["exchanges"].values() for l in e.get("lists", [])))

    def test_an_archive_without_the_exchanges_own_address_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "o.zip"
            with zipfile.ZipFile(p, "w") as z:
                z.writestr("okx_por_2026110100_V1.csv", "coin,Type,Network,Snapshot Height,address,amount,message,a,b,c,d,e\n")
            with self.assertRaises(SystemExit):
                ea.okx(p, "a forum post")


if __name__ == "__main__":
    unittest.main()
