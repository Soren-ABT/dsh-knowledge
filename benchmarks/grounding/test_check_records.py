"""Exercise public-record scoring without downloading files or starting a reader."""
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest.mock import patch

from check_records import verify


class Records(unittest.TestCase):
    def setUp(self):
        pdf = ("record.pdf", 2, "25")
        html = ("record.html", 0, "reported")
        self.expected = [("R01", ["when?", "date"], [pdf, html]), ("R02", ["day?"], [pdf])]
        self.box = dict(x=.1, y=.4, w=.25, h=.2)
        self.pdf = dict(file=pdf[0], page=2, locator="25", literal="25", internal=True,
                        original=True, rects=[self.box], location=dict(page=2, kind="pdf", boxes=1),
                        rank=1, follow=False, planner=True)
        self.html = dict(file=html[0], page=0, locator="reported", literal="Reported,", internal=True,
                         original=None, rank=0, follow=True, planner=True)
        self.repeat = dict(self.pdf, rank=0)
        self.rows = [
            dict(id="R01", mode="lexical", trace=[dict(query="when?"), dict(query="date")],
                 checks=[self.pdf, self.html]),
            dict(id="R02", mode="lexical", trace=[dict(query="day?")], checks=[self.repeat]),
        ]
        page = ET.fromstring('<page width="10" height="10">'
                             '<word xMin="1" xMax="4" yMin="4" yMax="6">25,</word></page>')
        points = [("2", .2, .5), ("5", .3, .5), (",", .4, .5)]
        for name, value in (("geometry", [None, page]), ("characters", points)):
            mock = patch("check_records." + name, return_value=value)
            mock.start()
            self.addCleanup(mock.stop)

    def score(self):
        return verify(Path("."), self.rows, self.expected)

    def test_word_disagreement_and_retrieval_are_independent(self):
        result = self.score()
        self.assertEqual(result["failures"], [])
        self.assertEqual((result["direct"], result["withFollowUps"], result["planner"]), (0, 1, 2))
        self.assertEqual((result["internal"], result["pdfiumExact"], result["distinctPdf"]), (3, 2, 1))
        self.assertEqual((result["popplerWords"], len(result["wordDiscrepancies"])), (0, 2))
        self.html.update(rank=2, planner=False)
        result = self.score()
        self.assertEqual((result["direct"], result["withFollowUps"], result["planner"]), (1, 1, 1))
        self.assertIn("unavailable", result["failures"][0])

    def test_missing_duplicate_and_mismatched_cases_or_references(self):
        first, second = self.rows
        for rows in ([first], [first, first], [second, first], [first, dict(second, trace=[])],
                     [first, dict(second, mode="hybrid")]):
            with self.assertRaises(ValueError):
                verify(Path("."), rows, self.expected)
        for checks in ([self.pdf], [self.pdf, self.pdf], [dict(self.pdf, locator="26"), self.html],
                       [dict(self.pdf, page=1), self.html], [dict(self.pdf, file="other.pdf"), self.html]):
            first["checks"] = checks
            with self.assertRaises(ValueError):
                self.score()

    def test_internal_passage_and_rendered_page_are_required(self):
        for override in (dict(literal=None), dict(literal="unreported"), dict(internal=False)):
            self.rows[0]["checks"][1] = dict(self.html, **override)
            self.assertIn("internal", self.score()["failures"][0])
        self.rows[0]["checks"][1] = self.html
        for override in (dict(original=False), dict(location=dict(self.pdf["location"], page=1)),
                         dict(location=dict(self.pdf["location"], boxes=2)), dict(rects=[])):
            self.rows[1]["checks"][0] = dict(self.repeat, **override)
            self.assertIn("PDF view", self.score()["failures"][0])

    def test_clipped_or_extra_characters_on_a_repeated_use(self):
        for width in (.15, .35):
            self.repeat["rects"] = [dict(self.box, w=width)]
            result = self.score()
            self.assertEqual(result["pdfiumExact"], 1)
            self.assertIn("PDFium character mismatch for R02", result["failures"][0])
