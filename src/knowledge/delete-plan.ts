import { createHash } from 'node:crypto'
import { documentHeaders, documentHeadersByIds, type DocumentHeader } from './document-header.js'
import { ConflictError, DirectorySourceError, InvalidRequestError } from './service-errors.js'
import type { Store } from './store.js'
import type { DeleteImpact } from './types.js'

export interface DeleteOptions {
  recursive?: boolean
  revisions?: Readonly<Record<string, string>>
}

export interface DeletePlan {
  impacts: DeleteImpact[]
  children: Map<string, string[]>
}

// Only a directory needs a base-wide index. Build it once for all selected
// directories in that base, and reuse it during the locked removal.
export function planDeletion(store: Store, ids: readonly string[]): DeletePlan {
  if (!ids.length) throw new InvalidRequestError('no documents selected')
  const selected = documentHeadersByIds(store, ids)
  const roots = new Set(selected.map(row => row.id))
  const bases = new Set(selected.filter(row => row.sourceType === 'directory').map(row => row.baseId))
  const children = new Map<string, string[]>()
  const rows = new Map<string, DocumentHeader>()
  for (const baseId of bases) {
    const headers = documentHeaders(store, baseId)
    for (const row of headers) rows.set(row.id, row)
    for (const child of headers) {
      if (!child.parentDirectoryId) continue
      const parent = rows.get(child.parentDirectoryId)
      if (parent?.sourceType !== 'directory' || parent.baseId !== baseId) continue
      const siblings = children.get(parent.id) ?? []
      siblings.push(child.id)
      children.set(parent.id, siblings)
    }
  }
  // A selected descendant is already covered by its selected ancestor.
  for (const row of selected) {
    let parent = row.parentDirectoryId
    const seen = new Set([row.id])
    while (parent) {
      if (seen.has(parent)) throw new ConflictError('Cyclic directory hierarchy')
      seen.add(parent)
      const folder = rows.get(parent)
      if (folder?.sourceType !== 'directory' || folder.baseId !== row.baseId) break
      if (roots.has(parent)) roots.delete(row.id)
      parent = folder.parentDirectoryId
    }
  }

  const impacts = selected.filter(row => roots.has(row.id)).map(root => {
    let directories = 0, files = 0, chunks = 0
    const snapshots = new Set<string>()
    const hash = createHash('sha256')
    const stack = [root]
    while (stack.length) {
      const row = stack.pop()!
      if (row.sourceType === 'directory') directories++
      else files++
      chunks += row.chunkCount
      if (row.rawFilePath) snapshots.add(row.rawFilePath)
      hash.update(JSON.stringify([row.baseId, row.id, row.parentDirectoryId, row.title, row.sourceType,
        row.createdAt, row.updatedAt, row.sourcePath, row.sourceHash, row.contentHash, row.rawFilePath, row.chunkCount]))
      const nested = children.get(row.id)
      if (nested) for (const id of nested.sort()) stack.push(rows.get(id)!)
    }
    return { documentId: root.id, baseId: root.baseId, directories, files, chunks, rawSnapshots: snapshots.size,
      requiresRecursive: directories + files > 1, revision: hash.digest('hex') }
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
