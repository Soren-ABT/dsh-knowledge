import type { GraphNetwork, GraphSpan, Guard, Reading } from './graph-inference.js'
import { focusReading } from './graph-focus.js'
import type { GraphPassages, PassageMatch } from './graph-passages.js'

export type SourceScore = { id: string; raw: number; hint?: GraphSpan }
type Hypothesis = SourceScore & { reader: Reading; direct: number; initial: boolean }

/** Rank individual passages a second time with the leading source as
 * context. Keep page size out of every upstream decision, including
 * which source gets expanded. */
async function initial(
  net: GraphNetwork,
  index: GraphPassages,
  query: number[],
  page: SourceScore[],
  guard: Guard,
) {
  const jobs = page.map(({ id }) => ({ prefix: query, body: index.body(id) }))
  const readings = await net.read(jobs, guard)
  guard()
  const direct = await net.score(jobs, guard)
  guard()
  let lead = 0
  const strength = (i: number) => 0.35 * page[i].raw + 0.65 * direct[i]
  for (let i = 1; i < page.length; i++) if (strength(i) > strength(lead)) lead = i
  const prefix = [...query, 102, ...jobs[lead].body.slice(0, 85)]
  const rest = jobs.filter((_, i) => i !== lead).map(({ body }) => ({ prefix, body }))
  const conditioned = await net.score(rest, guard)
  guard()
  conditioned.splice(lead, 0, direct[lead])
  const result = new Map<string, Hypothesis>()
  for (const [i, { id, raw }] of page.entries()) {
    const reader = readings[i]
    const margin = 0.33 * raw + 0.18 * direct[i] + 0.2 * conditioned[i] + 0.29 * reader.relevance
    result.set(id, { id, direct: direct[i], raw: margin, reader, initial: true })
  }
  return result
}

function propose(
  index: GraphPassages,
  query: number[],
  values: Map<string, Hypothesis>,
  used: Set<string>,
  step: number,
) {
  const stems = Array.from(values.values())
    .filter((x) => x.reader.span && !used.has(x.id))
    .map((x) => ({
      ...x,
      strength: x.raw + 0.48 * (x.reader.bridge - x.reader.relevance) + 0.05 * Math.min(8, x.reader.span!.margin),
    }))
    .sort((a, b) => b.strength - a.strength)
  for (const x of stems.slice(0, 6)) {
    if (step && x.strength < -6) return
    const term = x.reader.span!.term
    const links = index.retrieve(query, term, x.id, 22)
    if (links.length) return { id: x.id, term, strength: x.strength, links }
  }
}
type Route = { link: PassageMatch; position: number; reading: Reading }

/** Predicted text is only a search hint. A newly found passage must be
 * read and scored in context, then looked up again in the live store. */
export async function readGraph(
  net: GraphNetwork,
  index: GraphPassages,
  text: string,
  page: SourceScore[],
  guard: Guard,
): Promise<SourceScore[]> {
  if (page.length < 2 || page.length > 32) throw new Error('Invalid graph page')
  const query = net.tokens(text, 60)
  if (!query.length) throw new Error('Empty local query')
  const values = await initial(net, index, query, page, guard)
  const used = new Set<string>()
  for (let step = 0; step < 3; step++) {
    guard()
    const origin = propose(index, query, values, used, step)
    if (!origin) break
    used.add(origin.id)
    const term = origin.term.slice(0, 12)
    const prefix = [...query, 102, ...term, 102, ...index.body(origin.id).slice(0, 85 - term.length)]
    const matches = origin.links.map((link, position) => ({ link, position })).filter((x) => !used.has(x.link.id))
    const readings = await net.read(
      matches.map((x) => ({ prefix, body: index.body(x.link.id) })),
      guard,
    )
    guard()
    const paths: Route[] = matches.map((x, i) => ({ ...x, reading: readings[i] }))
    const additions = paths.filter((x) => !values.has(x.link.id))
    const scores = await net.score(
      additions.map(({ link }) => ({ prefix: query, body: index.body(link.id) })),
      guard,
    )
    guard()
    let next = 0
    for (const { link, position, reading } of paths) {
      const { id } = link
      const existing = values.get(id)
      const direct = existing?.direct ?? scores[next++]
      const prior = 0.095 * Math.min(link.value, 25) - 1.3 - 0.32 * Math.log1p(position)
      const raw = 0.65 * reading.relevance + 0.25 * direct + 0.3 * Math.min(0, origin.strength) + prior
      if (!existing || raw > existing.raw)
        values.set(id, {
          id,
          raw,
          direct,
          reader: existing?.initial ? existing.reader : reading,
          initial: !!existing?.initial,
        })
    }
  }
  guard()
  return Array.from(values.values())
    .sort((a, b) => b.raw - a.raw)
    .map(({ id, raw, reader }) => ({ id, raw, hint: focusReading(reader) }))
}
