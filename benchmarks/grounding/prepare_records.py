"""Fetch the public-records fixtures. Optional CPU OCR stays outside the index."""
import argparse
import csv
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
from urllib.parse import urlparse
from urllib.request import urlopen

MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024


def download_bytes(url, max_bytes=MAX_DOWNLOAD_BYTES, timeout=90, opener=urlopen):
    """Download up to max_bytes from an HTTPS URL, refusing silent truncation."""
    parsed = urlparse(url)
    if parsed.scheme != "https" or not parsed.netloc:
        raise ValueError(f"Refusing non-HTTPS download URL: {url!r}")
    with opener(url, timeout=timeout) as response:
        data = response.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError(
            f"Download from {url} exceeded {max_bytes} bytes; refusing truncated response."
        )
    return data


def atomic_write_bytes(path, data):
    """Write bytes to a sibling temp file and atomically replace the destination."""
    fd, temp_name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    temp_path = Path(temp_name)
    try:
        with os.fdopen(fd, "wb") as dest:
            dest.write(data)
            dest.flush()
            os.fsync(dest.fileno())
        os.replace(temp_path, path)
    except BaseException:
        temp_path.unlink(missing_ok=True)
        raise


def recognize(path, count):
    env = dict(os.environ, OMP_THREAD_LIMIT="1", OCL_ICD_VENDORS=os.devnull)
    for page in range(1, count + 1):
        png = subprocess.run(
            ["pdftoppm", "-singlefile", "-png", "-gray", "-r", "180",
             "-f", str(page), "-l", str(page), str(path.resolve())],
            check=True, capture_output=True, timeout=60,
        ).stdout
        text = subprocess.run(
            ["tesseract", "stdin", "stdout", "-l", "eng"], input=png,
            env=env, check=True, capture_output=True, timeout=90,
        ).stdout.decode().strip()
        if not text:
            raise ValueError(f"Empty OCR on {path.name} page {page}")
        yield {"page": page, "text": text}


def prepare(root, cpu_ocr, max_bytes=MAX_DOWNLOAD_BYTES, opener=urlopen, manifest_path=None):
    root.mkdir(parents=True, exist_ok=True)
    root_resolved = root.resolve()
    source_manifest = Path(__file__).with_name("records.tsv") if manifest_path is None else Path(manifest_path)
    with source_manifest.open(encoding="utf-8") as manifest:
        for row in csv.DictReader(manifest, delimiter="\t"):
            name = row["file"]
            if not name or Path(name).name != name or name in (".", ".."):
                raise ValueError(f"Unsafe fixture filename in manifest: {name!r}")
            path = root_resolved / name
            if path.resolve().parent != root_resolved:
                raise ValueError(f"Fixture path escapes root directory: {name!r}")
            if path.is_file():
                data = path.read_bytes()
            else:
                data = download_bytes(row["url"], max_bytes=max_bytes, timeout=90, opener=opener)
            if hashlib.sha256(data).hexdigest() != row["sha256"]:
                raise ValueError(f"Check the edition of {path.name} before continuing")
            if not path.exists():
                atomic_write_bytes(path, data)
            count = int(row["scannedPages"])
            if cpu_ocr and count:
                cache = root / (row["sha256"] + ".ocr.json")
                if not cache.exists():
                    print(f"Recognizing {path.name} ({count} pages)", flush=True)
                    result = list(recognize(path, count))
                    atomic_write_bytes(cache, json.dumps(result).encode("utf-8"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--cpu-ocr", action="store_true")
    args = parser.parse_args()
    prepare(args.directory, args.cpu_ocr)
