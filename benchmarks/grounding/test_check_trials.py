import unittest
from pathlib import Path

from check_trials import inspect


class Trials(unittest.TestCase):
    def setUp(self):
        self.key = [{"id": "X01", "question": "Q", "sources": [{"file": "drive/Case/Rule.md"}]}]
        self.header = {"stage": "start", "ids": ["X01"]}
        self.research = {
            "id": "X01", "stage": "research", "question": "Q",
            "report": {"status": "complete", "findings": [{"source": "S1", "quote": "signed"}]},
            "checks": [{"source": "S1", "file": "drive/Case/Rule.md", "internal": True, "literal": "signed"}]
        }
        self.answer = {"id": "X01", "stage": "answer", "cited": ["S1"]}

    def warnings(self):
        return inspect(Path("."), [self.header, self.research, self.answer], self.key)[0][1]

    def test_requires_real_source_and_matching_internal_quote(self):
        self.assertEqual(self.warnings(), [])
        self.research["checks"][0]["file"] = "drive/OtherCase/Rule.md"
        self.assertIn("drive/Case/Rule.md", self.warnings()[0])
        self.research["checks"][0]["literal"] = "draft"
        self.assertIn("S1 internal highlight", self.warnings())

    def test_counts_partial_reports_and_absent_references(self):
        self.research["report"]["status"] = "partial"
        self.answer["cited"] = ["S2"]
        self.assertIn("missing or unresolved citations", self.warnings())
        self.assertIn("partial", self.warnings())

    def test_mismatched_inventory_or_journal_fails(self):
        self.assertEqual(inspect(Path("."), [self.header], self.key), [("X01", ["incomplete trial"])])
        with self.assertRaises(ValueError):
            inspect(Path("."), [self.header, self.answer, self.answer], self.key)
        self.research["question"] = "different question"
        with self.assertRaises(ValueError):
            self.warnings()
