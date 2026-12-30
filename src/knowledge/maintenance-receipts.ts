import type { PathImportResult, ReindexDocumentsResult } from './types.js'
import { ConflictError, ExportCancelledError } from './service-errors.js'
import { ProcessingPausedError } from './processing-gate.js'
import { pruneBoundedCache } from './bounded-cache.js'

type Receipt = { state: 'running' } | { state: 'cancelled'; code: string; status: number; message: string } | { state: 'completed'; result: unknown } | { state: 'failed'; message: string; status?: number; code?: string }

type Summary = 'document' | 'path' | 'drive' | 'bulk' | 'restore' | 'export' | undefined

function firstFailure(items: ReindexDocumentsResult['items']) {
  const failed = items.find(item => item.action === 'failed' && item.error)
  if (!failed?.error) return []
  return [{
    action: failed.action, kind: failed.kind, relativePath: failed.relativePath.slice(0, 1024),
    error: { code: failed.error.code, message: failed.error.message.slice(0, 4096) },
  }]
}

function receiptResult(value: unknown, summary: Summary): unknown {
  if (!value || typeof value !== 'object') return value
  // A long drive report can exceed the entire receipt cache. Retain the
  // totals without paths. Owners without settings receive only { completed }.
  if (summary === 'drive' && 'items' in value) return { ...value, items: [] }
  if (summary === 'restore') {
    const { id, name } = value as { id: string; name: string }
    return { id, name }
  }
  if (summary === 'bulk') {
    const { items, reindexed, skipped, failed } = value as ReindexDocumentsResult
    return { reindexed, skipped, failed, items: firstFailure(items) }
  }
  if (summary === 'document') {
    const { id, title, chunkCount, skipped } = value as Record<string, unknown>
    return { id, title, chunkCount, skipped }
  }
  if (summary === 'path') {
    // Preserve totals and a bounded explanation, never a second copy of
    // every visited file. The original HTTP response remains itemized.
    const { sync, errors, ...rest } = value as PathImportResult
    const diagnostic = errors.find(item => item.file === '.') ?? errors[0]
    return {
      ...rest,
      errors: diagnostic ? [{ file: diagnostic.file.slice(0, 1024), error: diagnostic.error.slice(0, 4096) }] : [],
      ...(sync && { sync: { ...sync, items: firstFailure(sync.items) } }),
    }
  }
  return value
}

/** A response can be lost after publication. Keep small, caller-scoped results
 * for reconnection. The source and cache stores own the durable state. */
export class MaintenanceReceipts {
  private readonly active = new Set<string>()
  private readonly finished = new Map<string, { at: number; receipt: Receipt; bytes: number }>()

  private prune(): void {
    pruneBoundedCache(this.finished, row => row.bytes,
      { maxEntries: 128, maxBytes: 1_048_576, ttlMs: 15 * 60_000 })
  }

  get(owner: string, id: string): Receipt | undefined {
    const key = JSON.stringify([owner, id])
    if (this.active.has(key)) return { state: 'running' }
    this.prune()
    return this.finished.get(key)?.receipt
  }

  private remember(key: string, receipt: Receipt): void {
    const bytes = 2 * (key.length + JSON.stringify(receipt).length)
    if (bytes <= 1_048_576) this.finished.set(key, { at: Date.now(), receipt, bytes })
  }

  async run<T>(owner: string, id: string, work: () => Promise<T>, summary?: Summary): Promise<T> {
    const key = JSON.stringify([owner, id])
    this.active.add(key)
    try {
      const value = await work()
      this.remember(key, { state: 'completed', result: receiptResult(value, summary) })
      return value
    } catch (error) {
      if (error instanceof ExportCancelledError) {
        this.remember(key, { state: 'cancelled', message: error.message, status: error.status, code: error.code })
        throw error
      }
      const message = error instanceof Error ? error.message : String(error)
      const details = error instanceof ProcessingPausedError ? { code: error.code, status: error.status }
        : error instanceof ConflictError ? { code: error.code, status: 409 } : {}
      this.remember(key, { state: 'failed', message: message.slice(0, 4096), ...details })
      throw error
    } finally {
      this.active.delete(key)
      this.prune()
    }
  }
}
