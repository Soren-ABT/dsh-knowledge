# How the plugin fits together

This is the engineering map for the [search guide](search-guide.md) and [IT runbook](it-runbook.md). It follows one source from admission to a citation. File names refer to the source checkout.

| Stage | Owner | Contract |
| --- | --- | --- |
| Request and admission | `src/knowledge/http.ts`, `src/knowledge/acl.ts`, `src/knowledge/upload.ts` | Authenticate the caller, select permitted bases and documents, and apply source and storage limits. A model tool has its own identity and scope. |
| Capture | `src/knowledge/directory-scan.ts`, `src/knowledge/source-files.ts`, `src/knowledge/store.ts` | An upload or authorized path read supplies stable source bytes. The digest identifies the captured bytes. Original bytes and extracted text serve different purposes. |
| Parse or OCR | `src/knowledge/document-processing.ts`, `src/knowledge/artifacts.ts` | Use the configured parser, preserve source order and record the processing revision. When available, blocks record coordinates and positions in extracted text. Release the input reservation when the attempt ends. |
| Chunk and embed | `src/knowledge/chunk.ts`, `src/knowledge/structured-chunk.ts`, `src/knowledge/embed.ts` | Divide text into passages, preserve source spans, and reuse compatible completed embeddings. Hardware scheduling changes where work runs. It cannot mix incompatible encoders or renumber source offsets. |
| Publish | `src/knowledge/store.ts`, `src/knowledge/chunkdb.ts` | Stage recoverable work. Publish a document and its passages, including any completed vectors, in one SQLite transaction. Preserve the old generation when a replacement fails. |
| Retrieve | `src/knowledge/search.ts`, `src/knowledge/search-rerank.ts` | Apply the caller’s scope and permissions, retrieve candidates and optionally rerank. A search that overlaps vector publication can redo its scoring against one SQLite snapshot. |
| Show evidence | `src/knowledge/citation-text.ts`, `src/knowledge/index.ts`, `src/ui/client/source-viewer.tsx` | Resolve the cited document, chunk and revision. A continuous scroll view loads nearby text or page images. Bounded worker threads open and render PDFs away from the HTTP event loop. Highlights use verified offsets or page-local geometry. |

## Model-directed research

`src/tool-knowledge/research.ts` implements the knowledge retrieval cycle of
[RAGFlow DeepResearcher](https://github.com/infiniflow/ragflow/blob/d4fa39b91ce8414016186c85d8ccca5159c809d7/internal/service/deep_researcher.go)
in the knowledge service. The workflow retrieves evidence, checks whether it is
sufficient, branches into searches for missing facts and merges passages
by ID. Each model decision combines the assessment and the next action.
A bounded loop replaces recursive model calls. Up to three searches can
run together. Results enter the shared evidence list in request order.
Handles such as `S1` last only for this investigation.

In a combined profile, `research-tool.ts` connects the loop to the configured model. In a split deployment, `src/bridge.ts` registers chat tools without a store. `index-host.ts` runs the same loop on the indexer. Each decision uses either the indexing provider or a bounded request back to Harness. The browser reads originals and rendered pages from the indexer through the shared origin. See the [two-profile deployment](it-runbook.md#separate-the-chat-and-indexing-servers).

The research planner receives only the evidence for the current investigation. It offers
only search, passage reading and synthesis. The host assistant retains its
usual authorized tools for separate follow-up, including outside research
when requested. There is no RAGFlow server dependency, imported canvas or
automatic web search inside the library workflow.

Before another step or a final answer, the plugin rechecks the base scope,
document publication, access and omitted chunks. It builds links from the
stored documents and requires a unique literal quotation in the cited chunk.
A summary may cite only handles with verified findings. This checks the
source text. Users still need to verify the reasoning. Cancellation and
shutdown stop the workflow. A deadline or invalid model output can leave
a partial report. A fresh call begins with an empty evidence list.

## Scheduling, durability and trust

There are separate limits on source bytes, active parsers, documents in progress, and the batches sent to each inference worker. Raising one limit can waste memory without keeping the fastest worker any busier. Use the recorded [hardware measurements](performance.md) when choosing a profile. Inference cores allocated to CPU workers are distinct from the host threads required for tokenization, SQLite, driver submission and OCR.

The processing gate in `src/knowledge/processing-gate.ts` coordinates pause, active attempts and resumed work. Pause waits for PDF image extraction and local processing of downloaded MinerU archives to finish or unwind. The plugin retains the downloaded archive while paused so resuming that step can reuse it. It also releases its local inference workers. An already submitted request to an external system may have its own execution and cancellation rules. The pipeline panel shows the state of this profile. It does not describe unrelated work on the same device.

During an import, SQLite periodically copies committed log pages into the database using a short-lived maintenance connection. Readers can keep their snapshots while the copy takes place. Pause waits for an admitted copy and suspends the timer. Closing the store still requests a final synchronous checkpoint. Recovery can inspect a staged document’s identity and source without decoding its passage vectors.

A knowledge storage directory records its owning SQLite filename and persistent identity. A second new database in the same directory gets separate raw and artifact directories. The domain records the same database identity. Startup stops library operations if that identity changes or any indexed base is absent without an explicit deletion record. An empty or suspicious inventory cannot authorize a mass artifact cleanup.

The domain holds base definitions and profile settings. SQLite holds searchable documents, passages, vectors, and publication journals. The raw store holds managed copies and temporary inputs. External originals are fetched again and checked against the indexed digest on demand. The artifact store holds parsed revisions. Resume records hold the intent to continue certain jobs. Losing one of those components has different consequences from losing another. Back up the set together. The [durability notes](durability.md) explain the difference between recovering a committed generation and rebuilding from a source.

An AD login supplies account identity, permissions and a session lifetime. SMB checks map a path to a share object and use the account’s ticket. A delegated file import binds the captured bytes to the account, path and digest. Before processing resumes or a check ages past one minute, the plugin renews the file evidence before dispatching work. It checks the evidence again when publishing. Graph document grants come from synchronization and belong to the bound drive. Reads recheck the identities that authorized the publication before delivery. Removing access cannot recall data that already reached an authorized recipient. The service does not give a model the reader's Kerberos ticket.

The citation viewer and evaluation scripts use the same quantity boundaries in
`shared/quantity-boundaries.mjs`. A fraction, sign or tolerance belongs to the
measurement even when OCR splits it across several words. Matching uses
normalized copies and keeps source offsets in the original text.

### How competing operations stay consistent

The HTTP layer imports only types from the main service. `service-errors.ts`
defines shared errors. `base-summary.ts` decides which settings and source
details may appear in a response. `publication.ts` compares document revisions
and permission snapshots so the service can check that a grant still applies.

The panel uses a single pause observer per selected base, including while reading
a document. A move can outlast a browser request. `maintenance-receipts.ts`
keeps the response for a reconnecting caller. The source binding, scan result
and cache configuration remain authoritative after a restart.

Group changes acquire the processing transition first when they also edit
the encoder. A group rename or removal records its intent before updating
members. Both labels remain visible during a move. Opening the store or
starting the next group write finishes any pending change.

A background repair checks the current row again when its turn arrives. A
manual repair may have finished while the job waited. The storage transaction
publishes the document, its passages and the charge recorded on the row. If
only the journal acknowledgement fails, the service still settles the change
in storage usage. Startup can finish the acknowledgement.

A synchronous rebuild records the children of selected manual folders before
a scan can link those folders to the disk. A successful file update satisfies
that file's pending work. A matched folder still has to rebuild its notes and
unmatched uploads. Background jobs already track those items independently.

Local scans check the identity of a bound directory before interpreting missing
files as deletions. Graph uses the drive and item IDs. During a full listing,
a saved continuation is consumed before the next slice can publish. A failed
checkpoint forces a new listing with a fresh identifier. It cannot make
unconfirmed grants from an earlier attempt visible. A local file upload cannot
replace a row in a connected drive.

## How interrupted work settles

On graceful shutdown the service stops admitting uploads, restores and reindexes. It waits for active writes and rollback of unpublished copies before closing SQLite. This includes a file still being copied before the background queue has a job for it. Pause leaves SQLite available for reading and lets unfinished jobs wait for resume.

A durable directory import or reindex has a job ID. The journal binds it to a profile and base, tracks attempts and, for a reindex, records pending roots. An attempt has a shorter lifetime. Pause can interrupt an attempt while keeping the job. Explicit cancellation retires its saved work. A failed checkpoint leaves a visible error and may require the operator to clear or retry the job. If deleting a completed checkpoint fails, the service tries to mark it retired and empty its pending roots. A retired job can only be cleared. If both writes fail, check storage before restarting because an older plan may replay.

A document has a separate publication revision. When an AD sign-in recovers a document before its parent reindex runs, the service passes the exact recovered revision to that reindex. A match counts as an already completed root. A replacement invalidates the match. A revision identifies work and never grants access.

The settings panel reports jobs and documents waiting for sign-in separately. The same document can belong to a waiting job. Recovery requires a fresh authorized session for the original account, with sync permission for live reads. Waiting for a sign-in does not consume a journal attempt. When an active recovery stops for sign-in, it returns the attempt to the retry budget after saving the suspension. A crash before that save still counts. Repeated failed attempts stop at the journal limit. Suspended work needs intervention if the account, permissions or source are no longer available.

## Release checks

A type check and build catch incompatible interfaces. Focused tests exercise cancellation, publication, access, and citation coordinates. The full suite and packed install catch integration and packaging faults. Hardware comparisons require the same input, model identity, quality checks and CPU budget in both arms. Real-domain tests and tenant fixtures establish different things. The [verification record](verification.md) states the extent of each check.
