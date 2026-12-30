import { createHash } from 'node:crypto'
import { ConflictError, DirectorySourceError, InvalidRequestError } from './service-errors.js'
import type { Store } from './store.js'
import type { DeleteImpact, KnowledgeDocument } from './types.js'

export interface DeleteOptions {
  recursive?: boolean
  revisions?: Readonly<Record<string, string>>
}

export interface DeletePlan {
  impacts: DeleteImpact[]
  children: Map<string, string[]>
}

/** Plan deletion impacts using the store's indexed DocumentCatalog rather than
 * copying or scanning the entire corpus. Non-directory selections are O(depth);
 * directory selections traverse only their own descendants. */
export function planDeletion(store: Store, ids: readonly string[]): DeletePlan {
  if (!ids.length) throw new InvalidRequestError('no documents selected')
  const seenIds = new Set<string>()
  const selected: KnowledgeDocument[] = []
  for (const id of ids) {
    if (seenIds.has(id)) continue
    seenIds.add(id)
    const doc = store.getDocument(id)
    if (doc !== undefined) selected.push(doc)
  }
  const roots = new Set(selected.map(row => row.id))
  const children = new Map<string, string[]>()

  // Drop selected descendants already covered by a selected ancestor and
  // reject cyclic directory hierarchies in O(depth) per selected item.
  for (const row of selected) {
    let parent = row.parentDirectoryId
    const seen = new Set([row.id])
    while (parent !== undefined) {
      if (seen.has(parent)) throw new ConflictError('cyclic directory hierarchy')
      seen.add(parent)
      const folder = store.catalog.getDocument(row.baseId, parent) ?? store.getDocument(parent)
      if (folder?.sourceType !== 'directory' || folder.baseId !== row.baseId) break
      if (roots.has(parent)) roots.delete(row.id)
      parent = folder.parentDirectoryId
    }
  }

  const impacts: DeleteImpact[] = selected.filter(row => roots.has(row.id)).map(root => {
    let directories = 0, files = 0, chunks = 0
    const snapshots = new Set<string>()
    const hash = createHash('sha256')
    const visited = new Set<string>()
    const stack: KnowledgeDocument[] = [root]
    while (stack.length > 0) {
      const row = stack.pop()!
      if (visited.has(row.id)) throw new ConflictError('cyclic directory hierarchy')
      visited.add(row.id)
      if (row.sourceType === 'directory') directories++
      else files++
      chunks += row.chunkCount
      if (row.rawFilePath !== undefined) snapshots.add(row.rawFilePath)
      hash.update(JSON.stringify([
        row.baseId, row.id, row.parentDirectoryId, row.title, row.sourceType,
        row.createdAt, row.updatedAt, row.sourcePath, row.sourceHash, row.contentHash,
        row.rawFilePath, row.chunkCount,
      ]))
      if (row.sourceType === 'directory') {
        const direct = store.catalog.childrenOf(row.baseId, row.id)
          .filter(child => child.baseId === row.baseId)
        if (direct.length > 0) {
          const sorted = [...direct].sort((a, b) => a.id.localeCompare(b.id))
          children.set(row.id, sorted.map(child => child.id))
          for (const child of sorted) stack.push(child)
        }
      }
    }
    return {
      documentId: root.id,
      baseId: root.baseId,
      directories,
      files,
      chunks,
      rawSnapshots: snapshots.size,
      requiresRecursive: directories + files > 1,
      revision: hash.digest('hex'),
    }
  })
  return { impacts, children }
}

export function checkDeletion(impacts: readonly DeleteImpact[], options: DeleteOptions): void {
  const revisions = options.revisions
  if (revisions && (Object.keys(revisions).length !== impacts.length ||
      impacts.some(item => revisions[item.documentId] !== item.revision))) {
    throw new ConflictError('The selection changed. Preview the current contents and confirm deletion again.')
  }
  if (!options.recursive && impacts.some(item => item.requiresRecursive)) {
    throw new DirectorySourceError('recursive_confirmation_required',
      'deleting a non-empty directory requires explicit recursive confirmation', { impacts })
  }
}
