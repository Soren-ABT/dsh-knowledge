import type { KnowledgeDocument } from './types.js'

/** Validate and order before creating a destination. The KV iteration order
 * is not a parent-first contract. An orphan or cycle must not become a
 * top-level file (and potentially collide with a sibling). */
export function restoreOrder(documents: readonly KnowledgeDocument[]): KnowledgeDocument[] {
  const children = new Map<string, KnowledgeDocument[]>()
  const ordered: KnowledgeDocument[] = []
  for (const doc of documents) {
    if (doc.parentDirectoryId === undefined) ordered.push(doc)
    else {
      const siblings = children.get(doc.parentDirectoryId) ?? []
      siblings.push(doc)
      children.set(doc.parentDirectoryId, siblings)
    }
  }
  for (const doc of ordered) {
    if (doc.sourceType !== 'directory') continue
    for (const child of children.get(doc.id) ?? []) ordered.push(child)
  }
  if (ordered.length !== documents.length) throw new Error('cannot restore an incomplete or cyclic directory tree')
  return ordered
}
