# Retrieval benchmark

The [v0.6.1 release comparison](./v0.6.1.md) measures visible evidence, token counts and unwanted automatic context against the v0.6.0 release package. The [archived adaptive retrieval experiments](https://github.com/Soren-ABT/dsh-knowledge/tree/v0.6.1/benchmarks/adaptive-retrieval) are available in the source repository.

The [semantic retrieval report](./semantic-retrieval/findings.md) separates
sealed synthetic questions, public retrieval datasets and native tool budgets.
It includes the [frozen protocol](./semantic-retrieval/protocol.md), corpus
digests, local model settings and complete attributed evidence counts.
The disclosed questions are now for regression use only.

For actual local ONNX inference, automatic evidence scoring and comparisons with Haystack, Qdrant and FAISS, follow the [semantic benchmark](./semantic/README.md).

For model-visible evidence, run `npm run benchmark:budget` after building the plugin.
The [budget benchmark](./evidence-budget/README.md) checks source attribution, automatic injection,
strict coverage and display budgets. [Results and design references](./evidence-budget/findings.md)
include optional local BPE counts. For ranking cost, run
`node --expose-gc scripts/benchmark-rank-efficiency.mjs --compare ../previous`.

This directory contains a deterministic, copyright-safe retrieval benchmark
for dsh-knowledge. It uses 24 synthetic documents and 41 questions split
between Chinese and English. The corpus deliberately includes similar topics,
distractors, title and heading clues, cross-base ambiguity, identifiers, dates,
thresholds, and operational facts.

Run `node scripts/benchmark-vector-memory.mjs` to check exact vector search on 10,000 and 100,000 synthetic chunks. A fresh process scores four 32-dimensional queries at top-K 8 per database. CI limits full row hydration to the union of the winners, incremental peak RSS to 128 MiB, and retained JavaScript heap to 24 MiB.

The retrieval-quality benchmark uses lexical-only mode. It mounts `KnowledgeService` directly,
needs no DSH server, API key, network request, embedding model, or OCR weights,
and evaluates primary-query search, multi-query RRF, and the actual exported
auto-retrieve background builder.

Both the in-memory store and a temporary SQLite chunk database run the same
suite. SQLite uses an in-process test double for the host's metadata service.
The top-level JSON describes memory and the `sqlite` property contains the
second run. Both runs must meet the original 41-question thresholds.

`robustness.json` rephrases the 21 Chinese questions and adds 12 unrelated
prompts and 4 prompts with misleading word or identifier overlap. The
`robustness` object reports **counts** of correct first and top-three hits,
complete answer sentences in the automatically supplied context, and the IDs
of misses and unwanted injections. The per-backend minimum counts are in
`baseline.json`. Any automatic injection on these 16 negatives fails the run.
The paraphrases were used during development. They measure regressions on
these examples and do not estimate accuracy on new documents or final chat
answers.

## Run

```bash
pnpm benchmark
pnpm benchmark:json
pnpm benchmark:update-baseline
```

Normal runs never modify tracked files. The update command refreshes only the
observed quality metrics in `baseline.json`; it preserves thresholds. Lowering
a threshold is a manual review decision and must be explained in the commit or
pull request.

## Schema v2 metrics

- Hit@1 and Hit@3: fraction of questions with an expected document at that
  depth.
- Recall@3: fraction of all expected documents recovered in the first three
  results.
- MRR: mean reciprocal rank of the first expected document.
- Context Recall: fraction of expected answer sentences present in retrieved
  chunk text or sibling context.
- Visible Evidence Recall: fraction present in the text that is actually made
  model-visible through the production `serializeContextWindow` and
  `renderKnowledgeSearchResult` exports. Missing either production helper is a
  benchmark failure; there is no structural or legacy rendering fallback.
- Context-window coverage: every hit in all 41 primary and multi-query cases
  must carry a `ContextWindow` (`1.0` is a hard minimum).
- Bridge Success@1: a dedicated real three-chunk fixture retrieves a locator
  anchor whose canonical text intentionally does **not** contain the answer.
  The answer must be present in both the search hit's `ContextWindow` and a
  separate `service.getDocumentContext(anchorChunkId)` continuation, and must
  survive the production renderer. This is not an alias for ordinary
  ground-truth recall.
- Long-anchor tail visibility: a single canonical anchor larger than 768
  tokens places the answer at its tail. The query-centred `ContextWindow` and
  the final production renderer must expose that answer without exceeding the
  per-hit budget.
- Auto-retrieve injection rate and Visible Evidence Recall: evaluate the real
  `buildAutoRetrieveMessage` output with isolated agent identities, including
  its relevance gates and final clipping/composition.
- Structural and final-renderer ordering errors must both be zero. Each
  model-visible hit is capped at 768 estimated tokens and the entire explicit
  search rendering at 8192; the auto-preview cap remains 640. All budget
  overruns are hard failures.
- Duplicate-token ratio is informational and counts token occurrences as a
  multiset, including repeated occurrences inside the same hit; it does not
  collapse a hit to a set before measuring duplication. Average visible tokens
  remains informational.
- p50/p95 elapsed time and process RSS: informational only, because shared CI
  hosts do not provide stable performance isolation.

Quality minima and correctness maxima are enforced against the schema-v2
`baseline.json`. A failure prints the question ID, expected source, and
observed top documents/background status. The committed observations describe
the current implementation but are not performance promises for a user's
corpus or hardware. Native DSH agent-loop tool-call counts are intentionally
outside this deterministic service harness and belong in trajectory tests.

For real private corpora and configured embedding/rerank providers, use the
separate `scripts/eval-retrieval.mjs` and `scripts/eval-rag.mjs` tools against a
running DSH instance.

## Performance and resource checks

See [0.6.0 measurements and limitations](./v0.6.0.md). Keep the workload and configuration identical when comparing revisions.

Run these commands from an installed source checkout after `node build.mjs`. They use disposable stores or in-process fixtures. Timing and memory depend on hardware, runtime and allocator state. Compare successive revisions on the same machine with no competing benchmarks.

| Command | Checks |
| --- | --- |
| `node scripts/benchmark-lexical-scale.mjs --rows 100000 --rounds 25 --compare ../previous-checkout` | Alternate versions on the same indexed SQLite corpus. Check complete ordered result digests for Han pairs, document filters, common terms and single characters. Report cold worker startup separately from warm timings and the P95 of each query's maximum host heartbeat gap. |
| `node scripts/benchmark-panel-refresh.mjs 10000` | Read a real loopback HTTP inventory, validate 25 unchanged reads and require full responses after metadata and SQL edits. For an older checkout copy the script there and add `--observe`. |
| `node scripts/benchmark-vector-scope.mjs /path/to/fixture --compare ../previous-checkout` | Use a closed fixture from the scale script with `--check --keep`. Verify complete ID, score and scoped count digests for small and large exclusions and mixed dimensions. |
| `node --expose-gc scripts/benchmark-service.mjs --check` | 10,000 synthetic documents in 25 libraries, real plugin and SQLite, simulated DomainKV snapshots. Once warm, listing, statistics, duplicate rejection and insertions must avoid global document enumeration. |
| `node --expose-gc scripts/benchmark-service.mjs --populated --check` | Put 100,000 chunks in one 10,000-document library. Check directory, statistics and document writes after warm-up. |
| `node scripts/benchmark-context.mjs --compare ../previous-checkout` | Compare the compiled token estimator, context windows and repeated text handling. Check SHA-256 output equality. Omit the flag for only the current build. |
| `node --expose-gc scripts/benchmark-panel.mjs --bundle` | Mount the production plugin in jsdom. Navigate to the end of a 3,000-document catalog and check row count, DOM size and chunk requests. Use `--poll` separately for hidden and idle activity. |
| `node scripts/benchmark-vector-memory.mjs` | Enforce bounded hydration and memory on synthetic vector corpora. |
| `node scripts/benchmark-vector-scale.mjs --rows 10000 --dimensions 64 --queries 6 --check` | Compare every top-ten ID in order with an exact scan and verify cosine scores, edits, deletes and document filters. |
| `node scripts/benchmark-zh-evidence.mjs pilot --check` | Check [visible Chinese source passages](./zh-evidence/README.md) and automatic context on small and distractor-heavy collections. |
| `node scripts/benchmark-vector-profile.mjs --compare ../previous-checkout` | Profile 512- and 1,024-dimensional exact ranking. Compare total, IDs, order and score digest with the same inputs. Omit the flag for a single checkout. |

The UI fixture prebuilds the inventory. Live heap deltas exclude source data, browser layout, network and JSON parsing. For transfer sizes, set `DSH_HTTP_BENCHMARK=1` and run `pnpm exec vitest run tests/http-transport.spec.ts --reporter=verbose`. The test compares compressed and uncompressed response bodies over a loopback HTTP server.

### Vector scale

Use a machine with several GiB of free temporary storage. The file-backed fixture mixes clustered, diffuse and near-duplicate queries. Query counts must be multiples of three. The phases run in separate Node processes. The operating system page cache is shared. Measurements exclude embedding generation and reranking models.

```sh
node scripts/benchmark-vector-scale.mjs --rows 1000000 --dimensions 128 --queries 36 --check
node scripts/benchmark-vector-scale.mjs --rows 200000 --duplicate-groups 1 --check
```

The second run stresses fallback with an unusually dense group. Inspect fallback counts alongside latency and memory. Recall here measures agreement with the exact scan, independent of human judgments. Use `--keep` to retain the temporary database, queries and individual phase outputs. Replace `--check` with `--exact-only` to run just the direct scan on a fresh database.

## External retrieval protocols

These optional evaluations run the SQLite lexical candidate lane against one chunk per corpus record. They measure the top ten document IDs among 40 retrieved candidates. Embeddings, LLMs, agent prompts, chunk splitting and rerankers are excluded. The scripts verify local checksums, use fresh databases and report explicit index warm-up separately. SQLite page counts exclude WAL and temporary files. No datasets or weights ship with the plugin.

### English

Download the [official BEIR SciFact archive](https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip). See the [BEIR project](https://github.com/beir-cellar/beir) for the dataset description. Keep the original ZIP. Use the 809 training queries for development and the 300 test queries for evaluation on 5,183 abstracts.

```sh
node scripts/benchmark-beir.mjs /data/scifact.zip train
node scripts/benchmark-beir.mjs /data/scifact.zip test
```

The additional control is SQLite FTS5 BM25 on concatenated title and body, with Porter stemming and OR terms. Its tokenization and ranking differ from Lucene and official submitted systems.

### Chinese

Use [C-MTEB EcomRetrieval](https://huggingface.co/datasets/C-MTEB/EcomRetrieval) and [the corresponding judgments](https://huggingface.co/datasets/C-MTEB/EcomRetrieval-qrels). In an independent data directory, save the original files with the listed names. Install the external Parquet reader in that directory only, for example `npm install --prefix /data/ecom --ignore-scripts --no-audit hyparquet@1.35.1`.

| Local file | Original input |
| --- | --- |
| `corpus.parquet` | [100,902 passages](https://huggingface.co/datasets/C-MTEB/EcomRetrieval/resolve/687de13dc7294d6fd9be10c6945f9e8fec8166b9/data/corpus-00000-of-00001-7f0e87850b5c9454.parquet) |
| `queries.parquet` | [1,000 queries](https://huggingface.co/datasets/C-MTEB/EcomRetrieval/resolve/687de13dc7294d6fd9be10c6945f9e8fec8166b9/data/queries-00000-of-00001-46d6d2b2f0ad8826.parquet) |
| `qrels.parquet` | [Public development labels](https://huggingface.co/datasets/C-MTEB/EcomRetrieval-qrels/resolve/39c90699b034ec22ac45b3abf5b0bbb5ffd421f9/data/dev-00000-of-00001-42566aaf5580f662.parquet) |

```sh
node scripts/benchmark-ecom.mjs /data/ecom pilot
node scripts/benchmark-ecom.mjs /data/ecom evaluation
```

Both subsets come from the published development set. The pilot selects zero-based judgment rows divisible by five, leaving 800 for the evaluation subset. This local protocol differs from a complete benchmark submission. All runs retain the full corpus. Each query has one positive passage, making Recall@10 equal to the fraction with a correct top-ten result.

The general runner also supports the following development sets. Place `hyparquet@1.35.1` in the independent data directory as above. Prefix each original corpus and query filename with the dataset name and a hyphen. Prefix label filenames with the dataset name and `-qrels-`, for example `MedicalRetrieval-qrels-dev-00000-of-00001-e80499fb7880bec9.parquet`. The runner checks SHA-256 hashes before reading.

| Dataset | Passages | Queries | Inputs |
| --- | ---: | ---: | --- |
| MedicalRetrieval | 100,999 | 1,000 | [Corpus and queries](https://huggingface.co/datasets/C-MTEB/MedicalRetrieval/tree/2039188fb5800a9803ba5048df7b76e6fb151fc6/data), [labels](https://huggingface.co/datasets/C-MTEB/MedicalRetrieval-qrels/tree/37b8efec53c54c3d9c6af212f6710b62ccdf895c/data) |
| T2Retrieval | 118,605 | 22,812 | [Corpus and queries](https://huggingface.co/datasets/C-MTEB/T2Retrieval/tree/8731a845f1bf500a4f111cf1070785c793d10e64/data), [labels](https://huggingface.co/datasets/C-MTEB/T2Retrieval-qrels/tree/1c83b8d1544e529875e3f6930f3a1fcf749a8e97/data) |

```sh
node scripts/benchmark-cmteb.mjs /data/zh evaluation MedicalRetrieval --per-query
node scripts/benchmark-cmteb.mjs /data/zh evaluation T2Retrieval --per-query
node scripts/benchmark-cmteb.mjs /data/zh all T2Retrieval --per-query
```

Group all relevant passages by query before splitting. MedicalRetrieval uses first-seen query order. T2Retrieval uses the first 1,000 query IDs sorted by the SHA-256 digest of `T2Retrieval/<id>`. Use every fifth query starting at index zero for `pilot` and the other 800 for `evaluation`. The `all` split includes the pilot and every other labeled query. For T2, a query can have multiple relevant passages, so a hit can give partial recall.

For a paired comparison, append `--per-query` after the split name in each invocation and save standard output as JSON. Run `node scripts/compare-retrieval.mjs before.json after.json`. It checks the ordered query IDs, then resamples matched query pairs 10,000 times with a fixed seed. The percentile intervals describe variation across the sampled questions. They do not account for similarities between queries, dataset selection, later fixes or future workloads.

## Local Chinese models

`node scripts/benchmark-local-zh.mjs /path/to/local-models` copies the four required assets for each of `Xenova/bge-small-zh-v1.5` and `Xenova/bge-reranker-base` into a temporary home. Prepare `config.json`, `tokenizer.json`, `tokenizer_config.json` and `onnx/model_quantized.onnx` in each model directory. This optional check runs CPU inference and needs extra disk space for temporary copies.

The script tests lexical, vector, hybrid and hybrid plus local reranking on 21 Chinese paraphrases and 16 negative prompts. Explicit retrieval uses a zero threshold, so receiving candidates for a negative query is expected. The separate automatic check counts visible evidence and false injections using the actual message builder. Local reranking is deliberately skipped on this automatic path. Treat the results as development evidence for these fixtures.
