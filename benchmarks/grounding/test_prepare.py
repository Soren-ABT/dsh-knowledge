from contextlib import contextmanager
import hashlib
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import prepare
import prepare_records


def fake_opener(payload):
    @contextmanager
    def opener(url, timeout=60):
        yield BytesIO(payload)
    return opener


class PrepareHelpersTest(unittest.TestCase):
    def test_find_font_prefers_env_override_and_validates_existence(self):
        with TemporaryDirectory() as tmp:
            font = Path(tmp) / "CustomSerif.ttf"
            font.write_bytes(b"TTF")
            found = prepare.find_font(
                "DejaVuSerif.ttf",
                "KB_GROUNDING_BOOK_FONT",
                search_dirs=[],
                env={"KB_GROUNDING_BOOK_FONT": str(font)},
            )
            self.assertEqual(found, str(font))

            with self.assertRaises(FileNotFoundError) as missing:
                prepare.find_font(
                    "DejaVuSerif.ttf",
                    "KB_GROUNDING_BOOK_FONT",
                    search_dirs=[],
                    env={"KB_GROUNDING_BOOK_FONT": str(Path(tmp) / "missing.ttf")},
                )
            self.assertIn("KB_GROUNDING_BOOK_FONT", str(missing.exception))

    def test_find_font_searches_directories_and_reports_clear_error(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            nested = root / "dejavu" / "DejaVuSans.ttf"
            nested.parent.mkdir(parents=True)
            nested.write_bytes(b"TTF")
            found = prepare.find_font(
                "DejaVuSans.ttf",
                "KB_GROUNDING_LABEL_FONT",
                search_dirs=[root],
                env={},
            )
            self.assertEqual(found, str(nested))

            with self.assertRaises(FileNotFoundError) as missing:
                prepare.find_font(
                    "DejaVuSerif.ttf",
                    "KB_GROUNDING_BOOK_FONT",
                    search_dirs=[root],
                    env={},
                )
            self.assertIn("DejaVuSerif.ttf", str(missing.exception))
            self.assertIn("KB_GROUNDING_BOOK_FONT", str(missing.exception))

    def test_font_search_dirs_covers_linux_macos_windows(self):
        linux_dirs = [str(p) for p in prepare.font_search_dirs(platform="linux", env={})]
        mac_dirs = [str(p) for p in prepare.font_search_dirs(platform="darwin", env={})]
        win_dirs = [str(p) for p in prepare.font_search_dirs(platform="win32", env={"WINDIR": r"C:\Windows"})]
        self.assertTrue(any("dejavu" in d for d in linux_dirs))
        self.assertTrue(any("/Library/Fonts" in d for d in mac_dirs))
        self.assertTrue(any("Fonts" in d for d in win_dirs))

    def test_prepare_rejects_oversized_response_and_writes_atomically(self):
        payload = b"hello world"
        digest = hashlib.sha256(payload).hexdigest()
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(ValueError) as oversized:
                prepare.verify(
                    root, "sample.txt", "https://example.invalid/sample.txt",
                    digest, max_bytes=len(payload) - 1, opener=fake_opener(payload),
                )
            self.assertIn("exceeded", str(oversized.exception))
            self.assertEqual(list(root.iterdir()), [])

            prepare.verify(
                root, "sample.txt", "https://example.invalid/sample.txt",
                digest, max_bytes=len(payload), opener=fake_opener(payload),
            )
            self.assertEqual((root / "sample.txt").read_bytes(), payload)
            self.assertEqual([p.name for p in root.iterdir()], ["sample.txt"])

    def test_prepare_records_rejects_oversized_response_and_writes_atomically(self):
        payload = b"%PDF-1.7 sample record"
        digest = hashlib.sha256(payload).hexdigest()
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "out"
            manifest = Path(tmp) / "records.tsv"
            manifest.write_text(
                "file\tsha256\turl\tscannedPages\n"
                f"doc.pdf\t{digest}\thttps://example.invalid/doc.pdf\t0\n",
                encoding="utf-8",
            )
            with self.assertRaises(ValueError) as oversized:
                prepare_records.prepare(
                    root, cpu_ocr=False, max_bytes=len(payload) - 1,
                    opener=fake_opener(payload), manifest_path=manifest,
                )
            self.assertIn("exceeded", str(oversized.exception))
            self.assertEqual(list(root.iterdir()), [])

            prepare_records.prepare(
                root, cpu_ocr=False, max_bytes=len(payload),
                opener=fake_opener(payload), manifest_path=manifest,
            )
            self.assertEqual((root / "doc.pdf").read_bytes(), payload)
            self.assertEqual([p.name for p in root.iterdir()], ["doc.pdf"])

    def test_download_bytes_rejects_non_https_urls(self):
        called = []

        @contextmanager
        def fail_if_called(url, timeout=60):
            called.append(url)
            yield BytesIO(b"should not be read")

        for bad_url in ("file:///etc/passwd", "http://example.invalid/doc.pdf", "https:///no-host", "relative.pdf"):
            with self.assertRaises(ValueError):
                prepare.download_bytes(bad_url, opener=fail_if_called)
            with self.assertRaises(ValueError):
                prepare_records.download_bytes(bad_url, opener=fail_if_called)
        self.assertEqual(called, [])

    def test_prepare_records_rejects_path_traversal_filenames(self):
        digest = hashlib.sha256(b"data").hexdigest()
        for bad_name in ("../escape.pdf", "nested/doc.pdf", "/tmp/abs.pdf", "..", "."):
            with TemporaryDirectory() as tmp:
                root = Path(tmp) / "out"
                manifest = Path(tmp) / "records.tsv"
                manifest.write_text(
                    "file\tsha256\turl\tscannedPages\n"
                    f"{bad_name}\t{digest}\thttps://example.invalid/doc.pdf\t0\n",
                    encoding="utf-8",
                )
                with self.assertRaises(ValueError):
                    prepare_records.prepare(
                        root, cpu_ocr=False, opener=fake_opener(b"data"), manifest_path=manifest,
                    )

    def test_font_dir_env_expands_user_home(self):
        dirs = prepare.font_search_dirs(platform="linux", env={"KB_GROUNDING_FONT_DIR": "~/custom-fonts"})
        self.assertEqual(dirs[0], Path.home() / "custom-fonts")


if __name__ == "__main__":
    unittest.main()
