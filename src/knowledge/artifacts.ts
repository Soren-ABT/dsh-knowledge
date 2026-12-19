import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, rm, stat, lstat, readdir } from 'node:fs/promises'
import { resolve, relative, join, isAbsolute } from 'node:path'
import type { DocumentProcessingInfo, ParsedDocument, ProcessingOutput, ProcessingProgress } from './processing-types.js'

const MAX_MANIFEST_BYTES = 32 * 1024 * 1024
const MAX_ASSET_BYTES = 32 * 1024 * 1024
const MAX_RESULT_BYTES = 128 * 1024 * 1024
const component = (value: string): string => {
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(value)) throw new Error('invalid artifact identity')
  return value
}
const digest = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')

interface Manifest {
  readonly version: 1
  readonly baseId: string
  readonly documentId: string
  readonly info: DocumentProcessingInfo
  readonly documentHash: string
}

export interface ProcessingJobRecord {
  readonly version: 1
  readonly baseId: string
  readonly documentId: string
  readonly sourceHash: string
  readonly fingerprint: string
  /** Extraction identity, independent of local caption settings. */
  readonly submissionFingerprint?: string
  readonly submissionOwner?: string
  readonly state: 'running' | 'completed' | 'failed' | 'canceled'
  readonly progress: ProcessingProgress
  readonly updatedAt: number
  readonly artifact?: DocumentProcessingInfo
  readonly errorCode?: string
  /** Durable count incremented before each automatic startup parse attempt. */
  readonly startupAttempts?: number
}

/** Immutable artifacts scoped to one document. No downloaded paths are used as
 * filesystem names: asset ids select bounded blobs through a manifest. */
export class ArtifactRepository {
  private readonly memory = new Map<string, { manifest: Manifest; output: ProcessingOutput }>()
  private readonly pendingSubmissions = new Map<string, string>()
  private readonly memoryJobs = new Map<string, ProcessingJobRecord>()
  private readonly jobWrites = new Map<string, Promise<void>>()
  private readonly deleting = new Map<string, number>()
  private readonly producer = new AsyncLocalStorage<{ active: boolean }>()
  private readonly producers = new Map<string, Set<{ active: boolean }>>()

  private readonly saves = new Map<string, Set<Promise<unknown>>>()
  constructor(private readonly root?: string) {}

  private key(baseId: string, documentId: string, revision?: string): string {
    return [component(baseId), component(documentId), ...(revision !== undefined ? [component(revision)] : [])].join('/')
  }

  // A parser may be awaiting a remote response when its target is removed.
  // Retire that producer permanently, keeping no history of deleted IDs.
  async withWriter<T>(baseId: string, documentId: string, work: () => Promise<T>): Promise<T> {
    const key = this.key(baseId, documentId)
    if (this.unavailable(baseId, key)) throw new Error('artifact target deleted')
    const writer = { active: true }
    const active = this.producers.get(key) ?? new Set<{ active: boolean }>()
    active.add(writer)
    this.producers.set(key, active)
    try { return await this.producer.run(writer, work) }
    finally { writer.active = false; active.delete(writer); if (!active.size) this.producers.delete(key) }
  }

  private unavailable(base: string, key: string): boolean {
    return this.producer.getStore()?.active === false || this.deleting.has(key) || this.deleting.has(base)
  }

  private async removing(key: string, work: () => Promise<void>): Promise<void> {
    this.deleting.set(key, (this.deleting.get(key) ?? 0) + 1)
    for (const [target, writers] of this.producers) {
      if (target === key || target.startsWith(key + '/')) for (const writer of writers) writer.active = false
    }
    try { await work() } finally {
      const remaining = this.deleting.get(key)! - 1
      if (remaining) this.deleting.set(key, remaining)
      else this.deleting.delete(key)
    }
  }

  private path(key: string): string {
    if (this.root === undefined) throw new Error('artifact storage is in memory')
    const root = resolve(this.root)
    const target = resolve(root, key)
    const rel = relative(root, target)
    if (rel === '' || rel === '..' || rel.startsWith(`..\\`) || rel.startsWith('../') || isAbsolute(rel)) throw new Error('unsafe artifact path')
    return target
  }

  async save(baseId: string, documentId: string, output: ProcessingOutput): Promise<DocumentProcessingInfo> {
    const key = this.key(baseId, documentId)
    if (this.unavailable(baseId, key)) return Promise.reject(new Error('artifact target deleted'))
    const operation = this.saveRevision(baseId, documentId, output)
    const active = this.saves.get(key) ?? new Set<Promise<unknown>>()
    active.add(operation)
    this.saves.set(key, active)
    void operation.finally(() => { active.delete(operation); if (!active.size) this.saves.delete(key) }).catch(() => {})
    return operation
  }

  private async saveRevision(baseId: string, documentId: string, output: ProcessingOutput): Promise<DocumentProcessingInfo> {
    const revision = randomUUID()
    const key = this.key(baseId, documentId, revision)
    const parsed = JSON.stringify(output.document)
    if (Buffer.byteLength(parsed) > MAX_MANIFEST_BYTES) throw new Error('parsed document exceeds artifact limit')
    const info: DocumentProcessingInfo = {
      revision, artifactId: key, sourceHash: output.document.sourceHash,
      provider: output.document.provider,
      ...(output.document.processorVersion !== undefined && { processorVersion: output.document.processorVersion }),
      optionsFingerprint: output.document.optionsFingerprint, parsedAt: Date.now(),
      completeness: output.document.completeness,
      ...(output.document.pageCount !== undefined && { pageCount: output.document.pageCount }),
      ...(output.document.processedPages !== undefined && { processedPages: output.document.processedPages }),
      warnings: output.document.warnings,
    }
    const manifest: Manifest = { version: 1, baseId, documentId, info, documentHash: digest(parsed) }
    const assets = new Map(output.assets.map(asset => [component(asset.id), asset.bytes]))
    if (assets.size !== output.assets.length || assets.size !== output.document.assets.length) throw new Error('artifact asset count mismatch')
    for (const asset of output.document.assets) {
      const bytes = assets.get(component(asset.id))
      if (bytes === undefined || bytes.byteLength !== asset.byteLength || bytes.byteLength > MAX_ASSET_BYTES || digest(bytes) !== asset.sha256) throw new Error('artifact asset integrity mismatch')
    }
    if ((output.originalResult?.byteLength ?? 0) > MAX_RESULT_BYTES) throw new Error('processor result exceeds archive limit')
    if (this.root === undefined) {
      this.memory.set(key, { manifest, output: structuredClone(output) })
      return info
    }
    const candidate = this.path(`${key}.pending`)
    const target = this.path(key)
    await mkdir(candidate, { recursive: true, mode: 0o700 })
    try {
      await writeFile(join(candidate, 'document.json'), parsed, { flag: 'wx', mode: 0o600 })
      for (const [id, bytes] of assets) await writeFile(join(candidate, `${id}.blob`), bytes, { flag: 'wx', mode: 0o600 })
      if (output.originalResult !== undefined) await writeFile(join(candidate, 'upstream.zip'), output.originalResult, { flag: 'wx', mode: 0o600 })
      // Manifest last. A crashed candidate can never be mistaken for a ready revision.
      await writeFile(join(candidate, 'manifest.json'), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 })
      await rename(candidate, target)
      return info
    } catch (error) {
      await rm(candidate, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  private async boundedRead(path: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted()
    const size = (await stat(path)).size
    if (size > maxBytes) throw new Error('artifact exceeds read limit')
    const bytes = await readFile(path, { signal })
    signal?.throwIfAborted()
    if (bytes.byteLength > maxBytes) throw new Error('artifact exceeds read limit')
    return bytes
  }

  async load(baseId: string, documentId: string, info: DocumentProcessingInfo, signal?: AbortSignal): Promise<ParsedDocument> {
    signal?.throwIfAborted()
    const key = this.key(baseId, documentId, info.revision)
    if (info.artifactId !== key) throw new Error('artifact does not belong to document')
    if (this.root === undefined) {
      const value = this.memory.get(key)
      if (value === undefined) throw new Error('processing artifact is missing; reparse the source')
      return structuredClone(value.output.document)
    }
    const dir = this.path(key)
    const manifest = JSON.parse((await this.boundedRead(join(dir, 'manifest.json'), 1024 * 1024, signal)).toString()) as Manifest
    if (manifest.version !== 1 || manifest.baseId !== baseId || manifest.documentId !== documentId || manifest.info.revision !== info.revision) throw new Error('invalid artifact manifest')
    const bytes = await this.boundedRead(join(dir, 'document.json'), MAX_MANIFEST_BYTES, signal)
    if (digest(bytes) !== manifest.documentHash) throw new Error('artifact checksum mismatch')
    const parsed = JSON.parse(bytes.toString()) as ParsedDocument
    if (parsed.schemaVersion !== 1 || parsed.sourceHash !== info.sourceHash || !Array.isArray(parsed.blocks) || typeof parsed.text !== 'string') throw new Error('invalid parsed document')
    return parsed
  }

  async readRevision(baseId: string, documentId: string, info: DocumentProcessingInfo): Promise<ProcessingOutput> {
    const document = await this.load(baseId, documentId, info)
    const key = this.key(baseId, documentId, info.revision)
    const cached = this.memory.get(key)?.output
    const assets: Array<{ id: string; bytes: Uint8Array }> = []
    for (const asset of document.assets) {
      const id = component(asset.id)
      const bytes = this.root === undefined ? cached?.assets.find(value => value.id === id)?.bytes
        : await this.boundedRead(join(this.path(key), `${id}.blob`), MAX_ASSET_BYTES)
      if (!bytes || bytes.length !== asset.byteLength || digest(bytes) !== asset.sha256) throw new Error('missing source artifact')
      assets.push({ id, bytes })
    }
    const originalResult = this.root === undefined ? cached?.originalResult
      : await this.boundedRead(join(this.path(key), 'upstream.zip'), MAX_RESULT_BYTES).catch(error => {
        if (error?.code !== 'ENOENT') throw error
        return undefined
      })
    return { document, assets, originalResult }
  }

  /** Copy an immutable parsed revision under fresh destination identities.
   * The manifest and every referenced blob are checked again on save. */
  async copyRevision(baseId: string, documentId: string, info: DocumentProcessingInfo, targetBase: string, targetDoc: string) {
    return this.withWriter(targetBase, targetDoc, async () => {
      const { document, assets, originalResult } = await this.readRevision(baseId, documentId, info)
      const processing = await this.save(targetBase, targetDoc, { document, assets, originalResult })
      return { parsed: document, processing, text: document.text }
    })
  }

  async readAsset(baseId: string, documentId: string, info: DocumentProcessingInfo, assetId: string): Promise<{ bytes: Uint8Array; mimeType: string } | undefined> {
    component(assetId)
    const parsed = await this.load(baseId, documentId, info)
    const asset = parsed.assets.find(value => value.id === assetId)
    if (asset === undefined) return undefined
    // Active content (SVG/HTML) must never execute in the app's origin.
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(asset.mimeType)) throw new Error('unsupported evidence asset type')
    const key = this.key(baseId, documentId, info.revision)
    const bytes = this.root === undefined
      ? this.memory.get(key)?.output.assets.find(value => value.id === assetId)?.bytes
      : await this.boundedRead(join(this.path(key), `${assetId}.blob`), MAX_ASSET_BYTES)
    if (bytes === undefined || bytes.byteLength !== asset.byteLength || digest(bytes) !== asset.sha256) throw new Error('artifact asset checksum mismatch')
    return { bytes, mimeType: asset.mimeType }
  }

  /** A regenerated path placeholder may have a different document ID. Keep
   * the submission receipt outside document GC, with no path or source text. */
  async reserveSubmission(baseId: string, identity: string, sourceHash: string, explicit: boolean): Promise<string> {
    const key = this.submissionKey(baseId, identity, sourceHash)
    const owner = randomUUID()
    await this.queueWrite(baseId, key, async () => {
      if (this.root === undefined) {
        if (!explicit && this.pendingSubmissions.has(key)) throw new Error('pending submission')
        this.pendingSubmissions.set(key, owner)
        return
      }
      // Exclusive creation is also the admission check across restarts.
      await mkdir(this.path(`${baseId}/.submissions`), { recursive: true, mode: 0o700 })
      await writeFile(this.path(key), owner, { flag: explicit ? 'w' : 'wx', mode: 0o600 })
    })
    return owner
  }

  private submissionKey(baseId: string, identity: string, sourceHash: string): string {
    return `${component(baseId)}/.submissions/${digest(JSON.stringify([identity, sourceHash]))}`
  }

  /** A replay of an old result must never release a newer pending request. */
  settleSubmission(baseId: string, identity: string, sourceHash: string, owner: string): Promise<void> {
    const key = this.submissionKey(baseId, identity, sourceHash)
    return this.queueWrite(baseId, key, async () => {
      if (this.root === undefined) {
        if (this.pendingSubmissions.get(key) === owner) this.pendingSubmissions.delete(key)
        return
      }
      const file = this.path(key)
      try {
        if ((await this.boundedRead(file, 128)).toString() === owner) await rm(file, { force: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    })
  }

  // Keep replacement attempts with their published target. Candidate IDs
  // are temporary and change on retry. Target deletion clears every slot.
  private jobPath(key: string, replacementHash?: string): string {
    return replacementHash ? `${key}/replace-${component(replacementHash)}.json` : `${key}/job.json`
  }

  async getJob(baseId: string, documentId: string, replacementHash?: string): Promise<ProcessingJobRecord | undefined> {
    const key = this.key(baseId, documentId)
    const path = this.jobPath(key, replacementHash)
    await this.jobWrites.get(key)
    if (this.root === undefined) return this.memoryJobs.get(path)
    try {
      const job = JSON.parse((await this.boundedRead(this.path(path), 1024 * 1024)).toString()) as ProcessingJobRecord
      if (job.version !== 1 || job.baseId !== baseId || job.documentId !== documentId
        || (replacementHash && job.sourceHash !== replacementHash)) throw new Error('invalid processing job')
      return job
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  saveJob(job: ProcessingJobRecord, replacementHash?: string): Promise<void> {
    const key = this.key(job.baseId, job.documentId)
    const path = this.jobPath(key, replacementHash)
    return this.queueWrite(job.baseId, key, async () => {
      if (this.root === undefined) { this.memoryJobs.set(path, job); return }
      await mkdir(this.path(key), { recursive: true })
      const candidate = this.path(`${key}/job-${randomUUID()}.tmp`)
      await writeFile(candidate, JSON.stringify(job), { flag: 'wx', mode: 0o600 })
      await rename(candidate, this.path(path))
    })
  }

  private queueWrite(baseId: string, key: string, work: () => Promise<void>): Promise<void> {
    if (this.unavailable(baseId, key)) return Promise.reject(new Error('artifact target deleted'))
    const write = (this.jobWrites.get(key) ?? Promise.resolve()).then(work, work)
    this.jobWrites.set(key, write)
    void write.finally(() => { if (this.jobWrites.get(key) === write) this.jobWrites.delete(key) }).catch(() => {})
    return write
  }

  async deleteDocument(baseId: string, documentId: string): Promise<void> {
    const key = this.key(baseId, documentId)
    await this.removing(key, async () => {
      await Promise.allSettled([...(this.saves.get(key) ?? [])])
      await this.jobWrites.get(key)?.catch(() => {})
      for (const entry of this.memoryJobs.keys()) if (entry.startsWith(`${key}/`)) this.memoryJobs.delete(entry)
      for (const entry of this.memory.keys()) if (entry.startsWith(`${key}/`)) this.memory.delete(entry)
      if (this.root !== undefined) await rm(this.path(key), { recursive: true, force: true })
    })
  }

  /** Recover interrupted deletes without following links or touching fresh
   * work. Restrict enumeration to bases positively identified by this store. */
  async collectOrphans(baseId: string, absent: (id: string) => boolean, signal: AbortSignal, limit = 50): Promise<number> {
    if (this.root === undefined || signal.aborted || limit <= 0) return 0
    const dir = this.path(component(baseId))
    if (!(await lstat(dir)).isDirectory()) return 0
    const cutoff = Date.now() - 7 * 24 * 3600_000
    const candidates: string[] = []
    const removable = async (id: string) => {
      const key = this.key(baseId, id)
      const info = await lstat(this.path(key))
      return info.isDirectory() && info.mtimeMs <= cutoff && !signal.aborted && !this.saves.has(key)
        && !this.jobWrites.has(key) && absent(id)
    }
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (signal.aborted) return 0
      if (!entry.isDirectory() || !/^[a-zA-Z0-9_-]{1,160}$/.test(entry.name) || !absent(entry.name)) continue
      if (await removable(entry.name)) candidates.push(entry.name)
      if (candidates.length > limit) return 0
    }
    let removed = 0
    for (const id of candidates) {
      if (await removable(id)) { await this.deleteDocument(baseId, id); removed++ }
    }
    return removed
  }

  /** Background GC. Resolve live/staged pins at deletion time; keep job
   * revisions and candidates newer than seven days. Never follow symlinks. */
  async collectDocument(baseId: string, documentId: string, pinned: readonly string[] | (() => readonly string[] | undefined), now = Date.now(), signal?: AbortSignal): Promise<number> {
    if (this.root === undefined || signal?.aborted) return 0
    const key = this.key(baseId, documentId)
    let entries
    try { entries = await readdir(this.path(key), { withFileTypes: true }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error }
    const replacements = new Set<string>()
    for (const entry of entries) {
      if (signal?.aborted) return 0
      const hash = /^replace-([a-f0-9]{64})\.json$/.exec(entry.name)?.[1]
      if (!hash || !entry.isFile()) continue
      const job = await this.getJob(baseId, documentId, hash)
      if (job?.artifact) replacements.add(job.artifact.revision)
    }
    let removed = 0
    for (const entry of entries) {
      if (signal?.aborted) break
      if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[a-zA-Z0-9_-]+(?:\.pending)?$/.test(entry.name)) continue
      const path = this.path(`${key}/${entry.name}`)
      if ((await stat(path)).mtimeMs > now - 7 * 24 * 3600_000) continue
      // Reads may yield while reindex/recovery publishes a revision. Read job
      // and metadata pins after the filesystem awaits, immediately before rm.
      const job = await this.getJob(baseId, documentId)
      if (signal?.aborted) break
      const protectedRevisions = typeof pinned === 'function' ? pinned() : pinned
      if (protectedRevisions === undefined) return removed // ownership changed while checking the directory
      if (replacements.has(entry.name) || protectedRevisions.includes(entry.name) || job?.artifact?.revision === entry.name) continue
      await rm(path, { recursive: true, force: true })
      removed++
    }
    return removed
  }

  async deleteBase(baseId: string): Promise<void> {
    const prefix = `${component(baseId)}/`
    await this.removing(baseId, async () => {
      await Promise.allSettled([...this.saves].filter(([key]) => key.startsWith(prefix)).flatMap(([, pending]) => [...pending]))
      for (const [key, pending] of this.jobWrites) if (key.startsWith(prefix)) await pending.catch(() => {})
      for (const key of this.pendingSubmissions.keys()) if (key.startsWith(prefix)) this.pendingSubmissions.delete(key)
      for (const key of this.memory.keys()) if (key.startsWith(prefix)) this.memory.delete(key)
      for (const key of this.memoryJobs.keys()) if (key.startsWith(prefix)) this.memoryJobs.delete(key)
      if (this.root !== undefined) await rm(this.path(component(baseId)), { recursive: true, force: true })
    })
  }
}
