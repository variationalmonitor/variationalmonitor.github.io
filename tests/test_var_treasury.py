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


def hex_word(n):
    return f"0x{n:064x}"


def reader(start, one, two, fault):
    def rpc(url, calls, deadline):
        if url not in (one, two) or (fault == "one" and url == two):
            raise OSError("throttled")
        rows = [{"blockNumber": hex(n), "logIndex": "0x0", "transactionIndex": "0x4", "data": hex_word(usd),
                 "blockHash": hex_word(n), "transactionHash": hex_word(n + 800), "blockTimestamp": "0x0",
                 "address": vt.USDC, "topics": [vt.TRANSFER, hex_word(3), vt.PAD], "removed": False}
                for n, usd in [(100, 1000001), (101, 2500000)]]
        if fault == "both-empty" or (fault == "empty" and url == two):
            rows = []
        if url == two:
            if fault == "partial":
                rows.pop()
            if fault == "reorder":
                rows.reverse()
            if fault == "wrong-tx":
                rows[0]["transactionHash"] = "0x01"
            if fault == "wrong-filter":
                rows[0]["topics"][-1] = hex_word(8)
            if fault == "duplicate":
                rows.append(dict(rows[0]))
            if fault == "removed":
                rows[0]["removed"] = True
            if fault == "other-block":
                rows[0]["blockHash"] = hex_word(200)
        out = []
        for method, args in calls:
            if method == "eth_getLogs":
                self_filter = args[0]
                assert self_filter["address"] == vt.USDC and self_filter["topics"] == [vt.TRANSFER, None, vt.PAD]
                out.append(rows)
            elif method == "eth_chainId":
                out.append("0x1" if url == two and fault == "chain" else hex(vt.CHAIN))
            else:
                n = int(args[0], 16)
                h = n + 1000 if url == two and ((n == 103 and fault == "end") or (n == 99 and fault == "prior")) else n
                t = start + n - 100
                if url == two and n == 101 and fault == "order":
                    t = start - 1
                out.append({"hash": hex_word(h), "number": hex(n), "timestamp": hex(t)})
        return out
    return rpc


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

    def test_complete_lists_require_two_independent_matching_anchors_and_canonical_dates(self):
        from unittest import mock
        start = T("2026-12-04T00:00")
        old = vt.Header(99, hex_word(99), start - 1)
        one, two, *_ = vt.RPCS

        for fault in ("one", "partial", "empty", "end", "prior", "chain", "order", "wrong-tx", "wrong-filter",
                      "duplicate", "removed", "other-block"):
            with self.subTest(fault=fault), mock.patch.object(vt, "request", side_effect=reader(start, one, two, fault)):
                self.assertIsNone(vt.agreed_range(100, 103, float("inf"), start + 120, old, start))
        with mock.patch.object(vt, "request", side_effect=reader(start, one, two, "reorder")):
            got, end = vt.agreed_range(100, 103, float("inf"), start + 120, old, start)
        self.assertEqual(end, vt.Header(103, hex_word(103), start + 3))
        self.assertEqual(got, [(100, 0, start, 1.000001, hex_word(900)), (101, 0, start + 1, 2.5, hex_word(901))])
        with mock.patch.object(vt, "request", side_effect=reader(start, one, two, "both-empty")):
            self.assertEqual(vt.agreed_range(100, 103, float("inf"), start + 120, old, start), ([], end))
        with mock.patch.object(vt, "RPCS", [one, one + "/another-path"]), \
                mock.patch.object(vt, "request", side_effect=reader(start, one, two, "reorder")):
            self.assertIsNone(vt.agreed_range(100, 103, float("inf"), start + 120, old, start))

    def test_log_timestamps_come_from_one_canonical_header_per_block_and_provider(self):
        from unittest import mock
        start = T("2026-12-04T00:00")
        old = vt.Header(99, hex_word(99), start - 1)
        one, two, *_ = vt.RPCS
        header_calls = []
        canonical = reader(start, one, two, "reorder")
        def several_transfers(url, calls, deadline):
            result = canonical(url, calls, deadline)
            for (method, params), answer in zip(calls, result):
                if method == "eth_getBlockByNumber":
                    header_calls.append((url, int(params[0], 16)))
                if method == "eth_getLogs":
                    same = next(r for r in answer if r["blockNumber"] == "0x64")
                    answer.append(dict(same, logIndex="0x1", data=hex_word(500000), blockTimestamp="0x0"))
            return result
        with mock.patch.object(vt, "request", side_effect=several_transfers):
            rows, _ = vt.agreed_range(100, 103, float("inf"), start + 120, old, start)
        self.assertEqual([r[2] for r in rows], [start, start, start + 1])
        self.assertEqual(len(header_calls), len(set(header_calls)))
        self.assertEqual({n for _, n in header_calls}, {99, 100, 101, 103})
        with mock.patch.object(vt, "request", side_effect=canonical), mock.patch.object(vt, "ROWS_CAP", 2), \
                self.assertRaises(vt.TreasuryRangeLimit):
            vt.agreed_range(100, 103, float("inf"), start + 120, old, start)

    def test_a_narrower_proved_range_is_reused_and_retry_after_prevents_repeat_requests(self):
        import io
        from unittest import mock
        start = T("2026-12-04T00:00")
        a = vt.Header(99, hex_word(99), start - 1)
        end = vt.Header(105, hex_word(105), start + 5)
        visited = []
        def narrow(lo, hi, deadline, now, prior, origin):
            visited.append((lo, hi))
            if hi - lo + 1 > 2:
                raise vt.TreasuryRangeLimit("explicit provider range limit")
            return [(lo, 0, start, 1, hex_word(lo))], vt.Header(hi, hex_word(hi), start + hi - 100)
        with mock.patch.object(vt, "CHUNK", 4), \
                mock.patch.object(vt, "agreed_range", side_effect=narrow), mock.patch.object(vt.time, "monotonic", return_value=0):
            rows, got = vt.inflows(100, end, 100, start + 120, a, start)
        self.assertEqual(visited, [(100, 103), (100, 101), (102, 103), (104, 105)])
        self.assertEqual([r[0] for r in rows], [100, 102, 104])
        self.assertEqual(got, end)
        u = vt.RPCS[0]
        calls = [("eth_chainId", [])]
        retry = vt.urllib.error.HTTPError(u, 429, "throttled", {"Retry-After": "30"}, io.BytesIO())
        with mock.patch.object(vt, "_paused_until", {}), mock.patch.object(vt.urllib.request, "urlopen",
                side_effect=[retry, io.BytesIO(b'{"id":0,"jsonrpc":"2.0","result":"0xa4b1"}')]) as opened:
            with mock.patch.object(vt.time, "monotonic", return_value=100):
                with self.assertRaises(vt.urllib.error.HTTPError):
                    vt.request(u, calls, 200)
                with self.assertRaises(TimeoutError):
                    vt.request(u, calls, 200)
            self.assertEqual(opened.call_count, 1)
            with mock.patch.object(vt.time, "monotonic", return_value=131):
                self.assertEqual(vt.request(u, calls, 200), ["0xa4b1"])
            self.assertEqual(opened.call_count, 2)

    def test_capped_short_range_resumes_at_the_first_unverified_block(self):
        from unittest import mock
        start = T("2026-12-04T00:00")
        old = vt.Header(99, hex_word(99), start - 1)
        end = vt.Header(200, hex_word(200), start + 100)
        visited = []
        data = [{"blockNumber": hex(block), "logIndex": hex(i), "transactionIndex": "0x0", "data": hex_word(1),
                 "blockHash": hex_word(block), "transactionHash": hex_word(block + 800),
                 "address": vt.USDC, "topics": [vt.TRANSFER, hex_word(3), vt.PAD], "removed": False}
                for block, count in ((149, 5000), (150, 5001)) for i in range(count)]

        def scan(url, calls, deadline):
            answers = []
            for method, args in calls:
                if method == "eth_getLogs":
                    lo, hi = int(args[0]["fromBlock"], 16), int(args[0]["toBlock"], 16)
                    visited.append((url, lo, hi))
                    if lo == 150 and (hi != lo or not available):
                        raise vt.TreasuryRangeLimit("provider width refusal")
                    answers.append([row for row in data if lo <= int(row["blockNumber"], 16) <= hi][:vt.ROWS_CAP])
                elif method == "eth_chainId":
                    answers.append(hex(vt.CHAIN))
                else:
                    h = int(args[0], 16)
                    answers.append({"hash": hex_word(h), "number": hex(h), "timestamp": hex(start + h - 100)})
            return answers

        with mock.patch.object(vt, "RPCS", vt.RPCS[:2]), mock.patch.object(vt, "request", side_effect=scan):
            available = False
            first, checkpoint = vt.inflows(100, end, float("inf"), start + 120, old, start)
            self.assertEqual((checkpoint.block, len(first)), (149, 5000))
            self.assertEqual({lo for _, lo, _ in visited}, {100, 150})
            self.assertEqual({(lo, hi) for _, lo, hi in visited if lo == 100}, {(100, 200), (100, 149)})
            self.assertEqual(len([1 for _, lo, hi in visited if lo == hi == 150]), 2)
            visited.clear()
            available = True
            remaining, got = vt.inflows(checkpoint.block + 1, end, float("inf"), start + 120, checkpoint, start)
        self.assertEqual(min(lo for _, lo, _ in visited), 150)
        self.assertEqual(got, end)
        self.assertEqual(len(remaining), 5001)
        self.assertEqual(len({(row[0], row[1]) for row in first + remaining}), 10001)

    def test_only_explicit_log_width_refusal_asks_for_a_smaller_range(self):
        import io
        import json
        from unittest import mock
        calls = [("eth_getLogs", [{"fromBlock": "0x64", "toBlock": "0xc8"}])]
        for message, kind in (("maximum block range is 100", vt.TreasuryRangeLimit), ("rate limited", ValueError)):
            payload = {"jsonrpc": "2.0", "id": 0, "error": {"code": -32005, "message": message}}
            with self.subTest(message=message), mock.patch.object(vt.urllib.request, "urlopen",
                    return_value=io.BytesIO(json.dumps(payload).encode())), self.assertRaises(kind) as rejected:
                vt.request(vt.RPCS[0], calls, float("inf"))
            self.assertIs(type(rejected.exception), kind)

        start = T("2026-12-04T00:00")
        old = vt.Header(99, hex_word(99), start - 1)
        end = vt.Header(800, hex_word(800), start + 700)
        with mock.patch.object(vt, "request", side_effect=TimeoutError("provider unavailable")) as rpc:
            self.assertEqual(vt.inflows(100, end, float("inf"), start + 700, old, start), ([], old))
        self.assertEqual(rpc.call_count, len(vt.RPCS))

    def test_the_budget_commits_only_the_last_complete_range_and_resumes(self):
        from unittest import mock
        start = T("2026-12-04T00:00")
        a = vt.Header(99, hex_word(99), start - 1)
        end = vt.Header(103, hex_word(103), start + 3)
        requested = []
        def agreed(lo, hi, deadline, now, prior, origin):
            requested.append((lo, hi, prior))
            return [(lo, 0, start, 1, hex_word(900))], vt.Header(hi, hex_word(hi), start + hi - 100)
        with mock.patch.object(vt, "CHUNK", 2), mock.patch.object(vt, "agreed_range", side_effect=agreed), \
                mock.patch.object(vt.time, "monotonic", side_effect=[0, 200]):
            seen, prior = vt.inflows(100, end, 100, start + 120, a, start)
        self.assertEqual((len(seen), prior.block), (1, 101))
        with mock.patch.object(vt, "CHUNK", 2), mock.patch.object(vt, "agreed_range", side_effect=agreed), \
                mock.patch.object(vt.time, "monotonic", return_value=0):
            more, stop = vt.inflows(prior.block + 1, end, 100, start + 120, prior, start)
        self.assertEqual((len(more), stop), (1, end))
        self.assertEqual([(r[0], r[1]) for r in seen + more], [(100, 0), (102, 0)])
        self.assertEqual(requested, [(100, 101, a), (102, 103, prior)])

    def test_bootstrap_keeps_legacy_dated_figures_until_48_hours_are_independently_verified(self):
        import json
        import tempfile
        from pathlib import Path
        from unittest import mock
        day = T("2026-12-06T00:00")
        first = day - 2 * 86400
        old = vt.apply(vt.empty_state(first), [(100, 0, day + 60, 70.0, hex_word(42))], 150, day + 100)
        head = vt.Header(180, hex_word(180), day + 180)
        midway = vt.Header(130, hex_word(130), day - 20)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "var" / "treasury_state.json"
            vt.write_json(path, old)
            with mock.patch.object(vt, "advisory_header", return_value=head), mock.patch.object(vt, "block_at", return_value=80), \
                    mock.patch.object(vt, "inflows", return_value=([], midway)):
                shown = vt.build(root, None, False, now=day + 181)["treasury"]
            self.assertEqual((shown["block"], shown["today"], shown["coverage"]), (150, 70, None))
            pending = json.loads(path.read_text())
            self.assertEqual(pending["verified_scan"]["head_hash"], midway.hash)
            self.assertEqual(vt.build(root, None, True)["treasury"], shown)
            with mock.patch.object(vt, "advisory_header", return_value=head), \
                    mock.patch.object(vt, "inflows", return_value=([(160, 0, day + 120, 80, hex_word(43))], head)) as fn:
                shown = vt.build(root, None, False, now=day + 181)["treasury"]
                self.assertEqual(fn.call_args.args[0], 131)
                self.assertEqual(fn.call_args.args[4], midway)
            self.assertEqual((shown["block"], shown["today"], shown["coverage"]), (180, 80, {"from": first, "hash": head.hash}))
            self.assertNotIn("verified_scan", json.loads(path.read_text()))

    def test_an_unproven_range_cannot_move_a_seed_or_write_a_new_base(self):
        from pathlib import Path
        import tempfile
        from unittest import mock
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            head = vt.Header(103, hex_word(103), T("2026-12-06T01:00"))
            with mock.patch.object(vt, "advisory_header", return_value=head), mock.patch.object(vt, "block_at", return_value=100), \
                    mock.patch.object(vt, "agreed_range", return_value=None):
                self.assertEqual(vt.build(root, None, False, now=head.ts), {})
            self.assertFalse((root / "var" / "treasury_state.json").exists())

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
