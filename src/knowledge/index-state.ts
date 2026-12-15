import type { KnowledgeDocument } from './types.js'

/** An explicit false distinguishes a finished empty index from legacy
 *  source-only rows that still need crash recovery. */
export function completedChunkState(chunkCount: number): Pick<KnowledgeDocument, 'chunkCount' | 'incomplete'> {
  return chunkCount === 0 ? { chunkCount, incomplete: false } : { chunkCount }
}

export function hasCompletedEmptyIndex(doc: KnowledgeDocument): boolean {
  return doc.chunkCount === 0 && doc.incomplete === false && doc.rawText !== undefined
    && doc.embeddingError === undefined && doc.errorCode === undefined
}
