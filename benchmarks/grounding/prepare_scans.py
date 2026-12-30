"""Make a local OCR fixture. Index only the new pdfs/ folder beside manifest.json.

Requires pdftotext, pypdfium2, Pillow, NumPy and ReportLab. For example,
python3 -B prepare_scans.py --output /tmp/trial --scan a.pdf /data/a.pdf /data/b.pdf
"""
import argparse
from contextlib import closing
import hashlib
from io import BytesIO
import json
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory


def digest(path):
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def inspect_pdf(path):
    import pypdfium2 as pdf
    with pdf.PdfDocument(path) as document:
        pages = len(document)
    if not pages:
        raise ValueError(f"Empty PDF: {path.name}")
    text = subprocess.run(["pdftotext", "-enc", "UTF-8", str(path.absolute()), "-"],
                          capture_output=True, check=True).stdout
    return pages, bool(text.decode().strip())


def select(has_text, requested, seed):
    """An explicit list overrides automatic sampling, even for existing scans."""
    if requested:
        missing = set(requested).difference(has_text)
        if missing:
            raise ValueError(f"Unknown --scan filenames: {sorted(missing)}")
        return set(requested)
    eligible = [name for name, present in has_text.items() if present]
    eligible.sort(key=lambda name: hashlib.sha256(f"{seed}:{name}".encode()).digest())
    return set(eligible[:(len(eligible) + 1) // 2])


def scan_page(page, canvas, dpi, seed):
    import numpy as np
    from PIL import Image
    from reportlab.lib.utils import ImageReader

    rng = np.random.default_rng(seed)
    angle = int(rng.choice([-1, 1]) * rng.integers(75, 136)) / 100
    with closing(page.render(scale=dpi / 72, draw_annots=True)) as bitmap:
        image = bitmap.to_pil().convert("RGB").rotate(
            angle, resample=Image.Resampling.BICUBIC, expand=True, fillcolor="white",
        )
    # Apply the same paper grain to each channel to preserve colored evidence.
    grain = rng.integers(-15, 10, (image.height, image.width, 1), dtype=np.int16)
    pixels = np.asarray(image) + grain
    np.clip(pixels, 0, 255, out=pixels)
    jpeg = BytesIO()
    Image.fromarray(pixels.astype(np.uint8)).save(jpeg, format="JPEG", quality=86)

    # Fit the entire expanded raster inside the original visible page frame.
    width, height = page.get_size()
    canvas.setPageSize((width, height))
    canvas.drawImage(ImageReader(jpeg), 0, 0, width, height, preserveAspectRatio=True)
    canvas.showPage()
    return angle


def scan_pdf(source, target, dpi, seed, original_sha256):
    import pypdfium2 as pdf
    from reportlab.pdfgen.canvas import Canvas

    transforms = []
    with pdf.PdfDocument(source) as document, target.open("xb") as stream:
        document.init_forms()
        canvas = Canvas(stream, invariant=1, pageCompression=1)
        for number in range(1, len(document) + 1):
            key = f"{seed}:{original_sha256}:{number}".encode()
            page_seed = int.from_bytes(hashlib.sha256(key).digest()[:6], "big")
            with closing(document[number - 1]) as page:
                angle = scan_page(page, canvas, dpi, page_seed)
            transforms.append(dict(page=number, angle_degrees=angle, seed=page_seed))
        canvas.save()
    return transforms


def prepare(paths, output, scan=(), seed=42, dpi=180):
    if output.exists():
        raise FileExistsError(f"Choose a new output directory: {output}")
    if dpi <= 0 or not paths:
        raise ValueError("Provide a positive DPI and at least one PDF")
    sources = {}
    for path in paths:
        if path.suffix.lower() != ".pdf" or not path.is_file():
            raise ValueError(f"Expected a local PDF file: {path}")
        if path.name in sources:
            raise ValueError(f"Duplicate PDF filename: {path.name}")
        sources[path.name] = path

    info = {name: inspect_pdf(path) for name, path in sources.items()}
    selected = select({name: text for name, (_, text) in info.items()}, scan, seed)
    manifest = dict(seed=seed, dpi=dpi, files=[])
    output.parent.mkdir(parents=True, exist_ok=True)
    # Publish only after checking the whole corpus. A concurrent run cannot
    # claim the same output directory because mkdir is exclusive.
    with TemporaryDirectory(dir=output.parent) as temp:
        folder = Path(temp) / "pdfs"
        folder.mkdir()
        for name, source in sorted(sources.items()):
            target = folder / name
            pages, original_text = info[name]
            original_hash = digest(source)
            transforms = []
            if name in selected:
                transforms = scan_pdf(source, target, dpi, seed, original_hash)
            else:
                with source.open("rb") as src, target.open("xb") as dst:
                    shutil.copyfileobj(src, dst)
            count, output_text = inspect_pdf(target)
            output_hash = digest(target)
            if count != pages:
                raise ValueError(f"Page count changed: {name}")
            if name in selected and output_text:
                raise ValueError(f"Searchable text in generated scan: {name}")
            if name not in selected and original_hash != output_hash:
                raise ValueError(f"Native PDF changed: {name}")
            manifest["files"].append(dict(
                file=name, original_sha256=original_hash, output_sha256=output_hash,
                pages=pages, original_has_text=original_text, output_has_text=output_text,
                scanned=name in selected, transforms=transforms,
            ))
        ready = Path(temp) / "manifest.json"
        with ready.open("x", encoding="utf-8") as stream:
            json.dump(manifest, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
        output.mkdir()
        folder.rename(output / "pdfs")
        # The importer uses the completed manifest as its readiness signal.
        ready.rename(output / "manifest.json")
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True, help="New directory outside the index")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--dpi", type=int, default=180)
    parser.add_argument("--scan", action="append", metavar="FILENAME",
                        help="Repeat for exact basenames, default half the PDFs with text rounded up")
    parser.add_argument("paths", nargs="+", type=Path)
    args = parser.parse_args()
    result = prepare(args.paths, args.output, args.scan, args.seed, args.dpi)
    print(json.dumps(result, ensure_ascii=False, indent=2))
