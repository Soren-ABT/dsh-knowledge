import type { Term } from './title-index.js'
import type { Vertex } from './source-neighbors.js'

/** A compact local projection. All postings are read from the same live
 * snapshot. No text snippets, embeddings or user queries are retained. */
export class ContentIndex {
  private readonly ids: string[] = []
  private readonly length: number[] = []
  private readonly postings = new Map<string, number[]>()
  private total = 0
  private entries = 0
  get withinBudget() {
    // Bound both high-cardinality inputs and frequently repeated keys.
    return this.postings.size <= 320_000 && this.entries <= 1_800_000
  }
  add(id: string, title: Term[], body: Term[]) {
    const values = new Map<string, number>()
    for (let j = 0; j < body.length; j++) {
      const t = body[j]
      if (!t.key) continue
      const prior = values.get(t.key) ?? 0
      values.set(t.key, (prior & ~15) | Math.min(15, (prior & 15) + 1) | (t.proper ? 16 : 0) | (j < 20 ? 32 : 0))
    }
    for (const t of title) if (t.key) values.set(t.key, (values.get(t.key) ?? 0) | 64 | (t.proper ? 16 : 0))
    const n = this.ids.length
    this.ids.push(id)
    this.length.push(body.length)
    this.total += body.length
    this.entries += values.size
    for (const [key, value] of values) {
      let hits = this.postings.get(key)
      if (!hits) this.postings.set(key, (hits = []))
      hits.push(n * 128 + value)
    }
  }
  weight(key: string) {
    return Math.log(1 + (this.ids.length + 0.5) / ((this.postings.get(key)?.length ?? 0) + 0.5))
  }
  df(key: string) {
    return this.postings.get(key)?.length ?? 0
  }

  retrieve(q: Term[]) {
    const scores = new Map<string, number>()
    const keys = new Set(q.map((t) => t.key).filter(Boolean))
    const len = this.ids.length
    const mean = Math.max(1, this.total / Math.max(1, len))
    for (const k of keys) {
      const hits = this.postings.get(k)
      if (!hits || hits.length > 3600) continue
      const idf = this.weight(k)
      for (const item of hits) {
        const i = item >> 7,
          id = this.ids[i]
        const n = (item & 15) + Number(!!(item & 64)) * 2
        const value =
          idf * ((2.3 * n) / (n + 1.3 * (0.58 + (0.42 * this.length[i]) / mean)) + 0.18 * Number(!!(item & 32)))
        scores.set(id, (scores.get(id) ?? 0) + value)
      }
    }
    return scores
  }

  /** Project query words once for all roots. Numeric accumulators are
   * private to this search and are reset only at touched rows. */
  paths(keys: ReadonlySet<string>) {
    const matches = new Map<number, { key: string; weight: number }[]>()
    for (const key of keys) {
      const list = this.postings.get(key)
      if (!list || list.length > 3600) continue
      const idf = this.weight(key)
      for (const item of list) {
        const i = item >> 7
        const ref = { key, weight: idf * (1 + 0.28 * Number(!!(item & 64)) + 0.13 * Number(!!(item & 32))) }
        const current = matches.get(i)
        if (current) current.push(ref)
        else matches.set(i, [ref])
      }
    }
    const shared = new Float64Array(this.ids.length)
    return (root: Vertex, active: ReadonlySet<string>) => this.related(root, keys, active, matches, shared)
  }

  /** Combine unresolved question words with an intermediate entity that
   * occurs in the source but need not occur verbatim in another title. */
  private related(
    root: Vertex,
    keys: ReadonlySet<string>,
    active: ReadonlySet<string>,
    matches: Map<number, { key: string; weight: number }[]>,
    shared: Float64Array,
  ) {
    const hits = new Map<string, number>()
    const rare = new Map<string, number>()
    for (const [i, t] of root.body.entries()) {
      const k = t.key
      if (!k || keys.has(k) || k.length < 2 || this.df(k) < 2 || this.df(k) > 420) continue
      const worth = this.weight(k) * (t.proper ? 1.15 : 0.48) * (1 + 0.34 / (1 + i / 18))
      rare.set(k, Math.max(rare.get(k) ?? 0, worth))
    }
    const entity = [...rare.keys()].sort((a, b) => rare.get(b)! - rare.get(a)!).slice(0, 32)
    const touched: number[] = []
    for (const k of entity) {
      const amount = rare.get(k)!
      for (const item of this.postings.get(k)!) {
        const i = item >> 7
        const contribution = amount * (0.6 + 0.4 * Number(!!(item & 16)) + 0.7 * Number(!!(item & 64)))
        const last = shared[i]
        if (!last) touched.push(i)
        shared[i] = Math.max(last, contribution) + 0.68 * Math.min(last, contribution)
      }
    }
    for (const i of touched) {
      const id = this.ids[i]
      const s = shared[i]
      shared[i] = 0
      if (id === root.doc.id || active.has(id)) continue
      let r = 0
      const queryWords = matches.get(i)
      if (queryWords) for (const ref of queryWords) if (!root.keys.has(ref.key)) r += ref.weight
      hits.set(id, Math.sqrt(s) * (r + 1) + s * 0.9)
    }
    return hits
  }
}
