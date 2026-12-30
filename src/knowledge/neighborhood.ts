/** Features computed strictly inside one retrieval request. Candidate IDs
 * join the two lists but never enter the model. No vocabulary, model name,
 * base name, corpus position, or cross-query state is an input. */
type Vector = ArrayLike<number>
type Candidate = { readonly text: string; readonly context?: string; readonly embedding?: Vector }
type Lane = readonly { readonly id: string; readonly score: number }[]
interface Neighbor {
  dr: number
  lr: number
  sim: number
  lex: number
  embedding: Vector
  norm: number
  dv: number
  lv: number
}

export const NEIGHBOR_DEPTH = 40

function usable(lane: Lane, minimum: number) {
  if (lane.length < minimum) return false
  const seen = new Set<string>()
  let last = 1
  for (const { id, score } of lane) {
    if (seen.has(id) || !Number.isFinite(score) || score < 0 || score > last) return false
    last = score
    seen.add(id)
  }
  return true
}

function magnitude(a: Vector) {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * a[i]
  return Math.sqrt(sum)
}

function dot(a: Vector, b: Vector) {
  let product = 0
  for (let i = 0; i < a.length; i++) product += a[i] * b[i]
  return product
}

function tokens(input: string) {
  return input.toLowerCase().normalize('NFKC')
    .match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}]+|[\p{N}]+/gu) ?? []
}

function profile(lane: Lane) {
  const rank = new Map(lane.map(({ id }, i) => [id, i]))
  const top = lane[0].score
  const floor = lane[lane.length - 1].score
  const span = Math.max(0.025, top - floor)
  return { rank, floor, span, top, gap: (top - (lane[1]?.score ?? top)) / span }
}

interface Neighborhood {
  readonly ids: string[]
  readonly rows: number[][]
}

/** Validate the two lane prefixes once. The nested encoder needs only the
 * geometry, so it skips term frequency, extra anchors and the tree model. */
export function geometry(
  query: string, vector: Vector, dense: Lane, sparse: Lane, byId: ReadonlyMap<string, Candidate>,
  minimumSparse: 1 | 10 = 10,
) {
  if (!vector.length || vector.length > 4096) return
  dense = dense.slice(0, NEIGHBOR_DEPTH)
  sparse = sparse.slice(0, NEIGHBOR_DEPTH)
  if (!usable(dense, NEIGHBOR_DEPTH) || !usable(sparse, minimumSparse)) return
  const d = profile(dense), s = profile(sparse)
  if (d.top - d.floor < 1e-5) return
  const qnorm = magnitude(vector)
  if (!Number.isFinite(qnorm) || qnorm < 1e-8) return
  const ids = Array.from(new Set([...d.rank.keys(), ...s.rank.keys()]))
  const terms = tokens(query.slice(0, 512)).slice(0, 64)
  if (!terms.length) return
  const docs: Neighbor[] = []
  for (const id of ids) {
    const chunk = byId.get(id)
    const embedding = chunk?.embedding
    if (!chunk || !embedding || embedding.length !== vector.length) return
    const norm = magnitude(embedding)
    if (!Number.isFinite(norm) || norm < 1e-8) return
    const dr = d.rank.get(id) ?? NEIGHBOR_DEPTH
    const lr = s.rank.get(id) ?? NEIGHBOR_DEPTH
    const raw = dot(vector, embedding) / (qnorm * norm)
    const sim = dr < dense.length ? dense[dr].score : Math.max(0, raw)
    // A mismatched index, non-normalized custom lane or stale row cannot
    // be meaningfully compared to a freshly computed cosine.
    if (!Number.isFinite(raw) || Math.abs(Math.max(0, raw) - sim) > 0.002) return
    const lex = sparse[lr]?.score ?? 0
    docs.push({ dr, lr, sim, lex, embedding, norm,
      dv: (sim - d.floor) / d.span, lv: Math.max(0, (lex - s.floor) / s.span) })
  }

  // Query-local pseudo feedback. Average unit vectors, not magnitudes.
  // Keep the raw query and both native lane scores intact. Averaging first
  // avoids materialising the full pairwise similarity matrix.
  const centroid = (weight: (row: Neighbor) => number) => {
    const center = new Float64Array(vector.length)
    let sum = 0
    for (const row of docs) {
      const w = weight(row)
      if (w === 0) continue
      sum += w
      const factor = w / row.norm
      for (let j = 0; j < center.length; j++) center[j] += factor * row.embedding[j]
    }
    if (sum > 0) for (let j = 0; j < center.length; j++) center[j] /= sum
    return center
  }
  return { ids, docs, d, s, terms, centroid }
}

export function lexicalFeedback({ docs, centroid }: NonNullable<ReturnType<typeof geometry>>) {
  const center = centroid(x => Number(x.lr < 3))
  return docs.map(x => dot(x.embedding, center) / x.norm)
}

/** Quantify a candidate's similarity to the less specific part of this query's own neighborhood. */
export function backgroundSimilarity({ docs, centroid }: NonNullable<ReturnType<typeof geometry>>) {
  const background = centroid(x => Number(x.dr >= 15 && x.dr < NEIGHBOR_DEPTH))
  return docs.map(x => dot(x.embedding, background) / x.norm)
}

/** Bound both text and vector work. Fall back atomically if a newly
 * indexed lexical winner lacks a compatible embedding. */
export function neighborhood(
  query: string, vector: Vector, dense: Lane, sparse: Lane, byId: ReadonlyMap<string, Candidate>,
): Neighborhood | undefined {
  const local = geometry(query, vector, dense, sparse, byId)
  if (!local) return
  const { ids, docs, d, s, terms, centroid } = local
  const documentFrequency = new Map(Array.from(new Set(terms), term => [term, 0]))
  let totalLength = 0
  const indexed = ids.map(id => {
    const chunk = byId.get(id)!
    const content = tokens((chunk.context ?? '').slice(0, 512) + '\n' + chunk.text.slice(0, 3072))
    totalLength += content.length
    const freq = new Map<string, number>()
    for (const word of content) {
      if (!documentFrequency.has(word)) continue
      freq.set(word, (freq.get(word) ?? 0) + 1)
    }
    for (const word of freq.keys()) documentFrequency.set(word, documentFrequency.get(word)! + 1)
    return { freq, length: content.length }
  })
  const centers = [
    centroid(x => Number(x.dr < 3)),
    centroid(x => Number(x.lr < 3)),
    centroid(x => Math.exp(5 * (Math.min(x.dv, x.lv) - 1))),
    centroid(x => Number(x.dr >= 15 && x.dr < NEIGHBOR_DEPTH)),
    centroid(x => Number(x.lr >= 15 && x.lr < NEIGHBOR_DEPTH)),
  ]
  const agreement = docs.filter(x => x.dr < 10 && x.lr < 10).length
  const averageLength = Math.max(1, totalLength / docs.length)
  const weights = Array.from(documentFrequency, ([term, df]) =>
    [term, Math.log((docs.length + 1) / (df + 0.5))] as const)
  const mass = weights.reduce((sum, [, w]) => sum + w, 0)
  const feedback: { sim: number; head: number; lexical: number; tail: number; bm25: number }[] = []
  const rows = docs.map(({ dr, lr, sim, lex, dv, lv, norm, embedding }, i) => {
    const { freq, length } = indexed[i]
    const rd = dr < NEIGHBOR_DEPTH ? 6 / (6 + dr) : 0
    const rl = lr < NEIGHBOR_DEPTH ? 6 / (6 + lr) : 0
    const features = [
      sim, dv, lex, lv, dr, lr, rd, rl, rd + rl, Math.min(dr, lr), Math.max(dr, lr),
      Math.min(dv, lv), dv - lv, dv + lv, dv + rl, dv + 0.4 * rl,
      d.floor, d.span, d.top, d.gap, s.gap, s.top, s.span, agreement, d.gap - s.gap,
    ]
    const [head, lexical, consensus, tail, background] = centers.map(v => dot(embedding, v) / norm)
    for (const affinity of [head, lexical, consensus, tail, background]) {
      features.push(affinity, sim - affinity, affinity - tail)
    }
    for (let j = 0; j < 3; j++) {
      const affinity = dot(embedding, docs[j].embedding) / (norm * docs[j].norm)
      features.push(affinity, sim - affinity, affinity - tail)
    }
    features.push(head - lexical, lexical - background, consensus - background)
    let bm25 = 0, covered = 0, matches = 0, frequency = 0, missingNumbers = 0, longest = 0, run = 0
    for (const [word, w] of weights) {
      const count = freq.get(word) ?? 0
      if (!count) continue
      covered += w
      bm25 += w * count * 2.2 / (count + 1.2 * (0.25 + 0.75 * length / averageLength))
    }
    for (const word of terms) {
      const count = freq.get(word) ?? 0
      if (count) {
        matches++
        frequency += Math.log1p(count)
        longest = Math.max(longest, ++run)
      } else {
        run = 0
        if (/^\p{N}/u.test(word)) missingNumbers++
      }
    }
    const coverage = covered / mass
    feedback.push({ sim, head, lexical, tail, bm25 })
    features.push(length, terms.length, coverage, matches / terms.length, frequency / terms.length,
      missingNumbers, longest / terms.length, bm25, coverage * dv, coverage + lv, coverage + dv)
    return features
  })

  // Rank and relative score after local refinement are invariant to an
  // encoder's additive score shift. No second vector scan is necessary.
  const addOrder = (values: number[]) => {
    const order = values.map((_, i) => i).sort((a, b) => values[b] - values[a])
    const best = values[order[0]], span = Math.max(0.01, best - values[order[NEIGHBOR_DEPTH - 1]])
    order.forEach((i, rank) => rows[i].push(rank, (values[i] - best) / span))
  }
  for (const alpha of [0.1, 0.3]) {
    addOrder(feedback.map(row => row.sim + alpha * row.lexical))
    addOrder(feedback.map(row => row.sim + alpha * (row.lexical - row.tail)))
  }
  addOrder(feedback.map(row => row.sim + 0.2 * (row.head - row.tail)))
  addOrder(feedback.map(row => row.bm25))
  return { ids, rows }
}
