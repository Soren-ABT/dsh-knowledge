# Architecture and maintenance

The public service is `src/knowledge/index.ts`. It owns host startup, the current configuration, document processing and teardown. Keep HTTP decoding in `http.ts`, public DTOs in `types.ts` and transport-independent errors in `service-errors.ts`. The HTTP adapter imports the service type only. Existing consumers can still import the error classes from the service entry point.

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

The memory store is a development backend. When a configured durable store fails to open, report the error and retain the on-disk data. Never hide a failure by opening an empty memory store.

## Indexes, upgrades and cost

- `DocumentCatalog` builds per-base maps and counts from a visible metadata snapshot. Each base builds its own filename and hash lookup on first use. Publish mutations through the store, including recovery, rename, move and delete. Rebuild derived state after ambiguous metadata failures.
- The primary FTS5 trigram index remains available during all optional work. Short identifiers and mixed-script product codes retain the literal path. The first eligible query can return the original ranking before a background index is ready. Warm and cold rankings can differ.
- English prose in scopes with at least 256 chunks can use `chunk_words`, a contentless Porter index with context and body weights 4 and 1. Chinese queries with at least three Han characters in scopes of at least 2,048 chunks can use `chunk_han`. That index uses overlapping character pairs to find candidates, then checks character coverage in a bounded pool. These cutoffs use the filtered count. An eligible search starts a database-wide backfill, including other libraries. Returned results remain restricted to the selected scope.
- Both auxiliary indexes occupy additional SQLite pages. Inserts, updates and deletes maintain them through persistent triggers. The Han tokenizer runs in the application. A durable dirty-row queue lets an older connection edit a document without installing a tokenizer function. Queries fall back while this queue is dirty. Never remove a table or its triggers in isolation.
- `LazyIndex` commits at most 128 source rows per backfill step with its cursor, yields between steps and leaves a busy database to the writer. A permanent build failure disables that optional builder until the next open. The explicit preparation methods are for controlled evaluations. A tokenizer or schema change needs a versioned migration covering the cursor, triggers and table together.
- `chunk_doc_position(doc_id, idx)` supports previews, bounded context reads and document-restricted scans. Opening an old database creates this index once. Allow time and free space for the first open.
- Exact vector retrieval streams from a read-only WAL snapshot. One scan serves up to four query variants. It checks work periodically with a 6 ms slice target and yields between batches. The target is not a hard latency guarantee. In-memory databases scan synchronously. Long reads can delay WAL checkpointing. Whole-library vector search remains linear in rows and vector width.
- Lexical reads finish a synchronous read snapshot before returning to the event loop. Never await inside that snapshot. The last unfiltered count is guarded by the local SQLite change count and the data version seen from other connections.

### Optional vector pages

The global `vectorIndex` setting defaults to `exact`. With `int8`, the first eligible search starts a background build across libraries. The original embeddings remain authoritative. Never use quantized scores as returned similarities. A request with `exactVector: true` bypasses candidate selection. Document filters, more than four query vectors, dimensions above 8,192, limits outside 1–256 and unfinished builds use the original scan.

- `vector-pages.ts` groups ranges of 128 stable FTS row IDs by library, model and dimension. Version 2 adds a per-vector residual bound. An older derived format is discarded and rebuilt from source. SQLite triggers invalidate changed ranges even for another connection. Readers skip stale pages and score the affected source rows in the same snapshot. Rebuilding a dirty range replaces its pages and clears its marker together.
- `vector-quantization.ts` stores signed bytes and bounds the cosine of omitted candidates using the direction error. `vector-scan.ts` rescores the shortlist against original embeddings. When omitted rows could match or beat the last winner, the scan can widen up to 8,192 candidates before falling back to the exact path. Preserve the stable tie order as well as scores. The scan remains linear in corpus size and dimension. Dense groups of near-duplicates can cost more than a direct scan.
- `retrieval.vector.vectorMode` reports the executed path (`int8`, `exact` or `mixed`). `rescored` counts original vectors rescored across variants. An explicit switch back to exact stops the builder and requests cleanup of derived pages. A busy writer can delay cleanup. No synchronous VACUUM runs during the switch.

### Chinese query handling

`identifier.ts` separates full identifiers from lookalike suffixes and ordinary numbers. English sentences retain normal term weights unless a literal is explicit. `han-relevance.ts` uses distinct character pairs and nearby matching characters to refine lexical candidates. `comparison.ts` can look up missing subjects in an explicit Chinese comparison within the original scope and read snapshot. These extra lookups stay local. `passage-focus.ts` locates source spans for long excerpts without changing stored text.

Automatic context checks the visible title, heading and cropped text separately from library names and citation IDs. It checks again after applying the final token budget. The rules in `quantity-evidence.ts` look for compatible units, times or alternative wording for explicit Chinese measurement questions. They do not perform conversions or verify which entity a value belongs to. They may miss implicit answers or include material about the right topic that omits the requested detail. Manual search remains available independently. Test both document ranking and visible source spans using [the Chinese evidence fixtures](../benchmarks/zh-evidence/README.md).

## Lifetimes and resource bounds

- Exact scans can collect up to 128 rows or 256 KiB of matching vector bytes per SQL batch in UTF-8 databases. The IDs and bytes come from the same ordered rows. Document restrictions and incompatible widths retain the row path.
- `context-protocol.ts` owns the shared allocation-free token count. Stored documents retain their one-token minimum and empty excerpts cost zero. Context assembly indexes the requested neighbours only, stopping at a missing position, changed revision or section boundary. The overlap check uses a prefix table only if the first matching fragment cannot decide the answer.
- Production source maps retain locations without embedding copies of source files in each entry point. Set `NODE_ENV=development` for local builds with embedded sources.

- The file ingest queue has five slots per library and eight per service. It rotates between runnable libraries. The separate heavy processing queue controls parser concurrency. Persisted files are read from their raw paths inside the task. Avoid closing over the upload body.
- Treat the service stop signal, a document cancellation and an individual search cancellation as separate lifetimes. Stop scheduling before closing storage. Jobs that may still write must settle before store close. Detached artifact collection checks the signal before every subsequent database access.
- PDF parsing runs in a worker. OCR processes one rendered page at a time in a child process. Failed later pages invalidate incomplete OCR output. Worker disposal, timeout and explicit cancellation need separate tests.
- The panel fetches a document inventory to support hierarchy and filtering. It mounts 100 rows per page. The client still holds all metadata. Preview tabs fetch on demand. The chunk tab requests 100 records with `includeEmbeddings=false`. Background polling pauses while the window is hidden.
- Document grep scans at most the first 2,000 characters of each line. It has a 250 ms execution budget. Narrow the expression or use bounded text reads when a scan times out.

## Indexing cancellation and activity

- `POST /knowledge/bases/:id/cancel-indexing` aborts the base's shared run signal plus every live document processor and indexing controller for that base, marks its background jobs cancelled and clears its completed-progress linger entries. It does not stop the host or other bases. `indexingRuns` is replaced after a cancel so a later scan cannot clear an earlier stop request; retry works because the shared signal is recreated on the next run.
- Every scan/reindex captures the per-base signal at start and combines it with the service shutdown signal and its own controller. The signal is passed to parsing, provider embedding requests and retry sleeps, and checked before each directory entry. Directory sync failures record status `cancelled` with the item counts seen so far; an aborted embedding does not write a 60s `progressLinger` entry.
- `GET /knowledge/bases/:id/indexing-activity` returns the in-memory per-base feed (maximum 400 entries): scan and per-file steps with start/finish timestamps, duration, action, and, for live entries, the embedding phase/progress and processing stage. The feed is not persisted; the UI polls it with `/indexing-status` while a running entry exists. Only live indexing entries report status `running`; completed linger entries have no status and must not keep the spinner or poll loop alive.

## Verifying changes

Run `node scripts/doctor.mjs` in a source checkout. It checks Node, SQLite, the matching host version and revision, SDK links and declared dependencies without installing anything. `npm run verify:architecture` checks runtime imports for cycles, service back-references and browser-to-host imports. Computed module names and native worker startup still require integration tests.

Use `pnpm run check` for the normal build. A machine with a desktop installation occupying the sibling SDK path can use the isolated workflow in [CONTRIBUTING.md](../CONTRIBUTING.md). See [benchmark protocols](../benchmarks/README.md) for retrieval quality, model evaluation, memory and UI checks. Test packaging and the installed CLI separately before publishing.
