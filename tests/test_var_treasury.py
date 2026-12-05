"""pipeline/reports/var_treasury.py: the Protocol Treasury's base for the $VAR page, carried on hour to hour from a small
stored state. No network: rows are synthetic, in the shape the reader gives them."""
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _mod():
    own = lambda k: k in ("reports", "sources") or k.startswith(("reports.", "sources."))
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [os.path.join(ROOT, "pipeline")] + [p for p in sys.path if os.path.abspath(p or ".") != os.path.join(ROOT, "tools")]
    try:
        from reports import var_treasury as mod
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return mod


vt = _mod()
T = lambda s: int(__import__("datetime").datetime.strptime(s, "%Y-%m-%dT%H:%M").replace(tzinfo=__import__("datetime").timezone.utc).timestamp())


class TreasuryBase(unittest.TestCase):
    def test_hour_to_hour_the_page_carries_on_from_exactly_this(self):
        st = vt.empty_state(T("2026-12-03T00:00"))
        rows = [(100, 0, T("2026-12-03T10:00"), 5.0, "0xa"), (100, 1, T("2026-12-03T10:00"), 2.5, "0xa"), (120, 0, T("2026-12-04T00:01"), 1.0, "0xb")]
        st = vt.apply(st, rows, 130, T("2026-12-04T00:05"))
        self.assertEqual(st["days"], {"2026-12-03": 7.5}, "a day seen from its start is kept whole")
        self.assertEqual(st["day"], "2026-12-04")
        self.assertEqual(st["today"], 1.0)
        self.assertEqual(st["latest"][0]["tx"], "0xb")
        self.assertEqual(st["latest"][1], {"ts": "2026-12-03T10:00:00Z", "usd": 7.5, "tx": "0xa"}, "a transaction is one row")
        self.assertEqual(st["block"], 130)
        base = vt.base_of(st, {"dates": ["2026-12-01", "2026-12-02"], "inflow": [10.0, 20.0]})
        self.assertEqual(base["treasury_daily"]["dates"], ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"])
        self.assertEqual(base["treasury_daily"]["inflow"], [10.0, 20.0, 7.5, 1.0])
        self.assertAlmostEqual(base["treasury"]["inflow_24h"], 8.5)
        self.assertEqual(vt.check(base), [])
        # an hour later: the minutes before the 24 hours move to the 24 before them (the tile's change)
        st = vt.apply(st, [], 140, T("2026-12-04T10:01"))
        b2 = vt.base_of(st, None)["treasury"]
        self.assertAlmostEqual(b2["inflow_24h"], 1.0)
        self.assertAlmostEqual(b2["prev_24h"], 7.5)
        self.assertAlmostEqual(b2["change_24h"], 1.0 / 7.5 - 1, places=5)

    def test_since_launch_from_the_first_trade_and_never_more_than_its_days(self):
        # spec 42: the money from the token's first trade, added up hour to hour, never larger than the days that hold it
        st = vt.empty_state(T("2026-12-03T00:00"))
        st = vt.apply(st, [(100, 0, T("2026-12-03T10:00"), 5.0, "0xa"), (110, 0, T("2026-12-03T12:10"), 2.0, "0xb")], 115, T("2026-12-03T12:20"))
        st = vt.apply(st, [(120, 0, T("2026-12-03T12:40"), 3.0, "0xc")], 125, T("2026-12-03T13:00"), launch_t=T("2026-12-03T12:05"))
        self.assertEqual(st["since"]["usd"], 5.0, "the payment at 12:10 and the one after the launch is known, not the one at 10:00")
        st = vt.apply(st, [(130, 0, T("2026-12-04T01:00"), 4.0, "0xd")], 135, T("2026-12-04T02:00"), launch_t=T("2026-12-03T12:05"))
        base = vt.base_of(st, None)
        self.assertEqual((base["treasury"]["since"], base["treasury"]["since_launch"]), ("2026-12-03T12:05:00Z", 9.0))
        self.assertEqual(vt.check(base), [])
        base["treasury"]["since_launch"] = 99.0
        self.assertTrue(any("since_launch" in e for e in vt.check(base)), "larger than the days from the launch fails the check")
        # a state that began after the launch cannot know it: no figure
        late = vt.apply(vt.empty_state(T("2026-12-03T13:00")), [], 140, T("2026-12-03T14:00"), launch_t=T("2026-12-03T12:05"))
        unknown = vt.base_of(late, None)["treasury"]
        self.assertEqual(unknown["since"], "2026-12-03T12:05:00Z")
        self.assertIsNone(unknown["since_launch"])

    def test_a_corrected_origin_recomputes_only_the_since_launch_total(self):
        start = T("2026-12-01T00:00")
        st = vt.empty_state(start)
        rows = [(1, 0, start + 60, 5, "a"), (2, 0, start + 3600, 20, "b")]
        vt.apply(st, rows, 2, start + 7200, start)
        before = vt.base_of(st, None)
        self.assertEqual(before["treasury"]["since_launch"], 25)
        vt.apply(st, [], 2, start + 7200, start + 3600)
        after = vt.base_of(st, None)
        self.assertEqual((after["treasury"]["since"], after["treasury"]["since_launch"]), (vt.stamp(start + 3600), 20))
        for k in before["treasury"].keys() - {"since", "since_launch"}:
            self.assertEqual(before["treasury"][k], after["treasury"][k], k)
        self.assertEqual(before["treasury_daily"], after["treasury_daily"])
        vt.apply(st, [], 2, start + 7200, None)
        self.assertNotIn("since", vt.base_of(st, None)["treasury"])
        self.assertEqual(vt.base_of(st, None)["treasury"]["today"], 25)

    def test_recompute_uses_only_retained_complete_minutes_or_hours(self):
        import copy
        t = T("2026-12-01T00:00")
        st = vt.empty_state(t)
        vt.apply(st, [(1, 0, t + 3601, 20, "a"), (2, 0, t + 4 * 86400, 7, "b")], 2, t + 4 * 86400, t)
        for delta, expected in ((3600, 27), (2 * 3600, 7), (3601, None), (-86400, None)):
            with self.subTest(delta=delta):
                state = copy.deepcopy(st)
                vt.set_origin(state, t + delta)
                base = vt.base_of(state, None)["treasury"]
                self.assertEqual((base["since"], base["since_launch"]), (vt.stamp(t + delta), expected))
        old = copy.deepcopy(st)
        del old["hours_from"]
        vt.apply(old, [], 2, t + 4 * 86400, t + 3600)
        self.assertIsNone(vt.base_of(old, None)["treasury"]["since_launch"], "a legacy hour without coverage cannot certify the total")

    def test_an_empty_answer_is_asked_again_of_every_endpoint(self):
        # an endpoint that is throttled or behind answers [] where the chain holds transfers: the next one is asked
        import io, json as _json
        from unittest import mock
        answers = iter([_json.dumps({"jsonrpc": "2.0", "id": 1, "result": []}), _json.dumps({"jsonrpc": "2.0", "id": 1, "result": [{"x": 1}]})])
        with mock.patch.object(vt, "rpc", return_value=[]), mock.patch.object(vt.urllib.request, "urlopen", side_effect=lambda *a, **k: io.BytesIO(next(answers).encode())):
            self.assertEqual(vt.logs({"fromBlock": "0x1", "toBlock": "0x2"}), [{"x": 1}])
        with mock.patch.object(vt, "rpc", return_value=[]), mock.patch.object(vt.urllib.request, "urlopen", side_effect=lambda *a, **k: io.BytesIO(b'{"result": []}')):
            self.assertEqual(vt.logs({"fromBlock": "0x1", "toBlock": "0x2"}), [], "kept empty only when no endpoint has any")

    def test_a_zero_log_time_is_read_from_the_block_never_1970(self):
        # Arbitrum endpoints answer blockTimestamp "0x0" for their newest blocks (relay4's review): that payment is dated
        # by its block, so it stays in the 24-hour and since-launch figures
        from unittest import mock
        block_t = T("2026-12-04T14:56")
        rows = [{"blockNumber": "0x10", "logIndex": "0x0", "data": hex(5000000), "transactionHash": "0xa", "blockTimestamp": "0x0"},
                {"blockNumber": "0x11", "logIndex": "0x1", "data": hex(1000000), "transactionHash": "0xb"},
                {"blockNumber": "0x12", "logIndex": "0x0", "data": hex(2000000), "transactionHash": "0xc", "blockTimestamp": hex(block_t + 9)}]
        with mock.patch.object(vt, "logs", return_value=rows), mock.patch.object(vt, "block_ts", return_value=block_t):
            out, _ = vt.inflows(0x10, 0x12)
        self.assertEqual([r[2] for r in out], [block_t, block_t, block_t + 9])
        self.assertTrue(all(r[2] > T("2020-01-01T00:00") for r in out))

    def test_the_hour_reads_within_its_budget_and_carries_on_from_there(self):
        # a slow endpoint never holds the publish job: the read stops at its budget, the state is behind and catching up,
        # and the next hour reads on from the last block read whole
        import tempfile
        from pathlib import Path
        from unittest import mock
        calls = []
        def fake_rpc(method, params, tries=3):
            if method == "eth_getBlockByNumber":
                n = 10 ** 6 if params[0] == "latest" else int(params[0], 16)
                return {"number": hex(n), "timestamp": hex(T("2026-12-04T00:00") + (n - 10 ** 6) // 4)}
            calls.append(params[0]["fromBlock"])
            return [{"blockNumber": params[0]["fromBlock"], "logIndex": "0x0", "data": hex(1000000), "transactionHash": "0x%d" % len(calls)}]
        clock = iter(range(0, 10000, 100))
        with tempfile.TemporaryDirectory() as d, mock.patch.object(vt, "rpc", side_effect=fake_rpc), mock.patch.object(vt.time, "time", side_effect=lambda: next(clock)):
            (Path(d) / "var").mkdir()
            (Path(d) / "var" / "treasury_state.json").write_text(__import__("json").dumps(dict(vt.empty_state(T("2026-12-02T00:00")), block=10 ** 6 - 10 * vt.CHUNK)))
            vt.build(Path(d), None, False)
            st = __import__("json").loads((Path(d) / "var" / "treasury_state.json").read_text())
            self.assertTrue(st["catching_up"])
            self.assertLess(st["block"], 10 ** 6)
            self.assertEqual(st["block"] + 1 - (10 ** 6 - 10 * vt.CHUNK + 1), len(calls) * vt.CHUNK, "the state stands at the last block read whole")

    def test_a_block_s_time_is_asked_for_once_however_many_transfers_it_holds(self):
        # arb1.arbitrum.io answered blockTimestamp "0x0" on every log (4 Dec 2026: an hour's 8,734 transfers in 121 blocks),
        # and the reader asked for the block once a transfer: one request a block, and none where a log of it has a time
        from unittest import mock
        block_t = T("2026-12-04T21:00")
        rows = [{"blockNumber": hex(100 + i // 70), "logIndex": hex(i % 70), "data": hex(1000000), "transactionHash": "0x%x" % (i // 70),
                 "blockTimestamp": "0x0"} for i in range(700)]
        rows[-1]["blockTimestamp"] = hex(block_t + 109)          # block 109: one of its logs carries the time
        rows = rows[-70:] + rows[:-70]                             # in any order the endpoint likes
        asked = []
        with mock.patch.object(vt, "logs", return_value=rows), mock.patch.object(vt, "block_ts", side_effect=lambda n: asked.append(n) or block_t + n):
            out, upto = vt.inflows(100, 109)
        self.assertEqual((len(out), upto), (700, 109))
        self.assertEqual(len(asked), len(set(asked)), "never twice for one block")
        self.assertLessEqual(set(asked), set(range(100, 110)))
        self.assertGreaterEqual(len(asked), 9)
        self.assertEqual({r[2] - r[0] for r in out}, {block_t}, "every transfer carries its own block's time")
        self.assertEqual(out, sorted(out))

    def test_the_budget_holds_inside_a_range_and_no_transfer_is_lost_or_read_twice(self):
        # the budget runs out while block times are being read: the blocks read whole are kept, the place stands at the
        # last of them, and the next hour reads on from the block after it
        from unittest import mock
        block_t = T("2026-12-04T21:00")
        rows = [{"blockNumber": hex(100 + i // 3), "logIndex": hex(i % 3), "data": hex((i + 1) * 1000000), "transactionHash": "0x%x" % i,
                 "blockTimestamp": "0x0"} for i in range(30)]     # ten blocks, three transfers each
        def logs(p):
            a, b = int(p["fromBlock"], 16), int(p["toBlock"], 16)
            return [r for r in rows if a <= int(r["blockNumber"], 16) <= b]
        clock = iter([0, 0, 0, 0] + [200] * 60)                   # past the budget once four blocks' times were read
        with mock.patch.object(vt, "logs", side_effect=logs), mock.patch.object(vt, "block_ts", side_effect=lambda n: block_t + n), \
                mock.patch.object(vt.time, "time", side_effect=lambda: next(clock)):
            first, upto = vt.inflows(100, 109, deadline=100)
        self.assertEqual((upto, len(first)), (103, 12), "four blocks read whole")
        self.assertTrue(all(r[0] <= upto for r in first))
        with mock.patch.object(vt, "logs", side_effect=logs), mock.patch.object(vt, "block_ts", side_effect=lambda n: block_t + n):
            rest, end = vt.inflows(upto + 1, 109)
        self.assertEqual(end, 109)
        both = first + rest
        self.assertEqual(len(both), 30)
        self.assertEqual(len({(r[0], r[1]) for r in both}), 30, "no transfer twice")
        self.assertAlmostEqual(sum(r[3] for r in both), sum(range(1, 31)))
        # the budget spent as soon as the range is read: the first block that needs its time is still read, so the place
        # moves on by a block at least and a slow hour never leaves the reader where it was
        late = iter([0] + [200] * 60)
        with mock.patch.object(vt, "logs", side_effect=logs), mock.patch.object(vt, "block_ts", side_effect=lambda n: block_t + n), \
                mock.patch.object(vt.time, "time", side_effect=lambda: next(late)):
            one, at = vt.inflows(100, 109, deadline=100)
        self.assertEqual((len(one), at), (3, 100))

    def test_a_refusing_endpoint_costs_one_request_and_the_one_that_answered_is_asked_first(self):
        # 4 Dec 2026: the first endpoint answered HTTP 429 and every call tried it three times with pauses before the
        # next one, about seven seconds a call. A refusal goes to the next endpoint at once, without a pause, and the
        # endpoint that answered is asked first from then on. A null result (a block not held yet) is a refusal too.
        import io, json as _json
        from unittest import mock
        asked, slept = [], []
        def urlopen(req, timeout=None):
            host = req.full_url.split("/")[2]
            asked.append(host)
            self.assertEqual(timeout, vt.TIMEOUT_S)
            if host == vt.RPCS[0].split("/")[2]:
                raise OSError("HTTP Error 429: Too Many Requests")
            if host == vt.RPCS[1].split("/")[2] and _json.loads(req.data)["method"] == "eth_getBlockByNumber":
                return io.BytesIO(b'{"jsonrpc":"2.0","id":1,"result":null}')
            return io.BytesIO(b'{"jsonrpc":"2.0","id":1,"result":{"timestamp":"0x10"}}')
        hosts = [u.split("/")[2] for u in vt.RPCS]
        with mock.patch.object(vt, "_answered", 0), mock.patch.object(vt.urllib.request, "urlopen", side_effect=urlopen), \
                mock.patch.object(vt.time, "sleep", side_effect=slept.append):
            self.assertEqual(vt.rpc("eth_blockNumber", []), {"timestamp": "0x10"})
            self.assertEqual(asked, hosts[:2], "the refusal, then the next endpoint")
            del asked[:]
            self.assertEqual(vt.rpc("eth_blockNumber", []), {"timestamp": "0x10"})
            self.assertEqual(asked, hosts[1:2], "the one that answered is asked first")
            del asked[:]
            self.assertEqual(vt.block_ts(5), 16)
            self.assertEqual(asked, hosts[1:3], "a null result is a refusal: the next endpoint has the block")
        self.assertEqual(slept, [], "no pause while another endpoint is still to be asked")
        # every endpoint refusing: each is asked `tries` times, a pause between the rounds, then the error names the call
        with mock.patch.object(vt, "_answered", 0), mock.patch.object(vt.urllib.request, "urlopen", side_effect=OSError("down")), \
                mock.patch.object(vt.time, "sleep", side_effect=slept.append):
            with self.assertRaises(RuntimeError) as err:
                vt.rpc("eth_blockNumber", [])
        self.assertIn("eth_blockNumber", str(err.exception))
        self.assertEqual(slept, [1, 2, 3])

    def test_a_partial_first_day_is_not_kept_as_a_day(self):
        st = vt.empty_state(T("2026-12-03T06:00"))
        st = vt.apply(st, [(1, 0, T("2026-12-03T07:00"), 3.0, "0xc")], 5, T("2026-12-04T01:00"))
        self.assertEqual(st["days"], {})

    def test_offline_with_no_state_writes_an_empty_base(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(vt.build(Path(d), None, offline=True), {})
        self.assertEqual(vt.check({}), [])
        self.assertTrue(vt.check({"treasury": {"minutes": [[0, 1]], "inflow_24h": 5, "prev_24h": 0, "day": "x", "today": 0, "block": 1}, "treasury_daily": {"dates": ["y"], "inflow": [0]}}))


if __name__ == "__main__":
    unittest.main()
