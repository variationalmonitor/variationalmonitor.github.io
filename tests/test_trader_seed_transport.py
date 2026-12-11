import hashlib
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "ci"), str(ROOT / "pipeline/onchain")]
import archive
import first_trade


class SeedTransport(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Path(tmp.name)
        self.seed = self.store / "onchain" / "seed" / archive.FIRST_TRADE_ASSET
        self.payload = b"bounded test"
        for name in ("verify_remote", "require_private"):
            self.enter(patch.object(archive, name))
        self.enter(patch.object(first_trade, "SEED_SHA256", hashlib.sha256(self.payload).hexdigest()))

    def enter(self, context):
        self.addCleanup(context.stop)
        return context.start()

    def download(self, cmd, **kwargs):
        self.assertEqual(cmd[:4], ["gh", "release", "download", archive.FIRST_TRADE_RELEASE])
        self.assertEqual(cmd[5], "github.com/" + archive.REPOSITORY)
        self.assertEqual(cmd[7], archive.FIRST_TRADE_ASSET)
        (Path(cmd[-1]) / cmd[7]).write_bytes(self.payload)

    def test_verified_download_once_and_offline_resume(self):
        with patch.object(archive.subprocess, "run", side_effect=self.download) as fetch:
            archive.prepare_first_trade_seed(self.store, {})
            archive.prepare_first_trade_seed(self.store, {})
            self.assertEqual(fetch.call_count, 1)
        self.assertEqual(self.seed.read_bytes(), self.payload)
        self.assertEqual(self.seed.stat().st_mode & 0o777, 0o600)

    def test_wrong_digest_and_unverified_archive_never_install(self):
        with patch.object(first_trade, "SEED_SHA256", "0"*64), patch.object(archive.subprocess, "run", side_effect=self.download):
            with self.assertRaisesRegex(ValueError, "digest"):
                archive.prepare_first_trade_seed(self.store, {})
        self.assertFalse(self.seed.exists())
        with patch.object(archive, "require_private", side_effect=ValueError("visibility")), patch.object(archive.subprocess, "run") as fetch:
            with self.assertRaisesRegex(ValueError, "visibility"):
                archive.prepare_first_trade_seed(self.store, {})
            fetch.assert_not_called()
