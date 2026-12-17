import unittest

from trace_coverage import summarize


class Coverage(unittest.TestCase):
    def setUp(self):
        self.key = [{"id": "D01", "question": "Q",
                     "sources": [{"file": "drive/Area/Rule.md", "locator": "signed at 15"}]}]
        self.header = {"stage": "start", "ids": ["D01"]}
        self.research = {
            "id": "D01", "stage": "research", "question": "Q",
            "timeline": [{"kind": "search", "passages": [{"title": "Rule.md", "text": "Signed at 150"}]},
                         {"kind": "verify", "passages": [{"title": "Rule.md", "text": "Signed at 15"}]}],
            "report": {"findings": [{"source": "S1", "quote": "Signed at 15"}]},
            "checks": [{"source": "S1", "file": "drive/Area/Rule.md", "internal": True,
                        "literal": "Signed at 15"}],
        }
        self.answer = {"stage": "answer", "id": "D01", "cited": ["S1"]}

    def row(self):
        stats = summarize([self.header, self.research, self.answer], self.key)
        return stats["cases"][0]

    def test_preview_is_independent_and_cannot_match_a_longer_number(self):
        self.assertFalse(self.row()["preview"])
        self.research["timeline"][0]["passages"][0]["text"] = "Signed\nat 15."
        self.answer["cited"] = []
        self.assertTrue(self.row()["preview"])
        self.assertTrue(self.row()["selected"])
        self.assertFalse(self.row()["citedLocator"])
        self.assertFalse(self.row()["citedDocument"])

    def test_wrong_folder_or_wrong_page_is_not_an_exact_reference(self):
        self.assertTrue(self.row()["citedLocator"])
        check = self.research["checks"][0]
        check["file"] = "drive/Other/Rule.md"
        self.assertFalse(self.row()["citedDocument"])
        check.update(file="rules.pdf", page=3)
        self.key[0]["sources"][0].update(file="books/rules.pdf", page=2)
        self.assertTrue(self.row()["citedDocument"])
        self.assertFalse(self.row()["citedLocator"])

    def test_missing_attempt_remains_in_denominator(self):
        report = summarize([self.header], self.key)
        self.assertEqual((report["planned"], report["answered"]), (1, 0))
        self.assertEqual(report["counts"], {"preview": 0, "selected": 0, "citedLocator": 0, "citedDocument": 0})
        self.assertEqual(report["cases"][0]["stage"], "no research record")
