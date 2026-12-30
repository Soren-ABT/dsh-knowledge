import type { GraphNetwork, Guard } from './graph-inference.js'
import type { GraphPassages } from './graph-passages.js'
import type { SourceScore } from './graph-reader.js'
import { traceContext } from './graph-context.js'
import { anchors } from './graph-anchors.js'
import { graphFeatures } from './graph-features.js'
import { focusReading } from './graph-focus.js'
import { treeMargin } from './tree-model.js'
import trees from './graph-model.json' with { type: 'json' }
import smallTrees from './graph-small-model.json' with { type: 'json' }

/** The ordering model operates on the complete set of observed routes.
 * Never let the requested page size change a candidate's features. */
export async function rankContext(
  net: GraphNetwork,
  bank: GraphPassages,
  text: string,
  page: SourceScore[],
  guard: Guard,
): Promise<SourceScore[]> {
  const { pages, routes, lead, query } = await traceContext(net, bank, text, page, guard)
  guard()
  const matrix = graphFeatures(pages, routes, lead, query.length)
  // The small-bank path scores every candidate on every hop. Use its original
  // calibration even when the wider search prunes expensive candidate pairs.
  const model = bank.size <= 24 ? smallTrees : trees
  if (bank.size > 24) {
    const more = anchors(pages, query, (id) => bank.body(id))
    for (const [i, row] of matrix.entries()) row.push(...more[i])
    guard()
  }
  return pages
    .map((p, i) => ({
      id: p.id,
      raw: treeMargin(model, matrix[i]),
      hint: focusReading(p.reading, p.best),
    }))
    .sort((a, b) => b.raw - a.raw)
}
