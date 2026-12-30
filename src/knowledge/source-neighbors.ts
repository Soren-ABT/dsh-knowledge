import { TitleIndex, terms, keySet, overlap, type Term, type Mention, type Source } from './title-index.js'

export type GraphDocument = Source & { text: string }
export type Seed = { docId: string; score: number }
export interface Vertex {
  doc: GraphDocument
  title: Term[]
  body: Term[]
  head: Set<string>
  titleKeys: Set<string>
  bodyKeys: Set<string>
  keys: Set<string>
  primary: number
  score: number
  mentioned?: Mention
  edges: Map<string, Mention>
  expansion: number
  strength: number
}

export const GRAPH_SEEDS = 24
const MAX_STEPS = 3
const MAX_NODES = 120
const tiers = [52, 96, 112, MAX_NODES]

/** Stable top-k without materializing or sorting every posting. On ties
 * keep the order in which the index produced the candidates. */
export function strongestSources(
  scores: ReadonlyMap<string, number>,
  limit: number,
  seen?: ReadonlySet<string>,
  chosen?: ReadonlySet<string>,
) {
  const ids: string[] = []
  const values: number[] = []
  if (limit <= 0) return ids
  for (const [id, score] of scores) {
    if (values.length === limit && score <= values[limit - 1]) continue
    if (seen?.has(id) || chosen?.has(id)) continue
    let left = 0,
      right = values.length
    while (left < right) {
      const mid = (left + right) >>> 1
      if (score > values[mid]) right = mid
      else left = mid + 1
    }
    if (values.length === limit) {
      values.pop()
      ids.pop()
    }
    values.splice(left, 0, score)
    ids.splice(left, 0, id)
  }
  return ids
}

/** Query-local graph. Only title metadata and term postings persist.
 * New candidates must come from live, permitted document anchors. */
export function sourceNeighbors(
  query: string,
  index: TitleIndex,
  seeds: readonly Seed[],
  read: (ids: string[]) => GraphDocument[],
) {
  const q = terms(query.slice(0, 512), 96)
  const keys = keySet(q)
  const mentioned = index.mentions(q)
  const bm = index.content.retrieve(q)
  const byBm = strongestSources(bm, tiers[0])
  const mass = bm.get(byBm[0]) ?? 1
  const relation = new Map<string, number>()
  const primary = new Map(seeds.slice(0, GRAPH_SEEDS).map((d, i) => [d.docId, { i, score: d.score }]))
  const seen = new Set<string>()
  const nodes: Vertex[] = []
  const probe = (ids: string[], depth: number) => {
    const wanted = new Set(ids.filter((id) => !seen.has(id)))
    for (const id of wanted) seen.add(id)
    const candidates = new Map(read([...wanted]).map((d) => [d.id, d]))
    for (const id of wanted) {
      const doc = candidates.get(id)
      if (!doc || !doc.text) continue
      const name = index.titles.get(id)
      const title = name?.terms ?? terms(doc.title.slice(0, 192), 32)
      const titleKeys = name?.keys ?? keySet(title)
      const body = terms(doc.text.slice(0, 3072), 320)
      const bodyKeys = keySet(body)
      const all = new Set([...titleKeys, ...bodyKeys])
      const first = primary.get(id)
      const m = mentioned.get(id)
      const edges = index.references(id, body)
      const strength =
        (m ? 5 + Math.min(5, m.end - m.start) : 0) +
        overlap(keys, titleKeys) +
        overlap(keys, all) +
        (first ? 8 / (1 + first.i) : 0) +
        (6 * (bm.get(id) ?? 0)) / mass
      nodes.push({
        doc,
        title,
        body,
        head: keySet(body.slice(0, 22)),
        titleKeys,
        bodyKeys,
        keys: all,
        primary: first?.i ?? GRAPH_SEEDS,
        score: first?.score ?? 0,
        mentioned: m,
        edges,
        expansion: depth,
        strength,
      })
    }
  }
  const first = new Set(primary.keys())
  const small = index.titles.size <= GRAPH_SEEDS
  const paths = small ? undefined : index.content.paths(keys)
  const extra = small ? [...index.titles.keys()] : index.candidates(q, mentioned, tiers[0])
  for (const id of extra) {
    if (first.size >= 36) break
    first.add(id)
  }
  for (const id of byBm) {
    if (first.size >= tiers[0]) break
    first.add(id)
  }
  probe([...first], 0)
  const sortRoots = () => [...nodes].sort((a, b) => b.strength - a.strength)
  const used = new Set<string>()
  for (let depth = 1; depth <= MAX_STEPS && !small; depth++) {
    const votes = new Map<string, number>()
    for (const node of nodes) {
      for (const [id, m] of node.edges) {
        if (seen.has(id)) continue
        const title = index.titles.get(id)!
        const length = m.end - m.start
        const value =
          node.strength / (1 + node.expansion) +
          Math.min(5, length) +
          2 * overlap(title.keys, keys) +
          Number(m.exact) +
          Number(node.body[m.start].proper) +
          4 / (1 + m.start / 24) -
          Math.log(m.frequency)
        votes.set(id, Math.max(votes.get(id) ?? 0, value + (4 * (bm.get(id) ?? 0)) / mass))
      }
    }
    const roots = sortRoots()
      .filter((v) => !used.has(v.doc.id))
      .slice(0, depth === 1 ? 8 : 3)
    for (const node of roots) {
      used.add(node.doc.id)
      for (const [id, s] of paths!(node, seen)) {
        const affinity = s * (1 + node.strength / 10)
        relation.set(id, Math.max(relation.get(id) ?? 0, affinity))
      }
    }
    const room = tiers[depth] - seen.size
    const candidates = new Set(strongestSources(votes, Math.ceil(room * 0.53)))
    for (const id of strongestSources(relation, room - candidates.size, seen, candidates)) candidates.add(id)
    if (candidates.size === 0) break
    probe([...candidates], depth)
    if (seen.size >= MAX_NODES) break
  }
  return { nodes, q, keys, index, bm, mass, relation }
}
export type Neighborhood = ReturnType<typeof sourceNeighbors>
