"""Mechanical checks on a real trial journal. Human judgment is still required."""
from pathlib import Path
import json
import sys

from verify_boxes import covered, geometry


def group_trials(records, expected):
    header, *events = records
    planned = header.get("ids", [])
    if header.get("stage") != "start" or not planned or len(set(planned)) != len(planned):
        raise ValueError("Missing or duplicate trial inventory")
    by_id = {case["id"]: case for case in expected}
    if len(by_id) != len(expected) or not set(planned) <= set(by_id):
        raise ValueError("Unexpected case ID")
    groups = {key: {} for key in planned}
    for row in events:
        group = groups[row["id"]]
        stage = row["stage"]
        if stage in group:
            raise ValueError("Repeated result for " + row["id"])
        group[stage] = row
    for key, group in groups.items():
        if "research" in group and group["research"]["question"] != by_id[key]["question"]:
            raise ValueError("Unexpected prompt for " + key)
    return by_id, groups


def inspect(root, records, expected):
    by_id, groups = group_trials(records, expected)
    results = []
    for key, group in groups.items():
        gold = by_id[key]
        investigation, answer = group.get("research"), group.get("answer")
        if not investigation or not answer or set(group) != {"research", "answer"}:
            results.append((key, ["incomplete trial"]))
            continue
        warnings = []
        report = investigation["report"]
        if report["status"] != "complete":
            warnings.append(report["status"])
        cited = set(answer["cited"])
        findings = report["findings"]
        if not cited or not cited <= {f["source"] for f in findings}:
            warnings.append("missing or unresolved citations")
        used = set()
        for finding, check in zip(findings, investigation["checks"], strict=True):
            source = finding["source"]
            if check["source"] != source:
                raise ValueError("Wrong source in " + key)
            if not check.get("internal") or check.get("literal") != finding["quote"]:
                warnings.append(source + " internal highlight")
                continue
            name = check["file"]
            if source in cited:
                used.add(name.split("/")[-1] if name.lower().endswith(".pdf") else name)
            if not name.lower().endswith(".pdf"):
                continue
            # Resolve only the seven local fixture names, never an arbitrary
            # path from model text. Page numbers in the journal start at one.
            files = {s["file"].split("/")[-1]: s["file"] for case in expected
                     for s in case["sources"] if "page" in s}
            page = check.get("page")
            pages = geometry(root / files[name]) if name in files else []
            if (not check.get("original") or type(page) is not int or not 1 <= page <= len(pages)
                    or not covered(pages[page - 1], check["rects"], check["literal"])):
                warnings.append(source + " PDF highlight")
        required = {s["file"].split("/")[-1] if "page" in s else s["file"] for s in gold["sources"]}
        if required - used:
            warnings.append("reference sources to review " + ", ".join(sorted(required - used)))
        results.append((key, warnings))
    return results


if __name__ == "__main__":
    folder, journal, scoring = map(Path, sys.argv[1:4])
    records = [json.loads(line) for line in journal.read_text(encoding="utf8").splitlines()]
    results = inspect(folder, records, json.loads(scoring.read_text(encoding="utf8")))
    for key, warnings in results:
        print(key, " · ".join(warnings) if warnings else "ready for content review")
    print(sum(not warnings for _, warnings in results), "of", len(results), "clear mechanical checks")
    sys.exit(int(any(warnings for _, warnings in results)))
