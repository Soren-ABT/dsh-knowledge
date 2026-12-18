"""Check the public-records report against the pinned files and grading key."""
import argparse
import csv
import hashlib
import json
from pathlib import Path

from check_characters import characters, exact
from trace_coverage import contains
from verify_boxes import covered, geometry


def inventory(root):
    files = set()
    with Path(__file__).with_name("records.tsv").open(encoding="utf8") as manifest:
        for row in csv.DictReader(manifest, delimiter="\t"):
            name = row["file"]
            if name in files or hashlib.sha256((root / name).read_bytes()).hexdigest() != row["sha256"]:
                raise ValueError(f"Duplicate or changed edition of {name}")
            files.add(name)
    cases = []
    with Path(__file__).with_name("record-questions.tsv").open(encoding="utf8") as questions:
        rows = csv.reader(questions, delimiter="\t")
        next(rows)
        for key, question, _, follow, *fields in rows:
            triples = iter(fields)
            refs = [(file, int(page), locator) for file, page, locator in zip(triples, triples, triples, strict=True)]
            if not refs or len(set(refs)) != len(refs) or any(
                    file not in files or not locator.strip() or page < 0 or (page > 0) != file.endswith(".pdf")
                    for file, page, locator in refs):
                raise ValueError(f"Invalid reference key for {key}")
            cases.append((key, [question, *follow.split("|")], refs))
    if [key for key, _, _ in cases] != [f"R{i:02d}" for i in range(1, 17)]:
        raise ValueError("Incomplete or duplicate question key")
    return cases


def valid_view(check, page, rects):
    location = check.get("location") or {}
    return (check.get("original") is True and location.get("kind") in ("pdf", "scan")
            and type(location.get("page")) is int and location["page"] == page
            and isinstance(rects, list) and bool(rects)
            and type(location.get("boxes")) is int and location["boxes"] == len(rects)
            and all(all(type(r.get(k)) in (int, float) for k in ("x", "y", "w", "h"))
                    and r["w"] > 0 and r["h"] > 0 for r in rects))


def verify(root, rows, expected):
    if not rows or [r.get("id") for r in rows] != [key for key, _, _ in expected]:
        raise ValueError("Missing, duplicate or out-of-order cases")
    mode = rows[0].get("mode")
    if mode not in ("lexical", "hybrid") or any(r.get("mode") != mode for r in rows):
        raise ValueError("Unknown or mixed retrieval mode")
    direct = follow = planner = internal = total = pdf = matched = words = 0
    failures, discrepancies, distinct = [], [], set()
    for row, (key, queries, refs) in zip(rows, expected, strict=True):
        if [t.get("query") for t in row.get("trace", [])] != queries:
            raise ValueError(f"Wrong question or follow-ups for {key}")
        checks = row.get("checks", [])
        if [(c.get("file"), c.get("page"), c.get("locator")) for c in checks] != refs:
            raise ValueError(f"Missing, duplicate or different references for {key}")
        for check, (file, page, locator) in zip(checks, refs, strict=True):
            label = f"{key} {file} page {page} {locator!r}"
            if (type(check.get("page")) is not int or type(check.get("rank")) is not int
                    or not 0 <= check["rank"] <= 6 or type(check.get("follow")) is not bool
                    or type(check.get("planner")) is not bool):
                raise ValueError(f"Invalid result for {label}")
            if not check["planner"]:
                failures.append(f"Passage unavailable to planner for {label}")
            total += 1
            literal = check.get("literal")
            if check.get("internal") is True and isinstance(literal, str) and contains(literal, locator):
                internal += 1
            else:
                failures.append(f"Wrong internal text for {label}")
            if not page:
                continue
            pdf += 1
            distinct.add((file, page, locator))
            rects = check.get("rects")
            if not valid_view(check, page, rects) or not isinstance(literal, str):
                failures.append(f"Missing or wrong PDF view for {label}")
                continue
            # Check every use, even when several questions cite the same locator.
            if exact(characters(root / file, page), rects, literal):
                matched += 1
            else:
                failures.append(f"PDFium character mismatch for {label}")
            if covered(geometry(root / file)[page - 1], rects, literal):
                words += 1
            else:
                discrepancies.append(label)
        direct += all(c["rank"] for c in checks)
        follow += all(c["rank"] or c["follow"] for c in checks)
        planner += all(c["planner"] for c in checks)
    return dict(mode=mode, questions=len(rows), direct=direct, withFollowUps=follow, planner=planner,
                passages=total, internal=internal, pdf=pdf, distinctPdf=len(distinct),
                pdfiumExact=matched, popplerWords=words, wordDiscrepancies=discrepancies, failures=failures)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("report", type=Path)
    args = parser.parse_args()
    try:
        result = verify(args.directory, json.loads(args.report.read_text(encoding="utf8")), inventory(args.directory))
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print(json.dumps(result, indent=2, ensure_ascii=False))
    raise SystemExit(int(bool(result["failures"])))
