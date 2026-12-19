"""Compare observable evidence stages offline. These counts are not accuracy scores."""
import json
import re
import sys
import unicodedata
from pathlib import Path

from check_trials import group_trials


def normalize(text):
    return " ".join(unicodedata.normalize("NFC", text).lower().split())


def contains(text, locator):
    # A place name or number embedded in a longer one is a different locator.
    return re.search(r"(?<!\w)" + re.escape(normalize(locator)) + r"(?!\w)", normalize(text)) is not None


def trace(group, case):
    investigation = group.get("research")
    if not investigation:
        return {"id": case["id"], "stage": "no research record"}
    passages = [p for event in investigation["timeline"] if event["kind"] in ("read", "search")
                for p in event["passages"]]
    verified = []
    for hit, check in zip(investigation["report"]["findings"], investigation["checks"], strict=True):
        if hit["source"] != check["source"]:
            raise ValueError("Wrong evidence handle in " + case["id"])
        if check.get("internal") and hit["quote"] == check.get("literal"):
            verified.append(check)
    answer = group.get("answer", {})
    cited = set(answer.get("cited", []))
    references = []
    for reference in case["sources"]:
        path = reference["file"]
        title = Path(path).name
        name = title if "page" in reference else path
        locator = reference["locator"]
        if not locator.strip():
            raise ValueError("Empty reference in " + case["id"])
        # Search previews can share filenames. Require the text clue as well,
        # and use the full drive path for final cited document coverage.
        shown = any(p["title"] == title and contains(p["text"], locator) for p in passages)
        used = [v for v in verified if v["file"] == name and v["source"] in cited]
        selected = [v for v in verified if v["file"] == name and
                    ("page" not in reference or v.get("page") == reference["page"]) and
                    contains(v["literal"], locator)]
        references.append({
            "preview": shown,
            "selected": bool(selected),
            "citedLocator": any(v["source"] in cited for v in selected),
            "citedDocument": bool(used),
        })
    if not references:
        raise ValueError("Missing reference in " + case["id"])
    return {"id": case["id"], "stage": "answered" if answer else "no answer",
            **{key: all(row[key] for row in references) for key in references[0]}}


def summarize(records, expected):
    by_id, groups = group_trials(records, expected)
    rows = [trace(group, by_id[key]) for key, group in groups.items()]
    counts = {key: sum(row.get(key) is True for row in rows)
              for key in ("preview", "selected", "citedLocator", "citedDocument")}
    return {"planned": len(rows), "answered": sum(row["stage"] == "answered" for row in rows),
            "counts": counts, "cases": rows}


if __name__ == "__main__":
    journal, inventory = map(Path, sys.argv[1:])
    events = [json.loads(line) for line in journal.read_text(encoding="utf8").splitlines()]
    print(json.dumps(summarize(events, json.loads(inventory.read_text(encoding="utf8"))), indent=2))
