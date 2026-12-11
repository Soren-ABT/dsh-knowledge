# How the plugin fits together

This is the engineering map for the [search guide](search-guide.md) and [IT runbook](it-runbook.md). It follows one source from admission to a citation.

| Stage | Owner | Contract |
| --- | --- | --- |
| Request and admission | [HTTP routes](../src/knowledge/http.ts), [authorization](../src/knowledge/acl.ts), [service](../src/knowledge/index.ts) | Authenticate the caller, select permitted bases and documents, and apply source and storage limits. A model tool has its own identity and scope. |
| Capture | [Service](../src/knowledge/index.ts) and [store](../src/knowledge/store.ts) | An upload or authorized path read supplies stable source bytes. The digest identifies the captured bytes. Original bytes and extracted text serve different purposes. |
| Parse or OCR | [Document processor](../src/knowledge/document-processing.ts), [artifacts](../src/knowledge/artifacts.ts) | Use the configured parser, preserve source order and record the processing revision. When available, blocks record coordinates and positions in extracted text. Release the input reservation when the attempt ends. |
| Chunk and embed | [Chunker](../src/knowledge/chunk.ts), [structured chunker](../src/knowledge/structured-chunk.ts), [embedding dispatch](../src/knowledge/embed.ts) | Divide text into passages, preserve source spans, and reuse compatible completed embeddings. Hardware scheduling changes where work runs. It cannot mix incompatible encoders or renumber source offsets. |
| Publish | [Store](../src/knowledge/store.ts), [SQLite index](../src/knowledge/chunkdb.ts) | Stage recoverable work. Publish a document and its passages, including any completed vectors, in one SQLite transaction. Preserve the old generation when a replacement fails. |
| Retrieve | [Search](../src/knowledge/search.ts), [reranking](../src/knowledge/search-rerank.ts) | Apply the caller’s scope and permissions, retrieve candidates and optionally rerank. A search that overlaps vector publication can redo its scoring against one SQLite snapshot. |
| Show evidence | [Citation text](../src/knowledge/citation-text.ts), [service](../src/knowledge/index.ts), [panel](../src/ui/client/KnowledgeSection.tsx) | Resolve the cited document, chunk and revision. A continuous scroll view loads nearby text or page images. Highlights use verified offsets or page-local geometry. |

## Scheduling, durability and trust

There are separate limits on source bytes, active parsers, documents in progress, and the batches sent to each inference worker. Raising one limit can waste memory without keeping the fastest worker any busier. Use the recorded [hardware measurements](performance.md) when choosing a profile. Inference cores allocated to CPU workers are distinct from the host threads required for tokenization, SQLite, driver submission and OCR.

The [processing gate](../src/knowledge/processing-gate.ts) coordinates pause, active attempts and resumed work. The plugin releases its local inference workers while paused. An already submitted request to an external system may have its own execution and cancellation rules. The pipeline panel shows the state of this profile. It does not describe unrelated work on the same device.

The domain holds base definitions and profile settings. SQLite holds searchable documents, passages, vectors, and publication journals. The raw store holds copies of original bytes. The artifact store holds parsed revisions. Resume records hold the intent to continue certain jobs. Losing one of those components has different consequences from losing another. Back up the set together. The [durability notes](durability.md) explain the difference between recovering a committed generation and rebuilding from a source.

An AD login supplies account identity, permissions and a session lifetime. SMB checks map a path to a share object and use the account’s ticket. Graph document grants come from synchronization and belong to the bound drive. Reads recheck the identities that authorized the publication before delivery. Removing access cannot recall data that already reached an authorized recipient. The service does not give a model the reader's Kerberos ticket.

## Release checks

A type check and build catch incompatible interfaces. Focused tests exercise cancellation, publication, access, and citation coordinates. The full suite and packed install catch integration and packaging faults. Hardware comparisons require the same input, model identity, quality checks and CPU budget in both arms. Real-domain tests and tenant fixtures establish different things. The [verification record](verification.md) states the extent of each check.
