# Architecture and maintenance

The public service is `src/knowledge/index.ts`. It owns host startup, the current configuration, document processing and teardown. Keep HTTP decoding in `http.ts`, public DTOs in `types.ts` and transport-independent errors in `service-errors.ts`. The HTTP adapter imports the service type only. Existing consumers can still import the error classes from the service entry point.

## Host integration

The supported SDK and CLI are pinned together in `.github/workflows/ci.yml`. DSH 0.4 provides the native tool registry, session projections and React 19. The test host mounts these services in `tests/helpers/native-tools.ts`. The client uses the host React provider so hooks and UI slots share a single runtime.

The settings slot resolves `remote:desktopFiles` for `canOpen()` and `open({ path })` on demand. Folder selection uses the native picker or `uiWorkspace.pickDirectory()`. A missing desktop service leaves the picker and manual path field usable. The web panel calls the same-origin knowledge routes using the browser's authenticated session. The packed smoke test starts a disposable DSH home, follows the official Web sign-in flow, verifies the panel in the boot graph and checks an import and a scoped search.

## Following a request

| Work | Starting point | Invariant |
| --- | --- | --- |
| Browse a library | `document-catalog.ts`, `document-queries.ts` | Use the visible generation. Skip embedding columns on text-only reads. |
| Add or replace | `index.ts`, `work-queue.ts`, `document-processing.ts` | Serialize name and hash checks with the first persist. A failed replacement must leave the last published version readable. |
| Persist | `store.ts`, `chunkdb.ts`, `memory-store.ts`, `index-state.ts` | SQL publication is the visibility boundary. The generation journal bridges metadata acknowledgement failures. |
| Rank | `search.ts`, `search-context.ts`, `search-rerank.ts` | Apply scope before limiting. Check current content and the provider destination again after asynchronous work. |
| Provide agent evidence | `src/tool-knowledge/auto-retrieve.ts`, `render.ts` | Count only visible evidence. Do not commit delivery history until injection succeeds. |
| Render | `src/ui/client/KnowledgeSection.tsx`, `use-document-snapshot.ts`, `DocumentRow.tsx` | Keep at most one page of rows mounted. Clear selection across page or filter changes. |
| Load models and process files | `embed.ts`, `local-rerank.ts`, `pdf-parse-client.ts`, `ocr-process-client.ts` | A copied file can be ready while the runtime is unloaded. Expiring a runtime must leave its model files intact. |
| Manage Hugging Face models | `localModels.ts`, `local-model-registry.ts`, `local-weight-cache.ts`, `local-tokenizer.ts` | Keep the task and repository ID together. Only an explicit download may use the Hub. Reopen cached files locally. A standalone tokenizer never needs a native inference session. See [runtime maintenance](./local-runtime-maintenance.md). |

The memory store is a development backend. When a configured durable store fails to open, report the error and retain the on-disk data. Never hide a failure by opening an empty memory store.

## Ranking and model-visible evidence

SQLite and the memory store use the same two-lane fusion in `retrieval.ts`. Each rank contributes its lane weight divided by the one-based rank plus one. Normalize by the sum of both maximum contributions. Preserve the original cosine and lexical scores for subsequent relevance checks. Query-variant fusion keeps its separate smoothing constant of 60. An ungrouped single-query local hybrid rerank takes up to `max(12, 2 * topK)` candidates, including each lane's leader. A missing anchor triggers a new selection from the live pool. A failed rerank retains the original ranking.

An idle SQLite reader starts immediately. For files, up to four adjacent exact single-vector requests already waiting on the same reader can share one snapshot and one pass. The base order, filter bindings, dimension, limit and returned columns must match. Deadlines, cancellation, index scans and direct in-memory reads stay independent. A new request can never join a running scan.

The automatic path borrows a resident model only for an explicitly selected local hybrid configuration shared by the global settings and participating bases. The host and worker both enforce the model and cache directory. A busy or cold embedding worker leaves lexical retrieval available. `auto-retrieve-local.ts` uses the original lane scores and rendered evidence. When the official local BGE reranker is also selected and warm, `auto-evidence.ts` revalidates the evidence and scores eligible passages inside the engine bundle. Keep stateful worker access in that bundle. If an excerpt changes while the score is pending, withdraw the result. The existing lexical path can still use an explicitly configured remote reranker. See the [offline comparison protocol](../benchmarks/semantic/README.md).

Variant searches validate live anchors, then fuse their ranks before constructing neighbour windows. Prefer a query variant with lexical support for the excerpt focus. The original question remains the reranking query. Within a single provider call, identical input strings can share one score. Revalidate every contributing document on retry and keep each citation independent. MMR stores each candidate's current maximum similarity and updates it only against the latest selection. Candidates without a compatible vector keep their fused positions.

Keep the canonical `ContextWindow` available to structured clients. In the native renderer, `maxTokens` includes diagnostics, IDs and the continuation hint. `fullContext` retains the ranked windows within that budget. `evidence-passages.ts` selects whole sentences and rectangular Markdown rows with headers. Clipped block and chunk offsets index the original UTF-16 text. Do not infer offsets from lowercased, labelled or ellipsized strings. Semantic-only hits retain their original windows when space permits. The estimate is independent of provider tokenization.

Automatic injection uses only visible evidence. `auto-retrieve-overlap.ts` unions intervals and preserves gaps between excerpts. Source IDs cannot satisfy a factual constraint. A second, explicitly named source can occupy a free local seat only within the original library and candidate set. A provider call never includes this extra passage. The automatic path retains its existing 180 estimated tokens per hit and 640 overall. Use the [budget suite](../benchmarks/evidence-budget/README.md) to measure delivered evidence separately from document ranking.

## Indexes, upgrades and cost

- `DocumentCatalog` builds per-base maps and counts from a visible metadata snapshot. Each base builds its own filename and hash lookup on first use. Publish mutations through the store, including recovery, rename, move and delete. Rebuild derived state after ambiguous metadata failures.
- The primary FTS5 trigram index remains available during all optional work. Short identifiers and mixed-script product codes retain the literal path. The first eligible query can return the original ranking before a background index is ready. Warm and cold rankings can differ.
- English prose in scopes with at least 256 chunks can use `chunk_words`, a contentless Porter index with context and body weights 4 and 1. Chinese queries with at least three Han characters in scopes of at least 2,048 chunks can use `chunk_han`. That index uses overlapping character pairs to find candidates, then checks character coverage in a bounded pool. These cutoffs use the filtered count. An eligible search starts a database-wide backfill, including other libraries. Returned results remain restricted to the selected scope.
- Both auxiliary indexes occupy additional SQLite pages. Inserts, updates and deletes maintain them through persistent triggers. The Han tokenizer runs in the application. A durable dirty-row queue lets an older connection edit a document without installing a tokenizer function. Queries fall back while this queue is dirty. Never remove a table or its triggers in isolation.
- `LazyIndex` commits at most 128 source rows per backfill step with its cursor, yields between steps and leaves a busy database to the writer. A permanent build failure disables that optional builder until the next open. The explicit preparation methods are for controlled evaluations. A tokenizer or schema change needs a versioned migration covering the cursor, triggers and table together.
- `chunk_doc_position(doc_id, idx)` supports previews, bounded context reads and document-restricted scans. Opening an old database creates this index once. Allow time and free space for the first open.
- Exact vector retrieval streams from a read-only WAL snapshot. One scan serves up to four query variants. It checks work periodically with a 6 ms slice target and yields between batches. The target is not a hard latency guarantee. In-memory databases scan synchronously. Long reads can delay WAL checkpointing. Whole-library vector search remains linear in rows and vector width.
- `lexical-reader.ts` owns the synchronous read snapshot. Never await between counting, ranking, comparison lookups and hydration. `chunk-row.ts` shares projections, row decoding and bound document predicates with the writer and vector scan. The last unfiltered count is guarded by SQLite's local change count and data version.
- `lexical-dispatch.ts` inspects a bounded prefix of the base index. At 4,096 total chunks the packaged file-backed store starts one read-only worker on demand. It retains this strategy for the rest of the store lifetime. Small stores, in-memory databases and standalone source builds without the companion use the same reader inline. The worker requests optional index preparation on the writer. Only a complete, clean index in the reader's snapshot can serve that read.
- The worker uses an 8 MiB SQLite cache target, expires after two idle minutes and adds a startup cost on first use. A store accepts one active request and up to 32 waiting requests. A single large filter can wait intact. Multiple waiting requests can retain at most one million base and document IDs combined. Overflow reports `lexical_busy` through the lane status. Cancellation and deadlines release callers even while a native sort is running. The worker checks deadlines in SQL, samples row IDs for cancellation and checks between stages. Its slot remains occupied until the call returns. A crash rejects outstanding work and the next request can start a fresh worker. Shutdown also waits for any reader that has begun idle retirement.
- For up to 64 allowed document IDs the count also finds the enclosing stable row-ID interval. FTS5 can seek that interval. All scope and exclusion predicates still apply before LIMIT, including for interleaved documents. Keep FTS5 first with CROSS JOIN to avoid planning a fresh MATCH for every base row on SQLite 3.51. For a literal pair of basic Han characters and at least 2,048 scoped chunks, a ready Han index can narrow the original literal test. Cold and dirty indexes retain the scan and request a background build.
- Trigram and deadline-bound rank queries use the stable FTS row ID to break score ties before the cutoff. Untimed word and Han queries keep the native FTS5 rank cursor first. An extra ordering key there forces a full external sort on some SQLite versions. Test equal scores across libraries and both scope orders on each supported runtime. Older plans that started with the base index could return other winners when tied. Keep `search_text` consistent with context and body on every write so the Han index sees both.

### Optional vector pages

With `vectorIndex: "compact"`, eligible queries reuse an in-memory matrix with an embedded WebAssembly SIMD kernel. The first read builds the cache. The module reserves up to 256 MiB for its matrices, shared with the optional native backend, and releases idle data after about a minute. A changed SQLite snapshot, scope, model or width invalidates the cached matrix. Candidate bounds select rows for original-vector rescoring. If the kernel is unavailable, bounds are inconclusive or the work exceeds the cache limits, the search can use a full scan. The optional Rust module is independent of the compact kernel.

The global `vectorIndex` setting defaults to `exact`. With `int8`, the first eligible search starts a background build across libraries. The original embeddings remain authoritative. Never use quantized scores as returned similarities. A request with `exactVector: true` bypasses candidate selection. Explicit document allow-lists, more than four query vectors, dimensions above 8,192, limits outside 1–256 and unfinished builds use the original scan.

An exclusion-only query can reuse a ready index. It seeks excluded documents, skips the affected pages and reads their permitted source rows once, alongside dirty ranges in the same snapshot. This keeps excluded hits out of both the cutoff and total. More than 64 affected blocks, more than 8,192 visited rows or an exclusion JSON string longer than 16,384 UTF-16 units triggers an exact scan. An exclusion alone never starts a cold build.

- `vector-pages.ts` groups ranges of 128 stable FTS row IDs by library, model and dimension. Version 2 adds a per-vector residual bound. An older derived format is discarded and rebuilt from source. SQLite triggers invalidate changed ranges even for another connection. Readers skip stale pages and score the affected source rows in the same snapshot. Rebuilding a dirty range replaces its pages and clears its marker together.
- `vector-quantization.ts` stores signed bytes and bounds the cosine of omitted candidates using the direction error. `vector-scan.ts` rescores the shortlist against original embeddings. When omitted rows could match or beat the last winner, the scan can widen up to 8,192 candidates before falling back to the exact path. Preserve the stable tie order as well as scores. The scan remains linear in corpus size and dimension. Dense groups of near-duplicates can cost more than a direct scan.
- `retrieval.vector.vectorMode` reports the executed path (`int8`, `exact` or `mixed`). `rescored` counts original vectors rescored across variants. An explicit switch back to exact stops the builder and requests cleanup of derived pages. A busy writer can delay cleanup. No synchronous VACUUM runs during the switch.

### Chinese query handling

`identifier.ts` separates full identifiers from lookalike suffixes and ordinary numbers. English sentences retain normal term weights unless a literal is explicit. `han-relevance.ts` uses distinct character pairs and nearby matching characters to refine lexical candidates. `comparison.ts` can look up missing subjects in an explicit Chinese comparison within the original scope and read snapshot. These extra lookups stay local. `passage-focus.ts` locates source spans for long excerpts without changing stored text.

Automatic context checks the visible title, heading and cropped text separately from library names and citation IDs. It checks again after applying the final token budget. The rules in `quantity-evidence.ts` look for compatible units, times or alternative wording for explicit Chinese measurement questions. They do not perform conversions or verify which entity a value belongs to. They may miss implicit answers or include material about the right topic that omits the requested detail. Manual search remains available independently. Test both document ranking and visible source spans using [the Chinese evidence fixtures](../benchmarks/zh-evidence/README.md).

## Lifetimes and resource bounds

- Exact scans can collect up to 128 rows or 256 KiB of matching vector bytes per SQL batch in UTF-8 databases. IDs, widths and bytes come from the same ordered rows. The batch path handles up to four distinct query widths and exclusion JSON up to 2,048 UTF-16 units. Explicit allow-lists retain the document seek path.
- `context-protocol.ts` owns the shared allocation-free token count. Stored documents retain their one-token minimum and empty excerpts cost zero. Context assembly indexes the requested neighbours only, stopping at a missing position, changed revision or section boundary. The overlap check uses a prefix table only if the first matching fragment cannot decide the answer.
- Production source maps retain locations without embedding copies of source files in each entry point. Set `NODE_ENV=development` for local builds with embedded sources.

- The file ingest queue has five slots per library and eight per service. It rotates between runnable libraries. The separate heavy processing queue controls parser concurrency. Persisted files are read from their raw paths inside the task. Avoid closing over the upload body.
- Treat the service stop signal, a document cancellation and an individual search cancellation as separate lifetimes. Stop scheduling before closing storage. Jobs that may still write must settle before store close. Detached artifact collection checks the signal before every subsequent database access.
- PDF parsing runs in a worker. OCR processes one rendered page at a time in a child process. Failed later pages invalidate incomplete OCR output. Worker disposal, timeout and explicit cancellation need separate tests.
- The panel fetches a document inventory to support hierarchy and filtering. It mounts 100 rows per page. The client still holds all metadata. Preview tabs fetch on demand. The chunk tab requests 100 records with `includeEmbeddings=false`. Background polling pauses while the window is hidden.
- An idle, non-empty durable inventory may issue a weak ETag on `GET /knowledge/bases/:id/documents`. The panel keeps it in memory with the last successfully applied inventory for that base. A matching conditional GET returns 304 without projecting the list. The opaque revision covers catalog edits and the same SQLite snapshot as chunk coverage. Invalidate it on metadata writes or catalog rebuilds. Live indexing, directory scans, uncommitted reads and the memory store use full responses. The panel still refreshes statistics independently.
- Document grep scans at most the first 2,000 characters of each line. It has a 250 ms execution budget. Narrow the expression or use bounded text reads when a scan times out.

## Verifying changes

Run `node scripts/doctor.mjs` in a source checkout. It checks Node, SQLite, the matching host version and revision, SDK links and declared dependencies without installing anything. `npm run verify:architecture` checks runtime imports for cycles, service back-references and browser-to-host imports. Computed module names and native worker startup still require integration tests.

Use `pnpm run check` for the normal build. A machine with a desktop installation occupying the sibling SDK path can use the isolated workflow in [CONTRIBUTING.md](../CONTRIBUTING.md). See [benchmark protocols](../benchmarks/README.md) for retrieval quality, model evaluation, memory and UI checks. Test packaging and the installed CLI separately before publishing.

## Opt-in evidence verification

The automatic pre-step can use two independent chat completions. The first sees the current user text and splits it into required facts. The second sees the user text, the plan and numbered source sentences. Only locally validated, budgeted original passages reach the agent. Trusted applications can call the following on a running KnowledgeService instance.

```ts
const revoke = service.registerEvidenceVerifier({
  baseIds: [library.id],
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-v4-pro',
  apiKey: configuredSecret,
})
// Call revoke() to abort existing checks and remove the verifier.
```

Startup configuration accepts evidenceVerifierBaseIds (comma-separated IDs), evidenceVerifierBaseUrl, evidenceVerifierModel and evidenceVerifierApiKey. Supply secrets from the trusted host. The browser configuration API does not expose these options. No environment variable activates the feature in production. The adapter uses the Chat Completions JSON object format. The official DeepSeek host uses direct JSON output by default. Setting evidenceVerifierReasoning to true at startup or reasoning to true on the registration opts into high-effort verification. This can exhaust the completion budget. Other hosts receive no provider-specific thinking options. An HTTP endpoint is allowed only on loopback and uses a dedicated direct dispatcher. Redirects and transparent retries are disabled.

- Every participating library must be explicitly allowed. Selecting a mix of covered and uncovered libraries leaves the existing automatic path in effect, including any separately configured reranker. For mandatory verification, limit the active scope to approved libraries. Disabling verification does not disable the existing retrieval feature.
- Review the data transfer before enabling or upgrading. Verified retrieval now considers up to 16 initial chunks, including locally linked candidates, and up to four additional chunks. Previously the initial limit was 12. The combined body limit remains 24,000 UTF-16 units. The current question and manually entered note titles can also be sent. The adapter omits titles of files and URL imports, persistent IDs, local paths as metadata and conversation history. Content itself may contain personal data or links.
- Only the local hybrid path can borrow an already resident embedding model. The local search deadline is four seconds. A separate review budget of 150 seconds includes a single bounded lexical recovery pass for up to four subquestions and two provider requests of up to 120 seconds each. The provider can charge for both. A configuration or authorization change invalidates pending reviews. Sent requests cannot be recalled.
- A positive review needs a nonempty short answer for every planned fact, a uniquely verifiable source occurrence for each citation and all required identifiers in the visible titles or text. The review is all-or-nothing under the existing per-base limits, three-source cap, same-topic throttling and 640-token display budget. The service never inserts model-generated conclusions. Missing evidence, invalid replies and outages withhold the verified background. The semantic claim can still be wrong, and the downstream agent can answer incorrectly.
- With the official DeepSeek provider, an optional second opinion on a negative decision can be enabled by setting evidenceVerifierReviewMissing at startup or reviewMissing during registration. This mode can add one paid request within the same time budget. The service checks the original authorization and sources again and submits the same inputs without the earlier verdict. High-effort verification on every request takes precedence. The default keeps the second opinion disabled.
- The final answer generation used in the synthetic evaluation is a separate harness operation. The production agent keeps its normal model and tools.

### Checking answers in a trusted host

An explicitly cited short note of at most 224 UTF-16 units can be bound as a whole. Longer text needs a numbered sentence or a unique exact quote. The renderer preserves the mapping between each requirement and its supporting sources, including intermediate links. The optional checker is returned alongside the background. It is never inserted into the message or called automatically by the ordinary pre-step.

```ts
const background = await buildAutoRetrieveMessage(service, agent, question, signal)
const check = background?.answerCheck
if (!check) return abstain()
// completeJSON is supplied by the trusted host and returns parsed JSON.
// Recheck user consent, current revisions and the signal before each send.
const draft = await completeJSON(check.prompt, signal)
const local = check.check(draft)
const audit = check.audit(draft)
const final = audit.finish(await completeJSON(audit.prompt, signal))
if (!final.ok) return abstain()
return final.result
```

The host controls both additional requests, provider, cost, cancellation and retention. Keep system and user messages separate. Never reuse a checker across turns. A local check binds each part to its required sources and constructs quotations from visible sentences. It rejects duplicate or missing fact IDs, invalid references and contradictory explicit decimal equations within its parser's limits. It cannot determine whether the cited sentence entails the claim, evaluate arbitrary formulas, infer units or guarantee that the original plan was complete. The optional semantic auditor checks the original question and the same visible text. It can approve, abstain or return a replacement subject to the same local checks. Neither operation can add sources or change evidence coverage.

## Adaptive ranking and native vectors

With default configuration and two lists of at least ten hits, fusion combines within-lane leader margins, agreement between each top five and the other top twenty, and rank and score within the top forty. Literal requests, comparisons and shallow lists retain the earlier margin policy. Explicit non-neutral configuration, cross-language penalties and invalid score sequences preserve fixed fusion. The local BGE cross-encoder varies its candidate count and excerpt length. Compound questions get additional high-ranked candidates from both lanes. Truncation applies to the scoring inputs only.

An explicit `adaptive` hybrid request can refine that order after the two lists have been collected. The general tree model scores a bounded neighborhood with full compatible embeddings. A named full-width Yuan encoder takes a separate branch that can also handle shallow lexical evidence. Non-grouped Han queries with identifiers and quotes must retain the first match for each recognized literal in the prior displayed prefix. The check applies the existing lexical-leader promotion to both rankings. Oversized or incomplete checks leave the original policy in place. No extra embedding or provider call is required by the refinement.

An eligible grouped lexical request can use a separate source graph. The store exposes a versioned snapshot, a title and body index and a bounded list of source candidates. A host can enable the local reader or the contextual retriever with their pinned files. The graph model is loaded on demand. Native sessions run in a child process. Token rows and numeric observations cross the process boundary. Documents are rechecked against the live store before returning results. Changes in source revisions, permissions, environment or cancellation can invalidate a pending result. Missing weights and unavailable runtimes leave the built-in graph ranker available. See [runtime options and checks](../benchmarks/recall-lab/local-retrieval.md).

To opt into the in-memory exact scan, run `node scripts/build-native-vector.mjs` after building the JS bundle, then set `DSH_KNOWLEDGE_NATIVE_VECTOR=1` before starting Node. The package ships Rust source. The local build needs x64 Node, Rust and an AVX-capable x86-64 CPU. Windows uses the MSVC Rust target and rust-lld. Linux x64 has a build entry point and still needs platform testing. Electron and other platforms keep the existing fallback. Rebuild after replacing the JS bundle or native source.

The first eligible read pays for matrix creation while scanning the normal pages. Each read-only SQLite connection checks data_version in the hydration snapshot. The cache keys include the query scope, model and width. Native code accepts up to 64 pages per synchronous call. On Windows up to three helper threads share the work and finish before control returns to JS. On AVX2, eligible matrices store both halves of every Float32 value. High words provide a conservative screening estimate. Only groups of 16 that fall strictly below a positive cutoff with a safety margin can be skipped. Other groups use all bits, binary64 accumulation in dimension order and deterministic SQL tie breaking. The total matrix reservation per module is capped at 256 MiB with 60-second idle expiry. This cap excludes other process memory. A disallowed scope, unavailable module, mixed widths or excess allocation falls back to the normal scan. Inspect ChunkDatabase.nativeVectorStatus() for builds, cache hits and retained bytes. This feature does not turn on the separate INT8 index.
