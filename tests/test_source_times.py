"""Full builds publish the sources' independent clocks, including offline rebuilds."""
import tempfile
import unittest
from pathlib import Path

from pipeline.build import finalize_sources
from pipeline.reports.util import read_json, write_json
from pipeline.sources import polymarket


class SourceTimes(unittest.TestCase):
    def test_input_clocks_and_missing_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            out, store, chain = root / 'site', root / 'store', root / 'chain'
            now, close, report = '2026-12-17T05:00:00Z', '2026-12-17T00:39:32Z', '2026-12-04T12:00:00Z'
            write_json(out / 'meta.json', {'sources': {'omni': now, 'defillama': close}})
            write_json(out / 'pools_snapshot.json', {'as_of': close})
            write_json(chain / 'pools_snapshot.json', {'as_of_utc': close, 'as_of_block': 123})
            write_json(out / 'financials.json', {'as_of': report})
            write_json(out / 'venues.json', {'as_of': now})
            write_json(store / 'telegram/state.json', {'checked_at': close})
            events = store / 'polymarket/events'
            for slug, stamp in [(polymarket.EVENT_FDV, now), (polymarket.EVENT_LAUNCH, close)]:
                write_json(events / (slug + '.json'), {'fetched_at': stamp})
            finalize_sources(out, store, chain)
            self.assertEqual(read_json(out / 'meta.json')['sources'], dict(
                omni=now, defillama=close, onchain=close, onchain_block=123,
                reports=report, hyperliquid=now, telegram=close, polymarket=close))
            write_json(out / 'venues.json', {'as_of': 'bad'})
            write_json(store / 'telegram/state.json', {'checked_at': '2026-02-30T00:00:00Z'})
            write_json(events / (polymarket.EVENT_FDV + '.json'), {'fetched_at': False})
            finalize_sources(out, store, chain)
            for key in ('hyperliquid', 'telegram', 'polymarket'):
                self.assertIsNone(read_json(out / 'meta.json')['sources'][key])
            (events / (polymarket.EVENT_FDV + '.json')).unlink()
            (out / 'venues.json').unlink()
            (store / 'telegram/state.json').unlink()
            finalize_sources(out, store, chain)
            for key in ('hyperliquid', 'telegram', 'polymarket'):
                self.assertIsNone(read_json(out / 'meta.json')['sources'][key])
            write_json(chain / 'pools_snapshot.json', {'as_of_utc': now, 'as_of_block': 456})
            with self.assertRaisesRegex(ValueError, 'snapshot changed'):
                finalize_sources(out, store, chain)
            self.assertEqual(read_json(out / 'meta.json')['sources']['onchain_block'], 123)
