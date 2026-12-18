"""Fetch the public-records fixtures. Optional CPU OCR stays outside the index."""
import argparse
import csv
import hashlib
import json
import os
from pathlib import Path
import subprocess
from urllib.request import urlopen


def recognize(path, count):
    env = dict(os.environ, OMP_THREAD_LIMIT="1", OCL_ICD_VENDORS=os.devnull)
    for page in range(1, count + 1):
        png = subprocess.run(
            ["pdftoppm", "-singlefile", "-png", "-gray", "-r", "180",
             "-f", str(page), "-l", str(page), str(path)],
            check=True, capture_output=True, timeout=60,
        ).stdout
        text = subprocess.run(
            ["tesseract", "stdin", "stdout", "-l", "eng"], input=png,
            env=env, check=True, capture_output=True, timeout=90,
        ).stdout.decode().strip()
        if not text:
            raise ValueError(f"Empty OCR on {path.name} page {page}")
        yield {"page": page, "text": text}


def prepare(root, cpu_ocr):
    root.mkdir(parents=True, exist_ok=True)
    with Path(__file__).with_name("records.tsv").open(encoding="utf-8") as manifest:
        for row in csv.DictReader(manifest, delimiter="\t"):
            path = root / row["file"]
            if path.is_file():
                data = path.read_bytes()
            else:
                with urlopen(row["url"], timeout=90) as response:
                    data = response.read(32 * 1024 * 1024)
            if hashlib.sha256(data).hexdigest() != row["sha256"]:
                raise ValueError(f"Check the edition of {path.name} before continuing")
            if not path.exists():
                path.write_bytes(data)
            count = int(row["scannedPages"])
            if cpu_ocr and count:
                cache = root / (row["sha256"] + ".ocr.json")
                if not cache.exists():
                    print(f"Recognizing {path.name} ({count} pages)", flush=True)
                    result = list(recognize(path, count))
                    cache.write_text(json.dumps(result), encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--cpu-ocr", action="store_true")
    args = parser.parse_args()
    prepare(args.directory, args.cpu_ocr)
