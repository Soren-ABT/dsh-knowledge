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
