"""Independently reconcile the dashboard's weekly referral archive at the publish gate."""
import copy
import datetime as dt
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("gate_weekly_referrals", ROOT / "qa" / "gate.py")
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)


def referral(block, first, returning, claims, paid):
    return dict(block=block, distinctWallets=first + returning, first=first, returning=returning, claims=claims, paid=paid)


class WeeklyReferralsGate(unittest.TestCase):
    def setUp(self):
        monday = dt.date(2026, 11, 23)
        dates = [(monday + dt.timedelta(days=i)).isoformat() for i in range(15)]
        metrics = {5: (3, 0, 4, 8.65), 6: (1, 2, 4, 10.20), 7: (1, 3, 6, 5.05),
                   13: (1, 3, 6, 7.28), 14: (1, 0, 1, 2.68)}
        days = [dict(day=dates[i], **referral(i + 100, *metrics.get(i, (0, 0, 0, 0)))) for i in range(5, len(dates))]
        weeks = [dict(week=dates[0], through=dates[6], **referral(106, 4, 0, 8, 18.85)),
                 dict(week=dates[7], through=dates[13], **referral(113, 2, 4, 12, 12.33))]
        self.docs = {"accounts": {"dates": dates}, "rewards-daily": {"rows": days}, "rewards-depth": {"weeks": weeks}}
        self.ledger = copy.deepcopy(self.docs["rewards-depth"])

    def gate(self, write_ledger=True):
        rep = gate.Report()
        with tempfile.TemporaryDirectory() as source, mock.patch.object(gate, "ONCHAIN_DATA", source):
            if write_ledger:
                (Path(source) / "rewards-depth.json").write_text(json.dumps(self.ledger), encoding="utf-8")
            gate.check_weekly_referrals(rep, self.docs)
        return rep.rows[-1][2:]

    def test_first_claim_on_a_saturday_and_only_closed_utc_weeks(self):
        self.assertEqual(self.gate(), ("pass", ["2 completed weeks"]))

    def test_partial_week_bad_boundary_or_gap_blocks(self):
        original = self.docs["rewards-depth"]["weeks"]
        bad = [original + [dict(original[-1], week="2026-12-07", through="2026-12-07")],
               [original[0], dict(original[-1], week="2026-12-01")], [original[0]], [original[-1]]]
        for weeks in bad:
            with self.subTest(weeks=weeks):
                self.docs["rewards-depth"]["weeks"] = weeks
                self.assertEqual(self.gate()[0], "fail")

        self.docs["rewards-depth"]["weeks"] = original
        self.docs["accounts"]["dates"].remove("2026-11-30")
        self.assertIn("missing day", self.gate()[1][0])

    def test_payout_counts_date_and_public_fields_are_validated_even_when_source_agrees(self):
        original = self.docs["rewards-depth"]["weeks"][-1]
        mutations = (dict(first=True), dict(first=3, returning=3), dict(paid=12.45), dict(claims=11),
                     dict(block=114), dict(distinctWallets=3, returning=1), dict(wallets=["unexpected private record"]))
        for patch in mutations:
            with self.subTest(patch=patch):
                self.docs["rewards-depth"]["weeks"][-1] = dict(original, **patch)
                self.ledger = copy.deepcopy(self.docs["rewards-depth"])
                self.assertEqual(self.gate()[0], "fail")

    def test_exact_match_to_the_retained_ledger_and_candidates_always_need_weeks(self):
        week = self.docs["rewards-depth"]["weeks"][-1]
        week.update(distinctWallets=7, returning=5)
        self.assertEqual(self.gate(), ("fail", ["published weeks differ from the on-chain rewards-depth.json"]))
        self.assertIn("unavailable or unreadable", self.gate(write_ledger=False)[1][0])
        self.docs["rewards-depth"].pop("weeks")
        self.assertEqual(self.gate()[0], "fail")
