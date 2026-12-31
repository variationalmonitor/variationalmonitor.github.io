"""The 31 Dec OKLO funding collision must not rewrite market history or hide a listing."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))
from market import check, classify, history, scope, store  # noqa: E402


class FundingCollision(unittest.TestCase):
    def test_oklo_remains_an_equity_and_keeps_the_reported_rate(self):
        previous = dict(name="Oklo Inc.", type="perp", group="tradfi_perp", cls="equity")
        close = dict(approx=False, boundary="2026-12-31T00:00:00Z", listings={"OKLO-PERP": previous})
        marks = set()
        for rate in ("0", "0.1174", "0.1488", "0.1095", "0.02597", "0"):
            listing = dict(ticker="OKLO-PERP", name="Oklo Inc.", type="perp", vol24h="10",
                           oi_long="4", oi_short="5", funding={"last": {"annualized_rate": rate}})
            marks.update(store._marks(listing))
            seen = dict(listing, first="2026-12-02T12:00:00Z", last="2026-12-31T12:00:00Z", marks=sorted(marks))
            with patch.object(store, "sealed_days", return_value=["2026-12-30"]), \
                    patch.object(store, "load_day", return_value=close):
                classifier = classify.Classifier({"OKLO-PERP": seen})
            row = store.listing_row(listing, None, classifier, {}, {})
            self.assertEqual((row["group"], row["cls"]), ("tradfi_perp", "equity"))
            self.assertEqual(row["funding_ann"], float(rate))
        self.assertEqual(marks, {"zero", "floor"})

    def resolve(self, name, days, marks=("zero", "floor"), first="2026-12-01T00:00:00Z", last="2026-12-31T11:00:00Z"):
        ticker = "EXAMPLE-PERP"
        seen = {ticker: dict(type="perp", name=name, first=first, last=last, marks=list(marks))}
        with patch.object(store, "sealed_days", return_value=sorted(days)), \
                patch.object(store, "load_day", side_effect=days.__getitem__):
            classifier = classify.Classifier(seen)
        row = classifier.get(ticker, "perp", name)
        self.assertEqual(classifier.every_listing()[ticker],
                         dict(group=row[0], cls=row[1], name=name, basis=row[2]))
        self.assertEqual(seen[ticker]["marks"], list(marks))
        return row, classifier

    def test_both_markers_keep_an_established_class_including_after_delisting(self):
        for name, group, cls, basis in [
                ("Example Inc.", "tradfi_perp", "equity", "funding_zero"),
                ("Example ETF", "tradfi_perp", "etf", "funding_zero"),
                ("Example Token", "other_crypto", "crypto", "funding_floor")]:
            row = dict(name=name, type="perp", group=group, cls=cls)
            days = {"2026-12-29": dict(approx=False, boundary="2026-12-30T00:00:00Z", listings={"EXAMPLE-PERP": row}),
                    "2026-12-30": dict(approx=False, boundary="2026-12-31T00:00:00Z", listings={})}
            result, classifier = self.resolve(name, days, last="2026-12-30T15:00:00Z")
            self.assertEqual(result, (group, cls, basis))
            with self.assertRaisesRegex(ValueError, "conflicting market identities"):
                classifier.get("EXAMPLE-PERP", "perp", "Another asset")
            # A later reading after a seal with no listing may be a new product.
            self.assertEqual(self.resolve(name, days)[0][0], "unclassified")

    def test_no_guess_from_unconfirmed_or_conflicting_identity(self):
        name = "Example Inc."
        row = dict(name=name, type="perp", group="tradfi_perp", cls="equity")
        def close(approx=False, boundary="2026-12-31T00:00:00Z", **changes):
            return dict(approx=approx, boundary=boundary, listings={"EXAMPLE-PERP": dict(row, **changes)})

        self.assertEqual(self.resolve(name, {})[0][0], "unclassified")
        days = {"2026-12-30": close()}
        self.assertEqual(self.resolve(name, days, first="2026-12-31T00:00:00Z")[0][0], "tradfi_perp")
        self.assertEqual(self.resolve(name, days, first="2026-12-31T00:00:01Z")[0][0], "unclassified")
        for last in [close(approx=True), close(name="Old Inc."), close(type="swap"), close(cls="etf"),
                     close(group="unclassified", cls="crypto")]:
            days = {"2026-12-29": close(boundary="2026-12-30T00:00:00Z"), "2026-12-30": last}
            self.assertEqual(self.resolve(name, days)[0][0], "unclassified")
        for marks in [(), ("zero", "preipo"), ("floor", "zero", "preipo")]:
            self.assertEqual(self.resolve(name, {"2026-12-30": close()}, marks)[0][0], "unclassified")

    def test_rebuilding_cannot_move_classified_history_across_a_relisting(self):
        original = dict(name="Example Inc.", type="perp", group="tradfi_perp", cls="equity",
                        vol24h="12000", oi_long="5", oi_short="4")
        first = dict(approx=False, boundary="2026-12-30T00:00:00Z", listings={"EXAMPLE-PERP": original})
        for name, listings in [("Example Inc.", {}), ("Replacement", first["listings"]),
                               ("Example Inc.", {"EXAMPLE-PERP": dict(original, group="other_crypto", cls="crypto")})]:
            last = dict(approx=False, boundary="2026-12-31T00:00:00Z", listings=listings)
            days = {"2026-12-29": first, "2026-12-30": last}
            _, classifier = self.resolve(name, days)
            with self.subTest(name=name, listings=listings), \
                    patch.object(store, "sealed_days", return_value=sorted(days)), \
                    patch.object(store, "load_day", side_effect=days.__getitem__), \
                    self.assertRaisesRegex(ValueError, "conflicting historical classification"):
                history.load_days(classifier)

    def test_reviewed_markets_and_single_markers_do_not_need_archive_lookups(self):
        name = "Example Corp."
        row = dict(type="perp", name=name, first="2026-12-01T00:00:00Z", last="2026-12-31T12:00:00Z")
        seen = {"EXAMPLE-PERP": dict(row, marks=["zero"]),
                "NVDA-PERP": dict(row, name="NVIDIA Corporation", marks=["zero", "floor"])}
        with patch.object(store, "sealed_days", side_effect=AssertionError("unexpected archive lookup")):
            classifier = classify.Classifier(seen)
        self.assertEqual(classifier.get("NVDA-PERP", "perp", "NVIDIA Corporation")[:2], ("tradfi_perp", "equity"))
        self.assertEqual(classifier.get("EXAMPLE-PERP", "perp", name)[:2], ("tradfi_perp", "equity"))

    def test_unknown_perp_counts_once_in_the_same_scopes_as_its_volume(self):
        files = [{"group": "other_crypto", "dates": ["2026-12-30"], "vol24h": [10]} for _ in range(10)]
        unknown = {"group": "unclassified", "dates": ["2026-12-30"], "vol24h": [5]}
        files.extend([unknown, {"group": "unclassified", "dates": [], "vol24h": []}])
        for key, members in scope.MEMBERS.items():
            selected = check.scope_files(files, members)
            if key in ("all.all", "all.perp", "crypto.all", "crypto.perp"):
                self.assertEqual(len(selected), 11)
                vs = sorted([f["vol24h"][0] for f in selected], reverse=True)
                self.assertTrue(check.ratio_ok(0.9524, sum(vs[:10]), sum(vs)))
                self.assertFalse(check.ratio_ok(1, sum(vs[:10]), sum(vs)))
            else:
                self.assertEqual(selected, [])
        self.assertEqual(unknown["group"], "unclassified")
