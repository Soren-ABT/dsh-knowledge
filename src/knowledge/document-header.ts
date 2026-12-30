import type { Store } from './store.js'
import type { KnowledgeDocument } from './types.js'

/** Read-only projection for scans. Fetch the full row before any write. */
export type DocumentHeader = Omit<KnowledgeDocument, 'rawText'> & {
  readonly hasRawText: boolean
  readonly hasNonemptyText: boolean
}

export function documentHeader(doc: KnowledgeDocument): DocumentHeader {
  const { rawText, ...header } = doc
  return { ...header, hasRawText: rawText !== undefined, hasNonemptyText: !!rawText?.trim() }
}

export function documentHeaders(store: Store, baseId?: string): DocumentHeader[] {
  if (store.listDocumentHeaders) return store.listDocumentHeaders(baseId)
  return (baseId === undefined ? store.listDocuments() : store.listDocuments(baseId)).map(documentHeader)
}

export function documentHeaderById(store: Store, id: string): DocumentHeader | undefined {
  if (store.getDocumentHeader) return store.getDocumentHeader(id)
  const doc = store.getDocument(id)
  return doc && documentHeader(doc)
}

export function documentHeadersByIds(store: Store, ids: readonly string[]): DocumentHeader[] {
  const unique = [...new Set(ids)]
  return store.getDocumentHeadersByIds?.(unique) ?? unique.flatMap(id => {
    const row = documentHeaderById(store, id)
    return row ? [row] : []
  })
}
