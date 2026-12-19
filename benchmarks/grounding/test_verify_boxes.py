"""Unit tests for the independent geometry check. No PDFs or server needed."""
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

from verify_boxes import covered, verify
from check_characters import exact


class Boxes(unittest.TestCase):
    def setUp(self):
        self.page = ET.fromstring('<page width="100" height="100">' + ''.join(
            f'<word xMin="{x}" xMax="{x+8}" yMin="10" yMax="20">{word}</word>'
            for x, word in [(10, "third"), (35, "signed"), (60, "draft")]
        ) + '</page>')

    def test_exact_words_only(self):
        exact = dict(x=.34, y=.1, w=.36, h=.1)
        self.assertTrue(covered(self.page, [exact], "signed  draft"))
        self.assertFalse(covered(self.page, [exact], "signed"))
        self.assertFalse(covered(self.page, [exact], "signed dra"))
        self.assertFalse(covered(self.page, [dict(x=0, y=0, w=1, h=1)], "signed draft"))
        self.assertFalse(covered(self.page, [dict(exact, w=1)], "signed draft"))
        self.assertFalse(covered(self.page, [dict(exact, x=float("nan"))], "signed draft"))

    def test_disjoint_spans(self):
        boxes = [dict(x=x, y=.1, w=.1, h=.1) for x in (.1, .6)]
        self.assertFalse(covered(self.page, boxes, "third draft"))

    def test_quotation_marks_and_partial_words(self):
        points = [(letter, (index + 1) / 10, .5) for index, letter in enumerate('“I”he')]
        box = dict(x=.16, y=.4, w=.08, h=.2)
        self.assertTrue(exact(points, [box], 'I'))
        self.assertFalse(exact(points, [box], '“I”'))
        self.assertFalse(exact(points, [dict(box, w=.4)], 'I'))
        self.assertFalse(exact(points, [box, dict(box, x=.39)], 'Ih'))

    def test_missing_duplicate_or_wrong_case(self):
        ids = [f"{p}{i:02d}" for p, n in zip("AOPCGD", (15, 15, 15, 15, 30, 60)) for i in range(1, n + 1)]
        sources = [{"id": i, "sources": [{"file": i, "locator": "signed"}]} for i in ids]
        rows = [{"id": i, "checks": [{"file": i, "locator": "signed", "literal": "signed", "internal": True}]} for i in ids]
        for invalid in (rows[:-1], rows[:-1] + rows[:1], rows[::-1]):
            with self.assertRaisesRegex(ValueError, "Incomplete"):
                verify(Path("."), dict(complete=True, rows=invalid), sources)
        rows[1]["checks"] = rows[0]["checks"]
        with self.assertRaisesRegex(ValueError, "Different reference"):
            verify(Path("."), dict(complete=True, rows=rows), sources)
        rows[1]["checks"] = []
        with self.assertRaisesRegex(ValueError, "Missing references"):
            verify(Path("."), dict(complete=True, rows=rows), sources)
