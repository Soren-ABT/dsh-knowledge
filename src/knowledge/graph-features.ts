import type { Reading } from './graph-inference.js'

export type Similarity = { denseRank: number; cosine?: number }
export type SourceEvidence = Similarity & {
  id: string
  graphRank: number
  graph?: number
  direct: number
  conditioned: number
  reading: Reading
  initial: number
  raw: number
  discovered: number
  best?: Reading
}
export type Continuation = Similarity & {
  reading: Reading
  position: number
  info: number[]
  raw: number
}
export type SearchRoute = {
  parent: SourceEvidence
  strength: number
  maxCosine: number
  term: number[]
  targets: Map<string, Continuation>
}

/** Scores have different scales for each path. Account for the strongest
 * competing destinations reached from the very same passage. */
function incoming(routes: readonly SearchRoute[], lead: string) {
  const byPage = new Map<string, number[][]>()
  for (const [hop, route] of routes.entries()) {
    const { parent, strength, term, maxCosine, targets } = route
    const order = Array.from(targets).sort((a, b) => b[1].raw - a[1].raw)
    const next = order[Math.min(1, order.length - 1)]?.[1].raw
    for (const [rank, [id, edge]] of order.entries()) {
      const { reading, raw, position, info, cosine, denseRank } = edge
      const row = [
        raw,
        reading.relevance,
        reading.bridge,
        reading.final,
        reading.final - reading.bridge,
        reading.span?.margin ?? -14,
        strength,
        parent.reading.bridge,
        parent.reading.relevance,
        parent.direct,
        parent.raw,
        parent.reading.span?.margin ?? -14,
        hop,
        Number(position >= 0),
        position,
        ...info,
        term.length,
        Number(parent.id === lead),
        cosine ?? -1,
        denseRank,
        maxCosine,
        (cosine ?? -1) - maxCosine,
        rank,
        raw - order[0][1].raw,
        raw - next,
        parent.initial,
        parent.graph ?? -10,
        parent.cosine ?? -1,
        reading.span?.term.length ?? 0,
        Number(denseRank >= 0 && position >= 0),
      ]
      const prior = byPage.get(id)
      if (prior) prior.push(row)
      else byPage.set(id, [row])
    }
  }
  return byPage
}

function describe(
  evidence: SourceEvidence,
  hits: number[][],
  lead: string,
  length: number,
  routes: readonly SearchRoute[],
) {
  const { graphRank, direct, conditioned, reading, initial, id, raw, denseRank } = evidence
  const graph = evidence.graph ?? -10
  const cosine = evidence.cosine ?? -1
  hits.sort((a, b) => b[0] - a[0])
  const top = hits[0] ?? Array<number>(35).fill(-10)
  const next = hits[1]
  const span = reading.span?.margin ?? -14
  const relevance = reading.relevance
  const outgoing = routes.findIndex((r) => r.parent === evidence)
  const bestChild =
    outgoing < 0 ? -10 : Math.max(-10, ...Array.from(routes[outgoing].targets.values(), (v) => v.raw))
  return [
    graph,
    graphRank,
    Number(graphRank >= 0),
    direct,
    conditioned,
    conditioned - direct,
    relevance,
    reading.bridge,
    reading.final,
    reading.bridge - reading.final,
    span,
    initial,
    Number(id === lead),
    hits.length,
    length,
    routes.length,
    raw,
    0.33 * graph + 0.18 * direct + 0.2 * conditioned + 0.29 * relevance,
    0.17 * graph + 0.1 * direct + 0.14 * conditioned + 0.59 * relevance,
    relevance + 0.045 * span,
    cosine,
    denseRank,
    evidence.discovered,
    reading.span?.term.length ?? 0,
    outgoing,
    bestChild,
    top[1] - relevance,
    top[0] - initial,
    top[23] - cosine,
    next?.[0] ?? -10,
    next?.[1] ?? -10,
    next?.[23] ?? -1,
    Math.max(-1, ...hits.map((v) => v[23])),
    Math.max(-14, ...hits.map((v) => v[5])),
    Math.max(-14, ...hits.map((v) => v[1])),
    Math.max(-14, ...hits.map((v) => v[3])),
    ...top,
  ].map(Math.fround)
}

/** All inputs are available at inference. Corpus names, source IDs,
 * labels, required hop count and answer strings never enter the trees. */
export function graphFeatures(
  pages: readonly SourceEvidence[],
  routes: readonly SearchRoute[],
  lead: string,
  length: number,
) {
  const arrivals = incoming(routes, lead)
  const data = pages.map((p) => describe(p, arrivals.get(p.id) ?? [], lead, length, routes))
  const indices = data.map((_, i) => i)
  for (const j of [0, 3, 4, 6, 7, 8, 10, 11, 16, 17, 18, 19, 20, 25, 29, 32, 34, 36, 37, 41, 59]) {
    const order = indices.slice().sort((a, b) => data[b][j] - data[a][j])
    const at = (pos: number) => data[order[Math.min(pos, order.length - 1)]][j]
    const first = at(0),
      second = at(1),
      third = at(2),
      fifth = at(4)
    for (const [rank, k] of order.entries()) {
      const row = data[k]
      row.push(row[j] - second, row[j] - first, rank, first, second, third, fifth)
    }
  }
  return data
}
