"""The execution inspector's rolling clock, fee modes, coverage, matching and public shape."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import gzip
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'pipeline'))
from reports import execution_depth as depth  # noqa: E402
import compare  # noqa: E402

CONFIG = json.loads((ROOT / 'pipeline/config/venues.json').read_text())
END = datetime(2026, 12, 21, 14, 0, tzinfo=timezone.utc)
AS_OF = depth.iso(END)


def when(age):
    return END - timedelta(minutes=age * 30)


def market(ticker, **extra):
    group = 'tradfi_swap' if ticker.endswith('-SWAP') else 'crypto_majors'
    return dict({'ticker': ticker, 'group': group, 'cls': 'fx' if group == 'tradfi_swap' else 'crypto',
                 'name': ticker, 'vol24h': 100, 'funding_ann': .0365}, **extra)


def line(age, ticker='BTC-PERP', **extra):
    at = when(age)
    return dict({'src_store': 'compare', 'snap': depth.stamp(at), 'key': ticker, 'omni': ticker, 'size': '100k',
                 'omni_at': depth.iso(at), 'omni_status': 'ok', 'omni_bps': age+1,
                 'hl': 'BTC', 'hl_status': 'ok', 'hl_at': depth.iso(at + timedelta(seconds=20)),
                 'hl_book_bps': age+1, 'hl_fee_side_bps': 4.5, 'hl_round_bps': 0, 'matched': True,
                 'lighter': 'BTC', 'lighter_status': 'ok', 'lighter_at': depth.iso(at + timedelta(seconds=20)),
                 'lighter_book_bps': age+1, 'lighter_fee_side_bps': 0, 'lighter_matched': True,
                 'private_attachment': 'sentinel', 'omni_mid': 100}, **extra)


def inputs(markets):
    return {'as_of': AS_OF, 'rows': markets}, {'snapshot': {'boundary': AS_OF, 'rows': [
        {'id': m['ticker'], 'kind': 'fx' if m['ticker'].endswith('-SWAP') else 'crypto_majors'} for m in markets]},
        'markets': []}


def samples(lines, funding=None):
    costs = {}
    for r in lines:
        costs.setdefault((r['omni'], r['size']), {}).setdefault(r['snap'], []).append(r)
    return costs, funding or {}, {}, {}


def rows(doc, name='ex-depth/summary'):
    return {r['id']: r for r in doc[name]['rows']}


class ExecutionDepth(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Path(self.tmp.name)
        self.folder = self.store / 'snapshots'
        self.folder.mkdir()

    def snapshot(self, age, ticker='EURUSD-SWAP', quote=None):
        at = when(age)
        if quote is None:
            quote = {'updated_at': depth.iso(at-timedelta(seconds=30)), 'size_100k': {'bid': '99.99', 'ask': '100.01'}}
        with gzip.open(self.folder / (depth.stamp(at) + '.json.gz'), 'wt') as f:
            json.dump({'listings': [{'ticker': ticker, 'quotes': quote, 'private_attachment': 'sentinel'}]}, f)

    def build(self, markets, values):
        latest, doc = inputs(markets)
        output = depth.build(CONFIG, self.store, latest, doc, values, folders=[self.folder])
        depth.check_documents(output)
        return output

    def test_nanosecond_snapshot_precision_on_the_standby(self):
        for fraction, micro in [('1', 100000), ('123', 123000), ('123456', 123456), ('123456789', 123456)]:
            self.assertEqual(depth.utc(AS_OF[:-1] + '.' + fraction + 'Z'), END.replace(microsecond=micro))
        for suffix in ('.Z', '.1234567890Z', '.123+00:00', '.123456789'):
            self.assertIsNone(depth.utc(AS_OF[:-1] + suffix))
        self.snapshot(0, quote={'updated_at': depth.iso(END-timedelta(seconds=15))[:-1]+'.012345678Z',
                                'size_100k': {'bid': '99.99', 'ask': '100.01'}})
        doc = self.build([market('EURUSD-SWAP')], samples([]))
        self.assertEqual(rows(doc)['EURUSD-SWAP']['sizes']['100k']['omni']['quoted_n'], 1)

    def test_current_window_own_quotes_and_exact_matched_fee_cohort(self):
        records = [line(age) for age in list(range(9)) + [48]]
        # One fee not verified, one quote outside an exact 45-second match. A duplicate
        # earlier in the same slot is unmatched and must not replace the true pair.
        records[8]['hl_fee_side_bps'] = 3
        records[7]['hl_at'] = depth.iso(when(7)+timedelta(seconds=46))
        records.insert(0, line(0, hl_book_bps=100, matched=False, lighter_matched=False))
        records[2]['lighter'] = 'ETH'
        records += [line(336), line(-1)]  # excluded endpoints
        for age in range(8):
            self.snapshot(age)
        self.snapshot(10, quote={'updated_at': depth.iso(when(10))})  # observed, but no $100K quote
        self.snapshot(11, quote={'updated_at': depth.iso(when(11)-timedelta(seconds=91)), 'size_100k': {'bid': '99', 'ask': '100'}})
        self.snapshot(12, quote={'updated_at': depth.iso(when(12)), 'size_100k': {'bid': True, 'ask': '1.01'}})
        f = {'BTC-PERP': {depth.stamp(END): {'hl': 'BTC', 'hl_funding': 0, 'hl_at': AS_OF,
                                          'lighter': 'BTC', 'lighter_funding_next': .1, 'lighter_at': AS_OF}}}
        result = self.build([market('BTC-PERP'), market('EURUSD-SWAP', fin_long_ann=-.036, fin_short_ann=-.072)], samples(records, f))
        self.assertEqual(result['ex-depth/summary']['coverage'], {'omni_snapshot_slots': 11, 'compare_slots': 10, 'exec_slots': 0})
        self.assertEqual(result['ex-depth/summary']['start_exclusive'], '2026-12-14T14:00:00Z')
        self.assertEqual(result['ex-depth/history']['day_ends'][-1], AS_OF)
        a = rows(result)['BTC-PERP']; b = rows(result, 'ex-depth-net/summary')['BTC-PERP']
        cost, net = a['sizes']['100k'], b['sizes']['100k']
        self.assertEqual((cost['omni']['n'], cost['omni']['median'], cost['omni']['p95']), (10, 5.5, 49))
        self.assertEqual((cost['hl']['n'], cost['hl']['quoted_n'], cost['hl']['observed_n']), (9, 10, 10))
        self.assertEqual((cost['hl']['median'], cost['hl']['p95'], net['hl']['median'], net['hl']['p95']), (14, 58, 5.5, 49))
        self.assertEqual((net['hl']['n'], net['hl']['quoted_n'], net['hl']['observed_n']), (10, 10, 10))
        self.assertEqual(cost['matched']['hl'], {'n': 8, 'omni_median': 4.5, 'peer_median': 13.5,
                                                'omni_p95': 49, 'peer_p95': 58})
        self.assertEqual(net['matched']['hl']['n'], 9)
        self.assertEqual(rows(result, 'ex-depth-net/history')['BTC-PERP']['sizes']['100k']['hl'][-1]['n'], 9)
        self.assertEqual(rows(result, 'ex-depth/history')['BTC-PERP']['sizes']['100k']['hl'][-1]['n'], 8)
        self.assertEqual(cost['omni'], net['omni'])
        self.assertEqual(a['carry']['omni'], {'at': AS_OF, 'long': 1, 'short': -1})
        self.assertEqual(a['carry']['hl'], {'at': AS_OF, 'long': 0, 'short': 0})
        self.assertEqual(a['carry']['lighter'], {'at': None, 'long': None, 'short': None})
        swap = rows(result)['EURUSD-SWAP']
        omni = swap['sizes']['100k']['omni']
        self.assertEqual((omni['n'], omni['observed_n'], omni['median'], omni['p95']), (8, 10, 2, 2))
        self.assertEqual(swap['sizes']['100k']['hl']['n'], 0)
        self.assertEqual(swap['carry']['omni'], {'at': AS_OF, 'long': -1, 'short': 2})
        self.assertNotIn('sentinel', json.dumps(result))
        self.assertNotIn('omni_mid', json.dumps(result))

    def test_sparse_daily_statistics_and_stale_clocks(self):
        records = [line(age) for age in list(range(7)) + [48]]
        records.append(line(9, omni_at=depth.iso(when(9)-timedelta(seconds=91)), hl_at='bad',
                            lighter_at=depth.iso(when(9)+timedelta(seconds=121))))
        f = {'BTC-PERP': {depth.stamp(END): {'hl': 'BTC', 'hl_funding': .2, 'hl_at': depth.iso(END-timedelta(minutes=3))}}}
        result = self.build([market('BTC-PERP')], samples(records, f))
        btc = rows(result)['BTC-PERP']
        self.assertEqual(btc['sizes']['100k']['omni']['n'], 8)
        self.assertEqual(btc['sizes']['100k']['omni']['p95'], 49)
        daily = rows(result, 'ex-depth/history')['BTC-PERP']['sizes']['100k']['omni']
        self.assertEqual([d['n'] for d in daily[-2:]], [1, 7])
        self.assertTrue(all(d['median'] is None and d['p95'] is None for d in daily))
        self.assertIsNone(btc['carry']['hl']['long'])
        self.assertNotIn('matched', rows(result, 'ex-depth/history')['BTC-PERP']['sizes']['100k'])

    def test_proxies_wrong_instrument_and_off_switch(self):
        market_row = market('US100-SWAP', fin_long_ann=.036, fin_short_ann=.072)
        attempts = [line(i, 'US100-SWAP', hl='xyz:XYZ100', hl_fee_side_bps=.9, lighter='US100') for i in range(8)]
        f = {'US100-SWAP': {depth.stamp(END): {'hl': 'xyz:XYZ100', 'hl_funding': .1, 'hl_at': AS_OF}}}
        result = self.build([market_row], samples(attempts, f))
        row = rows(result)['US100-SWAP']
        self.assertEqual(row['sizes']['100k']['omni']['n'], 8)
        self.assertEqual(row['sizes']['100k']['hl']['observed_n'], 0)
        self.assertEqual(row['sizes']['100k']['lighter']['n'], 0)
        self.assertIsNone(row['carry']['hl']['at'])
        self.assertEqual(row['carry']['omni']['short'], -2)
        (self.store / 'compare').mkdir()
        path = self.store / 'compare' / '2026-12-21.jsonl'
        path.write_text('\n'.join(json.dumps(r) for r in [line(i) for i in range(8)])+'\n')
        with patch.dict(os.environ, {'VM_COMPARE_PUBLISH': 'off', 'VM_SNAPSHOTS': str(self.folder)}):
            latest, comparison = inputs([market('BTC-PERP')])
            doc = depth.write(CONFIG, self.store, latest, comparison, compare.read(str(self.store), CONFIG), self.store / 'out')
            self.assertEqual(rows(doc)['BTC-PERP']['sizes']['100k']['hl']['n'], 0)
            self.assertEqual(doc['ex-depth/summary']['coverage']['compare_slots'], 0)
            for folder in depth.FOLDERS:
                for name in ('summary', 'history'):
                    self.assertTrue((self.store / 'out' / folder / (name + '.json')).is_file())

    def test_public_projection_rejects_raw_fields_sparse_numbers_bad_coverages(self):
        result = self.build([market('BTC-PERP')], samples([line(0)]))
        original = result['ex-depth/summary']
        mixed = {key.replace('ex-depth-net/', 'ex-depth/') if key.startswith('ex-depth-net/')
                 else key.replace('ex-depth/', 'ex-depth-net/'): value for key, value in result.items()}
        with self.assertRaisesRegex(ValueError, 'fee method'):
            depth.check_documents(mixed)
        for changes in ({'raw': [1]}, {'median': 1}, {'p95': 1}, {'available_pct': 100}, {'n': True}, {'observed_n': 0}, {'quoted_n': 337}):
            broken = deepcopy(original)
            broken['rows'][0]['sizes']['100k']['omni'].update(changes)
            with self.assertRaises(ValueError):
                depth.check_public(broken)
        broken = deepcopy(result['ex-depth/history'])
        broken['rows'][0]['sizes']['100k']['omni'][-1]['p95'] = 1
        with self.assertRaises(ValueError):
            depth.check_public(broken, history=True)
        latest, doc = inputs([market('BTC-PERP')]); doc['snapshot']['boundary'] = depth.iso(when(1))
        with self.assertRaises(ValueError):
            depth.build(CONFIG, self.store, latest, doc, samples([]), folders=[self.folder])
        empty = depth.build(CONFIG, self.store, {'as_of': None}, {'snapshot': {}}, samples([]), folders=[])
        depth.check_documents(empty)
        self.assertEqual(empty['ex-depth/history']['days'], [])


if __name__ == '__main__':
    unittest.main()
