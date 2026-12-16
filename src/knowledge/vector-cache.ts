/** Per-document segments keep publication and removal independent of the
 * size of the rest of a base. During reindex, old and new widths may coexist. */
interface Segment {
  ids: string[]
  models: Array<string | undefined>
  vectors?: Float32Array[]
  norms?: number[]
  signs?: Uint8Array
}
interface CachedDocument {
  bytes: number
  count: number
  widths: Map<number, Segment>
}

export function magnitude(vector: Float32Array): number {
  let squares = 0
  for (let i = 0; i < vector.length; i++) squares += vector[i]! * vector[i]!
  return Math.sqrt(squares)
}

function encodeSigns(vector: Float32Array, bytes: Uint8Array, offset: number): void {
  let i = 0
  // Most dimensions are multiples of eight. Pack a full byte at a time
  // without a branch or a read-modify-write for each component.
  for (; i + 7 < vector.length; i += 8) {
    bytes[offset++] = Number(vector[i]! > 0) | Number(vector[i + 1]! > 0) << 1 |
      Number(vector[i + 2]! > 0) << 2 | Number(vector[i + 3]! > 0) << 3 |
      Number(vector[i + 4]! > 0) << 4 | Number(vector[i + 5]! > 0) << 5 |
      Number(vector[i + 6]! > 0) << 6 | Number(vector[i + 7]! > 0) << 7
  }
  for (; i < vector.length; i++) if (vector[i]! > 0) bytes[offset]! |= 1 << (i & 7)
}

/** Cosine similarity between two equal-length float32 vectors (true cosine,
 *  correct for raw and unit-normalized vectors alike; NaN-safe). */
export function cosineFloat32(a: Float32Array, b: Float32Array, normA: number, normB = magnitude(b)): number {
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let i = 0
  for (; i + 7 < a.length; i += 8) {
    dot = dot + a[i]! * b[i]! + a[i + 1]! * b[i + 1]! + a[i + 2]! * b[i + 2]! + a[i + 3]! * b[i + 3]!
      + a[i + 4]! * b[i + 4]! + a[i + 5]! * b[i + 5]! + a[i + 6]! * b[i + 6]! + a[i + 7]! * b[i + 7]!
  }
  for (; i < a.length; i++) dot += a[i]! * b[i]!
  const norm = normA * normB
  if (norm === 0) return 0
  const cosine = dot / norm
  return Number.isFinite(cosine) ? Math.max(0, Math.min(1, cosine)) : 0
}

export function signBits(vector: Float32Array): Uint8Array {
  const signs = new Uint8Array(Math.ceil(vector.length / 8))
  encodeSigns(vector, signs, 0)
  return signs
}

const popcount = new Uint8Array(256)
for (let n = 1; n < 256; n++) popcount[n] = popcount[n >> 1]! + (n & 1)

export function hamming(query: Uint8Array, rows: Uint8Array, index: number): number {
  const offset = query.length * index
  let distance = 0
  for (let i = 0; i < query.length; i++) distance += popcount[rows[offset + i]! ^ query[i]!]!
  return distance
}

export class VectorCache {
  readonly documents = new Map<string, CachedDocument>()
  count = 0
  bytes = 0
  overflow = false
  complete = false
  lastRow?: number

  constructor(readonly version: number, readonly compact: boolean) {}

  append(docId: string, id: string, vector: Float32Array, model?: string): void {
    if (!vector.length) return
    // Charge backing storage, UTF-16 strings and conservative allowances for
    // entries, array slots and segment bookkeeping. Count sign capacity, not
    // just the populated prefix of a geometrically growing allocation.
    let added = 160 + 2 * (id.length + (model?.length ?? 0))
    let doc = this.documents.get(docId)
    if (!doc) {
      this.documents.set(docId, doc = { count: 0, bytes: 0, widths: new Map() })
      added += 512 + 2 * docId.length
    }
    let segment = doc.widths.get(vector.length)
    if (!segment) {
      segment = this.compact ? { ids: [], models: [], signs: new Uint8Array(Math.ceil(vector.length / 8)) } : { ids: [], models: [], vectors: [], norms: [] }
      added += 512 + (segment.signs?.byteLength ?? 0)
      doc.widths.set(vector.length, segment)
    }
    if (segment.signs) {
      const stride = Math.ceil(vector.length / 8)
      const offset = segment.ids.length * stride
      if (offset + stride > segment.signs.length) {
        const grown = new Uint8Array(segment.signs.length * 2)
        grown.set(segment.signs)
        added += grown.byteLength - segment.signs.byteLength
        segment.signs = grown
      }
      encodeSigns(vector, segment.signs, offset)
    } else {
      added += vector.byteLength + 128
      segment.vectors!.push(vector)
      segment.norms!.push(magnitude(vector))
    }
    segment.ids.push(id)
    segment.models.push(model)
    doc.bytes += added
    this.bytes += added
    doc.count++
    this.count++
  }

  remove(docId: string): void {
    const doc = this.documents.get(docId)
    if (!doc) return
    this.count -= doc.count
    this.bytes -= doc.bytes
    this.documents.delete(docId)
  }
}

interface Score { id: string; score: number }

/** Stable top-k across exact searches and coarse candidate selection.
 * Discarding the lower half periodically bounds allocations on large bases. */
export class BestScores {
  private readonly rows: Score[] = []
  private threshold = -Infinity

  private readonly limit: number

  constructor(limit: number) {
    this.limit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : Number.MAX_SAFE_INTEGER
  }

  offer(id: string, score: number): void {
    if (score <= this.threshold || this.limit <= 0) return
    this.rows.push({ id, score })
    if (this.rows.length >= Math.max(128, this.limit * 2)) this.trim()
  }

  private trim(): void {
    this.rows.sort((a, b) => b.score - a.score)
    if (this.rows.length > this.limit) {
      this.rows.length = this.limit
      this.threshold = this.rows.at(-1)!.score
    }
  }

  winners(): Score[] {
    this.trim()
    return this.rows
  }
}
