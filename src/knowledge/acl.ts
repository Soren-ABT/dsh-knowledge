/**
 * Per-user access control for retrieval.
 *
 * Folder/directory bases that declare SMB coordinates are checked live against
 * the file server with the signed-in user's own Kerberos ticket (SMB3, signing
 * and encryption required). File-level verification supports both fast `'open'`
 * mode (`SEC_FILE_READ_DATA` open handle check without hashing the file) and
 * full digest mode (`true` / `'digest'`, SHA-256 over the file bytes).
 * Decisions are cached briefly per user, ticket and probe. Every failure fails
 * closed: a missing ticket, an SMB error or an unmappable path hides the
 * document instead of exposing it.
 *
 * SharePoint/OneDrive bases use the permission snapshot copied from Microsoft
 * Graph at sync time (`document.acl`): a reader matches a user entry by account
 * id or a group entry by one of the reader's group ids. An absent or empty
 * snapshot fails closed for a non-shared graph base.
 *
 * Internal bases (no `smb`/`sharepoint` coordinates) and documents whose bytes
 * were copied into the knowledge store are readable by every authenticated
 * user. A base marked `shared` bypasses both checks entirely.
 * @module dsh-knowledge/knowledge/acl
 */

import { documentHeaderById, type DocumentHeader } from './document-header.js'
import { AuthError } from './auth/service.js'
import { isAbsolute, relative } from 'node:path'
import type { AdBackend, Probe } from './auth/ad.js'
import type { SessionUser } from './auth/session.js'
import type { Store } from './store.js'
import type { AuthMode, KnowledgeBase, KnowledgeDocument } from './types.js'

export const SOURCE_GRANT_MS = 60_000

export interface AclDeps {
  delegatedFile?(user: SessionUser | undefined, row: KnowledgeDocument, signal?: AbortSignal): Promise<boolean>
  store: () => Store
  /** Deployment auth mode; ACL probes only run for `ad`. */
  authMode: () => AuthMode
  ad: () => AdBackend | undefined
  /** Clock injection for cache-expiry tests. */
  now?: () => number
  cacheMs?: number
}

interface CachedDecision {
  readonly allowed: boolean
  readonly until: number
}

/** Resolve the effective SMB probe for one document, or `undefined` when the
 *  document has no share-level identity (internal text/URL/uploaded copy). */
export function probeForDocument(
  store: Store,
  base: KnowledgeBase,
  doc: KnowledgeDocument,
): Probe | 'deny' | undefined {
  const smb = base.config?.smb
  if (smb == null) return undefined
  // Graph-backed documents carry their own permission snapshot; never probe
  // them against the base's (unrelated) SMB share.
  if (base.config?.sharepoint) return undefined
  if (doc.sourceType === 'text' || doc.sourceType === 'url') return undefined
  const sourcePath = doc.sourcePath
  // A file uploaded through the panel keeps an internal copy; it has no
  // share identity and cannot leak the server-side original through search.
  if (sourcePath === undefined || sourcePath === '') return undefined
  const root = smb.localRoot ?? directoryRoot(store, doc)
  if (root === undefined || root === '' || !isAbsolute(root) || !isAbsolute(sourcePath)) return 'deny'
  const rel = relative(root, sourcePath)
  if (rel === '' && doc.sourceType !== 'directory') return 'deny'
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + '/') || rel.startsWith('..' + '\\')) return 'deny'
  const prefix = splitParts(smb.prefix)
  if (prefix === undefined) return 'deny'
  const relativeParts = splitParts(rel.replace(/\\/g, '/'))
  if (relativeParts === undefined) return 'deny'
  const directory = doc.sourceType === 'directory'
  if (!directory && (smb.verifyFiles === true || smb.verifyFiles === 'digest')) {
    const digest = doc.sourceHash ?? doc.processing?.sourceHash
    if (digest === undefined || !/^[a-f0-9]{64}$/.test(digest)) return 'deny'
    return { server: smb.server, share: smb.share, parts: [...prefix, ...relativeParts], directory: false, digest }
  }
  if (!directory && smb.verifyFiles === 'open') {
    // Fast per-file check: open the file handle with SEC_FILE_READ_DATA
    // without streaming and hashing the entire file over SMB on every probe.
    return { server: smb.server, share: smb.share, parts: [...prefix, ...relativeParts], directory: false }
  }
  // Fast default: prove access to the containing folder. Share and folder
  // ACLs still apply; per-file ACLs need `smb.verifyFiles: 'open'` or `true`/`'digest'`.
  const parent = directory ? relativeParts : relativeParts.slice(0, -1)
  return { server: smb.server, share: smb.share, parts: [...prefix, ...parent], directory: true }
}

/** Walk up to the topmost directory container that carries a source path. */
function directoryRoot(store: Store, doc: KnowledgeDocument): string | undefined {
  let current: KnowledgeDocument | undefined = doc
  let top = doc.sourceType === 'directory' && doc.sourcePath !== undefined ? doc.sourcePath : undefined
  const seen = new Set<string>()
  if (doc.relocatingSource) return undefined
  while (current?.parentDirectoryId !== undefined) {
    if (seen.has(current.parentDirectoryId)) return undefined
    seen.add(current.parentDirectoryId)
    const parent = documentHeaderById(store, current.parentDirectoryId)
    // A moved root with no fixed SMB mount cannot yet prove which
    // share-relative path authorized the previously published descendants.
    if (!parent || parent.baseId !== doc.baseId || parent.sourceType !== 'directory' || parent.relocatingSource) return undefined
    if (parent.sourceType === 'directory' && parent.sourcePath !== undefined) top = parent.sourcePath
    current = parent
  }
  return top
}

// An implicit mount depends on ancestor rows outside the child's publication.
// Capture the actual remote object so an unrelated import cannot end a read.
export function inheritedSmbGuard(store: Store, base: KnowledgeBase | undefined, doc: KnowledgeDocument,
  admitted?: Probe): (() => boolean) | undefined {
  if (!base?.config?.smb || base.config.smb.localRoot !== undefined || base.config.shared
    || base.config.sharepoint || !doc.sourcePath || doc.sourceType === 'text' || doc.sourceType === 'url') return undefined
  const initial = admitted ?? probeForDocument(store, base, doc)
  if (!initial || initial === 'deny') return () => false
  const identity = probeDigest(initial)
  return () => {
    const live = documentHeaderById(store, doc.id)
    const current = store.getBase(doc.baseId)
    const probe = live && current && probeForDocument(store, current, live)
    return !!probe && probe !== 'deny' && probeDigest(probe) === identity
  }
}

class DocumentGrants extends Set<string> {
  readonly inherited = new Map<string, () => boolean>()
  override has(id: string): boolean {
    return super.has(id) && (this.inherited.get(id)?.() ?? true)
  }
}

/** Split a share-relative path into safe components. `undefined` = unsafe. */
function splitParts(value: string | undefined): string[] | undefined {
  if (value === undefined || value === '') return []
  const parts = value.replace(/\\/g, '/').split('/').filter(part => part !== '')
  for (const part of parts) {
    if (part === '.' || part === '..' || part.length > 255 || /[\x00-\x1f\x7f]/.test(part) || part.includes(':')) return undefined
  }
  return parts
}

export function graphPublicationPending(base: KnowledgeBase | undefined, doc: KnowledgeDocument): boolean {
  if (doc.sharePointWithheld) return true
  if (doc.sharePointDriveId === undefined && doc.sharePointItemId === undefined) return false
  const bound = base?.config?.sharepoint
  return !bound?.driveId || bound.driveId !== doc.sharePointDriveId || !!bound.reconciliation
}

export class AccessController {
  private readonly cache = new Map<string, CachedDecision>()
  private readonly cacheMs: number

  constructor(private readonly deps: AclDeps) {
    this.cacheMs = deps.cacheMs ?? SOURCE_GRANT_MS
  }

  /** Drop every cached decision (base visibility/SMB coordinates changed). */
  clear(): void {
    this.cache.clear()
  }

  /** True when the base itself is reachable by this principal. */
  async baseVisible(user: SessionUser | undefined, base: KnowledgeBase, signal?: AbortSignal, fresh = false): Promise<boolean> {
    if (this.deps.authMode() !== 'ad') return true
    if (base.config?.shared === true) return true
    // A graph base is visible so the panel can show its sync status; its
    // documents are filtered individually by their Graph permission snapshot.
    if (base.config?.sharepoint) return true
    const smb = base.config?.smb
    if (smb == null) return true
    const parts = splitParts(smb.prefix)
    if (parts === undefined) return false
    const probe: Probe = { server: smb.server, share: smb.share, parts, directory: true }
    const results = await this.check(user, [probe], false, signal, fresh)
    return results[0] === true
  }

  /** Authorize a server-side sync against the actual share object before
   * reading local bytes. Retrieval still verifies the resulting digest. */
  async canImportPath(user: SessionUser, base: KnowledgeBase, relativePath: string, directory: boolean, digest?: string, signal?: AbortSignal, fresh = false): Promise<boolean> {
    return (await this.canImportPaths(user, base, [{ relativePath, directory, digest }], signal, fresh))[0] === true
  }

  async canImportPaths(user: SessionUser, base: KnowledgeBase,
    entries: readonly { relativePath: string; directory: boolean; digest?: string }[], signal?: AbortSignal, fresh = false): Promise<boolean[]> {
    const smb = base.config?.smb
    const result = entries.map(() => false)
    if (!smb || base.config?.shared || base.config?.sharepoint) return result
    const prefix = splitParts(smb.prefix)
    if (!prefix) return result
    const probes: Probe[] = []
    const indexes: number[] = []
    for (const [index, entry] of entries.entries()) {
      const path = splitParts(entry.relativePath)
      if (!path || (!entry.directory && !path.length)) continue
      probes.push({ server: smb.server, share: smb.share, parts: [...prefix, ...path],
        directory: entry.directory, ...(entry.digest ? { digest: entry.digest } : {}) })
      indexes.push(index)
    }
    const decisions = await this.check(user, probes, true, signal, fresh)
    for (const [i, index] of indexes.entries()) result[index] = decisions[i] === true
    return result
  }

  /** Resolve which of `documentIds` the principal may read. Unknown documents
   *  and documents without an SMB identity are resolved individually. */
  async allowed(user: SessionUser | undefined, documentIds: readonly string[]): Promise<Set<string>> {
    const store = this.deps.store()
    const rows = [...new Set(documentIds)].map(id => documentHeaderById(store, id))
    return this.allowedRows(user, rows.filter((doc): doc is DocumentHeader => doc !== undefined))
  }

  /** Only accept rows from an authoritative store snapshot. Reusing them
   * avoids loading every full document again for AD prefiltering. */
  async allowedRows(user: SessionUser | undefined, rows: readonly KnowledgeDocument[], signal?: AbortSignal, fresh = false): Promise<Set<string>> {
    const store = this.deps.store()
    const delegated: KnowledgeDocument[] = []
    rows = rows.filter(row => {
      const base = store.getBase(row.baseId)
      if (graphPublicationPending(base, row)) return false
      if (!base?.config?.sharepoint?.delegated) return true
      delegated.push(row)
      return false
    })
    const delegatedIds = new Set<string>()
    const check = this.deps.delegatedFile
    if (check && delegated.length) {
      const queue = delegated.values()
      await Promise.all(Array.from({ length: Math.min(6, delegated.length) }, async () => {
        for (const row of queue) {
          signal?.throwIfAborted()
          if (await check(user, row, signal)) delegatedIds.add(row.id)
        }
      }))
    }
    if (this.deps.authMode() !== 'ad') return new Set([...delegatedIds, ...rows.map(doc => doc.id)])
    signal?.throwIfAborted()
    const allowed = new DocumentGrants()
    for (const id of delegatedIds) allowed.add(id)
    const probes = new Map<string, { ids: string[]; probe: Probe }>()
    for (const doc of rows) {
      const id = doc.id
      const base = this.deps.store().getBase(doc.baseId)
      if (base === undefined) continue
      if (graphPublicationPending(base, doc)) continue
      if (base.config?.shared === true) {
        allowed.add(id)
        continue
      }
      if (base.config?.sharepoint) {
        if (sharePointAllows(user, doc)) allowed.add(id)
        continue
      }
      const resolved = probeForDocument(this.deps.store(), base, doc)
      if (resolved === undefined) {
        allowed.add(id)
        continue
      }
      if (resolved === 'deny') continue
      // In folder mode a 50k-file import may need only one SMB handle.
      // File mode still keys by path (and digest when digest mode is used). Never collapse distinct ACLs.
      const guard = inheritedSmbGuard(this.deps.store(), base, doc, resolved)
      if (guard) allowed.inherited.set(id, guard)
      const key = probeDigest(resolved)
      const entry = probes.get(key)
      if (entry) entry.ids.push(id)
      else probes.set(key, { ids: [id], probe: resolved })
    }
    if (probes.size > 0) {
      const entries = [...probes.values()]
      const results = await this.check(user, entries.map(entry => entry.probe), false, signal, fresh)
      results.forEach((granted, index) => {
        if (granted) for (const id of entries[index]!.ids) allowed.add(id)
      })
    }
    // Iteration is the snapshot at admission. Membership checks also verify
    // any inherited mapping used by an ongoing read.
    for (const id of allowed.inherited.keys()) if (!allowed.has(id)) allowed.delete(id)
    return allowed.inherited.size ? allowed : new Set(allowed)
  }

  private async check(user: SessionUser | undefined, probes: readonly Probe[], strict = false, signal?: AbortSignal, fresh = false): Promise<boolean[]> {
    signal?.throwIfAborted()
    const ticket = user?.ticket
    const ad = this.deps.ad()
    const unavailable = () => new AuthError(503, 'access_check_unavailable', 'The file server could not verify access. Retry the import.')
    if (!user || !ticket || !ad) {
      if (strict) throw unavailable()
      return probes.map(() => false)
    }
    const keys = probes.map(probe => JSON.stringify([user.id, ticket, probeDigest(probe)]))
    const now = this.now()
    const results: Array<boolean | undefined> = keys.map(key => {
      const cached = fresh ? undefined : this.cache.get(key)
      return cached !== undefined && cached.until > now ? cached.allowed : undefined
    })
    const missing = results.flatMap((value, index) => value === undefined ? [index] : [])
    for (let start = 0; start < missing.length; start += 64) {
      signal?.throwIfAborted()
      const indexes = missing.slice(start, start + 64)
      let decisions: boolean[]
      try {
        decisions = await ad.checkAccess(ticket, indexes.map(index => probes[index]!), signal)
        signal?.throwIfAborted()
        if (decisions.length !== indexes.length || decisions.some(value => typeof value !== 'boolean')) throw unavailable()
      } catch {
        signal?.throwIfAborted()
        if (strict) throw unavailable()
        break
      }
      indexes.forEach((index, position) => {
        const granted = decisions[position] === true
        this.remember(keys[index]!, granted)
        results[index] = granted
      })
    }
    return results.map(value => value === true)
  }

  private remember(key: string, allowed: boolean): void {
    this.cache.delete(key)
    this.cache.set(key, { allowed, until: this.now() + this.cacheMs })
    if (this.cache.size > 50_000) this.cache.delete(this.cache.keys().next().value!)
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }
}

function probeDigest(probe: Probe): string {
  return `${probe.server}\u0000${probe.share}\u0000${probe.parts.join('/')}\u0000${probe.directory ? 'd' : 'f'}\u0000${probe.digest ?? ''}`
}

/**
 * Graph permission-snapshot check: a user entry matches the account id, a
 * group entry matches one of the user's group ids. All roles (read/write/full)
 * grant read access. Missing identity or snapshot fails closed.
 */
export function sharePointAllows(user: SessionUser | undefined, doc: KnowledgeDocument): boolean {
  if (user === undefined) return false
  const acl = doc.acl
  if (acl === undefined || acl.length === 0) return false
  // A real Samba session matches only directory-verified SIDs (plus any explicit
  // Entra cloud group IDs when present). Legacy group labels and UPN strings
  // can collide across forests or after a rename.
  const userId = (user.directory === undefined ? user.id : `sid:${user.directory.userSid}`).trim().toLowerCase()
  const principals = user.directory === undefined ? user.groups : user.directory.groupSids.map(sid => `sid:${sid}`)
  const groups = new Set(principals.map(group => group.trim().toLowerCase()).filter(group => group !== ''))
  return acl.some(entry => {
    const principal = entry.principal.trim().toLowerCase()
    if (principal === '') return false
    if (entry.kind === 'user') return userId !== '' && principal === userId
    return groups.has(principal)
  })
}
