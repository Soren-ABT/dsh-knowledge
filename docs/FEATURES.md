# dsh-knowledge feature reference

Start with the [plain-English search guide](search-guide.md) or the [IT deployment and audit runbook](it-runbook.md).

Package: `dsh-knowledge` 0.9.21 (`package.json`). Branch: `ovis-integration`.
This reference includes unreleased changes on `ovis-integration`. See the
[usage guide](USAGE.md) for procedures, the [scheduler guide](SCHEDULER.md)
for concurrency and device selection and the [measurements](performance.md)
for the hardware and corpus used. The [verification log](verification.md)
distinguishes local tests from site-specific acceptance checks.

Directory bindings record the identity of the mounted directory. An unexpected
replacement blocks removal of missing files until an operator confirms the
source. Recovery keeps a partial tree scan in the bounded retry journal and
distinguishes previously published empty files from unfinished new imports.

The text and PDF citation endpoints reject exact quotes over 2,000 UTF-16
units. They never verify a shortened prefix on behalf of the caller.
Explicit quotes preserve case, including unit prefixes (`mW` and `MW`).
A quote ending before “percent” or halfway through “basis points” does
not receive a verified highlight.
In prose, a tab between a number and its unit counts as spacing. In a
spreadsheet, a tab separates cells. An explicitly blank exact quote
(`quote=`) opens the passage without a highlight in both the extracted
text and the original document. A nearby blockquote or excerpt cannot
override this choice.
An isolated endpoint of a numeric range such as `10–20%` can be left unmarked.

Recall, Evidence and Chunks page links include the processing revision.
A stale `processingRevision` on a raw file, citation view or text window
returns HTTP 409. Search again to get a current link.

The original viewer stacks pages vertically. Repeated quotations use nearby
words or saved block geometry to select the occurrence. For scans, the viewer
makes this decision against OCR word boxes. An unresolved location has no
highlight. A supplied quote must match the cited chunk. For an older chunk without a saved page, the viewer checks up to 200 pages and compares surrounding text. The page number from an
initial citation is a hint when there is a quote or chunk to locate. Original downloads are verified before headers. Each streamed
block is verified again before it reaches the client.

Graph document access is tied to the recorded drive. A missing or mismatched
binding keeps its rows hidden, even on a shared base. A private owner can
request a sync. Only settings administrators see the drive-wide item report.
Directory and progress views cancel outstanding SMB checks on sign-out or
disconnect.

Terminology used here:

| Term | Meaning |
|---|---|
| base | One knowledge base: a named namespace of documents with optional per-base config. |
| document | One source item (text, file, URL, or directory container). |
| chunk | One retrieval unit derived from a document. |
| domain unit | The DSH storage-domain JSON record holding `bases` and the global slot. |
| chunk database | The plugin-owned SQLite file holding documents, chunks, and auxiliary tables. |
| raw store | Filesystem copies of uploaded original bytes under `<chunkStoreDir>/knowledge-raw`. |
| artifacts | Parsed-document snapshots and assets under `<chunkStoreDir>/knowledge-artifacts`. |

---

Physical CUDA memory checks identify the worker device by UUID. The viewer renders PDF images and extracts page text on cancellable worker threads. When original offsets cannot be verified, the viewer labels a legacy passage view.

Parallel imports of one mapped path share a document ID. Separate paths keep their own permissions even when their bytes match. Resumed delegated work verifies access to the named file and its digest again before provider dispatch and publication. An authorized edit is checked against its new bytes. Search rechecks the current document permissions and revision after reranking using indexed metadata.

Local folder imports and Graph downloads share a bounded source buffer and release it after extraction. Reading original PDFs has a separate bounded allocation. Startup recovery reads staged document metadata independently of its vectors. An active store checkpoints large SQLite write-ahead logs on a short-lived worker. Jobs report skipped, failed and unstarted files separately after a quota stop. Office and EPUB imports use the package reading order. Scrolling citations share short-lived PDF data and keep each highlight in its own page coordinates. Closing the last viewer cancels its outstanding OCR.

## 1. Architecture

### 1.1 Runtime components

The package declares three bundle rows in `cordis.patch.yml`:

| Row id | Module | Required services | Role |
|---|---|---|---|
| `knowledge` | `dsh-knowledge/knowledge` | `webServer` | Host service `ctx.knowledge`; opens storage, registers `/knowledge`, owns jobs and workers. |
| `tool-knowledge` | `dsh-knowledge/tool-knowledge` | `knowledge`, `tools`, `systemPrompt` | Registers the 17 model-facing tools, the `knowledge:usage` prompt section, the tool guard, and auto-retrieval. |
| `ui-knowledge` | `dsh-knowledge` | `slots`, `locale` | Browser half: sidebar action, overlay panel, Local Models settings section, source viewer tab, working-collapse observer. The source viewer lazily injects the `sidebarRight` and `sidebarRightTabs` services. |

`dsh.plugin.json` names `dsh-knowledge/knowledge` as the entry and declares the
`webServer` injection. The client half is declared in `package.json` under
`dsh.client` with platform `web` and injections for the DSH client runtime,
slots, locale, and settings packages.

The service (class `KnowledgeService`, `src/knowledge/index.ts`) is a Cordis
`Service` registered as `knowledge`. It does not expose a public CLI. All
interaction goes through the HTTP prefix route, the model tools, or the
browser panel.

### 1.2 Service lifecycle and readiness

`Service.init` does the following, in order:

1. Applies `localModelCacheDir` and `hfEndpoint` to the local-model layer.
2. Calls `openStore()` with the `storageDomain` facility and the configured
   `chunkStorePath`. The `MemoryStore` fallback is explicit opt-in only: set
   `DSH_KNOWLEDGE_ALLOW_MEMORY=1` for tests/headless development (the vitest
   config sets it). A production host is required to provide `storageDomain`.
3. If `storageDomain` is absent without that opt-in, or the durable store cannot
   be opened, records `storageError` and keeps the plugin alive. It never
   substitutes an in-memory library; every store-backed call then raises
   `StorageUnavailableError` and HTTP answers 503 `storage_unavailable`.
   `setupStatus()` reads deployment config so the panel can explain the failure.
   Automatic provisioning starts only when storage is available.
4. Starts a 30-second `store.checkpoint()` timer and registers teardown.
5. Creates the processing queue with `min(8, importConcurrency)` lanes.
6. Starts local-model auto-provisioning, local worker configuration, document recovery,
   artifact cleanup, interrupted-document recovery, and the URL refresh timer.
   The directory-import resume pass is chained after document recovery settles,
   so the two paths cannot parse the same file.
7. Resolves the store-ready promise that `whenReady()` and the HTTP handler
   await before any request is routed. Resume keeps running in the background;
   it does not delay readiness or status calls.

`setupStatus()` falls back to deployment config when the store is unavailable
so the panel can show the configured processing options and storage error.

Teardown aborts shutdown signals, settles URL tasks, closes the store, and
disposes the local-model worker, rerank process, OCR worker, OvisOCR3
installer, PDF worker, MinerU deployment, auth sessions, and directory
scheduler.

### 1.3 Storage layers

| Layer | Location | Contents | Owner |
|---|---|---|---|
| Domain unit | `<DSH_HOME>/storages/knowledge.json` (legacy default path; the storage-domain facility chooses the actual unit) | `bases` table; global slot (`overrides`, `groups`, optional `groupChange`, `enabled`, `enabledBaseIds`, `defaultBaseId`, `defaultBaseCleared`, `storageIdentity`, `adminPasswordHash`); legacy `documents` table, cleared after migration | DSH storage-domain |
| Chunk database | `<chunkStoreDir>/knowledge-chunks.sqlite`, default `<DSH_HOME>/storages/knowledge-chunks.sqlite` | `document`, `chunk`, `chunk_fts`, generation tables, usage, notifications, managed users | Plugin, `node:sqlite` |
| Raw store | `<chunkStoreDir>/knowledge-raw/<baseId>/<docId><ext>` | Original uploaded or downloaded bytes | Plugin, filesystem |
| Artifacts | `<chunkStoreDir>/knowledge-artifacts/<baseId>/<docId>/<revision>` | Parsed document JSON, assets, processing job records | Plugin, filesystem |
| MinerU management record | `<chunkStoreDir>/mineru-management.json` | Managed MinerU deployment state | Plugin |

The split is deliberate. Bases and global configuration change rarely and are
read as a unit. Documents and chunks are written per import; putting them in
the same JSON unit made every document write rewrite the whole file. After the
one-time migration, `knowledge.json` still holds bases and configuration, so
the claim in `docs/STATUS.md` that it is "config only" is accurate only for the
document table, not for the file as a whole.

### 1.4 Ingestion pipeline

The path is shared by files, directories, URLs, and SharePoint items:

1. Source bytes are obtained and hashed. Uploaded files are written to the raw
   store before parsing; URL documents keep a Markdown snapshot as their raw
   copy.
2. A new file upload first persists a zero-chunk row pointing to its raw copy with
   `incomplete` unset. Recovery recognizes this state before parsing. Once
   extracted text is saved, `incomplete: true` identifies pending indexing.
   A reindex marks the existing row while retaining its published generation.
3. `extractDocumentText` runs the configured processor chain inside a
   processing-queue slot: MinerU local or cloud for PDFs when selected, then
   the built-in parser when applicable. The legacy cloud result archive
   limit is 64 MiB. Self-hosted MinerU allows 128 MiB compressed and
   256 MiB expanded. Office and EPUB containers are
   read through a streaming inflater that counts actual bytes against one
   shared budget per archive (64 MiB, 10,000 entries), so a forged central
   directory cannot bypass the declared-size check. If the loader exposes no
   stream, the entry is rejected instead of falling back to an unbounded
   allocation. DOCX inflates every entry once through that guard before
   handing the archive to mammoth.
4. `chunkText` (or `chunkParsedDocument` for structured MinerU results, or
   semantic merging) produces chunk pieces. Each piece gets `context` = title,
   or title plus heading path.
5. Vector reuse requires the same `sha256(searchText)` and encoder identity.
   Remote encoders include the normalized endpoint hash. Moving the same
   model name to another server prevents reuse. Local encoders include their
   artifact fingerprint. Missing vectors are embedded in batches. For queued
   uploads and ordinary reindexing the service stages each finished batch
   in generation tables, invisible to retrieval.
6. `commitDocumentGeneration` publishes chunks and the document row in one
   SQLite transaction, then acknowledges the journal.
7. The base's `updatedAt` moves and the document becomes visible to search.

New file uploads return after step 2. Parsing and embedding run on a
per-base queue with concurrency 5 (`INGEST_CONCURRENCY`). Replacing a
same-name file waits for parsing, embedding and publication. The old
document remains available until the replacement commits. The dialog
closes when you choose a resolution. Reindex sweeps skip a busy file.
If replacement embedding fails, the original ID carries the failure in
indexing history. Publishing a successful retry retires that history.

### 1.5 Retrieval pipeline

1. `searchAuthorized` applies private-base visibility, then ACL mode.
2. `KnowledgeSearch.search` resolves the base scope and document filter,
   embeds the query (with a per-process query-vector cache), and runs the
   lexical and vector lanes. Both lanes apply the document filter before their
   candidate limits.
3. Hybrid and auto fuse the two ranked lists with reciprocal rank fusion.
4. Optional MMR reorders for diversity when `mmrDiversity` is greater than 0.
5. The reranker, when configured, re-scores the candidate pool.
6. Thresholds and the Top K cut are applied, then token-bounded context windows
   are attached to each surviving hit.
7. AD mode applies prefilter permission checks and reports `acl` diagnostics.

### 1.6 Tool layer

`src/tool-knowledge/index.ts` registers, in order: access control and prompt,
search, library tools, document tools, the omission tool, and auto-retrieval.
The tools call the host service directly; they do not make HTTP requests. They
carry no browser session, which is the root of the AD restrictions in section
6.10.

### 1.7 Browser client and source viewer

The client bundle registers:

| Slot | Registration | Component |
|---|---|---|
| `sidebar.footer.action` | id `knowledge`, order 10 | `SidebarKnowledgeAction` button that opens the overlay. |
| `shell.overlay` | id `knowledge`, order 10 | `KnowledgePanel` modal. |
| `settings.section` | id `local-models`, order 60 | `LocalModelsSection`. |
| `sidebarRightTabs` registration | `dsh-knowledge-original` and `dsh-knowledge-source` | Declares the Original and Source tabs. |
| `sidebar.right.pane.tab` | `dsh-knowledge-original` and `dsh-knowledge-source` | `KnowledgeSource` handles filename clicks and `KnowledgeOriginal` handles the blue original links. |

A document-level click handler intercepts citation links. A `MutationObserver`
adds a missing "original" link beside chunk links. A separate observer
implements working-details collapse.

### 1.8 Worker processes

| Process | Module | Started | Ended | Purpose |
|---|---|---|---|---|
| Local embed worker | `embed-process.mjs`, forked by `embed.ts` | First local embedding or download | Idle timeout unloads all resident models and keeps the process. Teardown stops it. | Local transformers.js embeddings and downloads. |
| Query embed worker | `embed-process.mjs`, second child | First query embedding | Teardown; killed on a 180 s request timeout | Keeps interactive query embeddings out of the indexing queue. |
| Local rerank worker | `rerank-process` child | First local rerank request | Idle timeout, crash, or teardown | ONNX cross-encoder scoring on CPU. |
| PDF parse worker | `pdf-parse-worker.mjs` Worker thread | First PDF parse | Lazy disposal on teardown | off-main-thread `pdf-parse`. |
| Ovis OCR worker | Managed Python `ovisocr3_pipeline` | First OCR request | Worker failure, timeout, pause, teardown or configurable idle timeout (30 seconds by default) | Scanned-PDF OCR. Each managed scan holds a shared lock against removal across instances. A document error alone leaves the worker available. If a later memory check fails before OCR confirms a loaded model, the worker unloads. |
| OCR3 installer commands | `ocr3-process.ts` | OCR install request | Command exit, cancel, or teardown | Runs uv, venv creation, dependency installation, the model installer, and the setup check in a detached process group. |
| AD worker | `src/runtime/ad/check_access.py` | Each login group lookup and ACL probe batch | Per-call exit | LDAP group membership and SMB access checks. |
| iGPU embed worker | `src/runtime/embed/ov_embed.py` | First nonempty embedding request when `localEmbeddingDevice: igpu` | Pause, failure or teardown | OpenVINO embeddings on `GPU.0`. |

---

## 2. Ingestion

### 2.1 Entry points and the default base

Imports can arrive from:

| Entry | Surface | Target base |
|---|---|---|
| Panel file picker or drag and drop | `POST /knowledge/bases/:id/files-batch` | With no selection the panel creates a base from the first accepted filename. Reader-created bases start private. |
| Panel Dir tab | `POST /knowledge/bases/:id/directories` for each folder, then one `POST /knowledge/bases/:id/documents` request per file with the parent directory id | Chosen base. |
| Panel URL, Text, and Path tabs | `POST /knowledge/bases/:id/documents` with `url`, `POST /knowledge/bases/:id/documents` with `content`, and `POST /knowledge/bases/:id/import-path` | Chosen base. |
| HTTP import endpoints | Same routes plus `import-directory-tree` and `import-directory` | Chosen base. |
| Model tools | `knowledge_add_document`, `knowledge_import_url` | Chosen base. |
| Directory job | `POST /bases/:id/import-directory` | Chosen base; flat file list, background job. |
| Directory tree sync | `POST /bases/:id/import-directory-tree` | Chosen base; nested containers. |
| SharePoint delta sync | `POST /bases/:id/sharepoint/sync` | Graph-backed base. |
| File integrity | Optional indexer timer | Compare SHA-256, repair recoverable file indexes and reconcile Graph deltas. [Setup and counters](USAGE.md#414-check-file-integrity-in-the-background). |
| URL refresh sweep | Internal hourly timer | Each base with `urlRefreshHours > 0`. |

The default-base API receives imports with no explicit `baseId`:

- `ensureDefaultBase(nameHint)` serializes creation under a lock so two
  simultaneous drops create one base, not two.
- The name is derived from the first dropped file name, cleaned and capped at
  120 characters; the fallback is `Knowledge`.
- The first eligible local base becomes the default. Private bases and connected drives cannot be the profile default.
- Older profiles without a stored preference adopt their only eligible local base on startup.
  Clearing the default survives restart. Deleting the default base clears the preference.
- `PUT /knowledge/default-base` changes or clears it; `POST
  /knowledge/default-base/ensure` resolves or creates it.

### 2.2 Supported formats and size limits

`SUPPORTED_DOCUMENT_EXTENSIONS` (`src/knowledge/parse.ts`):

`txt`, `md`, `markdown`, `mdx`, `csv`, `html`, `htm`, `json`, `log`, `pdf`,
`docx`, `doc`, `pptx`, `ppt`, `xlsx`, `xls`, `epub`.

In XLSX text, a tab separates columns and a line break separates rows.
The built-in processor preserves leading tabs and blank rows within each
passage. It groups whole rows within the token budget and splits a row
only if it cannot fit on its own. Rechunk older workbooks to apply this
to saved text. Reparse them if the extracted text itself needs updating.
Inside a cell, tabs, line breaks, carriage returns and backslashes appear
as `\t`, `\n`, `\r` and `\\` so the following cells keep their positions.

Anything else is rejected before a document row is created. The panel file
picker uses the same list. Images are not documents; image MIME types exist
only for preview and asset serving.

| Limit | Value | Where enforced |
|---|---|---|
| JSON control body | 2 MiB | `http.ts` per route |
| Auth body | 16 KiB | `http.ts` |
| Upload body | 128 MiB | `http.ts`; base64 expansion leaves roughly 96 MiB for a PDF |
| Panel upload per file | 90 MiB | `upload-batches.ts` also bounds the total raw bytes per request |
| Panel files per selection | 20 | `dialogs.tsx` |
| URL document | 8 MiB, 30 s total, 5 redirects | `url-document.ts` |
| SharePoint file | 50 MiB | `sharepoint.ts` |
| Directory scans | 60,000 files, depth 8 | Flat discovery and estimates count supported files. Tree sync counts new and changed files. |
| Legacy OCR raster path | 100 pages, 200 images, 64 MiB page raster target, 512 MiB total raster, 32 megapixels per image | `ocr.ts`; these checks belong to the legacy embedded-raster helpers and are not applied to the Ovis request |
| OCR request | 15 minutes | `ovis.ts` per-request timer |
| Provider JSON body | 8 MiB | `response-body.ts` for OpenAI/Ollama embeddings and image captions |
| Processing budget | `documentProcessingTimeoutMs`, default 30 min, clamp 10 s to 2 h | `processor-transport.ts` |
| Parsed artifact manifest | 32 MiB | `artifacts.ts` |
| One evidence asset | 32 MiB | `artifacts.ts` |
| Parsed result | 128 MiB | `artifacts.ts` |
| Raw text returned by `getDocument` | caller limit clamped to 5,000,000 characters | `MAX_RAW_TEXT_LIMIT` in `src/knowledge/index.ts` |
| Deep read slice | 20,000 characters | `index.ts` |
| Grep matches | 200 maximum, default 50 | `index.ts` |
| Grep count | Exact through 50,000 matches across complete lines. Beyond that, `truncated` signals a lower bound. | `grep-worker.mjs` |

The panel splits selections into groups of at most 90 MiB of raw input.
Base64 takes about 120 MiB, leaving space for metadata within the HTTP limit.
Path import avoids base64 when the host has read access.

### 2.3 Upload path and placeholder lifecycle

`addFileDocument` (`src/knowledge/index.ts`):

1. Rejects an unsupported extension and derives a MIME type from the name.
2. Decodes base64 and computes the SHA-256 of the original bytes
   (`sourceHash`).
3. Takes the per-base write lock and:
   - skips the import when any document in the base already has the same
     `sourceHash`, returning the existing row with `skipped: true`;
   - applies the conflict strategy;
   - writes the original bytes to the raw store before parsing;
   - persists a placeholder row with `charCount: 0`, `chunkCount: 0`,
     `sourceHash`, and the raw path.
4. Queues the parse and embed task on the per-base queue and returns the
   placeholder immediately.
5. The task re-reads the raw copy instead of holding the payload in memory
   (deployments without a raw backend fall back to the request payload).
6. On success, `ingestDocument` replaces the row and publishes chunks.
7. On failure, the row stays visible with `embeddingError` and
   `errorCode: parse_failed` (parse) or `embedding_provider` (embed), unless
   the row or base was deleted, in which case the finishing write is dropped.

`rawFilePath` is stored base-relative. `getRawFile` and the `/raw` route serve
those bytes. A parse failure keeps the raw copy so an explicit reindex can
retry it.

### 2.4 Text, path, URL, directory, and SharePoint imports

On Linux the plugin and standalone server identify folders on ext, XFS
and Btrfs by filesystem ID, inode and creation time when available.
The service reads the filesystem ID through the directory handle using
`/usr/bin/stat`. Other systems and volumes without this information keep
the device-based check. A missing volume or a changed folder still stops
recovery. Keep the utility available on machines using stable IDs.

Before the first reboot after upgrading, rescan existing directory trees
and let interrupted flat imports resume once on the original mount. This
upgrades matching device-based digests. If a legacy job already stopped
after renumbering, verify the filesystem and source files independently.
Rebind a directory tree using its source path control. For a flat import,
review the interrupted job before retrying the verified source. An old
digest alone cannot establish which volume the operator intended.

Text (`addTextDocument`):

- Requires a non-empty base and non-empty trimmed content.
- Content hash deduplication is checked inside `ingestDocument`; importing
  identical text into the same base fails with `duplicate document: "<title>"
  already contains identical content`.
- Synchronous: the call returns after chunks and vectors commit.

Single file path (`importFromPath` with a file, `importFileFromPath`):

- Requires an absolute path that exists and a supported extension.
- Stores the resolved real path as `sourcePath` and as the document's live
  source.
- Persists a placeholder with `incomplete: true` before parsing.
- Records `fileSize` and modification time as estimation hints. Flat import
  still reads the source and checks the saved original by digest even when
  both metadata fields match.
- HTTP document list/detail and base-summary source lines omit `sourcePath`
  unless the caller holds the `settings` permission; model-facing tool output is
  unchanged. The absolute path is server layout, not reader information.

Directory path (`importFromPath` with a directory, `importDirectoryTree`):

- Canonicalizes the path with `realpath`.
- Reuses an existing top-level directory container bound to the same real
  path, or creates one named after the directory. Two containers bound to one
  path raise `ambiguous_source`; the same path under a different parent raises
  `source_path_conflict`.
- Walks the tree and creates one container per directory plus one file
  document per supported file. Each item stores `sourcePath`.
- A full scan of a verified directory removes path-bound children that
  disappeared from disk or changed kind. A delegated AD scan without
  `settings` skips this removal step because its listing may be incomplete.
  Use an approved scheduled scan or rescan with both `sync` and `settings`
  to reconcile removals.
- Leaves user-created or legacy children without `sourcePath` alone until a
  unique name and kind match is found. For files, adoption also requires
  identical original bytes. A mismatch leaves the upload intact and reports
  `source_path_conflict`. Rename the file on disk before syncing again.
  Editing the upload’s display title leaves the original filename unchanged.
- Uses the same `DIRECTORY_MAX_FILES` (60,000) and `DIRECTORY_MAX_DEPTH` (8)
  bounds as `scanDirectory`/`estimatePathImport`: a directory beyond the depth
  cap is reported as `max_depth` and never creates an empty row. The file
  budget counts only rows this pass creates or updates, so unchanged files do
  not consume a slot; a file that would exceed it is reported as `max_files`
  before the pass stops.
- Records `lastDirectorySync` on the root and returns itemized
  `created`/`updated`/`unchanged`/`deleted`/`failed` outcomes.
- Status is `partial` when any item failed, `unchanged` when nothing changed,
  otherwise `synced`.

Flat directory job (`importDirectory` via `POST /bases/:id/import-directory`):

- Scans supported files recursively and returns `{ jobId, total }`
  immediately.
- Processes files with `importConcurrency` workers (default 2, clamp 1 to 8).
- Cancelling stops new files. Running files can finish unless processing
  is paused. See [Cancellation](#210-cancellation) for details.
- Skips a complete tracked file after verifying its source digest against the stored original. A changed or incomplete document goes through indexing again. If another job is still indexing a tracked file during recovery, the scan reports a partial result and retains the saved job for retry.
- Counts a duplicate-content error as skipped rather than failed.
- Records per-file errors in file order, up to the 50 shown in the pipeline
  snapshot.
- Emits an import-completion notification at the end.

Interrupted import resume (`import-resume.ts`):

- Both the flat job above and the directory-tree import (`importDirectoryTree`
  and the panel's Path/folder import through `importFromPath`) write one intent
  record per job at `<DSH_HOME>/storages/knowledge-resume/<jobId>.json` before
  reading source files. Single-file path imports and uploads use document
  recovery instead; they do not write this record.
- A record stores `kind` (`flat` or `tree`), base id, canonical real path, tree
  root id and parent (for `tree`), store/profile identity, and an attempt
  counter. Tree resume verifies the recorded `sourceId` still exists in the
  base, is a directory, and has the recorded canonical path; a stale identity
  drops the record instead of importing into the wrong tree.
- Boot waits for interrupted-document recovery to settle, then acquires a
  per-store resume lock. The plugin writes and flushes the complete lock
  record before creating the public name with an exclusive hard link.
  A lock is reclaimed when its owner PID is dead, when
  the live PID's process start identity no longer matches the one recorded in
  the lock (Linux `/proc/<pid>/stat` starttime, so a recycled PID cannot hold a
  crashed owner's lease forever), or when it is older than a day on another
  host. A separate SQLite write lock serializes the entire pass, including
  the interval when a stale lock has been moved aside for verification.
  Process exit releases the SQLite lock automatically.
  A record written by another store/profile is left untouched. A deleted base
  is permanent: its record is dropped with a warning. A base delete publishes a
  tombstone before waiting for the base lock, so a boot-resumed flat import
  cannot start (or queue) after the delete claims the base.
- The processing status for settings users includes `waitingForSignIn.jobs` and
  `waitingForSignIn.documents`. An AD reindex requested by a user waits for
  that account's settings and base access. Live file reads also require sync.
  A resumed rebuild reuses a document recovered during the same startup or
  sign-in. A folder scan checks both the live file and the recovered revision
  before skipping a second publication. A hard stop can still replay other
  work since the last root checkpoint. Automatic embedding backfill has no
  user sign-in requirement.
  New user jobs record whether they began in AD. Switching between AD and
  another sign-in mode suspends these jobs without using a retry. Older jobs
  without this information follow the current profile’s recovery rules.
- Directory resume reads the base's effective `resumeInterruptedOnStartup`.
  It is not bounded by `autoRepairMaxDocuments`, which exists for chunkless
  document repair and would otherwise block resumption of any large import.
  The skip is logged and the record is kept. Three failed attempts also stop
  automatic retries while keeping the record.
- A relative path, an existing path that is not a directory, or a malformed
  record is rejected. A missing or unreadable path is treated as transient:
  the record is kept and the error is logged for the next boot.
- Flat resume reports a busy tracked file as a failed item, marks the run
  partial and keeps the saved job for the next boot. For untracked files it
  can skip a matching digest on a complete document. SMB paths with their
  own access rules keep distinct source identities.
  If the same-hash row is incomplete or carries an embedding/parse error, resume
  reindexes it from the saved bytes and verifies the published digest. Changes
  to the other file on disk do not replace those bytes. A repair failure is
  recorded and the resume record is retained for the next boot. Tree resume
  re-enters `syncDirectorySource` under the base's directory lock and reuses the
  existing root; a file whose bytes match but whose row is incomplete is
  reindexed rather than reported `unchanged`.
- Completion or an explicit `cancelDirectoryImport` removes that job's record. A
  graceful host shutdown (shutdown signal) keeps it, as does a non-explicit
  cancellation (for example a base delete racing the job); the next boot drops a
  record whose base is gone. Corrupt JSON is renamed to `.corrupt-<timestamp>`;
  stale temp files are removed. Writes use
  an `O_EXCL|O_NOFOLLOW` temp file, are chmodded to 0600, and are renamed into
  place. The store checks the directory with `lstat` before listing records,
  reading individual records for lookup or retirement, and writing records.
  It refuses symbolic links and non-directories, sets mode 0700 on a new
  directory and warns if an existing directory allows group or other access.

URL (`addUrlDocument`, `refreshUrlDocument`):

- `fetchUrlDocument` accepts HTML, XHTML, Markdown, and Markdown-looking URLs
  served as `text/plain` or octet-stream.
- Redirects are followed manually for at most 5 hops. Each hop re-checks the
  protocol, the host deny-list, and literal private/loopback/link-local/
  CGNAT/reserved IP ranges.
- Each hostname must resolve entirely to permitted addresses. An internal
  company site can be unavailable to URL import even if it opens in a browser.
  The 30-second request budget includes waiting for name resolution.
- HTML is converted to Markdown with Turndown after removing scripts, styles,
  navigation, footers, asides, forms, iframes, SVG, and canvas; the regex text
  extractor is the fallback.
- The page title becomes the document title unless the caller supplied one.
  A supplied title sets `urlTitleOverride`, and later refreshes keep it.
- A URL document gets a Markdown raw snapshot (`<baseId>/<uuid>.md`).
- Refresh compares extracted text and title. Unchanged content only updates
  `urlCheckedAt` even with scheduling off. Changed content stages a new raw
  snapshot and publishes through the generation journal.
- Concurrent refreshes of one document share one task. A refresh requested
  while indexing throws `"<title>" is still being indexed`.
- The auto-refresh timer fires 5 minutes after startup, then hourly, and
  refreshes stale documents sequentially per base.

SharePoint/OneDrive:

- Creating a graph-backed base requires the `settings` permission and complete
  `sharepointTenantId`, `sharepointClientId`, and `sharepointClientSecret`.
- The target (site URL, OneDrive UPN, personal-site URL, or drive id) is
  resolved through Graph before the base is persisted.
- Run one manual delta pass with `POST /bases/:id/sharepoint/sync`. The caller
  needs `sync` and either `settings` or ownership of the private base.
  The optional integrity worker also runs a drive delta pass on its interval.
- Each run handles up to 100 pages and 2,000 items. Zero-byte files and files
  above 50 MiB are skipped. The sync removes any previous indexed copy and
  retries if removal fails. Only the current item metadata can confirm an
  empty or oversized file. A conflicting download keeps the old copy hidden
  and leaves the change pending for the next sync.
- An identical item refreshes permissions and path metadata. If its saved original is missing or corrupt, sync restores the downloaded bytes without repeating OCR. Changes to the filename or media type trigger reprocessing.
- A sync can add storage even when the owner's upload limit is full. The updated total counts toward future quota checks.
- Changed bytes reuse the existing document id, parse through the normal
  processor chain, and replace the previous raw copy.
- Deleted items remove chunks, raw bytes, the document row, and touch the base.
- A bounded run persists its continuation separately from the committed delta.
  If an item fails, the old delta remains authoritative while later pages
  are checked for access changes. Only a completed, successful pass commits.
  Replacements publish content and ACLs together. Named, non-expiring
  grants returned by Graph can be mapped to synchronized SIDs, including
  inherited grants. Invitations, links and expiring grants convey no access
  through a restricted base.
- Graph paging links must share the configured Graph origin and must not embed
  credentials.

### 2.5 Directory sync and scheduled modes

A directory container can carry a schedule of 0, 5, 15, or 60 minutes
(`setDirectorySyncInterval`). Only top-level path-bound directory containers
are eligible. The scheduler is a fixed-delay timer per source:

- The next run is armed only after the previous one settles.
- No catch-up burst after a restart.
- Timers are removed when the source or base is deleted and on teardown.
- A manual rescan and a scheduled run share the per-base directory sync lock,
  so two scans of one base cannot interleave.

A directory reindex with no mode set and a remembered `sourcePath` rescans
the directory, ingests new files and re-parses changed files. Only a full
scan of a verified directory can remove missing path-bound children.
Delegated scans preserve them. Legacy containers without `sourcePath` only reindex
their existing children.

`POST /bases/:id/source-path` repoints one top-level file or directory source.
AD requires both `settings` and `sync` for this operation.
The target must exist, be of the same kind, have a supported extension for a
file, and be free of source conflicts. The first binding of a manual file upload
requires a verified byte-for-byte match. The filename can differ. A file changes its source identity only
when the replacement raw copy, text and index are ready to publish together.
Moving a tracked directory runs a rescan. It reconciles descendants by relative
path and keeps an interrupted move retryable. A nested folder bound to a
different physical parent retains its own source through a move or reapproval. Binding a previously untracked
folder records its root for the next rescan. Graph items use Graph sync.

### 2.6 Idempotency, duplicates, and conflict strategy

There are two content identities:

| Field | Hash of | Checked when |
|---|---|---|
| `sourceHash` | Original uploaded bytes | Before parsing, for file uploads, path files, and SharePoint downloads. |
| `contentHash` | Extracted text | When detecting duplicate extracted text in ordinary local imports. |

SharePoint and OneDrive use the drive ID and item ID as their identity. Two
items with the same bytes can have separate permissions. The same item keeps
its document ID. Its index is reusable only when complete and when the bytes,
filename and MIME type still match. Path files with their own access checks
can also preserve separate copies.

For ordinary uploads, re-dropping identical bytes into the same base is a no-op that returns the
existing document with `skipped: true`. Identical extracted text from a
different source fails with a duplicate-content error; for queued uploads that
error marks the document failed rather than failing the batch.

Same-name conflict strategies for `addFileDocument` and `files-batch`:

| Strategy | Behavior |
|---|---|
| `rename` (default) | Appends `_1`, `_2`, ... before the extension until the name is free. |
| `replace` | Stages the replacement, publishes the new generation atomically and then removes superseded source material. |
| `keep` | Keeps the existing document and skips the incoming file (`skipped: true`). |
| `detect` | For one file, identical bytes return the existing document with `skipped: true` before the name check. A name collision with different bytes returns HTTP 409. |

Both `files-batch` and `import` validate supplied file data before adding
any documents or creating a default base. Empty files are rejected. The
browser file and folder pickers skip them with a warning.

For a batch, `detect` checks names against existing files and within the
batch first. Collisions return HTTP 200 with `status: "conflicts"` and no
additions. **For a preflight, send only names.** If any file lacks content,
a successful check returns `status: "clean"`. If all files include Base64
content and names are clear, the service starts importing immediately with
`rename`. Check the returned status before submitting more data.

### 2.7 Chunking and embedding

Chunk size and overlap are token budgets, not character counts. `chunkText`
estimates the document's characters per token and converts the budget to
characters, so Chinese and Latin text produce comparable token-sized chunks.

| Mode | Behavior |
|---|---|
| `smartChunk: true` (default) | Split into heading/section blocks, merge short paragraphs within a section, window oversized blocks at sentence and paragraph boundaries. Each chunk records its heading path. |
| `smartChunk: false` | Split at `chunkSeparator` only, then window oversized pieces. |
| `semanticChunk: true` | Split oversized paragraphs into windows before embedding, merge adjacent segments whose cosine is at least `semanticChunkThreshold` and whose combined size fits, and encode the final title and body directly. The mean vector only guides merging. |
| Structured MinerU result | `chunkParsedDocument` keeps table, heading, equation, image, and caption boundaries and maps source spans. |
| `chunkTokenLimit > 0` | Oversized passage bodies split again at preferred boundaries or between Unicode code points. The budget uses estimated tokens and excludes added context. |

Embedding:

- Provider `none` produces lexical-only chunks.
- Provider `local` runs in the child worker; provider `openai` uses an
  OpenAI-compatible embeddings endpoint; provider `ollama` uses `/api/embed`.
- The single local worker takes up to eight passages. On memory pressure
  it retries with smaller batches and remembers the reduced limit per model.
  The accelerator pool dispatches up to 128 passages across workers. Native
  CUDA defaults to 32 per worker and takes at most eight while sharing with
  resident OCR. See [worker scheduling](SCHEDULER.md) for device limits.
- Remote batches use `embeddingBatchSize` (default 32). A provider batch-size
  rejection halves the slice and retries.
- A local embed batch is ordered by estimated token length within the document
  to reduce padding, then mapped back to original chunk indexes.
- All vectors in a batch must have one width, and that width must match the
  width already stored for the same embedding model. A mismatch sets
  `errorCode: dimension_mismatch`.
- If embedding fails on the first import, the parsed text remains searchable
  by words. The document records `embeddingError` and either `dimension_mismatch`
  or `embedding_provider`. A failed rebuild preserves the prior searchable generation.

### 2.8 Atomic commit and staged generations

The settings panel warns when a populated base needs a rebuild to change its embedding provider, model or remote endpoint. A vector is usable only with its encoder identity. Remote identities include a
SHA-256 digest of the normalized server endpoint. Managed local workers pin the
model fingerprint across batches, pause, resume and publication. Search groups
bases by compatible identity, embeds the query for each group and merges ranks.
Equal vector widths alone cannot establish compatibility.

The generation path exists to make a document and its chunks appear together,
and to survive a crash mid-import.

- `stageDocumentGeneration(doc, chunks)` writes the candidate document header
  and chunk rows into `document_generation_stage` and
  `document_generation_chunk`. Staged rows are invisible to both retrieval
  lanes.
- Queued uploads and ordinary reindexes stage completed embedding batches.
  Upload replacements and Graph ingestion keep private batches in memory
  until publication. After a crash those batches need recomputing. Retry
  the replacement with the same file. Graph sync replays the pending delta.
- `commitDocumentGeneration` calls `publishDocumentGeneration`, which in one
  SQLite transaction deletes the old live chunks, inserts the final chunks,
  writes the candidate document row, writes the recovery journal row
  (`document_generation_commit`), and clears the staged rows. The journal
  acknowledgement runs after the commit; if it fails, the error is
  `DocumentGenerationCommitError` with `published: true`, and startup replay
  finishes the metadata side.
- The memory store mirrors the contract with a single synchronous replacement
  and a chunk-count assertion.

### 2.9 Retries

When a local queue fills or OCR lacks its GPU reserve, the document waits
with bounded backoff under its processing time budget. Deletion interrupts
the wait. The pause gate freezes the budget, drains parser attempts and
requires a successful worker shutdown before another resume. A failed
restart releases any workers it already opened. A wait for GPU capacity
does not count as another startup attempt.

If a self-hosted MinerU job was accepted but polling or downloading fails,
`poll_interrupted` keeps the job ID and the original file. Retrying the same
source checks that job again without a new submission. For an upload
replacement, the published original stays in place. Supply the same new
bytes and select **Replace** again to resume polling the replacement job.
See [MinerU recovery](mineru-self-hosted.md).

If a replacement finishes extraction but embedding or publication fails,
correct the error and choose **Replace** with the same file and processor
settings. The plugin reuses the saved result without another provider
request. The old document remains searchable until publication. Deleting
the old document also removes its saved replacement attempts.

For a tracked folder, SharePoint or OneDrive PDF, sync retries reuse the completed MinerU
result for the same source, file bytes and processor settings after an
update fails to publish. An explicit file reparse requests fresh extraction.
Graph also supports this recovery on first import and keeps the item hidden until
it publishes both the index and the current access list.

After MinerU returns a result, transient storage errors retry only the
local write. If it still fails, `result_not_saved` means the result was
received but could not be saved. Check available space and result size.
A known local job ID can be polled again. A new cloud submission requires
an explicit reparse and may incur another charge.

| Stage | Attempts | Delay | Notes |
|---|---|---|---|
| Local processor or queue admission | 3 | 200 ms, 400 ms, capped 2 s | Only transient codes and timeout/network-looking messages; terminal codes and aborts are not retried. |
| Save parsed output or final job record | 3 | 200 ms, 400 ms | Only transient storage errors. Validation and size errors stop immediately. |
| Embedding batch | 3 | 1 s, 2 s, capped 30 s | Batch-limit and out-of-memory errors are handled by resizing, not by this retry. |
| Remote rerank | 1 extra attempt | none | Local rerank is not retried at the call site. |
| Startup parse recovery | 3 lifetime attempts | none | A fourth attempt is refused with `recovery_limit_reached`. |
| SharePoint Graph reads and downloads | 1 extra attempt on HTTP 429 | `Retry-After` up to 15 s, or 1 s if absent | Within the request deadline. No retry for token requests or invalid or longer delays. Unresolved items keep the last committed cursor. |

### 2.10 Cancellation

- Deleting a base first marks its unfinished jobs cancelled, aborts every
  active processing and indexing controller, removes per-document progress,
  then takes the per-base directory lock and deletes rows.
- Cancelling a directory import or reindex job stops workers from claiming
  new files. Running files can normally finish. Cancelling while paused
  also stops work waiting at the pause gate. Resuming processing will
  leave that job cancelled. An atomic commit already underway can finish,
  and previously committed files remain available.
- `POST /documents/:id/cancel` aborts the parse controller and the indexing
  controller. For queued uploads it removes the pending task and saves the
  cancellation before responding, even during a pause. For active work the
  response acknowledges the abort request. The result reports whether a
  controller existed. During a same-name replacement, the original ID
  controls both writers. Cancelling the replacement keeps the earlier
  publication. A replacement already committed has its own ID.
- Deleting a document aborts its indexing and processing, removes it from the
  scheduler, then deletes raw bytes, chunks, artifacts, and the row.
- URL refresh tasks share the indexing controller, so deleting the document
  aborts the fetch.
- OCR and processor calls receive the abort signal and stop between pages or
  attempts.
- The OvisOCR3 installer cancels by aborting its process group.

### 2.11 OCR and scanned PDFs

Ingestion uses OvisOCR3. View-time bounding boxes can use Tesseract.
The old download and removal endpoints return `409 ocr_managed`.

The PDF worker inspects page text and painted content with MuPDF. The legacy PDF.js reader is a fallback for damaged files. The worker considers the union of visible image footprints, sparse native lines and significant vector drawings. Small logos and blank separators can remain native. An affected page triggers OCR
before any whole-document text or glyph reconstruction can be accepted.

For fragmented text, the parser tries layout reconstruction with pdfjs glyph
positions. It can use OCR or `@firecrawl/anydoc` when a text layer is unusable.
If both page readers fail on a multi-page PDF, the parser requires OCR coverage
of the entire source.

OCR readiness (`isOcrReady`) is filesystem discovery with a 30-second cache. It
prefers a managed install under the configured root and falls back to the
legacy `knowledge-markdown-v1/ocr/ocr3` install, which is never written or
removed. Legacy detection checks the executable Python interpreter and nonempty, readable CLI, marker and weights. A partial layout leaves managed installation available.

Managed install:

- Pinned release metadata in `src/runtime/ocr3/release.json`: worker wheel
  SHA-256 and byte size, model revision, model weight SHA-256 and byte size,
  manifest URL, hardware pin.
- Pinned bootstrap in `src/runtime/ocr3/bootstrap.json`: uv 0.13.9, Python
  3.12.15, platform `linux-x86_64`, SHA-256 and byte size.
- Requires Linux x86-64 (`platformSupported`). Install status reports `supported`. Unsupported hosts retain cleanup controls and return 409 for install requests.
  `unsupported_platform`.
- Creates a staging directory, a private venv with uv, installs the pinned
  worker and inference requirements, verifies the model, runs the pipeline
  setup check, moves the staging release into `releases/<worker sha256>/`
  and publishes the `runtime.json` receipt last.
- Install and removal take an exclusive SQLite lock in the sibling
  `.<directory>.ocr3-lock.sqlite` file. Each managed scan holds a shared
  read lock from admission through completion, including across plugin
  instances. Leave the file in place. Closing the connection or exiting
  releases the lock. Active scans block runtime changes. A rejected duplicate install leaves
  the current worker running.
- Readiness requires the receipt to match the pin, the interpreter and model
  paths to stay inside the managed tree, the expected files to exist, and the
  recorded size/mtime identities to still match.
- States: `idle`, `downloading`, `verifying`, `installing`, `finalizing`, `ready`, `error`.
  Progress is byte-based for the pinned payload plus the model weight.
- Remove deletes only a managed install and refuses while an install runs. A
  detected legacy install is reported as ready with no remove action.
- Changing `ocrInstallDir` while an install runs is refused with 409
  `install_running`.
- A configured root is rejected (400 `invalid_root`) if it is the filesystem
  root, too close to it, DSH home, the storages directory, the legacy install,
  or overlaps those paths through symlinks.

The built-in parser inspects each page before OCR. On a mixed PDF it copies just the scanned pages into a temporary PDF and sets `ocr_only` to true. A scan-only PDF also forces OCR. If the fallback inspector cannot isolate a subset, the adapter can submit the original file. The service maps recognized pages back to their original page numbers, retains native text and restores missing text lines without repeating a header or footer already recognized on its own line. The worker has a 15-minute deadline and a 64 MiB reply limit.

The adapter checks the result status, page count, unique one-based page
numbers, completion flags and text. Empty results need a confirmed native
blank page. A missing scan or an inconsistent report fails with `ocr_incomplete`.
A failed import never publishes a native-only subset as a complete generation.
A worker that times out or sends a malformed report is retired.

The parser marks page boundaries with a temporary random token. It converts
those boundaries to zero-based `pageIndex` values in parsed blocks and chunk
source spans. The token is removed from stored and displayed text. Literal
page comments in source files remain ordinary content.

### 2.12 Progress, pipeline, and ETA

| Surface | Data |
|---|---|
| `GET /knowledge/pipeline?baseId=` | Processing state, scanning, import, reindex, active work, published chunk and vector counts, and repairable documents. |
| `GET /knowledge/imports` | All live and recent background jobs with base, kind, imported, skipped, total, current, error count, done, cancelled, start time, and `queuePosition` (1-based among visible active jobs across bases by start time, null when finished). |
| `GET /knowledge/indexing-status` | Live phase (`scanning` for a directory, `parsing` or `embedding` for a document), progress, current processing stage, 100% for 60 s after a successful embedding publication (including cache hits), and terminal failures for 10 minutes. |
| `GET /knowledge/import-directory/:jobId` | One import job record. |
| `GET /knowledge/reindex/:jobId` | One reindex job record. |

`cancelCleanupPending: true` means the job has been told to stop and the
checkpoint removal is unconfirmed. A failed cleanup sets `partial: true`.
Retry cancellation before restarting, even if `done` and `cancelled` are true.
The service tries to disable replay if it cannot remove the checkpoint.

ETA uses completed outcomes per second, excluding time spent paused.
`doneCount` includes imported, skipped and failed items, capped at the job
total. The ETA is absent for a paused, finished or cancelled job and before
the first outcome. `failed` is the full count and `errors` samples up to 50.

The header shows processing status and offers the administrator
**Pause all** or **Resume all**. While a poll is pending the panel skips
the next two-second tick. A base switch cancels the previous request.
A response started before a confirmed control action cannot overwrite it.

The panel shows scan, import, reindex, parsing and actual vector coverage.
Checkpoint issues appear in `reindex.warnings` and in partial job notices.
They leave document success and failure counts unchanged.
The panel displays scan warnings separately from the failure count and examples
from at most three files. The `embedding.canRepair` flag requires settings
permission and, for AD repairs that read live paths, sync permission.
**Rebuild missing chunks** targets repairable documents only. A completed
empty document and a terminal parse failure never trigger this prompt.
AD totals use visible document headers and indexed chunk counts.

### 2.13 Failure states

Document-level failure classes (`errorCode`):

| Code | Meaning |
|---|---|
| `interrupted` | Import aborted by shutdown, or auto-resume disabled and the row marked for manual retry. |
| `dimension_mismatch` | Embedding width differs from the width stored for the model; rebuild the base. |
| `parse_failed` | Source could not be parsed after the processor chain. The raw copy is retained. |
| `embedding_provider` | Embedding provider or local model failed; the document is lexical-only. |

Document list status:

- `directory` containers have no status.
- `failed` when `embeddingError` is set.
- `processing` when an active indexing entry exists.
- `completed` when every chunk has a vector, or when the document completed
  with an intentionally empty index (`chunkCount: 0`, `incomplete: false`,
  rawText present, no error).
- A completed lexical index is ready when the base has embeddings disabled.
  Its `embedded` flag stays false. Pending means indexing is still outstanding.

### 2.14 Global processing pause

For `phase: running` the header says **Enabled** unless the panel sees an active job, document or worker queue, in which case it says **Running**. Neither label guarantees vector coverage. The remaining labels are **Stopping…**, **Stop failed**, **Paused** and **Resuming…** for `draining`, `stop_failed`, `released` and `resuming`. A true `paused` flag closes
admission. Only `released` confirms shutdown. **Retry stop** repeats the pause
without reopening admission after a failure. A settings administrator
can pause every base from that header, including when no base is selected.
Readers see the state on bases they can read. Controls reflect the server's
acknowledged state.

| Route | Result |
|---|---|
| `GET /knowledge/processing` | Pause state and time, active job counts and embedding configuration. Multi-lane pools include per-worker backend, completion, pending and availability data. |
| `POST /knowledge/processing/pause` | Returns `{paused: true, disposedEmbedder}` after local worker shutdown. |
| `POST /knowledge/processing/resume` | Returns `{paused: false, embedderRestored}`. Workers load lazily. |

`embedding.workers` reports whether the service holds an accelerator wrapper.
It does not count live processes. A single iGPU or NPU wrapper has no lane
breakdown. Standalone CPU ONNX can be active with `workers: false`. On pause,
`disposedEmbedder` refers to the accelerator wrapper only. Pause also drains
the standalone CPU worker and other managed local workers.

All three routes require `settings`. Both POST requests require
`x-dsh-knowledge-management: 1` in every authentication mode. While paused, new processing requests receive
HTTP 409 with `error.code = "processing_paused"`. Existing imports, OCR,
embedding and reindex operations retain their cursors and document ownership.
The gate interrupts repeatable inference work and lets an atomic write finish.
It releases OpenVINO, CUDA, ONNX, local reranking, parsing and OCR workers.
Search continues in lexical mode without reranking. Resume retries interrupted
local work under its original job ID. Remote submissions already accepted
are allowed to settle without replay. The service suspends polling, retains
accepted task IDs and freezes processing timeouts. Restart cancelled model
downloads explicitly. Explicit cancellation and deletion still apply.

Each mounted service owns its inference, parsing and model-management workers.
When two mounts overlap during reload, pausing or unloading the old mount leaves the new one running.
The local OCR engines take turns on the same physical CUDA device and notify every embedding pool when a scan needs GPU memory.

Pause state lives in the server process. A restart starts unpaused and uses
the normal durable import recovery rules.

## 3. Storage and durability

### 3.1 Domain unit

`knowledgeDomainSpec` version 0 (`src/knowledge/domain.ts`):

| Table | Key | Value |
|---|---|---|
| `bases` | base id | Full `KnowledgeBase`, zod-validated at the durable boundary. |
| `documents` | document id | Legacy rows only. Read once by the migration, then cleared. Kept in the spec so old files still validate. |
| global slot | n/a | `overrides`, `groups`, optional `groupChange`, `enabled`, `enabledBaseIds`, `defaultBaseId`, `defaultBaseCleared`, `storageIdentity`, `adminPasswordHash`. Initial value: `overrides: {}`, `enabled: true`, `enabledBaseIds: []`. |

All metadata writes go through `MetadataWriter` (`metadata-write.ts`), a single
queue that serializes puts and deletes. Transient `EPERM`, `EBUSY`, and
`EACCES` failures retry after 20, 50, 100, 200, and 400 ms. A persistent I/O
failure raises `MetadataWriteError` and the previous metadata is retained.

### 3.2 SQLite schema

The chunk database is opened with WAL, `synchronous=NORMAL`,
`foreign_keys=OFF`, `busy_timeout=5000`, and a SQL function
`knowledge_before_deadline` that aborts long scans at an absolute deadline.

| Table | Columns and role |
|---|---|
| `chunk` | `chunk_id` PK, `doc_id`, `base_id`, `idx`, `text`, `search_text`, `heading`, `heading_separator`, `context`, `embedding` (float32 little-endian BLOB), `embedding_model`, `embedding_text_hash`, `fts_rowid`, `source_spans` JSON, `processing_revision`. Indexes on `doc_id`, `base_id`, `(embedding_text_hash, embedding_model)`, unique `fts_rowid`. |
| `chunk_fts` | External-content FTS5 over `search_text`, trigram tokenizer, `content_rowid='fts_rowid'`, kept in sync by insert, delete, and update triggers. |
| `document` | `id` PK, `base_id`, `payload` (whole `KnowledgeDocument` JSON), `created_at`, `updated_at`. Index on `base_id`. |
| `document_generation_stage` | `doc_id` PK, `base_id`, `revision`, `next_document` JSON. Candidate header during an import. |
| `document_generation_chunk` | `doc_id`, `chunk_id`, `chunk_json`, `embedding_text_hash`, `embedding_model`, `embedding`; primary key `(doc_id, chunk_id)`. Staged chunks, invisible to retrieval. |
| `document_generation_commit` | `doc_id` PK, `base_id`, `previous_created_at`, `next_document` JSON. Recovery journal for a published generation. |
| `chunk_meta` | `key` PK, `value`. Migration markers. |
| `passage_count_base` | `base_id` primary key and `n` published passages. |
| `passage_count_doc` | `base_id` and `doc_id` form the primary key. `n` counts published passages for that document. |
| `auth_event` | Auto-incrementing `id`, `user_id`, `kind`, `ok`, `detail` and `at`. The descending time index supports recent sign-in history. |
| `research_usage` | One row per completed research turn. `run_id` is a digest of the session and submission IDs. `user_id` is nullable. `at` is the completion time. The admin `GET /knowledge/usage` response groups counts by user in `research`. |
| `usage_event` | `user_id`, `kind`, `at`, `tokens`, `ms`; index on `(user_id, at)`. |
| `notification` | `id` PK, `user_id`, `kind`, `title`, `body`, `at`, `read`; index on `(user_id, at)`. |
| `managed_user` | `user_id` PK, `disabled`, `storage_limit_bytes`, `updated_at`. |

`chunk_bundles` from the earlier layout is migrated into `chunk` and dropped.

### 3.3 Migration markers and one-time migrations

| Migration | Trigger | Marker or signal |
|---|---|---|
| Chunk bundles to per-chunk rows | `chunk_bundles` table exists | Table dropped after copy |
| Embedding text hash column | Column missing | Column added; hashes backfilled from `search_text` |
| Published passage counts | `passage_counts` missing or different from `1` | Build both count tables from published chunks, install insert, delete and move triggers and set the marker in one transaction. |
| Sign-in history | Table or time index absent | Create the missing object on open. No migration marker is required. |
| FTS update guard | `fts_update_guard` missing or different from `1` | Update the search index only when `search_text` changes, then record the migration. |
| FTS stable surrogate key | `fts_rowid_migrated` not `1` | Marker written in the same transaction as the FTS rebuild |
| Evidence columns | `source_spans`, `processing_revision` or `heading_separator` missing | Columns added; generation tables created |
| Domain documents to SQLite | `documents-migrated` not `1` | Marker set after a batched, idempotent upsert; legacy rows cleared |
| Legacy JSON chunks to SQLite | `knowledge.json` has `tables.chunks` | Per-document guard: a document whose chunks already exist is skipped |

The migration copies legacy document IDs missing from SQLite in batches of
500. An existing SQLite row stays authoritative. Before recording completion
and clearing the legacy unit, the migration verifies that each legacy ID is
present. Equal row counts alone cannot establish that.

The legacy chunk migration is resumable per document: it reads the JSON file,
groups chunks by document, skips documents that already have chunk rows, and
inserts the rest. A crash resumes the documents it never reached.

### 3.4 Generation journal and recovery

Startup first checks the database identity and catalog. If the catalog
omits a base with saved content, startup preserves its published and staged
generations and stops library operations. Restore the matching catalog and
database. A recorded base deletion in the paired store is the exception.
An empty document inventory for a base with saved passages or recovery
records also stops recovery.

Within a verified live base, before any import resumes:

1. `recoverDocumentGenerations` scans `document_generation_commit`.
   - If an individual document is missing, delete its chunks and discard
     its generation records.
   - If the live document's `baseId` or `createdAt` no longer matches the
     journal: discard the published generation (delete chunks with that
     revision) and clear the journal.
   - Otherwise: write the journal's candidate document row and acknowledge.
2. Staged generation headers whose target row, `baseId` or
   `createdAt` no longer match are discarded.

This is what makes "document marked ready" and "chunks published" the same
transaction. A crash between publication and metadata acknowledgement is
replayed idempotently.

### 3.5 Startup recovery guards

`openStore` supplies the actual chunk counts and the time recovery starts,
after journal cleanup. If the service needs a separate recovery pass it
takes a fresh cutoff. Only the remaining zero-chunk cases use the cutoff.
The comparison uses `updatedAt` or, when absent, `createdAt`.

| Condition | Action |
|---|---|
| The domain identity differs from SQLite, or the catalog omits an indexed base | Suspend library operations and preserve the data until the matching backup is restored. |
| Removal count reaches `max(50, 10% of documents)` | Stop removing placeholders. |
| A durable deletion record exists and its base is absent from the paired catalog | Finish the recorded base deletion. |
| Published generation is awaiting metadata | Skip; the journal pass owns it. |
| `sourceType: 'directory'` | Skip. |
| A completed empty index or a withheld first Graph item without a source digest | Keep for its owning operation. |
| `errorCode: 'parse_failed'` | Skip settled failures. A legacy incomplete reindex with a staged processing revision resumes. If the saved extraction is missing or its settings changed, the current processor can run again and incur charges. Set `resumeInterruptedOnStartup` to `false` on that base to require manual recovery. |
| Settled failure (`embeddingError` or other `errorCode`) without `incomplete` | Skip; terminal until an explicit retry. |
| `incomplete: true` with rawText or rawFilePath | Resume. |
| Some chunks exist but fewer than recorded, and a stored source is available | Resume regardless of timestamp. |
| Other rows with chunks | Keep. |
| Remaining zero-chunk row dated at or after the recovery cutoff | Keep. |
| Older zero-chunk row with stored text or original bytes | Resume. |
| No chunks or stored source, but a linked path, URL, Graph identity, staged work, processing record, prior index marker or failure remains | Keep the row for its owning sync or manual recovery. |
| Empty placeholder without any of those records that predates the cutoff | Remove within the cleanup limit, even if marked incomplete. |

After removals, `reconcileChunkCounts` writes the actual chunk count onto any
document whose metadata drifted.

The same pass handles legacy chunkless sources and interrupted documents.
Each base can opt out via `resumeInterruptedOnStartup` or defer work above
its effective `autoRepairMaxDocuments` limit. The profile limit applies to
the combined eligible rows. Each limit defaults to 2,000 and zero disables
that limit. Only affected rows enter the background pool. The workers use
the base’s import concurrency. Healthy files do not need a new generation.

`resumeInterruptedDocuments` runs in the background. A document with only a
raw file is re-parsed through the base's configured processor chain and
re-ingested. A document with rawText or a staged generation is resumed; hash
reuse re-embeds only the batches that never landed. An AD import awaiting its original account remains incomplete. If startup
recovery was disabled, enable it, restart the profile and sign in with that
account. See the [recovery guide](USAGE.md#77-recovery-from-an-interrupted-import).
A terminal processing failure records
`errorCode: parse_failed` when there is no rawText, otherwise
`embedding_provider`, and clears `incomplete` so the row is not retried every
boot.

### 3.6 Orphan cleanup

- `reconcileOrphanChunks` removes chunk sets whose document row no longer exists in a verified base. It refuses when the document table is empty and the orphan
  count is positive. It also refuses a single pass larger than
  `max(50, 10% of documents)`.
- `reconcileOrphanRaws` removes raw files not referenced by a live document or
  a valid staged header. It has the same guards and ceiling as the chunk pass:
  it refuses when the document table is empty while raw files exist, refuses
  when base metadata is empty but chunk rows exist, and refuses a single pass
  larger than `max(50, 10% of documents)`. For either warning, follow
  [When orphan cleanup stops](it-runbook.md#when-orphan-cleanup-stops).
- `reconcileAfterDelete` runs the chunk pass and space reclamation after every
  document or base delete.
- Artifact cleanup is detached from readiness: four workers scan live documents
  and delete revision directories older than seven days, re-resolving
  live/staged revision pins immediately before deletion.

### 3.7 Caches and limits

| Cache | Key | Limit | Invalidation |
|---|---|---|---|
| Document payload cache | document id | 1,000 entries and 64 MiB LRU | `PRAGMA data_version` change from another connection; own writes update in place |
| Vector cache | base and document ID | Shared 1 GiB by default (`KB_VECTOR_CACHE_BYTES`) across at most 128 bases | Publication, deletion and cross-connection `data_version` changes |
| Binary coarse cache | base, document and width | One sign bit per dimension with exact rescoring | Same invalidation rules |
| Query vector cache | runtime fingerprint, provider, base URL, model, query | 256 entries LRU | Process-local with no TTL |
| OCR discovery | `DSH_HOME`, configured root generation | one install | 30 s cache; reset after install |
| ACL decisions | user, session ticket, probe digest | 50,000 entries, oldest insertion evicted first | 60 s TTL; `access.clear()` on base config changes |
| Auto-retrieve history | agent id | 2 recent queries, 50 injected chunk ids | Agent disposal or service teardown |

Publication updates the affected document's segments. A legacy batch upsert
can move chunk IDs between bases and invalidates all cached segments.
A cold cache streams vector columns only. Above 400,000 vectors in a base
by default (`KB_VECTOR_CACHE_LIMIT`), the cache changes representation.
The byte limit can bind sooner, especially with wide vectors. A later query
can reuse a cached prefix while the underlying snapshot stays unchanged.
Pages beyond the budget are streamed again from the end of that prefix,
even if an earlier search timed out much further into the uncached tail.

### 3.8 Delete and space reclamation

A durable base deletion cancels jobs, records the intent and removes the
catalog entry. If that write fails, the default base and schedules stay in
place. After removal, the store clears the default if needed, deletes rows
and journals in batches, removes chunks and tries to clear raw files and
artifacts. The service releases quota and drops schedules once the catalog
entry is gone, even if cleanup needs another attempt at startup.

A document delete checks recursive confirmation, stops active work and
deletes children first. SQLite removes the document, passages and generation
journals in one transaction that also records private files for removal.
Cleanup follows the commit. Locked files are retried on startup, even when
the last document was deleted. Unrelated documents remain available. Bulk delete folds the selection to outermost roots,
preflights every root before the first write, and reports the number of
documents removed and the number of roots.

`reclaimSpace` runs after a delete:

1. `wal_checkpoint(TRUNCATE)`.
2. Read `page_size`, `page_count`, and `freelist_count`.
3. If freelist is at least 20 percent of the file and at least 8 MiB, run FTS
   `optimize`, checkpoint, `VACUUM`, and checkpoint again.
4. Return whether a VACUUM ran and the bytes reclaimed.

Below both thresholds it only truncates the WAL. Failures are warnings; a
delete never reports failure because reclamation failed.

### 3.9 Backup and restore

**Export base** in a base's menu creates an unencrypted `.tar.7z` snapshot
in a chosen indexer directory. The panel estimates the size, shows progress
and offers cancellation. The export pauses processing across bases and
preserves a previous pause. External originals remain references. See
[archive contents and API](USAGE.md#export-one-base). Full service recovery
still needs a coordinated backup.

Stop the profile and copy the domain unit (bases, settings, admin hash and database identity), the SQLite database and its sidecars, the ownership receipt, originals, artifact directories, job records and any `knowledge-stores` directories as one set. Restore them together, preserving the database filename. Copying only the main database while WAL is active can lose recent writes. Startup checks the database identity and base inventory before recovery. Files from different dates can still share an identity. Always verify a restore in an isolated profile. Saved directory and reindex jobs only resume with both the same absolute `DSH_HOME` and the same absolute database path. For a relocated store, [check bindings and start new work](USAGE.md#76-backup-and-restore).

### 3.10 Multi-process caveats

The SQLite layer supports multiple connections and uses `data_version` to
invalidate caches. The domain unit does not have a cross-process version check,
and global writes are read-modify-write serialized only inside one process.
Two profiles sharing one `DSH_HOME` can clobber base and configuration updates,
run duplicate directory syncs, and keep independent session registries (sessions
are process-local, so each process has its own). Directory-import resume uses a
per-store lease and a SQLite lock to serialize startup recovery. Other shared
writes remain unsafe. The repository guidance is one `DSH_HOME` per security domain or a
single profile.

---

## 4. Retrieval

### 4.1 Modes and lanes

`SearchMode` is `auto`, `hybrid`, `vector`, or `lexical`.

| Requested mode | Lexical lane | Vector lane | Effective result |
|---|---|---|---|
| `lexical` | Yes | No | Lexical scores. |
| `vector` | No | Yes | Cosine similarity. |
| `hybrid` | Yes | Yes | RRF fusion when both succeed; vector only if lexical fails; lexical only if the vector lane fails. |
| `auto` | Yes | When the provider is not `none` and the query vector is available | Hybrid when both lanes succeed, vector when only vector succeeds, lexical otherwise. |

The vector lane needs an embedding provider other than `none` and a query
vector of the same width as stored vectors. Local and remote query embedding
failures are logged. Auto and hybrid searches can still return word matches
with an `embedding_unavailable` warning. A local log entry distinguishes a
missing model from a runtime failure. Cancellation stops the search.

A requested `vector` search is the exception to fallback: it does not run the
lexical lane, so a failed query embedding or vector lane returns no hits. The
effective mode remains `vector` even for an empty result. During a processing
pause the service explicitly switches to lexical search.

The SQLite lexical lane recognizes letters, numbers and underscores.
Queries without any such tokens (for example, `!!!`) return no matches.
When tokens exist but none can use the trigram index, every token must
match the text or context by substring. This LIKE scan prefers shorter text
with score `1024 / (1024 + max(1, length))`.

Otherwise FTS5 MATCH uses up to 64 distinct terms. In a mixed query,
short tokens add required substring filters on the text, except for
common lowercase English words such as `be` and `in`. Uppercase codes like
`IN` keep their filters. If the combination returns no matches, SQLite
retries without the short-token filters.

For word-based queries the SQLite store also retrieves candidates from a
Unicode word index. The first open builds it from stored search text in a
transaction, without OCR or embedding changes. Allow time and disk space
for this step on large libraries. Both indexes follow edits, deletes and
the same stable passage IDs through compaction. Each pool applies the same
document and library filters before taking the best matches. A bounded
length adjustment reduces the bias toward very short fragments when
ranking longer scanned pages. Terms appearing in fewer than one percent
of passages get extra weight if they are within five times the rarest
matched frequency or occur in at most one passage per thousand. Words
with zero hits cannot set that threshold.

At 50,000 passages, a word-only search can focus on those distinctive
terms if they already supply at least ten eligible passages (or the
requested limit when smaller). Otherwise it retains the broader search.
Numeric and mixed-script queries keep their trigram candidates. Scores
also consider other query words in the same sentence within 140 characters
of a distinctive word. A matching heading helps distinguish the subject
of a document from a passing reference. Timing questions favor dates tied
to milestones and intervals tied to other events over incidental dates.
This step runs before the final result limit and considers up to 160
candidates, or the requested number if higher. A passage can occupy only
one slot. The model receives general guidance to look up missing conditions
separately. Neither the ranking nor the instructions depend on filenames,
library names or a particular expected answer.

### 4.2 Candidate pools and RRF

For a single query with the SQLite lane:

- Candidate pool per lane: `min(max(topK * 4, 20), 200)`.
- Hybrid fusion uses reciprocal rank fusion with `k = 60`, weight
  `rrfVectorWeight` for vectors and 1 for the lexical ranking. When stronger
  and weaker hits compete, whole-word hits scoring at least 2 before
  normalization and at least 80% of the best word score get a separate
  vote with weight 1. This keeps newly published exact
  matches competitive while their embeddings are pending.
- Fused scores are divided by the maximum possible fused score
  `sum(active weights) / (k + 1)` so the result is comparable to 1.
- Strong whole-word matches receive part of the remaining gap to 1
  in proportion to their strength and the lexical share of fusion.
  Vector-only searches continue to use cosine similarity.
- Hits are sorted by fused score; the top K are kept after the rerank and
  threshold stages.

For the in-memory store path (no retrieval lane), the pure `rank()` function
computes BM25 over all chunks in scope, weights RRF at `k = 60` with `[rrfVectorWeight, 1]` for vector and lexical results, and
excludes lexical nonmatches before fusion. The service applies the same
threshold rules as the SQLite path. A memory store requires explicit opt-in.

### 4.3 Thresholds and MMR

- `similarityThreshold` applies only to vector-mode cosine scores and to
  reranked relevance scores. This includes cosine scores when a failed keyword search leaves only vector results. Hybrid RRF scores and raw BM25 scores are never
  thresholded, because their scales are not comparable.
- In a multi-query search, each variant thresholds its own lane scores before
  fusion; the fused RRF score is not thresholded again unless the reranker ran.
- `mmrDiversity` greater than 0 enables maximal marginal relevance. The
  request flag `mmr: true` alone does not, because the code requires a positive
  configured weight and a query vector. The weight multiplies relevance.
  Smaller positive values penalize similar results more strongly. At 1
  there is no similarity penalty and the original ranking stays intact.
  Hits without a compatible vector retain their fused rank at every weight.
  MMR targets `max(topK * 3, 12)`
  results.
- `siblingChunks` controls the context radius attached to each hit. The
  context window is capped at 768 estimated tokens for search results and 352
  for rerank input.

### 4.4 Reranking

A reranker is configured when `rerankModel` is non-empty:

- A model id starting with `local:` selects the local cross-encoder. Anything
  else posts to `{rerankBaseUrl}/rerank` with `model`, `query`, `documents`,
  `top_n`, and an optional API key.
- Candidate cap: `cap = rerankCandidates ?? 0`; `limit = cap > 0 ?
  max(topK, cap) : input.length`. Zero means every candidate in the pool. A
  per-base cap below Top K therefore cannot shrink the pass below Top K.
- At the default setting of 0, each search lane can contribute up to
  `min(200, max(20, 4 × topK))` candidates. Hybrid search merges both lists
  by passage ID. With no overlap or diversity reduction it can send up to
  40 passages at Top K 4 or 400 at Top K 50 in one search round.
- A reranked hit is re-sorted by rerank score with original order as the
  tie-breaker. If the reranker returns no scored candidates, the original
  order is retained and the status is `degraded`.
- With no enabled model, the `rerank` field is absent. A configured reranker
  can report `applied`, `not_needed` (fewer than two candidates), `skipped` (a readiness, queue, or circuit gate refused before any
  work), `degraded` (attempted and failed).
- Skipped codes: `model_not_downloaded`, `model_checking`, `model_unhealthy`,
  `unsupported_model`, `circuit_open`, `busy`. Other errors are degraded.
- Remote timeout is 60 s per explicit search, with one retry and a shared
  deadline. Local timeout is `localRerankTimeoutMs` (10 to 300 s, includes
  queue wait) plus 120 s of load allowance when the local child is cold.
  Recall Test and split chat searches have a 60-second total deadline.
  The reranker uses the remaining time less two seconds for returning
  the original ranking and a warning if scoring times out.
- Local rerank uses a single child, a queue of 16, a three-failure circuit
  breaker with a five-minute cooldown, and one half-open probe.
- The local child releases its model after `localWorkerIdleTimeoutMs` (default
  60 s) and is disposed on teardown.

Rerank error details carry a code, message, retryable flag, and action:
`download_model`, `run_self_test`, `check_config`, or `retry_later`.

### 4.5 Context windows

Search hits carry a `ContextWindow`:

- `anchor` is the hit chunk, clipped to the token budget.
- `before` and `after` are neighboring chunks within `siblingChunks`, ordered.
- Each excerpt reports `textStart` and `textEnd` offsets into the canonical
  chunk text, `truncatedStart`, `truncatedEnd`, and any source spans.
- `estimatedTokens`, `hasMoreBefore`, and `hasMoreAfter` describe the window.
- `siblingContext` is retained as a deprecated concatenated string.

`knowledge_get_document` in context mode uses the same assembler with
caller-chosen `before`, `after`, `maxTokens`, `focus`, and `crossHeading`.
`focus` centers an oversized anchor on a query or identifier; `crossHeading`
allows neighbors across heading boundaries.

### 4.6 Multi-query retrieval

- `POST /knowledge/search` accepts a `queries` array of up to 16 strings, each
  up to 2,000 characters.
- `knowledge_search` accepts `keywords` and `extraQueries`, combines them, and
  passes at most three.
- The search engine normalizes, trims, deduplicates case-insensitively, and
  caps the total variant list at four (primary plus three).
- When combining rankings, each variant retrieves up to
  `min(50, max(topK * 2, 12))` hits per encoder group. A passage belongs
  to one group, so other groups do not affect its maximum possible score.
- The variant rankings are fused with unweighted RRF at `k = 60`, normalized
  by `variantCount / (k + 1)`, then the reranker runs once on the fused list.
- A reranked fused list is thresholded; an unreranked fused list is not.

### 4.7 ACL filtering in retrieval

AD searches and searches that include a Graph drive use permission checks
before ranking. The drive publication filter applies even in `none` and
`local` modes. Local searches also respect private base ownership.

- Enumerates every document in the requested scope, calls `access.allowed`,
  intersects the request filter with the allowed ids, then searches.
- Reports `acl.mode: 'prefilter'` and elapsed time. Settings administrators see
  document counts in `checked` and `hidden`. Other signed-in readers see a
  zero or one in each field indicating whether any document was checked or hidden.
- Avoids hidden documents consuming retrieval seats; cost scales with the
  whole scope on a cold cache.
- The alternative rank-first strategy was removed: it sent forbidden passages
  to the reranker and exposed their titles through the score path.

Sharing opens current, bound publications to authenticated readers. Detached, mismatched, or reconciling Graph drives remain withheld until the binding is valid. A Graph base is visible in the
base list but its documents are filtered individually by their ACL snapshot.

### 4.8 Automatic retrieval

`buildAutoRetrieveMessage` runs in the `agent/pre-step` hook after the claimed
user messages, and folds one background user message after the last claimed
message.

Gates, in order:

1. Knowledge invocation enabled, `autoRetrieve` true, mode not `manual`.
2. At least one enabled base with `autoRetrieve` true and
   `autoRetrieveWeight > 0`.
3. If the message names a base, that base must be enabled and opted in;
   otherwise the turn is skipped rather than searching other bases.
4. Query planning produces a cleaned primary query and, for short deictic
   follow-ups, one history-enhanced variant.
5. Retrieval intent: at least one topic keyword (CJK bigram or Latin word of
   three or more letters) or a strict identifier, and not repetitive filler.
6. Mode `first` injects only once per agent. The history tracks a 5-minute
   interval per agent. Inside that window, a same-topic follow-up is limited to
   one new delta; a new topic may still inject with the adaptive count.

Retrieval:

- Mode is forced to `lexical`; the configured reranker is explicitly skipped
  during search.
- Candidate pool is 12 hits.
- A wall-clock budget of 4 seconds covers the search and an optional remote
  rerank.
- Automatic retrieval remembers up to 50 delivered passage IDs per agent.
  It excludes these before selecting the 12 candidates. Text cut entirely
  from the message remains eligible on a later turn.
- A passage, title or heading must share a query keyword. Every strict identifier
  must appear in the visible passage itself. A matching base name, filename or
  citation link cannot supply a missing identifier. A compound base name used
  to scope a separate question is treated as a collection name.
- Automatic reranking requires at least two candidates, active processing,
  time remaining and a remote model. A named base uses its effective settings.
  Cross-base retrieval uses the global model when set. Otherwise every
  participating base must agree on the model, endpoint and API key. A missing
  model or disagreement skips reranking. Local models are skipped here to
  avoid loading a model on every message.
- Adaptive count: 1 for a single hit; 1 when the second score is below half
  the top; up to 6 when more than three hits are within 90 percent of the top;
  otherwise 3 (capped by available hits).
- Per-base seat cap: `autoRetrieveWeight` (0 to 5, default 3), applied after
  relevance checks. For a short follow-up with two query variants, the
  strongest BM25 match for each passage determines eligibility. Fused rank
  orders the eligible passages. An exact passage match for a standalone ID
  or a complete Chinese phrase of at least four Han characters moves its
  lexical score halfway toward 1, including on a question-word retry.
  The leading lexical score must reach 0.12. Below 0.24
  it must also be at least 1.2 times the runner-up, if present. Other hits
  need 60 percent of the leading score, which can be below 0.12. After
  reranking, each hit needs a score of 0.3 instead of the lexical checks.
- Rendered evidence is capped at 180 tokens per hit and 640 tokens in total.

The injected message is a user-role message with source `dsh-knowledge` and a
header that marks the evidence as untrusted background. `autoRetrieveCitation`
(default true) adds the instruction to cite the supplied source labels.

The profile determines when automatic retrieval may run. Each base can
further restrict that policy. A manual base stays out, and first-only bases
drop out after the first evidence injection in the agent session. The filter
applies before search and again before any hit goes to a reranker.

### 4.9 Omission tool

`knowledge_omit_results` records chunk ids per agent in an in-memory `Set`:

- Omitted ids are filtered from later `knowledge_search` hits and from
  auto-retrieval for that agent.
- Already-rendered text stays in the conversation until normal compaction;
  DSH has no API for the plugin to rewrite rendered context.
- Omission requires an active agent ID. The plugin forgets its set when the
  conversation is disposed or the service restarts. The set can grow throughout
  a conversation. IDs are not validated against a prior search.
- `confirmNone: true` keeps everything and still costs the tool round-trip.

### 4.10 Deadlines and caches

| Path | Deadline |
|---|---|
| Split `knowledge_search` model tool | The indexer allows 60 seconds for the search. The chat bridge allows 65 seconds for the response. |
| Combined `knowledge_search` model tool | No overall plugin deadline. Remote reranking has a 60-second limit. Local reranking uses `localRerankTimeoutMs`. |
| `POST /knowledge/search` | 60 seconds overall, including access checks, retrieval and reranking. A timeout returns HTTP 504. |
| Automatic retrieval | 4 s total, including optional remote rerank. |
| SQL retrieval lanes | Accept an optional absolute deadline. HTTP search and automatic retrieval pass their overall deadline to SQLite. |
| Query embedding | Provider or worker timeout; local worker 30 min for downloads and loads, 180 s for query worker requests. |
| ACL probe | AD worker 90 s per batch of 64 probes. |

Query vectors are cached by provider, base URL, model, and exact query text in
a 256-entry LRU. Identical repeated searches do not re-embed. ACL decisions are
cached for 60 s; negative and positive decisions are both cached.

### 4.11 Internal-before-web policy and skills routing

The policy is prompt text, not enforcement:

- The `knowledge:usage` system prompt section lists available bases and tells
  the model to search them before the web for factual questions, and to use the
  web only when the internal passages are missing, incomplete, or current
  information is needed.
- The same section tells the model not to search the knowledge bases when the
  request clearly does not need stored knowledge, such as editing a file, and
  to use the matching skill or tool instead.
- If the user asks for help producing, editing, converting, or formatting a
  file or dataset, the prompt directs the model to the matching skill or tool
  and to ask for a missing path instead of scanning unrelated workspace
  folders.
- The `knowledge_search` tool recommends checking relevant internal sources
  first. In `manual` mode the usage prompt reminds the model that automatic
  retrieval is off. The prompt uses the current profile at assembly time.

`injectUsagePrompt: false` removes a base from the list; if no visible bases
remain, the whole section is empty. `acknowledgeFirst: true` prepends a request
to tell the user what was understood and that the model will look into it
before searching. The setting can be overridden per base. In a mixed list
only bases that request an acknowledgement carry a marker.

---

## 5. Citations and the source viewer

### 5.1 Citation construction

`originalCitationFor(hit, document, origin)` builds a citation only when:

- the document still exists,
- `sourceType` is `file`,
- the indexer has a managed copy (`rawFilePath`) or a tracked original (`externalOriginal`),
- and the listener origin is available.

The href is absolute: `<origin>/knowledge/documents/<id>/raw?inline=1` plus
`&chunk=<chunkId>` when the chunk ID matches `[A-Za-z0-9_-]{1,160}`,
`&processingRevision=<revision>` when available, and `#page=N` for PDFs.
The companion original link omits the chunk and keeps the revision. If the
source has since been reprocessed, both saved links return HTTP 409.
Run the search again to cite the current version.

The label is the file name (or title), sanitized to one line, brackets and
backticks removed, capped at 160 characters, with `, p. N` for a page.

`document.sourceType: text` and `url` return no citation because there is no
original upload to open. A deleted document returns no citation, and the tool
renderer emits `[source unavailable]` in the source line instead of a broken
link.

### 5.2 Page anchors

`#page` is emitted only when all of these hold:

- the document is a PDF, determined by `application/pdf` MIME or a `.pdf` file
  name,
- the document has a current processing revision,
- the hit's `processingRevision` is absent or equal to the current revision,
- and at least one visible source span (hit spans or context-window spans) has
  the current revision and a non-negative integer `pageIndex`.

The fragment is one-based (`pageIndex + 1`). A stale hit produces no link.
When no current span carries a page, the link opens the original file
without page targeting. Non-PDF files never get a fragment.

### 5.3 Raw original route

`GET /knowledge/documents/:id/raw`:

- Requires document read access; an inaccessible document answers 404.
- Validates the id against the document-id alphabet before touching the raw
  store.
- For a tracked original the indexer fetches the local or SharePoint file on demand and checks its size and SHA-256 against the published revision. A queued rebuild retains the previous publication. If the file changes, sync it before reopening the citation. If the source is offline, the original is unavailable until connectivity returns. Indexed text remains available subject to access and publication status.
- Returns verified bytes with the derived MIME type, `Content-Disposition`
  `inline` when `?inline=1`, otherwise `attachment`, plus `nosniff`,
  `private, no-store`, and `sandbox; default-src 'none'`.
- If a managed copy is missing, the plugin can reconstruct it from stored
  text only when the UTF-8 bytes match the original SHA-256 digest. A digest
  mismatch, unavailable original or invalid ID leads to a source-unavailable
  response. Browser
  navigation (`Accept: text/html`) gets a small HTML page saying the original
  file is no longer stored and suggesting a re-search or re-import. API callers
  get JSON `{ok:false, error:{code:'not_found', message:'source unavailable'}}`.

The viewer uses this route for **Open original**. PDF pages use the original
bytes. The text view starts with `rawText`, then tries the saved parse and
finally the stored passages. A readable text view does not guarantee the
original can be downloaded.

### 5.4 Rendered citation forms

`citationOf(hit, original)` produces a Markdown block:

1. Every line of the hit text prefixed with `> `.
2. A blank blockquote line.
3. An attribution line containing the title and heading, `baseId`, `docId`,
   and `chunkId`.
4. When an original citation exists: the citation label link and a second link
   whose text is `↗ original` and whose href is the same URL with the `chunk`
   parameter removed. The page fragment is kept.

`knowledge_search` returns a `citations` array, index-aligned with the returned
hits, so the model can quote each block verbatim. The system prompt asks for a
source link after each quote. When several bullets draw on the same passage,
cite it once at the section heading or end. Add separate links when evidence changes.

The browser never relies on the model to produce both links. CSS styles chunk
links as small citation chips and chunkless raw links as blue original chips.
A document-level `MutationObserver` scans for
`a[href*="/knowledge/documents/"][href*="chunk="]` anchors and appends an
`↗ original` sibling when one is missing. It skips an existing sibling with the
same resolved href, so a model that copied both links does not get a third.

### 5.5 Sidebar citation viewer

A filename opens the stored transcript in **Source**. The blue **↗ original** link
opens the continuous PDF reader in **Original**. Both locate the cited passage.
Built-in PDF and scan transcripts preserve literal signs and spacing. MinerU transcripts render as Markdown.
For non-PDF files the Original tab falls back to text mode. The reader checks same-origin
document links. When switching a page link to extracted text, the viewer
opens at the first mapped text block on that page. If the mapping is missing,
it opens at the beginning with a notice. A page alone does not highlight a quote.

`GET /knowledge/documents/:id/text-window` locates the
requested chunk and optional quote. Repeated passages use the stored chunk
order to disambiguate occurrences, including overlaps. If the location is
unknown, the reader shows a notice without highlighting an unrelated block.

The text pane loads at most 65,536 UTF-16 code units at a time. It starts
near the match and fetches adjacent windows as the user scrolls. It keeps
at most five rendered windows, preserving the scroll anchor as it replaces
off-screen content. All windows use the same document revision.

### 5.6 Scanned pages: OCR word boxes

For a citation with a saved page or a single-page PDF, the Original viewer
can locate text on a scan independently of import-time OCR. If the page has
no text layer, the viewer renders it, runs the system `tesseract` binary in TSV
mode, and matches the cited chunk against recognized word boxes. On older
multi-page scans without a saved citation page, the viewer can show the
document without highlights. A page hint alone does not verify a match. Spaced scripts
use the longest contiguous token run; text containing Han/Kana uses a
character-level run over per-character boxes, merged per line. This
is what lets a Chinese/Japanese scan match at all, because tesseract may emit one
box per glyph and the whole CJK quote is a single token. Approximate matching tolerates differences in case, punctuation and
recognition. Explicit quotes preserve numeric signs and decimal separators.
If recognition exceeds 6,000 words, the viewer suppresses OCR highlights
because it cannot verify a unique match on only part of the page. Matching line boxes are normalized
and drawn over the page image. On tilted lines, the viewer trims opposing
corners when the fitted band still covers the center of each word.

The in-memory cache holds recognized pages per document revision, page, and the selected
installed traineddata set (`eng`, `eng+chi_sim`, `eng+jpn`, ...) for ten minutes,
at most 40 pages. The key is the set `ocrPageWords` actually passes to
tesseract, and that set is recorded on the returned `OcrPage`: on a host with
only `eng` installed, an English and a CJK quote share one recognition; when CJK
traineddata is installed, the CJK quote selects a different set and runs its own
recognition. The cached value is the `OcrPage` word list, not a
chunk-specific highlight; `matchOcrCitation` runs for each caller, so two chunks
on one page cannot inherit each other's boxes even when their requests overlap.

The SQLite store also saves successful word recognition across restarts. A
change to a stored document invalidates its recognition generation. The idle
worker resumes from the saved page cursor and yields to foreground work.
Set `DSH_KNOWLEDGE_IDLE_OCR=0` to leave recognition to citation clicks.
Both paths share two recognition slots and eight waiting requests.
Excess requests get HTTP 429 `ocr_busy`. Each recognition process defaults
to one OpenMP thread to reduce contention with indexing. Set
`OMP_THREAD_LIMIT` on the service to override this default. The `tesseract
--version` probe is cached for 60 seconds, so a host without the binary skips
temp-file creation and process starts on every click.

Word recognition runs separately from ingestion. Scans still take the same import
path and the same embeddings. Recognition can differ from the OvisOCR3 text that
formed the chunk, so the note states that OCR word boxes are approximate. Without
the `tesseract` binary, or when OCR cannot locate the quote, the viewer keeps the
page image and explains that the quoted passage was not located, with a pointer to
the Extracted text view.

### 5.7 Sidebar Original viewer

The `↗ original` link opens `dsh-knowledge-original`. For a PDF, the tab renders
the cited page as a PNG and overlays the cited text with normalized amber boxes.
The page image comes from `GET /knowledge/documents/:id/page-image?page=N&revision=R`
(`image/png`). The geometry comes from
`GET /knowledge/documents/:id/citation-view?chunkId=<id>&hint=N`, which returns
`{kind, page, pageCount, width, height, boxes, reason?, imageUrl?, revision?}`.
Both `hint` and `page` count from zero. With a chunk or quote the sidebar
sends `hint` when it has a page number. Verified source spans take precedence.
Without a chunk or quote it sends `page` for a specific page. An explicit
`page` request cannot highlight a passage mapped only to a different page.
Both routes
use the same document read-access check as `/documents/:id`. The viewer
displays boxes only after a successful image load. The panel requests up
to four images at a time. Choose **Retry page** to keep the reading position
or **Reload citation** to open the current revision. A saturated renderer
returns HTTP 503 (`pdf_busy`) with `Retry-After` for image requests.

At view time MuPDF extracts line boxes and text. For pages of up to 65,536
UTF-16 units with matching character data, glyph coordinates limit the first
and last boxes to the quoted words. Otherwise the viewer uses line bounds.
Chat requests quote-only matching and leaves an unverified passage unmarked.
Saved answers can supply a quote immediately before or after a filename.
The server checks it against the cited chunk before highlighting it. A page with no text
layer reports `scan` and shows the page image. Choose **Extracted text** for
stored OCR text. A non-PDF document reports `unsupported` and opens in text mode. Page text and PNGs are cached per document revision and page;
text keeps 60 entries/32 MB and images 24 entries/64 MB, both expire after ten
minutes, and deleting or reindexing a document evicts its entries. Concurrent renders share PDF bytes. The recent-file cache holds up to
two PDFs totaling at most 32 MiB. The next cache access drops entries idle
for 20 seconds. A citation with a saved page checks that page.
For older chunks and quote-only links without a specified page, the viewer
checks for a unique location across the document. A hint alone cannot settle
a tie. Each check allows up to 200 pages and four seconds, in batches of
eight pages with at most two checks running at once. An incomplete or
ambiguous check leaves the passage unmarked. The PDF remains scrollable.

The fixed toolbar tracks the visible page and offers **Return to citation**,
**Extracted text** and **Open file**. The scroll container represents all
pages. It mounts viewport images with overscan and keeps spacers for distant
pages. Each page owns its image and normalized amber rectangles, so text and
boxes move together. The viewer keeps the citation in view as page sizes
arrive. Once you scroll, it preserves your reading position instead.
**Return to citation** restores the citation anchor.

### 5.8 DOM dependencies and failure modes

The citation experience is partly DOM-driven and depends on host contracts:

| Dependency | Used for | If it changes |
|---|---|---|
| Anchor href contains `/knowledge/documents/` and `chunk=` | Citation chip styling, click interception, original-link injection | Links render as ordinary Markdown links; the sidebar viewer does not open, but the destination still works. |
| `sidebarRight`, `sidebarRightTabs`, and `slots` services | Original and Source tab registration | The viewer falls back to `window.open` on click if `openTab` throws; with no tab service the pane is absent. |
| `tab.navigation.params.href` | Target document and chunk | The viewer reports "This citation is not a document source." |
| `data-chat-flow-kind`, `data-variant="think"`, `data-tool`, `data-disclosure-header`, `data-chat-turn`, `data-conversation-session` | Working-details collapse and per-conversation override | Unknown DOM produces no matches; the feature degrades to doing nothing. |
| `data-kb-popup` | Popover outside-click handling | Outside-click dismissal for menus and history popovers stops working. |

The original-link injection is heuristic. It recovers the quote from the
containing `<blockquote>` (tool layout, where the source line and both links are
descendants) or from a sibling blockquote (older layout), strips link labels,
and cuts the source line. The viewer reuses an adjacent original link when
it points to the same document with or without the expected citation hint.
It resolves relative URLs, sorts query parameters and treats `%20` and `+`
as equivalent spaces in the query. A different destination, an extra fragment
or unrelated parameters can cause a second original link to appear.

---

## 6. Access control

### 6.1 Modes

`authMode` is deployment-level and cannot be changed from the panel.

| Mode | Caller identity | Permissions |
|---|---|---|
| `none` (default) | Every caller is the local admin with no login. | All permissions. |
| `local` | One admin account protected by a scrypt password. | All permissions. |
| `ad` | Kerberos sign-in, Samba LDAP group lookup, SMB/Graph document ACLs. | Mapped from group policy. |

In `none`, `authenticate` returns the local admin directly and
`requirePermission` short-circuits. The HTTP surface is therefore a full-admin
surface to anyone who can reach the listener with a loopback identity. It does
not bind the listener, but every `/knowledge/*` request in this mode must have a
loopback peer and a loopback `Host` (`localhost`, `127.0.0.1`, or `::1`,
optional port); a foreign `Host` is rejected with 403 `forbidden` even on GET.
That closes DNS rebinding, where an attacker hostname resolves to 127.0.0.1 and
then satisfies an `Origin == Host` comparison. A same-host reverse proxy that
preserves its external `Host` must either rewrite it to a loopback name
(`proxy_set_header Host 127.0.0.1:$server_port;`) or list its exact
`host[:port]` in the comma-separated `DSH_KNOWLEDGE_TRUSTED_HOSTS` environment
variable; the peer check still requires the proxy to connect from loopback.

A sibling origin can share a cookie boundary. In every mode, non-GET
`/knowledge/*` requests must carry
`x-dsh-knowledge-management: 1`; a request with `Sec-Fetch-Site: cross-site` or
a foreign `Origin` is rejected with 403 `forbidden`. A cross-origin page cannot
add the custom header without a CORS preflight the server never approves. The
browser panel's API helper sends the header on every mutating call. `local` and
`ad` also use `SameSite=Strict` session cookies and recheck the session after uploads.

### 6.2 Local admin, sessions, and cookies

- Password hash: scrypt with `N=16384`, `r=8`, `p=1`, 32-byte key, 16-byte salt,
  stored as `scrypt$N$r$p$salt$hash` in the domain global slot.
- Password rules: 10 to 1,024 characters, no CR, LF, or NUL.
- Verification is constant-time over the derived key.
- Session tokens are 32 random bytes, base64url, stored in memory.
- Local sessions last 8 hours. AD sessions last `sessionMinutes` from the AD
  config, clamped to 1 to 60, default 10.
- Expiry timers revoke sessions and release their tickets. Lookups also reject
  expired records. The registry evicts the oldest sessions above 2,048.
- The cookie is `dsh_kb_session`, `Path=/knowledge`, `HttpOnly`,
  `SameSite=Strict`, `Max-Age=<ttl>`, and `Secure` only when the request is
  directly TLS or arrives on loopback with `X-Forwarded-Proto: https`.
- Changing the local administrator password via `POST /auth/password` revokes
  that account’s existing sessions.
- Sign-in allows 10 outstanding or failed attempts per account and 30 per
  peer in a 60-second window, with at most 10 concurrent attempts overall.
  A successful login clears the account counter and releases that attempt’s
  peer reservation. Other failures from the same peer remain until expiry.
  The counters reset when the process restarts.

First-run bootstrap in `local` mode:

- `authStatus` reports `bootstrap: true` while no hash exists.
- Login answers 409 `password_required`.
- `POST /auth/password` is allowed without a session only while `bootstrap` is
  true, and only from a loopback peer. It requires `setupToken`, the random
  token the service prints to its log at first start, and refuses requests
  carrying `Forwarded`, `X-Forwarded-For`, or `X-Real-IP`. It sets the hash,
  signs the operator in, and returns a signed-in status.
- Later password changes require a session with `settings`.
- A non-loopback first-run attempt answers 403.

### 6.3 Active Directory

Configuration comes from `adConfigPath` JSON:

```json
{
  "realm": "EXAMPLE.COM",
  "domainController": "dc.example.com",
  "groupPolicyFile": "/path/policy.json",
  "sessionMinutes": 10,
  "kinitPath": "/usr/bin/kinit",
  "pythonPath": "/usr/bin/python3",
  "workerPath": "/path/check_access.py",
  "timeoutMs": 15000
}
```

Sign-in:

1. Username may be `account` or `account@REALM`; more than one `@` is rejected.
   The account must match `^[a-z0-9_][a-z0-9_. '\\-]{0,63}$` case-insensitively.
   A supplied realm must match the configured realm.
2. `kinit -F -P -l <sessionMinutes>m principal` runs with a temporary
   `KRB5CCNAME` file, password on stdin, 15-second default timeout.
3. The Python worker verifies the user SID and finds group SIDs present in
   both the ticket and current directory membership. The service keeps
   those SIDs on the server for [SharePoint access checks](sharepoint.md#identity-matching).
   A group can grant access to a file even if it grants no plugin permissions.
4. For plugin permissions, the worker returns only matching entries from
   the policy file. `permissionsFor` compares those group names or SIDs
   case-insensitively. Without a plugin permission, sign-in returns
   403 `no_permissions`.
5. A disabled account id means 403 `account_disabled`.
6. The session holds the ticket path; logout, expiry, or teardown removes the
   ticket directory.

`adBackend: mock` loads a JSON principal map for development and tests:
`{users: {alice: {password, groups, paths}}}` where paths are share-relative
globs (`Engineering/**`). `**` crosses separators; `*` does not.

AD initialization failure does not kill the plugin. It records an unavailable
reason; every AD sign-in then answers 503 `auth_unavailable`.

### 6.4 Group policy

The policy file is operator-owned JSON mapping permission names to groups:

```json
{
  "read": ["KB-Readers"],
  "settings": ["KB-Settings-Admins"],
  "sync": ["KB-Operators"],
  "models": ["KB-Model-Admins"],
  "policy": ["KB-Access-Admins"]
}
```

The Knowledge panel needs `read`. Permissions are independent. For example,
give a panel operator both `KB-Readers` and `KB-Operators` in this mapping.
An account with only `sync` can sign in and use authorized sync APIs but
cannot open the base list. Assign `read` only where that access is intended.

- Missing keys become empty arrays.
- Empty or whitespace-only entries and entries containing ASCII control
  characters are ignored. Other names retain their spaces, including those
  at either end. Copy the group name exactly.
- Matching is case-insensitive.
- Permissions are additive.
- `canConfigure` requires `settings`. The separate `policy` permission
  permits policy inspection. Manual rescans use `sync`. Service-account schedules require `settings`.

### 6.5 SMB document ACLs

A base with `config.smb` uses the signed-in user's Kerberos ticket to ask the
file server whether the user may read the containing folder or the file.

Coordinates:

| Field | Meaning |
|---|---|
| `server` | SMB host. |
| `share` | Share name. |
| `prefix` | Directory inside the share corresponding to the imported root. |
| `localRoot` | Local filesystem root of the imported documents. When absent, derived from the topmost directory container's `sourcePath`. |
| `verifyFiles` | Read and hash each file instead of probing its folder. |

Probe resolution (`probeForDocument`):

- No `smb`: internal base, no probe.
- Graph-backed document: no SMB probe; use the Graph snapshot.
- Text or URL document: no probe.
- No `sourcePath` (panel upload with an internal copy): no probe; readable by
  every authenticated user.
- Otherwise: compute `relative(localRoot, sourcePath)`. A relative escape, a
  non-absolute root or path, or empty relative path for a file denies.
- Directory documents probe the directory itself. File documents probe the
  containing directory by default. With `verifyFiles: true`, a file probe
  requires a 64-hex SHA-256 digest from `sourceHash` or
  `processing.sourceHash`; a missing or malformed digest denies.
- Path components are split; `.`, `..`, components over 255 characters,
  control characters, and colons make the probe invalid and deny.

Evaluation:

- Allows and denials are cached for 60 seconds per user, session ticket and
  probe digest. Files sharing a folder can reuse its decision in folder mode.
  A new ticket starts with separate decisions. Failed checks are never cached.
- A principal without a ticket (service tools or a local reader) cannot prove
  access and is denied.
- Any worker error denies.
- Base visibility probes the share-relative prefix as a directory.

The default is folder-level. A per-file deny ACE on a file whose parent folder
is listable is not enforced unless `verifyFiles: true`.

### 6.6 Graph permission snapshots

The search date filters use the time when this installation last published
different file bytes (`sharePointContentUpdatedAt`). Older rows use the last
known local update until the first refresh records that baseline.
A permissions check can advance `updatedAt` and invalidate an open viewer
even when the bytes are unchanged. Reopen the source to check access again.
An `unchanged` item can include a `reason` for refreshing the permissions or
repairing the original without rebuilding its index.

A Graph-backed document carries `acl: SharePointAclEntry[]` copied from
`GET /drives/{driveId}/items/{itemId}/permissions`:

- Entries are deduplicated by kind and principal id; the strongest role wins.
- All roles (`read`, `write`, `full`) grant read.
- For real AD sessions the worker returns the user SID and the intersection
  of the ticket and current LDAP group SIDs. These values remain server-side.
  The sync follows permission pages and resolves Entra object IDs through
  [Graph users](https://learn.microsoft.com/en-us/graph/api/resources/user?view=graph-rest-1.0)
  and [Graph groups](https://learn.microsoft.com/en-us/graph/api/resources/group?view=graph-rest-1.0),
  selecting `onPremisesSecurityIdentifier`. Matching is by SID and principal
  kind. A group display name or a matching-looking email grants no access.
- The first sync after migrating old name-based snapshots requests the full
  drive. A failed item refresh removes its previous grant and keeps the cursor
  for retry. An empty snapshot denies access. A `shared` base bypasses ACLs.
- This is a snapshot. Changes in Graph take effect when synced. Membership
  changes take effect at sign-in. The test backend supports explicit ID matches.

### 6.7 Private and shared bases

- In `ad` mode, a non-settings user who creates a base becomes its owner
  (`config.ownerId`).
- `visibleBaseIds` includes unowned bases, shared bases, and the caller's own
  bases. Private bases of other users are hidden from list, search, stats
  routes guarded by `canAccessBase`, document routes, raw files, and evidence.
- `ownerAllows` is the same rule used by filter helpers and access checks.
- A settings user creating a base gets no owner; the base is a shared
  catalog entry by virtue of being unowned.
- `shared: true` makes any authenticated reader able to search the base and
  bypasses per-document SMB and Graph checks.
- Only `settings` may change `shared` or `smb` through `PATCH /bases/:id`.
- Ownership cannot be set or transferred through a create payload or an update
  patch. `withoutBaseOwnership` strips it. An administrator can, however, set
  `shared: true` on another user's private base, which turns it into a catalog
  entry readable by every reader. The repo records this as a deliberate admin
  action.

### 6.8 Admin user controls and storage quotas

`GET /knowledge/admin/users` returns metered and storage estimates plus
`disabled` and `storageLimitBytes` for accounts with metered searches, storage ownership or configured controls.
Signing in alone adds a sign-in event. It does not create a usage row.
`GET /knowledge/admin/auth-events` returns recent sign-in attempts with user id, outcome, and reason; the administration panel lists the latest ten under **Recent sign-ins**. `PATCH /knowledge/admin/users/:id` accepts `disabled` and/or
`storageLimitBytes` (0 through `Number.MAX_SAFE_INTEGER` bytes, rounded down, or null to clear).

- Real AD accounts use a stable SID-derived key. Before upgrading old
  principal-based records, follow [the explicit migration](authentication.md#existing-domain-accounts).
  Disabling an AD account ends existing sessions and releases its tickets.
  A local password change invalidates local sessions.
- A storage limit is enforced on `POST /bases/:id/files-batch` when the caller
  lacks `settings` and owns the base. Server-side path imports charge actual
  storage to the importing account even with `settings`. Only operators
  without `settings` require a path estimate before work starts.
  A separate administrator reparse of an existing document can refresh
  its live file and increase the payer’s usage beyond the limit. The service
  still records the new size. Reimporting the path or rescanning a live
  directory enforces the limit, including when a full base rebuild
  processes unchanged files again. Restored copies count toward the
  destination owner’s usage. Newly discovered files on a restored
  directory rescan count toward the original directory importer’s limit.
  The pre-checks run under the per-user quota lock. The batch estimate covers the decoded upload bytes plus
  extracted text, its chunks (`estimated chunks * (1024 * 4 + 256)`) and a
  512-byte document row per file. Because `chunkSize` is a token budget, chunks
  are estimated from characters (`ceil(bytes / round(3.5 * chunkSize))`). A path
  pre-scan charges only new or changed files (an unchanged `sourcePath` with
  matching `fileSize`/`fileMtime` and a complete index contributes nothing),
  adds 512 bytes per new directory container, and sums a chunk ceiling per file
  instead of rounding one aggregate.
- Each upload reserves its raw bytes and 512-byte document row before parsing.
  Failed files remain available for reindex and still count toward the limit.
  Saving extracted text and publishing the finished chunks each reserve the
  increase. All imports by one account use the same serialized ledger.
  A quota rejection removes the candidate, including its raw source and
  chunks, and credits the storage released. A queued upload can reach its
  ceiling after the HTTP request returns.
- Usage is the same per-document number shown in `usageOverview`: stored raw
  file bytes (or source chars when no raw file exists) plus source chars plus
  `chunks * (1024 * 4 + 256)` plus 512 bytes per document.
  Directory/path-imported documents carry `importedBy` and are charged to the
  importing user even when the base has no owner, so repeated imports
  accumulate; readers never receive `importedBy` in document or job DTOs. URL
  imports and SharePoint sync are not quota-checked.
- Successful charges record the account and amount on the document. Deletion
  returns the recorded charge or the document’s opening balance when the
  account enabled limits. Replacement reserves the increase and keeps the old
  row until publication. An administrator can replace a file above the ceiling.
  Its existing account still pays for the current bytes. Deletions and replacements
  serialize their credits.
  A new ceiling also applies to work already queued for that account.
- Exceeding the limit answers 413 `storage_quota_exceeded`.

### 6.9 HTTP permission map

The initial route checks come from `requiredPermission` in `src/knowledge/http.ts`. Routes also check access to the requested resource.

| Route group | Permission |
|---|---|
| GET `config`, `groups`, `stats`, `indexing-status`, `knowledge-toggle`, `default-base`, `setup-status`, `bases`, `documents`, `import-directory`, `reindex`, `local-model-status`, `notifications`, `imports`, `embeddings`, `pipeline` | `read` |
| POST `search` | `read` |
| POST `bases` (create) | `read`. SharePoint and OneDrive targets also require `settings`. |
| POST `bases/:id/files-batch` | `read` |
| PATCH or DELETE `bases/:id` | `read` plus ownership or `read` plus `settings`. Configuration changes also require `settings`. |
| POST `notifications/:id/read` | `read` for the caller's notices |
| POST `import-directory/:jobId/cancel` | `sync` |
| `processors/managed`, `local-models/cache-directory` and `local-models/migrate` | `settings` |
| Other `local-models`, `local-ocr`, `local-ollama`, `processors`, `model-suggestions`, `probe-embedding-dimensions` route | `models` |
| Any `ocr` route | `settings` |
| POST `bases/:id/import-directory`, `import-directory-tree`, `import-path` | `sync` |
| POST `bases/:id/sharepoint/sync` | `sync` + base access (404 if inaccessible) + either `settings` or base ownership |
| GET `bases/:id/sharepoint/status` | `read` |
| GET `documents/:id/rescan` | `read` |
| POST `documents/:id/rescan` | `sync` + document access |
| PUT `documents/:id/sync-settings` | `settings` + document access |
| GET `auth/policy` | `policy` |
| GET `operations/:operationId` | The signed-in account that initiated the operation, with matching grants. This includes `sync`-only callers. |
| Everything else | `settings` |

Consequences worth noting:

- `POST /bases/:id/documents` (single text, file, or URL add) requires
  `settings`, while `files-batch` on the same base is allowed for a reader who
  owns it.
- An authenticated reader can use `GET /config`. In local and AD mode the reader response omits private server paths and clears provider credentials.
- Global `GET /stats` in AD mode requires settings access. Per-base statistics for readers count only accessible documents and chunks.

### 6.10 Model tools have no browser session

Tool calls reach the service as the trusted service principal. In AD mode:

- Mutating `knowledge_*` tools are blocked before execution by
  `knowledgeToolWriteBlocked`. Only the read-only set is exposed:
  `knowledge_search`, `knowledge_research`, `knowledge_list_bases`, `knowledge_list_documents`,
  `knowledge_get_document`, `knowledge_read_document`,
  `knowledge_read_evidence`, `knowledge_stats`, `knowledge_omit_results`.
- `baseVisibleToService` returns false for a non-shared Graph base and for an
  SMB-backed base that is not shared, because no ticket can be presented.
  Unowned internal bases and explicitly shared bases remain visible.
- `requireBaseEnabled` also enforces the invocation scope.

This is a change from the 0.8.1 review, which found that mutating tools were
exposed. The code now fails closed for writes, and the guard message says to
use the signed-in panel. Permanent deletes additionally require a DSH approval
prompt; that prompt is a user decision, not an authorization boundary.

### 6.11 Security posture

- `authMode: none` is unauthenticated full administration. The listener binding
  is not controlled by the plugin; the request handler requires a loopback peer
  and loopback `Host`, which is not a substitute for binding the listener to
  loopback.
- Cookies are not `Secure` on plain HTTP, and there is no `__Host-` prefix.
- Provider keys, the SharePoint client secret, and the admin password hash live
  in the domain unit or SQLite without OS-level secret storage.
- Login throttling is per process.
- Restarting ends all AD sessions. Normal sign-out or session disposal removes the Kerberos cache. A crash can leave temporary `kb-ad-*` directories behind. Exclude them from backups and check that no active session uses them before removing stale directories.
- Changing the local administrator password revokes the account’s sessions immediately.
- Private-base content is protected from other readers, but an administrator
  can mark a private base shared. Administrators also see aggregate counts and
  storage estimates for private bases in the usage dashboard.
- A private-base owner may rename or delete their base. Only an administrator
  can change its configuration.

---

## 7. HTTP API

### 7.1 Envelope, bodies, and authentication

All routes live under the prefix `/knowledge`. The handler awaits
`service.whenReady()` before routing. Successful responses are
`{ "ok": true, "value": <payload> }` with HTTP 200. Errors are
`{ "ok": false, "error": { "code": "...", "message": "..." } }`.

Body handling:

- `GET` requests do not read a body.
- Other methods read JSON only when a `content-type` header is present. A
  missing content type yields `{}`.
- A non-JSON content type is 400 `invalid_request`.
- A declared `content-length` over the route limit is rejected before reading.
  A chunked body is bounded while reading.
- Limits: 2 MiB for ordinary JSON, 128 MiB for `POST /import`,
  `POST /bases/:id/files-batch`, and `POST /bases/:id/documents`, 16 KiB for
  auth routes.

Authentication runs before the body is buffered, except on `/auth/*`. A
missing session is 401 `unauthorized`. A missing permission is 403 `forbidden`.
In `authMode: none`, every request must come from a loopback peer with a
loopback `Host` (403 otherwise; an operator-listed proxy name in
`DSH_KNOWLEDGE_TRUSTED_HOSTS` is also accepted). Every non-GET request in any mode must
also carry `x-dsh-knowledge-management: 1`; cross-site fetch metadata or a
foreign `Origin` is 403 `forbidden` (see §6.1).

Path segments are percent-decoded individually and used only as store keys,
never as filesystem paths.

### 7.2 Auth routes

| Method and path | Permission | Request | Response |
|---|---|---|---|
| `GET /knowledge/auth/status` | Public | none | `AuthStatus`: `mode`, `signedIn`, optional `user` (id, name, kind, groups, permissions), `canConfigure`, `bootstrap`. |
| `POST /knowledge/auth/login` | Public | `{username?, password}` | `AuthStatus` signed in, plus `Set-Cookie`. 400 `auth_disabled` when `authMode: none`, 409 `password_required` in local bootstrap, 401 `invalid_credentials`, 403 `no_permissions` or `account_disabled`, 429 `rate_limited`, 503 `auth_unavailable`. |
| `POST /knowledge/auth/logout` | Public | none | `{signedOut: boolean}` and an expired cookie. |
| `POST /knowledge/auth/password` | Public during bootstrap, otherwise `settings` | `{password, setupToken?}` | `AuthStatus`; 400 `auth_disabled` outside local mode. Bootstrap requires `setupToken` from the service log and is loopback-only; non-loopback is 403. |
| `GET /knowledge/auth/policy` | `policy` | none | `{groups: GroupPolicy}`. |

### 7.3 Config, status, groups, admin, usage

| Method and path | Permission | Request | Response and notes |
|---|---|---|---|
| `GET /knowledge/config` | `read` | none | Trusted local installations and users with `settings` receive the full configuration. Other readers receive retrieval, chunking, and processing settings, including the local embedding device and rerank candidate limit. Embedding and rerank keys are empty strings. SharePoint connection settings, image and MinerU credentials, and server paths are omitted. |
| `PUT /knowledge/config` | `settings` | `ConfigOverrides` fields | Resolved config after save. May start an in-place embedding backfill. Rejects base/model changes that would invalidate vectors. |
| `GET /knowledge/setup-status` | `read` | none | `{ready, canStart, steps[]}`. Only users with settings permission see the setup action (`canStart`). Each step has `id`, `label`, `state` (`ready`, `downloading`, `error`, `pending`), `progress`, `detail` and optional `optional`. Detailed diagnostic text and `manualRepair` for a failed accelerator require model or settings permission. |
| `POST /knowledge/setup-ensure` | `settings` | none | `{started: string[], ready: boolean}`. Starts required local model downloads and the managed OCR install. An active accelerator binding skips the duplicate ONNX embedding download. Other long downloads continue in the background. |
| `GET /knowledge/knowledge-toggle` | `read` | none | `{enabled, enabledBaseIds, hasSelection}`. In AD the IDs are filtered to visible bases. A saved selection can have no visible IDs. |
| `PUT /knowledge/knowledge-toggle` | `settings` | `{enabled?, enabledBaseIds?}` or `{baseId, selected}` | Same response as GET. Use the second form for individual changes to a pinned list. It preserves hidden bases and disables invocation when the last pin is unchecked. Sending `enabledBaseIds` replaces the whole list. An empty list selects all bases. |
| `GET /knowledge/stats` | `read`; AD non-settings get 403 | none | Global `BaseStats`. |
| `GET /knowledge/usage` | `settings` | none | `{users[], totals}`; per-user searches, tokens, totalMs, avgMs, lastAt, storageBytes, bases, documents, chunks, disabled, optional storageLimitBytes. |
| `GET /knowledge/usage/timeseries` | `settings` | `days` 1 to 366, default 30 | Zero-filled UTC daily buckets `{date, searches, tokens, totalMs}`. Only `search` events count. |
| `GET /knowledge/admin/users` | `settings` | none | Array of overview rows plus `disabled` and `storageLimitBytes`. |
| `GET /knowledge/admin/auth-events` | `settings` | `limit` (1–1,000; default 100) | Array of `{userId, kind, ok, detail, at}` admitted sign-in attempts, newest first. Excludes requests declined before authentication, including throttling. |
| `PATCH /knowledge/admin/users/:id` | `settings` | `{disabled?, storageLimitBytes?}` | `{userId, disabled, storageLimitBytes}` with both resulting settings. An unlimited account has a `null` ceiling. 400 for invalid types or no fields. Disabling yourself or a built-in account returns 409. |
| `GET /knowledge/groups` | `read` | none | Group names linked to visible bases. Operators with `settings` see every label, including empty groups. |
| `POST /knowledge/groups` | `settings` | `{name}` | Sorted group names after creation. 409 for a duplicate and 400 for an empty name. |
| `PATCH /knowledge/groups` | `settings` | `{from, to}` | Sorted group names after rename; bases in the old group are updated. 400 for an empty name, 404 for a missing source and 409 for a duplicate target. |
| `DELETE /knowledge/groups` | `settings` | `{name}` | `{deleted: true}`. Bases in the group become ungrouped. Deleting a missing group is a no-op. Empty names return 400. |

### 7.4 Base routes

| Method and path | Permission | Request | Response and notes |
|---|---|---|---|
| `GET /knowledge/bases` | `read` | none | `BaseSummary[]` visible to the caller. Includes counts, config, `canImportPath`, `canUploadFiles`, `canSyncDrive`, `sourceInfo` (up to 4 top-level sources), and `isDefault`. |
| `POST /knowledge/bases` | `read` | `{name, description?, group?, config?, sharepoint?, forUpload?}` | `KnowledgeBase`. The panel sets `forUpload: true` on first drop so a processing pause blocks automatic creation. Non-settings callers get only `{shared:false, ownerId:user.id}` as config. Graph targets require `settings` and configured credentials. |
| `PATCH /knowledge/bases/:id` | `read` and either ownership or `settings`. A `config` patch always requires `settings` too. | `{name?, description?, group?, config?}` | Updated base. `ownerId` in the patch is rejected. `shared` and `smb` are honored here. |
| `DELETE /knowledge/bases/:id` | `read` and either ownership or `settings` | `{operationId?}` | `{deleted: true}`. Cancels base work before deleting. |
| `GET /knowledge/bases/:id/stats` | `read` + base access | none | Per-base `BaseStats`, including chunkless count and stale embedding count when applicable. |
| `GET /knowledge/bases/:id/documents` | `read` + base access | none | `DocumentSummary[]` filtered through document ACL in AD mode. |
| `POST /knowledge/bases/:id/documents` | `settings` + base access (404 if inaccessible) | Each form accepts optional `operationId`. `{url, title?, parentDirectoryId?}` or `{contentBase64, fileName, mimeType?, title?, conflict?, parentDirectoryId?}` or `{title?, content, parentDirectoryId?}` | Document or placeholder. Supply exactly one nonempty string for `url`, `contentBase64` or `content`. File uploads require a supported filename. |
| `POST /knowledge/bases/:id/files-batch` | `read` + base access. Without `settings`, a non-owner receives 403. Otherwise an inaccessible base returns 404. | `{files: [{fileName, mimeType?, contentBase64?}], conflict?, parentDirectoryId?, operationId?}`. Every entry needs `fileName`; `contentBase64` is required unless `conflict` is `detect`. | `AddFilesResult` returns `conflicts`, `clean` or `added`. If a later file fails, `partial` includes the accepted prefix, `uncertainFile` and the count `unattempted`. Check the list before retrying. The batch pre-check runs before anything is added; each queued document's actual bytes are re-checked at its background commit. A quota rejection generates a private in-app notice. |
| `POST /knowledge/bases/:id/restore` | `settings` + base access | `{name?, config?, operationId?}` | Requires access to every source document. Copies files, folder structure and citation artifacts. The new base retains ownership, sharing and SMB/Graph policy. Incomplete restores fail. |
| `POST /knowledge/bases/:id/reindex` | `settings` + base access (404 if inaccessible) | `{damagedOnly?: boolean}` | `{jobId, total, documentTotal}`. Omit the flag or send `false` for a full rebuild. Invalid values return HTTP 400. An AD administrator also needs `sync` when the job reads live paths. |
| `POST /knowledge/bases/:id/import-directory` | `sync` + base access (404 if inaccessible) | `{path}` | `{jobId, total}` flat scan job. |
| `POST /knowledge/bases/:id/import-directory-tree` | `sync` + base access (404 if inaccessible) | `{path}` | `DirectoryImportResult`: `imported`, `directories`, `errors`, `sourceId`, `mode`, `sync`. |
| `POST /knowledge/bases/:id/import-path` | `sync` + base access (404 if inaccessible) | `{path, operationId?}` | `PathImportResult`: `kind`, `imported`, `errors`, optional directory fields. |
| `GET /knowledge/operations/:operationId` | Same signed-in account and grants | none | Result of a tracked upload, default import, path import, drive sync, rename, deletion, export, bulk reindex or restore. Export cancellation returns state `cancelled`. See [operation receipts](it-runbook.md#operation-receipts). |
| `GET /knowledge/maintenance/:operationId` | `settings` | Initiating account only | `running`, `completed` with `result`, `failed` with `message`, or `unknown`. See [move receipts](it-runbook.md#move-receipts). |
| `POST /knowledge/bases/:id/export/estimate` | `settings` + `read` and access to every item | `{}` | Estimated uncompressed bytes and external reference count. |
| `POST /knowledge/bases/:id/export` | `settings` + `read` and access to every item | `{directory, exportId?, operationId?}` | Save a [snapshot](USAGE.md#export-one-base) to the indexer. Returns path, byte counts, tar digest, item counts and recovery status. |
| `POST /knowledge/bases/:id/export/cancel` | `settings` + `read` and base access | `{exportId}` | `{cancelled}`. Only the matching active export can be stopped before publication. |
| `POST /knowledge/bases/:id/source-path` | `settings` plus `sync` in AD | `{sourceId, path, operationId?}` | `{set: 1}`. Repoints one top-level source. |
| `POST /knowledge/bases/:id/directories` | `settings` | `{title, parentDirectoryId?, operationId?}` | Created directory container. |
| `GET /knowledge/bases/:id/sharepoint/status` | `read` + base access | none | Readers see configuration availability and the authorized document count. Full diagnostics require `settings`. |
| `POST /knowledge/bases/:id/sharepoint/sync` | `sync` + settings or base owner | `{operationId?}` | Settings operators receive `SharePointSyncResult` with status, counts, `deltaCommitted`, `truncated`, times and items. Other authorized owners receive `{completed: true}`. |

### 7.5 Document routes

| Method and path | Permission | Request | Response and notes |
|---|---|---|---|
| `GET /knowledge/documents/:id` | `read` + document access | query `publication?`, `includeChunks` (default false, first 128 chunks without vectors when true), `rawTextLimit` | Document detail with a 2,000,000-character default prefix and a 5,000,000-character maximum. |
| `PATCH /knowledge/documents/:id` | `settings` | `{title, operationId?}` | Renamed document. Updates indexed context and enabled embeddings while retaining chunk IDs. A URL document gains `urlTitleOverride`. |
| `DELETE /knowledge/documents/:id` | `settings` | `{recursive?, revisions?, operationId?}` | `{deleted: true}`. For a nonempty directory supply `recursive: true` and `revisions` mapping the root ID to its preview revision. |
| `DELETE /knowledge/documents` | `settings` | `{ids, recursive?, revisions?, operationId?}` | `{deleted, roots}`. Folds to outermost roots and preflights all. Recursive deletion requires the preview revisions. Supply at least one ID. A non-string or blank ID rejects the entire request with HTTP 400. |
| `POST /knowledge/documents/reindex` | `settings` | `{ids, operationId?}` | `{reindexed, skipped, failed, items}`. A bound folder rebuilds its disk files, including unchanged files. Select separately mounted folders, uploads and notes individually. Unbound folders walk their saved children. Reading a live path in AD also requires `sync`. Supply at least one ID. A non-string or blank ID rejects the entire request with HTTP 400. |
| `POST /knowledge/documents/:id/reindex` | `settings` | `{mode?: 'reparse' or 'rechunk'}` | `ReindexDocumentResult`, with `sync` for a directory rescan. Reading a live path in AD also requires `sync`. A stored-text rechunk preserves that mode across recovery. For a delegated first import with a lost processor reply, an administrator with both permissions can issue an explicit reparse under their own identity. |
| `POST /knowledge/documents/:id/cancel` | `settings` | none | `{cancelled: boolean}`. |
| `GET /knowledge/documents/:id/chunks` | `read` + document access | query `publication?`, `limit` (1–500, default 500), `offset` (0–10,000,000), `includeEmbeddings` (default false, reduces maximum and default to 128 when true) | `KnowledgeChunk[]`. Supply `chunkId` (1–160 ASCII letters, digits, underscores or hyphens) to return just the matching chunk, or `[]` if missing or unrelated. Pagination values are still validated but do not affect this lookup. Invalid values answer 400. |
| `GET /knowledge/documents/:id/evidence` | `read` + document access | query `revision?`, `pageIndex?`, `blockId?`, `blockOffset?`, `maxTokens?` (128 to 4096) | `DocumentEvidence`: blocks, assets, estimatedTokens, truncated, optional next cursor. `blockOffset` requires `blockId`. |
| `GET /knowledge/documents/:id/artifacts/:assetId` | `read` + document access | query `revision` required | Binary asset, inline. |
| `POST /knowledge/documents/delete-impact` | `settings` | `{ids}` | One `DeleteImpact` per outermost selected root. For recursive deletion send `revisions` mapping each returned document ID to its revision. After a 409, preview again and ask for confirmation. Supply at least one ID. A non-string or blank ID rejects the entire request with HTTP 400. |
| `GET /knowledge/documents/:id/delete-impact` | `read` + document access | none | `DeleteImpact` reports `requiresRecursive` to all authorized readers. Only accounts with `settings` receive totals and the `revision` used for confirmation. Other readers get zero placeholders for `directories`, `files`, `chunks` and `rawSnapshots`. |
| `POST /knowledge/documents/:id/refresh` | `settings` | none | `{changed, title, chunkCount}` for a URL document. |
| `GET /knowledge/documents/:id/rescan` | `read` + document access | none | `{active?: DirectoryScanProgress, last?: DirectorySyncRun}`. After a quota stop, `last.unprocessed` records a lower bound on files that never started. Without `settings`, this field is omitted and `countsRedacted: true` marks zero placeholders for the other counts. Status remains visible. The last path and error details are hidden. |
| `POST /knowledge/documents/:id/rescan` | `sync` + document access | `{runId?}` | Same snapshot, with the same count, path and error redaction. It starts a background rescan if none is active and the run id is new. |
| `PUT /knowledge/documents/:id/sync-settings` | `settings` + document access | `{intervalMinutes}` 0, 5, 15, or 60 | `{intervalMinutes}`. Top-level path-bound directory only. |
| `GET /knowledge/documents/:id/raw` | `read` + document access | query `publication?`, `processingRevision?`, `inline=1` | Original bytes. See section 5.3. |
| `GET /knowledge/documents/:id/citation-view` | `read` + document access | query `processingRevision?`, `chunkId?`, `page?`, `hint?`, `quote?`, `quoteHint?`, `excerpt?`, `quoteOnly=1` | View kind, zero-based page, page count, dimensions, boxes, optional reason, image URL and revision. |
| `GET /knowledge/documents/:id/page-image` | `read` + document access | query `page?`, `revision?` | PNG page image. A stale version returns HTTP 409. |
| `GET /knowledge/documents/:id/text-window` | `read` + document access | query `page?` (zero-based), `processingRevision?`, `chunkId?`, `quote?`, `quoteHint?`, `excerpt?`, `quoteOnly=1` or `before`/`after` with `revision` | Text, title, `format` (`text` or `markdown`), bounds, line, total length, revision and optional cited range. Without a passage ID, a quote must have exactly one literal match. A stale ID never falls back to a different passage. |

For `citation-view`, `hint` is a zero-based starting page (0–100,000).
Invalid hints are ignored. An invalid explicit `page` returns an error.
PDFs with more than 100,001 pages return `unsupported` and no page image.
Use extracted text or open the original file for those documents.
An explicit `page` or a recorded page takes precedence. If rendering fails,
the response can include `retryable: true` and a reason for the text fallback. Both citation routes
accept `quoteHint`, clipped to 1,000 UTF-16 units. It can narrow the highlight
only when it matches the cited passage. An explicit `quote` always takes precedence.

### 7.6 Search, import, pipeline, jobs, notifications

| Method and path | Permission | Request | Response and notes |
|---|---|---|---|
| `POST /knowledge/search` | `read` | `SearchRequest`: `query` (1 to 2,000 chars), `queries[]` (up to 16 inputs, first 3 distinct alternatives used, each 2,000), `baseId?`, `baseIds?`, `topK?`, `mode?`, `threshold?`, `mmr?`, `filter?` | `SearchResult`: query, mode, scoreKind, retrieval status, total, reranked, rerank status, ACL status, elapsedMs, hits. |
| `POST /knowledge/import` | `settings` | `{files[], baseId?, conflict?, parentDirectoryId?}` | `DefaultImportResult` with `baseId`, `baseName`, `baseCreated`. All three upload routes reject invalid `conflict` values with HTTP 400. Use `detect`, `keep`, `rename` or `replace`. Batch uploads validate filenames and supplied Base64 before import. Only conflict detection can omit content. Only omitted IDs select the default base or root folder. Supplied IDs must be nonempty strings. A folder ID requires an existing destination. Encode the complete file once using standard Base64 without line breaks. Trailing padding is optional. |
| `GET /knowledge/default-base` | `read` + base access | none | `{baseId: string or null, base: BaseSummary or null}`. Returns nulls when the default base is not readable by the caller. |
| `PUT /knowledge/default-base` | `settings` | `{baseId: string or null}` | Same shape. |
| `POST /knowledge/default-base/ensure` | `settings` | `{nameHint?}` | `{baseId, baseName, baseCreated, base}`. |
| `GET /knowledge/pipeline` | `read` + base access | query `baseId` required | Pipeline snapshot described in section 2.12. |
| `GET /knowledge/imports` | `read` | none | Job list; non-settings callers see only jobs for bases they can access. |
| `GET /knowledge/indexing-status` | `read` | none | Live and recent indexing rows filtered by document visibility. Status is `running`, `completed` or `failed`. A live retry takes precedence over history. Readers receive stable failure codes. |
| `GET /knowledge/processing` | `settings` | none | Global pause snapshot; section 2.14. |
| `POST /knowledge/processing/pause` | `settings` + panel header in every authentication mode | none | Suspends existing jobs and releases inference workers. |
| `POST /knowledge/processing/resume` | `settings` + panel header in every authentication mode | none | Resumes the same jobs and restores the configured worker pool. |
| `GET /knowledge/import-directory/:jobId` | `read` + base access | none | Directory import job record only; a reindex job id answers 404 like an unknown id. A job for an inaccessible base answers 404. |
| `POST /knowledge/import-directory/:jobId/cancel` | `sync`, plus base access | none | `{cancelled: true}`. Unknown job ids and reindex job ids are ignored; jobs from bases the caller cannot read answer 404. |
| `GET /knowledge/reindex/:jobId` | `read` + base access | none | Reindex job record only; a directory job id answers 404. Non-`settings` callers also lose `importedBy`/`quota` (normally absent for a reindex job). |
| `POST /knowledge/reindex/:jobId/cancel` | `settings` + base access | none | `{cancelled: true}`. Unknown job IDs and directory jobs are ignored. An existing reindex job on an inaccessible base returns 404. |
| `GET /knowledge/notifications` | `read` | none | Current user's notifications, newest first, 50 default. `authMode: none` uses the `public` bucket. |
| `POST /knowledge/notifications/:id/read` | `read` | none | `{read: true}`. Only the owner's row is updated. |

After a restart an AD job waiting for sign-in is visible under its original
job ID. `done: true` means that the current attempt stopped. Check
`suspended: true` before treating that stop as final. Sign back in with
the original account to resume, or cancel the saved job. For a completed
attempt also check `cancelled`, `partial` and `errors` where available.
The job list omits private bases owned by other users, including for
administrators. Readers without settings permission receive no file details.
For these readers `countsRedacted: true` marks placeholder zeros and empty
error lists. Use `partial`, `suspended` and `cancelled` to interpret `done`.
A failed item sets `partial` even when its details are hidden.

Additional permission checks apply to the following operations.

- Readers can open their personal notifications in the library header.
- `POST /reindex/:jobId/cancel` requires `settings`, matching the start route.
- `POST /import` (base-less) requires `settings`, while `files-batch` on an
  owned base is allowed to a reader.
- All `/processors/managed/*` operations, creating cache directories and moving
  model files require `settings`. Processor checks still use `models`.

### 7.7 Model, OCR, and Ollama routes

| Method and path | Permission | Request | Response and notes |
|---|---|---|---|
| `GET /knowledge/model-suggestions` | `models` | none | `{embedding[], local[], rerank[], ollamaEmbedding[], ollamaVision[]}`. |
| `GET /knowledge/local-models` | `models` | none | `LocalModelSummary[]` with status, progress, health, support, dimensions, latency. |
| `GET /knowledge/local-model-status` | `read` | query `model?`, `baseId?` | `LocalModelStatus` for the selected base or global settings. Verified accelerator files count as ready even when the workers are unloaded. |
| `POST /knowledge/probe-embedding-dimensions` | `models`; `settings` when `baseUrl` is private or loopback | `{baseId?, provider?, baseUrl?, model?, apiKey?, inheritApiKey?}` | Vector width. Set `inheritApiKey` to true when removing a base key override at the configured global endpoint. A base probe also requires `settings` and base access. Omitting the key uses the saved connection only for its configured provider and endpoint. An empty base URL in a base probe selects the global endpoint. Global OpenAI-compatible embeddings require a nonempty URL. Local catalog models answer without loading. Non-http(s) URLs answer 400. |
| `POST /knowledge/local-models/download` | `models` | query `model` | Model summary; download runs in the worker. |
| `POST /knowledge/local-models/cancel` | `models` | query `model` | Model summary. |
| `DELETE /knowledge/local-models/remove` | `models` | query `model` | Model summary. |
| `POST /knowledge/local-models/self-test` | `models` | `{id}` | Model summary with validation result. |
| `POST /knowledge/local-models/custom` | `models` | `{id}` | Registers a custom local reranker. |
| `POST /knowledge/local-models/cache-directory` | `settings` | `{path?}` | `{path}`; creates the directory. |
| `POST /knowledge/local-models/migrate` | `settings` | `{to, operationId?}` | `{moved, from, to}`. Refuses active downloads, indexing, conflicting destinations and overlapping MinerU roots. Copies recognized model files before saving the new location. Supply an empty string to use the profile default. Retrying the same interrupted migration verifies any earlier copy. |
| `GET /knowledge/ocr/install-status` | `settings` | none | `OcrInstallStatus`: state, progress, bytes, root, managed, legacyDetected, message and optional `removable` and `revision` fields for removal. An owned incomplete installation can be removed. |
| `POST /knowledge/ocr/install` | `settings` | none | First status snapshot; 409 `install_running` or `already_installed`, 409 `unsupported_platform`, 400 `invalid_root`. |
| `POST /knowledge/ocr/install/cancel` | `settings` | none | Status after requesting cancellation. |
| `DELETE /knowledge/ocr/remove` | `settings` | `{root, revision}` from install status | `{removed, root}`. Refuses running or changed installations with 409. Legacy installs remain untouched. |
| `GET /knowledge/local-ocr` | `models` | none | Legacy `OcrModelStatus` derived from the managed installer state. |
| `POST /knowledge/local-ocr/download` | `models` | none | `409 ocr_managed`. Use the managed installer. |
| `DELETE /knowledge/local-ocr/remove` | `models` | none | `409 ocr_managed`. The legacy release is never removed. |
| `GET /knowledge/local-ollama/tags` | `models` | query `baseUrl` | `{models: [{name, size?}]}`. |
| `POST /knowledge/local-ollama/pull` | `models` | `{model, baseUrl?}` | `{started: true, jobId, endpoint}`. Poll the returned attempt ID for completion. An active attempt on the same server and model is reused. A retry after cancellation gets a new ID. |
| `DELETE /knowledge/local-ollama/pull` | `models` | query `model` and `jobId` | `{cancelled: true}`. |
| `DELETE /knowledge/local-ollama/delete` | `models` | `{model, baseUrl?}` | `{deleted: true}`. |
| `GET /knowledge/local-ollama/status` | `models` | query `model` and `jobId` | Pull status for this server and model. |
| `GET /knowledge/local-ollama/pulls` | `models` | none | `{pulls: [...]}` with job IDs and safe endpoint labels for in-flight pulls. A client without a job ID can select by name only when the name identifies one job. |

### 7.8 Managed MinerU routes

The `/processors/managed/*` routes are loopback-only regardless of permission:
`requireLocalManagement` requires a host bound to `127.0.0.1`, a loopback peer,
a loopback `Host` header, the `x-dsh-mineru-management: 1` header, no
cross-site fetch metadata, a matching `Origin` when present, and JSON for
non-GET methods.

| Method and path | Permission | Request | Response |
|---|---|---|---|
| `GET /knowledge/processors/managed/status` | `settings` | none | Deployment status. |
| `POST /knowledge/processors/managed/plan` | `settings` | `{root, existingModels?, pythonExecutable?}` | Preflight plan with sizes and reuse. |
| `POST /knowledge/processors/managed/python` | `settings` | `{executable?}` | Detected Python environments. |
| `POST /knowledge/processors/managed/prepare` | `settings` | `{planId, confirm: true}` | Prepared deployment. |
| `POST /knowledge/processors/managed/start` | `settings` | none | Start service. |
| `POST /knowledge/processors/managed/stop` | `settings` | none | Stop service. |
| `POST /knowledge/processors/managed/cancel` | `settings` | none | Cancel current task. |
| `POST /knowledge/processors/managed/use` | `settings` | none | Sets `documentProcessorProvider: mineru-local` and tier `basic`. |

`POST /knowledge/processors/check` is a normal `models` route, not a managed
route. It probes the saved MinerU endpoint (version, tiers, latency class) and
does not upload a file. It is not loopback-gated.

### 7.9 Error codes

Common responses include the following. Check the error code before retrying.

| Status | Codes and sources |
|---|---|
| 400 | `invalid_request` (bad body, query, mode, interval, oversized body), `invalid_root` (OCR root), `auth_disabled` (login or password in the wrong mode). |
| 401 | `unauthorized` (no session), `invalid_credentials`. |
| 403 | `forbidden` (permission or first-run location), `no_permissions` (no Knowledge group), `account_disabled`, `local_management_only`, `invalid_host`, `management_header_required`, `cross_origin_request`. |
| 404 | `not_found` (missing base, document, job or evidence asset), `not-found` (unknown route), `source unavailable`. |
| 409 | `processing_paused` (wait for resume), `conflict` (conflicting updates or source changes), `ambiguous_source`, `source_path_conflict`, `recursive_confirmation_required`, `install_running`, `already_installed`, `unsupported_platform`, `password_required`. |
| 413 | `storage_quota_exceeded` (check the payer’s storage limit), `original_too_large` (the original exceeds the download buffer). |
| 415 | `invalid_content_type` on managed MinerU non-GET requests. |
| 429 | `rate_limited`, `ocr_busy` (citation OCR queue full). Wait before retrying. |
| 500 | `error` (unclassified), `invalid_manifest` (OCR pin mismatch). |
| 503 | `storage_unavailable` (durable store failed), `auth_unavailable` (AD backend or group service). |
| 504 | `timeout` (request deadline reached). Check job status before repeating a write. |

### 7.10 Reader-visible redaction and resource guards

Reader responses hide deployment internals. Base summaries blank provider
keys, endpoint credentials, query strings, `ovModelDir`, `ovPython`, SMB
`localRoot`, SharePoint delta tokens, and YouTube cookies. Non-settings callers
also lose source paths. Import and reindex job lists omit the current file for
readers, and job details omit error lists; jobs for another user's private base
are hidden even from administrators. `GET /default-base` resolves the base
through the caller's readable set and returns nulls when it is not visible.
Search ACL telemetry reports a boolean hidden signal rather than an exact
denied count. SharePoint status and delete-impact responses drop drive
coordinates and aggregate hidden-descendant counts for readers.

Archive inflation uses one actual-byte budget per archive. Legacy cloud
MinerU upload and result URLs require HTTP(S), public addresses and no
embedded credentials. Redirects are refused and the result ZIP limit is
64 MiB. For self-hosted MinerU the result download can follow up to four
permitted GET redirects. A local endpoint must keep results on its own
origin. HTTPS cannot downgrade to HTTP. The limits are 128 MiB compressed,
256 MiB expanded and 32 MiB per member.

### 7.11 Unknown routes

A method and path pair that no branch matches returns HTTP 404 with
`{"ok":false,"error":{"code":"not-found","message":"no route for <METHOD> <path>"}}`.
This is distinct from a known route whose entity is missing (`not_found`).

---

## 8. Model-facing tools

### 8.1 Registration, guard, and prompt

`tool-knowledge` registers 17 tools. A `tools.guard` hook denies every
`knowledge_*` call when knowledge invocation is disabled, and denies mutating
tools in AD mode. A `tools/pre-execute` hook asks for user approval before
`knowledge_delete_base` and `knowledge_delete_document`.

The `knowledge:usage` system prompt section is described in section 4.11.
`knowledge_search` describes when to search. The optional usage prompt lists
selected bases. `knowledge_list_bases` returns the current visible catalogue.

### 8.2 Tool table

The split-server bridge exposes five tools. Use `knowledge_list_bases` and
`knowledge_list_documents` to browse, `knowledge_search` for up to eight
passages, `knowledge_read_document` with a `documentId` and zero-based
chunk `index` to read one passage, and `knowledge_research` for an investigation.
The bridge omits storage paths. The full table below describes the combined
installation, which also supports administration and additional search filters.

| Tool | Parameters | Returns | Constraints |
|---|---|---|---|
| `knowledge_research` | `question`, `baseId?`, `baseIds[]?`, `maxSteps?` | `status`, `plan`, `steps`, `findings`, `gaps`, optional `answer` | The configured planner investigates on the indexer or in Harness. The active chat model answers. |
| `knowledge_search` | `depth?`, `query?`, `userMessage?`, `keywords[]`, `baseId?`, `baseIds[]`, `topK?`, `mode?`, `docIds[]`, `excludeDocIds[]`, `titleIncludes?`, `titleExcludes[]`, `sourceTypes[]`, `updatedAfter?`, `updatedBefore?`, `extraQueries[]` | `SearchResult` fields plus `citations[]` and, for `depth: deep`, `research` with queries, round count and notes | Requires `query` or `userMessage` (trimmed, 1 to 2,000 chars). `baseId` and `baseIds` are mutually exclusive. At most 3 extra variants. Base scope is the enabled scope. Omitted chunks are excluded from hits and their surrounding evidence. |
| `knowledge_list_bases` | `baseId?`, `offset?`, `limit?` | `{bases[], totalItems, nextOffset?}` or `{baseId, totalItems, nodes[], nextOffset?}` outline | With no id, lists enabled, service-visible bases with counts. With an id, returns a pre-order outline of that base. |
| `knowledge_create_base` | `name`, `description?` | `{id, name}` | Creates an unowned base. Blocked in AD mode. |
| `knowledge_delete_base` | `baseId` | `{deleted: true}` | Base must be enabled and service-visible. Approval prompt. Blocked in AD. |
| `knowledge_add_document` | `baseId`, `title`, `content` | `{id, title, chunkCount}` | Text import; content-hash duplicate error. Blocked in AD. |
| `knowledge_list_documents` | `baseId`, `offset?`, `limit?` | `{documents[], totalItems, nextOffset?}` with id, title, chunkCount, charCount, sourceType and optional sourcePath | Available in AD for service-visible bases. AD omits `sourcePath`. |
| `knowledge_delete_document` | `baseId`, `documentId`, `recursive?` | `{deleted: true}` | `documentId` must belong to `baseId`. Non-empty directory requires `recursive`. Approval prompt. Blocked in AD. |
| `knowledge_import_url` | `baseId`, `url`, `title?` | `{id, title, chunkCount}` | Honors the tool execution signal. Blocked in AD. |
| `knowledge_refresh_url` | `documentId` | `{changed, title, chunkCount}` | URL document only. Blocked in AD. |
| `knowledge_stats` | `baseId?` | documentCount, chunkCount, charCount, tokenCount, embedded | With no id, aggregates enabled and service-visible bases. |
| `knowledge_get_document` | `documentId`, `chunkOffset?`, `chunkLimit?`, `anchorChunkId?`, `anchorIndex?`, `before?`, `after?`, `maxTokens?`, `focus?`, `crossHeading?` | `{readMode, id, title, sourceType, charCount, chunkCount, nextChunkOffset?, truncated, processing?, chunks[], contextWindow?}` | Page mode: offset default 0, limit default 20 maximum 50. Context mode: exactly one anchor, before/after 0 to 10, maxTokens 128 to 4096, focus up to 500 chars. Anchors and pagination cannot be mixed. |
| `knowledge_read_evidence` | `documentId`, `revision?`, `pageIndex?`, `blockId?`, `blockOffset?`, `maxTokens?` | `DocumentEvidence` with blocks, assets, estimatedTokens, truncated, next cursor | `blockOffset` requires `blockId`. A stale revision is rejected. |
| `knowledge_reindex_document` | `baseId`, `documentId`, `mode?` | `{id, title, chunkCount, sync?, lexicalOnlyAfterFailure?}` | Document must belong to the base. A path-bound directory with no mode rescans disk. |
| `knowledge_reindex_base` | `baseId` | `{reindexed, skipped, failed, items[]}` | Synchronous sweep. Successful and skipped counts refer to source roots. Failures count individual items. Busy roots are skipped. |
| `knowledge_read_document` | `documentId`, `charStart?`, `charEnd?`, `pattern?`, `maxMatches?`, `ignoreCase?` | Read slice or grep matches | Read slices cap at 20,000 characters. Grep uses a JavaScript regex over complete lines and returns up to 200 previews (default 50). Above 50,000 matches, `truncated` marks `totalMatches` as a lower bound. A disposable worker enforces a 1.5 second deadline. Patterns are limited to 2,048 characters and documents to 64 Mi UTF-16 code units. |
| `knowledge_omit_results` | `chunkIds[]`, `confirmNone?` | `{omitted, note}` | Per-agent in-memory set. Empty ids without `confirmNone` is an error. |

### 8.3 Tool behaviour details

**Model-directed research**

Ask for deep research in ordinary language. The model calls `knowledge_research`
for explicit requests and obscure questions. The chat asks for confirmation
before research begins. **Cancel** returns a short instruction to continue
the original question with ordinary search and document reads. No credit is recorded
for cancellation, missing confirmation, timeout or partial results. Each
completed run adds one to the usage log. There is no spending limit.

Choose a chat model in Harness. The plugin does not supply a fallback chat
model. Deep research requires a model that can call tools. Chat providers
share one citation resolver. It checks a quoted filename reference against
the passages returned in this turn and adds a link only for a unique match.
An annotation like “note 08” is not a page number.

`knowledge_research` accepts a question of 1 to 2,000 UTF-16 units. Name one
base or supply a list, never both. Omit the scope for all enabled bases
visible to chat. An empty list selects none. The tool respects per-agent
omissions. A changed selection, changed source or loss of access during a
decision can stop the investigation.

Each call has 3–16 model decisions (default 16), at most 12 distinct searches,
up to four matches per query and a five-minute deadline after confirmation. Two investigations
can run at once per tool registration. The model can request up to two
extra searches alongside a follow-up and can read up to two passages either
side of a source per action. The last decision is reserved for synthesis.

The indexing server plans by default. Administrators can select Harness planning and set a disconnect delay. Only indexing server planning continues unattended. Either way, the final assistant receives checked evidence and gaps without the planner's draft. See the [two-server setup](it-runbook.md#separate-the-chat-and-indexing-servers) for placement and the option to keep originals on a mounted drive or SharePoint. Each research decision can
use up to 8,192 output tokens. If the response reaches this limit, the tool
discards it and can spend one remaining decision on a retry. This does not
extend the deadline or change the final chat response settings.

Verified quotation links carry offsets in the cited revision so a PDF
can highlight the same passage from an inline citation or the Sources list.
Chat supplies `quoteOnly=1` on citation and text requests so a missing
quotation never highlights an entire chunk. The chat plugin builds a
document list from links in this turn's library evidence, including
retrieved research passages. It groups the links by whether the answer
cited the document, with one representative link per document. Use the
inline links for additional passages in the same document. Directory
listings and failed calls do not contribute links.

The structured result lists a plan, actions, up to eight findings and
remaining gaps. Each finding has a claim, a source handle such as `S1`,
a verbatim quote, a citation and the base, document and chunk IDs.
The optional answer uses these handles. It is omitted for incomplete
reports. The model receives source handles, citation links and verified
quotations. Claim summaries stay in the structured result. The renderer can
omit whole entries to fit the estimated 8,192-token budget.

- `complete` means the model supplied checked quotations and reported no gaps.
- `partial` indicates an unresolved question, a retrieval problem or a stopped investigation with some evidence.
- `unavailable` means the workflow could not proceed, for example because no chat model was selected.

For a [sample question](search-guide.md#asking-for-a-deeper-search) and
[deployment checks](it-runbook.md#enable-model-directed-research), see the guides.

`knowledge_search`:

- All retrieval modes use the trimmed `query` when nonblank. Otherwise
  the tool uses the trimmed `userMessage`. For another phrasing, use
  `extraQueries`. Read the document title from `hits[].documentTitle`.
- `keywords` and `extraQueries` are combined, filtered for non-empty strings,
  and the first three are passed as `queries`.
- The enabled scope is resolved with `resolveInvocationScope(args.baseIds)`.
  An absent scope means all; a stale or empty selection can mean none.
- A `baseId` outside the enabled scope is an error.
- The tool then calls `knowledge.search` or `knowledge.deepResearch`, which uses the service principal, so
  unshared SMB, Graph and private bases are unavailable in AD even if named.
- Light search is the default. The fixed `depth: deep` search follows up inside up to two
  documents, then combines ranks across rounds. Each round can use its own
  reranker. The final scores use reciprocal rank fusion (`scoreKind: rrf`,
  `reranked: false`). Elapsed time covers all rounds. The rendered heading
  shortens long query variants to 160 UTF-16 units plus an ellipsis. The
  structured result retains the full queries. Light search may include `acl`
  with the filtering mode, checked and hidden counts, and elapsed time.
- `citations[]` is built only for the visible hits after omission filtering.

`knowledge_list_bases`:

- The catalogue and document list reflect the current scope on each call.
  Both accept a zero-based `offset` and a `limit` of 1–100 (default 40).
  Pages may end early at about 12,000 serialized characters. Pass `nextOffset`
  as the next offset until it is absent.
- The returned list is computed per call from `enabledBases()` filtered by
  `baseVisibleToService`.
- The outline contains depth, docId, title, type, and status for each node on that page.

`knowledge_get_document`:

- Page mode uses a real SQL LIMIT/OFFSET.
- Context mode returns ordered `before`, `anchor`, and `after` excerpts, with
  `truncated` set from `hasMoreBefore || hasMoreAfter`.
- The output includes `processing` when the document has it.

`knowledge_reindex_document`:

- A directory container with a `sourcePath` and no mode performs a full disk
  rescan and returns the sync summary. When quota stops a scan,
  `sync.unprocessed` is a lower bound on discovered files that never started.
  Zero can still mean the scan stopped before visiting other folders.
- A directory with a mode, or without a source path, recursively reindexes its
  children.
- `rechunk` uses stored evidence without rerunning the parser. If the
  processor cannot be safely retried, the operator must check the submission
  before using **Reparse** in the panel. If embedding fails on a first
  publication, `lexicalOnlyAfterFailure: true` means that only keyword search
  is available for the resulting passages.
- Both default file reindexing and explicit `reparse` can incur parser
  charges. Explicit `reparse` requires the live file when a path is set,
  otherwise the saved original. A failed parse leaves published evidence
  in place and reports an error. Default reindexing can fall back to a
  stored copy, persisted text, a matching parsed artifact or a reconstruction
  verified against the published text digest.

### 8.4 AD restrictions

As described in section 6.10, only the read-only set is exposed in AD mode.
The guard message is: knowledge changes are disabled for model tools in AD
mode; use the signed-in knowledge panel. `requireBaseEnabled` separately
rejects unshared SMB, Graph and private bases.

### 8.5 Auto-retrieval injection

Described in section 4.8. The injected message is not a tool result; it is a
user-role message with source `dsh-knowledge`. It is inserted after the last
claimed user message. The plugin's own background messages are excluded from
the user-text extraction, so an injection cannot trigger another retrieval.

### 8.6 Tool limits

| Limit | Value |
|---|---|
| Search query length | 2,000 characters |
| Extra query variants in the tool | 3 |
| Search topK | 1 to 50, rounded down. Light search uses the configured default. Deep search defaults to 20 with at most four passages per document. |
| Document page limit | 20 default, 50 maximum |
| Context before/after | 10 maximum each |
| Context token budget | 128 to 4,096, default 1,600 |
| Read slice | 20,000 characters |
| Grep matches | 200 maximum |
| Evidence tokens | 128 to 4,096 |
| Rendered search output | 8,192 estimated tokens |

---

## 9. Browser client

### 9.1 Entry points

- A sidebar footer action labelled with the `nav` string (Knowledge in
  English, 知识库 in Chinese) opens a frame-wide modal panel over the
  workspace. The panel is not inside Settings, matching Cherry Studio's
  top-level knowledge page.
- A Settings section "Local Models" hosts model downloads, OCR installation,
  Ollama, cache directory management, and custom rerankers.
- Select the citation filename to open the indexed text in **Source** in the right sidebar. Select the separate **original** link to open the original file in **Original** when available.
- A document-level observer implements working-details collapse.

### 9.2 Panel layout

| Area | Contents |
|---|---|
| Header | Title, busy spinner, user name and sign-out when authentication is enabled, knowledge invocation toggle and scope menu, close button. |
| Sidebar | Base search box, New base, New group, collapsible group sections with counts and group menus. Width is draggable by a sash. |
| Main, no base selected | Drop zone and buttons for choosing files or creating a base. Dropping files on an empty workspace creates a base. |
| Main, base selected | Base avatar, name, shared badge, stale-embedding warning, Recall Test and Settings buttons, pipeline panel, source toolbar, document table, pagination. |
| Side panel | Recall test or the settings panel, shown beside the document list. |

The settings panel's base scope shows an effective-config line with the
embedding provider, model, search mode, and threshold before the editable
fields.

### 9.3 Adding sources

The "Add source" menu has five entries:

| Entry | Action |
|---|---|
| File | Native file picker; up to 20 files; each up to 90 MiB; unsupported files are skipped with a notice. |
| Dir | Native directory picker when the host provides one; imports the tree with nested folders. |
| Path | Text prompt for an absolute server path; imports a file or a directory tree. |
| URL | Enter the URL. Rename the document after import if needed. |
| Text | Dialog for a title and body; adds a text document. |

Drag and drop is accepted over the document card. Files over the client cap
are reported per file; an unsupported selection is reported with a skipped
count.

The document table shows checkbox, name, type, status, updated time, and a row
menu. Rows are filtered to the current directory container and paginated 100
at a time with a "Load more" button. Selecting rows replaces the toolbar with
bulk reindex and bulk delete actions. Typing in a directory drills into it and
shows a back button.

The row menu offers view source, view chunks, cancel while processing,
reindex, reparse, rechunk when structured processing exists, refresh for URL
documents, bind or edit the source path for top-level files and folders outside Graph,
sync interval choices
for path-bound directories, and delete. Deleting a non-empty directory opens a
cascade confirmation that shows the impact counts.

### 9.4 Document detail

The detail panel has up to three tabs:

| Tab | Contents |
|---|---|
| Preview | Parsed text with a preview cap of 200,000 characters; for PDFs, an embedded PDF viewer with page navigation. |
| Chunks | The document's chunks with index, heading, text, and source-reference links. |
| Evidence | Structured blocks, page indices, normalized regions, asset links, and continuation controls. Shown only when `processing` exists. |

Preview and Chunks fetch only the active tab's data. A PDF preview skips
the parsed text. The panel fetches `/raw` and opens a temporary blob URL in the browser’s
PDF viewer. Files over 100 MiB
are reported as too large for the embedded viewer and are offered as a
download instead.

Document summaries carry an opaque `publication` value. Pass it as a query
parameter to the document, `/chunks` and `/raw` GET routes to keep the preview
and each page on one revision. On HTTP 409, refresh the list and restart at
the first page. The panel does this automatically. Evidence uses its own
`processing.revision`.

The citation viewer uses the `publication` returned by `/text-window` or
`/citation-view` for the original-file link. The text or page `revision`
identifies the displayed representation and can differ from the original's
publication. If the file changed, the link asks you to reload the citation.

### 9.5 Recall test

For stored uploads, search returns a relative `citationPath` when the hit
still matches the original. Click the file title to open the passage.
Copied citations include document and chunk IDs, the available revision
and a link resolved against the current listener.

The Recall panel searches only the selected base, with no explicit Top K or
mode, so it uses the base's effective config. The panel shows the following details.

- result count, elapsed milliseconds, rerank time when applied, and the top
  score as a percentage when there are hits
- the search method and scoring method, or a notice when no search ran or
  all attempted searches failed
- a warning if reranking failed or was skipped and the reason when available
- one card per hit with title, chunk index, relevance percentage, a copy
  citation button, an expand control, and source-reference links
- the last 20 queries, with controls to replay, remove or clear them.
  History stays in memory while the Knowledge section remains open, even
  when you close Recall or switch bases. Replay searches the current base.
  Clearing history or unloading the Knowledge section removes it.

### 9.6 Settings panel

Scope switch: Base or Global defaults. Switching discards unsaved edits.

Base scope shows an effective-config summary and, for users with
`canConfigure`, a shared checkbox.

| Section | Fields |
|---|---|
| Document processing | Processor (`builtin`, `mineru-local`, `mineru`), MinerU URL/key/tier for local, cloud key/host for cloud, test connection for a saved local config, processing timeout, import concurrency, structured chunking switch, image caption provider/model/base URL/key, and the managed OCR card in global scope. |
| Embedding | Provider (`none`, `openai`, `ollama`, `local`), provider-specific model and endpoint fields, API key, batch size with 1/4/8 presets, local model readiness, rebuild warning. |
| Rerank | Model id with suggestions, base URL, API key, rerank candidate limit, local rerank timeout when the model starts with `local:`. |
| Retrieval tuning | Search mode, Top K slider 1 to 50, threshold slider in Auto, Hybrid and Vector modes and in Lexical mode with a reranker, sibling context slider 0 to 3. |
| Usage (admin) | Dashboard and recent sign-ins described below. |
| Advanced | Smart chunk, semantic chunk and threshold, chunk token limit, conflict strategy, URL refresh hours, resume interrupted imports, auto-retrieve and mode, acknowledge-first, auto-retrieve citation (global only), auto-retrieve weight, inject usage prompt, collapse working details (global only), chunk separator, chunk size, chunk overlap, RRF vector weight. |

Saving:

- For users with models permission, selecting a different embedding provider
  or model runs a dimension probe unless embeddings are disabled. A failed
  probe blocks the save and shows the error.
- Global saves send only changed fields as runtime overrides.
- Base saves send only edited settings, including `shared` if changed.
  Setting a string back to its global value clears the override. Saving
  a retrieval setting preserves ownership, mounts and hidden credentials.
- The host may refuse an embedding-model change on a non-empty base that
  already has vectors; the panel surfaces that message.

### 9.7 Local Models settings section

The Settings section contains:

- Hugging Face mirror field and save.
- Cache directory field with browser picker, save, migrate, and open actions.
  Migration refuses during an active download and refuses a path that overlaps
  the managed MinerU root.
- Worker idle timeout field and save.
- Custom reranker registration with a repository id and an acceptance
  checkbox.
- A card per registered local model with name, subtitle, support badge,
  readiness, download progress and cancel, error text, remove, and self-test
  for rerankers.
- The managed OvisOCR3 install card.
- Ollama: installed model list with delete, recommended embedding and vision
  models, pull with progress and cancel, and a refresh action.

The OCR card polls install status once on mount and every 2 seconds only while
an install is active. It shows install, cancel, and remove, the configured
root, progress in bytes, and legacy detection. It never offers to remove a
legacy install.

### 9.8 Usage dashboard and notifications

The dashboard and its host route require `settings`.

Contents:

- Five total cards: users, searches, tokens, storage in GB, average latency.
- A per-user table: user id, storage, searches, tokens, average latency, last
  seen, Active/Disabled, storage limit, and an enable/disable button.
- A storage-share pie with the top 7 users plus an Other slice.
- A per-user activity bar chart with independent scales for searches and
  tokens.
- A 30-day search sparkline.
- Up to 10 recent sign-in events.

The library header has a separate **Notifications** button for readers and
administrators. Open a notice to mark it read. Only the current account's
notices are listed.

The dashboard loads `GET /usage` and `GET /usage/timeseries?days=30` once when
the panel mounts. It does not poll.

### 9.9 Invocation toggle

The header toggle has two controls:

- The main button flips `enabled`.
- The scope menu opens only when enabled. It lists All and every base with a
  checkbox.

Selection semantics:

- `hasSelection: false` means all eligible bases. In AD an empty visible list
  with `hasSelection: true` means no selected base is available to this caller.
- Switching invocation off or on preserves the saved selection.
- Editing an individual pin keeps any hidden pins. Unchecking the last visible
  pin leaves invocation on if the saved list still contains other pins.
- Unchecking one base while all are active selects the remaining visible bases.
- Unchecking the last selected base disables invocation and preserves that ID.
  To explicitly select all eligible bases, send `enabledBaseIds: []`.

The toggle writes `PUT /knowledge-toggle` and updates local state from the
response.

### 9.10 Setup banner

The source-viewer module polls `GET /knowledge/setup-status` every 3 seconds
and shows progress above **Knowledge** in the left sidebar while required steps
are pending. Expand the sidebar and select the status line to see the steps and retry controls.

- The progress bar averages progress for required steps (`optional !== true`).
  A step counts as complete only after it reports ready.
- The packaged configuration enables managed OCR installation on first
  open of a new empty durable library. An existing library retains manual
  installation. Set `DSH_KNOWLEDGE_SKIP_STARTUP_DOWNLOADS=1` to suppress
  automatic startup downloads. This leaves explicit setup available.
- A failed encoder download does not prevent an attempt to fetch the reranker.
- Each step shows a check, percentage, exclamation, or ellipsis plus its label.
- When the configured accelerator files have changed or all workers have
  failed, operators see a repair message. Verify the installed files and
  worker status. A model download cannot repair an active accelerator
  binding. The setup button appears only for other pending downloads.
- The banner is removed and polling stops when `ready` is true or there are no
  required steps.
- Polling stops on a 401/403 response; it keeps the existing cadence on a
  network error.

On Linux x86-64 the OCR step remains required for a complete installation.
On other platforms onboarding shows the available text features without
waiting for a managed OCR installation that cannot run on that host.

### 9.11 Chat toggles and working collapse

For settings with both scopes, a base inherits the global default until you
set an override. For example, the base webhook replaces the global webhook
for that base. Configure the webhook through the API. The settings panel
does not expose it.

| Setting | Scope | Default | Effect |
|---|---|---|---|
| `acknowledgeFirst` | Global and per base | false | Requests an acknowledgement before searching the relevant bases. |
| `notificationWebhookUrl` | Global and per base | empty | When set to an http(s) URL, completion notifications are also POSTed there as JSON. Delivery is best-effort and never blocks indexing. |
| `autoRetrieveCitation` | Global | true | Adds the instruction to cite auto-retrieved source labels. |
| `collapseWorking` | Global, browser-only | false | Folds metadata rows into one non-expandable Working row. |
| `injectUsagePrompt` | Global and per base | true | Includes the base in the usage prompt catalogue. |
| `autoRetrieve` | Global and per base | true | Enables proactive retrieval. |
| `autoRetrieveMode` | Global and per base | `every` | `every`, `first`, or `manual`. |
| `autoRetrieveWeight` | Global and per base | 3 | Seat cap per injection, 0 to 5. |

Working collapse:

- Collapse happens only when the global value is explicitly true and the
  conversation has not opted out.
- The per-conversation "Show working details" action is registered in the chat
  header's context menu and stored under localStorage key
  `dsh-knowledge:working-details:<sessionId>`.
- The per-conversation override can only reveal rows; it cannot enable
  collapsing when the global setting is off.
- Rows are matched by `data-chat-flow-kind` values `context`, `tool-call`, and
  `turn-process`, by `data-variant="think"`, and by a text fallback over
  disclosure labels.
- The replacement row is inert (`pointer-events: none`), not expandable, and
  says Working.
- Answer content is never hidden. An unrecognized DOM produces no matches.

The code and `tests/config.spec.ts` agree that the default is false. Several
comments in `config.ts`, `types.ts`, and the locale hint say "default",
implying on; they are stale.

---

## 10. Configuration

### 10.1 Layers and precedence

Highest precedence last:

1. Schema defaults in `Config` (`src/knowledge/config.ts`).
2. The bundle row `config:` in `cordis.patch.yml`.
3. Runtime overrides saved from the panel, stored in the domain global slot.
4. Per-base `config`, for fields the base schema accepts.

Upper Cordis patch layers can replace the bundle row by `id`, so an operator
patch can override the bundle's deployment defaults before the plugin starts.

Within the plugin, `resolveConfig` merges deployment config then runtime
overrides, and `resolveConfigFor` then layers a base's config. An empty string
in a base override is removed by `mergeBaseConfig`, which makes the base inherit
the global value.

### 10.2 Key reference

Columns: default is the schema default, with the bundle patch value in
parentheses when different. "Base" means the field exists in
`BaseConfig`/`baseConfigSchema`. "Runtime" means the field exists in
`ConfigOverrides`/`configOverridesSchema` and can be changed from the panel or
`PUT /config`.

**Embedding**

| Key | Type | Default | Base | Runtime | Effect |
|---|---|---|---|---|---|
| `embeddingProvider` | `openai`, `ollama`, `local`, `none` | `local` | Yes | Yes | Selects the embedding backend. `none` keeps bases lexical-only. |
| `embeddingBaseUrl` | string | `''` | Yes | Yes | API root for OpenAI-compatible or Ollama embeddings. |
| `embeddingModel` | string | `onnx-community/Qwen3-Embedding-0.6B-ONNX` | Yes | Yes | Model id. Local models come from the registry. |
| `embeddingApiKey` | string | `''` | Yes | Yes | API key. Resolution order is runtime override, `KNOWLEDGE_API_KEY`, deployment config. |
| `embeddingBatchSize` | integer 1 to 512 | `32` | Yes | Yes | Remote request size. A pooled local dispatch accepts up to 128 passages, with separate limits per worker. Single-worker local batches are capped at eight. |
| `localEmbeddingDevice` | `auto`, `npu`, `igpu`, `cpu` | `auto` | Yes | Yes | Automatic routing shares work among qualified workers, including the main GPU when enabled. Explicit choices restrict routing. A base can use the shared pool only when its effective settings match the global pool and its model is supported. Other local configurations use the CPU runtime. |
| `localEmbeddingLanes` | string | `auto` | Yes | Yes | Multi-lane layout for `auto`: comma-separated `igpu,npu,main,cpu`. The aliases `gpu1` and `gpu.1` also select the main GPU. Use `cpu:N` for 1–16 CPU workers. An empty global layout disables the pool. New settings reject unknown tokens and layouts with no enabled lane. |
| `localEmbeddingCpuInstances` | integer 1 to 8 | auto | Yes | Yes | CPU OpenVINO worker processes used by the pool. Automatic sizing allows up to 16 workers. With 64 cores, four reserved and four threads per worker, it selects 15. |
| `localEmbeddingCpuThreads` | integer 2 to 64 | `4` | Yes | Yes | Inference threads per CPU worker. The effective reserve is capped at the available cores minus two, with a minimum reserve of zero. The runtime can use a single thread on a one-core host. |
| `localEmbeddingCpuReserve` | integer 0 to 64 | `4` | Yes | Yes | Cores the CPU lanes leave free for the system and interactive work. |
| `localEmbeddingMainGpu` | boolean | `true` | Yes | Yes | Adds the discrete `GPU.1` worker as another lane. `auto` only; explicit `igpu`/`npu`/`cpu` modes never select it. |
| `ovModelDir` | string | `''` | Yes | Yes | Directory containing `openvino_model.xml` for the OpenVINO workers. Empty auto-detects `<DSH_HOME>/storages/knowledge-igpu/model`. Set this globally for the shared pool. |
| `ovPython` | string | `''` | No | No | Choose the trusted Python interpreter in the host profile. An empty value uses managed discovery. |
| `localEmbeddingMainGpuMinFreeMiB` | integer 0 to 65,536 | `2048` | Yes | Yes | Sets the free GPU memory reserve for main-lane admission. |

**Rerank**

| Key | Type | Default | Base | Runtime | Effect |
|---|---|---|---|---|---|
| `rerankModel` | string | `local:Xenova/bge-reranker-base` | Yes | Yes | An empty global model disables reranking. Clearing a base override inherits the global model. `local:` selects the local cross-encoder; otherwise a remote `/rerank` API. |
| `rerankCandidates` | integer 0 or more | `0` | Yes | Yes | Zero sends all candidates. A positive limit is raised to at least the requested `topK`. Set in **Rerank** or through the API. |
| `rerankBaseUrl` | string | `''` | Yes | Yes | Remote rerank API root. |
| `rerankApiKey` | string | `''` | Yes | Yes | Remote key; falls back to `KNOWLEDGE_RERANK_API_KEY`. |
| `localRerankTimeoutMs` | integer 10,000 to 300,000 | `60000` | Yes | Yes | Local rerank budget including queue wait. |

**Chunking**

| Key | Type | Default | Base | Runtime | Effect |
|---|---|---|---|---|---|
| `smartChunk` | boolean | `true` | Yes | Yes | Heading-aware chunking; false uses separator-only. |
| `chunkSeparator` | string | `\n\n` | Yes | Yes | A custom delimiter separates prose and plain text within native and OCR pages. Smart mode keeps fenced code together and may merge across the default blank line. Literal `\n` and `\t` are decoded. |
| `chunkSize` | integer 64 to 100,000 | `1024` (`800`) | Yes | Yes | Token budget per chunk, converted to characters per document. |
| `chunkOverlap` | integer 0 to size minus 1 | `200` (`100`) | Yes | Yes | Token overlap between windows. |
| `semanticChunk` | boolean | `false` | Yes | Yes | Embeds paragraph segments and merges by cosine. |
| `semanticChunkThreshold` | number 0 to 1 | `0.75` | Yes | Yes | Lower merges more. |
| `chunkTokenLimit` | integer 0 to 1,000,000 | `0` | Yes | Yes | 0 disables a second split by token budget. |
| `structuredChunking` | boolean | `true` | Yes | Yes | Preserves structured boundaries, but only for `mineru-local` parsed results with blocks. |
| `conflictStrategy` | `keep`, `replace`, `rename` | `rename` | Yes | Yes | Same-name behavior for file imports. |

**Retrieval**

| Key | Type | Default | Base | Runtime | Effect |
|---|---|---|---|---|---|
| `topK` | integer 1 to 50 | `6` (`4`) | Yes | Yes | Results returned after rerank and thresholds. |
| `searchMode` | `auto`, `hybrid`, `vector`, `lexical` | `auto` | Yes | Yes | Default retrieval mode. |
| `similarityThreshold` | number 0 to 1 | `0` | Yes | Yes | Applied to vector cosine and rerank relevance only. |
| `mmrDiversity` | number 0 to 1 | `0` | Yes | Yes | MMR relevance weight. 0 disables it. Smaller positive values favor variety and 1 removes the duplicate penalty. |
| `rrfVectorWeight` | number 0.1 to 5 | `1` | Yes | Yes | Vector lane weight in RRF; lexical weight is 1. |
| `siblingChunks` | integer 0 to 3 | `1` | Yes | Yes | Neighbor chunks attached as context. |

**Processing and models**

| Key | Type | Default | Base | Runtime | Effect |
|---|---|---|---|---|---|
| `documentProcessorProvider` | `builtin`, `mineru`, `mineru-local` | `builtin` | Yes | Yes | PDF extraction route. |
| `mineruApiKey` | string | `''` | Yes | Yes | MinerU cloud key. |
| `mineruApiHost` | string | `''` | Yes | Yes | MinerU cloud host; empty means `https://mineru.net`. |
| `mineruLocalUrl` | string | `http://127.0.0.1:8000` | Yes | Yes | Self-hosted MinerU V1 URL. |
| `mineruLocalApiKey` | string | `''` | Yes | Yes | Self-hosted key. |
| `mineruTier` | `flash`, `basic`, `standard`, `advanced` | `basic` | Yes | Yes | Requested parsing tier. |
| `documentProcessingTimeoutMs` | integer 10,000 to 7,200,000 | `1800000` | Yes | Yes | Whole processing budget including queue wait. |
| `importConcurrency` | integer 1 to 64 (runtime clamps 1 to 8) | `2` | Yes | Yes | Directory imports and reindexes use the base override when set and otherwise use the global setting. The effective worker count is 1–8. |
| `imageCaptionProvider` | `off`, `openai`, `ollama` | `off` | Yes | Yes | PDF image captioning after text extraction. Up to 20 embedded images per file, both edges at least 160 pixels and no more than 4 million pixels per image. Failed descriptions add one `caption_failed` warning to the artifact. Parsed text and successful descriptions remain available. |
| `imageCaptionModel` | string | `''` | Yes | Yes | Vision model id. |
| `imageCaptionBaseUrl` | string | `''` | Yes | Yes | Caption API root. |
| `imageCaptionApiKey` | string | `''` | Yes | Yes | Caption API key. |
| `localModelCacheDir` | string | `''` | No | Yes | Model cache root; empty uses `<DSH_HOME>/cache/dsh-knowledge/local-models`. |
| `autoInstallOcr` | boolean | `false` (bundle `true`) | No | No | Start managed OCR setup on first open of a new empty library on Linux x86-64. |
| `ocrInstallDir` | string | `''` | No | Yes | Managed OCR root; empty uses `<DSH_HOME>/storages/knowledge-ocr3/ocr3`. Validated before save. |
| `localWorkerIdleTimeoutMs` | integer 0 to 86,400,000 | `60000` | No | Yes | Idle release for ONNX indexing and reranking models. Zero keeps them loaded. This timer excludes the query worker and multi-device pool. |
| `hfEndpoint` | string | `''` | No | Yes | Hugging Face mirror. |
| `mineruPythonIndexUrl` | string | `https://pypi.org/simple` | No | Yes | Package index for the managed MinerU environment. |

**Import automation**

| Key | Type | Default | Base | Runtime | Effect |
|---|---|---|---|---|---|
| `integrityScanMinutes` | integer 0 to 10,080 | `0` | No | No | Indexer startup option. Delay between completed passes and the next file integrity check. |
| `urlRefreshHours` | integer 0 to 8,760 | `0` | Yes | Yes | Refresh URL documents older than this. 0 disables. |
| `resumeInterruptedOnStartup` | boolean | `true` | Yes | Yes | Resume unfinished documents and directory jobs using the effective base setting. |
| `autoRepairMaxDocuments` | integer 0 or more | `2000` | Yes | Yes | Per-base ceiling, then aggregate profile ceiling for document recovery. Zero removes the respective limit. |
| `autoRetrieve` | boolean | `true` | Yes | Yes | Proactive retrieval. |
| `autoRetrieveMode` | `every`, `first`, `manual` | `every` | Yes | Yes | A base can further restrict the profile mode. |
| `acknowledgeFirst` | boolean | `false` | Yes | Yes | Adds an acknowledgement instruction for listed bases. |
| `notificationWebhookUrl` | string | empty | Yes | Yes | Optional http(s) endpoint that receives import/reindex completion notifications as `{id,userId,kind,title,body,at}`. Best-effort with a 10 s timeout. |
| `autoRetrieveCitation` | boolean | `true` | No | Yes | Adds the cite-source instruction to injected background. |
| `autoRetrieveWeight` | integer 0 to 5 | `3` | Yes | Yes | Maximum matches per base. Neighboring context is counted separately. |
| `injectUsagePrompt` | boolean | `true` | Yes | Yes | Includes the base in the system prompt catalogue. |
| `collapseWorking` | boolean | `false` | No | Yes | Browser-only working-details collapse. |

**Storage and deployment**

| Key | Type | Default | Base | Runtime | Effect |
|---|---|---|---|---|---|
| `chunkStorePath` | string | `''` | No | No | Chunk SQLite path; empty uses `<DSH_HOME>/storages/knowledge-chunks.sqlite`. |
| `authMode` | `none`, `local`, `ad` | `none` | No | No | Authentication mode. Deployment only. |
| `adConfigPath` | string | `''` | No | No | AD JSON config path. Deployment only. |
| `adBackend` | `samba`, `mock` | `samba` | No | No | AD backend. Deployment only. |
| `adMockFile` | string | `''` | No | No | Mock principal map. Deployment only. |
| `adGroupPolicyFile` | string | `''` | No | No | Policy override. Deployment only. |
| `sharepointTenantId` | string | `''` | No | Yes | Graph tenant. |
| `sharepointClientId` | string | `''` | No | Yes | Graph client. |
| `sharepointClientSecret` | string | `''` | No | Yes | Graph secret; stored plaintext in the domain. |
| `sharepointBaseUrl` | string | `''` | No | Yes | Graph root; empty means public cloud. |
| `sharepointTokenUrl` | string | `''` | No | Yes | Token endpoint override. |

`cordis.patch.yml` sets `chunkSize: 800`, `chunkOverlap: 100`, `topK: 4`, and
`rerankCandidates: 0`, plus the deployment defaults shown above.

### 10.3 Runtime application and side effects

`setConfig`:

- Validates a changed `ocrInstallDir` and refuses it while an OCR install runs.
- Compares every base's effective embedding config before and after the change.
  A base that already has a configured model and documents and would switch
  models makes the whole save fail. A lexical-only base that gains a model is
  scheduled for an in-place `reindexBase`.
- Persists the merged override patch.
- Reapplies the OCR root, HF endpoint, model cache directory, and both worker
  idle timeouts live.
- Checks changes to global worker settings and model locations against
  existing vector identities. Wait for indexing to finish before changing
  them. Accepted routing changes apply on save or on resume if paused.
- Adjusts the shared parser limit on save. Active files can finish.
  Individual import and reindex jobs keep their original worker counts.

`renameBase` with a base config patch:

- Strips `ownerId`.
- Merges the patch; an empty string clears a field.
- Clears ACL caches because `shared` or `smb` may have changed.
- Applies the same embedding-model validation and backfill route.

### 10.4 Panel scope behavior

- Global defaults are a merged override row. Saving sends only fields that
  differ, so unrelated overrides survive.
- Base settings send fields that differ from global config. A string field set
  back to its global value becomes `''` and is deleted from the base config.
- The panel shows effective values and masks API keys. To remove a key
  override, click **Use global API key** beside its field and save the base.
  Leaving a masked field untouched preserves the current setting.
- Set **Rerank candidate limit** under **Rerank** globally or for a base.
  The API uses `rerankCandidates`.
- `chunkStorePath`, `hfEndpoint`, `authMode` and `ad*` are absent from the
  panel. Of those, only `hfEndpoint` can be changed at runtime through the API.

---

## 11. Hardware and workers

### 11.1 Local embeddings on CPU

When no OpenVINO model is available, `embeddingProvider: local` falls back to
Transformers.js in a forked child process. On machines with a model and the
managed runtime, the default `localEmbeddingDevice: auto` uses section 11.2. The child is
kept across idle releases; an idle release disposes the native pipeline (about
600 MB for the default model) and the next request reloads from disk. The
default idle timeout is 60 s. The child is replaced after a timeout or crash so
a wedged native binding cannot poison the host process.

A separate query worker handles interactive query embeddings. It loads its own
model copy and is not governed by the idle timeout. It is disposed on teardown
and killed on a 180 s request timeout.

### 11.2 Multi-lane embedding

The settings panel rejects invalid lane names and a main-only pool with
the main GPU disabled. If an old profile requests an invalid pool at
startup, the plugin logs the reason and selects the CPU backend. Check
that the CPU model is installed or correct the layout before importing.

With `embeddingProvider: local`, an installed OpenVINO runtime and both
`localEmbeddingDevice` and `localEmbeddingLanes` set to `auto`, a global queue
supplies independent workers.

- Intel iGPU (`GPU.0`) uses dynamic batches up to eight.
- The NPU takes single passages. Alongside CPU or Intel GPU workers, it
  uses a 1 × 128 graph and returns oversized passages intact for full-length
  processing. Without a companion it uses a 1 × 512 graph.
- `localEmbeddingMainGpu: true` admits `GPU.1`. Trusted process settings can
  select native Qwen3 CUDA. The primary worker falls back to the configured
  OpenVINO IR and, when needed, a sibling `<modelDir>-int8` or `model-int8`.
  Alternate weights require a successful CPU comparison. See
  [local embeddings](local-embeddings.md) for installation and diagnostics.
  A free-memory reading is reused for five seconds. The default reserve is
  2,048 MiB. A cold CUDA worker budgets 3,584 MiB per replica at the
  default batch of 32.
  The primary worker can reduce to eight inputs when only 2,560 MiB above
  reserve is available. Larger batches require more memory.
- CPU workers normally take eight texts, or one when CUDA is available to
  bound tail latency. Each gets four threads by default. The 24-core test
  host reserves four cores and pins five workers to disjoint sets of four.
  The scheduler respects the Linux process affinity mask. The worker count
  is bounded by both the available budget and a ceiling of 16.

The service dispatches up to four batches per document, with up to 128
outstanding passages. Repeated model inputs within a document reuse the same
vector. Publication retains the original chunk identities and order.
Queued uploads and ordinary reindexes checkpoint completed batches independently. SQLite batches simultaneous
checkpoints using per-item savepoints and stores vectors once as FP32 blobs.

Idle lanes pull the next batch from the shared queue, so the fastest device
completes the most work and slower lanes only add capacity. Results resolve in
caller order. Interactive requests explicitly select query priority and prefer an idle NPU. Bulk is the default, including when a batch contains one passage. A worker reuses its compiled model until it is released.
Tokenization truncates at 512 tokens. The worker pools the last token and
normalizes the output vector to unit length.

Workers start on demand and qualify with a short text. Unavailable workers
are disabled while the others continue. The pool caches a CPU reference
vector for a fixed passage when available. Calibration compares each
accelerator’s vector with that reference. Cosine below 0.99 disables the
lane. The `calibrated` and `cosine` fields describe the current worker.
Releasing a worker clears its qualification and calibration. Expect some
startup delay when it resumes and repeats those checks. For
a CUDA layout without a CPU lane, a temporary CPU worker embeds only the
fixed calibration passage and exits before the pool starts document work. A lane that fails later is marked dead, its worker killed, and
its in-flight texts are requeued to another live lane once. If every lane is
dead the embed call rejects. Disposal kills all children. The parent applies a
300 s per-request timeout per lane.

`GET /knowledge/embeddings/status` reports the requested device in `configured`, the requested lanes in `layout`, and the selected route in `backend`. Runtime fields include `modelDir`, `device`,
`lastDevice`, `interactivePaused`, `ocrActive`, `lanes[]{device, enabled, qualified, calibrated,
cosine?, pending, completed, batches?, lastError?, blockedReason?, freeMiB?, modelDir?}`, `texts`, and
`throughput` (texts per second over a five-second sliding window). Explicit `cpu` uses Node ONNX. Explicit `igpu` or `npu` and automatic mode with an empty layout use a single OpenVINO worker when available. The status describes global settings. A base with different runtime settings uses its own CPU fallback for local embeddings.

A combined profile automatically parks bulk lanes for local interactive calls.
For two profiles on one machine, set `DSH_KNOWLEDGE_SHARED_HARDWARE=1`
on the indexer to enable the same behavior for connected Harness turns.
The reservation ends on idle, disposal or disconnection. Leave the setting
unset when chat runs on a separate machine. DSH emits `agent/request` before each model request; when the
resolved provider is `ollama`, `local`, `llama.cpp`, `vllm`, or `lmstudio`, the
plugin immediately parks the CPU and `GPU.1` lanes, kills their in-flight
batches, and requeues those texts, so the model gets the cores and the card
without waiting for a batch to finish. In an initialized pool, eligible iGPU
and NPU lanes keep working. If a chat tool needs to finish a synchronous
write, one CPU worker can process the write while the turn waits. A pool
with only a main GPU lane uses that lane subject to its memory checks.
An operator pause still takes precedence. When `agent/status` goes idle the parked
lanes can resume. Remote providers such as
DeepSeek's API do not interrupt indexing. `POST /knowledge/embeddings/interactive` body `{"active": true}`
or `{"active": false}` exposes the same switch for OCR or other callers.
Invalidated batches are retried; no result is silently dropped.

A cold OCR engine preempts GPU.1. The service counts concurrent OCR requests
and reports `ocrActive`. Once the engine is resident, a single native CUDA
worker may share the card after a fresh memory check. Batches are limited to
eight during sharing. Other discrete worker configurations remain parked.
Encoding an uncached query locally and running a local reranker each
reserve the CPU lanes temporarily. `searchActive` reports this reservation.
Reusing a cached query vector skips the encoding reservation. In a warm
pool the iGPU, NPU and discrete GPU can continue embedding during local
search, subject to other reservations.

A cold pool needs a shared startup and calibration step. During a local
model turn, local query encoding or local reranking, bulk-only startup waits or is interrupted
across all lanes, including iGPU-only configurations. It restarts when
the reservations clear. A pending query embedding can still start the
pool. The manual
`POST /knowledge/embeddings/main-gpu` pause still works independently.

The model directory must be an OpenVINO IR export (`openvino_model.xml` plus
tokenizer and config files). The plugin does not convert ONNX to IR; that is an
operator step. The `GPU.1` worker is a separate process; compiling `GPU.1` and
`GPU.0` in one process degrades both. Pause the discrete-GPU lane before
interactive GPU work with `POST /knowledge/embeddings/main-gpu` body
`{"allowed": false}` (service method `setEmbeddingMainGpuAllowed(false)`). Parking interrupts the active batch and requeues its texts. Pass `true` to resume. Saving a changed global model or layout
rebuilds the worker pool. Only matching local model and device settings
use it. Other local configurations use the Node ONNX path.

### 11.3 OCR and the discrete GPU

OvisOCR3 runs in a managed Python worker. When a cold scan begins, the scheduler
interrupts GPU.1 embedding workers and requeues their uncommitted texts.
With both Intel accelerators ready beside native CUDA, the NPU and integrated
GPU handle bulk work during the first 90 seconds of a cold OCR start. CPU
bulk work can resume earlier if OCR is ready, finishes or loses an Intel
companion. See the [scheduler guide](SCHEDULER.md). The service checks
`CUDA_VISIBLE_DEVICES` or `NVIDIA_VISIBLE_DEVICES` and probes free memory with
`nvidia-smi`. A cold engine below `DSH_KNOWLEDGE_OCR_MIN_FREE_MIB` (default
4,096 MiB) reports `ocr_gpu_busy`. A warm engine can reuse its allocation.
The engine unloads after 30 idle seconds by default or on global pause.
Set `DSH_KNOWLEDGE_OCR_IDLE_MS=0` to disable idle unloading. The
[scheduler guide](SCHEDULER.md) describes the optional alternating GPU mode. Resuming a
released CUDA lane requires a new memory check and calibration.

### 11.4 Reranking on CPU

The local cross-encoder runs in a child process through Transformers.js with
ONNX Runtime's default CPU provider. The base model is about 280 MB. One
request runs at a time; the queue is capped at 16 including the active request.
A full queue returns `busy`. Three consecutive failures open a circuit for 5
minutes, after which one half-open probe is allowed.

The child releases its model after the idle timeout (same
`localWorkerIdleTimeoutMs`, default 60 s) and is disposed on teardown. A cold
child is granted a 120 s load allowance on top of the local rerank budget.
When a configured local reranker is ready and healthy at startup, the plugin
warms its child in the background so the first search does not include the
model load.

Remote rerank APIs are used when the model id does not start with `local:`.

### 11.5 NPU status

The NPU lane is available when the Intel NPU userspace driver is installed and
OpenVINO lists `NPU` in `available_devices`. `scripts/npu-driver/install.sh`
installs the pinned userspace packages from `scripts/npu-driver/debs`; the
plugin does not run it automatically because it requires root and a
kernel/driver match. Without the driver the lane is absent or fails
qualification, and the pool continues with iGPU/CPU. NPU inference uses a
static 1 × 128 or 1 × 512 reshape of the same IR for single-text queries and
overflow indexing work. NPU reranking was benchmarked and rejected: 272 ms per
pair versus 57-100 ms on CPU, so reranking remains on CPU.

### 11.6 Worker lifecycle summary

| Setting | Affects | Default | Runtime change |
|---|---|---|---|
| `localWorkerIdleTimeoutMs` | Local embedding worker and local rerank worker idle release | 60,000 ms | Applied live to both timers. |
| `localRerankTimeoutMs` | One local rerank operation including queue wait | 60,000 ms | Next request. |
| `documentProcessingTimeoutMs` | One document processor run including queue wait | 1,800,000 ms | Next document. |
| `importConcurrency` | Directory import and reindex workers per base, effective range 1–8. The global value also limits shared parsers. | 2 | Next job for worker counts. The parser limit changes on save, allowing active files to finish. |
| `embeddingBatchSize` | Dispatch size. The pooled local provider caps requests at 128, with separate device batch limits. | 32 | Next batch. |

---

## 12. Known limits and unverified areas

### 12.1 Limits by design

- Chunking is character-window based after a token-to-character conversion, not
  a semantic parser. Headings guide boundaries; they do not define sections.
- The vector lane is a brute-force scan over cached float32 vectors, with a
  coarse 1-bit lane above 400,000 embedded chunks. There is no ANN index.
- SQLite retrieval is single-process. Two processes can share the file, but
  the domain unit has no cross-process version check.
- Reranking and embedding are local model calls or external APIs; the plugin
  does not batch across documents beyond the import concurrency and embedding
  batch limits.
- Graph sync persists a continuation across bounded passes. After the
  short HTTP 429 retry described above, unresolved items wait for the next
  sync. There is no dead-letter queue.
- An unowned internal catalog base is readable by authenticated readers.
  Reader-owned bases remain private unless explicitly shared.
- Tool writes are disabled in AD mode. Administration must use the panel.
- Omitted retrieval results are not removed from already-rendered context.
- First-token latency and model tokens-per-second are properties of the host's
  LLM layer, which the plugin does not observe. The admin dashboard reports
  search counts, estimated search tokens, search/compute time, storage, and
  import queue position/ETA; it does not report those two LLM metrics.

### 12.2 Implementation gaps observed in this revision

| Area | Observation |
|---|---|
| Managed OCR platform | The installer is Linux x86-64 only. Legacy discovery expects `venv/bin/python`, so it is Unix-shaped. |
| Tool source path | Trusted local use can include tracked paths. AD tool output omits them. |
| Notifications | Background import and reindex jobs notify the initiator, including after restart. Jobs without an initiator use the base owner, then `public`. Trusted local sessions use `public`. AD users only read their own notices. |
| Quotas | For callers without `settings`, fast pre-checks reject oversized batches and path imports under the per-user quota lock. Administrators skip these estimates and still pay actual path charges. Administrator uploads and URL imports are exempt from the ceiling. Path pre-scans charge only new/changed files, 512 bytes per new directory, and a per-file chunk ceiling. Actual storage is enforced before every document commit using a shared per-account ledger seeded from `usageOverview(importedBy)`: raw bytes + source chars + chunks × (1024 × 4 + 256) + the 512-byte row, with HTTP 413 `storage_quota_exceeded` on synchronous rejection or a job failure and notification for an accepted background upload. Rejected generations are cleaned up (this catches compressed DOCX/PDF whose extracted text is much larger than the file). Deletes and replacements credit the recorded charge or the opening balance actually counted for an older row. An administrator can upload a replacement or directly reparse one file above the ceiling. Its new size still counts against the same account. Rebinding a source path and directory rescans enforce the payer’s ceiling, including for administrators. Path-imported rows record `importedBy` and are charged to the importer even in an unowned base; readers do not receive it. SharePoint/OneDrive syncs are explicitly exempt because the drive is administrator-configured and the delta size is known only during the sync; the admin usage panel states this scope. |
| OCR page limits | The adapter verifies that all required pages are present and complete. Each worker response is capped at 64 MiB and each request has a 15-minute deadline. The page numbers in the published text refer to the original PDF. |
| `getDocument` payload | With no `rawTextLimit`, the full `rawText` is returned; the 5M cap applies only when a limit is passed. |
| MMR request flag | `mmr: true` alone has no effect unless `mmrDiversity > 0`. |
| Multi-query cap | HTTP accepts 16 variants; the engine keeps 4 and silently drops the rest. |
| Orphan raw cleanup | Guarded like the chunk pass: it refuses when document metadata is empty (or base metadata is empty while chunk rows exist) and caps one pass at `max(50, 10% of documents)`. A restore that fails after copying raw bytes removes the copied file. |
| Accelerator scope | The service owns its pool. Only matching settings and model fingerprints are eligible. See [local embeddings](local-embeddings.md). |
| Structured chunking | Page-aware OCR and structured local MinerU results can use parsed blocks. Cloud MinerU text uses the regular chunker. |
| Legacy raster helpers | Retained for tests. Current scan recognition uses OvisOCR3. |

### 12.3 Unverified or environment-dependent

- A disposable Samba domain verified Kerberos sign-in, nested groups, sealed
  LDAP, encrypted SMB, digest checks, permission-specific controls, allowed
  and denied searches and raw access. The optional test requires a test DC.
- Microsoft Graph was exercised with a fixture. A real tenant, throttling,
  conditional access and sensitivity labels still require site validation.
- The measured Wikipedia import used a fixed 704-document sample. The
  historical 50,255-file run and old 25-session citation matrix in
  `docs/STATUS.md` have not been rerun against the live profile.
- [Performance notes](performance.md) separate the hardware gate from earlier
  search and reranking measurements.
- Windows and macOS deployment and sustained multi-process writes remain
  unverified. Restore was tested with a quiescent isolated snapshot.

### 12.4 Documentation discrepancies

| Document claim | Code reality |
|---|---|
| `CHANGELOG` 0.9.4: directory rescans skip unchanged files by size and mtime. | Size and modification time help estimate pending work. Flat import and tree sync verify source digests before skipping complete tracked files. |
| `docs/STATUS.md`: `knowledge.json` is config-only. | It still holds the `bases` table and the global slot; only the document table was moved. |
| `src/knowledge/config.ts` comment: local worker releases models after idle. | True for the indexing worker and the rerank worker. The separate query worker is not governed by the idle timeout, though it is disposed on teardown. |
| `docs/REVIEW.md` KB-01: mutating tools bypass permissions in AD. | Fixed in this revision: `knowledgeToolWriteBlocked` exposes only read-only tools in AD. |

---

## Appendix: primary source files

| Area | Files |
|---|---|
| Service and orchestration | `src/knowledge/index.ts` |
| Types and domain | `src/knowledge/types.ts`, `domain.ts`, `processing-types.ts` |
| Configuration | `src/knowledge/config.ts`, `cordis.patch.yml` |
| Chunking | `chunk.ts`, `structured-chunk.ts`, `context.ts`, `context-protocol.ts` |
| Parsing and processing | `parse.ts`, `document-processing.ts`, `artifacts.ts`, `processing-queue.ts`, `mineru.ts`, `mineru-local.ts` |
| OCR | `ocr.ts`, `ovis.ts`, `ocr3-release.ts`, `ocr3-installer.ts`, `ocr3-process.ts` |
| Storage | `store.ts`, `chunkdb.ts`, `metadata-write.ts` |
| Retrieval | `search.ts`, `retrieval.ts`, `search-rerank.ts`, `rerank.ts`, `local-rerank.ts`, `search-context.ts` |
| Citations | `citations.ts`, `source-spans.ts`, `tool-knowledge/render.ts` |
| Access control | `acl.ts`, `auth/service.ts`, `auth/session.ts`, `auth/local.ts`, `auth/policy.ts`, `auth/ad.ts` |
| SharePoint | `sharepoint.ts` |
| HTTP | `src/knowledge/http.ts` |
| Tools | `src/tool-knowledge/*.ts` |
| Client | `src/ui/client/*.tsx`, `src/ui/client/api.ts`, `locales.ts`, `working-collapse.ts` |
| Runtime workers | `src/runtime/ad/check_access.py`, `src/runtime/embed/ov_embed.py`, `src/runtime/embed/cuda_embed.py`, `src/runtime/ocr3/release.json`, `bootstrap.json` |
| Tests referenced | `tests/config.spec.ts`, `tool-contract.spec.ts`, `auto-base-import.spec.ts`, `document-generations.spec.ts`, `recovery-guard.spec.ts`, `acl.spec.ts`, `auth-http.spec.ts`, `sharepoint.spec.ts`, `auto-retrieve.spec.ts`, `citations.spec.ts` |

