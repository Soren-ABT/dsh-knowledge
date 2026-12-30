/** node:sqlite makes a fresh ArrayBuffer copy of each BLOB. Once all
 * scores are computed, release exclusively owned large buffers so high
 * dimensional scans do not wait for external-memory GC. */
export function releaseVectorBuffer(data: Uint8Array): void {
  if (data.byteLength >= 4096 && data.byteLength === data.buffer.byteLength && data.buffer instanceof ArrayBuffer) {
    const buffer = data.buffer as ArrayBuffer & { transfer?: (size: number) => ArrayBuffer }
    buffer.transfer?.(0)
  }
}

/** Exact streaming cosine over SQLite's float32 BLOBs. The document norm
 * is shared across query variants. Accumulate each dot in source order to
 * preserve scores, even for non-unit vectors and nearly tied candidates. */
interface Winner { rowid: number; score: number; base: number }

class Query {
  readonly values: Float32Array
  readonly norm: number
  readonly winners: Winner[] = []

  constructor(values: ArrayLike<number>, private readonly limit: number) {
    this.values = Float32Array.from(values)
    let squared = 0
    for (const v of this.values) squared += v * v
    this.norm = Math.sqrt(squared)
  }

  /** A document index need not visit rows in insertion order. Preserve the
   * original tie-break for all scans, including scores clamped to zero. */
  offer(rowid: number, base: number, dot: number, norm: number): void {
    const cosine = dot / (this.norm * norm)
    const score = Number.isFinite(cosine) ? Math.max(0, Math.min(1, cosine)) : 0
    const winners = this.winners
    if (!this.limit || (winners.length === this.limit && !ahead(score, base, rowid, winners[this.limit - 1]))) return
    let low = 0
    let high = winners.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (ahead(score, base, rowid, winners[middle])) high = middle
      else low = middle + 1
    }
    if (winners.length === this.limit) winners.pop()
    winners.splice(low, 0, { rowid, base, score })
  }
}

function ahead(score: number, base: number, rowid: number, other: Winner): boolean {
  return score !== other.score ? score > other.score : base !== other.base ? base < other.base : rowid < other.rowid
}

export class VectorScores {
  readonly queries: Query[]
  private readonly byDimension = new Map<number, Query[]>()
  total = 0

  constructor(vectors: readonly ArrayLike<number>[], readonly limit: number) {
    this.queries = vectors.map(values => new Query(values, Math.max(0, Math.trunc(limit))))
    for (const query of this.queries) {
      const group = this.byDimension.get(query.values.length)
      if (group) group.push(query)
      else this.byDimension.set(query.values.length, [query])
    }
  }

  accept(rowid: number, blob: Uint8Array, base: number): void {
    if (!blob.byteLength || blob.byteLength % Float32Array.BYTES_PER_ELEMENT) return
    this.total++
    const dimensions = blob.byteLength / Float32Array.BYTES_PER_ELEMENT
    const group = this.byDimension.get(dimensions)
    if (!group) return
    const values = new Float32Array(blob.buffer, blob.byteOffset, dimensions)
    this.score(rowid, base, group, values, 0)
  }

  /** One SQLite BLOB and one typed view for the entire batch. The caller
   * also counts valid embeddings outside the queried dimensions. */
  acceptBatch(ids: readonly number[], blob: Uint8Array, base: number, sizes?: readonly number[]): void {
    const values = new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4)
    if (sizes) {
      let offset = 0
      for (let i = 0; i < ids.length; i++) {
        const group = this.byDimension.get(sizes[i])
        if (!group || offset + sizes[i] > values.length) throw new Error('invalid vector batch')
        this.score(ids[i], base, group, values, offset)
        offset += sizes[i]
      }
      if (offset !== values.length || sizes.length !== ids.length) throw new Error('invalid vector batch')
      return
    }
    const dimensions = this.queries[0].values.length
    if (blob.byteLength !== ids.length * dimensions * 4) throw new Error('invalid vector batch')
    for (let i = 0; i < ids.length; i++) this.score(ids[i], base, this.queries, values, i * dimensions)
  }

  private score(rowid: number, base: number, group: Query[], values: Float32Array, offset: number): void {
    const first = group[0].values
    const dimensions = first.length
    // Up to four variants in the search API. Keep the accumulators in local
    // registers and the branch outside the inner loop. Wider direct calls
    // still use the same norm and take the scalar path for additional dots.
    const second = group[1]?.values
    const third = group[2]?.values
    const fourth = group[3]?.values
    let dot = 0, dot2 = 0, dot3 = 0, dot4 = 0
    let squared = 0
    if (fourth) {
      for (let i = 0; i < dimensions; i++) {
        const value = values[offset + i]
        squared += value * value
        dot += value * first[i]
        dot2 += value * second[i]
        dot3 += value * third[i]
        dot4 += value * fourth[i]
      }
    } else if (second) {
      for (let i = 0; i < dimensions; i++) {
        const value = values[offset + i]
        squared += value * value
        dot += value * first[i]
        dot2 += value * second[i]
      }
    } else {
      for (let i = 0; i < dimensions; i++) {
        const value = values[offset + i]
        squared += value * value
        dot += value * first[i]
      }
    }
    const norm = Math.sqrt(squared)
    group[0].offer(rowid, base, dot, norm)
    group[1]?.offer(rowid, base, dot2, norm)
    if (fourth) {
      group[2].offer(rowid, base, dot3, norm)
      group[3].offer(rowid, base, dot4, norm)
    }
    for (let k = fourth ? 4 : 2; k < group.length; k++) {
      const query = group[k].values
      let next = 0
      for (let i = 0; i < dimensions; i++) next += values[offset + i] * query[i]
      group[k].offer(rowid, base, next, norm)
    }
  }
}
