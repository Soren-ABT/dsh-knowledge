from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from mix_library import build


class MixedLibrary(unittest.TestCase):
    def setUp(self):
        work = TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.wiki = self.root / "articles"
        for article in ("Arts/A/Å.md", "Arts/B/B.md", "Biology/A/A.md"):
            path = self.wiki / article
            path.parent.mkdir(parents=True)
            path.write_bytes(article.encode())
        (self.wiki / "index.csv").write_text("metadata")
        self.trial = self.root / "trial"
        pdfs = self.trial / "pdfs"
        pdfs.mkdir(parents=True)
        (pdfs / "unused.pdf").write_bytes(b"clean alternate")
        self.rows = []
        for filename in ("receipt.pdf", "commissioning.pdf", "clearance.pdf"):
            data = filename.encode()
            (pdfs / filename).write_bytes(data)
            self.rows.append(dict(file=filename, output_sha256=sha256(data).hexdigest()))
        self.write_manifest()

    def write_manifest(self):
        (self.trial / "manifest.json").write_text(json.dumps(dict(files=self.rows)))

    def test_partition_is_deterministic_and_has_no_metadata_or_clean_twin(self):
        out = self.root / "first"
        first = build(self.wiki, [self.trial], out, 98)
        self.rows.reverse()
        self.write_manifest()
        again = build(self.wiki, [self.trial], self.root / "second", 98, first["wikipedia_sha256"])
        self.assertEqual(first, again)
        self.assertEqual(json.loads((out / "manifest.json").read_text(encoding="utf-8")), first)
        library = out / "library"
        paths = [p for p in library.rglob("*") if p.is_file()]
        self.assertEqual(len(paths), 6)
        self.assertEqual(first["articles"], 3)
        self.assertEqual(len({p.parent for p in paths if p.suffix == ".pdf"}), 3)
        for path in paths:
            if path.suffix == ".pdf":
                self.assertEqual(path.read_bytes(), path.name.encode())
            else:
                self.assertEqual(path.read_bytes(), path.relative_to(library).as_posix().encode())

    def test_rejects_changed_documents_and_keeps_a_previous_trial_intact(self):
        out = self.root / "result"
        with self.assertRaisesRegex(ValueError, "Wikipedia manifest mismatch"):
            build(self.wiki, [self.trial], out, 98, "incorrect")
        (self.trial / "pdfs" / "receipt.pdf").write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "PDF differs"):
            build(self.wiki, [self.trial], out, 98)
        self.assertFalse(out.exists())
        out.mkdir()
        with self.assertRaisesRegex(ValueError, "new output"):
            build(self.wiki, [self.trial], out, 98)

    def test_names_must_be_unique_across_trials_even_on_case_insensitive_filesystems(self):
        other = self.root / "second"
        other.mkdir()
        row = dict(self.rows[0], file="RECEIPT.pdf")
        (other / "manifest.json").write_text(json.dumps(dict(files=[row])))
        with self.assertRaisesRegex(ValueError, "unique PDF"):
            build(self.wiki, [self.trial, other], self.root / "out", 42)
