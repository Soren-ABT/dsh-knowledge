import type { DatabaseSync } from 'node:sqlite'
import { releaseVectorBuffer, VectorScores } from './vector-score.js'

// The wasm kernel never reads an untrusted module. The checked-in bytes come
// from native/compact-vector.wat. No compiler, file, network or native addon
// is needed at run time. See scripts/verify-compact-kernel.mjs.
const SIMD = 'AGFzbQEAAAABBwFgA39/fwACEQEDZW52Bm1lbW9yeQIBAYAgAwIBAAcIAQRkb3RzAAAK3wEB3AECA38Ce0GAgAEhAwNAIAAhBCAAIAFqIQBBACEF/QwAAAAAAAAAAAAAAAAAAAAAIQYgBiEHA0AgBiAE/QEDACAF/QAEAP26Af2uASEGIAcgBP0BAwggBf0ABBD9ugH9rgEhByAGIAT9AQMQIAX9AAQg/boB/a4BIQYgByAE/QEDGCAF/QAEMP26Af2uASEHIARBIGohBCAFQcAAaiEFIAQgAEkNAAsgBiAH/a4BIQYgAyAG/RsAIAb9GwFqIAb9GwIgBv0bA2pqNgIAIANBBGohAyACQQFrIgINAAsL'
const PAGE = 65536
const ROWS = 2048
const META_BYTES = ROWS * (8 + 1 + 4 + 4 + 4) + 512
const MAX_REFINEMENTS = 8192
const ROUND_OFF = 0.00001
let moduleCache: WebAssembly.Module | null | undefined

export function compactKernel() {
  if (moduleCache === undefined) {
    moduleCache = null
    try { moduleCache = new WebAssembly.Module(Uint8Array.from(Buffer.from(SIMD,'base64'))) } catch { /* no SIMD */ }
  }
  return moduleCache
}

type Dot = (start: number, stride: number, rows: number) => void
type Reserve = (bytes: number) => boolean

class Block {
  readonly ids = new Float64Array(ROWS)
  readonly bases = new Uint8Array(ROWS)
  readonly inverse = new Float32Array(ROWS)
  readonly residual = new Float32Array(ROWS)
  readonly estimate = new Float32Array(ROWS)
  length = 0
  constructor(readonly offset: number) {}
}

/** Directional quantization. Returns the inverse code norm and a conservative
 * distance between the original and approximated unit vectors. At most 8192
 * products of float32 values are accumulated in binary64. The three sums
 * have nonnegative terms. Roundoff in 2 - 2*cos near 1 is below 1e-11.
 * Padding by 1e-5 after the square root also covers storage as float32. */
function encode(src: Float32Array, from: number, size: number, dest: Int8Array | Int16Array,
  to: number, peakCode: number, output: Float64Array) {
  let peak = 0
  for (let j = 0; j < size; j++) peak = Math.max(peak, Math.abs(src[from + j]))
  if (!(peak > 0 && Number.isFinite(peak))) {
    output[0] = output[1] = 0
    return
  }
  const scale = peakCode / peak
  let squared = 0, norm = 0, dot = 0
  for (let j = 0; j < size; j++) {
    const value = src[from + j]
    // The signed range is [-32767,32767]. Shift into a positive range
    // to round once without a branch on every coordinate. The actual
    // stored code, including a possible half-way tie, sets the residual.
    const code = ((value * scale + 32768.5) | 0) - 32768
    dest[to + j] = code
    squared += code * code
    norm += value * value
    dot += code * value
  }
  output[0] = 1 / Math.sqrt(squared)
  output[1] = Math.sqrt(Math.max(0, 2 - 2 * dot / Math.sqrt(squared * norm))) + ROUND_OFF
}

/** Keep the k best *lower* bounds. Scores discarded by this heap are still
 * eligible for exact scoring when their upper bound reaches the cutoff. */
function push(heap: Float64Array, lower: number) {
  let i = 0
  while (2 * i + 1 < heap.length) {
    let j = 2 * i + 1
    if (j + 1 < heap.length && heap[j + 1] < heap[j]) j++
    if (heap[j] >= lower) break
    heap[i] = heap[j]
    i = j
  }
  heap[i] = lower
}

/** Snapshot-local filter for exact search. Only codes and row metadata
 * are retained. All potentially winning rows are reloaded from SQLite
 * under the same savepoint and scored by the original binary64 scorer. */
export class CompactMatrix {
  ready = false
  full = false
  total = 0
  bytes = 0
  rescored = 0
  private memory?: WebAssembly.Memory
  private dots?: Dot
  private blocks: Block[] = []
  private readonly stride: number
  private readonly scratch = new Float64Array(2)

  constructor(readonly key: string, readonly dimensions: number, private readonly reserve: Reserve,
    private readonly relinquish: (bytes: number) => void) {
    this.stride = Math.ceil(dimensions / 32) * 32
  }

  private allocate(bytes: number) {
    if (!this.reserve(bytes)) {
      this.full = true
      this.release()
      return false
    }
    this.bytes += bytes
    return true
  }

  private nextBlock(): Block | undefined {
    const bytes = ROWS * this.stride
    if (!this.allocate(bytes + META_BYTES + (this.memory ? 0 : PAGE))) return
    if (!this.memory) {
      const module = compactKernel()
      if (!module) throw new Error('compact scoring unavailable')
      this.memory = new WebAssembly.Memory({ initial: 1, maximum: 4096 })
      this.dots = new WebAssembly.Instance(module, { env: { memory: this.memory } }).exports.dots as Dot
    }
    const offset = this.memory.grow(bytes / PAGE) * PAGE
    const block = new Block(offset)
    this.blocks.push(block)
    return block
  }

  append(ids: readonly number[], blob: Uint8Array, base: number) {
    if (this.full || !ids.length) return
    const input = new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4)
    if (input.length !== ids.length * this.dimensions || base < 0 || base > 255) throw new Error('invalid compact batch')
    let block = this.blocks.at(-1)
    let buffer = this.memory && new Int8Array(this.memory.buffer)
    for (let i = 0; i < ids.length; i++) {
      if (!block || block.length === ROWS) {
        block = this.nextBlock()
        if (!block) return
        buffer = new Int8Array(this.memory!.buffer)
      }
      if (!Number.isSafeInteger(ids[i])) throw new Error('unsafe vector row')
      const row = block.length++
      block.ids[row] = ids[i]
      block.bases[row] = base
      encode(input, i * this.dimensions, this.dimensions, buffer!, block.offset + row * this.stride, 127, this.scratch)
      block.inverse[row] = this.scratch[0]
      block.residual[row] = this.scratch[1]
    }
  }

  *search(scores: VectorScores, db: DatabaseSync): Generator<void, boolean> {
    this.rescored = 0
    if (!this.blocks.length || !scores.limit) {
      scores.total = this.total
      return true
    }
    if (!this.memory || !this.dots || !(scores.limit > 0 && scores.limit <= 256)) return false
    const queryCodes = new Int16Array(this.memory.buffer, 0, this.stride)
    const dots = new Int32Array(this.memory.buffer, 16384, ROWS)
    const lookup = db.prepare('SELECT embedding FROM chunk WHERE rowid = ?')
    // Guarantee no overflow, including intermediate SIMD partial sums.
    const max = Math.min(32767, Math.floor(2147483647 / (127 * this.dimensions)))
    for (const query of scores.queries) {
      queryCodes.fill(0)
      encode(query.values, 0, this.dimensions, queryCodes, 0, max, this.scratch)
      const inverse = this.scratch[0]
      const residual = this.scratch[1]
      const heap = new Float64Array(scores.limit)
      if (inverse) {
        // For unit vectors a,b with code directions u,v,
        // |a.b-u.v| <= |(a-u).b| + |u.(b-v)| <= ||a-u|| + ||b-v||.
        // Cover rounded inverse norms and rounded stored estimates too.
        for (const b of this.blocks) {
          this.dots(b.offset, this.stride, b.length)
          for (let i = 0; i < b.length; i++) {
            const estimate = dots[i] * inverse * b.inverse[i]
            b.estimate[i] = estimate
            const lower = estimate - b.residual[i] - residual - ROUND_OFF
            if (lower > heap[0]) push(heap, lower)
          }
          yield
        }
      }
      const exact = new VectorScores([query.values], scores.limit)
      const result = exact.queries[0]
      let checked = 0
      for (const b of this.blocks) {
        for (let i = 0; i < b.length; i++) {
          const upper = inverse && b.inverse[i] ? b.estimate[i] + b.residual[i] + residual + ROUND_OFF : 0
          // Strict inequality protects exact ties, including clamped zeroes.
          const cutoff = result.winners.length === scores.limit ? Math.max(heap[0],result.winners.at(-1)!.score) : heap[0]
          if (cutoff > 0 && upper < cutoff) continue
          if (upper <= 0) {
            result.offer(b.ids[i], b.bases[i], 0, 1)
            continue
          }
          if (++checked > MAX_REFINEMENTS) return false
          const blob = lookup.get(b.ids[i])?.embedding
          if (!(blob instanceof Uint8Array) || blob.byteLength !== this.dimensions * 4) return false
          exact.accept(b.ids[i], blob, b.bases[i])
          releaseVectorBuffer(blob)
          if (checked % 32 === 0) yield
        }
        yield
      }
      this.rescored += checked
      query.winners.push(...result.winners)
    }
    scores.total = this.total
    return true
  }

  release() {
    this.blocks = []
    this.memory = undefined
    this.dots = undefined
    this.relinquish(this.bytes)
    this.bytes = 0
  }
}
