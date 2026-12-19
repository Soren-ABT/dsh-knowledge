"""Check the mixed PDF fixture using only tiny, local test documents."""
from contextlib import closing
import hashlib
from importlib.util import find_spec
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from prepare_scans import prepare, select


class ScanPlan(unittest.TestCase):
    def test_half_of_text_documents_rounded_up_independent_of_order(self):
        files = {"a.pdf": True, "b.pdf": True, "c.pdf": True, "old.pdf": False}
        chosen = select(files, [], 42)
        self.assertEqual(len(chosen), 2)
        self.assertNotIn("old.pdf", chosen)
        self.assertEqual(chosen, select(dict(reversed(files.items())), [], 42))
        self.assertEqual(select({"old.pdf": False}, [], 42), set())
        self.assertEqual(select(files, ["old.pdf"], 42), {"old.pdf"})
        with self.assertRaisesRegex(ValueError, "Unknown"):
            select(files, ["missing.pdf"], 42)

    def test_rejects_wrong_input_or_existing_output_before_writing(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "a.pdf"
            source.write_bytes(b"unchanged")
            out = root / "out"
            with self.assertRaises(FileExistsError):
                prepare([source], root)
            for paths in ([], [source, source], [root / "missing.pdf"], [Path(__file__)]):
                with self.assertRaises(ValueError):
                    prepare(paths, out)
            self.assertEqual(source.read_bytes(), b"unchanged")
            self.assertFalse(out.exists())

    def test_bad_scan_is_never_published(self):
        def copy_as_scan(src, dst, *_):
            shutil.copyfile(src, dst)
            return []

        with TemporaryDirectory() as temp:
            source = Path(temp) / "a.pdf"
            source.write_bytes(b"sample")
            out = Path(temp) / "out"
            for result, reason in [((1, True), "Searchable text"), ((2, False), "Page count")]:
                with patch("prepare_scans.inspect_pdf", side_effect=[(1, True), result]), \
                     patch("prepare_scans.scan_pdf", copy_as_scan):
                    with self.assertRaisesRegex(ValueError, reason):
                        prepare([source], out)
                self.assertFalse(out.exists())


@unittest.skipUnless(shutil.which("pdftotext") and all(
    find_spec(module) for module in ("pypdfium2", "reportlab", "PIL", "numpy")
), "Requires Poppler, pypdfium2, ReportLab, Pillow and NumPy")
class ScanIntegration(unittest.TestCase):
    def test_repeatable_mixed_corpus_and_full_page_rasters(self):
        import numpy as np
        import pypdfium2 as pdf
        from PIL import Image
        from reportlab.lib.utils import ImageReader
        from reportlab.pdfgen.canvas import Canvas

        with TemporaryDirectory() as temp:
            root = Path(temp)
            source, native, old = [root / name for name in ("scan me.pdf", "keep.pdf", "old.pdf")]
            sizes = [(240, 160), (160, 240)]
            doc = Canvas(str(source), invariant=1)
            for w, h in sizes:
                doc.setPageSize((w, h))
                doc.drawString(30, h - 30, "Sample 123")
                for x in (0, w - 9):
                    for y in (0, h - 9):
                        doc.rect(x, y, 9, 9, stroke=0, fill=1)
                doc.showPage()
            doc.save()
            shutil.copyfile(source, native)
            doc = Canvas(str(old), pagesize=(100, 100), invariant=1)
            doc.drawImage(ImageReader(Image.new("RGB", (80, 80), "blue")), 10, 10)
            doc.save()

            paths = [source, native, old]
            original = {p.name: p.read_bytes() for p in paths}
            out = root / "out"
            command = [sys.executable, "-B", Path(__file__).with_name("prepare_scans.py"),
                       "--output", out, "--scan", source.name, "--dpi", "144", *paths]
            manifest = json.loads(subprocess.check_output(command))
            self.assertEqual(manifest, json.loads((out / "manifest.json").read_text()))
            repeat = prepare(paths[::-1], root / "repeat", [source.name], dpi=144)
            self.assertEqual(manifest, repeat)
            indexed = out / "pdfs"
            self.assertEqual({p.name for p in indexed.iterdir()}, set(original))
            rows = {row["file"]: row for row in manifest["files"]}
            for path in paths:
                row = rows[path.name]
                data = (indexed / path.name).read_bytes()
                self.assertEqual(path.read_bytes(), original[path.name])
                self.assertEqual(row["original_sha256"], hashlib.sha256(original[path.name]).hexdigest())
                self.assertEqual(row["output_sha256"], hashlib.sha256(data).hexdigest())
                self.assertEqual(row["scanned"], path == source)
                self.assertEqual(row["original_has_text"], path != old)
                self.assertEqual(row["output_has_text"], path == native)
                if path != source:
                    self.assertEqual(data, original[path.name])
                    self.assertEqual(row["transforms"], [])

            scan = indexed / source.name
            self.assertFalse(subprocess.check_output(["pdftotext", scan, "-"]).strip())
            changes = rows[source.name]["transforms"]
            self.assertEqual([item["page"] for item in changes], [1, 2])
            self.assertEqual(len({item["seed"] for item in changes}), 2)
            self.assertTrue(all(0.75 <= abs(item["angle_degrees"]) <= 1.35 for item in changes))
            with pdf.PdfDocument(scan) as document:
                self.assertEqual(len(document), len(sizes))
                for i, size in enumerate(sizes):
                    with closing(document[i]) as page, closing(page.render(scale=2)) as bitmap:
                        self.assertEqual(page.get_size(), size)
                        pixels = np.asarray(bitmap.to_pil().convert("L"))
                        # Grain survives JPEG compression and all four 9pt corner marks fit.
                        self.assertGreater(pixels[100:200, 100:200].std(), 1)
                        for edge in (pixels[:40], pixels[-40:]):
                            for corner in (edge[:, :40], edge[:, -40:]):
                                self.assertGreater((corner < 100).sum(), 260)
                        # Read the physical skew from the two upper marks.
                        left_y, left_x = np.where(pixels[:40, :40] < 100)
                        right_y, right_x = np.where(pixels[:40, -40:] < 100)
                        dx = pixels.shape[1] - 40 + right_x.mean() - left_x.mean()
                        observed = np.degrees(np.arctan2(left_y.mean() - right_y.mean(), dx))
                        self.assertAlmostEqual(observed, changes[i]["angle_degrees"], delta=.15)
