import type { DocumentHeader } from './document-header.js'
import type { SearchHit } from './types.js'

type Location = Pick<DocumentHeader, 'baseId' | 'sourcePath' | 'sharePointDriveId' | 'sharePointPath' | 'parentDirectoryId'>

// Only use imported metadata. Never open a path or widen a reader's scope.
function folder(doc?: Location) {
  if (!doc) return
  const path = doc.sharePointPath ?? doc.sourcePath
  if (!path || (doc.sharePointPath && !doc.sharePointDriveId)) return
  const parts = path.split(/[\\/]+/u).filter(Boolean)
  parts.pop()
  if (!parts.length || parts.some(s => s === '.' || s === '..')) return
  return { parts, scope: JSON.stringify([doc.baseId, doc.sharePointDriveId, Boolean(doc.sharePointPath)]) }
}

export function folderAffinity(anchor?: Location, candidate?: Location): number {
  const a = folder(anchor)
  const b = folder(candidate)
  if (!a || !b || a.scope !== b.scope) return 0
  let common = 0
  while (common < a.parts.length && a.parts[common] === b.parts[common]) common++
  const up = a.parts.length - common
  const down = b.parts.length - common
  if (!common || up > 2 || down > 3) return 0
  // Each step up is more ambiguous than descending into a subfolder.
  return 0.4 ** up * 0.8 ** down
}

/** The leading result stays fixed. A neighbor can win a close contest
 * among the remaining hits, never supply evidence by location alone. */
export function preferNeighbors(hits: SearchHit[], get: (id: string) => Location | undefined) {
  const leader = hits[0]
  if (!leader || hits.length < 3 || !leader.lexicalScore) return hits
  // A previous diversity pass can deliberately place a lower score first.
  // Its order takes precedence over a location tie-break.
  if (hits.some((hit, i) => i > 0 && hit.score > hits[i - 1]!.score)) return hits
  const anchor = get(leader.docId)
  if (!anchor || !folder(anchor)) return hits
  // Physical subfolders have distinct parent IDs. Compare import roots,
  // memoizing their ancestors for this small, already-filtered shortlist.
  const roots = new Map<string, string | undefined>()
  const root = (doc: Location): string | undefined => {
    let id = doc.parentDirectoryId
    if (!id || doc.sharePointPath) return ''
    const seen = new Set<string>()
    let result: string | undefined
    while (id && !seen.has(id) && seen.size < 128) {
      if (roots.has(id)) { result = roots.get(id); break }
      seen.add(id)
      const parent = get(id)
      if (!parent || parent.baseId !== doc.baseId) break
      if (!parent.parentDirectoryId) { result = id; break }
      id = parent.parentDirectoryId
    }
    for (const key of seen) roots.set(key, result)
    return result
  }
  const origin = root(anchor)
  if (origin === undefined) return hits
  const rest = hits.slice(1).map(hit => {
    const doc = hit.docId === leader.docId || !hit.lexicalScore ? undefined : get(hit.docId)
    const proximity = doc && origin === root(doc) ? folderAffinity(anchor, doc) : 0
    return { hit, order: hit.score + 0.018 * proximity }
  })
  rest.sort((a, b) => b.order - a.order)
  return [leader, ...rest.map(row => row.hit)]
}
