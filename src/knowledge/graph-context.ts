import type { GraphNetwork, Guard, Reading } from './graph-inference.js'
import type { GraphPassages } from './graph-passages.js'
import type { SourceScore } from './graph-reader.js'
import type { SourceEvidence, Continuation, SearchRoute } from './graph-features.js'

const absent = { denseRank: -1 }
type Neighbors = ReturnType<GraphPassages['nearest']>
type Context = { net: GraphNetwork; bank: GraphPassages; query: number[]; guard: Guard }

async function retrieve({ net, bank, guard }: Context, prefix: number[]) {
  if (!net.embed) throw new Error('Missing contextual retriever')
  const [q] = await net.embed([prefix], 136, guard)
  guard()
  return bank.nearest(q)
}

async function score({ net, bank, query, guard }: Context, ids: string[]) {
  const jobs = ids.map((id) => ({ prefix: query, body: bank.body(id) }))
  const readings = await net.read(jobs, guard)
  guard()
  const direct = await net.score(jobs, guard)
  guard()
  return ids.map((id, j) => ({ id, reading: readings[j], direct: direct[j] }))
}

async function seed(ctx: Context, page: SourceScore[]) {
  const { guard, net, bank, query } = ctx
  const near = await retrieve(ctx, query)
  const graph = new Map(page.map((v, i) => [v.id, { graphRank: i, graph: v.raw }]))
  const additions = Array.from(near.keys())
    .filter((id) => !graph.has(id))
    .slice(0, 14)
  const initialIds = [...graph.keys(), ...additions]
  const jobs = initialIds.map((id) => ({ prefix: query, body: bank.body(id) }))
  const readings = await net.read(jobs, guard)
  guard()
  // First score the full union with the reader. Keep strong candidates
  // from each independent retriever even when the reader is uncertain.
  const prepared = initialIds.map((id, i) => {
    const prior = graph.get(id)?.graph ?? -2.7 - 0.45 * Math.log1p(near.get(id)!.denseRank)
    return { id, i, priority: 0.65 * readings[i].relevance + 0.35 * prior }
  })
  const keep = new Set(
    prepared
      .slice()
      .sort((a, b) => b.priority - a.priority)
      .slice(0, 12)
      .map((x) => x.id),
  )
  const selected = prepared.filter(
    ({ id, i }) => bank.size <= 24 || i < 4 || keep.has(id) || (near.get(id)?.denseRank ?? 100) < 2,
  )
  const direct = await net.score(
    selected.map((x) => jobs[x.i]),
    guard,
  )
  guard()
  const first = selected.map(({ id, i }, j) => ({ id, reading: readings[i], direct: direct[j] }))
  const ids = selected.map((x) => x.id)
  const values = new Map<string, SourceEvidence>()
  let lead = '',
    best = -Infinity
  for (const x of first) {
    const relevant = graph.get(x.id)
    const info = near.get(x.id) ?? absent
    const prior = relevant?.graph ?? -2.7 - 0.45 * Math.log1p(info.denseRank)
    const initial = 0.25 * prior + 0.28 * x.direct + 0.47 * x.reading.relevance
    if (initial > best) {
      best = initial
      lead = x.id
    }
    values.set(x.id, {
      ...x,
      ...info,
      graph: relevant?.graph,
      graphRank: relevant?.graphRank ?? -1,
      initial,
      raw: initial,
      conditioned: x.direct,
      discovered: -1,
    })
  }
  const prefix = [...query, 102, ...bank.body(lead).slice(0, 85)]
  const rest = ids.filter((id) => id !== lead).map((id) => ({ prefix, body: bank.body(id) }))
  const conditioned = await net.score(rest, guard)
  guard()
  let j = 0
  for (const x of values.values()) {
    if (x.id !== lead) x.conditioned = conditioned[j++]
    x.raw = 0.78 * x.initial + 0.22 * x.conditioned
  }
  return { values, near, ids, lead, graph }
}

function choose(values: Map<string, SourceEvidence>, used: Set<string>) {
  let selected: { parent: SourceEvidence; strength: number; term: number[] } | undefined
  for (const v of values.values()) {
    if (used.has(v.id)) continue
    const x = v.best ?? v.reading
    const strength = v.raw + 0.51 * (x.bridge - x.relevance) + 0.035 * Math.min(8, x.span?.margin ?? -9)
    if (!selected || strength > selected.strength) selected = { parent: v, strength, term: x.span?.term ?? [] }
  }
  return selected
}

function weight(
  src: SourceEvidence,
  reading: Reading,
  strength: number,
  position: number,
  overlap: number,
  rank: number,
) {
  const lexical = position < 0 ? -0.95 : 0.09 * Math.min(25, overlap) - 1.3 - 0.3 * Math.log1p(position)
  const semantic = rank < 0 ? -1 : 0.84 - 0.5 * Math.log1p(rank)
  const prior = 0.77 * Math.max(lexical, semantic) + 0.2 * Math.min(lexical, semantic)
  return (
    0.57 * reading.relevance +
    0.18 * src.reading.relevance +
    0.15 * src.direct +
    0.26 * Math.min(0, strength) +
    prior
  )
}

type State = Awaited<ReturnType<typeof seed>>
async function follow(ctx: Context, state: State, used: Set<string>, step: number, small: boolean) {
  const { values, near, ids } = state
  const { query, guard, bank, net } = ctx
  const origin = choose(values, used)
  if (!origin || (step && origin.strength < -5) || (step >= 3 && origin.strength < -0.75)) return
  const { parent, term, strength } = origin
  used.add(parent.id)
  const source = bank.body(parent.id)
  const phrase = term.slice(0, 14)
  const neighbors = await retrieve(ctx, [...query, 102, ...phrase, 102, ...source.slice(0, 70 - phrase.length)])
  const matches = small ? [] : bank.retrieve(query, term, parent.id, 20)
  const links = new Map(
    matches.map((v, position) => [
      v.id,
      { position, info: [v.value, v.coverage, v.named, v.exact, v.inside, v.head] },
    ]),
  )
  const extra = Array.from(neighbors.keys())
    .filter((id) => !used.has(id) && !links.has(id))
    .slice(0, 16)
  const priority = ids
    .slice()
    .sort((a, b) => values.get(b)!.raw - values.get(a)!.raw)
    .slice(0, 8)
  const batch = Array.from(new Set([...links.keys(), ...extra, ...priority])).filter((id) => !used.has(id))
  const hint = term.slice(0, 12)
  const prefix = hint.length
    ? [...query, 102, ...hint, 102, ...source.slice(0, 85 - hint.length)]
    : [...query, 102, ...source.slice(0, 86)]
  const readings = await net.read(
    batch.map((id) => ({ prefix, body: bank.body(id) })),
    guard,
  )
  guard()
  // Avoid two extra independent inferences for weak new links. Existing
  // candidates, including those with negative contextual evidence, stay.
  const priorityScores = batch
    .map((id, i) => {
      const link = links.get(id)
      const dense = neighbors.get(id)
      const lexical = link ? Math.min(25, link.info[0]) * 0.08 - 1 - 0.25 * Math.log1p(link.position) : -0.9
      const semantic = dense?.denseRank !== undefined ? 0.8 - 0.45 * Math.log1p(dense.denseRank) : -1
      const margin = Math.max(-12, Math.min(12, readings[i].span?.margin ?? -12))
      return { id, score: readings[i].relevance + 0.045 * margin + Math.max(lexical, semantic) }
    })
    .sort((a, b) => b.score - a.score)
  const eligible = new Set(priorityScores.filter((r, j) => small || j < 6 || r.score >= -1).map((r) => r.id))
  const added = await score(
    ctx,
    batch.filter((id) => !values.has(id) && eligible.has(id)),
  )
  for (const v of added)
    values.set(v.id, {
      ...v,
      ...(near.get(v.id) ?? absent),
      graphRank: state.graph.get(v.id)?.graphRank ?? -1,
      graph: state.graph.get(v.id)?.graph,
      conditioned: v.direct,
      initial: -12,
      raw: -12,
      discovered: step,
    })
  const targets = new Map<string, Continuation>()
  for (const [i, id] of batch.entries()) {
    const x = values.get(id)
    if (!x) continue
    const { position, info } = links.get(id) ?? { position: -1, info: [0, 0, 0, 0, 0, 0] }
    const similarity = neighbors.get(id) ?? absent
    const reading = readings[i]
    const raw = weight(x, reading, strength, position, info[0], similarity.denseRank)
    targets.set(id, { ...similarity, position, info, reading, raw })
    if (raw > x.raw) {
      x.raw = raw
      x.best = reading
    }
  }
  return { ...origin, maxCosine: neighbors.values().next().value?.cosine ?? -1, targets }
}

/** A source span can initiate a search, never supply the answer itself.
 * Newly retrieved sources must pass independent and contextual scoring. */
export async function traceContext(
  net: GraphNetwork,
  bank: GraphPassages,
  text: string,
  page: SourceScore[],
  guard: Guard,
) {
  if (page.length < 2 || page.length > 32) throw new Error('Invalid graph page')
  const query = net.tokens(text, 60)
  if (!query.length) throw new Error('Empty graph query')
  const ctx = { net, bank, query, guard }
  const state = await seed(ctx, page)
  const small = bank.size <= 24
  const routes: SearchRoute[] = []
  const used = new Set<string>()
  for (let i = 0; i < (small ? 2 : 4); i++) {
    guard()
    const route = await follow(ctx, state, used, i, small)
    if (!route) break
    routes.push(route)
  }
  guard()
  return { pages: Array.from(state.values.values()), routes, lead: state.lead, query, length: query.length }
}
