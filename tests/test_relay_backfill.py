"""Relay copies before our capture: which copies are used, and an approximate day sealed again at its midnight."""
from datetime import datetime
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def _pipeline():
    """The pipeline's `market` package and sources/relay.py, imported as test_listing_dates.py does (the pipeline's
    `sources` is a namespace package that tools/ on sys.path would shadow)."""
    own = lambda k: k == "sources" or k.startswith("sources.")
    saved_modules = {k: sys.modules.pop(k) for k in list(sys.modules) if own(k)}
    saved_path = list(sys.path)
    sys.path[:] = [str(ROOT / "pipeline")] + [p for p in sys.path if Path(p or ".").resolve() != ROOT / "tools"]
    try:
        from market import store
        from sources import relay
    finally:
        sys.path[:] = saved_path
        for k in [k for k in sys.modules if own(k)]:
            del sys.modules[k]
        sys.modules.update(saved_modules)
    return store, relay


store, relay = _pipeline()


def v1(cum, vol="10", long_="6", short="4"):
    """The earlier response shape with one listing whose figures tie to the totals."""
    return {"total_volume_24h": vol, "cumulative_volume": cum, "tvl": "100", "num_markets": 1, "loss_refund": None,
            "open_interest": str(2 * (float(long_) + float(short))),
            "listings": [{"ticker": "BTC", "name": "Bitcoin", "mark_price": "1", "volume_24h": vol,
                          "open_interest": {"long_open_interest": long_, "short_open_interest": short},
                          "funding_rate": "0.1095", "funding_interval_s": 3600,
                          "quotes": {"updated_at": "2026-11-01T00:00:00Z", "size_1k": {"bid": "99.9", "ask": "100.1"}}}]}


class RelayCopies(unittest.TestCase):
    def commit(self, repo, when, body):
        with open(os.path.join(repo, "vari.json"), "w") as fh:
            fh.write(body if isinstance(body, str) else json.dumps(body))
        with open(os.path.join(repo, "ts.txt"), "w") as fh:
            fh.write(when + "\n")
        env = dict(os.environ, GIT_COMMITTER_DATE=when, GIT_AUTHOR_DATE=when)
        for cmd in (["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "upd"]):
            subprocess.run(["git", "-C", repo] + cmd, check=True, env=env, stdout=subprocess.DEVNULL)

    def test_each_kind_of_copy_and_the_boundary_it_fills(self):
        with tempfile.TemporaryDirectory() as repo:
            subprocess.run(["git", "init", "-q", repo], check=True)
            self.commit(repo, "2026-11-01T00:00:02Z", v1("1000"))                     # ok: fills 00:00
            self.commit(repo, "2026-11-01T00:15:01Z", v1("1000"))                     # the same file again
            self.commit(repo, "2026-11-01T00:30:02Z", '{"error":"rate_limited","message":"Service is busy"}')
            self.commit(repo, "2026-11-01T00:45:01Z", '{"total_volume_24h": "1')     # cut short
            self.commit(repo, "2026-11-01T01:00:01Z", v1("1001", vol="11"))           # ok: fills 01:00
            self.commit(repo, "2026-11-01T01:15:01Z", dict(v1("1002"), num_markets=2))  # does not tie
            self.commit(repo, "2026-11-01T01:30:03Z", v1("1003"))
            with patch.object(relay, "CLONE", repo), \
                    patch.object(relay, "FIRST", datetime(2026, 11, 1)), patch.object(relay, "LAST", datetime(2026, 11, 1, 1, 30)):
                rows = relay.scan()
                got, why = relay.pick(rows)
        self.assertEqual([r["status"] for r in rows], ["ok", "same_file", "error_body", "truncated", "ok", "untied", "ok"])
        self.assertEqual(sorted(b.strftime("%H:%M") for b in got), ["00:00", "01:00", "01:30"])
        self.assertEqual(why, {datetime(2026, 11, 1, 0, 30): "error_body"})

    def test_a_repeated_counter_is_not_a_new_reading(self):
        with tempfile.TemporaryDirectory() as repo:
            subprocess.run(["git", "init", "-q", repo], check=True)
            self.commit(repo, "2026-11-01T00:00:02Z", v1("1000"))
            body = v1("1000")
            body["listings"][0]["mark_price"] = "2"                                     # other bytes, same counters
            self.commit(repo, "2026-11-01T00:30:02Z", body)
            with patch.object(relay, "CLONE", repo):
                rows = relay.scan()
        self.assertEqual([r["status"] for r in rows], ["ok", "same_counters"])


class Ref:
    def __init__(self, key, cum, vol="10"):
        self.key, self.t = key, datetime.strptime(key, "%Y-%m-%dT%H:%M:%SZ")
        self.src = "snapshots_seed/x"
        self.snap = {"platform": {"cumulative_volume": cum, "volume_24h": vol, "dual_sided_oi": "20", "tvl": "1",
                                  "markets": 1},
                     "listings": [{"ticker": "BTC-PERP", "name": "Bitcoin", "type": "perp", "vol24h": vol, "oi_long": "6",
                                   "oi_short": "4", "funding": {"last": {"annualized_rate": "0.1095"}}, "quotes": None}]}

    def load(self):
        return self.snap

    def drop(self):
        pass


class Classifier:
    def get(self, ticker, typ, name):
        return ("crypto_majors", "crypto", None)


class ApproxDaySealedAgain(unittest.TestCase):
    def seal(self, tmp, refs):
        rows = {r.key: {"t": r.key, "cumulative_volume": r.snap["platform"]["cumulative_volume"], "volume_24h": "10",
                        "dual_sided_oi": "20", "dup": False} for r in refs}
        with patch.object(store, "DAYS_DIR", tmp), patch.object(store, "load_platform", return_value=rows):
            return store.seal(refs, Classifier(), {}, [], log=lambda *_: None)

    def test_an_approx_day_is_sealed_again_once_its_midnight_is_on_disk(self):
        with tempfile.TemporaryDirectory() as tmp:
            first = [Ref("2026-11-02T02:46:00Z", "1100")]
            self.assertEqual(self.seal(tmp, first), ["2026-11-01"])
            with open(os.path.join(tmp, "2026-11-01.json")) as fh:
                self.assertTrue(json.load(fh)["approx"])
            refs = [Ref("2026-11-01T00:00:00Z", "1000"), Ref("2026-11-02T00:00:00Z", "1090")] + first
            done = self.seal(tmp, refs)
            with open(os.path.join(tmp, "2026-11-01.json")) as fh:
                day = json.load(fh)
            self.assertIn("2026-11-01", done)
            self.assertFalse(day["approx"])
            self.assertEqual((day["boundary"], day["platform"]["vol_method"], day["platform"]["volume_utc_day"]),
                             ("2026-11-02T00:00:00Z", "cumulative_diff", "90"))
            # an exact day is never sealed again
            self.assertNotIn("2026-11-01", self.seal(tmp, refs))


if __name__ == "__main__":
    unittest.main()
