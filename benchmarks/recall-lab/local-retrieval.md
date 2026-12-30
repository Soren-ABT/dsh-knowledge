# Local retrieval options

The switches below are request options. The model paths belong to the host process. No package install or normal query should fetch a model. The graph route runs locally and the hybrid route uses the embedding provider already selected by the host. A remote embedding provider will receive the query. Generation and remote evidence verification are separate features.

## Retrieve English sources

Run a grouped lexical search in one selected library. The following request does not need an embedding provider.

```json
{"query":"Which lake feeds the river that runs through the capital?","mode":"lexical","adaptive":true,"multiHop":true,"groupByDocument":true,"topK":5}
```

The ordinary follow-up path can search for local lexical links. The optional document-pair ranker orders up to 16 candidate documents. The graph ranker can also explore titles and bodies across the library and order an initial pool of up to 32 sources. It can find a source outside the first lexical result. It does not turn a title mention into a verified citation.

Graph ranking requires all of the following.

- One allowed library with 8 to 16,384 current documents, one chunk per document and at most 14 million characters. Larger banks of more than 24 documents require a versioned retrieval lane. Title and current-content checks also apply.
- One lexical query with at least four English word matches, at most 512 characters and an interrogative or supported request form. No strict identifier, Han text, backtick, explicit filter, additional query variant, configured reranker, active embedding, deadline or warm-model restriction.
- Both `adaptive` and `multiHop`, document grouping and `topK` from 2 to 16. Enough valid connected sources must survive permission and revision checks. Leave the request filter absent, including for an unrestricted search.

On a graph result check `graphRanked` and `scoreKind` equal to `graph_fusion`. On a pair-only result check `pairRanked`. A permitted fallback may return neither. Inspect the result order directly. Ranking margins on different routes have different scales.

### Optional neural pack

Configure the host **before startup**. Use an absolute directory with a matching local tokenizer and weights. This profile is for the separately prepared research pack. Supplying arbitrary ONNX files or source checkpoints cannot enable it.

```powershell
$pack = (Resolve-Path -LiteralPath './graph-pack').Path
$env:DSH_KNOWLEDGE_GRAPH_DIR = $pack
$env:DSH_KNOWLEDGE_GRAPH_MODE = 'contextual'
$env:DSH_KNOWLEDGE_GRAPH_DEVICE = 'cpu'
```

Windows hosts with DirectML support in the local ONNX Runtime can select `dml` instead of `cpu`. The contextual mode uses the following file set. SHA-256 checks cover the bytes passed into inference. The default `reader` mode uses a tokenizer, passage scorer and reader only. It also accepts a complete legacy pair. Do not mix versions.

| Path under the pack directory | Bytes | SHA-256 for the contextual pack |
|---|---:|---|
| `tokenizer.json` | 711396 | `d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66` |
| `tokenizer_config.json` | 1330 | `a5c2e5a7b1a29a0702cd28c08a399b5ecc110c263009d17f7e3b415f25905fd8` |
| `onnx/ranker.onnx` | 90983113 | `00507291c12a1d176f19704667320b321a949503a38cace851064c5a233bc2b2` |
| `onnx/reader.onnx` | 133085247 | `1a97837f3ccf78a7fd9ef71fa30c33cc51191498de8073878cf7d28801f73b39` |
| `onnx/retriever.onnx` | 133083384 | `c5e8f2987562ec8474683ba7a4b5beb714f1568e1477966bbc57112c419b0032` |

The full pack takes about 341 MiB on disk. Startup memory is higher. The contextual route embeds the library during the first eligible request. This can take tens of seconds. Repeated queries and unchanged batches can be reused within the same valid snapshot. Do not set a deadline if you intend to exercise this route. An interrupt remains valid while the session is loading.

Verify `graphReader === true` and `graphContextual === true` on a successful contextual query. If the pack cannot load, the request can still return graph-ranked results. Inspect the flags before interpreting latency or comparing ranks. Removing all three variables and restarting the host disables neural graph inference and leaves the built-in ranking available. Omitting `adaptive` on subsequent requests disables the additional fusion and graph selection.

## Use hybrid retrieval

```json
{"query":"设备的保修期限和换货条件是什么？","mode":"hybrid","adaptive":true,"topK":5}
```

Adaptive fusion uses one query embedding and a bounded union of 40 candidates per lane. The general model needs at least 40 compatible dense hits and 10 lexical hits. Explicit identifiers, quotations, comparisons and shallow lists may keep the original order. The full-width `IEITYuan/Yuan-embedding-2.0-zh` encoder has a separate path at 1,792 dimensions. It uses nested prefix similarities when the two lanes agree, adjusts for generic neighbors, and can fall back to a dense score plus the existing fusion vote with as few as one lexical hit. Prefix scoring does not change stored embeddings.

For Chinese queries with protected literal text, the separate path checks the displayed prefix against the previous ranking after lexical promotion. It declines a reorder if any previously covered recognized key or quoted phrase would first appear later within the checked top 50. Grouping, explicit weights, MMR, rerankers and other incompatible settings can keep the old path. A protected phrase absent from the candidate set cannot be recovered by this check. No claim about general factual correctness follows from this rule.

Check `scoreKind === 'adaptive_fusion'`. The original similarity and lexical fields remain separate. This score expresses rank, and must not be used as a probability of correctness.

## Screen weak evidence

Set `requireEvidence` on the request to enable evidence screening. A host can separately provide `DSH_KNOWLEDGE_QA_DIR` for a compatible local extractive reader. `DSH_KNOWLEDGE_QA_RERANK_DIR` configures its optional local scoring companion. These are separate model directories. Short fact requests can be screened, whereas multi-source reasoning, comparisons and unsupported formats can skip the reader. Check `evidenceReader` to confirm that it ran. A `candidate` is still a candidate. Treat `insufficient` and `unavailable` as limits of the current result. Neither rules out relevant material elsewhere in a library.

## Evaluation boundary

The models were developed using public English question-answering and retrieval material. Development documents can also occur in the training data. A fixed shortlist, a full-library search, a paired retrieval test, an extractive answerability check and a generated-answer test measure different things. Report the eligible and fallback requests together. Scores on a curated single-passage library do not establish a guarantee for chunked personal documents.
