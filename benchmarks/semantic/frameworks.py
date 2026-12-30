"""Offline retrieval controls. Run python frameworks.py vectors.json runs.json.

Input contains documents [{id, text, vector}] and queries [{id, query, vector}].
No labels or model downloads are needed. Each query is timed separately, with
tokenization and fusion inside the timer and dense encoding outside it.
"""

import argparse
import hashlib
from collections import Counter
from importlib.metadata import version
import json
import math
import os
from pathlib import Path
import re
from time import perf_counter_ns

os.environ["HAYSTACK_TELEMETRY_ENABLED"] = "false"
os.environ["HF_HUB_OFFLINE"] = "1"
for key in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ[key] = "1"

import faiss
from haystack import Document
from haystack.components.joiners import DocumentJoiner
from haystack.components.retrievers.in_memory import InMemoryBM25Retriever, InMemoryEmbeddingRetriever
from haystack.document_stores.in_memory import InMemoryDocumentStore
import numpy as np
from qdrant_client import QdrantClient, models


LANE, TOP = 20, 5
K1, B = 1.5, 0.75
WORDS = re.compile(r"[a-z0-9_]+|[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+")


def tokenize(text):
    for word in WORDS.findall(text.lower()):
        if word.isascii() or len(word) == 1:
            yield word
        else:
            for i in range(len(word) - 1):
                yield word[i:i + 2]


def matrix(rows):
    ids = [row["id"] for row in rows]
    if not rows or not all(isinstance(key, str) and key for key in ids) or len(set(ids)) != len(ids):
        raise ValueError("Expected nonempty rows with unique string IDs")
    vectors = np.asarray([row["vector"] for row in rows], dtype=np.float32, order="C")
    if vectors.ndim != 2 or not np.isfinite(vectors).all():
        raise ValueError("Expected finite fixed-size vectors")
    norms = np.linalg.norm(vectors, axis=1, keepdims=True)
    if not np.isfinite(norms).all() or not (norms > 0).all():
        raise ValueError("Expected finite nonzero norms")
    return vectors / norms


def faiss_index(docs, vectors):
    index = faiss.IndexFlatIP(vectors.shape[1])
    index.add(vectors)

    def search(_query, vector):
        _, indices = index.search(vector, TOP)
        return [docs[i]["id"] for i in indices[0] if i >= 0]

    return search


def haystack_index(docs, vectors):
    words = {doc["id"]: list(tokenize(doc["text"])) for doc in docs}
    store = InMemoryDocumentStore(
        bm25_algorithm="BM25Okapi", bm25_parameters={"k1": K1, "b": B},
        bm25_tokenization_regex=r"\S+", embedding_similarity_function="cosine",
        # In 2.18.0 a BM25 read through filter_documents can otherwise
        # clear the in-memory embeddings needed for the next dense search.
        return_embedding=True,
    )
    store.write_documents([
        Document(id=doc["id"], content=" ".join(words[doc["id"]]), embedding=vector)
        for doc, vector in zip(docs, vectors, strict=True)
    ])
    bm25 = InMemoryBM25Retriever(document_store=store, top_k=LANE, scale_score=False)
    dense = InMemoryEmbeddingRetriever(document_store=store, top_k=LANE)
    joiner = DocumentJoiner(join_mode="reciprocal_rank_fusion", top_k=TOP)

    def lexical(query):
        terms = dict.fromkeys(tokenize(query))
        if not terms:
            return []
        results = bm25.run(query=" ".join(terms))["documents"]
        # Haystack 2.18 BM25Okapi can pad its results with nonmatching
        # zero-score documents. Keep actual matches, including negative IDF.
        return [doc for doc in results if not terms.keys().isdisjoint(words[doc.id])]

    def search(query, vector):
        semantic = dense.run(query_embedding=vector)["documents"]
        if len(semantic) != min(LANE, len(docs)):
            raise ValueError("Incomplete Haystack embedding lane")
        result = joiner.run(documents=[semantic, lexical(query)])
        return [doc.id for doc in result["documents"]]

    return search, lambda query, _vector: [doc.id for doc in lexical(query)[:TOP]]


def qdrant_index(client, docs, vectors):
    collection = "comparison"
    client.create_collection(
        collection_name=collection,
        vectors_config={"dense": models.VectorParams(size=len(vectors[0]), distance=models.Distance.COSINE)},
        sparse_vectors_config={"bm25": models.SparseVectorParams()},
    )
    counts = [Counter(tokenize(doc["text"])) for doc in docs]
    df = Counter(term for row in counts for term in row)
    vocab = {term: i for i, term in enumerate(sorted(df))}
    average = sum(row.total() for row in counts) / len(docs)
    if not average:
        raise ValueError("No tokens in corpus")
    idf = {term: math.log1p((len(docs) - n + 0.5) / (n + 0.5)) for term, n in df.items()}

    def sparse(row):
        # One sparse dot product computes BM25 for a set of query terms.
        norm = K1 * (1 - B + B * row.total() / average)
        terms = sorted(row)
        return models.SparseVector(
            indices=[vocab[t] for t in terms],
            values=[idf[t] * row[t] * (K1 + 1) / (row[t] + norm) for t in terms],
        )

    client.upsert(collection_name=collection, points=[
        models.PointStruct(id=i, vector={"dense": vector, "bm25": sparse(counts[i])})
        for i, vector in enumerate(vectors)
    ])

    def search(query, vector):
        lanes = [models.Prefetch(query=vector, using="dense", limit=LANE)]
        indices = sorted({vocab[t] for t in tokenize(query) if t in vocab})
        if indices:
            terms = models.SparseVector(indices=indices, values=[1.0] * len(indices))
            lanes.append(models.Prefetch(query=terms, using="bm25", limit=LANE))
        result = client.query_points(
            collection_name=collection, prefetch=lanes,
            query=models.FusionQuery(fusion=models.Fusion.RRF), limit=TOP,
            with_payload=False, with_vectors=False,
        )
        return [docs[point.id]["id"] for point in result.points]

    return search


def compare(docs, queries):
    faiss.omp_set_num_threads(1)
    vectors, inputs = matrix(docs), matrix(queries)
    if vectors.shape[1] != inputs.shape[1]:
        raise ValueError("Document and query vector dimensions differ")
    ids = {doc["id"] for doc in docs}
    output = {
        "versions": {name: version(name) for name in ("faiss-cpu", "haystack-ai", "qdrant-client", "numpy")},
        "runs": {},
    }

    def run(name, search, items):
        results = []
        for row, vector in zip(queries, items, strict=True):
            start = perf_counter_ns()
            ranking = search(row["query"], vector)
            elapsed = (perf_counter_ns() - start) / 1e6
            if len(ranking) > TOP or len(set(ranking)) != len(ranking) or not ids.issuperset(ranking):
                raise ValueError(f"Invalid ranking from {name}")
            if name != "haystackBM25" and len(ranking) != min(len(docs), TOP):
                raise ValueError(f"Incomplete dense ranking from {name}")
            results.append({"id": row["id"], "ranking": ranking, "ms": elapsed})
        output["runs"][name] = results

    run("faiss", faiss_index(docs, vectors), (inputs[i:i+1] for i in range(len(queries))))
    docs_list, query_list = vectors.tolist(), inputs.tolist()
    hybrid, bm25 = haystack_index(docs, docs_list)
    run("haystack", hybrid, query_list)
    run("haystackBM25", bm25, query_list)
    client = QdrantClient(":memory:")
    try:
        run("qdrant", qdrant_index(client, docs, docs_list), query_list)
    finally:
        client.close()
    return output


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--depth", type=int, choices=(5, 16), default=5)
    args = parser.parse_args()
    if args.input.resolve() == args.output.resolve():
        parser.error("Choose distinct input and output files")
    TOP = args.depth
    raw = args.input.read_bytes()
    data = json.loads(raw.decode("utf-8-sig"))
    result = compare(data["documents"], data["queries"])
    result["vectorsSha256"] = hashlib.sha256(raw).hexdigest()
    args.output.write_text(json.dumps(result, ensure_ascii=False, allow_nan=False), encoding="utf-8")
