import { sourceFeatures } from './source-features.js'
import type { Neighborhood } from './source-neighbors.js'
import { treeMargin } from './tree-model.js'
import trees from './source-model.json' with { type: 'json' }
import agreementTrees from './agreement-model.json' with { type: 'json' }
import { agreement, PASSAGE_LIMIT } from './source-agreement.js'

/** This monotonically transformed margin is for ordering only. */
export function rankedSources(graph: Neighborhood, query: string) {
  const features = sourceFeatures(graph)
  const first = features
    .map((x, i) => {
      const raw = treeMargin(trees, x)
      return { i, raw }
    })
    .sort((a, b) => b.raw - a.raw)
    .slice(0, PASSAGE_LIMIT)
  if (first.length < 2) return []
  const extra = agreement(
    query,
    first.map((r) => ({ ...graph.nodes[r.i].doc, raw: r.raw })),
  )
  return first
    .map(({ i }, j) => {
      const raw = treeMargin(agreementTrees, features[i].concat(extra[j]))
      return { i, raw, score: 1 / (1 + Math.exp(-raw)) }
    })
    .sort((a, b) => b.raw - a.raw)
}
