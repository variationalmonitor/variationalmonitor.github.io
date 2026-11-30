"""Research Library list: every piece names its author, and the list is what the configs give."""
import json
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pipeline"))

from reports import research  # noqa: E402

NOW = datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc)
PIECE = {"title": "A piece", "author": "Ponyo", "publisher": "Four Pillars", "published_at": "2026-11-24T01:37:00Z",
         "scheduled_for": "2026-11-24", "url": "https://example.org/a-piece"}


def configs(folder, **pieces):
    for slug, cfg in pieces.items():
        (Path(folder) / (slug + ".json")).write_text(json.dumps(cfg))
    return Path(folder)


class ResearchLibraryTests(unittest.TestCase):
    def test_a_piece_carries_its_author_between_title_and_publisher(self):
        with tempfile.TemporaryDirectory() as d:
            pieces = research.load_pieces(NOW, configs(d, **{"a-piece": PIECE}))
        self.assertEqual(list(pieces[0]), ["slug", "title", "author", "publisher", "date", "url", "status"])
        self.assertEqual(pieces[0]["author"], "Ponyo")
        self.assertEqual(pieces[0]["date"], "2026-11-24")

    def test_a_piece_without_an_author_stops_the_build(self):
        for bad in ({k: v for k, v in PIECE.items() if k != "author"}, dict(PIECE, author="  "), dict(PIECE, author=None)):
            with tempfile.TemporaryDirectory() as d:
                with self.assertRaisesRegex(research.ConfigError, "author missing"):
                    research.load_pieces(NOW, configs(d, **{"a-piece": bad}))

    def test_the_written_list_passes_its_own_check_and_a_changed_author_does_not(self):
        with tempfile.TemporaryDirectory() as d, tempfile.TemporaryDirectory() as out:
            cfg = configs(d, **{"a-piece": PIECE})
            research.write(Path(out), research.build(NOW, cfg))
            self.assertEqual(research.check(Path(out), NOW, cfg), [])
            doc = json.loads((Path(out) / "research.json").read_text())
            doc["pieces"][0]["author"] = "Someone else"
            (Path(out) / "research.json").write_text(json.dumps(doc))
            self.assertTrue(research.check(Path(out), NOW, cfg))

    def test_the_real_configs_all_name_an_author(self):
        for piece in research.load_pieces(NOW):
            self.assertTrue(piece["author"])


if __name__ == "__main__":
    unittest.main()
