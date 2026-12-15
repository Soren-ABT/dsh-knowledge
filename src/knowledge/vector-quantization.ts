/** Layout v2. A block covers a fixed interval of stable FTS keys. A page
 * contains only one base, model and dimension. Keep scales, byte offsets and
 * codes in contiguous arrays so a search crosses SQLite once per page. */
export const BLOCK_ROWS = 128
export const MAX_DIMENSIONS = 8192
const HEADER_BYTES = 7
const ERROR_SCALE = 32768
// Unit-vector residuals are at most sqrt(2) because the code and
// document have nonnegative dot product. One uint16 per row suffices.
const RESIDUAL_MARGIN = 0.00001
const COSINE_MARGIN = 0.0000002

export interface PageRow {
  seq: number
  base: string
  model: string | null
  blob: Uint8Array
}

export function packPage(rows: PageRow[], dimensions: number): Uint8Array {
  const data = new Uint8Array(rows.length * (HEADER_BYTES + dimensions))
  const inverseNorm = new Float32Array(data.buffer, 0, rows.length)
  const errors = new Uint16Array(data.buffer, 4 * rows.length, rows.length)
  const offsets = new Uint8Array(data.buffer, 6 * rows.length, rows.length)
  const values = new Int8Array(data.buffer, HEADER_BYTES * rows.length)
  for (let i = 0; i < rows.length; i++) {
    const { seq, blob } = rows[i]
    offsets[i] = (seq - 1) % BLOCK_ROWS
    const source = new Float32Array(blob.buffer, blob.byteOffset, dimensions)
    let peak = 0
    for (let j = 0; j < dimensions; j++) peak = Math.max(peak, Math.abs(source[j]))
    // As in the exact scorer, zero and non-finite vectors score zero.
    if (!peak || !Number.isFinite(peak)) continue
    const scale = 127 / peak
    const start = i * dimensions
    let squared = 0, sourceSquared = 0, dot = 0
    for (let j = 0; j < dimensions; j++) {
      const code = Math.round(source[j] * scale)
      values[start + j] = code
      squared += code * code
      sourceSquared += source[j] * source[j]
      dot += code * source[j]
    }
    inverseNorm[i] = 1 / Math.sqrt(squared)
    // Squared distance between directions = 2 - 2 cos(x,c). At most 8192 terms
    // accumulated in float64 have relative error < 1e-12 per positive
    // sum. Pad before rounding upward, including near-zero cancellation.
    const cosine = dot / Math.sqrt(sourceSquared * squared)
    const distance = Math.sqrt(Math.max(0, 2 - 2 * cosine))
    errors[i] = Math.ceil((distance + RESIDUAL_MARGIN) * ERROR_SCALE)
  }
  return data
}

/** The original unit vector lies in an angular cap around its code.
 * In the plane spanning the query and code, rotate toward the query
 * through at most that angle. This bounds the best possible original
 * cosine. Clamp the bound exactly as the final scorer clamps scores. */
function upperCosine(estimate: number, errorCode: number): number {
  if (!Number.isFinite(estimate)) return 0
  // Cover roundoff in the float32 inverse norm (< 6e-8 relative) and
  // float64 dot products, including cancellation after normalization.
  const cosine = Math.max(-1, estimate + COSINE_MARGIN)
  const error = errorCode / ERROR_SCALE
  const cap = 1 - 0.5 * error * error
  if (cosine >= cap) return 1
  const tangent = Math.sqrt((1 - cosine * cosine) * (1 - cap * cap))
  return Math.max(0, Math.min(1, cosine * cap + tangent + COSINE_MARGIN))
}

interface Candidate { id: number; score: number; base: number }

const HEAP_CAPACITY = 1024
const NEAR_DUPLICATE = 0.99
const DENSE_CAPACITY = 8192
const SHORTLIST_MARGIN = 0.001

/** An unusually crowded query needs an exhaustive pass. */
export class DenseShortlist extends Error {}

function worse(x: Candidate, y: Candidate): boolean {
  return x.score < y.score || (x.score === y.score && (x.base > y.base || (x.base === y.base && x.id > y.id)))
}

interface Query {
  readonly values: Float32Array
  readonly norm: number
  readonly winners: readonly { score: number }[]
}

/** A bounded min-heap avoids shifting a sorted array for every improving
 * candidate. Compute in float64 using the original float32 query. Only the
 * stored document is quantized. */
class Shortlist {
  private readonly heap: Candidate[] = []
  private readonly close: number[] = []
  private seen = 0
  private discarded = -1
  private next = 0
  private expanded = false

  constructor(private readonly query: Query) {}

  score(codes: Int8Array, inverseNorm: Float32Array, errors: Uint16Array, offsets: Uint8Array, start: number, base: number): void {
    const { values: q, norm } = this.query
    const aligned = q.length - q.length % 4
    const heap = this.heap
    this.seen += offsets.length
    for (let i = 0, p = 0; i < offsets.length; i++, p += q.length) {
      let dot = 0
      for (let j = 0; j < aligned; j += 4) {
        dot += codes[p + j] * q[j] + codes[p + j + 1] * q[j + 1]
          + codes[p + j + 2] * q[j + 2] + codes[p + j + 3] * q[j + 3]
      }
      for (let j = aligned; j < q.length; j++) dot += codes[p + j] * q[j]
      const score = inverseNorm[i] ? upperCosine(dot * inverseNorm[i] / norm, errors[i]) : 0
      if (score >= NEAR_DUPLICATE && this.close.length <= DENSE_CAPACITY) this.close.push(start + offsets[i])
      if (heap.length < HEAP_CAPACITY || score >= heap[0].score) this.offer(start + offsets[i], score, base)
      else if (score > this.discarded) this.discarded = score
    }
    // The smallest heap score can only increase and the final cutoff can
    // never exceed 1 - margin. Once the dense band has overflowed under
    // these conditions, collect() is certain to request an exact scan.
    if (this.close.length > DENSE_CAPACITY && heap[0].score >= 1 - SHORTLIST_MARGIN) throw new DenseShortlist()
  }

  private offer(id: number, score: number, base: number): void {
    const heap = this.heap
    let i = heap.length
    if (i < HEAP_CAPACITY) {
      const item = { id, score, base }
      while (i > 0) {
        const parent = (i - 1) >>> 1
        if (!worse(item, heap[parent])) break
        heap[i] = heap[parent]
        i = parent
      }
      heap[i] = item
      return
    }
    const item = heap[0]
    this.discarded = Math.max(this.discarded, item.score)
    if (score === item.score && (base > item.base || (base === item.base && id >= item.id))) return
    item.id = id
    item.score = score
    item.base = base
    i = 0
    while (true) {
      let child = 2 * i + 1
      if (child >= heap.length) break
      if (child + 1 < heap.length && worse(heap[child + 1], heap[child])) child++
      if (!worse(heap[child], item)) break
      heap[i] = heap[child]
      i = child
    }
    heap[i] = item
  }

  collect(ids: Set<number>, k: number): void {
    // The first batch size is a speed heuristic. Completeness is checked
    // separately against the exact kth score after the original BLOBs
    // and any dirty ranges have been evaluated.
    const ordered = this.heap.sort((a, b) => b.score - a.score || a.base - b.base || a.id - b.id)
    const cutoff = (ordered[k - 1]?.score ?? 0) - SHORTLIST_MARGIN
    // A large near-duplicate family can quantize to the same direction.
    // Rescore the entire high-similarity band when it overflows the heap.
    if (this.seen > HEAP_CAPACITY && ordered[HEAP_CAPACITY - 1].score >= cutoff) {
      // Duplicate documents can be far from the query. If their scores
      // spill below the band we retained, a shortlist would be arbitrary.
      if (cutoff < NEAR_DUPLICATE || this.close.length > DENSE_CAPACITY) throw new DenseShortlist()
      this.expanded = true
      for (const id of this.close) ids.add(id)
      return
    }
    const minimum = Math.max(64, 4 * k)
    for (let i = 0; i < ordered.length; i++) {
      if (i >= minimum && ordered[i].score < cutoff) break
      ids.add(ordered[i].id)
      this.next = i + 1
    }
  }

  /** Omitted ties count too: row order is decided by the exact scorer.
   * A new candidate can only raise the kth score. One additional pass
   * over every retained upper bound >= this threshold therefore suffices.
   * If we cannot exclude a discarded item, require a full source scan. */
  extend(ids: Set<number>, k: number): void {
    const threshold = this.query.winners[k - 1]?.score ?? -1
    if (this.expanded) {
      if (this.close.length < this.seen && threshold < NEAR_DUPLICATE) throw new DenseShortlist()
      return
    }
    if (this.discarded >= 0 && this.discarded >= threshold) throw new DenseShortlist()
    for (let i = this.next; i < this.heap.length && this.heap[i].score >= threshold; i++) {
      ids.add(this.heap[i].id)
    }
  }
}

export class QuantizedCandidates {
  private readonly groups = new Map<number, Shortlist[]>()
  total = 0

  constructor(queries: readonly Query[]) {
    for (const query of queries) {
      const { values } = query
      const group = this.groups.get(values.length) ?? []
      group.push(new Shortlist(query))
      this.groups.set(values.length, group)
    }
  }

  accept(block: number, base: number, dimensions: number, size: number, data: Uint8Array): void {
    if (size < 1 || size > BLOCK_ROWS || dimensions < 1 || dimensions > MAX_DIMENSIONS
      || data.byteLength !== size * (HEADER_BYTES + dimensions)) throw new Error('invalid vector page')
    this.total += size
    const group = this.groups.get(dimensions)
    if (!group) return
    const inverseNorm = new Float32Array(data.buffer, data.byteOffset, size)
    const errors = new Uint16Array(data.buffer, data.byteOffset + 4 * size, size)
    const offsets = new Uint8Array(data.buffer, data.byteOffset + 6 * size, size)
    const codes = new Int8Array(data.buffer, data.byteOffset + HEADER_BYTES * size, dimensions * size)
    for (const list of group) list.score(codes, inverseNorm, errors, offsets, 1 + block * BLOCK_ROWS, base)
  }

  collect(k: number, previous?: readonly number[]): number[] {
    const ids = new Set<number>()
    for (const group of this.groups.values()) {
      for (const list of group) {
        if (previous) list.extend(ids, k)
        else list.collect(ids, k)
      }
    }
    if (previous) for (const id of previous) ids.delete(id)
    return [...ids].sort((a, b) => a - b)
  }
}
