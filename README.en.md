<div align="center">

# dsh-knowledge

**Search your documents in DeepSeek Harness and follow citations back to the source.**

[![Release](https://img.shields.io/github/v/release/Soren-ABT/dsh-knowledge?color=176858&label=release&logo=github)](https://github.com/Soren-ABT/dsh-knowledge/releases/latest)
[![npm version](https://img.shields.io/npm/v/dsh-knowledge?color=ba4a3a&logo=npm)](https://www.npmjs.com/package/dsh-knowledge)
[![npm monthly downloads](https://img.shields.io/npm/dm/dsh-knowledge?color=ba4a3a&label=downloads&logo=npm)](https://www.npmjs.com/package/dsh-knowledge)
[![CI](https://github.com/Soren-ABT/dsh-knowledge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Soren-ABT/dsh-knowledge/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-AGPL--3.0-48576a)](./LICENSE)

[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com/)
[![DSH CLI · Node.js 24.22.3 to 24.x or 26.13.1+](https://img.shields.io/badge/Node.js-24.22.3%20to%2024.x%20%7C%2026.13.1%2B-39734b?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript 5.9](https://img.shields.io/badge/TypeScript-5.9-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![SQLite FTS5](https://img.shields.io/badge/SQLite-FTS5-17658a?logo=sqlite&logoColor=white)](https://www.sqlite.org/fts5.html)

[简体中文](./README.md) · **English** · [Install](#install-and-try-it) · [Benchmarks](#benchmarks) · [Release notes](./docs/releases/v0.6.4.md)

Connect local folders, web pages and notes to [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Start with local SQLite search without an API key. [Download embeddings, rerankers or tokenizers directly from Hugging Face](./docs/local-models.md#english-quick-start) and use them offline on the DSH host. Ollama and OpenAI-compatible endpoints remain optional per library.

<img width="1000" alt="Document management and preview in the DSH knowledge panel" src="https://github.com/user-attachments/assets/8fab3aed-709e-4a59-87fa-c1a52c29c11e" />

</div>

> **[0.6.4 stable](https://github.com/Soren-ABT/dsh-knowledge/releases/tag/v0.6.4)** lets you select a passage and add it to your draft with **Ask about selection**. After sending, open related sources from the reply. [Upgrade notes](./docs/releases/v0.6.4.md)

---

> Compare the two editions of our purchasing manual. Which one changed the approval limit? Quote both clauses and their exceptions.

- **Keep sources current.** Sync directories and refresh pages in place. If an update fails, the previous document stays searchable.
- **Find the passage.** Combine keyword, identifier and vector search across Chinese and English text. Use local OCR for scans or [MinerU](./docs/mineru-self-hosted.md) for complex tables and equations.
- **Choose the scope.** Select libraries for the conversation. Fifteen tools let agents search, read on, check sources and manage documents.

### Check sources below a reply

**Matching quotations** opens the sentence in context when a quotation can be matched literally to a unique passage in the turn. Up to three matches are shown. Bare ranks, paraphrases and ambiguous quotations get no automatic link. Check that the passage applies to the right subject and circumstances.

On new turns, **Retrieved this turn** lists passages returned by knowledge search. These may include counterexamples or older versions. Select a document to inspect the highlighted passage. **Back to reply** restores the original control. A narrow window uses a dismissible reader. Turns saved without locators are left alone. Disabling `autoRetrieveCitation` hides automatic background sources while keeping explicit tool results available.

PDF previews need a versioned, retained copy and source digest. The reader checks the actual bytes before rendering one page on demand, up to 24 MiB per file. When no page was recorded, the reader looks for a unique full passage in documents of up to 24 pages. Repeated sentences, short passages and scans can require manual navigation. Run a new search after changing a source. Opening the reader makes no extra model call.

## v0.6.4 highlights

- **Ask about a passage.** Switch document tabs, read continuously, find text or inspect a PDF page. Adding a selection keeps your existing draft. You decide when to send it.
- **Find related documents.** With automatic retrieval enabled, the plugin can look up identifiers or names in your selection. Cross-language searches may miss files, and small models may use an old value for a pending decision. Check the sources in the reply.
- **Read long tables.** XLSX imports retain sheet names and include recognizable headers and units alongside rows in long tables. Name the sheet in your question if several tabs use the same identifier.
- **Upgrade.** This version targets DSH `0.4.0-rc.2`. Keep your profile and `DSH_HOME` to reuse SQLite indexes from 0.6.3. Reparse existing workbooks to pick up the new header information.

### Search and reading options

- **Set a search budget.** Use `maxTokens` with `knowledge_search` to prioritize relevant passages and citations. Request `fullContext: true` or follow a citation for more context.
- **Follow references.** Try adaptive hybrid ranking, local reference tracking or weak-evidence screening in the recall panel. Large libraries can use the compact vector cache.
- **Browse large directories.** Filter by title, file name or URL, expand source details and resize the panels.

[Evidence verification](./docs/architecture.md#opt-in-evidence-verification) is off by default. Enabling it sends the current question and candidate passages from approved libraries to a configured provider and may incur charges. Optional [Rust vector acceleration](./docs/architecture.md#adaptive-ranking-and-native-vectors) requires a local build.

## Benchmarks

The table records the 0.6.1 gains over 0.6.0. With identical fixture document IDs, versions 0.6.1 and 0.6.2 produced matching search results, visible citations and token counts on all 103 questions. [Upgrade checks](./docs/releases/v0.6.2.md)

| Four synthetic regression suites | 0.6.0 | 0.6.1 |
| --- | ---: | ---: |
| Complete manual evidence | 73/74 | **74/74** |
| Visible search text recounted by the same BPE tokenizer | 106,852 tokens | **43,868 tokens** |
| Complete automatic evidence | 62/74 | **69/74** |
| Automatic injections on missing answers | 18/29 | **2/29** |

Token totals cover visible search text for the 74 answerable questions. The suites also include 29 unanswerable questions. Default budgets use estimates. A matching local tokenizer enforces tighter limits and can reduce coverage. The test did not measure final answer accuracy or API costs. [Methods, trade-offs and reproduction](./benchmarks/v0.6.1.md)

<details>
<summary>Historical comparison of 0.6.0 and Beta.2 on speed, memory and Chinese retrieval</summary>

| Same machine | 0.6.0-beta.2 | 0.6.0 stable | vs Beta.2 |
| --- | ---: | ---: | ---: |
| 1M vectors · default exact P50 | 2268.2 ms | **958.4 ms** | 2.37× |
| 1M vectors · exact peak RSS | 173.2 MiB | **61.3 MiB** | −64.6% |
| 1M vectors · optional INT8 P50 | 2268.2 ms (exact) | **192.1 ms** | 11.81× |
| 10K documents · first folder read | 115.95 ms | **78.86 ms** | −32.0% |
| 10K documents · warm folder P50 | 152.729 ms | **1.037 ms** | 147.28× |
| Insert one short text · P50 | 24.061 ms | **0.732 ms** | 32.87× |
| Compose 64 context windows · P50 | 18.614 ms | **4.262 ms** | 4.37× |
| Client script · before gzip | 424.7 KiB | **275.7 KiB** | −35.1% |
| Chinese retrieval · nDCG@10 | 0.45322 | **0.65403** | +0.20081 |

Windows x64 · Ryzen 9 8945HX · Node.js 24.16. The folder test used 100K chunks and simulated metadata. Caching retained about 0.69 MiB of JS heap. On 128-dimensional vectors all 36 warm queries matched at every top-ten position. INT8 used about 130 MiB extra disk.

Across 22,812 T2Retrieval development queries, lexical P50 rose from 13.01 to 16.07 ms. The median first exact vector query rose from 1.81 to 2.09 seconds. Vector timings above are warm and exclude inference. [First query, P95, trade-offs and reproduction](./benchmarks/v0.6.0.md)

</details>

## Install and try it

Use DSH `0.4.0-rc.2` and Node.js `^24.22.3 || >=26.13.1`. Start the target profile once, then quit DSH. Merge these entries into its `pnpm-workspace.yaml`. The `web` profile defaults to `~/.dsh/profiles/web/pnpm-workspace.yaml`. If you set `DSH_HOME`, use that path in place of `~/.dsh`.

```yaml
allowBuilds:
  esbuild: true
  onnxruntime-node: true
  protobufjs: true
  sharp: true
  tesseract.js: false
```

Choose one installation method and replace `web` with your profile. Back up your libraries before upgrading. To install from GitHub, download the [0.6.4 package](https://github.com/Soren-ABT/dsh-knowledge/releases/download/v0.6.4/dsh-knowledge-0.6.4.tgz) and [SHA-256 checksum](https://github.com/Soren-ABT/dsh-knowledge/releases/download/v0.6.4/dsh-knowledge-0.6.4.tgz.sha256). Verify the checksum and run this command in the download directory.

```sh
dsh plugin --profile web add ./dsh-knowledge-0.6.4.tgz
```

If your npm registry offers 0.6.4, you can install the pinned version directly.

```sh
dsh plugin --profile web add dsh-knowledge@0.6.4
```

Restart the DSH web service and refresh the page after installation.

1. Open **Knowledge** at the bottom of the sidebar. Create a base and import a document you know. Supported formats include PDF, Word, PowerPoint, Excel, EPUB, Markdown, HTML, CSV, JSON, and plain text.
2. Enter a phrase from the document in **Recall Test**. Inspect the matching passage and its neighbors. Keyword search works immediately.
3. Enable the base and ask a question that calls for a source, such as “What is the return period in the manual? Cite the clause and check the exceptions that follow.”

In the document list, **Select all** selects only the entries shown in the current folder. Check the confirmation carefully before deleting a folder, as deletion includes its subfolders and files. Press Esc to dismiss the current menu or dialog. Press Esc in the main Knowledge panel to return to DSH.

<details>
<summary>Linking a local plugin (#104)</summary>

Run `dsh plugin --profile <profile> add link:/path/to/dsh-knowledge` with the path to the root of the built plugin. Restart DSH and refresh the page.

The linked directory must contain `lib/` and resolve the plugin’s runtime dependencies. The peers `@deepseek-ai/cordis`, `@deepseek-ai/dsh-storage-domain`, `@deepseek-ai/dsh-tools`, and `zod` are optional at install time and supplied by DSH at runtime. Developers can run `npm run smoke:linked` in the plugin project to check linked loading. See [#104](https://github.com/Soren-ABT/dsh-knowledge/issues/104).

</details>

## Retrieval and model settings

In **Settings → Local Models**, try a built-in model or enter a trusted repository ID such as `Xenova/all-MiniLM-L6-v2`. Embeddings and rerankers need compatible q8 ONNX exports. After validation, select them in the library settings. The standalone tokenizer downloads two JSON files and offers a token preview. Rebuild an existing vector library as a copy when switching models. [Compatibility, offline use and migration](./docs/local-models.md#english-quick-start)

| Setup | Configuration |
| --- | --- |
| Work offline | Use the default keyword search. For semantic search, reranking, or OCR, download the corresponding models in **Local Models** once and run them on your machine. |
| Use an inference service | Embeddings support OpenAI-compatible endpoints and Ollama. Reranking can use a compatible remote rerank endpoint. An optional vision model can caption images or tables. The processing steps you enable determine what is sent to a remote service. |
| Tune individual projects | Set global defaults, then override chunking, retrieval mode, models, or automatic retrieval weight per base. Rebuild a base’s index after switching embedding models. |

The query “发票审批” can match “财务收到发票后交经理审批” even with other words in between. Short Chinese keyword searches such as “发票 审批” retrieve chunks containing either term and rank distinct-term coverage first. Multiple query variants share one SQLite vector scan.

Include complete model numbers, API paths or configuration keys when looking them up. Chinese comparison questions can name up to three subjects explicitly. The search tries to cover each subject and centers long excerpts near matching text. Automatic context can include related material that omits the requested detail. Check the original source before relying on specific values. [Chinese evidence checks](./benchmarks/zh-evidence/README.md)

<details>
<summary>Large libraries, model settings and invocation scope</summary>

Once a file-backed database reaches 4,096 chunks, the plugin starts a read-only worker on demand for lexical search. Two-character Chinese searches such as “报销” use the Chinese index to find candidates and check the original text. The first search can take longer while the worker starts or the reader scans the library. Index building runs in the background.

For repeated queries, choose **Global defaults → Retrieval and context → Vector index → Exact search with compact memory cache**. The first query builds the cache. Matrices use up to 256 MiB and expire after about a minute idle. The cache rescores candidates using original vectors and can fall back to a full scan. No Rust installation is required.

For large libraries with vector search enabled, choose **Global defaults → Retrieval and context → Vector index → INT8 shortlist with full precision rescoring**. Exact scanning remains the default. The first eligible search starts a background build for all libraries. Allow about D + 7 additional bytes per D-dimensional vector plus SQLite overhead. Small exclusion lists can reuse the index and rescan affected pages at full precision. Explicit inclusion lists, large exclusions, unfinished builds and uncertain rankings trigger exact scans. Highly repetitive collections may be slower. Switching back clears the derived index and keeps the original vectors. SQLite may reuse freed pages without shrinking the file.

Select **Force an exact scan for this search** in the search panel or pass `exactVector: true` to `knowledge_search` or `POST /knowledge/search` for a one-off comparison. [Vector benchmarks](./benchmarks/README.md#performance-and-resource-checks)

Chats can use all bases, a fixed selection, or none. Selecting All includes future bases. Selecting bases individually keeps the saved list fixed. The embedding and image-caption pickers each fetch Ollama models only when their own provider is Ollama.

**Allow reranking for this base** is on by default. A blank reranker model inherits the global model. Clear the checkbox (`rerankEnabled: false` in the base configuration) to turn off reranking for just this base and keep its saved model.

Multi-base search shares a query vector only when the embedding provider, model, endpoint and key agree across bases. Otherwise it falls back to keyword search. Reranking also checks the selected bases' settings before sending excerpts to a service.

</details>

<details>
<summary>Import progress, interrupted indexing and replacement</summary>

With **URL auto-refresh** enabled, the first interval starts when the page is fetched. Renaming the page or reindexing its saved text keeps that first check on schedule. Thanks to [InfiniteScope for the fix in #129](https://github.com/Soren-ABT/dsh-knowledge/pull/129).

A file upload returns `indexingStatus: "queued"` and the document `id`. Poll `GET /knowledge/documents/:id` for a durable error and `embeddingProgress` with completed and total chunks if embedding stops. The complete text remains searchable. SQLite keeps the finished vector batches in staging. Reindexing reuses matching model and text hashes and publishes the complete vector index atomically.

When replacing a same-name file (`conflict: "replace"`), the previous version stays searchable until the new index is published. If parsing or embedding the replacement fails, the previous source file and index remain in place.

</details>

## What agents can do

`knowledge_search` accepts `baseId` or `baseIds`. For example, get the IDs from `knowledge_list_bases` and search just the manuals and policies, excluding documents with “contents” in the title.

```json
{"query":"return period","baseIds":["<manuals ID>","<policies ID>"],"titleExcludes":["contents"],"groupByDocument":true}
```

The optional `groupByDocument` parameter for `knowledge_search` and `POST /knowledge/search` defaults to `false`, allowing several chunks from one document. Set it to `true` or check **Group by document** in **Recall Test** to keep the first hit per document in the final ranking before applying `topK`. The candidate pool is bounded, so you may receive fewer than `topK` documents.

Omitting the base arguments searches the enabled scope. Passing `baseIds: []` returns no hits. DSH asks for confirmation before permanent deletion.

### Control the evidence shown to the model

For a specific fact, start with a small display budget. The native `knowledge_search` tool can combine alternative phrasings before selecting passages.

```json
{"query":"Who pays for shipping during a warranty repair?","extraQueries":["return freight charges"],"maxTokens":640}
```

Search accepts an integer `maxTokens` from 128 to 8192, including citations and reading instructions. The default ceiling is 8192. For local counting, set the host environment variable `DSH_KNOWLEDGE_TOKENIZER_DIR` to the trusted absolute path on a tokenizer card in **Local Models**, or a directory containing the model's `tokenizer.json` and `tokenizer_config.json`. Restart the host. Search, anchored context, evidence blocks and automatic background messages then check the entire visible string. Chat framing, tool schemas and structured data are separate. Unset uses estimates. An invalid configuration raises an error.

Choose **Follow references** in the recall panel to search linked material. The adaptive ranking control sets `adaptive: true`. To request a transformed query embedding explicitly, use `semantic: true` with the search tool or HTTP API.

```json
{"query":"Which shipping policy does the repair guide reference and who pays the carrier?","mode":"hybrid","semantic":true,"multiHop":true,"groupByDocument":true,"topK":5}
```

`semantic` preserves the lexical query, adapts embedding inputs to the configured model and selects sentences when a local encoder is warm. It requires working embeddings. `multiHop` follows up to two links in the same library via local lexical searches. It expands a nonzero neighbour radius to at least three within the internal window budget. Each second-pass hit records the parent chunk and score type in `hop`.

`adaptive: true` overrides `semantic`. It keeps the original query vector and can reorder hybrid candidates locally. Leave both flags off to preserve ordinary hybrid order. Long excerpts can use at most one additional warm local batch for focus.

Adaptive fusion uses up to 40 results from each lane in one query. The general route requires at least 40 dense and 10 lexical matches with compatible embeddings. The 1,792-dimensional `IEITYuan/Yuan-embedding-2.0-zh` route can also use a shorter lexical list. For protected Chinese literals it checks each recognized identifier or phrase against its earliest previously displayed occurrence within the first 50 results. Non-neutral weights, MMR and configured rerankers retain their usual behavior. `scoreKind: "adaptive_fusion"` describes relative order. Original similarities and lexical scores remain available.

Grouped English lexical questions within one library can use local joint ranking when `adaptive` and `multiHop` are enabled and the reranker is off. `pairRanked` identifies the document-pair route. `graphRanked` with `scoreKind: "graph_fusion"` identifies additional title and body evidence. The graph route requires 8 to 16,384 single-chunk documents totaling at most 14 million characters, a page size from 2 to 16 and no explicit filter or deadline. The optional contextual model has separate runtime files and can fall back to the built-in ranker. See [eligibility, model hashes and status flags](./benchmarks/recall-lab/local-retrieval.md).

```json
{"query":"Which lake feeds the river that runs through the capital?","mode":"lexical","adaptive":true,"multiHop":true,"groupByDocument":true,"topK":5}
```

Hybrid requests can also follow local lexical links.

```json
{"query":"Which shipping policy does the repair guide reference and who pays the carrier?","mode":"hybrid","adaptive":true,"multiHop":true,"groupByDocument":true,"topK":5,"maxTokens":256}
```

Set `requireEvidence: true` to screen weak evidence. This can miss indirect answers. The result reports `evidenceStatus` as `candidate`, `insufficient` or `unavailable`. Empty results cannot establish that the library lacks the answer. These switches are off by default. See [evaluation and local model setup](https://github.com/Soren-ABT/dsh-knowledge/blob/v0.6.1/benchmarks/adaptive-retrieval/findings.md).

`maxTokens` and `fullContext` apply to native tool text. Pass `fullContext: true` to show ranked windows as space permits, or use `knowledge_get_document` with the source’s `documentId` and `anchorChunkId`. Follow `offset` to page through long library or document lists. [Budget results](./benchmarks/evidence-budget/findings.md) · [Sealed and public evaluations](./benchmarks/semantic-retrieval/findings.md)

<details>
<summary>Browse all 15 model tools by task</summary>

| Task | Tools |
| --- | --- |
| Browse bases, documents, and statistics | `knowledge_list_bases`, `knowledge_list_documents`, `knowledge_stats` |
| Search, read on, and inspect evidence | `knowledge_search`, `knowledge_get_document`, `knowledge_read_document`, `knowledge_read_evidence` |
| Add sources and refresh URLs | `knowledge_add_document`, `knowledge_import_url`, `knowledge_refresh_url` |
| Rebuild a document or base index | `knowledge_reindex_document`, `knowledge_reindex_base` |
| Create a base or delete material | `knowledge_create_base`, `knowledge_delete_document`, `knowledge_delete_base` |

</details>

## Running and maintaining the plugin

- Large folders display 100 entries per page. Bulk selection only affects the current page and clears on navigation or filtering. Preview tabs load on demand and polling pauses when the window is hidden. For idle, persistent libraries, the panel can reuse an unchanged document list without downloading it again.
- Larger SQLite collections can build Chinese and English auxiliary indexes on demand. Searches remain available while a background build runs. Rankings can change once the index is ready. Allow extra disk space and a one-time document position index update when opening older stores. See [architecture and lifetimes](./docs/architecture.md).
- In a source checkout run `node scripts/doctor.mjs` first. The [contributing guide](./CONTRIBUTING.md) covers isolated checks when a desktop installation already occupies the sibling DSH path.
- Packed-install CI boots the plugin on Windows and Ubuntu with DSH `0.4.0-rc.2`. On Intel Macs, use keyword search or a remote model.
- Back up DSH storage-domain metadata, the SQLite chunk database, `knowledge-raw` originals, and the `knowledge-artifacts` processing outputs together.
- Restoring to a new base preserves the folder hierarchy, available original files, and structured parsing evidence. Disk path bindings and sync schedules are omitted. To resume syncing, bind the path and set the interval in the new base.
- The [retrieval benchmark](./benchmarks/README.md) tests keyword search on 24 synthetic documents with both the in-memory and SQLite backends. Each run covers 41 questions in Chinese and English, 21 Chinese paraphrases and 16 negative prompts, including four with misleading word or identifier overlap. These tests measure retrieval on this corpus and cannot predict model answer quality on your documents.
- [Changelog](./CHANGELOG.md) · [Contributing](./CONTRIBUTING.md) · [Security reporting](./SECURITY.md) · [AGPL-3.0 license](./LICENSE)
