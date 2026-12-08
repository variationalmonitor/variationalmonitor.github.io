from copy import deepcopy
import gzip
import json
from pathlib import Path
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'pipeline' / 'onchain'))
import archive_depth as D
import common
import indexer


class DepthArchiveTests(unittest.TestCase):
    def test_month_boundary_reuses_owner_history_without_serializing_wallets(self):
        owners = ['wallet A', 'wallet A', 'wallet B']
        depth = D.Depth()
        depth.begin(owners, {})
        state = SimpleNamespace(first_dep=[0, 0, -1], day_names=['2026-11-30', '2026-12-01'],
                                bal=[10_000_000, 5_000_000, 0], claims={0: [1, 1_000_000], 1: [1, 1_000_000]})
        depth.record(state, '2026-11-30', 100, {0: 10_000_000}, {2: 100}, {0, 1}, 2, 2_000_000)
        month = depth.referral_months[-1]
        self.assertEqual((month['distinctWallets'], month['first'], month['returning'], month['claims']), (1, 1, 0, 2))
        self.assertEqual(depth.flows['2026-11-30']['unassigned'], [0, 100])
        saved = json.dumps(depth.snapshot())
        self.assertNotIn('wallet A', saved)
        self.assertNotIn('wallet B', saved)
        resumed = D.Depth(json.loads(saved))
        resumed.begin(owners, state.claims)
        state.claims[0] = [2, 2_000_000]
        state.claims[2] = [1, 1_000_000]
        resumed.record(state, '2026-12-01', 110, {}, {}, {0, 2}, 2, 2_000_000)
        self.assertEqual(resumed.referral_days[-1]['returning'], 1)
        self.assertEqual(resumed.referral_days[-1]['first'], 1)
        self.assertEqual(resumed.outputs()['rewards-daily.json']['as_of'], '2026-12-02T00:00:00Z')
        with self.assertRaisesRegex(ValueError, 'non-contiguous'):
            resumed.record(state, '2026-12-01', 110, {}, {}, set(), 0, 0)

    def test_weeks_deduplicate_owners_across_days_pools_and_months_after_resume(self):
        owners = ['wallet A', 'wallet A', 'wallet B', 'wallet C']
        depth = D.Depth()
        depth.begin(owners, {})
        state = SimpleNamespace(first_dep=[-1] * 4, bal=[0] * 4, claims={})

        def record(day, block, pools):
            for pool in pools:
                count, micro = state.claims.get(pool, (0, 0))
                state.claims[pool] = [count + 1, micro + 1_005_100]
            depth.record(state, day, block, {}, {}, pools, len(pools), len(pools) * 1_005_100)

        record('2026-11-28', 99, {0})  # The ledger does not cover this week's Monday.
        record('2026-11-29', 100, set())
        record('2026-11-30', 101, {1, 2})
        record('2026-12-01', 102, {0, 2})
        self.assertEqual(depth.outputs()['rewards-depth.json']['weeks'], [])
        saved = json.dumps(depth.snapshot())
        self.assertNotIn('wallet', saved)
        depth = D.Depth(json.loads(saved))
        depth.begin(owners, state.claims)
        depth.validate_pending_week(state.claims)
        for n in range(2, 7):
            record(f'2026-12-{n:02}', 101 + n, {3} if n == 6 else set())
        self.assertEqual(depth.referral_weeks, [dict(week='2026-11-30', through='2026-12-06', block=107,
                                                   distinctWallets=3, first=2, returning=1, claims=5, paid=5.03)])
        depth.validate_pending_week(state.claims)
        for n in range(7, 14):
            record(f'2026-12-{n:02}', 101 + n, set())
        self.assertEqual(depth.referral_weeks[-1], dict(week='2026-12-07', through='2026-12-13', block=114,
                                                        distinctWallets=0, first=0, returning=0, claims=0, paid=0))

    def test_legacy_checkpoint_cannot_be_mistaken_for_complete_weekly_history(self):
        depth = D.Depth({'flows': {'2026-12-07': {}}})
        self.assertNotIn('weeks', depth.outputs()['rewards-depth.json'])
        self.assertNotIn('referral_weeks', depth.snapshot())
        with self.assertRaisesRegex(ValueError, 'pending referral week'):
            depth.validate_pending_week({})

    @staticmethod
    def bundle(balances, claims):
        depth = D.Depth()
        depth.begin(['pool owner'], {})
        state = SimpleNamespace(first_dep=[0], day_names=['2026-11-30'], bal=balances, claims=claims)
        claimants = set(claims)
        count, micro = claims.get(0, [0, 0])
        depth.record(state, '2026-11-30', 100, {}, {}, claimants, count, micro)
        columns = ['date', 'partial', 'last_block', 'user_deposits_usd', 'user_withdrawals_usd', 'pools_live',
                   'pool_tvl_usd', 'referral_claims_count', 'referral_claims_usd', 'referral_unique_claimants', 'pools_negative']
        ledger = dict(columns=columns, coverage={'last_complete_day': '2026-11-30'},
                      rows=[['2026-11-30', False, 100, 0, 0, len(balances), D.usd(sum(balances)), count, D.usd(micro), len(claims), 0]])
        return depth.outputs(), ledger

    def test_verified_zero_balance_keeps_dated_close(self):
        outputs, ledger = self.bundle([], {})
        row = outputs['collateral-depth.json']['daily'][0]
        self.assertEqual((row['day'], row['balance'], row['amounts'], row['shares']),
                         ('2026-11-30', 0, [0, 0, 0], [None, None, None]))
        D.validate(outputs, ledger)
        row['shares'] = [0, 0, 0]
        with self.assertRaisesRegex(ValueError, 'empty collateral'):
            D.validate(outputs, ledger)

    def test_public_bundle_rejects_raw_wallet_fields_and_bad_months(self):
        outputs, ledger = self.bundle([1_000_000], {0: [1, 1_000_000]})
        D.validate(outputs, ledger)
        for name in D.FILES:
            with self.subTest(file=name):
                changed = deepcopy(outputs)
                changed[name]['member_wallets'] = ['raw owner']
                with self.assertRaisesRegex(ValueError, 'public keys'):
                    D.validate(changed, ledger)
        for name, records in [('collateral-depth.json', 'daily'), ('rewards-daily.json', 'rows'), ('rewards-depth.json', 'rows')]:
            with self.subTest(file=name, nested=True):
                changed = deepcopy(outputs)
                changed[name][records][0]['member_wallets'] = ['raw owner']
                with self.assertRaisesRegex(ValueError, 'public .*keys'):
                    D.validate(changed, ledger)
        for key in ('2025-00', '2026-13', '0000-01', '02026-11', '2026-1', '2026-11-01'):
            with self.subTest(month=key):
                changed = deepcopy(outputs)
                changed['flows-daily.json']['days']['2026-11-30'][key] = [0, 0]
                with self.assertRaisesRegex(ValueError, 'funding cohort bins'):
                    D.validate(changed, ledger)
        changed = deepcopy(outputs)
        changed['rewards-depth.json']['contract'] = 'wrong contract'
        with self.assertRaisesRegex(ValueError, 'referral contract'):
            D.validate(changed, ledger)

    def test_bootstrap_only_rereads_missing_factory_prefix(self):
        for through, cursor in ((100, 101), (210, 200)):
            with self.subTest(through=through), tempfile.TemporaryDirectory() as folder:
                path = Path(folder)
                registry = b'\x01' * 20 + b'\x02' * 20 + struct.pack('>IH', 95, 3)
                with gzip.open(path / 'registry.bin.gz', 'wb') as handle:
                    handle.write(registry)
                with gzip.open(path / 'agg_state.json.gz', 'wt') as handle:
                    json.dump({'extra': {'next_block': 200}}, handle)
                (path / 'anchors.json').write_text(json.dumps({'through_block': through, 'anchors': [['2026-11-30', 90, 1]]}))
                with common.open_db(str(path / 'ledger.sqlite')) as db:
                    indexer.cmd_bootstrap(db, SimpleNamespace(state_dir=folder))
                    self.assertEqual(db.execute("SELECT cur FROM progress WHERE stream='factory'").fetchone()[0], cursor)
                    self.assertEqual(indexer.floor_block(db), 200)


if __name__ == '__main__':
    unittest.main()
