# Index durability

At startup, a failed SQLite health check stops the plugin before it changes
the database schema or retires legacy data. Keep the affected profile for
diagnosis and restore a verified backup into a separate profile. After a
successful upgrade from the legacy JSON chunk table, SQLite records that the
import finished. Keeping the old JSON file does not bring deleted or replaced
passages back when you restart.


This document records what preserves the vector index across restarts and
crashes, and the tests that demonstrate it. Numbers are from the development
host on 2026-12-08 and 2026-12-09; the active base is the Wikipedia Level 5
import.

## Write path

Chunks, the recovery journal and the document row commit in one SQLite
transaction (`publishDocumentGeneration`). A document cannot be marked ready
before its passages exist, and a published chunk cannot exist without its
document row. SQLite publishes the passages and any completed vectors together
with the document. Startup replays a pending journal acknowledgement after a
commit and can resume an interrupted generation from staged work. Reading a staged source or checking an artifact reference does not load that generation’s passage vectors. A completed
lexical-only document may legitimately have no vectors.

A reindex commits with an optimistic check on the document's `updatedAt`.
If another writer changed the document after the rebuild started, the commit
is rejected instead of overwriting fields it does not own. Startup recovery
skips any document that a live import or reindex already owns.

## Startup recovery

A rebuild stores its progress marker and the candidate source in a single
transaction. A crash before commit leaves the previous attempt intact.
After commit, recovery sees the new marker with its own staged file or text.
If SQLite then fails to save a batch or publish the new document, the plugin
keeps the saved candidate and the prior searchable copy. Restore writable
storage before restarting. If recovery rejects a replacement because its path
or contents conflict with another document, it restores the prior row and
clears the rejected stage together. Resolve the conflict before retrying.

Before recovery, the plugin checks the SQLite identity saved in the domain and verifies that the catalog covers every indexed, staged and pending base. Older profiles acquire the identity on their first successful pairing. A missing base, even in a nonempty catalog, stops library startup. If a base retains passages or recovery records but has no document rows after migration, startup stops even when other bases are healthy. Restore the matching catalog and database together. The exception is an explicit base deletion recorded in the paired database. When its base row is gone, startup finishes that deletion. If the row survived, startup cancels the deletion record.

1. `recoverDocumentGenerations` replays pending publication acknowledgements. A missing document or replaced target can invalidate a generation. An empty document inventory suspends destructive replay.
2. `recoverInterruptedImports` removes old placeholders that never persisted a source or index, even if they carry an incomplete marker. It preserves staged work, external source references, processing records and failed imports. Each pass is capped at `max(50, 10% of documents)`.
3. `reconcileOrphanChunks` skips cleanup if the document inventory is empty or the number of unmatched chunk sets exceeds the same limit.

## Observed checklist

| Scenario | Result |
|---|---|
| Graceful SIGTERM, 2026-12-08 07:56 | 303,873 chunks before, 303,873 after. |
| Restart after atomic-commit build, 11:06 | 3,633 → 3,633 chunks. |
| Restart after recovery-guard build, 11:14 | 3,919 → 3,919 chunks. |
| SIGKILL (no shutdown), 12:41 | 30,951 → 30,951 chunks. |
| SIGKILL at 55,685 chunks, 2026-12-09 | 55,685 → 55,685 chunks. |
| SIGTERM at 157,038 chunks with calibrated lanes, 2026-12-09 | 157,038 → 157,038 chunks; all eight lanes re-enabled and recalibrated on the next embed. |
| WAL checkpoint after the incident | `{busy:0, log:0, checkpointed:0}`, integrity `ok`. |

The SIGKILL tests stopped the process without a shutdown hook and preserved
the committed chunks in those runs. Sudden host power loss remains untested.
The separate folder resume journal syncs each temporary record before renaming
it. It does not sync the parent directory after a rename or removal. A power
outage could therefore lose a recent checkpoint or restore an older one.
After an unexpected host shutdown, check pending jobs and compare the index
with the [original files](USAGE.md#98-verify-corpus-completeness) before
relying on the recovered collection.

## Incident still unexplained

On 2026-12-08 a reboot left 5,686 documents with zero chunks and about 1.6 GB of
freed pages. No logs from that boot survived. A committed mass `DELETE` is the
likely mechanism, but no reproduction exists. The guards above make a repeat of
the two plausible paths noisy instead of silent; they do not prove the original
cause.

## Checking a live index

`node scripts/verify-index.mjs [database] [baseId]` checks the rows in one SQLite snapshot. A zero exit code covers stored rows only.
Graph publication depends on a separate base catalog. Even with all vectors present, a full scan
can keep the entire mirror unavailable. For every Graph base, complete the
[publication check](it-runbook.md#verify-graph-publication) before release.
Supply the database path or set `DSH_HOME`. With the environment variable set,
pass `""` as the database argument to select a base by ID. The check fails for
an unknown or empty scope, unfinished rows (including withheld Graph revisions), orphan chunks, inconsistent counts,
missing or empty vector blobs, and any content document without chunks. This
strict gate also flags intentionally empty or markup-only files. Review them
separately before release. Use `verify-corpus.mjs` for source, encoder and
vector width validation.
During the 2026-12-08 rebuild it reported 5,695 documents, 35,432 chunks, zero
chunks without vectors, and 5,120 documents still awaiting rebuild.


```
curl -s -b <cookies> http://127.0.0.1:3095/knowledge/bases/<id>/stats
```

`chunkCount` counts stored passages. `chunklessDocumentCount` counts all
non-directory documents with no passages. The panel uses the separate
`embedding.repairable` count for **Index incomplete** and **Rebuild missing
chunks**. A damaged-only reindex (`POST /knowledge/bases/<id>/reindex` with
`{"damagedOnly":true}`) targets interrupted work, including replacements with
old passages still available, and older chunkless records with surviving text.
A completed empty file needs no repair. Inspect terminal failures, correct
their cause and retry those documents explicitly.

## Storage identity and incomplete restores

The first database in a storage directory keeps the existing `knowledge-raw` and `knowledge-artifacts` paths. A `knowledge-store-owner.json` receipt binds them to that database’s filename and persistent identity. Additional new databases in the same directory use private material directories under `knowledge-stores`. Keep those directories and their receipts in the backup. If older populated databases previously shared a directory, restore each database with its own originals and parsed evidence in a separate directory. Keep its filename. A mismatched receipt or ambiguous legacy inventory stops opening the store. Removing a receipt is unsafe while ownership is uncertain.

The legacy `storages/knowledge-resume.json` from 0.9.21 has no database
or account identity. Startup can adopt it only for an existing base in the
sole primary knowledge database under the profile’s storage directory,
outside AD mode. Otherwise the log reports manual recovery. Keep the file
and check its `baseId` and `path` against the original profile and backup.
With the service stopped, archive the file outside `storages` before starting
the same folder import manually under the correct account. Keep the archive
until you have verified the results.

If the domain omits any indexed base without a recorded deletion, the library reports storage unavailable until the matching metadata is restored. It preserves the default and job records. An empty document inventory for a base also suspends artifact orphan cleanup. With a positive inventory, the plugin checks seven-day-old candidates twice, skips a base if its eligible count exceeds its allowance, and removes at most 1,000 trees per startup. Live and staged references remain protected. A newly approved rescan of an edited SMB source independently verifies the current named file before processing it.

## Backup

`VACUUM INTO` on the live database produces a consistent copy while the service
is running. Verified on 2026-12-08 during active import: a 2.0 GB copy contained
the same 257,601 chunks and 4,585 documents as the live base at that moment.

## Disk writes

An idle store starts no maintenance worker. Every 30 seconds, an active store checks whether its write-ahead log is at least 64 MiB. If so, a worker copies pages that are safe to checkpoint. It tries to truncate the log once the copy is complete. A reader holding an older snapshot can keep pages in the log until a later pass. Reserve disk space above the threshold during heavy writes. Pause waits for an admitted pass and suspends scheduled maintenance. Forced maintenance and shutdown still request a synchronous checkpoint.

On a copy of a 394 MiB store, two reversed trials updated 9,216 existing 1,024-dimensional vectors per run and included a final checkpoint. The background copy and drain reached 14,741 and 19,568 updates per second. Synchronous truncation reached 8,948 and 11,500. The 95th-percentile transaction took 3.7–6.0 ms with background maintenance and 32.4–35.5 ms with synchronous truncation. The peak temporary log grew from 9.3 to 111 MiB in this stress test. All four runs ended with an empty log and the same sampled vector digest. This isolates storage work and does not measure documents per minute.

Measured on 2026-12-08 during a damaged-document rebuild (`/proc/<pid>/io`,
`write_bytes` delta, `documentCount` 5,695):

| Condition | Chunks added | Bytes written | Per chunk | Net DB growth |
|---|---:|---:|---:|---:|
| 30 s idle | 0 | 0 | 0 | 0 |
| 60 s rebuild, 16 MiB checkpoint threshold | 173 | 26 MB | ~150 KiB | ~6 KiB |
| 60 s rebuild, checkpoints batched at 64 MiB | 621 | 58 MB | ~96 KiB | ~6 KiB |

Net storage growth is the useful number: roughly 6 KiB per chunk (text, 4 KiB
float32 vector, FTS row, document payload). Physical writes are several times
that because each commit appends to the WAL and the later checkpoint copies the
dirty pages into the main file, and because the trigram FTS index rewrites
posting pages as chunks are inserted. Batching checkpoints cut write volume by
about 40 percent at the same net growth.

The remaining amplification is the FTS5 trigram index. Deferring FTS inserts
during a bulk rebuild and rebuilding the index once at the end would cut writes
further, at the cost of keeping lexical search stale until the rebuild finishes.
That tradeoff is not implemented; lexical search stays current at all times.

## Multiple plugin versions sharing one store

Two plugin versions must never share the chunk database. The older v1.5 plugin
runs from the live `web` profile and opens
`<DSH_HOME>/storages/knowledge-chunks.sqlite` by default. Its startup cleanup
does not recognize the current schema and can delete every chunk row and most
raw originals while leaving document rows intact. That failure looks like
spontaneous index loss because the new plugin's own restarts preserve data.

Isolate the current plugin by setting `chunkStorePath` to a new file, for
example:

```yaml
chunkStorePath: /home/user/.dsh/storages/knowledge-v2/knowledge-chunks.sqlite
```

Raw files normally live beside the chunk store in `knowledge-raw`. Preserve
the raw directory, database, domain settings and artifacts together before a
migration. Reindex alone cannot recover lost original bytes.

Download and **Reparse** can recover a missing text original, including
`.mdx` and `.log`, only when the UTF-8 bytes of the stored text match the
recorded digest of the original.
A successful fallback uses the source MIME type. Transformed HTML, legacy
files without a digest, PDFs and Office originals can require re-import even
if their extracted text is still searchable.

### Upgrading a legacy chunk store

At startup the plugin fills missing embedding text hashes in groups of up to 256 passages. An old document bundle is retired in the same database transaction that publishes its passages. Each batch commits independently. If the host stops during the upgrade, open the same profile again to resume. Keep the original backup until counts, search and citations have been checked. A large upgrade still takes time and needs disk space for its transaction log.


### When startup reports an invalid legacy knowledge file

Preserve the profile and its backup. An absent legacy file is normal on a new installation. When an existing file cannot be read or its chunk table cannot be interpreted, startup stops before cleanup. Check storage permissions and available space. If the file is damaged, restore a consistent backup and retry in a separate profile. Do not delete the file to clear the error. Some older documents have no other stored copy of their text.
