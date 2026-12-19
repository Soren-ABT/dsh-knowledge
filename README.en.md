<div align="center">

# dsh-knowledge

**Search your documents in DeepSeek Harness and follow citations back to the source.**

[![Release](https://img.shields.io/github/v/release/Soren-ABT/dsh-knowledge?color=176858&label=release&logo=github)](https://github.com/Soren-ABT/dsh-knowledge/releases/latest)
[![npm version](https://img.shields.io/npm/v/dsh-knowledge?color=ba4a3a&logo=npm)](https://www.npmjs.com/package/dsh-knowledge)
[![npm monthly downloads](https://img.shields.io/npm/dm/dsh-knowledge?color=ba4a3a&label=downloads&logo=npm)](https://www.npmjs.com/package/dsh-knowledge)
[![CI](https://github.com/Soren-ABT/dsh-knowledge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Soren-ABT/dsh-knowledge/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-AGPL--3.0-48576a)](./LICENSE)

[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com/)
[![DSH CLI · Node.js 24.9+](https://img.shields.io/badge/Node.js-24.9%2B-39734b?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript 5.9](https://img.shields.io/badge/TypeScript-5.9-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![SQLite FTS5](https://img.shields.io/badge/SQLite-FTS5-17658a?logo=sqlite&logoColor=white)](https://www.sqlite.org/fts5.html)

[简体中文](./README.md) · **English** · [Install](#install-and-try-it) · [Benchmarks](#benchmarks) · [Release notes](./docs/releases/v0.6.0.md)

Connect local folders, web pages and notes to [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Start with local SQLite search without an API key. For semantic retrieval, choose an on-device model, Ollama or an OpenAI-compatible endpoint per library.

<img width="1000" alt="Document management and preview in the DSH knowledge panel" src="https://github.com/user-attachments/assets/8fab3aed-709e-4a59-87fa-c1a52c29c11e" />

</div>

---

> Compare the two editions of our purchasing manual. Which one changed the approval limit? Quote both clauses and their exceptions.

- **Keep sources current.** Sync directories and refresh pages in place. If an update fails, the previous document stays searchable.
- **Find the passage.** Combine keyword, identifier and vector search across Chinese and English text. Use local OCR for scans or [MinerU](./docs/mineru-self-hosted.md) for complex tables and equations.
- **Choose the scope.** Select libraries for the conversation. Fifteen tools let agents search, read on, check sources and manage documents.

## Benchmarks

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

## Install and try it

Use Node.js 24.9.0 or later with DSH `0.2.2-rc.5`. Start the target profile once, then quit DSH. Merge these entries into its `pnpm-workspace.yaml`. The `web` profile defaults to `~/.dsh/profiles/web/pnpm-workspace.yaml`. If you set `DSH_HOME`, use that path in place of `~/.dsh`.

```yaml
allowBuilds:
  esbuild: true
  onnxruntime-node: true
  protobufjs: true
  sharp: true
  tesseract.js: false
```

Download the [0.6.0 package](https://github.com/Soren-ABT/dsh-knowledge/releases/download/v0.6.0/dsh-knowledge-0.6.0.tgz) and [SHA-256 checksum](https://github.com/Soren-ABT/dsh-knowledge/releases/download/v0.6.0/dsh-knowledge-0.6.0.tgz.sha256). Run this command from the download directory, replacing `web` with your profile.

```sh
dsh plugin --profile web add ./dsh-knowledge-0.6.0.tgz
```

Restart the DSH web service and refresh the page. Once published on npm, the same version can be installed with `dsh plugin --profile web add dsh-knowledge@0.6.0`.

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

| Setup | Configuration |
| --- | --- |
| Work offline | Use the default keyword search. For semantic search, reranking, or OCR, download the corresponding models in **Local Models** once and run them on your machine. |
| Use an inference service | Embeddings support OpenAI-compatible endpoints and Ollama. Reranking can use a compatible remote rerank endpoint. An optional vision model can caption images or tables. The processing steps you enable determine what is sent to a remote service. |
| Tune individual projects | Set global defaults, then override chunking, retrieval mode, models, or automatic retrieval weight per base. Rebuild a base’s index after switching embedding models. |

The query “发票审批” can match “财务收到发票后交经理审批” even with other words in between. Short Chinese keyword searches such as “发票 审批” retrieve chunks containing either term and rank distinct-term coverage first. Multiple query variants share one SQLite vector scan.

Include complete model numbers, API paths or configuration keys when looking them up. Chinese comparison questions can name up to three subjects explicitly. The search tries to cover each subject and centers long excerpts near matching text. Automatic context can include related material that omits the requested detail. Check the original source before relying on specific values. [Chinese evidence checks](./benchmarks/zh-evidence/README.md)

<details>
<summary>Large libraries, model settings and invocation scope</summary>

For large libraries with vector search enabled, choose **Global defaults → Retrieval and context → Vector index → INT8 shortlist with full precision rescoring**. Exact scanning remains the default. The first eligible search starts a background build for all libraries. Allow about D + 7 additional bytes per D-dimensional vector plus SQLite overhead. Document filters, unfinished builds and uncertain rankings trigger exact scans. Highly repetitive collections may be slower. Switching back clears the derived index and keeps the original vectors. SQLite may reuse freed pages without shrinking the file.

Select **Force an exact scan for this search** in the search panel or pass `exactVector: true` to `knowledge_search` or `POST /knowledge/search` for a one-off comparison. [Vector benchmarks](./benchmarks/README.md#performance-and-resource-checks)

Chats can use all bases, a fixed selection, or none. Selecting All includes future bases. Selecting bases individually keeps the saved list fixed. The embedding and image-caption pickers each fetch Ollama models only when their own provider is Ollama.

**Allow reranking for this base** is on by default. A blank reranker model inherits the global model. Clear the checkbox (`rerankEnabled: false` in the base configuration) to turn off reranking for just this base and keep its saved model.

Multi-base search shares a query vector only when the embedding provider, model, endpoint and key agree across bases. Otherwise it falls back to keyword search. Reranking also checks the selected bases' settings before sending excerpts to a service.

</details>

<details>
<summary>Import progress, interrupted indexing and replacement</summary>

A file upload returns `indexingStatus: "queued"` and the document `id`. Poll `GET /knowledge/documents/:id` for a durable error and `embeddingProgress` with completed and total chunks if embedding stops. The complete text remains searchable. SQLite keeps the finished vector batches in staging. Reindexing reuses matching model and text hashes and publishes the complete vector index atomically.

When replacing a same-name file (`conflict: "replace"`), the previous version stays searchable until the new index is published. If parsing or embedding the replacement fails, the previous source file and index remain in place.

The **Indexing activity** panel at the top of a base shows live progress at base level: the embedded file count plus each file's parsing/embedding stage and elapsed time, visible even when folders are collapsed or you open a subfolder. While work is running, **Stop processing** aborts the current embedding request and stops before the next file or batch starts. The directory sync run is recorded as `cancelled`, completed vector batches are kept, and a later rescan resumes normally without poisoning the base. The HTTP routes are `GET /knowledge/bases/<base-id>/indexing-activity` and `POST /knowledge/bases/<base-id>/cancel-indexing`. A stop applies to that base only; the plugin stops issuing new work immediately, while a single request already sent to a remote embedding service may still finish on the server.

</details>

## What agents can do

`knowledge_search` accepts `baseId` or `baseIds`. For example, get the IDs from `knowledge_list_bases` and search just the manuals and policies, excluding documents with “contents” in the title.

```json
{"query":"return period","baseIds":["<manuals ID>","<policies ID>"],"titleExcludes":["contents"],"groupByDocument":true}
```

The optional `groupByDocument` parameter for `knowledge_search` and `POST /knowledge/search` defaults to `false`, allowing several chunks from one document. Set it to `true` or check **Group by document** in **Recall Test** to keep the first hit per document in the final ranking before applying `topK`. The candidate pool is bounded, so you may receive fewer than `topK` documents.

Omitting the base arguments searches the enabled scope. Passing `baseIds: []` returns no hits. DSH asks for confirmation before permanent deletion.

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

- Large folders display 100 entries per page. Bulk selection only affects the current page and clears on navigation or filtering. Preview tabs load on demand and polling pauses when the window is hidden.
- Larger SQLite collections can build Chinese and English auxiliary indexes on demand. Searches remain available while a background build runs. Rankings can change once the index is ready. Allow extra disk space and a one-time document position index update when opening older stores. See [architecture and lifetimes](./docs/architecture.md).
- In a source checkout run `node scripts/doctor.mjs` first. The [contributing guide](./CONTRIBUTING.md) covers isolated checks when a desktop installation already occupies the sibling DSH path.
- Packed-install CI boots the plugin on Windows and Ubuntu with DSH `0.2.2-rc.5`. On Intel Macs, use keyword search or a remote model.
- Back up DSH storage-domain metadata, the SQLite chunk database, `knowledge-raw` originals, and the `knowledge-artifacts` processing outputs together.
- Restoring to a new base preserves the folder hierarchy, available original files, and structured parsing evidence. Disk path bindings and sync schedules are omitted. To resume syncing, bind the path and set the interval in the new base.
- The [retrieval benchmark](./benchmarks/README.md) tests keyword search on 24 synthetic documents with both the in-memory and SQLite backends. Each run covers 41 questions in Chinese and English, 21 Chinese paraphrases and 16 negative prompts, including four with misleading word or identifier overlap. These tests measure retrieval on this corpus and cannot predict model answer quality on your documents.
- [Changelog](./CHANGELOG.md) · [Contributing](./CONTRIBUTING.md) · [Security reporting](./SECURITY.md) · [AGPL-3.0 license](./LICENSE)
