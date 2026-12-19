#!/usr/bin/env python3
"""Compare the two private snapshots and reports from benchmark-hardware.mjs."""
from collections import Counter
import argparse
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import numpy as np


def require(ok, message):
    if not ok:
        raise ValueError(message)


def vectors(arm, report, snapshot):
    require(report["arm"] == arm, f"Expected arm {arm}")
    db = sqlite3.connect(snapshot.resolve(strict=True).as_uri() + "?mode=ro", uri=True)
    keys, models = [], set()
    matrix = np.empty((report["chunks"], 1024), dtype=np.float32)
    try:
        db.execute("BEGIN")
        docs = []
        for doc_id, payload in db.execute("SELECT id, payload FROM document WHERE base_id=?", (report["baseId"],)):
            doc = json.loads(payload)
            if doc["sourceType"] == "directory":
                continue
            require(doc["sourceType"] == "file" and not any(doc.get(k) for k in ["incomplete", "embeddingError", "errorCode"]),
                    "Non-file or incomplete document in timed base")
            docs.append((doc["fileName"], doc["fileSize"], doc["sourceHash"], doc_id, doc["chunkCount"]))
        # The JS inventory sorts by UTF-16 code units and includes byte lengths.
        docs.sort(key=lambda row: row[0].encode("utf-16-be"))
        manifest = json.dumps([row[:3] for row in docs], ensure_ascii=False, separators=(",", ":")) + "\n"
        require(hashlib.sha256(manifest.encode()).hexdigest() == report["manifest"], "Snapshot manifest differs")
        require(sum(row[1] for row in docs) == report["bytes"], "Snapshot byte count differs")
        require(len({row[0] for row in docs}) == len(docs) == report["files"] == report["documents"], "Incomplete coverage")
        indexes = {row[1] for row in db.execute("PRAGMA index_list('chunk')")}
        index = "chunk_doc_scope_idx" if "chunk_doc_scope_idx" in indexes else "chunk_doc_idx"
        sql = f"SELECT idx, search_text, embedding, embedding_model FROM chunk INDEXED BY {index} WHERE base_id=? AND doc_id=? ORDER BY idx"
        for name, _, source_hash, doc_id, count in docs:
            begin = len(keys)
            for idx, text, blob, model in db.execute(sql, (report["baseId"], doc_id)):
                require(idx == len(keys) - begin and len(blob or b"") == 4096, "Missing index or wrong vector width")
                require(len(keys) < len(matrix), "Unexpected extra rows")
                matrix[len(keys)] = np.frombuffer(blob, dtype="<f4")
                models.add(model)
                keys.append((name, idx, source_hash, hashlib.sha256(text.encode("utf8")).digest()))
            require(len(keys) - begin == count > 0, "Document chunk count differs")
        total, = db.execute("SELECT count(*) FROM chunk WHERE base_id=?", (report["baseId"],)).fetchone()
    finally:
        db.close()
    require(len(models) == 1, "Mixed embedding model generations")
    model = models.pop()
    require(model == report.get("embeddingModel") and re.fullmatch(r"local:.+@[0-9a-f]{64}", model or ""),
            "Missing or wrong local model identity")
    require(len(keys) == total == report["chunks"] == report["embedded"], "Incomplete vector coverage")
    norms = np.linalg.norm(matrix, axis=1)
    require(np.all(np.isfinite(matrix)) and np.all(abs(norms - 1.0) < .002), "Nonfinite or nonunit vector")
    return matrix / norms[:, None], keys, model


def common_workers(report):
    workers = report["workers"]
    devices = ["CPU"] * 5 + ["GPU.0", "NPU"] + (["GPU.1"] if report["arm"] == "A" else [])
    require(Counter(w["device"] for w in workers) == Counter(devices), "Incorrect worker inventory")
    cores, shared, counts = [], [], Counter()
    for worker in workers:
        device = worker["device"]
        runtime = worker["runtime"]
        versions = runtime["versions"]
        require(worker["texts"] > 0 and versions["python"] and versions["transformers"], "Missing worker contribution or versions")
        counts[device] += worker["texts"]
        if device == "GPU.1":
            require(worker["backend"] == "cuda" and versions["cuda"] and versions["torch"] and versions["device"], "Invalid CUDA worker")
            run = runtime["execution"]
            require("blackwell" in versions["device"].lower() and versions["capability"] == "12.0" and versions["triton"],
                    "Unexpected CUDA hardware or runtime")
            require(run["attention"] == "packed" and run["graphs"] is True and run["fused"] is True and
                    0 < worker["replayedTexts"] <= min(run["replayedTexts"], worker["texts"]), "Unverified CUDA acceleration")
            continue
        require(worker["backend"] == "openvino" and versions["openvino"] and versions["numpy"], "Invalid OpenVINO worker")
        require("intel" in versions["device"].lower() and bool(versions["architecture"].strip()), "Missing Intel device model or architecture")
        if device == "CPU":
            ids = runtime["affinity"]
            require(worker["threads"] == len(ids) == 4 and all(type(n) is int and n >= 0 for n in ids), "Invalid CPU allocation")
            cores.extend(ids)
        shared.append((device, runtime))
    require(len(set(cores)) == 20, "Overlapping CPU affinity")
    require(counts == report["byDevice"] and sum(counts.values()) == report["texts"], "Worker totals disagree")
    require(abs(counts["GPU.1"] * 100 / report["texts"] - report["gpu1Percent"]) < 1e-8, "Invalid GPU share")
    require(report["seconds"] > 0 and max(report["allProgressed"], report["sharedWindows"]) > 0, "No simultaneous progress")
    for field, rate in [("documents", "documentsPerMinute"), ("chunks", "chunksPerMinute")]:
        require(abs(report[field] * 60 / report["seconds"] - report[rate]) < 1e-7, "Incorrect throughput")
    return shared


def compare(args):
    a, b = [json.loads(path.read_text(encoding="utf8")) for path in [args.report_a, args.report_b]]
    require(a["manifest"] == b["manifest"] and a["bytes"] == b["bytes"], "Corpora differ")
    for x, y, field in [(a, b, "commonModelDigest"), (a, b, "buildDigest"), (a, b, "settingsDigest"), (a["quality"], b["quality"], "labelsDigest")]:
        require(re.fullmatch(r"[0-9a-f]{64}", x.get(field) or "") and x[field] == y.get(field), "Missing or unequal " + field)
    require(a["nodeVersion"] and a["nodeVersion"] == b["nodeVersion"], "Node versions differ")
    require(common_workers(a) == common_workers(b), "Worker hardware, versions or process CPU affinities differ")
    left, keys, model_a = vectors("A", a, args.snapshot_a)
    right, other, model_b = vectors("B", b, args.snapshot_b)
    require(model_a.rsplit("@", 1)[0] == model_b.rsplit("@", 1)[0], "Logical embedding models differ")
    require(keys == other, "Document, raw digest, chunk position or search-text mismatch")
    cosine = np.einsum("ij,ij->i", left, right)
    queries = np.random.default_rng(704).choice(len(keys), min(len(keys), 256), replace=False)
    require(len(keys) > 10, "Need at least eleven distinct chunks")

    def neighbors(matrix):
        scores = right[queries] @ matrix.T
        scores[np.arange(len(queries)), queries] = -np.inf
        candidates = np.argpartition(-scores, 9, axis=1)[:, :10]
        order = np.argsort(-np.take_along_axis(scores, candidates, axis=1), axis=1)
        return np.take_along_axis(candidates, order, axis=1)

    x, y = neighbors(left), neighbors(right)
    overlap = {k: sum(len(set(i[:k]) & set(j[:k])) for i, j in zip(x, y)) / (k * len(x)) for k in [1, 5, 10]}
    same_file = sum(keys[i[0]][0] == keys[j[0]][0] for i, j in zip(x, y))
    first, second = a["quality"], b["quality"]
    require(first["questions"] == second["questions"] == 40, "Expected all 40 hybrid labels")
    require([r["id"] for r in first["rows"]] == [r["id"] for r in second["rows"]], "Question sets differ")
    require(len({r["id"] for r in first["rows"]}) == len(first["rows"]) == 40, "Duplicate or missing labels")
    for quality in (first, second):
        rows = quality["rows"]
        require(all(r["vectorCandidates"] > 0 for r in rows), "Hybrid labels lack vector candidates")
        require(sum(bool(r["rank"]) for r in rows) == quality["hitAt3"] == 40, "Hybrid top-three miss")
        require(abs(sum(1 / r["rank"] for r in rows) / len(rows) - quality["mrr"]) < 1e-10, "Bad MRR")
        require(abs(sum(r["relevant"] for r in rows) / sum(r["expected"] for r in rows) - quality["recallAt3"]) < 1e-10,
                "Bad recall")
    output = dict(models={"A": model_a, "B": model_b}, manifest=a["manifest"], chunks=len(keys), cosineMean=float(cosine.mean(dtype=np.float64)),
                  cosineMinimum=float(cosine.min()), queries=len(queries), sameLeadingFile=same_file,
                  overlap=overlap, hybrid={r["arm"]: {k: v for k, v in r["quality"].items() if k != "rows"}
                                          for r in [a, b]}, speedup=b["seconds"] / a["seconds"])
    print(json.dumps(output, indent=2))
    require(output["cosineMinimum"] >= .99, "Embedding drift exceeds calibration tolerance")
    require(overlap[10] >= .99 and same_file / len(queries) >= .99, "Sampled neighborhood drift")
    for metric in ["hitAt3", "recallAt3", "mrr"]:
        require(first[metric] >= second[metric], "Hybrid retrieval regression in " + metric)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ["report_a", "snapshot_a", "report_b", "snapshot_b"]:
        parser.add_argument(name, type=Path)
    compare(parser.parse_args())
