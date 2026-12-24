"""The daily Arbitrum update must finish even when a gateway restricts public access."""
import gzip
import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pipeline/onchain"))
import common as C
import indexer


DENIED = {"jsonrpc": "2.0", "id": None, "error": {
    "code": -32005, "message": "Public access is temporarily limited, use an access key"}}
BLOCK = 536_163_849


def restricted(body=DENIED, headers=None):
    return HTTPError("https://example.invalid/", 429, "Too Many Requests", headers or {},
                     io.BytesIO(gzip.compress(json.dumps(body).encode())))


def response(body):
    return io.BytesIO(json.dumps(body).encode())


def balance(value):
    # One successful Multicall3 result, with a 32-byte balance.
    return "0x" + "".join("%064x" % x for x in (32, 1, 32, 1, 64, 32, value))


class OnchainRPCTests(unittest.TestCase):
    def setUp(self):
        for mapping in (C._paused_until, C._last_call, indexer.COOLDOWN):
            p = patch.dict(mapping, clear=True)
            p.start()
            self.addCleanup(p.stop)
        for obj, name in [(C.urllib.request, "urlopen"), (C.time, "sleep"), (C.time, "monotonic")]:
            p = patch.object(obj, name)
            setattr(self, name, p.start())
            self.addCleanup(p.stop)
        self.monotonic.return_value = 1000

    def test_denied_gateway_is_skipped_across_batches_until_expiry(self):
        self.urlopen.side_effect = [
            restricted(), response({"result": balance(4)}), response({"result": balance(7)}),
            response({"result": balance(9)}), response({"result": "ready"})]
        values, n = indexer.multicall_balances([bytes([i])*20 for i in range(3)], BLOCK, batch=1, threads=1)
        self.assertEqual((values, n), ([4, 7, 9], 3))
        calls = [call.args[0] for call in self.urlopen.call_args_list]
        self.assertEqual([c.full_url for c in calls],
                         [C.PROVIDERS_RPC[p]["url"] for p in ["tenderly", "sequence", "sequence", "sequence"]])
        self.assertEqual(calls[0].data, calls[1].data)
        self.assertTrue(all(json.loads(c.data)["params"][1] == hex(BLOCK) for c in calls))
        self.assertTrue(all(c.args[0] <= 0.35 for c in self.sleep.call_args_list))
        self.monotonic.return_value += C.ACCESS_PAUSE_S
        self.assertEqual(C.rpc("tenderly", "eth_blockNumber", []), "ready")

    def test_blocked_repair_batch_switches_immediately_and_keeps_block(self):
        self.urlopen.side_effect = [response([DENIED]), response([{"id": 0, "result": "0xf"}])]
        self.assertEqual(indexer.eth_call_batch([(C.USDC, "0x00", BLOCK)]), [15])
        first, second = [c.args[0] for c in self.urlopen.call_args_list]
        self.assertEqual(first.data, second.data)
        self.assertEqual(json.loads(second.data)[0]["params"][1], hex(BLOCK))
        self.sleep.assert_not_called()

    def test_range_limit_with_same_code_still_splits(self):
        self.urlopen.return_value = response({"error": {"code": -32005, "message": "block range too large"}})
        with self.assertRaises(C.RpcSplit):
            C.rpc("tenderly", "eth_getLogs", [{}])
        self.assertFalse(C._paused_until)

    def test_temporary_throttle_still_backs_off(self):
        self.urlopen.side_effect = [restricted({"error": {"code": -32005, "message": "too many requests"}}),
                                    response({"result": "ok"})]
        self.assertEqual(C.rpc("tenderly", "eth_blockNumber", []), "ok")
        self.sleep.assert_any_call(3.0)
        self.assertFalse(C._paused_until)

    def test_request_specific_429_preserves_pruned_block_hint(self):
        self.urlopen.side_effect = [restricted({"error": {"message": "historical state is not available"}}),
                                    response({"result": "0x11"})]
        self.assertEqual(C.rpc_any("eth_call", [{}, hex(BLOCK)], order=("arbitrum", "sequence")), "0x11")
        self.assertEqual(self.urlopen.call_count, 2)
        self.sleep.assert_not_called()
        self.assertFalse(C._paused_until)

    def test_no_available_provider_cannot_synthesize_balances(self):
        self.urlopen.side_effect = [restricted(headers={"x-tdly-egress-remaining": "0"}, body={}),
                                    restricted(), restricted()]
        with self.assertRaises(C.RpcError):
            indexer.multicall_balances([bytes(20)], BLOCK)
        with self.assertRaises(C.RpcError):
            C.rpc_any("eth_call", [{}, hex(BLOCK)])
        self.assertEqual(self.urlopen.call_count, 3)
        self.sleep.assert_not_called()

    def test_replacement_must_return_every_balance(self):
        self.urlopen.side_effect = [restricted(), response({"result": balance(123)})]
        with self.assertRaisesRegex(C.RpcError, "1 results for 2 calls"):
            indexer.multicall_balances([bytes(20), bytes(20)], BLOCK)
