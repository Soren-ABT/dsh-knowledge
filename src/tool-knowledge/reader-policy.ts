import type { SearchExecutionOptions } from '../knowledge/index.js'

/**
 * Execution policy for authenticated split-chat reader searches.
 * Reader searches may still use a compatible local reranker, while skipping
 * remote rerankers so tenant-scoped passages are never sent off-host.
 */
export function readerSearchPolicy(reader: unknown): Partial<SearchExecutionOptions> {
  return reader ? { rerank: 'local' } : {}
}
