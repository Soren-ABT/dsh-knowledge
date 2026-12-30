import { createHash } from 'node:crypto'
import type { GraphNetwork } from './graph-inference.js'
import type { Store } from './store.js'

export const EMBEDDING_BATCH = 32

type Encoded = {
  batch: { size: number }
  position: number
  vector: Float32Array
}
type Row = { digest: string; pieces: Uint16Array; encoded?: Encoded }
type Cache = { baseId: string; entries: WeakMap<object, Row> }

// One published generation per store. Opaque catalog records are the weak
// keys, so removing a document releases its data independently of its batch.
const published = new WeakMap<Store, WeakMap<GraphNetwork, Cache>>()

/** Preserve the exact provider batch when skipping work. A different input
 * length can change padding and floating-point results for its neighbours.
 * Build a detached cache and publish only after all reads and guards pass. */
export class GraphRows {
  private readonly prior?: Cache
  private readonly next = new WeakMap<object, Row>()
  private readonly rows: Row[] = []

  constructor(
    private readonly store: Store,
    private readonly baseId: string,
    private readonly net: GraphNetwork,
  ) {
    const cache = published.get(store)?.get(net)
    if (cache?.baseId === baseId) this.prior = cache
  }

  tokens(id: string, text: string) {
    const key = this.store.catalog.documentRevision(this.baseId, id)
    if (!key) throw new Error('Document no longer in catalog')
    const digest = createHash('sha256').update(text, 'utf16le').digest('hex')
    const previous = this.prior?.entries.get(key)
    const row =
      previous?.digest === digest
        ? { ...previous }
        : { digest, pieces: Uint16Array.from(this.net.tokens(text, 288)) }
    this.next.set(key, row)
    this.rows.push(row)
    return row.pieces
  }

  lookup(indices: readonly number[]) {
    const first = this.rows[indices[0]].encoded
    if (!first || first.batch.size !== indices.length) return
    const vectors: Float32Array[] = []
    for (const [position, idx] of indices.entries()) {
      const value = this.rows[idx].encoded
      if (!value || value.batch !== first.batch || value.position !== position) return
      vectors.push(value.vector)
    }
    return vectors
  }

  record(indices: readonly number[], vectors: readonly Float32Array[]) {
    const batch = { size: indices.length }
    for (const [position, idx] of indices.entries()) {
      this.rows[idx].encoded = { batch, position, vector: vectors[idx] }
    }
  }

  publish() {
    published.set(this.store, new WeakMap([[this.net, { baseId: this.baseId, entries: this.next }]]))
  }
}
