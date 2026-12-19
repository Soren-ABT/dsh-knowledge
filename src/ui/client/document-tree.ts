/** Build navigation from the visible rows only. An independently readable
 * note can have a parent outside this view. Keep its stored parent for edits. */
export function displayParents(documents: readonly { id: string; parentDirectoryId?: string | null; sourceType: string }[]) {
  const folders = new Set(documents.filter(doc => doc.sourceType === 'directory').map(doc => doc.id))
  const parents = new Map<string, string | null>()
  for (const doc of documents) {
    const parent = doc.parentDirectoryId
    parents.set(doc.id, parent && folders.has(parent) ? parent : null)
  }
  return parents
}

// Readers may not receive the refresh policy. Keep URL records current
// in that case, while letting known unscheduled libraries stay idle.
export function hasScheduledUpdates(documents: readonly { sourceType: string; syncIntervalMinutes?: number }[], urlHours?: number) {
  return documents.some(doc => (doc.syncIntervalMinutes ?? 0) > 0 || (doc.sourceType === 'url' && urlHours !== 0))
}

/** Expand the whole selection in one pass. A flat library of N files needs
 * N parent lookups even when every sibling has been selected. */
export function collectSubtreeIds(
  documents: readonly { id: string; parentDirectoryId?: string | null }[],
  roots: readonly string[],
): Set<string> {
  const children = new Map<string, string[]>()
  for (const document of documents) {
    const parent = document.parentDirectoryId
    if (!parent) continue
    const group = children.get(parent)
    if (group) group.push(document.id)
    else children.set(parent, [document.id])
  }
  // Set iteration visits newly added IDs exactly once, including with
  // overlapping roots, deep directory trees or cyclic legacy metadata.
  const ids = new Set(roots)
  for (const id of ids) {
    const group = children.get(id)
    if (group) for (const child of group) ids.add(child)
  }
  return ids
}

// A confirmed delete sends each UUID twice plus a 64-character revision.
// Leave room under the 2 MiB JSON limit for the envelope and encoding.
export const MAX_BULK_ROOTS = 10_000
