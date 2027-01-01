import { setImmediate as yieldTurn } from 'node:timers/promises'
import { throwIfAborted } from './net.js'
import { TitleIndex } from './title-index.js'
import { RecordLinks } from './record-links.js'
import type { Store } from './store.js'
import type { KnowledgeChunk, KnowledgeDocument } from './types.js'

const MAX_DOCS = 16_384
const MAX_CHARS = 14_000_000
const MAX_TITLE_CHARS = 768_000
const MAX_CHUNK_CHARS = 32_768
const READ_BATCH = 96

export function sourceEligible(store: Store, baseId: string): boolean {
  const { documentCount, chunkCount, charCount } = store.catalog.summary(baseId)
  return (
    documentCount >= 8 &&
    documentCount <= MAX_DOCS &&
    chunkCount === documentCount &&
    charCount <= MAX_CHARS &&
    (documentCount <= 24 || !!store.retrievalLane?.sourceRevision)
  )
}

export function currentSource(doc: KnowledgeDocument | undefined, baseId: string): doc is KnowledgeDocument {
  return (
    !!doc &&
    doc.baseId === baseId &&
    doc.chunkCount === 1 &&
    !doc.incomplete &&
    !doc.embeddingProgress &&
    typeof doc.title === 'string' &&
    doc.title.length <= 4096
  )
}

export function currentChunk(chunk: KnowledgeChunk, doc: KnowledgeDocument) {
  return (
    chunk.index === 0 &&
    chunk.docId === doc.id &&
    chunk.baseId === doc.baseId &&
    (!doc.processing || doc.processing.revision === chunk.processingRevision)
  )
}

function revision(store: Store, baseId: string) {
  const lane = store.retrievalLane
  return {
    baseId,
    lane,
    metadata: store.catalog.metadataRevision(baseId),
    content: lane?.sourceRevision?.(baseId),
  }
}
type Version = ReturnType<typeof revision>
function same(a: Version, b: Version) {
  return a.baseId === b.baseId && a.metadata === b.metadata && a.content === b.content && a.lane === b.lane
}
type Snapshot = { version: Version; index: TitleIndex; records?: RecordLinks }
// Do not keep a deleted base alive through a long-lived store. Replacing
// the inner map evicts any previous base even while it is still live.
const cache = new WeakMap<Store, WeakMap<object, Snapshot>>()
const building = new WeakMap<Store, { version: Version; finished: Promise<void> }>()

/** Stop waiting for a shared cold start as soon as this caller cancels.
 * A host model load or a native batch can finish for unrelated readers. */
export async function waitForSource<T>(finished: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return finished
  let wake!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    wake = () =>
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException('The operation was aborted', 'AbortError'),
      )
  })
  signal.addEventListener('abort', wake, { once: true })
  try {
    if (signal.aborted) wake()
    const result = await Promise.race([finished, cancelled])
    throwIfAborted(signal)
    return result
  } finally {
    signal.removeEventListener('abort', wake)
  }
}

/** At most one in-memory index per store. Keep identifiers, title terms and
 * aggregate postings only. Cold reads yield between batches. Recheck the
 * metadata and the SQL connection after every yield. */
export async function sourceLibrary(
  store: Store,
  baseId: string,
  check: () => void,
  signal?: AbortSignal,
): Promise<Snapshot | undefined> {
  throwIfAborted(signal)
  check()
  if (!sourceEligible(store, baseId)) return
  const version = revision(store, baseId)
  const { metadata, content } = version
  if (!metadata || (version.lane?.sourceRevision && content === undefined)) return
  if (content === undefined) return build(store, version, check, signal)
  // Coalesce cold reads without coupling the callers' abort signals. A
  // cancelled builder releases its slot so another reader can take over.
  for (;;) {
    const prior = cache.get(store)?.get(metadata)
    if (prior && same(prior.version, version)) return prior
    const pending = building.get(store)
    if (!pending || !same(pending.version, version)) break
    await waitForSource(pending.finished, signal)
    check()
    if (!same(version, revision(store, baseId))) return
  }
  let finish!: () => void
  const slot = {
    version,
    finished: new Promise<void>((resolve) => {
      finish = resolve
    }),
  }
  building.set(store, slot)
  try {
    const result = await build(store, version, check, signal)
    throwIfAborted(signal)
    check()
    if (!result || !same(version, revision(store, baseId))) return
    cache.set(store, new WeakMap([[metadata, result]]))
    return result
  } finally {
    if (building.get(store) === slot) building.delete(store)
    finish()
  }
}

async function build(
  store: Store,
  version: Version,
  check: () => void,
  signal?: AbortSignal,
): Promise<Snapshot | undefined> {
  const { baseId } = version
  const docs = store.listDocuments(baseId)
  if (docs.length < 8 || docs.length > MAX_DOCS || (docs.length > 24 && version.content === undefined)) return
  let titles = 0,
    chars = 0
  for (const d of docs) {
    if (!currentSource(d, baseId)) return
    titles += d.title.length
    if (titles > MAX_TITLE_CHARS) return
  }
  const index = new TitleIndex(docs)
  const records = docs.length <= 256 && store.catalog.summary(baseId).charCount <= 96_000
    ? new RecordLinks(docs) : undefined
  if (index.titles.size !== docs.length) return
  for (let i = 0; i < docs.length; i += READ_BATCH) {
    if (i) {
      await yieldTurn()
      throwIfAborted(signal)
      check()
      if (!same(version, revision(store, baseId))) return
    }
    const batch = docs.slice(i, i + READ_BATCH)
    const chunks = store.listChunksByIndexRanges(
      batch.map((d) => ({ docId: d.id, fromIdx: 0, toIdx: 0 })),
      false,
    )
    const byId = new Map(chunks.map((c) => [c.docId, c]))
    if (byId.size !== batch.length || chunks.length !== batch.length) return
    for (const d of batch) {
      const chunk = byId.get(d.id)
      if (!chunk || !currentChunk(chunk, d) || chunk.text.length > MAX_CHUNK_CHARS) return
      chars += chunk.text.length
      if (chars > MAX_CHARS) return
      index.addBody({ id: d.id, title: d.title, text: chunk.text })
      records?.add(d.id, chunk.text, d.title)
      if (!index.content.withinBudget) return
    }
  }
  if (!same(version, revision(store, baseId))) return
  return { index, version, records }
}

export function snapshotCurrent(store: Store, snapshot: Snapshot) {
  return same(snapshot.version, revision(store, snapshot.version.baseId))
}
