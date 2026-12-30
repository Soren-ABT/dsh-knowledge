import { createHmac, randomBytes } from 'node:crypto'
import { scoreCrossEncoder, type CrossEncoderModel, type CrossEncoderTokenizer } from './rerank-adapter.js'

const MAX_BATCHES = 64
const MAX_KEY_CHARS = 64 * 1024
const LIFETIME_MS = 30_000

interface ScoredBatch {
  readonly scores: readonly number[]
  readonly expires: number
}

/** One instance per loaded model in the isolated child. Dynamic quantization
 * can couple scores across a padded batch, so preserve every pair, its order
 * and the adapter's batch boundaries. Never store input text or tensors. */
export class LocalRerankScorer {
  private readonly batches = new Map<string, ScoredBatch>()
  private readonly secret?: Buffer
  private expiry?: NodeJS.Timeout
  private disposed = false
  private size = 16

  constructor(
    modelId: string,
    private readonly tokenizer: CrossEncoderTokenizer,
    private readonly model: CrossEncoderModel,
  ) {
    // Custom models may not be deterministic. Keep their original call path.
    if (modelId === 'Xenova/bge-reranker-base') this.secret = randomBytes(32)
  }

  get batchSize(): number { return this.size }

  private clear(): void {
    clearTimeout(this.expiry)
    this.expiry = undefined
    this.batches.clear()
  }

  /** Also discard expired digests when model idle release is disabled.
   * A delayed timer cannot extend reuse: every hit checks its own deadline. */
  private prune(): void {
    if (this.expiry) return
    const now = performance.now()
    let next = Infinity
    for (const [key, batch] of this.batches) {
      if (batch.expires <= now) this.batches.delete(key)
      else next = Math.min(next, batch.expires)
    }
    if (next === Infinity) return
    this.expiry = setTimeout(() => {
      this.expiry = undefined
      this.prune()
    }, Math.ceil(next - now))
    this.expiry.unref()
  }

  dispose(): void {
    this.disposed = true
    this.clear()
    this.secret?.fill(0)
  }

  async score(query: string, texts: readonly string[], operation: 'self_test' | 'rerank'): Promise<number[]> {
    if (this.disposed) throw new Error('local rerank scorer disposed')
    try {
      if (operation === 'self_test') this.clear()
      if (!this.secret || operation === 'self_test' || texts.length > MAX_BATCHES * this.size) {
        const result = await scoreCrossEncoder(this.tokenizer, this.model, query, texts, this.size)
        this.size = result.batchSize
        return result.scores
      }

      const scores: number[] = []
      const pending = new Map<string, ScoredBatch>()
      let size = this.size
      for (let offset = 0; offset < texts.length;) {
        const batch = texts.slice(offset, offset + size)
        offset += batch.length
        const chars = batch.reduce((sum, text) => sum + text.length, query.length)
        const key = chars <= MAX_KEY_CHARS
          ? createHmac('sha256', this.secret).update(JSON.stringify([size, query, batch])).digest('hex')
          : undefined
        const cached = key && this.batches.get(key)
        if (key && cached && cached.expires > performance.now()) {
          this.batches.delete(key)
          this.batches.set(key, cached)
          scores.push(...cached.scores)
          continue
        }
        const result = await scoreCrossEncoder(this.tokenizer, this.model, query, batch, size)
        if (this.disposed) throw new Error('local rerank scorer disposed')
        scores.push(...result.scores)
        if (size !== result.batchSize) {
          // OOM retries split the current batch into exact divisors
          // (16 -> 8 -> 4 -> 1). Continue on those same boundaries.
          size = result.batchSize
          pending.clear()
          this.clear()
        } else if (key && pending.size < MAX_BATCHES) {
          pending.set(key, { scores: result.scores, expires: performance.now() + LIFETIME_MS })
        }
      }
      // Publish only after every logit in the request has passed validation.
      this.size = size
      for (const [key, batch] of pending) {
        this.batches.delete(key)
        if (this.batches.size >= MAX_BATCHES) this.batches.delete(this.batches.keys().next().value!)
        this.batches.set(key, batch)
      }
      this.prune()
      return scores
    } catch (error) {
      this.clear()
      throw error
    }
  }
}
