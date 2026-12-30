import type { SearchExecutionOptions } from '../knowledge/search.js'

/** Model-facing and reader-facing searches share one execution policy.
 *
 * A signed-in reader's passages may be reranked on the indexer after access
 * checks, but a remote reranker must never be invoked on the reader's behalf.
 * Keeping the policy here prevents ordinary search and Deep Research from
 * drifting to different `rerank`/permission settings.
 */
export function readerSearchPolicy(reader: unknown): Pick<SearchExecutionOptions, 'freshPermissions' | 'rerank'> {
  return reader ? { freshPermissions: true, rerank: 'local-only' } : {}
}
