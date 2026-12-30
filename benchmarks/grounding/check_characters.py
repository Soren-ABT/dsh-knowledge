"""Independently check trial highlights with PDFium at character precision.

A Poppler word may include punctuation or a second word joined by dashes.
Keep this result alongside the strict word check. Neither decides whether a
quotation supports the answer.
"""
import json
import math
import sys
import unicodedata
from functools import lru_cache
from pathlib import Path


@lru_cache(maxsize=48)
def characters(file, page):
    import pypdfium2 as pdf
    document = pdf.PdfDocument(file)
    try:
        if type(page) is not int or not 1 <= page <= len(document):
            raise ValueError("Invalid page")
        sheet = document[page - 1]
        if sheet.get_rotation():
            raise ValueError("This benchmark uses unrotated pages only")
        # PDFium reports positions relative to the PDF origin. The reader
        # uses the visible page with its origin at the upper left. Even a
        # nominal letter page can have a translated crop box.
        left, bottom, right, top = sheet.get_bbox()
        text = sheet.get_textpage()
        points = []
        for i in range(text.count_chars()):
            letter = text.get_text_range(i, 1)
            if not letter or letter.isspace():
                continue
            x0, y0, x1, y1 = text.get_charbox(i)
            x = ((x0 + x1) / 2 - left) / (right - left)
            y = (top - (y0 + y1) / 2) / (top - bottom)
            points.append((letter, x, y))
        return points
    finally:
        document.close()


def exact(points, rects, literal):
    if not literal.strip() or not rects:
        return False
    for rect in rects:
        if any(not math.isfinite(rect[k]) or not 0 <= rect[k] <= 1 for k in ("x", "y", "w", "h")):
            return False
        if rect["x"] + rect["w"] > 1.0001 or rect["y"] + rect["h"] > 1.0001:
            return False
    selected = [(i, letter) for i, (letter, x, y) in enumerate(points)
                if any(r["x"] <= x <= r["x"] + r["w"] and r["y"] <= y <= r["y"] + r["h"] for r in rects)]
    if not selected or selected[-1][0] - selected[0][0] + 1 != len(selected):
        return False
    got = "".join(letter for _, letter in selected)
    return unicodedata.normalize("NFC", got) == unicodedata.normalize("NFC", "".join(literal.split()))


def inspect_characters(root, records, expected):
    paths = {s["file"].split("/")[-1]: s["file"] for case in expected for s in case["sources"] if "page" in s}
    for event in records:
        if event["stage"] != "research":
            continue
        for finding, check in zip(event["report"]["findings"], event["checks"], strict=True):
            if check.get("failed") or not check.get("file"):
                yield event["id"], finding["source"], False
                continue
            name = check["file"]
            if not name.lower().endswith(".pdf"):
                continue
            ok = (name in paths and check["source"] == finding["source"] and
                  check.get("internal") and check.get("original") and finding["quote"] == check.get("literal") and
                  exact(characters(root / paths[name], check["page"]), check["rects"], finding["quote"]))
            yield event["id"], finding["source"], bool(ok)


if __name__ == "__main__":
    folder, journal, key = map(Path, sys.argv[1:4])
    data = [json.loads(line) for line in journal.read_text(encoding="utf8").splitlines()]
    scores = list(inspect_characters(folder, data, json.loads(key.read_text(encoding="utf8"))))
    failures = [(case, source) for case, source, ok in scores if not ok]
    for case, source in failures:
        print("Inspect", case, source)
    print(len(scores) - len(failures), "of", len(scores), "PDF excerpts matched all characters")
    sys.exit(int(bool(failures) or not scores))
