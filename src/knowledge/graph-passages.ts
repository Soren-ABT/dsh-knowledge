import { setImmediate as yieldTurn } from 'node:timers/promises'
import type { GraphEmbedding, GraphNetwork, Guard, Pieces } from './graph-inference.js'
import { EMBEDDING_BATCH, GraphRows } from './graph-rows.js'
import { currentChunk, currentSource } from './source-library.js'
import type { Store } from './store.js'
import type { TitleIndex } from './title-index.js'

export type PassageMatch = {
  id: string
  value: number
  coverage: number
  named: number
  exact: number
  inside: number
  head: number
}

/** An optional in-memory index aligned with the reader's vocabulary. It
 * lives only as long as the associated catalog snapshot. */
export class GraphPassages {
  private readonly rows: Uint16Array[] = []
  private readonly ids: string[] = []
  private readonly position = new Map<string, number>()
  private readonly postings = new Map<number, number[]>()
  private readonly titleEnd: number[] = []
  private vectors?: Float32Array[]
  get size() {
    return this.ids.length
  }
  add(id: string, body: Pieces) {
    if (this.vectors || this.position.has(id)) throw new Error('Inconsistent passage bank')
    const seq = Uint16Array.from(body)
    const k = this.ids.length
    this.ids.push(id)
    this.rows.push(seq)
    this.position.set(id, k)
    this.titleEnd.push(Math.max(0, seq.indexOf(1012)))
    for (const token of new Set(seq)) {
      if (token < 1013) continue
      const list = this.postings.get(token)
      if (list) list.push(k)
      else this.postings.set(token, [k])
    }
  }
  body(id: string) {
    const where = this.position.get(id)
    if (where === undefined) throw new Error('Passage unavailable')
    return this.rows[where]
  }
  /** Build against the very same token bank and publish only once the
   * entire matrix has been validated. No user vector index is changed. */
  async encode(embed: GraphEmbedding, guard: Guard, reuse?: GraphRows) {
    const packed: Float32Array[] = []
    const ordered = this.rows.map((_, i) => i).sort((a, b) => this.rows[a].length - this.rows[b].length)
    const capacity = EMBEDDING_BATCH * 3
    for (let start = 0; start < ordered.length; start += capacity) {
      guard()
      const batch: number[] = []
      for (let at = start; at < Math.min(ordered.length, start + capacity); at += EMBEDDING_BATCH) {
        const indices = ordered.slice(at, at + EMBEDDING_BATCH)
        const saved = reuse?.lookup(indices)
        if (saved) {
          for (const [i, idx] of indices.entries()) packed[idx] = saved[i]
        } else batch.push(...indices)
      }
      if (!batch.length) continue
      const vec = await embed(
        batch.map((i) => this.rows[i]),
        192,
        guard,
      )
      guard()
      if (vec.length !== batch.length) throw new Error('Incomplete passage embeddings')
      for (const [i, v] of vec.entries()) {
        if (v.length !== 384 || !v.every(Number.isFinite)) throw new Error('Invalid passage embedding')
        packed[batch[i]] = v.slice()
      }
      if (reuse)
        for (let at = 0; at < batch.length; at += EMBEDDING_BATCH)
          reuse.record(batch.slice(at, at + EMBEDDING_BATCH), packed)
    }
    guard()
    if (this.size !== ordered.length) throw new Error('Passage bank changed')
    this.vectors = packed
  }
  nearest(query: Float32Array) {
    const matrix = this.vectors
    if (!matrix || query.length !== 384 || !query.every(Number.isFinite)) throw new Error('Invalid graph query')
    const best: { id: string; cosine: number }[] = []
    for (let i = 0; i < this.ids.length; i++) {
      let dot = 0
      const vector = matrix[i]
      for (let j = 0; j < 384; j++) dot += vector[j] * query[j]
      if (best.length >= 60 && dot <= best[59].cosine) continue
      let k = best.length
      while (k && dot > best[k - 1].cosine) k--
      best.splice(k, 0, { id: this.ids[i], cosine: dot })
      if (best.length > 60) best.pop()
    }
    return new Map(best.map(({ id, cosine }, denseRank) => [id, { cosine, denseRank }]))
  }
  private mass(k: number) {
    const list = this.postings.get(k)
    return list && k !== 1029 ? Math.log1p((this.ids.length + 0.5) / (list.length + 0.5)) : 0
  }
  /** Resolve the reader's proposed entity, then reward question terms
   * which were not covered by its source. */
  retrieve(query: Pieces, span: readonly number[], parent: string, limit: number): PassageMatch[] {
    if (!span.length || span.length > 20) return []
    const cover = new Set(this.body(parent))
    const terms = new Map<number, number>()
    for (const k of span) if (this.mass(k) > 0.85) terms.set(k, this.mass(k))
    if (!terms.size) return []
    let total = 0,
      rarest = -1
    const match = new Map<number, number>()
    for (const [k, w] of terms) {
      total += w
      if (w > (terms.get(rarest) ?? 0)) rarest = k
      const list = this.postings.get(k)!
      if (list.length <= 2400) for (const i of list) match.set(i, (match.get(i) ?? 0) + w)
    }
    const relevant = new Map<number, number>()
    for (const k of query)
      if (!terms.has(k) && this.mass(k) > 1) relevant.set(k, this.mass(k) * (cover.has(k) ? 0.25 : 1))
    const anchor = span.indexOf(rarest)
    const order: PassageMatch[] = []
    for (const [i, hit] of match) {
      const id = this.ids[i]
      if (id === parent || hit < 0.39 * total) continue
      const seq = this.rows[i],
        j = seq.indexOf(rarest)
      const exact = Number(j >= anchor && span.every((k, p) => seq[j - anchor + p] === k))
      let inside = 0,
        head = 0,
        named = 0
      for (const [k, w] of relevant) {
        const loc = seq.indexOf(k)
        if (loc === -1) continue
        inside += w
        if (loc < this.titleEnd[i]) head += w
      }
      for (const [k, w] of terms) {
        const loc = seq.indexOf(k)
        if (loc >= 0 && loc < this.titleEnd[i]) named += w
      }
      named /= total
      const coverage = (hit / total) ** 1.5
      const value =
        coverage * (inside * 1.5 + head * 0.32 + 5.5 + named * 2.5 + 2.5 * exact + 1 / (1 + Math.max(0, j) / 20))
      order.push({ id, value, coverage, named, exact, inside, head })
    }
    return order.sort((a, b) => b.value - a.value).slice(0, limit)
  }
}

const prepared = new WeakMap<TitleIndex, { net: GraphNetwork; bank: GraphPassages }>()
const pending = new WeakMap<TitleIndex, Promise<void>>()

export async function graphPassages(
  store: Store,
  baseId: string,
  index: TitleIndex,
  net: GraphNetwork,
  guard: Guard,
): Promise<GraphPassages> {
  while (pending.has(index)) {
    await pending.get(index)
    guard()
  }
  const cached = prepared.get(index)
  if (cached?.net === net) return cached.bank
  let finish!: () => void
  pending.set(
    index,
    new Promise<void>((resolve) => {
      finish = resolve
    }),
  )
  try {
    const ids = Array.from(index.titles.keys())
    const result = new GraphPassages()
    const reuse = net.embed && store.retrievalLane?.sourceRevision ? new GraphRows(store, baseId, net) : undefined
    for (let i = 0; i < ids.length; i += 96) {
      if (i) await yieldTurn()
      guard()
      const batch = ids.slice(i, i + 96)
      const ranges = batch.map((docId) => ({ docId, fromIdx: 0, toIdx: 0 }))
      const chunks = store.listChunksByIndexRanges(ranges, false)
      const byId = new Map(chunks.map((c) => [c.docId, c]))
      if (batch.length !== byId.size || chunks.length !== batch.length) throw new Error('Passage count changed')
      for (const id of batch) {
        const doc = store.getDocument(id),
          chunk = byId.get(id)
        if (
          !currentSource(doc, baseId) ||
          !chunk ||
          !currentChunk(chunk, doc) ||
          doc.title !== index.titles.get(id)?.original
        )
          throw new Error('Source changed')
        const text = doc.title + ' . ' + chunk.text
        result.add(id, reuse ? reuse.tokens(id, text) : net.tokens(text, 288))
      }
    }
    guard()
    if (net.embed) await result.encode(net.embed, guard, reuse)
    guard()
    reuse?.publish()
    prepared.set(index, { net, bank: result })
    return result
  } finally {
    pending.delete(index)
    finish()
  }
}
