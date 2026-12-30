import { createHash } from 'node:crypto'
import type { ArtifactRepository } from './artifacts.js'
import { ConflictError } from './service-errors.js'
import type { Store } from './store.js'
import { writeTar7z, type ArchiveEntry } from './tar-7z.js'
import type { BaseConfig, KnowledgeBase, KnowledgeDocument } from './types.js'

function json(name: string, value: unknown): ArchiveEntry {
  return { name, bytes: Buffer.from(JSON.stringify(value)) }
}

function changed(): never {
  throw new ConflictError('The base changed during export. Retry when edits have finished.')
}

/** URL for display/export: strip credentials, query string, and fragment. */
export function displayUrl(value: string): string {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return ''
  }
}

/** Strip credentials and private endpoint parameters from an exported base config. */
export function redactExportBaseConfig(config: BaseConfig): BaseConfig {
  return {
    ...config,
    embeddingApiKey: '',
    rerankApiKey: '',
    mineruApiKey: '',
    mineruLocalApiKey: '',
    imageCaptionApiKey: '',
    notificationWebhookUrl: '',
    ...(config.embeddingBaseUrl !== undefined ? { embeddingBaseUrl: displayUrl(config.embeddingBaseUrl) } : {}),
    ...(config.rerankBaseUrl !== undefined ? { rerankBaseUrl: displayUrl(config.rerankBaseUrl) } : {}),
    ...(config.mineruApiHost !== undefined ? { mineruApiHost: displayUrl(config.mineruApiHost) } : {}),
    ...(config.mineruLocalUrl !== undefined ? { mineruLocalUrl: displayUrl(config.mineruLocalUrl) } : {}),
    ...(config.imageCaptionBaseUrl !== undefined ? { imageCaptionBaseUrl: displayUrl(config.imageCaptionBaseUrl) } : {}),
  }
}

function documentStamp(doc: KnowledgeDocument): string {
  const { rawText: _omit, ...header } = doc
  return JSON.stringify(header)
}

async function* original(store: Store, doc: KnowledgeDocument, name: string, signal: AbortSignal): AsyncGenerator<ArchiveEntry> {
  if (!doc.rawFilePath) return
  const raw = store.raw
  const size = await raw?.size?.(doc.rawFilePath)
  const digest = doc.sourceHash ?? doc.processing?.sourceHash
  if (raw && size != null && (doc.fileSize === undefined || doc.fileSize === size)) {
    if (raw.openDownload) {
      const source = await raw.openDownload(doc.rawFilePath, size, digest, doc.mimeType ?? 'application/octet-stream', signal)
      if (source) {
        try { yield { name, size, stream: source.stream } } finally { await source.release() }
        return
      }
    } else {
      const bytes = await raw.read(doc.rawFilePath, signal, size)
      if (bytes && bytes.length === size && (!digest || createHash('sha256').update(bytes).digest('hex') === digest)) {
        yield { name, bytes }
        return
      }
    }
  }
  throw new ConflictError('Cannot verify a retained original. Repair the file before exporting.')
}

/** Export live publications only. The import queue, provisional generations,
 * server credentials and other bases are deliberately outside the format. */
export async function exportSnapshot(
  store: Store,
  artifacts: ArtifactRepository,
  base: KnowledgeBase,
  directory: string,
  signal: AbortSignal,
  authorize: (docIds: readonly string[]) => Promise<void>,
  progress: { done: number; total: number; cancellable: boolean },
) {
  const docIds: string[] = []
  const revisions = new Map<string, string>()
  for (const doc of store.catalog.iterate(base.id)) {
    docIds.push(doc.id)
    revisions.set(doc.id, documentStamp(doc))
  }
  progress.total = docIds.length
  const stamp = JSON.stringify(base)
  const validate = async () => {
    signal.throwIfAborted()
    await authorize(docIds)
    signal.throwIfAborted()
    if (stamp !== JSON.stringify(store.getBase(base.id))) changed()
    let seen = 0
    for (const doc of store.catalog.iterate(base.id)) {
      seen++
      if (revisions.get(doc.id) !== documentStamp(doc)) changed()
    }
    if (seen !== docIds.length) changed()
  }
  await validate()
  let chunks = 0, vectors = 0, originals = 0, external = 0, incomplete = 0
  async function* entries(): AsyncGenerator<ArchiveEntry> {
    yield json('base.json', {
      version: 1,
      exportedAt: Date.now(),
      base: { ...base, config: base.config && redactExportBaseConfig(base.config) },
    })
    for (const [i, id] of docIds.entries()) {
      signal.throwIfAborted()
      const doc = store.getDocument(id)
      if (!doc || doc.baseId !== base.id) changed()
      const prefix = 'documents/' + i + '/'
      if (doc.externalOriginal) external++
      // Older uploads can have a saved original before their first
      // processing marker. Never include an external file's recovery copy.
      const pending = doc.incomplete ?? (doc.sourceType === 'file' && !doc.errorCode && !doc.embeddingError
        && !doc.chunkCount && doc.rawText === undefined && !!doc.rawFilePath)
      if (pending) incomplete++
      yield json(prefix + 'document.json', {
        ...doc,
        incomplete: pending || doc.incomplete,
        rawFilePath: doc.externalOriginal ? undefined : doc.rawFilePath,
        url: doc.url && displayUrl(doc.url),
      })
      if (doc.rawFilePath && !doc.externalOriginal) {
        yield* original(store, doc, prefix + 'original.bin', signal)
        originals++
      }
      if (doc.processing) {
        const evidence = await artifacts.readRevision(base.id, doc.id, doc.processing)
        yield json(prefix + 'parsed.json', evidence.document)
        for (const [j, asset] of evidence.assets.entries()) yield { name: prefix + 'asset-' + j + '.bin', bytes: asset.bytes }
        if (evidence.originalResult) yield { name: prefix + 'upstream.zip', bytes: evidence.originalResult }
      }
      // Keep memory bounded by a page of passages. Preserve exact stored
      // float32 coordinates without converting millions of numbers to text.
      for (let offset = 0; ; offset += 128) {
        signal.throwIfAborted()
        const batch = store.listChunksByDoc(doc.id, 128, offset, true)
        if (!batch.length) break
        const blocks: Buffer[] = []
        const rows = batch.map(({ embedding, ...row }) => {
          if (row.baseId !== base.id || row.docId !== doc.id) changed()
          if (embedding) {
            const data = Buffer.allocUnsafe(4 * embedding.length)
            for (let j = 0; j < embedding.length; j++) data.writeFloatLE(embedding[j]!, 4 * j)
            blocks.push(data)
            vectors++
          }
          return { ...row, dimensions: embedding?.length }
        })
        chunks += rows.length
        yield json(prefix + 'chunks-' + offset + '.json', rows)
        if (blocks.length) yield { name: prefix + 'vectors-' + offset + '.f32', bytes: Buffer.concat(blocks) }
        if (batch.length < 128) break
      }
      progress.done++
    }
    yield json('manifest.json', { version: 1, documents: docIds.length, chunks, vectors, originals, external, incomplete })
  }
  const result = await writeTar7z(directory, entries(), signal, async () => {
    await validate()
    // The next operation publishes the completed archive. No later cancel
    // may acknowledge removal while the service is resuming workers.
    progress.cancellable = false
  }, store.materialDirectory)
  return { ...result, documents: docIds.length, chunks, vectors, originals, external, incomplete }
}
