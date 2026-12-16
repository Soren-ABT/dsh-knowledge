import { createHash } from 'node:crypto'
import { documentHeadersByIds, type DocumentHeader } from './document-header.js'
import type { Store } from './store.js'
import type { KnowledgeBase, KnowledgeDocument, SharePointAclEntry } from './types.js'

// Bind all page, OCR and text windows to one publication. Legacy uploads may
// lack a processing revision, and multiple replacements can share a timestamp.
export function documentRevision(doc: KnowledgeDocument): string {
  return sha256(JSON.stringify([doc.id, doc.createdAt, doc.updatedAt, doc.rawFilePath, doc.sourceHash,
    doc.processing?.revision, doc.contentHash ?? (doc.rawText === undefined ? null : sha256(doc.rawText))]))
}

// A timestamp identifies a document publication, including the incomplete
// marker. Rechunking identical text replaces chunk IDs even on a frozen clock.
export function nextPublicationTime(previous?: number): number {
  return Math.max(Date.now(), (previous ?? 0) + 1)
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Capture the base policy that authorized the operation. */
export function accessPolicy(base: KnowledgeBase | undefined): string | undefined {
  if (!base) return undefined
  const config = base.config
  return JSON.stringify([base.id, config?.ownerId, config?.shared, config?.smb, config?.sharepoint?.driveId, config?.sharepoint?.target, config?.sharepoint?.reconciliation, config?.sharepoint?.delegated])
}

/** ID reuse is intentional for a new revision of a Graph item. A prior
 * authorization is valid for exactly the same bytes, location and grants. */
export function currentGrantedRows(store: Store, rows: DocumentHeader[], grants: ReadonlySet<string> | undefined, version?: string): DocumentHeader[] {
  const permitted = grants ? rows.filter(doc => grants.has(doc.id)) : rows
  if (version !== undefined && store.headerGeneration?.() === version) return permitted
  const live = new Map(documentHeadersByIds(store, permitted.map(doc => doc.id)).map(doc => [doc.id, doc]))
  return permitted.filter(doc => samePublication(doc, live.get(doc.id)))
}

export function samePublication(before: KnowledgeDocument, after: KnowledgeDocument | undefined): boolean {
  return after !== undefined && before.baseId === after.baseId && before.id === after.id
    && before.createdAt === after.createdAt && before.updatedAt === after.updatedAt
    && before.sourceHash === after.sourceHash && before.contentHash === after.contentHash
    && before.title === after.title && before.fileName === after.fileName && before.mimeType === after.mimeType
    && before.sourceType === after.sourceType && before.parentDirectoryId === after.parentDirectoryId && before.relocatingSource === after.relocatingSource && before.directoryIdentity === after.directoryIdentity
    && (before.relocationRoots === after.relocationRoots || JSON.stringify(before.relocationRoots) === JSON.stringify(after.relocationRoots))
    && before.sourcePath === after.sourcePath && before.rawFilePath === after.rawFilePath && before.externalOriginal === after.externalOriginal && before.sharePointPath === after.sharePointPath
    && before.sharePointWithheld === after.sharePointWithheld && before.sharePointReconciliation === after.sharePointReconciliation
    && before.sharePointETag === after.sharePointETag
    && before.sharePointDriveId === after.sharePointDriveId && before.sharePointItemId === after.sharePointItemId
    && before.processing?.revision === after.processing?.revision && sameAcl(before.acl, after.acl)
}

export function sameAcl(
  left: readonly SharePointAclEntry[] | undefined,
  right: readonly SharePointAclEntry[] | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined || left.length !== right.length) return false
  if (left.every((entry, index) => {
    const other = right[index]!
    return entry.kind === other.kind
      && entry.principal === other.principal
      && entry.permission === other.permission
  })) return true
  // Graph may page the same grants in a different order. Count whole
  // entries to preserve permission changes and duplicate multiplicity.
  const key = (entry: SharePointAclEntry) => JSON.stringify([entry.kind, entry.principal, entry.permission])
  const counts = new Map<string, number>()
  for (const grant of left) {
    const id = key(grant)
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  for (const grant of right) {
    const id = key(grant)
    const remaining = counts.get(id)
    if (!remaining) return false
    counts.set(id, remaining - 1)
  }
  return true
}
