import type { DatabaseSync } from 'node:sqlite'
import type { VectorScope } from './vector-pages.js'
import { releaseVectorBuffer, type VectorScores } from './vector-score.js'
import { backend, type Kernel } from './vector-kernel.js'
import { CompactMatrix, compactKernel } from './compact-vector.js'

// Shared across readers in this module. Account for padding, ids, norms and
// per-page bookkeeping. Only one snapshot per reader and no native matrix copy.
const BYTE_LIMIT = 256 * 1024 * 1024
const IDLE_MS = 60_000
const LANES = 16
const MAX_PAGES = 64
const MAX_BATCH_FLOATS = 4 * 1024 * 1024
let reservedBytes = 0

interface Page {
  data: Float32Array
  ids: Float64Array
  norms: Float64Array
  base: number
  padded: number
}

class Matrix {
  readonly pages: Page[] = []
  ready = false
  total = 0
  bytes = 0
  full = false

  private readonly screen?: Kernel['screen']
  private readonly batchSize: number

  constructor(readonly key: string, readonly dimensions: number, private readonly kernel: Kernel) {
    // Older modules have only the single-page AVX entry point.
    this.batchSize = Object.hasOwn(kernel, 'maxPages') && kernel.maxPages === MAX_PAGES ? MAX_PAGES : 1
    if (this.batchSize > 1 && dimensions >= 128 && Object.hasOwn(kernel, 'screen')) this.screen = kernel.screen
  }

  /** Tap the validated streaming scan. Both norm and dot use JS binary64
   * accumulation in the original dimension order, including non-unit rows. */
  append(ids: readonly number[], blob: Uint8Array, base: number): void {
    if (this.full) return
    const padded = Math.ceil(ids.length / LANES) * LANES
    const count = padded * this.dimensions
    const bytes = count * 4 + ids.length * 8 + (this.screen ? padded : ids.length) * 8 + 256
    if (reservedBytes + bytes > BYTE_LIMIT) {
      this.full = true
      this.release()
      return
    }
    const input = new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4)
    // AVX2 reads the high words first. Store both halves losslessly and
    // append aligned norms in the same buffer. No duplicate float matrix.
    const data = new Float32Array(count + (this.screen ? 2 * padded : 0))
    const words = this.screen ? new Uint16Array(data.buffer) : undefined
    const raw = new Uint32Array(input.buffer, input.byteOffset, input.length)
    const norms = this.screen ? new Float64Array(data.buffer, count * 4, padded) : new Float64Array(ids.length)
    for (let row = 0; row < ids.length; row++) {
      let output = (row - row % LANES) * this.dimensions + row % LANES
      let squared = 0
      const offset = row * this.dimensions
      for (let i = 0; i < this.dimensions; i++) {
        const value = input[offset + i]
        if (words) {
          const bits = raw[offset + i]
          words[output] = bits >>> 16
          words[output + count] = bits
        } else data[output] = value
        output += LANES
        squared += value * value
      }
      norms[row] = Math.sqrt(squared)
    }
    this.pages.push({ data, ids: Float64Array.from(ids), norms, padded, base })
    this.bytes += bytes
    reservedBytes += bytes
  }

  *search(scores: VectorScores): Generator<void> {
    const dots = new Float64Array(128 * this.batchSize)
    const maxRows = Math.floor(MAX_BATCH_FLOATS / this.dimensions)
    for (let start = 0; start < this.pages.length;) {
      // A small first batch establishes the initial exact cutoff. Each
      // subsequent query/batch is a cancellation and deadline checkpoint.
      const span = this.screen && start === 0 ? 8 : this.batchSize
      const first = this.pages[start]
      const rest: Float32Array[] = []
      let rows = first.padded
      let end = start + 1
      while (end < this.pages.length && end - start < span && rows + this.pages[end].padded <= maxRows) {
        const page = this.pages[end++]
        rest.push(page.data)
        rows += page.padded
      }
      const out = rows === dots.length ? dots : dots.subarray(0, rows)
      for (const query of scores.queries) {
        const cutoff = scores.limit > 0 && scores.limit === query.winners.length ? query.winners.at(-1)!.score : 0
        const result = this.screen
          ? this.screen(first.data, query.values, out, cutoff, query.norm, ...rest)
          : this.kernel(first.data, query.values, out, ...rest)
        if (result !== out) throw new Error('invalid native vector result')
        // Helpers finish out of order. Offer rows in exactly the SQL order.
        let offset = 0
        for (let index = start; index < end; index++) {
          const { ids, base, norms, padded } = this.pages[index]
          for (let i = 0; i < ids.length; i++) {
            const dot = out[offset + i]
            // A skipped tile has zeros and a strictly positive cutoff.
            if (!cutoff || dot > 0) query.offer(ids[i], base, dot, norms[i])
          }
          offset += padded
        }
        yield
      }
      start = end
    }
    scores.total = this.total
  }

  release(): void {
    for (const { data } of this.pages) releaseVectorBuffer(new Uint8Array(data.buffer))
    this.pages.length = 0
    reservedBytes -= this.bytes
    this.bytes = 0
  }
}

/** One serialized file reader owns this cache. Reuse rowids only after a
 * version check on the very same connection, inside the hydration snapshot. */
export class NativeVectorCache {
  private current?: Matrix | CompactMatrix
  private fallbacks = 0
  private missed = false
  private active = false
  private discard = false
  private expiry?: NodeJS.Timeout
  private hits = 0
  private builds = 0

  status() {
    return {
      ready: this.current?.ready ?? false, bytes: this.current?.bytes ?? 0, hits: this.hits, builds: this.builds,
      ...(this.current instanceof CompactMatrix
        ? { compact: true, rescored: this.current.rescored, fallbacks: this.fallbacks } : {}),
    }
  }

  begin(db: DatabaseSync, scope: VectorScope, dimensions: number, requested = false): Matrix | CompactMatrix | undefined {
    if (scope.baseIds.length > 256 || this.discard) return
    const compact = (requested || process.env.DSH_KNOWLEDGE_VECTOR_CACHE === 'compact') && !!compactKernel()
    const kernel = compact ? undefined : backend()
    if (!compact && !kernel) return
    // A SAVEPOINT alone does not pin a WAL snapshot. Force the read first.
    // The reader is read-only, so every commit (including by our own writer)
    // is an external connection change. Never compare versions across readers.
    let version
    try {
      db.prepare('SELECT rowid FROM chunk LIMIT 1').get()
      version = db.prepare('PRAGMA main.data_version').get()?.data_version
    } catch { return }
    if (!Number.isSafeInteger(version)) return
    const key = JSON.stringify([version, compact, dimensions, scope.baseIds, scope.model, scope.restriction, scope.params])
    if (key.length > 16_384) return
    // Let an over-budget scope expire even under sustained traffic.
    if (this.current?.key === key && this.current.full) return
    clearTimeout(this.expiry)
    if (this.current?.key !== key) {
      this.current?.release()
      this.current = kernel ? new Matrix(key, dimensions, kernel) : new CompactMatrix(key, dimensions, bytes => {
        if (reservedBytes + bytes > BYTE_LIMIT) return false
        reservedBytes += bytes
        return true
      }, bytes => { reservedBytes -= bytes })
    }
    this.active = true
    this.missed = false
    return this.current
  }

  fallback(): void {
    this.missed = true
    this.fallbacks++
  }

  finish(success: boolean, total: number): void {
    if (!this.active || !this.current) return
    this.active = false
    if (this.discard || (!success && !this.current.ready)) {
      this.drop()
      return
    }
    if (success && !this.current.full) {
      if (!this.current.ready) this.builds++
      else if (!this.missed) this.hits++
      this.current.total = total
      this.current.ready = true
    }
    this.expiry = setTimeout(() => this.drop(), IDLE_MS)
    this.expiry.unref()
  }

  drop(): void {
    // A scan may be paused at a cooperative yield. Let it finish against
    // its existing snapshot instead of detaching its in-flight buffers.
    if (this.active) {
      this.discard = true
      return
    }
    this.discard = false
    clearTimeout(this.expiry)
    this.current?.release()
    this.current = undefined
  }
}
