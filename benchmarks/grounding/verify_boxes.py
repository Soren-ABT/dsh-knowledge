"""Check all citation results against the inventory and a Poppler word map."""
from functools import lru_cache
from pathlib import Path
import json
import math
import subprocess
import sys
import unicodedata
import xml.etree.ElementTree as ET


@lru_cache(maxsize=8)
def geometry(path):
    data = subprocess.check_output(["pdftotext", "-bbox", str(path), "-"])
    return ET.fromstring(data).findall(".//{*}page")


def normalize(text):
    return " ".join(unicodedata.normalize("NFC", text).split())


def covered(page, rects, literal):
    """Require every word of one continuous span, with no intervening gap."""
    if not rects or not literal.strip():
        return False
    for rect in rects:
        if not all(math.isfinite(rect[k]) and 0 <= rect[k] <= 1 for k in ("x", "y", "w", "h")):
            return False
        if rect["x"] + rect["w"] > 1.0001 or rect["y"] + rect["h"] > 1.0001:
            return False
    width, height = float(page.get("width")), float(page.get("height"))
    words = []
    for word in page.iterfind(".//{*}word"):
        x = (float(word.get("xMin")) + float(word.get("xMax"))) / (2 * width)
        y = (float(word.get("yMin")) + float(word.get("yMax"))) / (2 * height)
        words.append((round(y, 5), x, word.text or ""))
    run = []
    positions = []
    for index, (y, x, text) in enumerate(sorted(words)):
        if any(r["x"] <= x <= r["x"] + r["w"] and r["y"] <= y <= r["y"] + r["h"] for r in rects):
            positions.append(index)
            run.append(text)
    return bool(run) and positions[-1] - positions[0] + 1 == len(run) and normalize(" ".join(run)) == normalize(literal)


def verify(root, report, expected):
    ids = [f"{prefix}{i:02d}" for prefix, count in zip("AOPCGD", (15, 15, 15, 15, 30, 60))
           for i in range(1, count + 1)]
    rows = report["rows"]
    if report.get("complete") is not True or [r["id"] for r in rows] != ids or [e["id"] for e in expected] != ids:
        raise ValueError("Incomplete suite or wrong case order")
    verified = set()
    failures = []
    for row, case in zip(rows, expected, strict=True):
        if "question" in case and case["question"] != row.get("question"):
            raise ValueError(f"Unexpected prompt for {row['id']}")
        if not case["sources"] or len(row["checks"]) != len(case["sources"]):
            raise ValueError(f"Missing references for {row['id']}")
        for check, ref in zip(row["checks"], case["sources"], strict=True):
            if any(check.get(field) != ref.get(field) for field in ("file", "page", "locator")):
                raise ValueError(f"Different reference for {row['id']}")
            literal = check.get("literal", "")
            if not check["internal"] or normalize(ref["locator"]).casefold() not in normalize(literal).casefold():
                failures.append((row["id"], "internal text", ref["file"]))
            if "page" not in ref:
                continue
            page = ref["page"]
            if (not check["original"] or check["location"]["page"] != page or
                    not covered(geometry(root / ref["file"])[page - 1], check["rects"], literal)):
                failures.append((row["id"], "original", ref["file"], page))
            else:
                verified.add((ref["file"], page, ref["locator"]))
    for failure in failures:
        print("Check", *failure)
    print(len(verified), "distinct PDF reference spans covered.", len(failures), "failed checks.")
    return not failures and len(verified) == 105


if __name__ == "__main__":
    report_path = Path(sys.argv[2])
    manifest = Path(str(report_path) + ".expected.json")
    ok = verify(Path(sys.argv[1]), json.loads(report_path.read_text(encoding="utf-8")),
                json.loads(manifest.read_text(encoding="utf-8")))
    sys.exit(0 if ok else 1)
